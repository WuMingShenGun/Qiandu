import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_INTERACTIVE_IDLE_TIMEOUT_SECONDS,
  DEFAULT_MODEL_CALL_TIMEOUT_MS,
  DEFAULT_TASK_TYPE_MAX_CONCURRENCY,
  FOREGROUND_TASK_TYPES,
  GATEWAY_TASK_TYPES,
  INTERACTIVE_IDLE_TIMEOUT_RANGE,
  REASONING_LEVELS,
  USAGE_LOG_STATUSES,
  type Clock,
  type GatewayMessage,
  type GatewayStreamEvent,
  type GatewayTaskType,
  type HttpProtocol,
  type ModelExecutionMeta,
  type ModelInvokeRequest,
  type ModelInvokeResponse,
  type ModelUsageLogEntry,
  type ReasoningLevel,
  type TokenUsage,
  type UsageLogStatus,
} from '@qiandu/shared';
import { AcpJsonRpcError } from '../acp/acp-jsonrpc.ts';
import { createCognitiveAiGate } from '../cognitive/cognitive-ai-gate.ts';
import { localEndpoint } from '../retrieval/outbound.ts';
import { createTaskModelResolver } from './task-model-resolver.ts';
import type { SecretRedactor } from '../secrets/redaction.ts';
import type {
  ModelCatalogService,
  ResolvedModelCandidate,
} from './catalog-service.ts';
import {
  createTwoLevelConcurrencyQueue,
  type ConcurrencyQueueSnapshot,
  type GatewayLane,
  type SemaphorePermit,
} from './concurrency-queue.ts';
import { ChatOnlyViolationError, ModelServiceError } from './errors.ts';
import { executeHttpProtocolCall, UpstreamHttpError } from './http-adapters.ts';
import { runWithPermit } from './stream-permit.ts';
import {
  computeModelCallBudget,
  estimateMessagesTokens,
  estimateTextTokens,
} from './token-estimator.ts';

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

interface AcpModelCallOptions {
  readonly beforeSend?: () => void;
  readonly singleAttempt?: boolean;
  readonly providerId: string;
  readonly modelId: string;
  readonly messages: readonly GatewayMessage[];
  readonly reasoningLevel?: ReasoningLevel;
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: GatewayStreamEvent) => void;
}

interface AcpModelCallResult {
  readonly text: string;
  readonly thought: string;
  readonly usage: TokenUsage;
  readonly finishReason?: string;
}

interface AcpModelExecutor {
  execute(options: AcpModelCallOptions): Promise<AcpModelCallResult>;
}

interface ModelGatewayServiceOptions {
  readonly db: DatabaseSync;
  readonly catalogService: ModelCatalogService;
  readonly clock: Clock;
  readonly redactor: SecretRedactor;
  readonly acpExecutor?: AcpModelExecutor;
  readonly isAiEnabled?: () => boolean;
  readonly defaultTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly baseRetryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly sleep?: SleepFn;
  readonly defaultTaskTypeLimit?: number;
  readonly taskTypeLimits?: Partial<Record<GatewayTaskType, number>>;
}

export interface InvokeOptions {
  readonly conversationId?: string;
  readonly subTask?: string;
  readonly lane?: GatewayLane;
  readonly onSend?: () => void;
  readonly singleAttempt?: boolean;
  readonly researchEnhanced?: boolean;
  readonly ephemeral?: boolean;
  /** Narrow internal opt-in allowing verified loopback/LAN HTTP endpoints (e.g. local Ollama vision OCR) to bypass aiEnabled and book outbound gates. */
  readonly allowLocalEndpointBypassAiGate?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
  readonly onEvent?: (event: GatewayStreamEvent) => void;
}

interface UsageLogsQuery {
  readonly limit?: number;
  readonly bookId?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly taskType?: GatewayTaskType;
  readonly status?: UsageLogStatus;
}

interface UsageLogRow {
  readonly id: string;
  readonly request_id: string | null;
  readonly book_id: string | null;
  readonly sub_task: string | null;
  readonly provider_id: string;
  readonly model_id: string;
  readonly protocol: HttpProtocol | null;
  readonly task_type: GatewayTaskType;
  readonly status: UsageLogStatus;
  readonly latency_ms: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_hit_tokens: number;
  readonly cache_write_tokens: number;
  readonly usage_estimated: number;
  readonly error_code: string | null;
  readonly error_detail_redacted: string | null;
  readonly created_at: string;
}

interface IdempotencyRow {
  readonly request_id: string;
  readonly payload_hash: string;
  readonly response_json: string;
}

type StoredResponse = ModelInvokeResponse & { cacheOrigin?: 'persistent' };

interface CoalescedCaller {
  aborted: boolean;
  readonly onEvent?: (event: GatewayStreamEvent) => void;
}

interface InFlightRecord {
  readonly payloadHash: string;
  readonly ephemeral: boolean;
  readonly sharedController: AbortController;
  readonly activeCallers: Set<CoalescedCaller>;
  readonly promise: Promise<ModelInvokeResponse>;
  readonly attachCaller: (opts: {
    readonly signal?: AbortSignal;
    readonly onEvent?: (event: GatewayStreamEvent) => void;
    readonly isPrimary: boolean;
  }) => {
    readonly caller: CoalescedCaller;
    readonly promise: Promise<ModelInvokeResponse>;
  };
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_RETRY_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_DELAY_MS = 5_000;

function defaultAbortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort();
  const out: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    if (obj[key] !== undefined) {
      out[key] = canonicalizeValue(obj[key]);
    }
  }
  return out;
}

function hashInvokePayload(
  request: ModelInvokeRequest,
  researchEnhanced?: boolean,
): string {
  const canonical = canonicalizeValue({
    ...(researchEnhanced ? { researchEnhanced } : {}),
    model: request.model,
    bookId: request.bookId,
    providerId: request.providerId ?? null,
    reasoningLevel: request.reasoningLevel ?? null,
    taskType: request.taskType,
    messages: request.messages,
    requiresVision: request.requiresVision === true,
    maxOutputTokens: request.maxOutputTokens ?? null,
    temperature: request.temperature ?? null,
  });
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function validationError(
  message: string,
  extra?: {
    readonly category?: 'network' | 'model_unavailable';
    readonly canSwitchModel?: boolean;
    readonly requestId?: string;
  },
): ModelServiceError {
  return new ModelServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: extra?.category ?? 'network',
    message,
    retryable: false,
    canSwitchModel: extra?.canSwitchModel,
    requestId: extra?.requestId,
  });
}

function validateInvokeRequest(request: ModelInvokeRequest): {
  readonly model?: string;
  readonly bookId?: string;
  readonly providerId?: string;
  readonly reasoningLevel?: ReasoningLevel;
  readonly taskType: GatewayTaskType;
  readonly messages: readonly GatewayMessage[];
  readonly requestId: string;
  readonly requiresVision: boolean;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
} {
  if (
    typeof request.requestId !== 'string' ||
    request.requestId.trim().length === 0
  ) {
    throw validationError('Field "requestId" must be a non-empty string.');
  }
  const requestId = request.requestId.trim();

  if (
    request.model !== undefined &&
    (typeof request.model !== 'string' || request.model.trim().length === 0)
  ) {
    throw validationError('Field "model" must be a non-empty string.', {
      requestId,
    });
  }
  const model = request.model?.trim();
  if (
    request.bookId !== undefined &&
    (typeof request.bookId !== 'string' || !request.bookId.trim())
  )
    throw validationError('Field "bookId" must be a non-empty string.', {
      requestId,
    });

  if (
    typeof request.taskType !== 'string' ||
    !GATEWAY_TASK_TYPES.includes(request.taskType)
  ) {
    throw validationError(
      `Field "taskType" must be one of: ${GATEWAY_TASK_TYPES.join(', ')}.`,
      { requestId },
    );
  }

  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    throw validationError('Field "messages" must be a non-empty array.', {
      requestId,
    });
  }

  for (const msg of request.messages) {
    if (
      !msg ||
      typeof msg !== 'object' ||
      !['system', 'user', 'assistant'].includes(msg.role)
    ) {
      throw validationError(
        'Each message must have role "system", "user", or "assistant".',
        { requestId },
      );
    }
    if (typeof msg.content !== 'string' && !Array.isArray(msg.content)) {
      throw validationError(
        'Each message content must be a string or an array of content parts.',
        { requestId },
      );
    }
  }

  if (
    request.reasoningLevel !== undefined &&
    !REASONING_LEVELS.includes(request.reasoningLevel)
  ) {
    throw validationError(
      `Field "reasoningLevel" must be one of: ${REASONING_LEVELS.join(', ')}.`,
      { requestId, category: 'model_unavailable', canSwitchModel: true },
    );
  }

  if (
    request.maxOutputTokens !== undefined &&
    (typeof request.maxOutputTokens !== 'number' ||
      !Number.isInteger(request.maxOutputTokens) ||
      request.maxOutputTokens <= 0)
  ) {
    throw validationError(
      'Field "maxOutputTokens" must be a positive integer.',
      { requestId },
    );
  }

  if (
    request.temperature !== undefined &&
    (typeof request.temperature !== 'number' ||
      !Number.isFinite(request.temperature) ||
      request.temperature < 0 ||
      request.temperature > 2)
  ) {
    throw validationError(
      'Field "temperature" must be a finite number between 0 and 2.',
      { requestId },
    );
  }

  if (
    request.providerId !== undefined &&
    typeof request.providerId !== 'string'
  ) {
    throw validationError('Field "providerId" must be a string.', {
      requestId,
    });
  }
  if (
    request.requiresVision !== undefined &&
    typeof request.requiresVision !== 'boolean'
  ) {
    throw validationError('Field "requiresVision" must be a boolean.', {
      requestId,
    });
  }

  const providerId =
    typeof request.providerId === 'string' &&
    request.providerId.trim().length > 0
      ? request.providerId.trim()
      : undefined;

  return {
    model,
    bookId: request.bookId?.trim(),
    providerId,
    reasoningLevel: request.reasoningLevel,
    taskType: request.taskType,
    messages: request.messages,
    requestId,
    requiresVision: request.requiresVision === true,
    maxOutputTokens: request.maxOutputTokens,
    temperature: request.temperature,
  };
}

function replayResultAsStream(
  result: ModelInvokeResponse,
  onEvent?: (event: GatewayStreamEvent) => void,
): void {
  if (!onEvent) {
    return;
  }
  if (result.thought.length > 0) {
    onEvent({ type: 'thought_delta', text: result.thought });
  }
  if (result.text.length > 0) {
    onEvent({ type: 'text_delta', text: result.text });
  }
  onEvent({
    type: 'done',
    usage: result.usage,
    execution: result.execution,
  });
}

type CallTimeoutKind = 'timeout' | 'idle' | 'hard';

function createCallAbortScope(
  options: {
    readonly timeoutMs: number;
    readonly idleTimeoutMs?: number;
    readonly hardTimeoutMs?: number;
  },
  parentSignal?: AbortSignal,
): {
  readonly signal: AbortSignal;
  readonly isTimedOut: () => boolean;
  readonly timeoutKind: () => CallTimeoutKind | null;
  readonly resetIdleTimer: () => void;
  readonly isParentAborted: () => boolean;
  readonly cleanup: () => void;
} {
  const { timeoutMs } = options;
  const idleTimeoutMs =
    options.idleTimeoutMs !== undefined && options.idleTimeoutMs > 0
      ? options.idleTimeoutMs
      : undefined;
  const hardTimeoutMs =
    options.hardTimeoutMs !== undefined && options.hardTimeoutMs > 0
      ? options.hardTimeoutMs
      : undefined;
  const idleMode = idleTimeoutMs !== undefined || hardTimeoutMs !== undefined;
  const controller = new AbortController();
  let timeoutKind: CallTimeoutKind | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let hardTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;

  const abortWithTimeout = (kind: CallTimeoutKind, ms: number): void => {
    if (controller.signal.aborted || timeoutKind !== null) {
      return;
    }
    timeoutKind = kind;
    const message =
      kind === 'idle'
        ? `Model invocation went idle for ${ms}ms.`
        : kind === 'hard'
          ? `Model invocation exceeded the ${ms}ms hard timeout.`
          : `Model invocation timed out after ${ms}ms.`;
    controller.abort(new Error(message));
  };

  const onParentAbort = (): void => {
    controller.abort(
      parentSignal?.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const resetIdleTimer = (): void => {
    if (!idleMode || idleTimeoutMs === undefined) {
      return;
    }
    clearIdleTimer();
    if (controller.signal.aborted) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      abortWithTimeout('idle', idleTimeoutMs);
    }, idleTimeoutMs);
  };

  if (idleMode) {
    resetIdleTimer();
    if (hardTimeoutMs !== undefined) {
      hardTimer = setTimeout(() => {
        hardTimer = null;
        abortWithTimeout('hard', hardTimeoutMs);
      }, hardTimeoutMs);
    }
  } else {
    totalTimer = setTimeout(() => {
      totalTimer = null;
      abortWithTimeout('timeout', timeoutMs);
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timeoutKind !== null,
    timeoutKind: () => timeoutKind,
    resetIdleTimer,
    isParentAborted: () => Boolean(parentSignal?.aborted),
    cleanup() {
      clearIdleTimer();
      if (hardTimer !== null) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      if (totalTimer !== null) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

function mapUsageRow(row: UsageLogRow): ModelUsageLogEntry {
  return {
    id: row.id,
    requestId: row.request_id,
    bookId: row.book_id ?? null,
    subTask: row.sub_task ?? null,
    providerId: row.provider_id,
    modelId: row.model_id,
    protocol: row.protocol,
    taskType: row.task_type,
    status: row.status,
    latencyMs: row.latency_ms,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheHitTokens: row.cache_hit_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    usageEstimated: row.usage_estimated === 1,
    errorCode: row.error_code,
    errorDetailRedacted: row.error_detail_redacted ?? null,
    createdAt: row.created_at,
  };
}

function describeAcpManualSwitchGuidance(
  error: AcpJsonRpcError,
  redactor: SecretRedactor,
): string | null {
  const detail = redactor.redact(error.message.trim()).slice(0, 240);
  const suffix = detail.length > 0 ? `：${detail}` : '';
  if (error.isQuotaExhausted) {
    return `当前 AGY 账号额度已耗尽${suffix}。系统不会自动切换到其他 AGY 账号；请前往「设置 → 模型」→「AGY 账号池」手动切换已登录账号，或等待额度重置后重试。`;
  }
  if (error.isRateLimited) {
    return `当前 AGY 账号触发限流（429）${suffix}。系统不会自动切换到其他 AGY 账号；请前往「设置 → 模型」→「AGY 账号池」手动切换已登录账号，或稍后重试。`;
  }
  if (error.isAuthRequired) {
    return `当前 AGY 账号登录已过期或凭据无效${suffix}。系统不会自动切换账号；请前往「设置 → 模型」重新登录该账号，或在「AGY 账号池」手动切换其他已登录账号。`;
  }
  return null;
}

export function createModelGatewayService(options: ModelGatewayServiceOptions) {
  const { db, catalogService, clock, redactor } = options;
  const aiGate = createCognitiveAiGate(db);
  const resolver = createTaskModelResolver({ db, catalogService, clock });
  const defaultTimeoutMs =
    options.defaultTimeoutMs ?? DEFAULT_MODEL_CALL_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseRetryDelayMs =
    options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const sleepFn: SleepFn = options.sleep ?? defaultAbortableSleep;

  const queue = createTwoLevelConcurrencyQueue({
    defaultTaskTypeLimit:
      options.defaultTaskTypeLimit ?? DEFAULT_TASK_TYPE_MAX_CONCURRENCY,
    taskTypeLimits: options.taskTypeLimits,
  });

  const inFlightByRequestId = new Map<string, InFlightRecord>();

  type ModelSelection = Pick<
    ModelInvokeRequest,
    | 'requestId'
    | 'taskType'
    | 'model'
    | 'providerId'
    | 'reasoningLevel'
    | 'requiresVision'
  >;

  function isLocalHttpCandidate(candidate: ResolvedModelCandidate): boolean {
    if (
      candidate.provider.summary.kind !== 'http' ||
      !candidate.resolvedBaseUrl
    ) {
      return false;
    }
    try {
      return localEndpoint(new URL(candidate.resolvedBaseUrl));
    } catch {
      return false;
    }
  }

  function resolveSelection(
    request: ModelSelection,
    researchEnhanced?: boolean,
  ) {
    return resolver.resolveModelForTask({
      requestId: request.requestId,
      taskType: request.taskType,
      explicitModelId: request.model?.trim(),
      explicitProviderId: request.providerId?.trim(),
      explicitReasoningLevel: request.reasoningLevel,
      requiresVision: request.requiresVision,
      researchEnhanced,
    });
  }

  function validateModelSelection(request: ModelSelection): void {
    resolveSelection(request);
  }

  function assertRequestAvailable(requestId: string): void {
    if (
      inFlightByRequestId.has(requestId) ||
      readCompletedIdempotency(requestId)
    )
      throw new ModelServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        category: 'network',
        message: `Request "${requestId}" is already owned by another invocation.`,
        retryable: false,
        requestId,
      });
  }

  function recordUsageLog(entry: {
    readonly requestId: string | null;
    readonly bookId?: string | null;
    readonly subTask?: string | null;
    readonly providerId: string;
    readonly modelId: string;
    readonly protocol: HttpProtocol | null;
    readonly taskType: GatewayTaskType;
    readonly status: UsageLogStatus;
    readonly latencyMs: number;
    readonly usage: TokenUsage;
    readonly errorCode?: string | null;
    readonly error?: unknown;
  }): void {
    const errorDetailRedacted =
      entry.status === 'succeeded' || entry.error === undefined
        ? null
        : redactor.redactError(entry.error).slice(0, 1000);
    db.prepare(
      `INSERT INTO model_usage_logs (
        id, request_id, book_id, sub_task, provider_id, model_id, protocol, task_type,
        status, latency_ms, input_tokens, output_tokens,
        cache_hit_tokens, cache_write_tokens, usage_estimated,
        error_code, error_detail_redacted, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      entry.requestId,
      entry.bookId ?? null,
      entry.subTask ?? null,
      entry.providerId,
      entry.modelId,
      entry.protocol,
      entry.taskType,
      entry.status,
      Math.max(0, Math.round(entry.latencyMs)),
      Math.max(0, Math.round(entry.usage.inputTokens)),
      Math.max(0, Math.round(entry.usage.outputTokens)),
      Math.max(0, Math.round(entry.usage.cacheHitTokens)),
      Math.max(0, Math.round(entry.usage.cacheWriteTokens)),
      entry.usage.usageEstimated ? 1 : 0,
      entry.errorCode ? redactor.redact(entry.errorCode).slice(0, 120) : null,
      errorDetailRedacted,
      clock.toIsoString(),
    );
  }

  function listUsageLogs(query?: UsageLogsQuery): ModelUsageLogEntry[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (query?.bookId) {
      clauses.push('book_id = ?');
      params.push(query.bookId);
    }
    if (query?.providerId) {
      clauses.push('provider_id = ?');
      params.push(query.providerId);
    }
    if (query?.modelId) {
      clauses.push('model_id = ?');
      params.push(query.modelId);
    }
    if (query?.taskType) {
      if (!GATEWAY_TASK_TYPES.includes(query.taskType)) {
        throw validationError(`Invalid taskType filter "${query.taskType}".`);
      }
      clauses.push('task_type = ?');
      params.push(query.taskType);
    }
    if (query?.status) {
      if (!USAGE_LOG_STATUSES.includes(query.status)) {
        throw validationError(`Invalid status filter "${query.status}".`);
      }
      clauses.push('status = ?');
      params.push(query.status);
    }

    const limit = Math.min(500, Math.max(1, Math.round(query?.limit ?? 100)));
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const rows = db
      .prepare(
        `SELECT * FROM model_usage_logs ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit) as unknown as UsageLogRow[];

    return rows.map(mapUsageRow);
  }

  function readCompletedIdempotency(requestId: string): {
    readonly payloadHash: string;
    readonly response: ModelInvokeResponse;
  } | null {
    const row = db
      .prepare(
        'SELECT request_id, payload_hash, response_json FROM gateway_idempotency WHERE request_id = ?',
      )
      .get(requestId) as IdempotencyRow | undefined;
    if (!row) {
      return null;
    }
    const response: StoredResponse = JSON.parse(row.response_json);
    delete response.cacheOrigin;
    return {
      payloadHash: row.payload_hash,
      response,
    };
  }

  function invalidateIdempotencyForPrefix(requestIdPrefix: string): number {
    const escaped = requestIdPrefix.replace(/[\\%_]/g, '\\$&');
    const result = db
      .prepare(
        `DELETE FROM gateway_idempotency WHERE request_id LIKE ? ESCAPE '\\'`,
      )
      .run(`${escaped}%`);
    return Number(result.changes);
  }

  function saveCompletedIdempotency(
    requestId: string,
    payloadHash: string,
    response: ModelInvokeResponse,
  ): void {
    const safeResponse: StoredResponse = {
      ...response,
      cacheOrigin: 'persistent',
      text: redactor.redactKnownSecrets(response.text),
      thought: redactor.redactKnownSecrets(response.thought),
    };
    db.prepare(
      `INSERT INTO gateway_idempotency (request_id, payload_hash, response_json, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(request_id) DO NOTHING`,
    ).run(
      requestId,
      payloadHash,
      redactor.redactKnownSecrets(JSON.stringify(safeResponse)),
      clock.toIsoString(),
    );
  }

  function readInteractiveIdleTimeoutMs(): number {
    try {
      const row = db
        .prepare(
          'SELECT interactive_idle_timeout_seconds FROM runtime_settings WHERE id = 1',
        )
        .get() as { interactive_idle_timeout_seconds?: unknown } | undefined;
      const seconds = row?.interactive_idle_timeout_seconds;
      if (
        typeof seconds === 'number' &&
        Number.isInteger(seconds) &&
        seconds >= INTERACTIVE_IDLE_TIMEOUT_RANGE.min &&
        seconds <= INTERACTIVE_IDLE_TIMEOUT_RANGE.max
      ) {
        return seconds * 1_000;
      }
    } catch {
      // Pre-v21 schemas fall back to the default foreground idle timeout.
    }
    return DEFAULT_INTERACTIVE_IDLE_TIMEOUT_SECONDS * 1_000;
  }

  function resolveEffectiveLane(
    taskType: GatewayTaskType,
    lane?: GatewayLane,
  ): GatewayLane {
    if (lane !== undefined) {
      return lane;
    }
    return FOREGROUND_TASK_TYPES.includes(taskType)
      ? 'interactive'
      : 'background';
  }

  async function executeCandidateWithRetry(input: {
    readonly conversationId: string;
    readonly onSend?: () => void;
    readonly subTask?: string;
    readonly lane?: GatewayLane;
    readonly singleAttempt?: boolean;
    readonly allowLocalEndpointBypassAiGate?: boolean;
    readonly candidate: ResolvedModelCandidate;
    readonly request: ReturnType<typeof validateInvokeRequest>;
    readonly fallbackUsed: boolean;
    readonly timeoutMs: number;
    readonly idleTimeoutMs?: number;
    readonly hardTimeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly onEvent?: (event: GatewayStreamEvent) => void;
    readonly onDeltaEmitted?: () => void;
  }): Promise<ModelInvokeResponse> {
    const {
      candidate,
      request,
      subTask,
      fallbackUsed,
      timeoutMs,
      idleTimeoutMs,
      hardTimeoutMs,
      signal,
      onEvent,
      onDeltaEmitted,
    } = input;
    const providerId = candidate.provider.summary.id;
    const providerName = candidate.provider.summary.displayName;
    const providerKind = candidate.provider.summary.kind;
    const modelId = candidate.model.modelId;
    const protocol = candidate.effectiveProtocol;
    const attemptStartPerf = performance.now();

    const execution: ModelExecutionMeta = {
      reasoningLevel: request.reasoningLevel,
      providerId,
      providerName,
      providerKind,
      modelId,
      catalogModelId: candidate.model.id,
      protocol,
      fallbackUsed,
      visionFallbackUsed: candidate.visionFallbackUsed,
    };

    const budget = computeModelCallBudget({
      messages: request.messages,
      contextWindow: candidate.model.contextWindow,
      maxOutput: candidate.model.maxOutput,
      requestedMaxOutputTokens: request.maxOutputTokens,
    });
    let permit: SemaphorePermit;
    try {
      permit = await queue.acquirePermit({
        taskType: request.taskType,
        lane: input.lane,
        providerId,
        providerLimit: candidate.provider.summary.maxConcurrency,
        signal,
      });
    } catch (error) {
      const latencyMs = Math.max(
        0,
        Math.round(performance.now() - attemptStartPerf),
      );
      recordUsageLog({
        requestId: request.requestId,
        bookId: request.bookId ?? null,
        subTask: subTask ?? null,
        providerId,
        modelId,
        protocol,
        taskType: request.taskType,
        status: 'canceled',
        latencyMs,
        usage: {
          inputTokens: budget.inputTokens,
          outputTokens: 0,
          cacheHitTokens: 0,
          cacheWriteTokens: 0,
          usageEstimated: true,
        },
        errorCode: 'CANCELED',
        error,
      });
      throw error;
    }

    return await runWithPermit(
      permit,
      async () => {
        const scope = createCallAbortScope(
          { timeoutMs, idleTimeoutMs, hardTimeoutMs },
          signal,
        );
        let streamedText = '';
        let streamedThought = '';
        let emittedAnyDelta = false;

        try {
          let lastError: unknown = null;

          const retryLimit = input.singleAttempt ? 0 : maxRetries;
          for (let attempt = 0; attempt <= retryLimit; attempt += 1) {
            if (scope.signal.aborted) {
              throw (
                scope.signal.reason ?? new DOMException('Aborted', 'AbortError')
              );
            }

            try {
              const handleStreamEvent = (event: GatewayStreamEvent): void => {
                if (
                  event.type === 'text_delta' ||
                  event.type === 'thought_delta' ||
                  event.type === 'done' ||
                  event.type === 'error'
                ) {
                  permit.touch();
                }
                if (event.type === 'text_delta') {
                  streamedText += event.text;
                  scope.resetIdleTimer();
                  if (onEvent) {
                    emittedAnyDelta = true;
                    onDeltaEmitted?.();
                    onEvent({
                      type: 'text_delta',
                      text: redactor.redactKnownSecrets(event.text),
                    });
                  }
                } else if (event.type === 'thought_delta') {
                  streamedThought += event.text;
                  scope.resetIdleTimer();
                  if (onEvent) {
                    emittedAnyDelta = true;
                    onDeltaEmitted?.();
                    onEvent({
                      type: 'thought_delta',
                      text: redactor.redactKnownSecrets(event.text),
                    });
                  }
                } else if (event.type === 'done' && onEvent) {
                  onEvent({
                    ...event,
                    execution,
                  });
                }
              };

              const candidateIsLocal =
                input.allowLocalEndpointBypassAiGate === true &&
                isLocalHttpCandidate(candidate);
              const beforeSend = () => {
                scope.signal.throwIfAborted();
                if (request.bookId && !candidateIsLocal)
                  aiGate.assertBookAiAllowed(request.bookId, request.requestId);
                input.onSend?.();
              };
              if (request.bookId && !candidateIsLocal)
                aiGate.assertBookAiAllowed(request.bookId, request.requestId);
              const result =
                providerKind === 'acp'
                  ? await (() => {
                      if (!options.acpExecutor) {
                        throw new ModelServiceError({
                          statusCode: 503,
                          code: 'MODEL_UNAVAILABLE',
                          category: 'model_unavailable',
                          message:
                            'ACP executor is not configured on this server.',
                          retryable: false,
                          canSwitchModel: true,
                          requestId: request.requestId,
                        });
                      }
                      // ACP session/prompt has no output-token cap or temperature
                      // fields, so those options are intentionally absent from
                      // AcpModelCallOptions instead of being silently dropped.
                      return options.acpExecutor.execute({
                        beforeSend,
                        singleAttempt: input.singleAttempt,
                        providerId,
                        modelId,
                        messages: request.messages,
                        reasoningLevel: request.reasoningLevel,
                        idleTimeoutMs,
                        hardTimeoutMs,
                        signal: scope.signal,
                        onEvent: handleStreamEvent,
                      });
                    })()
                  : await executeHttpProtocolCall({
                      conversationId: input.conversationId,
                      beforeSend,
                      protocol: protocol!,
                      taskType: request.taskType,
                      baseUrl: candidate.resolvedBaseUrl!,
                      apiKey: candidate.provider.apiKey,
                      modelId,
                      messages: request.messages,
                      reasoningLevel: request.reasoningLevel,
                      maxOutputTokens: budget.effectiveMaxOutputTokens,
                      temperature: request.temperature,
                      idleTimeoutMs,
                      hardTimeoutMs,
                      signal: scope.signal,
                      redactor,
                      onEvent: handleStreamEvent,
                    });

              const latencyMs = Math.max(
                0,
                Math.round(performance.now() - attemptStartPerf),
              );
              recordUsageLog({
                requestId: request.requestId,
                bookId: request.bookId ?? null,
                subTask: subTask ?? null,
                providerId,
                modelId,
                protocol,
                taskType: request.taskType,
                status: 'succeeded',
                latencyMs,
                usage: result.usage,
                errorCode: null,
              });

              return {
                requestId: request.requestId,
                text: redactor.redactKnownSecrets(result.text),
                thought: redactor.redactKnownSecrets(result.thought),
                usage: result.usage,
                execution,
                latencyMs,
                idempotentReplay: false,
              };
            } catch (error) {
              lastError = error;

              if (scope.signal.aborted) {
                throw error;
              }

              const retryable =
                !emittedAnyDelta &&
                error instanceof UpstreamHttpError &&
                error.retryable;

              if (retryable && attempt < retryLimit) {
                const expDelay = Math.min(
                  maxRetryDelayMs,
                  baseRetryDelayMs * 2 ** attempt,
                );
                const delayMs =
                  error.retryAfterMs !== undefined
                    ? Math.min(maxRetryDelayMs, Math.max(0, error.retryAfterMs))
                    : expDelay;
                await sleepFn(delayMs, scope.signal);
                continue;
              }

              throw error;
            }
          }

          throw lastError ?? new Error('Model execution failed.');
        } catch (error) {
          const latencyMs = Math.max(
            0,
            Math.round(performance.now() - attemptStartPerf),
          );
          const timeoutKind = scope.timeoutKind();
          const timeoutErrorCode =
            timeoutKind === 'idle'
              ? 'IDLE_TIMEOUT'
              : timeoutKind === 'hard'
                ? 'HARD_TIMEOUT'
                : 'TIMEOUT';
          const isCanceled = scope.isParentAborted() && !scope.isTimedOut();
          const status: UsageLogStatus = isCanceled ? 'canceled' : 'failed';
          const errorCode = isCanceled
            ? 'CANCELED'
            : timeoutKind !== null
              ? timeoutErrorCode
              : error instanceof UpstreamHttpError
                ? error.errorCode
                : error instanceof AcpJsonRpcError
                  ? error.errorCode
                  : 'UPSTREAM_ERROR';

          recordUsageLog({
            requestId: request.requestId,
            bookId: request.bookId ?? null,
            subTask: subTask ?? null,
            providerId,
            modelId,
            protocol,
            taskType: request.taskType,
            status,
            latencyMs,
            usage: {
              inputTokens: estimateMessagesTokens(request.messages),
              outputTokens: estimateTextTokens(
                `${streamedThought}${streamedText}`,
              ),
              cacheHitTokens: 0,
              cacheWriteTokens: 0,
              usageEstimated: true,
            },
            errorCode,
            error,
          });

          if (timeoutKind !== null) {
            const timeoutMessage =
              timeoutKind === 'idle'
                ? `Model call went idle for ${idleTimeoutMs}ms.`
                : timeoutKind === 'hard'
                  ? `Model call exceeded the hard timeout of ${hardTimeoutMs}ms.`
                  : `Model call timed out after ${timeoutMs}ms.`;
            throw new UpstreamHttpError({
              message: timeoutMessage,
              retryable: true,
              errorCode: timeoutErrorCode,
            });
          }
          throw error;
        } finally {
          scope.cleanup();
        }
      },
      signal,
    );
  }

  async function invoke(
    rawRequest: ModelInvokeRequest,
    invokeOptions?: InvokeOptions,
  ): Promise<ModelInvokeResponse> {
    const request = validateInvokeRequest(rawRequest);
    const payloadHash = hashInvokePayload(
      request,
      invokeOptions?.researchEnhanced,
    );
    const existingInFlight = inFlightByRequestId.get(request.requestId);
    const completed = existingInFlight
      ? null
      : readCompletedIdempotency(request.requestId);
    const allowLocalBypass =
      invokeOptions?.allowLocalEndpointBypassAiGate === true;
    const isAiOff = Boolean(options.isAiEnabled && !options.isAiEnabled());
    let preResolvedSelection: ReturnType<typeof resolveSelection> | null = null;
    let bookAiGateError: unknown = null;

    if (request.bookId) {
      const purgedChatReplay =
        request.taskType === 'chat' &&
        !invokeOptions?.ephemeral &&
        completed?.payloadHash === payloadHash &&
        !db.prepare('SELECT 1 FROM books WHERE id=?').get(request.bookId);
      if (!purgedChatReplay) {
        if (allowLocalBypass) {
          try {
            aiGate.assertBookAiAllowed(request.bookId, request.requestId);
          } catch (error) {
            bookAiGateError = error;
          }
        } else {
          aiGate.assertBookAiAllowed(request.bookId, request.requestId);
        }
      }
    }

    if (isAiOff && !allowLocalBypass) {
      throw new ModelServiceError({
        statusCode: 503,
        code: 'MODEL_UNAVAILABLE',
        category: 'model_unavailable',
        message: 'Global AI switch is currently disabled (ai_off).',
        reason: 'ai_off',
        retryable: false,
        canSwitchModel: false,
        requestId: request.requestId,
      });
    }

    if (allowLocalBypass && (isAiOff || bookAiGateError !== null)) {
      preResolvedSelection = resolveSelection(
        request,
        invokeOptions?.researchEnhanced,
      );
      const localCandidates =
        preResolvedSelection.candidates.filter(isLocalHttpCandidate);
      if (localCandidates.length === 0) {
        if (bookAiGateError !== null) {
          throw bookAiGateError;
        }
        throw new ModelServiceError({
          statusCode: 503,
          code: 'MODEL_UNAVAILABLE',
          category: 'model_unavailable',
          message: 'Global AI switch is currently disabled (ai_off).',
          reason: 'ai_off',
          retryable: false,
          canSwitchModel: false,
          requestId: request.requestId,
        });
      }
      preResolvedSelection = {
        ...preResolvedSelection,
        model: localCandidates[0]!.model,
        candidates: localCandidates,
      };
    }

    // 1. Check in-flight idempotency first.
    if (existingInFlight) {
      if (
        existingInFlight.payloadHash !== payloadHash ||
        existingInFlight.ephemeral !== !!invokeOptions?.ephemeral
      ) {
        throw new ModelServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          category: 'network',
          message: `Request "${request.requestId}" is already in flight with a different payload.`,
          retryable: false,
          requestId: request.requestId,
        });
      }
      if (invokeOptions?.signal?.aborted) {
        throw new ModelServiceError({
          statusCode: 499,
          code: 'TASK_FAILED',
          category: 'task_failed',
          message: 'Model invocation was canceled by caller.',
          retryable: true,
          requestId: request.requestId,
        });
      }
      return existingInFlight.attachCaller({
        signal: invokeOptions?.signal,
        onEvent: invokeOptions?.onEvent,
        isPrimary: false,
      }).promise;
    }

    // 2. Check completed idempotency in SQLite.
    if (completed) {
      if (completed.payloadHash !== payloadHash || invokeOptions?.ephemeral) {
        throw new ModelServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          category: 'network',
          message: `Request "${request.requestId}" was already completed with a different payload.`,
          retryable: false,
          requestId: request.requestId,
        });
      }
      const replayed: ModelInvokeResponse = {
        ...completed.response,
        idempotentReplay: true,
      };
      replayResultAsStream(replayed, invokeOptions?.onEvent);
      return replayed;
    }

    // 3. Resolve candidates strictly without silent logical model swapping.
    const {
      model,
      providerFallbackUsed,
      reasoningLevel,
      candidates: eligibleCandidates,
    } = preResolvedSelection ??
    resolveSelection(request, invokeOptions?.researchEnhanced);

    const effectiveLane = resolveEffectiveLane(
      request.taskType,
      invokeOptions?.lane,
    );
    const hasExplicitTimeout =
      invokeOptions?.timeoutMs !== undefined ||
      invokeOptions?.idleTimeoutMs !== undefined ||
      invokeOptions?.hardTimeoutMs !== undefined;
    const useDefaultInteractiveIdle =
      !hasExplicitTimeout &&
      options.defaultTimeoutMs === undefined &&
      (invokeOptions?.onEvent !== undefined || effectiveLane === 'interactive');
    const timeoutMs = invokeOptions?.timeoutMs ?? defaultTimeoutMs;
    const idleTimeoutMs = useDefaultInteractiveIdle
      ? readInteractiveIdleTimeoutMs()
      : invokeOptions?.idleTimeoutMs;
    const hardTimeoutMs = useDefaultInteractiveIdle
      ? Math.max(idleTimeoutMs! * 6, 600_000)
      : invokeOptions?.hardTimeoutMs;
    const sharedController = new AbortController();
    const activeCallers = new Set<CoalescedCaller>();
    let primaryCaller: CoalescedCaller | null = null;

    if (invokeOptions?.signal?.aborted) {
      sharedController.abort(
        invokeOptions.signal.reason ??
          new DOMException('Aborted', 'AbortError'),
      );
    }

    const createCanceledError = (): ModelServiceError =>
      new ModelServiceError({
        statusCode: 499,
        code: 'TASK_FAILED',
        category: 'task_failed',
        message: 'Model invocation was canceled by caller.',
        retryable: true,
        requestId: request.requestId,
      });

    const runPromise = (async (): Promise<ModelInvokeResponse> => {
      const conversationId = invokeOptions?.conversationId ?? randomUUID();
      let lastError: unknown = null;

      for (let idx = 0; idx < eligibleCandidates.length; idx += 1) {
        const candidate = eligibleCandidates[idx]!;
        const fallbackUsed = providerFallbackUsed || idx > 0;
        let candidateEmittedDelta = false;

        try {
          const result = await executeCandidateWithRetry({
            conversationId,
            subTask: invokeOptions?.subTask,
            lane: invokeOptions?.lane,
            singleAttempt: invokeOptions?.singleAttempt,
            onSend: invokeOptions?.onSend,
            allowLocalEndpointBypassAiGate:
              invokeOptions?.allowLocalEndpointBypassAiGate,
            candidate,
            request: { ...request, model: model.id, reasoningLevel },
            fallbackUsed,
            timeoutMs,
            idleTimeoutMs,
            hardTimeoutMs,
            signal: sharedController.signal,
            onEvent: invokeOptions?.onEvent
              ? (event) => {
                  if (primaryCaller && !primaryCaller.aborted) {
                    invokeOptions.onEvent!(event);
                  }
                }
              : undefined,
            onDeltaEmitted: () => {
              candidateEmittedDelta = true;
            },
          });
          if (!invokeOptions?.ephemeral)
            saveCompletedIdempotency(request.requestId, payloadHash, result);
          return result;
        } catch (error) {
          lastError = error;

          if (sharedController.signal.aborted) {
            throw createCanceledError();
          }
          if (
            error instanceof ModelServiceError &&
            (error.reason ||
              error.code === 'NOT_FOUND' ||
              error.code === 'SUBMISSION_CONFLICT')
          )
            throw error;

          if (
            error instanceof AcpJsonRpcError &&
            error.errorCode === 'ACP_TOOL_CALL_FORBIDDEN'
          )
            throw new ChatOnlyViolationError(request.requestId);

          if (error instanceof AcpJsonRpcError) {
            const guidance = describeAcpManualSwitchGuidance(error, redactor);
            if (guidance !== null) {
              // Strict manual account switching: never silently fall back to another AGY account.
              throw new ModelServiceError({
                statusCode: 503,
                code: 'MODEL_UNAVAILABLE',
                category: 'model_unavailable',
                message: guidance,
                retryable: false,
                canSwitchModel: true,
                upstreamCode: error.errorCode,
                requestId: request.requestId,
              });
            }
          }

          // Fallback ONLY before any stream deltas were emitted and when failing provider explicitly allows fallback.
          const hasNextProvider = idx + 1 < eligibleCandidates.length;
          if (
            !candidateEmittedDelta &&
            !invokeOptions?.singleAttempt &&
            !(
              error instanceof UpstreamHttpError &&
              error.errorCode === 'HTTP_TOOL_CALL_FORBIDDEN'
            ) &&
            candidate.provider.summary.allowFallback &&
            hasNextProvider
          ) {
            continue;
          }

          const sanitizedMessage =
            error instanceof UpstreamHttpError
              ? redactor.redact(error.message)
              : redactor.redactError(error);

          throw new ModelServiceError({
            statusCode: 503,
            code: 'MODEL_UNAVAILABLE',
            category: 'model_unavailable',
            message: `Model "${model.modelId}" failed on provider "${candidate.provider.summary.displayName}": ${sanitizedMessage}`,
            retryable:
              error instanceof UpstreamHttpError
                ? error.retryable
                : error instanceof AcpJsonRpcError &&
                    (error.errorCode === 'IDLE_TIMEOUT' ||
                      error.errorCode === 'HARD_TIMEOUT' ||
                      error.errorCode === 'TIMEOUT')
                  ? error.retryable
                  : false,
            upstreamCode:
              error instanceof UpstreamHttpError
                ? error.errorCode
                : error instanceof AcpJsonRpcError &&
                    (error.errorCode === 'IDLE_TIMEOUT' ||
                      error.errorCode === 'HARD_TIMEOUT' ||
                      error.errorCode === 'TIMEOUT')
                  ? error.errorCode
                  : undefined,
            canSwitchModel: true,
            requestId: request.requestId,
          });
        }
      }

      throw new ModelServiceError({
        statusCode: 503,
        code: 'MODEL_UNAVAILABLE',
        category: 'model_unavailable',
        message: redactor.redactError(lastError),
        retryable: false,
        canSwitchModel: true,
        requestId: request.requestId,
      });
    })();

    // Prevent unhandled rejections if all coalesced callers already detached/aborted.
    const settledRunPromise = runPromise.catch(() => undefined);

    const record: InFlightRecord = {
      payloadHash,
      ephemeral: !!invokeOptions?.ephemeral,
      sharedController,
      activeCallers,
      promise: runPromise,
      attachCaller(callerOpts) {
        const caller: CoalescedCaller = {
          aborted: false,
          onEvent: callerOpts.onEvent,
        };
        activeCallers.add(caller);

        const callerPromise = new Promise<ModelInvokeResponse>(
          (resolve, reject) => {
            let settled = false;

            const cleanupListener = (): void => {
              if (callerOpts.signal) {
                callerOpts.signal.removeEventListener('abort', onCallerAbort);
              }
            };

            const onCallerAbort = (): void => {
              if (settled) {
                return;
              }
              settled = true;
              caller.aborted = true;
              activeCallers.delete(caller);
              cleanupListener();

              if (activeCallers.size === 0) {
                if (inFlightByRequestId.get(request.requestId) === record) {
                  inFlightByRequestId.delete(request.requestId);
                }
                if (!sharedController.signal.aborted) {
                  sharedController.abort(
                    callerOpts.signal?.reason ??
                      new DOMException('Aborted', 'AbortError'),
                  );
                }
                // Wait for shared cleanup (slot release + canceled usage log) before rejecting the final caller.
                void settledRunPromise.then(() => {
                  reject(createCanceledError());
                });
              } else {
                reject(createCanceledError());
              }
            };

            if (callerOpts.signal) {
              if (callerOpts.signal.aborted) {
                onCallerAbort();
                return;
              }
              callerOpts.signal.addEventListener('abort', onCallerAbort, {
                once: true,
              });
            }

            runPromise.then(
              (sharedResult) => {
                if (settled) {
                  return;
                }
                settled = true;
                activeCallers.delete(caller);
                cleanupListener();

                if (callerOpts.isPrimary) {
                  resolve(sharedResult);
                } else {
                  const replayed: ModelInvokeResponse = {
                    ...sharedResult,
                    idempotentReplay: true,
                  };
                  replayResultAsStream(replayed, callerOpts.onEvent);
                  resolve(replayed);
                }
              },
              (err) => {
                if (settled) {
                  return;
                }
                settled = true;
                activeCallers.delete(caller);
                cleanupListener();
                reject(err);
              },
            );
          },
        );

        return { caller, promise: callerPromise };
      },
    };

    if (!sharedController.signal.aborted) {
      inFlightByRequestId.set(request.requestId, record);
    }

    void settledRunPromise.finally(() => {
      if (inFlightByRequestId.get(request.requestId) === record) {
        inFlightByRequestId.delete(request.requestId);
      }
    });

    const attachedPrimary = record.attachCaller({
      signal: invokeOptions?.signal,
      onEvent: invokeOptions?.onEvent,
      isPrimary: true,
    });
    primaryCaller = attachedPrimary.caller;

    return attachedPrimary.promise;
  }

  function getQueueSnapshot(): ConcurrencyQueueSnapshot {
    return queue.getSnapshot();
  }

  function getConcurrencySnapshot(): ConcurrencyQueueSnapshot {
    return queue.getSnapshot();
  }

  function waitForForegroundDrain(
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<void> {
    return queue.waitForForegroundDrain(signal, timeoutMs);
  }

  return {
    resolver,
    validateModelSelection,
    assertRequestAvailable,
    invalidateIdempotencyForPrefix,
    invoke,
    listUsageLogs,
    getQueueSnapshot,
    getConcurrencySnapshot,
    waitForForegroundDrain,
  };
}

export type ModelGatewayService = ReturnType<typeof createModelGatewayService>;
