import { performance } from 'node:perf_hooks';
import type {
  AcpTestResponse,
  GatewayMessage,
  GatewayStreamEvent,
  ReasoningLevel,
  TokenUsage,
} from '@qiandu/shared';
import {
  finalizeTokenUsage,
  type PartialObservedUsage,
} from '../models/token-estimator.ts';
import { AcpJsonRpcError, type AcpNotificationEvent } from './acp-jsonrpc.ts';
import {
  extractTextFromAcpContent,
  mergeObservedAcpUsage,
  messagesToAcpPromptBlocks,
  parseAcpSessionModels,
  type ParsedAcpSessionModels,
} from './acp-model-parser.ts';
import type {
  AcpProcessManager,
  ManagedAcpProcess,
} from './acp-process-manager.ts';

export { parseAcpSessionModels, type ParsedAcpSessionModels };

interface AcpModelCallResult {
  readonly text: string;
  readonly thought: string;
  readonly usage: TokenUsage;
  readonly finishReason?: string;
}

async function applyModelAndReasoning(options: {
  readonly client: {
    request<T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      reqOptions?: {
        readonly signal?: AbortSignal;
        readonly timeoutMs?: number;
        readonly idleTimeoutMs?: number;
        readonly hardTimeoutMs?: number;
      },
    ): Promise<T>;
  };
  readonly sessionId: string;
  readonly parsedModels: ParsedAcpSessionModels;
  readonly modelId: string;
  readonly reasoningLevel?: ReasoningLevel;
  readonly signal?: AbortSignal;
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
}): Promise<void> {
  const {
    client,
    sessionId,
    parsedModels,
    modelId,
    reasoningLevel,
    signal,
    idleTimeoutMs,
    hardTimeoutMs,
  } = options;
  const requestOptions = { signal, idleTimeoutMs, hardTimeoutMs };

  if (parsedModels.configOptionsSupported && parsedModels.modelOptionId) {
    let targetModelValue = modelId;
    if (!parsedModels.thoughtLevelOptionId && reasoningLevel !== undefined) {
      const matchedModel = parsedModels.models.find(
        (m) => m.modelId === modelId,
      );
      const mappedVariant = matchedModel?.variantMapping?.[reasoningLevel];
      if (mappedVariant) {
        targetModelValue = mappedVariant;
      }
    }

    await client.request(
      'session/set_config_option',
      {
        sessionId,
        configId: parsedModels.modelOptionId,
        value: targetModelValue,
      },
      requestOptions,
    );

    if (reasoningLevel !== undefined && parsedModels.thoughtLevelOptionId) {
      const targetValue =
        parsedModels.rawThoughtValues[reasoningLevel] ?? reasoningLevel;
      await client.request(
        'session/set_config_option',
        {
          sessionId,
          configId: parsedModels.thoughtLevelOptionId,
          value: targetValue,
        },
        requestOptions,
      );
    }
    return;
  }

  const matchedModel = parsedModels.models.find((m) => m.modelId === modelId);
  const foldedModelId =
    reasoningLevel !== undefined
      ? (matchedModel?.variantMapping?.[reasoningLevel] ??
        `${reasoningLevel}/${modelId}`)
      : modelId;

  try {
    await client.request(
      'session/set_model',
      { sessionId, modelId: foldedModelId },
      requestOptions,
    );
  } catch (error) {
    if (
      error instanceof AcpJsonRpcError &&
      error.rpcCode === -32601 &&
      reasoningLevel === undefined
    ) {
      return;
    }
    throw error;
  }
}

export async function discoverAcpModels(options: {
  readonly processManager: AcpProcessManager;
  readonly providerId: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<ParsedAcpSessionModels> {
  const acquired = await options.processManager.acquireProcess(
    options.providerId,
    { signal: options.signal },
  );
  try {
    const sessionNewRaw = await acquired.process.client.request(
      'session/new',
      { cwd: acquired.process.workspaceDir, mcpServers: [] },
      { signal: options.signal, timeoutMs: options.timeoutMs },
    );
    return parseAcpSessionModels(sessionNewRaw);
  } finally {
    acquired.release();
  }
}

export async function runAcpConnectivityTest(options: {
  readonly processManager: AcpProcessManager;
  readonly providerId: string;
  readonly modelId?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<AcpTestResponse & { readonly accountLabel: string | null }> {
  const startedPerf = performance.now();
  // Always execute a real fresh initialize -> session/new -> minimal ping cycle.
  const acquired = await options.processManager.acquireProcess(
    options.providerId,
    { signal: options.signal, forceFresh: true },
  );

  const client = acquired.process.client;
  const statsBefore = client.getGuardrailStats();

  try {
    const sessionNewRaw = (await client.request(
      'session/new',
      { cwd: acquired.process.workspaceDir, mcpServers: [] },
      { signal: options.signal, timeoutMs: options.timeoutMs },
    )) as Record<string, unknown>;

    const sessionId =
      typeof sessionNewRaw?.sessionId === 'string'
        ? sessionNewRaw.sessionId
        : '';
    if (!sessionId) {
      throw new AcpJsonRpcError({
        message: 'ACP session/new response did not include a valid sessionId.',
      });
    }

    if (options.modelId) {
      const parsedModels = parseAcpSessionModels(sessionNewRaw);
      await applyModelAndReasoning({
        client,
        sessionId,
        parsedModels,
        modelId: options.modelId,
        signal: options.signal,
      });
    }

    let replyText = '';
    const unsubscribe = client.onNotification((event) => {
      if (
        event.method !== 'session/update' ||
        event.params.sessionId !== sessionId
      ) {
        return;
      }
      const update =
        event.params.update &&
        typeof event.params.update === 'object' &&
        !Array.isArray(event.params.update)
          ? (event.params.update as Record<string, unknown>)
          : event.params;
      if (update.sessionUpdate === 'agent_message_chunk') {
        replyText += extractTextFromAcpContent(update.content);
      }
    });

    const onAbort = (): void => {
      client.notify('session/cancel', { sessionId });
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      await client.request(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text: 'ping' }] },
        { signal: options.signal, timeoutMs: options.timeoutMs },
      );
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      unsubscribe();
    }

    const statsAfter = client.getGuardrailStats();
    const latencyMs = Math.max(0, Math.round(performance.now() - startedPerf));
    const initInfo = acquired.process.initializeInfo;
    const toolCallCount = statsAfter.toolCallCount - statsBefore.toolCallCount;
    const permissionRequestCount =
      statsAfter.permissionRequestCount - statsBefore.permissionRequestCount;
    const blockedMethodCount =
      statsAfter.blockedMethodCount - statsBefore.blockedMethodCount;
    const guardrailViolated = toolCallCount > 0;

    return {
      ok: !guardrailViolated,
      providerId: options.providerId,
      latencyMs,
      authStatus: 'logged_in',
      protocolVersion: initInfo.protocolVersion,
      agentName: initInfo.agentName,
      accountLabel: initInfo.accountLabel ?? null,
      pingReply: replyText.trim() || 'ok',
      toolCallCount,
      permissionRequestCount,
      blockedMethodCount,
      message: guardrailViolated
        ? `ACP chat-only guardrail violation: observed ${toolCallCount} tool_call event(s) during ping.`
        : 'ACP initialize -> session/new -> ping succeeded.',
    };
  } finally {
    acquired.release();
  }
}

export async function executeAcpModelCall(options: {
  readonly beforeSend?: () => void;
  readonly singleAttempt?: boolean;
  readonly processManager: AcpProcessManager;
  readonly providerId: string;
  readonly modelId: string;
  readonly messages: readonly GatewayMessage[];
  readonly reasoningLevel?: ReasoningLevel;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
  readonly onEvent?: (event: GatewayStreamEvent) => void;
}): Promise<AcpModelCallResult> {
  const maxAutoRebuilds = 1;
  let failedProcess: ManagedAcpProcess | undefined;

  for (
    let rebuildAttempt = 0;
    rebuildAttempt <= maxAutoRebuilds;
    rebuildAttempt += 1
  ) {
    let emittedAnyDelta = false;
    let promptIssued = false;
    const acquired = await options.processManager.acquireProcess(
      options.providerId,
      {
        signal: options.signal,
        forceFresh: rebuildAttempt > 0,
        ...(failedProcess !== undefined
          ? { replaceProcess: failedProcess }
          : {}),
      },
    );

    const client = acquired.process.client;
    try {
      const sessionNewRaw = (await client.request(
        'session/new',
        { cwd: acquired.process.workspaceDir, mcpServers: [] },
        {
          signal: options.signal,
          timeoutMs: options.timeoutMs,
          idleTimeoutMs: options.idleTimeoutMs,
          hardTimeoutMs: options.hardTimeoutMs,
        },
      )) as Record<string, unknown>;

      const sessionId =
        typeof sessionNewRaw?.sessionId === 'string'
          ? sessionNewRaw.sessionId
          : '';
      if (!sessionId) {
        throw new AcpJsonRpcError({
          message: 'ACP session/new returned no sessionId.',
        });
      }

      let text = '';
      let thought = '';
      const observedUsage: PartialObservedUsage = {};
      const guardrailController = new AbortController();
      const promptSignal = options.signal
        ? AbortSignal.any([options.signal, guardrailController.signal])
        : guardrailController.signal;

      const handleNotification = (event: AcpNotificationEvent): void => {
        if (
          event.method !== 'session/update' ||
          event.params.sessionId !== sessionId
        ) {
          return;
        }
        const update =
          event.params.update &&
          typeof event.params.update === 'object' &&
          !Array.isArray(event.params.update)
            ? (event.params.update as Record<string, unknown>)
            : event.params;

        const kind = update.sessionUpdate;
        if (kind === 'tool_call') {
          guardrailController.abort(
            new AcpJsonRpcError({
              message: 'ACP chat-only guardrail violation.',
              errorCode: 'ACP_TOOL_CALL_FORBIDDEN',
            }),
          );
          sendCancel();
          return;
        }
        if (promptSignal.aborted) return;
        if (kind === 'agent_message_chunk') {
          const delta = extractTextFromAcpContent(update.content);
          if (delta.length > 0) {
            text += delta;
            emittedAnyDelta = true;
            options.onEvent?.({ type: 'text_delta', text: delta });
          }
        } else if (kind === 'agent_thought_chunk') {
          const delta = extractTextFromAcpContent(update.content);
          if (delta.length > 0) {
            thought += delta;
            emittedAnyDelta = true;
            options.onEvent?.({ type: 'thought_delta', text: delta });
          }
        } else if (kind === 'usage_update') {
          mergeObservedAcpUsage(observedUsage, update.usage ?? update);
        }
      };

      const unsubscribe = client.onNotification(handleNotification);

      let canceledSent = false;
      const sendCancel = (): void => {
        if (!canceledSent) {
          canceledSent = true;
          client.notify('session/cancel', { sessionId });
        }
      };
      options.signal?.addEventListener('abort', sendCancel, { once: true });

      try {
        await applyModelAndReasoning({
          client,
          sessionId,
          parsedModels: parseAcpSessionModels(sessionNewRaw),
          modelId: options.modelId,
          reasoningLevel: options.reasoningLevel,
          signal: promptSignal,
          idleTimeoutMs: options.idleTimeoutMs,
          hardTimeoutMs: options.hardTimeoutMs,
        });
        const prompt = messagesToAcpPromptBlocks(options.messages);
        promptSignal.throwIfAborted();
        options.beforeSend?.();
        promptIssued = true;
        const promptRaw = (await client.request(
          'session/prompt',
          { sessionId, prompt },
          {
            signal: promptSignal,
            timeoutMs: options.timeoutMs,
            idleTimeoutMs: options.idleTimeoutMs,
            hardTimeoutMs: options.hardTimeoutMs,
          },
        )) as Record<string, unknown> | undefined;

        guardrailController.signal.throwIfAborted();

        if (promptRaw && typeof promptRaw === 'object') {
          mergeObservedAcpUsage(observedUsage, promptRaw.usage);
        }

        const usage = finalizeTokenUsage({
          observed: observedUsage,
          messages: options.messages,
          outputText: text,
          thoughtText: thought,
        });
        const finishReason =
          typeof promptRaw?.stopReason === 'string'
            ? promptRaw.stopReason
            : 'end_turn';

        options.onEvent?.({ type: 'done', usage, finishReason });
        return { text, thought, usage, finishReason };
      } catch (err) {
        guardrailController.signal.throwIfAborted();
        if (
          err instanceof AcpJsonRpcError &&
          (err.errorCode === 'TIMEOUT' ||
            err.errorCode === 'IDLE_TIMEOUT' ||
            err.errorCode === 'HARD_TIMEOUT')
        ) {
          sendCancel();
        }
        throw err;
      } finally {
        options.signal?.removeEventListener('abort', sendCancel);
        unsubscribe();
      }
    } catch (error) {
      if (error instanceof AcpJsonRpcError && error.isAuthRequired) {
        options.processManager.reportAuthError(options.providerId);
      }
      // Rate-limit (429), quota exhaustion and expired-auth errors are actionable manual-switch signals:
      // never silently retry against another AGY account; propagate the error to the gateway guidance.
      const isManualSwitchSignal =
        error instanceof AcpJsonRpcError &&
        (error.isAuthRequired || error.isQuotaExhausted || error.isRateLimited);
      const canAutoRebuild =
        rebuildAttempt < maxAutoRebuilds &&
        !(options.singleAttempt && promptIssued) &&
        !emittedAnyDelta &&
        !options.signal?.aborted &&
        !isManualSwitchSignal &&
        error instanceof AcpJsonRpcError &&
        error.isProcessExit &&
        error.retryable;

      if (canAutoRebuild) {
        failedProcess = acquired.process;
        continue;
      }
      throw error;
    } finally {
      acquired.release();
    }
  }

  throw new AcpJsonRpcError({
    message: 'ACP model execution failed after rebuild attempt.',
  });
}
