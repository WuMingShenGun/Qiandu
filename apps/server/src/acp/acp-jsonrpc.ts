import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { SecretRedactor } from '../secrets/redaction.ts';
import {
  getDetachedSpawnOption,
  terminateProcessTree,
} from './acp-process-kill.ts';

type JsonRpcId = string | number;

interface AcpGuardrailStats {
  readonly toolCallCount: number;
  readonly permissionRequestCount: number;
  readonly blockedMethodCount: number;
}

export interface AcpNotificationEvent {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export class AcpJsonRpcError extends Error {
  readonly rpcCode?: number;
  readonly isProcessExit: boolean;
  readonly isAuthRequired: boolean;
  readonly isRateLimited: boolean;
  readonly isQuotaExhausted: boolean;
  readonly retryable: boolean;
  readonly errorCode: string;

  constructor(options: {
    readonly message: string;
    readonly rpcCode?: number;
    readonly isProcessExit?: boolean;
    readonly isAuthRequired?: boolean;
    readonly isRateLimited?: boolean;
    readonly isQuotaExhausted?: boolean;
    readonly retryable?: boolean;
    readonly errorCode?: string;
  }) {
    super(options.message);
    this.name = 'AcpJsonRpcError';
    this.rpcCode = options.rpcCode;
    this.isProcessExit = options.isProcessExit ?? false;
    this.isAuthRequired = options.isAuthRequired ?? false;
    this.isRateLimited = options.isRateLimited ?? false;
    this.isQuotaExhausted = options.isQuotaExhausted ?? false;
    this.retryable = options.retryable ?? false;
    this.errorCode =
      options.errorCode ??
      (options.isAuthRequired
        ? 'ACP_AUTH_REQUIRED'
        : options.isQuotaExhausted
          ? 'ACP_QUOTA_EXHAUSTED'
          : options.isRateLimited
            ? 'ACP_RATE_LIMITED'
            : options.isProcessExit
              ? 'ACP_PROCESS_EXIT'
              : 'ACP_RPC_ERROR');
  }
}

interface SpawnAcpJsonRpcOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly redactor: SecretRedactor;
  readonly killGraceMs?: number;
  readonly onExit?: (info: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly expected: boolean;
  }) => void;
}

interface AcpRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
}

interface PendingRpcRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly cleanup: () => void;
  readonly touch?: () => void;
}

const MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_KILL_GRACE_MS = 1_500;
const AUTH_ERROR_PATTERN =
  /auth_required|not logged in|unauthenticated|unauthorized|login required|sign in|credentials? (?:missing|invalid|expired)|token expired|登录(?:已)?过期|凭据(?:已)?过期|未登录/i;
const RATE_LIMIT_ERROR_PATTERN =
  /(?:\b429\b|rate[ _-]?limit(?:ed|ing)?|too many requests|resource[ _-]?exhausted|请求过于频繁|频率超限|限流)/i;
const QUOTA_EXHAUSTED_ERROR_PATTERN =
  /(?:quota.{0,32}(?:exceeded|exhausted|depleted|reached|limit)|insufficient[ _-]?quota|exceeded (?:your )?(?:current )?quota|额度(?:已)?(?:耗尽|用尽|不足)|配额(?:已)?(?:耗尽|用尽|不足))/i;

function detectAcpAuthError(
  rpcCode: number | undefined,
  message: string,
): boolean {
  return (
    rpcCode === 401 ||
    (rpcCode === -32000 && message.trim().length === 0) ||
    AUTH_ERROR_PATTERN.test(message)
  );
}

function detectAcpRateLimitError(
  rpcCode: number | undefined,
  message: string,
): boolean {
  return rpcCode === 429 || RATE_LIMIT_ERROR_PATTERN.test(message);
}

function detectAcpQuotaExhaustedError(message: string): boolean {
  return QUOTA_EXHAUSTED_ERROR_PATTERN.test(message);
}

function buildPermissionDeniedResult(params: unknown): Record<string, unknown> {
  if (params && typeof params === 'object' && !Array.isArray(params)) {
    const options = (params as Record<string, unknown>).options;
    if (Array.isArray(options)) {
      const rejectOption = options.find((opt) => {
        if (!opt || typeof opt !== 'object' || Array.isArray(opt)) {
          return false;
        }
        const rec = opt as Record<string, unknown>;
        return (
          typeof rec.optionId === 'string' &&
          (rec.kind === 'reject_once' || rec.kind === 'reject_always')
        );
      }) as { optionId: string } | undefined;
      if (rejectOption) {
        return {
          outcome: { outcome: 'selected', optionId: rejectOption.optionId },
        };
      }
    }
  }
  return { outcome: { outcome: 'cancelled' } };
}

export function createAcpJsonRpcClient(options: SpawnAcpJsonRpcOptions) {
  const { redactor } = options;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  const child: ChildProcessWithoutNullStreams = spawn(
    options.command,
    [...options.args],
    {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: getDetachedSpawnOption(),
      windowsHide: true,
    },
  );

  let nextId = 1;
  let stdoutBuffer = '';
  let stderrTail = '';
  let alive = true;
  let closingIntentionally = false;
  let closePromise: Promise<void> | null = null;
  let toolCallCount = 0;
  let permissionRequestCount = 0;
  let blockedMethodCount = 0;

  const pending = new Map<number, PendingRpcRequest>();
  const notificationListeners = new Set<
    (event: AcpNotificationEvent) => void
  >();

  function writeJsonLine(
    payload: Record<string, unknown>,
    strict = false,
  ): void {
    if (!alive || child.stdin.destroyed || !child.stdin.writable) {
      if (strict) {
        throw new AcpJsonRpcError({
          message: 'ACP child process stdin is closed.',
          isProcessExit: true,
          retryable: true,
        });
      }
      return;
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  function handleReverseRequest(
    id: JsonRpcId,
    method: string,
    params: unknown,
  ): void {
    // Preserve exact verbatim string/number reverse-request ID on every reply!
    if (
      method === 'session/request_permission' ||
      method.endsWith('/request_permission')
    ) {
      permissionRequestCount += 1;
      writeJsonLine({
        jsonrpc: '2.0',
        id,
        result: buildPermissionDeniedResult(params),
      });
      return;
    }

    // Hard chat-only protocol enforcement: return -32601 for fs/*, terminal/*, and all tool calls.
    blockedMethodCount += 1;
    writeJsonLine({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: 'Method not found: tool execution disabled in qiandu-chat',
      },
    });
  }

  function handleIncomingLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const hasId = typeof msg.id === 'string' || typeof msg.id === 'number';
    const hasMethod = typeof msg.method === 'string';

    if (hasMethod && hasId) {
      handleReverseRequest(
        msg.id as JsonRpcId,
        msg.method as string,
        msg.params,
      );
      return;
    }

    if (hasMethod && !hasId) {
      const params =
        msg.params &&
        typeof msg.params === 'object' &&
        !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
      if (msg.method === 'session/update') {
        const update =
          params.update &&
          typeof params.update === 'object' &&
          !Array.isArray(params.update)
            ? (params.update as Record<string, unknown>)
            : params;
        if (update.sessionUpdate === 'tool_call') {
          toolCallCount += 1;
        }
      }
      for (const waiter of pending.values()) {
        waiter.touch?.();
      }
      const event: AcpNotificationEvent = {
        method: msg.method as string,
        params,
      };
      for (const listener of notificationListeners) {
        try {
          listener(event);
        } catch {
          // Keep transport resilient to listener exceptions.
        }
      }
      return;
    }

    if (hasId && typeof msg.id === 'number') {
      const waiter = pending.get(msg.id);
      if (!waiter) {
        return;
      }
      pending.delete(msg.id);
      waiter.cleanup();

      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Record<string, unknown>;
        const rpcCode =
          typeof errObj.code === 'number' ? errObj.code : undefined;
        const rawMessage =
          typeof errObj.message === 'string'
            ? errObj.message
            : `ACP RPC error on ${waiter.method}`;
        const safeMessage = redactor.redact(rawMessage);
        const isAuthRequired = detectAcpAuthError(rpcCode, safeMessage);
        waiter.reject(
          new AcpJsonRpcError({
            message: safeMessage,
            rpcCode,
            isAuthRequired,
            isQuotaExhausted:
              !isAuthRequired && detectAcpQuotaExhaustedError(safeMessage),
            isRateLimited:
              !isAuthRequired && detectAcpRateLimitError(rpcCode, safeMessage),
            retryable: false,
          }),
        );
        return;
      }
      waiter.resolve(msg.result);
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdoutBuffer += chunk;
    let idx = stdoutBuffer.indexOf('\n');
    while (idx !== -1) {
      const line = stdoutBuffer.slice(0, idx).replace(/\r$/, '');
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      handleIncomingLine(line);
      idx = stdoutBuffer.indexOf('\n');
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrTail += chunk;
    if (stderrTail.length > MAX_STDERR_BYTES) {
      stderrTail = stderrTail.slice(stderrTail.length - MAX_STDERR_BYTES);
    }
  });
  child.stdin.on('error', () => undefined);

  const exitPromise = new Promise<void>((resolveExit) => {
    let settled = false;
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      spawnError?: Error,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      alive = false;

      const stderrSummary = redactor.redact(stderrTail.trim());
      const detail = spawnError
        ? redactor.redactError(spawnError)
        : `ACP process exited (code=${String(code)}, signal=${String(signal)})${
            stderrSummary ? `: ${stderrSummary.slice(-400)}` : ''
          }`;
      const isExitAuthRequired = detectAcpAuthError(undefined, stderrSummary);
      const isExitQuotaExhausted =
        !isExitAuthRequired && detectAcpQuotaExhaustedError(stderrSummary);
      const isExitRateLimited =
        !isExitAuthRequired &&
        !isExitQuotaExhausted &&
        detectAcpRateLimitError(undefined, stderrSummary);
      const exitError = new AcpJsonRpcError({
        message: detail,
        isProcessExit: true,
        isAuthRequired: isExitAuthRequired,
        isQuotaExhausted: isExitQuotaExhausted,
        isRateLimited: isExitRateLimited,
        // Quota exhaustion, 429 rate limits and expired auth must surface for manual account switching
        // instead of triggering automatic same-account process rebuilds.
        retryable:
          !closingIntentionally &&
          !spawnError &&
          !isExitAuthRequired &&
          !isExitQuotaExhausted &&
          !isExitRateLimited,
      });

      const entries = Array.from(pending.values());
      pending.clear();
      for (const entry of entries) {
        entry.cleanup();
        entry.reject(exitError);
      }

      options.onExit?.({ code, signal, expected: closingIntentionally });
      resolveExit();
    };

    child.once('error', (err) => finish(null, null, err));
    child.once('close', (code, signal) => finish(code, signal));
  });

  function request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    reqOptions?: AcpRequestOptions,
  ): Promise<T> {
    if (!alive) {
      return Promise.reject(
        new AcpJsonRpcError({
          message: `Cannot send "${method}": ACP process is not running.`,
          isProcessExit: true,
          retryable: true,
        }),
      );
    }
    const signal = reqOptions?.signal;
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason ?? new DOMException('Aborted', 'AbortError'),
      );
    }

    const id = nextId;
    nextId += 1;

    return new Promise<T>((resolveReq, rejectReq) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let hardTimer: ReturnType<typeof setTimeout> | null = null;
      const idleTimeoutMs =
        reqOptions?.idleTimeoutMs !== undefined && reqOptions.idleTimeoutMs > 0
          ? reqOptions.idleTimeoutMs
          : undefined;
      const hardTimeoutMs =
        reqOptions?.hardTimeoutMs !== undefined && reqOptions.hardTimeoutMs > 0
          ? reqOptions.hardTimeoutMs
          : undefined;
      const idleMode =
        idleTimeoutMs !== undefined || hardTimeoutMs !== undefined;
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (hardTimer !== null) {
          clearTimeout(hardTimer);
          hardTimer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };
      const failTimeout = (
        kind: 'idle' | 'hard' | 'timeout',
        ms: number | undefined,
      ): void => {
        if (!pending.has(id)) {
          return;
        }
        pending.delete(id);
        cleanup();
        rejectReq(
          new AcpJsonRpcError({
            message:
              kind === 'idle'
                ? `ACP RPC "${method}" went idle for ${ms}ms.`
                : kind === 'hard'
                  ? `ACP RPC "${method}" exceeded the hard timeout of ${ms}ms.`
                  : `ACP RPC "${method}" timed out after ${ms}ms.`,
            retryable: true,
            errorCode:
              kind === 'idle'
                ? 'IDLE_TIMEOUT'
                : kind === 'hard'
                  ? 'HARD_TIMEOUT'
                  : 'TIMEOUT',
          }),
        );
      };
      const touch = (): void => {
        if (idleTimeoutMs === undefined) {
          return;
        }
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (!pending.has(id)) {
          return;
        }
        idleTimer = setTimeout(() => {
          idleTimer = null;
          failTimeout('idle', idleTimeoutMs);
        }, idleTimeoutMs);
        idleTimer.unref();
      };
      const onAbort = (): void => {
        if (!pending.has(id)) {
          return;
        }
        pending.delete(id);
        cleanup();
        rejectReq(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      pending.set(id, {
        method,
        resolve: resolveReq as (value: unknown) => void,
        reject: rejectReq,
        cleanup,
        ...(idleMode ? { touch } : {}),
      });
      if (idleMode) {
        if (hardTimeoutMs !== undefined) {
          hardTimer = setTimeout(() => {
            hardTimer = null;
            failTimeout('hard', hardTimeoutMs);
          }, hardTimeoutMs);
          hardTimer.unref();
        }
        touch();
      } else if (
        reqOptions?.timeoutMs !== undefined &&
        reqOptions.timeoutMs > 0
      ) {
        timer = setTimeout(
          () => failTimeout('timeout', reqOptions.timeoutMs),
          reqOptions.timeoutMs,
        );
        timer.unref();
      }

      try {
        writeJsonLine(
          {
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          },
          true,
        );
      } catch (err) {
        pending.delete(id);
        cleanup();
        rejectReq(err);
      }
    });
  }

  function close(): Promise<void> {
    if (closePromise !== null) {
      return closePromise;
    }
    closingIntentionally = true;
    if (!alive) {
      closePromise = exitPromise;
      return closePromise;
    }

    closePromise = terminateProcessTree({
      child,
      exitPromise,
      isAlive: () => alive,
      graceMs: killGraceMs,
    });

    return closePromise;
  }

  return {
    pid: child.pid ?? null,
    isAlive: () => alive,
    request,
    notify(method: string, params?: Record<string, unknown>): void {
      writeJsonLine({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      });
    },
    onNotification(
      listener: (event: AcpNotificationEvent) => void,
    ): () => void {
      notificationListeners.add(listener);
      return () => {
        notificationListeners.delete(listener);
      };
    },
    getGuardrailStats(): AcpGuardrailStats {
      return { toolCallCount, permissionRequestCount, blockedMethodCount };
    },
    getStderrTail: () => redactor.redact(stderrTail),
    close,
  };
}

export type AcpJsonRpcClient = ReturnType<typeof createAcpJsonRpcClient>;
