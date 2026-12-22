import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_PROBE_MAX_OUTPUT_TOKENS,
  DEFAULT_PROBE_TIMEOUT_MS,
  HTTP_PROTOCOLS,
  type Clock,
  type HttpProtocol,
  type ProtocolBaseUrls,
  type ProtocolProbeItem,
  type ProtocolProbeRequest,
  type ProtocolProbeResponse,
  type ProviderTestRequest,
  type ProviderTestResponse,
  type SyncProviderCapabilitiesResponse,
  type UpstreamModelsResponse,
} from '@qiandu/shared';
import type { SecretRedactor } from '../secrets/redaction.ts';
import {
  parseHttpUrl,
  resolveEffectiveBaseUrl,
  validateProtocolBaseUrls,
  type ModelCatalogService,
} from './catalog-service.ts';
import { ModelServiceError } from './errors.ts';
import { isOpenCodeGoBase } from './presets.ts';
import {
  executeHttpProtocolCall,
  fetchUpstreamModels,
  UpstreamHttpError,
} from './http-adapters.ts';

interface ProtocolProbeServiceOptions {
  readonly catalogService: ModelCatalogService;
  readonly clock: Clock;
  readonly redactor: SecretRedactor;
  readonly defaultTimeoutMs?: number;
}

const MIN_PROBE_TIMEOUT_MS = 50;
const MAX_PROBE_TIMEOUT_MS = 30_000;
const TRANSLATION_GATEWAY_WARNING =
  '全部 4 种协议均探测成功，该接入点可能是转译网关。请人工核对最匹配的原生协议后再手动保存。';

function clampTimeoutMs(raw: unknown, fallback: number): number {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new ModelServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      category: 'network',
      message: 'Field "timeoutMs" must be a positive number.',
      retryable: false,
    });
  }
  return Math.min(
    MAX_PROBE_TIMEOUT_MS,
    Math.max(MIN_PROBE_TIMEOUT_MS, Math.round(raw)),
  );
}

function createTimedAbortSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): {
  readonly signal: AbortSignal;
  readonly isTimedOut: () => boolean;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = (): void => {
    controller.abort(parentSignal?.reason ?? new Error('Probe aborted.'));
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      new Error(`Protocol probe timed out after ${timeoutMs}ms.`),
    );
  }, timeoutMs);

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

export function createProtocolProbeService(
  options: ProtocolProbeServiceOptions,
) {
  const { catalogService, clock, redactor } = options;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  async function probeSingleProtocol(input: {
    readonly conversationId: string;
    readonly protocol: HttpProtocol;
    readonly baseUrl: string;
    readonly protocolBaseUrls: ProtocolBaseUrls;
    readonly apiKey: string | null;
    readonly modelId: string;
    readonly timeoutMs: number;
    readonly parentSignal?: AbortSignal;
  }): Promise<ProtocolProbeItem> {
    const resolvedBaseUrl = resolveEffectiveBaseUrl(
      input.baseUrl,
      input.protocolBaseUrls,
      input.protocol,
    );
    const startPerf = performance.now();
    const timed = createTimedAbortSignal(input.timeoutMs, input.parentSignal);

    try {
      const result = await executeHttpProtocolCall({
        conversationId: input.conversationId,
        protocol: input.protocol,
        baseUrl: resolvedBaseUrl,
        apiKey: input.apiKey,
        modelId: input.modelId,
        messages: [{ role: 'user', content: 'ping' }],
        maxOutputTokens: DEFAULT_PROBE_MAX_OUTPUT_TOKENS,
        signal: timed.signal,
        redactor,
        strictProtocolCheck: true,
      });

      return {
        protocol: input.protocol,
        ok: true,
        latencyMs: Math.max(0, Math.round(performance.now() - startPerf)),
        httpStatus: result.httpStatus,
      };
    } catch (error) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startPerf));
      if (timed.isTimedOut()) {
        return {
          protocol: input.protocol,
          ok: false,
          latencyMs,
          errorMessage: `Probe timed out after ${input.timeoutMs}ms.`,
        };
      }
      if (error instanceof UpstreamHttpError) {
        return {
          protocol: input.protocol,
          ok: false,
          latencyMs,
          ...(error.httpStatus !== undefined
            ? { httpStatus: error.httpStatus }
            : {}),
          errorMessage: redactor.redact(error.message),
        };
      }
      return {
        protocol: input.protocol,
        ok: false,
        latencyMs,
        errorMessage: redactor.redactError(error),
      };
    } finally {
      timed.cleanup();
    }
  }

  async function probeProtocols(
    request: ProtocolProbeRequest,
    signal?: AbortSignal,
  ): Promise<ProtocolProbeResponse> {
    if (
      typeof request.modelId !== 'string' ||
      request.modelId.trim().length === 0
    ) {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: 'Field "modelId" must be a non-empty string.',
        retryable: false,
      });
    }
    const modelId = request.modelId.trim();
    const timeoutMs = clampTimeoutMs(request.timeoutMs, defaultTimeoutMs);

    if (
      request.providerId !== undefined &&
      typeof request.providerId !== 'string'
    ) {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: 'Field "providerId" must be a string.',
        retryable: false,
      });
    }
    if (request.baseUrl !== undefined && typeof request.baseUrl !== 'string') {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: 'Field "baseUrl" must be a string.',
        retryable: false,
      });
    }
    if (request.apiKey !== undefined && typeof request.apiKey !== 'string') {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: 'Field "apiKey" must be a string.',
        retryable: false,
      });
    }

    const providerId = request.providerId?.trim() || undefined;
    const rawCallerBaseUrl = request.baseUrl?.trim();
    const callerBaseUrl =
      rawCallerBaseUrl && rawCallerBaseUrl.length > 0
        ? parseHttpUrl(rawCallerBaseUrl, 'baseUrl')
        : undefined;
    const callerProtocolBaseUrls: ProtocolBaseUrls = validateProtocolBaseUrls(
      request.protocolBaseUrls,
    );
    const explicitApiKey: string | null =
      typeof request.apiKey === 'string' && request.apiKey.trim().length > 0
        ? request.apiKey.trim()
        : null;

    let baseUrl: string | undefined = callerBaseUrl;
    let protocolBaseUrls: ProtocolBaseUrls = callerProtocolBaseUrls;
    let apiKey: string | null = explicitApiKey;

    if (providerId) {
      const internal = catalogService.getProviderInternal(providerId);
      if (!internal) {
        throw new ModelServiceError({
          statusCode: 404,
          code: 'NOT_FOUND',
          category: 'network',
          message: `Provider not found: ${providerId}`,
          retryable: false,
        });
      }
      if (internal.summary.kind !== 'http' || !internal.summary.baseUrl) {
        throw new ModelServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          category: 'network',
          message: `Provider "${providerId}" is not an HTTP provider.`,
          retryable: false,
        });
      }

      const storedBaseUrl = parseHttpUrl(internal.summary.baseUrl, 'baseUrl');
      const storedProtocolBaseUrls = internal.summary.protocolBaseUrls;
      const mergedBaseUrl = callerBaseUrl ?? storedBaseUrl;
      const mergedProtocolBaseUrls: ProtocolBaseUrls = {
        ...storedProtocolBaseUrls,
        ...callerProtocolBaseUrls,
      };

      const baseUrlDiffers =
        callerBaseUrl !== undefined && callerBaseUrl !== storedBaseUrl;
      const protocolUrlDiffers = HTTP_PROTOCOLS.some(
        (proto) =>
          resolveEffectiveBaseUrl(
            mergedBaseUrl,
            mergedProtocolBaseUrls,
            proto,
          ) !==
          resolveEffectiveBaseUrl(storedBaseUrl, storedProtocolBaseUrls, proto),
      );

      if (baseUrlDiffers || protocolUrlDiffers) {
        if (explicitApiKey === null) {
          throw new ModelServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            category: 'network',
            message:
              'Cannot override baseUrl or protocolBaseUrls while referencing a stored provider without an explicit apiKey.',
            retryable: false,
          });
        }
        // Never attach the stored provider's decrypted apiKey to overridden URLs.
        apiKey = explicitApiKey;
      } else if (apiKey === null) {
        apiKey = internal.apiKey;
      }

      baseUrl = mergedBaseUrl;
      protocolBaseUrls = mergedProtocolBaseUrls;
    }

    if (!baseUrl) {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: 'Either "providerId" or "baseUrl" is required for probing.',
        retryable: false,
      });
    }

    baseUrl = parseHttpUrl(baseUrl, 'baseUrl');

    if (apiKey) {
      redactor.register(apiKey);
    }

    const results: ProtocolProbeItem[] = [];
    const conversationId = randomUUID();
    for (const protocol of HTTP_PROTOCOLS) {
      if (signal?.aborted) {
        results.push({
          protocol,
          ok: false,
          latencyMs: 0,
          errorMessage: 'Probe aborted by caller.',
        });
        continue;
      }
      const item = await probeSingleProtocol({
        conversationId,
        protocol,
        baseUrl,
        protocolBaseUrls,
        apiKey,
        modelId,
        timeoutMs,
        parentSignal: signal,
      });
      results.push(item);
    }

    const possibleTranslationGateway =
      results.length === HTTP_PROTOCOLS.length && results.every((r) => r.ok);

    return {
      modelId,
      results,
      possibleTranslationGateway,
      warning: possibleTranslationGateway ? TRANSLATION_GATEWAY_WARNING : null,
      probedAt: clock.toIsoString(),
    };
  }

  async function testProvider(
    providerId: string,
    request?: ProviderTestRequest,
    signal?: AbortSignal,
  ): Promise<ProviderTestResponse> {
    const internal = catalogService.getProviderInternal(providerId);
    if (!internal) {
      throw new ModelServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        category: 'network',
        message: `Provider not found: ${providerId}`,
        retryable: false,
      });
    }
    if (
      internal.summary.kind !== 'http' ||
      !internal.summary.baseUrl ||
      !internal.summary.defaultProtocol
    ) {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: `Provider "${providerId}" is not configured as an HTTP provider.`,
        retryable: false,
      });
    }

    if (request?.modelId !== undefined && typeof request.modelId !== 'string') {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: 'Field "modelId" must be a string.',
        retryable: false,
      });
    }

    const timeoutMs = clampTimeoutMs(request?.timeoutMs, defaultTimeoutMs);
    const startPerf = performance.now();
    const timed = createTimedAbortSignal(timeoutMs, signal);

    try {
      const testModelId = request?.modelId?.trim();
      if (testModelId && testModelId.length > 0) {
        const resolvedBase = resolveEffectiveBaseUrl(
          internal.summary.baseUrl,
          internal.summary.protocolBaseUrls,
          internal.summary.defaultProtocol,
        );
        const res = await executeHttpProtocolCall({
          protocol: internal.summary.defaultProtocol,
          baseUrl: resolvedBase,
          apiKey: internal.apiKey,
          modelId: testModelId,
          messages: [{ role: 'user', content: 'ping' }],
          maxOutputTokens: DEFAULT_PROBE_MAX_OUTPUT_TOKENS,
          signal: timed.signal,
          redactor,
          strictProtocolCheck: true,
        });
        return {
          ok: true,
          latencyMs: Math.max(0, Math.round(performance.now() - startPerf)),
          httpStatus: res.httpStatus,
          message: `Connection succeeded via ${internal.summary.defaultProtocol}.`,
        };
      }

      const resolvedBase = resolveEffectiveBaseUrl(
        internal.summary.baseUrl,
        internal.summary.protocolBaseUrls,
        internal.summary.defaultProtocol,
      );
      const upstream = await fetchUpstreamModels({
        protocol: internal.summary.defaultProtocol,
        baseUrl: resolvedBase,
        apiKey: internal.apiKey,
        redactor,
        signal: timed.signal,
        resolveModelCapabilities: (modelId) =>
          catalogService.resolveModelCapabilities(modelId),
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - startPerf));
      if (upstream.supported) {
        return {
          ok: true,
          latencyMs,
          ...(upstream.httpStatus !== undefined
            ? { httpStatus: upstream.httpStatus }
            : {}),
          modelCount: upstream.models.length,
          message: isOpenCodeGoBase(resolvedBase)
            ? `已读取 OpenCode Go 公开目录，共 ${upstream.models.length} 个模型。添加模型后可用「试调用」验证密钥。`
            : `Connection succeeded (${upstream.models.length} upstream models discovered).`,
        };
      }
      return {
        ok: false,
        latencyMs,
        ...(upstream.httpStatus !== undefined
          ? { httpStatus: upstream.httpStatus }
          : {}),
        message: redactor.redact(
          upstream.errorMessage ?? 'Provider connectivity test failed.',
        ),
      };
    } catch (error) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startPerf));
      if (timed.isTimedOut()) {
        return {
          ok: false,
          latencyMs,
          message: `Provider test timed out after ${timeoutMs}ms.`,
        };
      }
      if (error instanceof UpstreamHttpError) {
        return {
          ok: false,
          latencyMs,
          ...(error.httpStatus !== undefined
            ? { httpStatus: error.httpStatus }
            : {}),
          message: redactor.redact(error.message),
        };
      }
      return {
        ok: false,
        latencyMs,
        message: redactor.redactError(error),
      };
    } finally {
      timed.cleanup();
    }
  }

  async function listUpstreamModels(
    providerId: string,
    opts?: { readonly signal?: AbortSignal },
  ): Promise<UpstreamModelsResponse> {
    const internal = catalogService.getProviderInternal(providerId);
    if (!internal) {
      throw new ModelServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        category: 'network',
        message: `Provider not found: ${providerId}`,
        retryable: false,
      });
    }
    if (
      internal.summary.kind !== 'http' ||
      !internal.summary.baseUrl ||
      !internal.summary.defaultProtocol
    ) {
      throw new ModelServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: `Provider "${providerId}" is not configured as an HTTP provider.`,
        retryable: false,
      });
    }

    const timed = createTimedAbortSignal(defaultTimeoutMs, opts?.signal);
    try {
      const resolvedBase = resolveEffectiveBaseUrl(
        internal.summary.baseUrl,
        internal.summary.protocolBaseUrls,
        internal.summary.defaultProtocol,
      );
      const result = await fetchUpstreamModels({
        protocol: internal.summary.defaultProtocol,
        baseUrl: resolvedBase,
        apiKey: internal.apiKey,
        redactor,
        signal: timed.signal,
        resolveModelCapabilities: (modelId) =>
          catalogService.resolveModelCapabilities(modelId),
      });

      return {
        providerId,
        supported: result.supported,
        models: result.models,
        ...(result.errorMessage !== undefined
          ? { errorMessage: redactor.redact(result.errorMessage) }
          : {}),
      };
    } finally {
      timed.cleanup();
    }
  }

  async function syncProviderCapabilities(
    providerId: string,
    opts?: { readonly signal?: AbortSignal },
  ): Promise<SyncProviderCapabilitiesResponse> {
    const upstream = await listUpstreamModels(providerId, opts);
    const updatedCount =
      upstream.supported && upstream.models.length > 0
        ? catalogService.syncModelCapabilities(providerId, upstream.models)
        : 0;

    return {
      ...upstream,
      updatedCount,
    };
  }

  return {
    probeProtocols,
    testProvider,
    listUpstreamModels,
    syncProviderCapabilities,
  };
}

export type ProtocolProbeService = ReturnType<
  typeof createProtocolProbeService
>;
