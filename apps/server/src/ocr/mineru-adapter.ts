import { Agent } from 'undici';
import {
  DEFAULT_MINERU_BATCH_SIZE,
  DEFAULT_MINERU_MODEL_VERSION,
  MAX_MINERU_BATCH_SIZE,
  MIN_MINERU_BATCH_SIZE,
} from '@qiandu/shared';
import { redactSecrets } from '../secrets/redaction.ts';
import { parseMinerUResultZip } from './mineru-result-parser.ts';
import {
  OcrEngineError,
  type OcrEngine,
  type OcrRecognizeBatchInput,
  type OcrRecognizeBatchItemResult,
  type OcrRecognizePageInput,
  type OcrRecognizePageResult,
  type OcrRuntimeConfig,
  type OcrTestConnectionResult,
} from './ocr-engine.ts';
import {
  validateOcrBaseUrl,
  validateResultJsonUrl,
} from './paddleocr-adapter.ts';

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

const DEFAULT_RATE_LIMIT_BACKOFF_MS = [3_000, 8_000, 15_000] as const;
const MAX_RETRY_AFTER_MS = 30_000;
const MAX_ZIP_DOWNLOAD_BYTES = 64 * 1024 * 1024;

async function readZipBytesWithCap(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new OcrEngineError({
        category: 'upstream',
        code: 'UPSTREAM_ERROR',
        retryable: false,
        message: `MinerU 结果 ZIP 大小超出限制（>${maxBytes} 字节）。`,
      });
    }
  }
  if (!res.body) {
    return new Uint8Array(0);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new OcrEngineError({
        category: 'upstream',
        code: 'UPSTREAM_ERROR',
        retryable: false,
        message: `MinerU 结果 ZIP 大小超出限制（>${maxBytes} 字节）。`,
      });
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

const PENDING_STATES = new Set([
  'waiting-file',
  'pending',
  'running',
  'processing',
  'converting',
  'queued',
  'waiting',
]);

interface MinerUAdapterOptions {
  readonly rateLimitBackoffMs?: readonly number[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeMessage(raw: string, apiKey: string): string {
  const scrubbed = redactSecrets(raw, apiKey ? [apiKey] : undefined)
    .replace(/\s+/g, ' ')
    .trim();
  return scrubbed.length > 240 ? `${scrubbed.slice(0, 240)}…` : scrubbed;
}

function resolveModelVersion(config: OcrRuntimeConfig): string {
  const trimmed = config.modelVersion?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : DEFAULT_MINERU_MODEL_VERSION;
}

function resolveBatchSize(config: OcrRuntimeConfig): number {
  const raw = config.batchSize ?? DEFAULT_MINERU_BATCH_SIZE;
  return Math.max(
    MIN_MINERU_BATCH_SIZE,
    Math.min(MAX_MINERU_BATCH_SIZE, Math.trunc(raw)),
  );
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (headerValue === null) return null;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds)) return null;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, seconds * 1000));
  }
  const timestampMs = Date.parse(trimmed);
  if (Number.isNaN(timestampMs)) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, timestampMs - Date.now()));
}

function createDeadlineContext(
  timeoutMs: number,
  externalSignal?: AbortSignal,
) {
  const controller = new AbortController();
  const deadlineMs = Date.now() + Math.max(1, timeoutMs);
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason ??
        new DOMException('MinerU request aborted.', 'AbortError'),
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
      controller.abort(new Error(`MinerU 请求超时（${timeoutMs}ms）。`));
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
  if (ms <= 0) return Promise.resolve();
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

function classifyNetworkOrAbortError(
  error: unknown,
  ctx: ReturnType<typeof createDeadlineContext>,
  apiKey: string,
  timeoutMs: number,
  stageLabel: string,
): OcrEngineError {
  if (error instanceof OcrEngineError) {
    return error;
  }
  if (ctx.isExternallyAborted()) {
    return new OcrEngineError({
      category: 'network',
      code: 'TASK_FAILED',
      retryable: true,
      isAbort: true,
      message: `MinerU ${stageLabel}已取消。`,
    });
  }
  if (ctx.isTimedOut()) {
    return new OcrEngineError({
      category: 'network',
      code: 'UPSTREAM_ERROR',
      retryable: true,
      isTimeout: true,
      message: `MinerU ${stageLabel}超时（${timeoutMs}ms）。`,
    });
  }
  const cause =
    error && typeof error === 'object' && 'cause' in error
      ? (error as { cause?: { code?: unknown; message?: unknown } }).cause
      : undefined;
  const causeCode =
    cause && typeof cause.code === 'string' ? cause.code : undefined;
  const raw =
    error instanceof Error ? error.message : `MinerU ${stageLabel}网络错误。`;
  return new OcrEngineError({
    category: 'network',
    code: 'UPSTREAM_ERROR',
    retryable: true,
    message: causeCode
      ? `MinerU ${stageLabel}失败（${causeCode}）。`
      : sanitizeMessage(raw, apiKey),
  });
}

function classifyMinerUEnvelopeError(
  code: number | string,
  rawMsg: string,
  apiKey: string,
  statusCode?: number,
): OcrEngineError {
  const safeMsg = sanitizeMessage(rawMsg || `code=${String(code)}`, apiKey);
  const codeStr = String(code);

  if (codeStr === 'A0202' || codeStr === 'A0211') {
    return new OcrEngineError({
      category: 'auth',
      code: 'UNAUTHORIZED',
      retryable: false,
      statusCode: statusCode ?? 401,
      message: `MinerU 鉴权失败（${codeStr}）：${safeMsg}`,
    });
  }
  if (codeStr === '-60001' || codeStr === '-60009') {
    return new OcrEngineError({
      category: 'upstream',
      code: 'UPSTREAM_ERROR',
      retryable: true,
      statusCode,
      message: `MinerU 上游临时错误（${codeStr}）：${safeMsg}`,
    });
  }
  if (
    codeStr === '-60002' ||
    codeStr === '-60003' ||
    codeStr === '-60004' ||
    codeStr === '-60005' ||
    codeStr === '-60006'
  ) {
    return new OcrEngineError({
      category: 'task_failed',
      code: 'TASK_FAILED',
      retryable: false,
      statusCode,
      message: `MinerU 文件校验失败（${codeStr}）：${safeMsg}`,
    });
  }
  return new OcrEngineError({
    category: 'upstream',
    code: 'UPSTREAM_ERROR',
    retryable: true,
    statusCode,
    message: `MinerU API 返回错误（${codeStr}）：${safeMsg}`,
  });
}

function classifyHttpError(
  status: number,
  rawText: string,
  apiKey: string,
  stageLabel: string,
  retryAfterMs: number | null,
): { readonly error: OcrEngineError; readonly retryAfterMs: number | null } {
  let detail = rawText;
  let parsedCode: number | string | undefined;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (isRecord(parsed)) {
      if (typeof parsed.msg === 'string' && parsed.msg.trim().length > 0) {
        detail = parsed.msg;
      } else if (
        typeof parsed.message === 'string' &&
        parsed.message.trim().length > 0
      ) {
        detail = parsed.message;
      }
      if (typeof parsed.code === 'number' || typeof parsed.code === 'string') {
        parsedCode = parsed.code;
      }
    }
  } catch {
    // Plain text error body
  }

  const safeDetail = sanitizeMessage(detail || `HTTP ${status}`, apiKey);

  if (status === 401 || status === 403) {
    if (parsedCode === 'A0202' || parsedCode === 'A0211') {
      return {
        error: classifyMinerUEnvelopeError(
          parsedCode,
          safeDetail,
          apiKey,
          status,
        ),
        retryAfterMs,
      };
    }
    return {
      error: new OcrEngineError({
        category: 'auth',
        code: 'UNAUTHORIZED',
        retryable: false,
        statusCode: status,
        message: `MinerU ${stageLabel}鉴权失败（HTTP ${status}）：${safeDetail}`,
      }),
      retryAfterMs,
    };
  }
  if (status === 429) {
    return {
      error: new OcrEngineError({
        category: 'upstream',
        code: 'RATE_LIMITED',
        retryable: true,
        statusCode: 429,
        message: `MinerU 触发限流（HTTP 429）：${safeDetail}`,
      }),
      retryAfterMs,
    };
  }
  if (parsedCode !== undefined && parsedCode !== 0) {
    return {
      error: classifyMinerUEnvelopeError(
        parsedCode,
        safeDetail,
        apiKey,
        status,
      ),
      retryAfterMs,
    };
  }
  return {
    error: new OcrEngineError({
      category: 'upstream',
      code: 'UPSTREAM_ERROR',
      retryable: status >= 500 || status === 408,
      statusCode: status,
      message: `MinerU ${stageLabel}失败（HTTP ${status}）：${safeDetail}`,
    }),
    retryAfterMs,
  };
}

function fetchWithDispatcher(
  url: string,
  init: RequestInit & { dispatcher?: Agent },
): Promise<Response> {
  return fetch(url, init);
}

export function createMinerUAdapter(options?: MinerUAdapterOptions): OcrEngine {
  const backoffSchedule =
    options?.rateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS;

  function validateConfig(config: OcrRuntimeConfig): {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly modelVersion: string;
  } {
    let baseUrl: string;
    try {
      baseUrl = validateOcrBaseUrl(config.baseUrl);
    } catch (error) {
      throw new OcrEngineError({
        category: 'upstream',
        code: 'UPSTREAM_ERROR',
        retryable: false,
        message:
          error instanceof Error ? error.message : 'Invalid MinerU baseUrl.',
      });
    }
    const apiKey = config.apiKey.trim();
    if (apiKey.length === 0) {
      throw new OcrEngineError({
        category: 'auth',
        code: 'UNAUTHORIZED',
        retryable: false,
        message: 'MinerU API Token 未配置。',
      });
    }
    return {
      baseUrl,
      apiKey,
      modelVersion: resolveModelVersion(config),
    };
  }

  async function processSingleChunk(
    pages: readonly OcrRecognizePageInput[],
    config: OcrRuntimeConfig,
    signal: AbortSignal | undefined,
    opts: { readonly allowRateLimitRetry: boolean },
  ): Promise<readonly OcrRecognizeBatchItemResult[]> {
    const { baseUrl, apiKey, modelVersion } = validateConfig(config);
    const authHeader = `Bearer ${apiKey}`;
    const ctx = createDeadlineContext(config.timeoutMs, signal);

    try {
      // Step 1: Request presigned upload URLs (with bounded 429 retry)
      let batchId = '';
      let fileUrls: string[] = [];
      const submitBody = JSON.stringify({
        files: pages.map((p, idx) => ({
          name: p.filename || `page-${idx + 1}.png`,
          data_id: `p-${idx}`,
          is_ocr: true,
        })),
        model_version: modelVersion,
        enable_formula: true,
        enable_table: true,
        language: 'ch',
      });

      const maxAttempts = opts.allowRateLimitRetry
        ? backoffSchedule.length + 1
        : 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        let res: Response;
        try {
          res = await fetch(`${baseUrl}/api/v4/file-urls/batch`, {
            method: 'POST',
            headers: {
              authorization: authHeader,
              'content-type': 'application/json',
              accept: 'application/json',
            },
            body: submitBody,
            redirect: 'error',
            signal: ctx.signal,
          });
        } catch (error) {
          throw classifyNetworkOrAbortError(
            error,
            ctx,
            apiKey,
            config.timeoutMs,
            '提交批次',
          );
        }

        const text = await res.text().catch(() => '');
        if (!res.ok) {
          const retryAfterMs = parseRetryAfterMs(
            res.headers.get('retry-after'),
          );
          const classified = classifyHttpError(
            res.status,
            text,
            apiKey,
            '提交批次',
            retryAfterMs,
          );
          if (
            classified.error.code === 'RATE_LIMITED' &&
            attempt + 1 < maxAttempts
          ) {
            const delay = Math.min(
              classified.retryAfterMs ?? backoffSchedule[attempt] ?? 1000,
              ctx.remainingMs(),
            );
            await sleepWithSignal(delay, ctx.signal).catch((err) => {
              throw classifyNetworkOrAbortError(
                err,
                ctx,
                apiKey,
                config.timeoutMs,
                '限流退避',
              );
            });
            continue;
          }
          throw classified.error;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          throw new OcrEngineError({
            category: 'upstream',
            code: 'UPSTREAM_ERROR',
            retryable: true,
            message: 'MinerU 批次接口返回了无效 JSON。',
          });
        }
        if (!isRecord(parsed)) {
          throw new OcrEngineError({
            category: 'upstream',
            code: 'UPSTREAM_ERROR',
            retryable: true,
            message: 'MinerU 批次接口响应格式异常。',
          });
        }
        if (parsed.code !== 0 && parsed.code !== '0') {
          throw classifyMinerUEnvelopeError(
            typeof parsed.code === 'number' || typeof parsed.code === 'string'
              ? parsed.code
              : 'UNKNOWN',
            typeof parsed.msg === 'string' ? parsed.msg : 'API error',
            apiKey,
          );
        }
        const data = isRecord(parsed.data) ? parsed.data : null;
        if (
          !data ||
          typeof data.batch_id !== 'string' ||
          data.batch_id.trim().length === 0 ||
          !Array.isArray(data.file_urls) ||
          data.file_urls.length !== pages.length ||
          !data.file_urls.every((u) => typeof u === 'string' && u.length > 0)
        ) {
          throw new OcrEngineError({
            category: 'upstream',
            code: 'UPSTREAM_ERROR',
            retryable: false,
            message: 'MinerU 返回的预签名上传链接数量与请求页数不匹配。',
          });
        }
        batchId = data.batch_id;
        fileUrls = data.file_urls as string[];
        break;
      }

      // Step 2: Upload each PNG directly to presigned URL WITHOUT Authorization and WITHOUT Content-Type!
      for (let i = 0; i < pages.length; i += 1) {
        const page = pages[i]!;
        const targetUrl = validateResultJsonUrl(
          fileUrls[i]!,
          baseUrl,
          'MinerU',
        );
        let putRes: Response;
        try {
          // Using raw Uint8Array/Buffer with empty headers avoids injecting Content-Type or Authorization.
          putRes = await fetchWithDispatcher(targetUrl.toString(), {
            method: 'PUT',
            body: Buffer.from(page.imageBytes),
            dispatcher: resultDispatcher,
            redirect: 'error',
            signal: ctx.signal,
          });
        } catch (error) {
          throw classifyNetworkOrAbortError(
            error,
            ctx,
            apiKey,
            config.timeoutMs,
            '上传图片',
          );
        }
        if (!putRes.ok) {
          const putErrText = await putRes.text().catch(() => '');
          throw classifyHttpError(
            putRes.status,
            putErrText,
            apiKey,
            '上传图片',
            parseRetryAfterMs(putRes.headers.get('retry-after')),
          ).error;
        }
      }

      // Step 3: Poll batch status until all entries reach terminal state
      const pollUrl = `${baseUrl}/api/v4/extract-results/batch/${encodeURIComponent(batchId)}`;
      let extractResults: Record<string, unknown>[] = [];
      let pollRateLimitAttempts = 0;
      const maxPollRateLimitAttempts = opts.allowRateLimitRetry
        ? backoffSchedule.length
        : 0;
      while (true) {
        let pollRes: Response;
        try {
          pollRes = await fetch(pollUrl, {
            method: 'GET',
            headers: {
              authorization: authHeader,
              accept: 'application/json',
            },
            redirect: 'error',
            signal: ctx.signal,
          });
        } catch (error) {
          throw classifyNetworkOrAbortError(
            error,
            ctx,
            apiKey,
            config.timeoutMs,
            '轮询结果',
          );
        }

        const pollText = await pollRes.text().catch(() => '');
        if (!pollRes.ok) {
          const retryAfterMs = parseRetryAfterMs(
            pollRes.headers.get('retry-after'),
          );
          const classified = classifyHttpError(
            pollRes.status,
            pollText,
            apiKey,
            '轮询结果',
            retryAfterMs,
          );
          const remaining = ctx.remainingMs();
          if (
            classified.error.code === 'RATE_LIMITED' &&
            pollRateLimitAttempts < maxPollRateLimitAttempts &&
            remaining > 0
          ) {
            const delay = Math.min(
              classified.retryAfterMs ??
                backoffSchedule[pollRateLimitAttempts] ??
                1_000,
              remaining,
            );
            pollRateLimitAttempts += 1;
            await sleepWithSignal(delay, ctx.signal).catch((err) => {
              throw classifyNetworkOrAbortError(
                err,
                ctx,
                apiKey,
                config.timeoutMs,
                '轮询限流退避',
              );
            });
            continue;
          }
          throw classified.error;
        }
        pollRateLimitAttempts = 0;

        let parsedPoll: unknown;
        try {
          parsedPoll = JSON.parse(pollText) as unknown;
        } catch {
          throw new OcrEngineError({
            category: 'upstream',
            code: 'UPSTREAM_ERROR',
            retryable: true,
            message: 'MinerU 轮询接口返回了无效 JSON。',
          });
        }
        if (!isRecord(parsedPoll)) {
          throw new OcrEngineError({
            category: 'upstream',
            code: 'UPSTREAM_ERROR',
            retryable: true,
            message: 'MinerU 轮询响应格式异常。',
          });
        }
        if (parsedPoll.code !== 0 && parsedPoll.code !== '0') {
          throw classifyMinerUEnvelopeError(
            typeof parsedPoll.code === 'number' ||
              typeof parsedPoll.code === 'string'
              ? parsedPoll.code
              : 'UNKNOWN',
            typeof parsedPoll.msg === 'string' ? parsedPoll.msg : 'API error',
            apiKey,
          );
        }

        const data = isRecord(parsedPoll.data) ? parsedPoll.data : null;
        const list =
          data && Array.isArray(data.extract_result)
            ? data.extract_result.filter(isRecord)
            : [];

        const allTerminal =
          list.length >= pages.length &&
          list.every((item) => {
            const state = String(item.state ?? '').toLowerCase();
            return state === 'done' || state === 'failed';
          });

        if (allTerminal) {
          extractResults = list;
          break;
        }

        const unexpected = list.find((item) => {
          const state = String(item.state ?? '').toLowerCase();
          return (
            state !== 'done' && state !== 'failed' && !PENDING_STATES.has(state)
          );
        });
        if (unexpected) {
          throw new OcrEngineError({
            category: 'upstream',
            code: 'UPSTREAM_ERROR',
            retryable: false,
            message: `MinerU 返回未知任务状态 "${sanitizeMessage(String(unexpected.state ?? ''), apiKey)}"。`,
          });
        }

        const remaining = ctx.remainingMs();
        if (remaining <= 0) {
          throw new OcrEngineError({
            category: 'network',
            code: 'UPSTREAM_ERROR',
            retryable: true,
            isTimeout: true,
            message: `MinerU 轮询超时（${config.timeoutMs}ms）。`,
          });
        }
        await sleepWithSignal(
          Math.min(config.pollIntervalMs, remaining),
          ctx.signal,
        ).catch((err) => {
          throw classifyNetworkOrAbortError(
            err,
            ctx,
            apiKey,
            config.timeoutMs,
            '轮询等待',
          );
        });
      }

      // Step 4: Download each result ZIP WITHOUT Authorization header and parse layout
      const results: OcrRecognizeBatchItemResult[] = [];
      for (let i = 0; i < pages.length; i += 1) {
        const page = pages[i]!;
        const dataId = `p-${i}`;
        const item =
          extractResults.find((r) => r.data_id === dataId) ?? extractResults[i];
        if (!item) {
          results.push({
            ok: false,
            error: new OcrEngineError({
              category: 'upstream',
              code: 'UPSTREAM_ERROR',
              retryable: true,
              message: `MinerU 未返回第 ${i + 1} 项解析结果。`,
            }),
          });
          continue;
        }

        const state = String(item.state ?? '').toLowerCase();
        if (state === 'failed') {
          const errMsg =
            typeof item.err_msg === 'string' && item.err_msg.trim().length > 0
              ? sanitizeMessage(item.err_msg, apiKey)
              : 'MinerU 页面解析失败。';
          results.push({
            ok: false,
            error: new OcrEngineError({
              category: 'task_failed',
              code: 'TASK_FAILED',
              retryable: false,
              message: `MinerU 解析失败：${errMsg}`,
            }),
          });
          continue;
        }

        const zipUrlRaw =
          typeof item.full_zip_url === 'string' ? item.full_zip_url.trim() : '';
        if (zipUrlRaw.length === 0) {
          results.push({
            ok: false,
            error: new OcrEngineError({
              category: 'upstream',
              code: 'UPSTREAM_ERROR',
              retryable: false,
              message: 'MinerU 已完成但未提供 full_zip_url。',
            }),
          });
          continue;
        }

        try {
          const zipUrl = validateResultJsonUrl(zipUrlRaw, baseUrl, 'MinerU');
          // NEVER attach Authorization header when downloading full_zip_url.
          const zipRes = await fetchWithDispatcher(zipUrl.toString(), {
            method: 'GET',
            headers: {
              accept: 'application/zip, application/octet-stream;q=0.9',
            },
            dispatcher: resultDispatcher,
            redirect: 'error',
            signal: ctx.signal,
          });
          if (!zipRes.ok) {
            const errText = await zipRes.text().catch(() => '');
            throw classifyHttpError(
              zipRes.status,
              errText,
              apiKey,
              '下载结果 ZIP',
              parseRetryAfterMs(zipRes.headers.get('retry-after')),
            ).error;
          }
          const zipBytes = await readZipBytesWithCap(
            zipRes,
            MAX_ZIP_DOWNLOAD_BYTES,
          );
          const layout = parseMinerUResultZip({
            zipBytes,
            fallbackWidth: page.imageWidth,
            fallbackHeight: page.imageHeight,
          });
          results.push({
            ok: true,
            result: {
              canonicalText: layout.canonicalText,
              paragraphs: layout.paragraphs,
              wordBoxes: layout.wordBoxes,
              pageWidth: layout.pageWidth,
              pageHeight: layout.pageHeight,
              model: modelVersion,
              jobId: batchId,
            },
          });
        } catch (error) {
          const classified = classifyNetworkOrAbortError(
            error,
            ctx,
            apiKey,
            config.timeoutMs,
            '下载或解析结果 ZIP',
          );
          if (classified.isAbort) {
            throw classified;
          }
          results.push({ ok: false, error: classified });
        }
      }

      return results;
    } finally {
      ctx.cleanup();
    }
  }

  async function recognizeBatch(
    input: OcrRecognizeBatchInput,
    signal?: AbortSignal,
  ): Promise<readonly OcrRecognizeBatchItemResult[]> {
    if (input.pages.length === 0) {
      return [];
    }
    const batchSize = resolveBatchSize(input.config);
    const out: OcrRecognizeBatchItemResult[] = [];
    for (let offset = 0; offset < input.pages.length; offset += batchSize) {
      const chunk = input.pages.slice(offset, offset + batchSize);
      const chunkResults = await processSingleChunk(
        chunk,
        input.config,
        signal,
        { allowRateLimitRetry: true },
      );
      out.push(...chunkResults);
    }
    return out;
  }

  return {
    kind: 'mineru',

    isConfigured(config: OcrRuntimeConfig): boolean {
      return (
        config.baseUrl.trim().length > 0 && config.apiKey.trim().length > 0
      );
    },

    async recognizePage(
      input: OcrRecognizePageInput,
      signal?: AbortSignal,
    ): Promise<OcrRecognizePageResult> {
      const results = await processSingleChunk([input], input.config, signal, {
        allowRateLimitRetry: true,
      });
      const first = results[0];
      if (!first) {
        throw new OcrEngineError({
          category: 'upstream',
          code: 'UPSTREAM_ERROR',
          retryable: true,
          message: 'MinerU 未返回识别结果。',
        });
      }
      if (!first.ok) {
        throw first.error;
      }
      return first.result;
    },

    recognizeBatch,

    async testConnection(
      config: OcrRuntimeConfig,
      signal?: AbortSignal,
    ): Promise<OcrTestConnectionResult> {
      const startedAt = Date.now();
      const modelLabel = resolveModelVersion(config);
      try {
        const probeInput: OcrRecognizePageInput = {
          imageBytes: CONNECTIVITY_PROBE_PNG,
          mimeType: 'image/png',
          filename: 'connectivity-probe.png',
          imageWidth: 1,
          imageHeight: 1,
          config,
        };
        const results = await processSingleChunk([probeInput], config, signal, {
          allowRateLimitRetry: false,
        });
        const first = results[0];
        if (!first?.ok) {
          const err = first?.error;
          return {
            ok: false,
            engine: 'mineru',
            model: modelLabel,
            latencyMs: Math.max(0, Date.now() - startedAt),
            errorCategory: err?.category ?? 'upstream',
            message: sanitizeMessage(
              err?.message ?? 'MinerU 连通性测试失败。',
              config.apiKey,
            ),
          };
        }
        return {
          ok: true,
          engine: 'mineru',
          model: modelLabel,
          latencyMs: Math.max(0, Date.now() - startedAt),
          message: `MinerU 4.5 (${modelLabel}) 连通性测试通过。`,
        };
      } catch (error) {
        const latencyMs = Math.max(0, Date.now() - startedAt);
        if (error instanceof OcrEngineError) {
          return {
            ok: false,
            engine: 'mineru',
            model: modelLabel,
            latencyMs,
            errorCategory: error.category,
            message: sanitizeMessage(error.message, config.apiKey),
          };
        }
        const raw =
          error instanceof Error ? error.message : 'MinerU 连通性测试失败。';
        return {
          ok: false,
          engine: 'mineru',
          model: modelLabel,
          latencyMs,
          errorCategory: 'network',
          message: sanitizeMessage(raw, config.apiKey),
        };
      }
    },
  };
}
