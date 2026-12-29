import { Agent } from 'undici';
import type { OcrModel } from '@qiandu/shared';
import { redactSecrets } from '../secrets/redaction.ts';
import {
  OcrEngineError,
  type OcrEngine,
  type OcrRecognizePageInput,
  type OcrRecognizePageResult,
  type OcrRuntimeConfig,
  type OcrTestConnectionResult,
} from './ocr-engine.ts';
import { parsePaddleOcrResultPayload } from './wordbox-layout.ts';

// Object storage may take longer than Node's 250 ms to connect over IPv4
// before trying an unreachable IPv6 address. Keep the overall job deadline.
const resultDispatcher = new Agent({
  autoSelectFamily: true,
  autoSelectFamilyAttemptTimeout: 3000,
});

// Minimal valid 1x1 white PNG (67 bytes) for sanitized connectivity probes.
const CONNECTIVITY_PROBE_PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
    'base64',
  ),
);

const TERMINAL_SUCCESS_STATES = new Set([
  'done',
  'succeeded',
  'success',
  'completed',
  'finished',
]);

const TERMINAL_FAILURE_STATES = new Set([
  'failed',
  'error',
  'canceled',
  'cancelled',
]);

const PENDING_STATES = new Set([
  'pending',
  'queued',
  'running',
  'processing',
  'in_progress',
  'submitted',
  'waiting',
  'created',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const GCP_METADATA_HOST = ['metadata', 'google', 'internal'].join('.');
const PRIVATE_HOST_SUFFIXES = [
  'localhost',
  'local',
  'lan',
  'internal',
  'arpa',
] as const;

function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function parseIpv4Octets(
  host: string,
): readonly [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const val = Number(part);
    if (!Number.isInteger(val) || val < 0 || val > 255) {
      return null;
    }
    nums.push(val);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseIpv6Groups(host: string): readonly number[] | null {
  if (!host.includes(':')) {
    return null;
  }
  const zoneIdx = host.indexOf('%');
  const withoutZone = zoneIdx === -1 ? host : host.slice(0, zoneIdx);
  const doubleColonParts = withoutZone.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSegmentList = (raw: string): number[] | null => {
    if (raw.length === 0) {
      return [];
    }
    const tokens = raw.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (i === tokens.length - 1 && tok.includes('.')) {
        const v4 = parseIpv4Octets(tok);
        if (!v4) {
          return null;
        }
        out.push(((v4[0] << 8) | v4[1]) >>> 0);
        out.push(((v4[2] << 8) | v4[3]) >>> 0);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) {
        return null;
      }
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]!);
    return groups !== null && groups.length === 8 ? groups : null;
  }

  const left = parseSegmentList(doubleColonParts[0]!);
  const right = parseSegmentList(doubleColonParts[1]!);
  if (left === null || right === null) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function extractMappedIpv4(
  groups: readonly number[],
): readonly [number, number, number, number] | null {
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return [
      (groups[6]! >> 8) & 0xff,
      groups[6]! & 0xff,
      (groups[7]! >> 8) & 0xff,
      groups[7]! & 0xff,
    ];
  }
  return null;
}

function isBlockedMetadataIpv4(
  octets: readonly [number, number, number, number],
): boolean {
  const [a, b] = octets;
  // Cloud metadata / IPv4 link-local (169.254.0.0/16) and unspecified (0.0.0.0/8).
  return (a === 169 && b === 254) || a === 0;
}

function isLoopbackOrPrivateIpv4(
  octets: readonly [number, number, number, number],
): boolean {
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254)
  );
}

function isBlockedMetadataHost(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  if (normalized === GCP_METADATA_HOST || normalized === 'metadata.goog') {
    return true;
  }

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4 !== null) {
    return isBlockedMetadataIpv4(ipv4);
  }

  const ipv6 = parseIpv6Groups(normalized);
  if (ipv6 !== null) {
    // Unspecified ::
    if (ipv6.every((g) => g === 0)) {
      return true;
    }
    // IPv6 link-local fe80::/10 (0xfe80..0xfebf)
    if ((ipv6[0]! & 0xffc0) === 0xfe80) {
      return true;
    }
    // AWS IPv6 metadata endpoint fd00:ec2::254
    if (
      ipv6[0] === 0xfd00 &&
      ipv6[1] === 0x0ec2 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0 &&
      ipv6[6] === 0 &&
      ipv6[7] === 0x0254
    ) {
      return true;
    }
    const mapped = extractMappedIpv4(ipv6);
    if (mapped !== null) {
      return isBlockedMetadataIpv4(mapped);
    }
  }

  return false;
}

function isLoopbackOrPrivateHost(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  if (normalized === 'localhost') {
    return true;
  }
  for (const suffix of PRIVATE_HOST_SUFFIXES) {
    if (normalized.endsWith(`.${suffix}`)) {
      return true;
    }
  }

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4 !== null) {
    return isLoopbackOrPrivateIpv4(ipv4);
  }

  const ipv6 = parseIpv6Groups(normalized);
  if (ipv6 !== null) {
    const allPrefixZero =
      ipv6[0] === 0 &&
      ipv6[1] === 0 &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0 &&
      ipv6[6] === 0;
    if (allPrefixZero && (ipv6[7] === 0 || ipv6[7] === 1)) {
      return true;
    }
    // IPv6 link-local fe80::/10
    if ((ipv6[0]! & 0xffc0) === 0xfe80) {
      return true;
    }
    // IPv6 ULA fc00::/7 (0xfc00..0xfdff)
    if ((ipv6[0]! & 0xfe00) === 0xfc00) {
      return true;
    }
    const mapped = extractMappedIpv4(ipv6);
    if (mapped !== null) {
      return isLoopbackOrPrivateIpv4(mapped);
    }
  }

  return false;
}

/**
 * Validates and normalizes an OCR service baseUrl.
 * Allows http/https including 127.0.0.1 and self-hosted LAN addresses, while rejecting
 * embedded credentials, query/hash components, and cloud metadata endpoints (169.254.169.254).
 */
export function validateOcrBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new Error('OCR baseUrl must be a non-empty HTTP or HTTPS URL.');
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(
      'OCR baseUrl must not include query parameters (?) or hash fragments (#).',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('OCR baseUrl is not a valid URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('OCR baseUrl must use the http:// or https:// scheme.');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error(
      'OCR baseUrl must not contain embedded username:password credentials.',
    );
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error(
      'OCR baseUrl must not include query parameters (?) or hash fragments (#).',
    );
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    throw new Error(
      'OCR baseUrl targets a blocked metadata or unspecified address.',
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

export function validateResultJsonUrl(
  rawUrl: string,
  baseUrl: string,
  label = 'PaddleOCR',
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new OcrEngineError({
      category: 'upstream',
      message: `${label} returned a malformed resultUrl.`,
      retryable: false,
    });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OcrEngineError({
      category: 'upstream',
      message: `${label} resultUrl must use http:// or https://.`,
      retryable: false,
    });
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new OcrEngineError({
      category: 'upstream',
      message: `${label} resultUrl must not contain embedded credentials.`,
      retryable: false,
    });
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    throw new OcrEngineError({
      category: 'upstream',
      message: `${label} resultUrl targets a blocked address.`,
      retryable: false,
    });
  }

  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrl.trim());
  } catch {
    throw new OcrEngineError({
      category: 'upstream',
      message: 'OCR baseUrl is not a valid URL.',
      retryable: false,
    });
  }

  if (
    !isLoopbackOrPrivateHost(parsedBase.hostname) &&
    isLoopbackOrPrivateHost(parsed.hostname)
  ) {
    throw new OcrEngineError({
      category: 'upstream',
      message: `${label} resultUrl cannot target a loopback or private address from a public OCR endpoint.`,
      retryable: false,
    });
  }

  return parsed;
}

function sanitizeMessage(raw: string, apiKey: string): string {
  const scrubbed = redactSecrets(raw, apiKey ? [apiKey] : undefined)
    .replace(/\s+/g, ' ')
    .trim();
  return scrubbed.length > 240 ? `${scrubbed.slice(0, 240)}…` : scrubbed;
}

function createDeadlineContext(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): {
  readonly signal: AbortSignal;
  readonly isTimedOut: () => boolean;
  readonly isExternallyAborted: () => boolean;
  readonly remainingMs: () => number;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const deadlineMs = Date.now() + Math.max(1, timeoutMs);
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason ??
        new DOMException('OCR request aborted.', 'AbortError'),
    );
  };

  if (externalSignal?.aborted) {
    onExternalAbort();
  } else if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort(new Error(`PaddleOCR 请求超时（${timeoutMs}ms）。`));
    },
    Math.max(1, timeoutMs),
  );

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    isExternallyAborted: () => Boolean(externalSignal?.aborted),
    remainingMs: () => Math.max(0, deadlineMs - Date.now()),
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError'),
    );
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const DEFAULT_RATE_LIMIT_BACKOFF_MS = [3_000, 8_000, 15_000] as const;
const MAX_RETRY_AFTER_MS = 30_000;

interface PaddleOcrAdapterOptions {
  readonly rateLimitBackoffMs?: readonly number[];
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (headerValue === null) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds)) {
      return null;
    }
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, seconds * 1000));
  }
  const timestampMs = Date.parse(trimmed);
  if (Number.isNaN(timestampMs)) {
    return null;
  }
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, timestampMs - Date.now()));
}

function extractBodyCode(parsed: Record<string, unknown>): number | null {
  const rawCode = parsed.code;
  if (typeof rawCode === 'number' && Number.isSafeInteger(rawCode)) {
    return rawCode;
  }
  if (typeof rawCode === 'string') {
    const trimmed = rawCode.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const asNum = Number(trimmed);
      if (Number.isSafeInteger(asNum)) {
        return asNum;
      }
    }
  }
  return null;
}

function isRateLimitOrQueueFull(
  status: number,
  bodyCode: number | null,
  rawDetail: string,
): boolean {
  if (status === 429) {
    return true;
  }
  if (status === 400) {
    return (
      bodyCode === 10010 ||
      /队列已满|queue\s*(?:is\s*)?full|too\s*many\s*requests/i.test(rawDetail)
    );
  }
  return false;
}

function pickErrorMessageField(parsed: Record<string, unknown>): string | null {
  for (const key of ['message', 'errorMsg', 'msg', 'error'] as const) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  if (
    isRecord(parsed.error) &&
    typeof parsed.error.message === 'string' &&
    parsed.error.message.trim().length > 0
  ) {
    return parsed.error.message;
  }
  return null;
}

async function parseErrorResponse(
  response: Response,
  apiKey: string,
): Promise<{
  readonly detail: string;
  readonly rawDetail: string;
  readonly bodyCode: number | null;
  readonly retryAfterMs: number | null;
}> {
  const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
  const fallback = {
    detail: `HTTP ${response.status}`,
    rawDetail: `HTTP ${response.status}`,
    bodyCode: null,
    retryAfterMs,
  } as const;
  let rawText: string;
  try {
    rawText = await response.text();
  } catch {
    return fallback;
  }
  if (rawText.trim().length === 0) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (isRecord(parsed)) {
      const bodyCode = extractBodyCode(parsed);
      const rawDetail = pickErrorMessageField(parsed) ?? rawText;
      return {
        detail: sanitizeMessage(rawDetail, apiKey),
        rawDetail,
        bodyCode,
        retryAfterMs,
      };
    }
  } catch {
    // Plain-text error body.
  }
  return {
    detail: sanitizeMessage(rawText, apiKey),
    rawDetail: rawText,
    bodyCode: null,
    retryAfterMs,
  };
}

async function classifyHttpErrorWithMeta(
  response: Response,
  stageLabel: string,
  apiKey: string,
): Promise<{
  readonly error: OcrEngineError;
  readonly retryAfterMs: number | null;
}> {
  const { detail, rawDetail, bodyCode, retryAfterMs } =
    await parseErrorResponse(response, apiKey);
  const status = response.status;

  if (status === 401 || status === 403) {
    return {
      error: new OcrEngineError({
        category: 'auth',
        code: 'UNAUTHORIZED',
        statusCode: status,
        retryable: false,
        message: `PaddleOCR authentication failed (${status}) during ${stageLabel}: ${detail}`,
      }),
      retryAfterMs,
    };
  }

  if (status === 404 && /model/i.test(rawDetail)) {
    return {
      error: new OcrEngineError({
        category: 'model_unavailable',
        code: 'MODEL_UNAVAILABLE',
        statusCode: status,
        retryable: false,
        message: `PaddleOCR model unavailable (${status}): ${detail}`,
      }),
      retryAfterMs,
    };
  }

  if (isRateLimitOrQueueFull(status, bodyCode, rawDetail)) {
    return {
      error: new OcrEngineError({
        category: 'upstream',
        code: 'RATE_LIMITED',
        statusCode: status,
        retryable: true,
        message: `PaddleOCR rate limited (${status}${bodyCode !== null ? `/code ${bodyCode}` : ''}) during ${stageLabel}: ${detail}`,
      }),
      retryAfterMs,
    };
  }

  return {
    error: new OcrEngineError({
      category: 'upstream',
      code: 'UPSTREAM_ERROR',
      statusCode: status,
      retryable: status >= 500,
      message: `PaddleOCR upstream error (${status}) during ${stageLabel}: ${detail}`,
    }),
    retryAfterMs,
  };
}

async function classifyHttpError(
  response: Response,
  stageLabel: string,
  apiKey: string,
): Promise<OcrEngineError> {
  const { error } = await classifyHttpErrorWithMeta(
    response,
    stageLabel,
    apiKey,
  );
  return error;
}

const connectionErrors = new Set([
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);
const readErrors = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

function networkCode(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  if (!isRecord(cause)) return '';
  if (cause.message === 'unexpected redirect') return 'REDIRECT_BLOCKED';
  return typeof cause.code === 'string' &&
    /^[A-Z][A-Z0-9_]{1,60}$/.test(cause.code)
    ? cause.code
    : '';
}

function classifyNetworkOrAbortError(
  error: unknown,
  ctx: ReturnType<typeof createDeadlineContext>,
  apiKey: string,
  timeoutMs: number,
  stage = '轮询任务',
): OcrEngineError {
  if (error instanceof OcrEngineError) {
    return error;
  }
  if (ctx.isExternallyAborted()) {
    return new OcrEngineError({
      category: 'network',
      code: 'TASK_FAILED',
      retryable: false,
      isAbort: true,
      message: 'PaddleOCR request was canceled.',
    });
  }
  if (ctx.isTimedOut()) {
    return new OcrEngineError({
      category: 'network',
      code: 'UPSTREAM_ERROR',
      retryable: true,
      isTimeout: true,
      message: `PaddleOCR ${stage}超时（${timeoutMs}ms）。`,
    });
  }
  const code = networkCode(error);
  const detail =
    code || (error instanceof Error ? error.message : '网络连接失败');
  return new OcrEngineError({
    category: 'network',
    code: 'UPSTREAM_ERROR',
    retryable: code !== 'REDIRECT_BLOCKED',
    message: `PaddleOCR ${stage}失败（${sanitizeMessage(detail, apiKey)}）`,
  });
}

function buildOptionalPayloadForModel(
  model: OcrModel,
): Record<string, unknown> {
  if (model.startsWith('PaddleOCR-VL-')) {
    return {
      useDocOrientationClassify: false,
      useDocUnwarping: false,
      useLayoutDetection: true,
    };
  }
  return {
    returnWordBox: true,
    useDocOrientationClassify: false,
    useDocUnwarping: false,
  };
}

function extractJobId(body: unknown): string | null {
  if (!isRecord(body)) {
    return null;
  }
  const source = isRecord(body.data) ? body.data : body;
  const candidate = source.jobId ?? source.id ?? source.job_id;
  if (typeof candidate === 'string' && candidate.trim().length > 0) {
    return candidate.trim();
  }
  if (typeof candidate === 'number' && Number.isFinite(candidate)) {
    return String(candidate);
  }
  return null;
}

function extractPollEnvelope(body: unknown): {
  readonly state: string;
  readonly resultJsonUrl: string | null;
  readonly inlineResult: unknown;
  readonly errorMessage: string | null;
} {
  if (!isRecord(body)) {
    return {
      state: '',
      resultJsonUrl: null,
      inlineResult: null,
      errorMessage: 'Malformed PaddleOCR poll payload.',
    };
  }
  const source = isRecord(body.data) ? body.data : body;
  const rawState = source.state ?? source.status ?? '';
  const state =
    typeof rawState === 'string' ? rawState.trim().toLowerCase() : '';

  let resultJsonUrl: string | null = null;
  if (
    isRecord(source.resultUrl) &&
    typeof source.resultUrl.jsonUrl === 'string'
  ) {
    resultJsonUrl = source.resultUrl.jsonUrl;
  } else if (typeof source.jsonUrl === 'string') {
    resultJsonUrl = source.jsonUrl;
  } else if (typeof source.resultUrl === 'string') {
    resultJsonUrl = source.resultUrl;
  }

  const inlineResult =
    source.result !== undefined
      ? source.result
      : source.ocrResults !== undefined ||
          source.layoutParsingResults !== undefined ||
          source.prunedResult !== undefined ||
          source.words !== undefined ||
          source.lines !== undefined ||
          source.blocks !== undefined
        ? source
        : null;

  const rawErr =
    source.errorMsg ??
    source.errorMessage ??
    source.message ??
    source.msg ??
    body.errorMsg ??
    body.message ??
    body.msg;
  const errorMessage =
    typeof rawErr === 'string' && rawErr.trim().length > 0 ? rawErr : null;

  return {
    state,
    resultJsonUrl,
    inlineResult,
    errorMessage,
  };
}

function parseJsonOrJsonl(rawText: string): unknown {
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (trimmed.length === 0) {
    throw new OcrEngineError({
      category: 'upstream',
      message: 'PaddleOCR resultUrl returned an empty JSON payload.',
      retryable: true,
    });
  }

  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // Fall back to line-by-line JSONL parsing when multiple JSON lines are present.
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) {
    throw new OcrEngineError({
      category: 'upstream',
      message: 'PaddleOCR resultUrl returned invalid JSON.',
      retryable: true,
    });
  }

  const entries: unknown[] = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line) as unknown);
    } catch {
      throw new OcrEngineError({
        category: 'upstream',
        message: 'PaddleOCR resultUrl returned invalid JSONL.',
        retryable: true,
      });
    }
  }
  return entries;
}

export function createPaddleOcrAdapter(
  options?: PaddleOcrAdapterOptions,
): OcrEngine {
  const rateLimitBackoffMs =
    options?.rateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS;

  async function submitAndPollJob(
    input: {
      readonly imageBytes: Uint8Array;
      readonly filename: string;
      readonly config: OcrRuntimeConfig;
    },
    externalSignal: AbortSignal | undefined,
    submitOptions: { readonly allowRateLimitRetry: boolean },
  ): Promise<{ readonly jobId: string; readonly rawResult: unknown }> {
    const { config } = input;
    const normalizedBaseUrl = validateOcrBaseUrl(config.baseUrl);
    const baseOrigin = new URL(normalizedBaseUrl).origin;
    const jobsEndpoint = `${normalizedBaseUrl}/api/v2/ocr/jobs`;
    const authHeader = `Bearer ${config.apiKey}`;
    const ctx = createDeadlineContext(config.timeoutMs, externalSignal);

    async function request(
      stage: string,
      url: string,
      init: RequestInit & { dispatcher?: Agent },
    ): Promise<Response> {
      try {
        try {
          return await fetch(url, init);
        } catch (error) {
          const code = networkCode(error);
          // A POST may have created a billable job. Only retry it before connection.
          const safe =
            connectionErrors.has(code) ||
            (init.method === 'GET' && readErrors.has(code));
          if (!safe || ctx.signal.aborted || ctx.remainingMs() <= 250)
            throw error;
          await sleepWithSignal(250, ctx.signal);
          return await fetch(url, init);
        }
      } catch (error) {
        throw classifyNetworkOrAbortError(
          error,
          ctx,
          config.apiKey,
          config.timeoutMs,
          stage,
        );
      }
    }

    try {
      // 1. Submit async OCR job via multipart/form-data (never follows redirects so API keys cannot leak).
      const imageBlob = new Blob([Uint8Array.from(input.imageBytes)], {
        type: 'image/png',
      });
      const serializedOptionalPayload = JSON.stringify(
        buildOptionalPayloadForModel(config.model),
      );
      let submitRes: Response;
      for (let attempt = 0; ; attempt += 1) {
        const form = new FormData();
        form.append('file', imageBlob, input.filename);
        form.append('model', config.model);
        form.append('optionalPayload', serializedOptionalPayload);

        submitRes = await request('提交任务', jobsEndpoint, {
          method: 'POST',
          headers: {
            authorization: authHeader,
            accept: 'application/json',
          },
          body: form,
          redirect: 'error',
          signal: ctx.signal,
        });

        if (submitRes.ok) {
          break;
        }

        const { error, retryAfterMs } = await classifyHttpErrorWithMeta(
          submitRes,
          'job submission',
          config.apiKey,
        );

        if (ctx.isExternallyAborted() || ctx.isTimedOut()) {
          throw classifyNetworkOrAbortError(
            ctx.signal.reason,
            ctx,
            config.apiKey,
            config.timeoutMs,
            '提交任务',
          );
        }

        const canRetryRateLimit =
          submitOptions.allowRateLimitRetry &&
          error.code === 'RATE_LIMITED' &&
          attempt < rateLimitBackoffMs.length;

        if (!canRetryRateLimit) {
          throw error;
        }

        const baseDelayMs = Math.max(0, rateLimitBackoffMs[attempt]!);
        const waitMs = Math.max(baseDelayMs, retryAfterMs ?? 0);
        if (ctx.remainingMs() <= waitMs) {
          throw error;
        }

        try {
          await sleepWithSignal(waitMs, ctx.signal);
        } catch (sleepError) {
          throw classifyNetworkOrAbortError(
            sleepError,
            ctx,
            config.apiKey,
            config.timeoutMs,
            '提交任务',
          );
        }
      }

      let submitJson: unknown;
      try {
        submitJson = await submitRes.json();
      } catch {
        throw new OcrEngineError({
          category: 'upstream',
          message: 'PaddleOCR returned invalid JSON on job submission.',
          retryable: true,
        });
      }

      const jobId = extractJobId(submitJson);
      if (!jobId) {
        throw new OcrEngineError({
          category: 'upstream',
          message: 'PaddleOCR job submission response did not include a jobId.',
          retryable: false,
        });
      }

      // 2. Poll GET <baseUrl>/api/v2/ocr/jobs/<jobId> until terminal state.
      const pollUrl = `${jobsEndpoint}/${encodeURIComponent(jobId)}`;
      while (true) {
        const pollRes = await request('轮询任务', pollUrl, {
          method: 'GET',
          headers: {
            authorization: authHeader,
            accept: 'application/json',
          },
          redirect: 'error',
          signal: ctx.signal,
        });

        if (!pollRes.ok) {
          throw await classifyHttpError(pollRes, 'job polling', config.apiKey);
        }

        let pollJson: unknown;
        try {
          pollJson = await pollRes.json();
        } catch {
          throw new OcrEngineError({
            category: 'upstream',
            message:
              'PaddleOCR returned invalid JSON while polling job status.',
            retryable: true,
          });
        }

        const envelope = extractPollEnvelope(pollJson);
        if (TERMINAL_FAILURE_STATES.has(envelope.state)) {
          const safeDetail = envelope.errorMessage
            ? sanitizeMessage(envelope.errorMessage, config.apiKey)
            : `Job terminated with state "${envelope.state}".`;
          throw new OcrEngineError({
            category: 'task_failed',
            code: 'TASK_FAILED',
            retryable: true,
            message: `PaddleOCR job failed: ${safeDetail}`,
          });
        }

        if (TERMINAL_SUCCESS_STATES.has(envelope.state)) {
          if (envelope.resultJsonUrl !== null) {
            const parsedResultUrl = validateResultJsonUrl(
              envelope.resultJsonUrl,
              normalizedBaseUrl,
            );
            const resultHeaders: Record<string, string> = {
              accept:
                'application/json, application/x-ndjson;q=0.9, text/plain;q=0.8',
            };
            // NEVER forward OCR API key to a third-party/cross-origin pre-signed resultUrl!
            if (parsedResultUrl.origin === baseOrigin) {
              resultHeaders.authorization = authHeader;
            }

            const downloadRes = await request(
              '下载结果',
              parsedResultUrl.toString(),
              {
                method: 'GET',
                headers: resultHeaders,
                dispatcher: resultDispatcher,
                redirect: 'error',
                signal: ctx.signal,
              },
            );

            if (!downloadRes.ok) {
              throw await classifyHttpError(
                downloadRes,
                'result download',
                config.apiKey,
              );
            }

            let downloadedText: string;
            try {
              downloadedText = await downloadRes.text();
            } catch (error) {
              throw classifyNetworkOrAbortError(
                error,
                ctx,
                config.apiKey,
                config.timeoutMs,
                '读取结果',
              );
            }

            const downloadedPayload = parseJsonOrJsonl(downloadedText);
            return { jobId, rawResult: downloadedPayload };
          }

          return { jobId, rawResult: envelope.inlineResult };
        }

        if (!PENDING_STATES.has(envelope.state)) {
          const safeState = sanitizeMessage(
            envelope.state.length > 0 ? envelope.state : '<missing>',
            config.apiKey,
          );
          const safeDetail = envelope.errorMessage
            ? `: ${sanitizeMessage(envelope.errorMessage, config.apiKey)}`
            : '';
          throw new OcrEngineError({
            category: 'upstream',
            code: 'UPSTREAM_ERROR',
            retryable: false,
            message: `PaddleOCR returned unexpected job state "${safeState}"${safeDetail}`,
          });
        }

        if (ctx.isExternallyAborted()) {
          throw classifyNetworkOrAbortError(
            ctx.signal.reason,
            ctx,
            config.apiKey,
            config.timeoutMs,
          );
        }

        const remainingMs = ctx.remainingMs();
        if (remainingMs <= 0) {
          throw new OcrEngineError({
            category: 'network',
            code: 'UPSTREAM_ERROR',
            retryable: true,
            isTimeout: true,
            message: `PaddleOCR request timed out after ${config.timeoutMs}ms.`,
          });
        }

        // Wait before next poll, bounded by remaining timeout budget.
        const waitMs = Math.min(config.pollIntervalMs, remainingMs);
        try {
          await sleepWithSignal(waitMs, ctx.signal);
        } catch (error) {
          throw classifyNetworkOrAbortError(
            error,
            ctx,
            config.apiKey,
            config.timeoutMs,
          );
        }
      }
    } finally {
      ctx.cleanup();
    }
  }

  return {
    kind: 'paddleocr',

    async recognizePage(
      input: OcrRecognizePageInput,
      signal?: AbortSignal,
    ): Promise<OcrRecognizePageResult> {
      const { jobId, rawResult } = await submitAndPollJob(
        {
          imageBytes: input.imageBytes,
          filename: input.filename,
          config: input.config,
        },
        signal,
        { allowRateLimitRetry: true },
      );

      const layout = parsePaddleOcrResultPayload({
        payload: rawResult,
        model: input.config.model,
        fallbackWidth: input.imageWidth,
        fallbackHeight: input.imageHeight,
      });

      return {
        canonicalText: layout.canonicalText,
        paragraphs: layout.paragraphs,
        wordBoxes: layout.wordBoxes,
        pageWidth: layout.pageWidth,
        pageHeight: layout.pageHeight,
        model: input.config.model,
        jobId,
      };
    },

    async testConnection(
      config: OcrRuntimeConfig,
      signal?: AbortSignal,
    ): Promise<OcrTestConnectionResult> {
      const startedAt = Date.now();
      try {
        await submitAndPollJob(
          {
            imageBytes: CONNECTIVITY_PROBE_PNG,
            filename: 'connectivity-probe.png',
            config,
          },
          signal,
          { allowRateLimitRetry: false },
        );
        return {
          ok: true,
          engine: 'paddleocr',
          model: config.model,
          latencyMs: Math.max(0, Date.now() - startedAt),
          message: `PaddleOCR (${config.model}) 连通性测试通过。`,
        };
      } catch (error) {
        const latencyMs = Math.max(0, Date.now() - startedAt);
        if (error instanceof OcrEngineError) {
          return {
            ok: false,
            engine: 'paddleocr',
            model: config.model,
            latencyMs,
            errorCategory: error.category,
            message: sanitizeMessage(error.message, config.apiKey),
          };
        }
        const raw =
          error instanceof Error
            ? error.message
            : 'PaddleOCR connectivity test failed.';
        return {
          ok: false,
          engine: 'paddleocr',
          model: config.model,
          latencyMs,
          errorCategory: 'network',
          message: sanitizeMessage(raw, config.apiKey),
        };
      }
    },
  };
}
