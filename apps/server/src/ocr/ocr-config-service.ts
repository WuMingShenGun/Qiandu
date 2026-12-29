import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_LOCAL_PPOCR_MIRROR_URL,
  DEFAULT_LOCAL_PPOCR_TIER,
  DEFAULT_MINERU_BASE_URL,
  DEFAULT_MINERU_BATCH_SIZE,
  DEFAULT_MINERU_MODEL_VERSION,
  DEFAULT_OCR_DPI,
  DEFAULT_OCR_ENGINE,
  DEFAULT_OCR_MODEL,
  DEFAULT_OCR_POLL_INTERVAL_MS,
  DEFAULT_OCR_TIMEOUT_MS,
  DEFAULT_PADDLEOCR_BASE_URL,
  DEFAULT_VISION_OCR_CONCURRENCY,
  DEFAULT_VISION_OCR_DPI,
  LOCAL_PPOCR_TIERS,
  MAX_MINERU_BATCH_SIZE,
  MAX_OCR_DPI,
  MAX_OCR_POLL_INTERVAL_MS,
  MAX_OCR_TIMEOUT_MS,
  MAX_VISION_OCR_CONCURRENCY,
  MIN_MINERU_BATCH_SIZE,
  MIN_OCR_DPI,
  MIN_OCR_POLL_INTERVAL_MS,
  MIN_OCR_TIMEOUT_MS,
  MIN_VISION_OCR_CONCURRENCY,
  OCR_ENGINES,
  OCR_MODELS,
  type ApiErrorCode,
  type Clock,
  type ErrorCategory,
  type LocalPpocrTier,
  type OcrEngineKind,
  type OcrModel,
  type OcrSettingsView,
  type TestOcrConnectionRequest,
  type TestOcrConnectionResponse,
  type UpdateOcrSettingsRequest,
} from '@qiandu/shared';
import { SecretDecryptionError, type SecretCipher } from '../secrets/crypto.ts';
import {
  maskSecretTail4,
  redactSecrets,
  type SecretRedactor,
} from '../secrets/redaction.ts';
import {
  OcrEngineError,
  resolveOcrEngineAdapter,
  type OcrEngine,
  type OcrEngineRegistry,
  type OcrRuntimeConfig,
} from './ocr-engine.ts';
import {
  isOcrEngineLocal,
  type OcrEngineAvailabilityStatus,
} from './ocr-privacy.ts';
import { validateOcrBaseUrl } from './paddleocr-adapter.ts';

export { DEFAULT_PADDLEOCR_BASE_URL };

// Legacy AAD preserved for PaddleOCR so upgrades never invalidate existing keys.
const PADDLEOCR_KEY_AAD = 'ocr_settings:api_key';
// Distinct AAD for MinerU 4.5 credentials.
const MINERU_KEY_AAD = 'ocr_settings:mineru:api_key';

function resolveEffectiveUrl(
  rawUrl: string | null | undefined,
  fallback: string,
): string {
  const trimmed = rawUrl?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : fallback;
}

function extractUrlOrigin(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

export class OcrServiceError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly category: ErrorCategory;
  readonly retryable: boolean;

  constructor(options: {
    readonly statusCode: number;
    readonly code: ApiErrorCode;
    readonly message: string;
    readonly category?: ErrorCategory;
    readonly retryable?: boolean;
  }) {
    super(options.message);
    this.name = 'OcrServiceError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.category = options.category ?? 'network';
    this.retryable = options.retryable ?? false;
  }
}

interface OcrSettingsRow {
  readonly enabled: number;
  readonly engine: OcrEngineKind;
  readonly fallback_engine: OcrEngineKind | null;
  readonly model: OcrModel;
  readonly base_url: string;
  readonly api_key_encrypted: string | null;
  readonly api_key_masked: string | null;
  readonly dpi: number;
  readonly poll_interval_ms: number;
  readonly timeout_ms: number;
  readonly mineru_base_url: string;
  readonly mineru_api_key_encrypted: string | null;
  readonly mineru_api_key_masked: string | null;
  readonly mineru_model_version: string;
  readonly mineru_batch_size: number;
  readonly mineru_poll_interval_ms: number;
  readonly mineru_timeout_ms: number;
  readonly local_ppocr_tier: LocalPpocrTier;
  readonly local_ppocr_model_dir: string;
  readonly local_ppocr_mirror_url: string;
  readonly vision_model_id: string | null;
  readonly vision_dpi: number;
  readonly vision_concurrency: number;
  readonly updated_at: string;
}

interface OcrRuntimeState {
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly primaryEngine: OcrEngineKind;
  readonly fallbackEngine: OcrEngineKind | null;
  readonly dpi: number;
  readonly runtime: OcrRuntimeConfig | null;
}

interface OcrConfigServiceOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly secretCipher: SecretCipher;
  readonly redactor: SecretRedactor;
  readonly ocrEngine?: OcrEngine;
  readonly ocrEngines?: OcrEngineRegistry;
}

function isOcrEngineKind(value: unknown): value is OcrEngineKind {
  return (
    typeof value === 'string' &&
    (OCR_ENGINES as readonly string[]).includes(value)
  );
}

function isOcrModel(value: unknown): value is OcrModel {
  return (
    typeof value === 'string' &&
    (OCR_MODELS as readonly string[]).includes(value)
  );
}

function isLocalPpocrTier(value: unknown): value is LocalPpocrTier {
  return (
    typeof value === 'string' &&
    (LOCAL_PPOCR_TIERS as readonly string[]).includes(value)
  );
}

function parseOcrEngine(raw: unknown, fieldName = 'engine'): OcrEngineKind {
  if (!isOcrEngineKind(raw)) {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Unsupported ${fieldName} "${String(raw)}".`,
    });
  }
  return raw;
}

function parseOcrModel(raw: unknown): OcrModel {
  if (!isOcrModel(raw)) {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Unsupported OCR model "${String(raw)}". Expected ${OCR_MODELS.join(' or ')}.`,
    });
  }
  return raw;
}

function parseLocalPpocrTier(raw: unknown): LocalPpocrTier {
  if (!isLocalPpocrTier(raw)) {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Unsupported local PP-OCRv6 tier "${String(raw)}". Expected ${LOCAL_PPOCR_TIERS.join(' or ')}.`,
    });
  }
  return raw;
}

function parseBoundedInt(
  raw: unknown,
  fieldName: string,
  min: number,
  max: number,
): number {
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < min ||
    raw > max
  ) {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Field "${fieldName}" must be an integer between ${min} and ${max}.`,
    });
  }
  return raw;
}

function validateAndNormalizeUrl(
  raw: unknown,
  allowEmpty: boolean,
  fieldName = 'baseUrl',
): string {
  if (typeof raw !== 'string') {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Field "${fieldName}" must be a string.`,
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    if (allowEmpty) {
      return '';
    }
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Field "${fieldName}" must be a valid HTTP or HTTPS URL.`,
    });
  }
  try {
    return validateOcrBaseUrl(trimmed);
  } catch (error) {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message:
        error instanceof Error ? error.message : `Invalid OCR ${fieldName}.`,
    });
  }
}

function parseOptionalString(
  raw: unknown,
  fieldName: string,
): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Field "${fieldName}" must be a string or null.`,
    });
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function createOcrConfigService(options: OcrConfigServiceOptions) {
  const { db, clock, secretCipher, redactor } = options;
  const registry: OcrEngineRegistry = {
    ...(options.ocrEngine
      ? { [options.ocrEngine.kind]: options.ocrEngine }
      : {}),
    ...options.ocrEngines,
  };

  function hasSettingsTable(): boolean {
    const row = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ocr_settings'",
      )
      .get();
    return row !== undefined;
  }

  function readRawRow(): OcrSettingsRow | null {
    if (!hasSettingsTable()) {
      return null;
    }
    const row = db
      .prepare(
        `SELECT enabled, engine, fallback_engine, model, base_url,
                api_key_encrypted, api_key_masked, dpi, poll_interval_ms, timeout_ms,
                mineru_base_url, mineru_api_key_encrypted, mineru_api_key_masked,
                mineru_model_version, mineru_batch_size, mineru_poll_interval_ms, mineru_timeout_ms,
                local_ppocr_tier, local_ppocr_model_dir, local_ppocr_mirror_url,
                vision_model_id, vision_dpi, vision_concurrency, updated_at
         FROM ocr_settings
         WHERE id = 1`,
      )
      .get() as OcrSettingsRow | undefined;
    return row ?? null;
  }

  function decryptKey(
    ciphertext: string | null | undefined,
    aad: string,
  ): string | null {
    if (!ciphertext) {
      return null;
    }
    try {
      const plaintext = secretCipher.decrypt(ciphertext, aad);
      redactor.register(plaintext);
      return plaintext;
    } catch (error) {
      if (error instanceof SecretDecryptionError) {
        return null;
      }
      throw error;
    }
  }

  function registerSavedSecrets(): void {
    try {
      const row = readRawRow();
      if (row?.api_key_encrypted) {
        decryptKey(row.api_key_encrypted, PADDLEOCR_KEY_AAD);
      }
      if (row?.mineru_api_key_encrypted) {
        decryptKey(row.mineru_api_key_encrypted, MINERU_KEY_AAD);
      }
    } catch {
      // Do not crash boot if an unrelated test fixture has no valid ciphertext.
    }
  }

  function getKeyView(
    encrypted: string | null | undefined,
    masked: string | null | undefined,
    aad: string,
  ): { readonly hasApiKey: boolean; readonly apiKeyMasked: string | null } {
    if (!encrypted || encrypted.length === 0) {
      return { hasApiKey: false, apiKeyMasked: null };
    }
    const decrypted = decryptKey(encrypted, aad);
    if (decrypted && decrypted.length > 0) {
      return {
        hasApiKey: true,
        apiKeyMasked:
          masked && masked.length > 0 ? masked : maskSecretTail4(decrypted),
      };
    }
    return { hasApiKey: false, apiKeyMasked: null };
  }

  function buildRuntimeForEngine(
    row: OcrSettingsRow | null,
    kind: OcrEngineKind,
  ): OcrRuntimeConfig {
    const dpi = row?.dpi ?? DEFAULT_OCR_DPI;
    switch (kind) {
      case 'paddleocr':
        return {
          engine: 'paddleocr',
          model: row?.model ?? DEFAULT_OCR_MODEL,
          baseUrl: resolveEffectiveUrl(
            row?.base_url,
            DEFAULT_PADDLEOCR_BASE_URL,
          ),
          apiKey: decryptKey(row?.api_key_encrypted, PADDLEOCR_KEY_AAD) ?? '',
          pollIntervalMs: row?.poll_interval_ms ?? DEFAULT_OCR_POLL_INTERVAL_MS,
          timeoutMs: row?.timeout_ms ?? DEFAULT_OCR_TIMEOUT_MS,
          dpi,
        };
      case 'mineru':
        return {
          engine: 'mineru',
          model: row?.model ?? DEFAULT_OCR_MODEL,
          baseUrl: resolveEffectiveUrl(
            row?.mineru_base_url,
            DEFAULT_MINERU_BASE_URL,
          ),
          apiKey:
            decryptKey(row?.mineru_api_key_encrypted, MINERU_KEY_AAD) ?? '',
          modelVersion:
            row?.mineru_model_version || DEFAULT_MINERU_MODEL_VERSION,
          batchSize: row?.mineru_batch_size ?? DEFAULT_MINERU_BATCH_SIZE,
          pollIntervalMs:
            row?.mineru_poll_interval_ms ?? DEFAULT_OCR_POLL_INTERVAL_MS,
          timeoutMs: row?.mineru_timeout_ms ?? DEFAULT_OCR_TIMEOUT_MS,
          dpi,
        };
      case 'local_ppocr':
        return {
          engine: 'local_ppocr',
          model: row?.model ?? DEFAULT_OCR_MODEL,
          baseUrl: '',
          apiKey: '',
          pollIntervalMs: DEFAULT_OCR_POLL_INTERVAL_MS,
          timeoutMs: DEFAULT_OCR_TIMEOUT_MS,
          dpi,
          tier: row?.local_ppocr_tier ?? DEFAULT_LOCAL_PPOCR_TIER,
          modelDir: row?.local_ppocr_model_dir ?? '',
          mirrorUrl: resolveEffectiveUrl(
            row?.local_ppocr_mirror_url,
            DEFAULT_LOCAL_PPOCR_MIRROR_URL,
          ),
        };
      case 'vision':
        return {
          engine: 'vision',
          model: row?.model ?? DEFAULT_OCR_MODEL,
          baseUrl: '',
          apiKey: '',
          pollIntervalMs: DEFAULT_OCR_POLL_INTERVAL_MS,
          timeoutMs: DEFAULT_OCR_TIMEOUT_MS,
          dpi: row?.vision_dpi ?? DEFAULT_VISION_OCR_DPI,
          modelId: row?.vision_model_id ?? null,
          concurrency:
            row?.vision_concurrency ?? DEFAULT_VISION_OCR_CONCURRENCY,
        };
    }
  }

  function isEngineConfigured(
    row: OcrSettingsRow | null,
    kind: OcrEngineKind,
  ): boolean {
    const adapter = registry[kind];
    const runtime = buildRuntimeForEngine(row, kind);
    if (adapter?.isConfigured) {
      return adapter.isConfigured(runtime);
    }
    if (kind === 'paddleocr') {
      return runtime.baseUrl.length > 0 && runtime.apiKey.length > 0;
    }
    if (kind === 'mineru') {
      return (
        adapter !== undefined &&
        runtime.baseUrl.length > 0 &&
        runtime.apiKey.length > 0
      );
    }
    // local_ppocr and vision require a registered adapter implementing isConfigured (or explicit presence).
    return adapter !== undefined;
  }

  function getEngineStatus(kind: OcrEngineKind): OcrEngineAvailabilityStatus {
    const row = readRawRow();
    return {
      configured: isEngineConfigured(row, kind),
      isLocal: isOcrEngineLocal(db, kind, row?.vision_model_id ?? null),
    };
  }

  function getEngineRuntime(kind: OcrEngineKind): {
    readonly dpi: number;
    readonly runtime: OcrRuntimeConfig;
  } {
    const row = readRawRow();
    const runtime = buildRuntimeForEngine(row, kind);
    const dpi =
      kind === 'vision'
        ? (row?.vision_dpi ?? DEFAULT_VISION_OCR_DPI)
        : (row?.dpi ?? DEFAULT_OCR_DPI);
    return { dpi, runtime };
  }

  function getSettingsView(): OcrSettingsView {
    const row = readRawRow();
    const paddleKey = getKeyView(
      row?.api_key_encrypted,
      row?.api_key_masked,
      PADDLEOCR_KEY_AAD,
    );
    const mineruKey = getKeyView(
      row?.mineru_api_key_encrypted,
      row?.mineru_api_key_masked,
      MINERU_KEY_AAD,
    );

    const primaryEngine = row?.engine ?? DEFAULT_OCR_ENGINE;
    const fallbackEngine = row?.fallback_engine ?? null;
    const paddleBaseUrl = resolveEffectiveUrl(
      row?.base_url,
      DEFAULT_PADDLEOCR_BASE_URL,
    );
    const paddleModel = row?.model ?? DEFAULT_OCR_MODEL;
    const paddlePoll = row?.poll_interval_ms ?? DEFAULT_OCR_POLL_INTERVAL_MS;
    const paddleTimeout = row?.timeout_ms ?? DEFAULT_OCR_TIMEOUT_MS;
    const dpi = row?.dpi ?? DEFAULT_OCR_DPI;

    return {
      enabled: row ? row.enabled === 1 : true,
      engine: primaryEngine,
      primaryEngine,
      fallbackEngine,
      model: paddleModel,
      baseUrl: paddleBaseUrl,
      hasApiKey: paddleKey.hasApiKey,
      apiKeyMasked: paddleKey.apiKeyMasked,
      dpi,
      pollIntervalMs: paddlePoll,
      timeoutMs: paddleTimeout,
      paddleocr: {
        model: paddleModel,
        baseUrl: paddleBaseUrl,
        hasApiKey: paddleKey.hasApiKey,
        apiKeyMasked: paddleKey.apiKeyMasked,
        pollIntervalMs: paddlePoll,
        timeoutMs: paddleTimeout,
      },
      mineru: {
        baseUrl: resolveEffectiveUrl(
          row?.mineru_base_url,
          DEFAULT_MINERU_BASE_URL,
        ),
        hasApiKey: mineruKey.hasApiKey,
        apiKeyMasked: mineruKey.apiKeyMasked,
        modelVersion: row?.mineru_model_version || DEFAULT_MINERU_MODEL_VERSION,
        batchSize: row?.mineru_batch_size ?? DEFAULT_MINERU_BATCH_SIZE,
        pollIntervalMs:
          row?.mineru_poll_interval_ms ?? DEFAULT_OCR_POLL_INTERVAL_MS,
        timeoutMs: row?.mineru_timeout_ms ?? DEFAULT_OCR_TIMEOUT_MS,
      },
      localPpocr: {
        tier: row?.local_ppocr_tier ?? DEFAULT_LOCAL_PPOCR_TIER,
        modelDir: row?.local_ppocr_model_dir ?? '',
        mirrorUrl: resolveEffectiveUrl(
          row?.local_ppocr_mirror_url,
          DEFAULT_LOCAL_PPOCR_MIRROR_URL,
        ),
      },
      vision: {
        modelId: row?.vision_model_id ?? null,
        dpi: row?.vision_dpi ?? DEFAULT_VISION_OCR_DPI,
        concurrency: row?.vision_concurrency ?? DEFAULT_VISION_OCR_CONCURRENCY,
      },
      updatedAt: row?.updated_at ?? clock.toIsoString(),
    };
  }

  function getRuntimeState(): OcrRuntimeState {
    const row = readRawRow();
    const enabled = row ? row.enabled === 1 : true;
    const primaryEngine = row?.engine ?? DEFAULT_OCR_ENGINE;
    const fallbackEngine = row?.fallback_engine ?? null;
    const configured = isEngineConfigured(row, primaryEngine);
    const { dpi, runtime } = getEngineRuntime(primaryEngine);

    return {
      enabled,
      configured,
      primaryEngine,
      fallbackEngine,
      dpi,
      runtime: configured ? runtime : null,
    };
  }

  function applyCloudKeyUpdate(params: {
    readonly rawApiKey: string | null | undefined;
    readonly currentEncrypted: string | null;
    readonly currentMasked: string | null;
    readonly originChanged: boolean;
    readonly aad: string;
    readonly fieldName: string;
  }): {
    readonly encrypted: string | null;
    readonly masked: string | null;
  } {
    const {
      rawApiKey,
      currentEncrypted,
      currentMasked,
      originChanged,
      aad,
      fieldName,
    } = params;
    if (rawApiKey !== undefined) {
      if (rawApiKey === null) {
        return { encrypted: null, masked: null };
      }
      if (typeof rawApiKey !== 'string') {
        throw new OcrServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: `Field "${fieldName}" must be a string or null.`,
        });
      }
      const trimmed = rawApiKey.trim();
      if (trimmed.length === 0) {
        return { encrypted: null, masked: null };
      }
      redactor.register(trimmed);
      return {
        encrypted: secretCipher.encrypt(trimmed, aad),
        masked: maskSecretTail4(trimmed),
      };
    }
    if (originChanged) {
      // Prevent two-step origin-swap stored-key exfiltration scoped ONLY to this engine.
      return { encrypted: null, masked: null };
    }
    return { encrypted: currentEncrypted, masked: currentMasked };
  }

  function updateSettings(patch: UpdateOcrSettingsRequest): OcrSettingsView {
    const current = readRawRow();

    let nextEnabled = current ? current.enabled === 1 : true;
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') {
        throw new OcrServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Field "enabled" must be a boolean.',
        });
      }
      nextEnabled = patch.enabled;
    }

    const nextEngine: OcrEngineKind =
      patch.primaryEngine !== undefined
        ? parseOcrEngine(patch.primaryEngine, 'primaryEngine')
        : patch.engine !== undefined
          ? parseOcrEngine(patch.engine, 'engine')
          : (current?.engine ?? DEFAULT_OCR_ENGINE);

    let nextFallbackEngine: OcrEngineKind | null =
      current?.fallback_engine ?? null;
    if (patch.fallbackEngine !== undefined) {
      if (patch.fallbackEngine === null) {
        nextFallbackEngine = null;
      } else {
        nextFallbackEngine = parseOcrEngine(
          patch.fallbackEngine,
          'fallbackEngine',
        );
      }
    }
    if (nextFallbackEngine !== null && nextFallbackEngine === nextEngine) {
      throw new OcrServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: '回退 OCR 引擎不能与主引擎相同。',
      });
    }

    const paddlePatch = patch.paddleocr;
    const rawPaddleModel = paddlePatch?.model ?? patch.model;
    const nextModel: OcrModel =
      rawPaddleModel !== undefined
        ? parseOcrModel(rawPaddleModel)
        : (current?.model ?? DEFAULT_OCR_MODEL);

    const currentPaddleBaseUrl = resolveEffectiveUrl(
      current?.base_url,
      DEFAULT_PADDLEOCR_BASE_URL,
    );
    const rawPaddleBaseUrl = paddlePatch?.baseUrl ?? patch.baseUrl;
    let nextBaseUrl = currentPaddleBaseUrl;
    if (rawPaddleBaseUrl !== undefined) {
      const validated = validateAndNormalizeUrl(rawPaddleBaseUrl, true);
      nextBaseUrl =
        validated.length > 0 ? validated : DEFAULT_PADDLEOCR_BASE_URL;
    }
    const paddleOriginChanged =
      rawPaddleBaseUrl !== undefined &&
      extractUrlOrigin(currentPaddleBaseUrl) !== extractUrlOrigin(nextBaseUrl);

    const paddleKey = applyCloudKeyUpdate({
      rawApiKey:
        paddlePatch?.apiKey !== undefined ? paddlePatch.apiKey : patch.apiKey,
      currentEncrypted: current?.api_key_encrypted ?? null,
      currentMasked: current?.api_key_masked ?? null,
      originChanged: paddleOriginChanged,
      aad: PADDLEOCR_KEY_AAD,
      fieldName: 'apiKey',
    });

    const nextDpi =
      patch.dpi !== undefined
        ? parseBoundedInt(patch.dpi, 'dpi', MIN_OCR_DPI, MAX_OCR_DPI)
        : (current?.dpi ?? DEFAULT_OCR_DPI);

    const rawPaddlePoll = paddlePatch?.pollIntervalMs ?? patch.pollIntervalMs;
    const nextPollIntervalMs =
      rawPaddlePoll !== undefined
        ? parseBoundedInt(
            rawPaddlePoll,
            'pollIntervalMs',
            MIN_OCR_POLL_INTERVAL_MS,
            MAX_OCR_POLL_INTERVAL_MS,
          )
        : (current?.poll_interval_ms ?? DEFAULT_OCR_POLL_INTERVAL_MS);

    const rawPaddleTimeout = paddlePatch?.timeoutMs ?? patch.timeoutMs;
    const nextTimeoutMs =
      rawPaddleTimeout !== undefined
        ? parseBoundedInt(
            rawPaddleTimeout,
            'timeoutMs',
            MIN_OCR_TIMEOUT_MS,
            MAX_OCR_TIMEOUT_MS,
          )
        : (current?.timeout_ms ?? DEFAULT_OCR_TIMEOUT_MS);

    // MinerU 4.5 isolated config
    const mineruPatch = patch.mineru;
    const currentMineruBaseUrl = resolveEffectiveUrl(
      current?.mineru_base_url,
      DEFAULT_MINERU_BASE_URL,
    );
    let nextMineruBaseUrl = currentMineruBaseUrl;
    if (mineruPatch?.baseUrl !== undefined) {
      const validated = validateAndNormalizeUrl(
        mineruPatch.baseUrl,
        true,
        'mineru.baseUrl',
      );
      nextMineruBaseUrl =
        validated.length > 0 ? validated : DEFAULT_MINERU_BASE_URL;
    }
    const mineruOriginChanged =
      mineruPatch?.baseUrl !== undefined &&
      extractUrlOrigin(currentMineruBaseUrl) !==
        extractUrlOrigin(nextMineruBaseUrl);

    const mineruKey = applyCloudKeyUpdate({
      rawApiKey: mineruPatch?.apiKey,
      currentEncrypted: current?.mineru_api_key_encrypted ?? null,
      currentMasked: current?.mineru_api_key_masked ?? null,
      originChanged: mineruOriginChanged,
      aad: MINERU_KEY_AAD,
      fieldName: 'mineru.apiKey',
    });

    const nextMineruModelVersion =
      mineruPatch?.modelVersion !== undefined
        ? (parseOptionalString(
            mineruPatch.modelVersion,
            'mineru.modelVersion',
          ) ?? DEFAULT_MINERU_MODEL_VERSION)
        : current?.mineru_model_version || DEFAULT_MINERU_MODEL_VERSION;

    const nextMineruBatchSize =
      mineruPatch?.batchSize !== undefined
        ? parseBoundedInt(
            mineruPatch.batchSize,
            'mineru.batchSize',
            MIN_MINERU_BATCH_SIZE,
            MAX_MINERU_BATCH_SIZE,
          )
        : (current?.mineru_batch_size ?? DEFAULT_MINERU_BATCH_SIZE);

    const nextMineruPoll =
      mineruPatch?.pollIntervalMs !== undefined
        ? parseBoundedInt(
            mineruPatch.pollIntervalMs,
            'mineru.pollIntervalMs',
            MIN_OCR_POLL_INTERVAL_MS,
            MAX_OCR_POLL_INTERVAL_MS,
          )
        : (current?.mineru_poll_interval_ms ?? DEFAULT_OCR_POLL_INTERVAL_MS);

    const nextMineruTimeout =
      mineruPatch?.timeoutMs !== undefined
        ? parseBoundedInt(
            mineruPatch.timeoutMs,
            'mineru.timeoutMs',
            MIN_OCR_TIMEOUT_MS,
            MAX_OCR_TIMEOUT_MS,
          )
        : (current?.mineru_timeout_ms ?? DEFAULT_OCR_TIMEOUT_MS);

    // Local PP-OCRv6 isolated config
    const localPatch = patch.localPpocr;
    const nextLocalTier: LocalPpocrTier =
      localPatch?.tier !== undefined
        ? parseLocalPpocrTier(localPatch.tier)
        : (current?.local_ppocr_tier ?? DEFAULT_LOCAL_PPOCR_TIER);
    const nextLocalModelDir =
      localPatch?.modelDir !== undefined
        ? (parseOptionalString(localPatch.modelDir, 'localPpocr.modelDir') ??
          '')
        : (current?.local_ppocr_model_dir ?? '');
    let nextLocalMirrorUrl = resolveEffectiveUrl(
      current?.local_ppocr_mirror_url,
      DEFAULT_LOCAL_PPOCR_MIRROR_URL,
    );
    if (localPatch?.mirrorUrl !== undefined) {
      const validated = validateAndNormalizeUrl(
        localPatch.mirrorUrl,
        true,
        'localPpocr.mirrorUrl',
      );
      nextLocalMirrorUrl =
        validated.length > 0 ? validated : DEFAULT_LOCAL_PPOCR_MIRROR_URL;
    }

    // Vision OCR isolated config
    const visionPatch = patch.vision;
    const nextVisionModelId =
      visionPatch?.modelId !== undefined
        ? (parseOptionalString(visionPatch.modelId, 'vision.modelId') ?? null)
        : (current?.vision_model_id ?? null);
    const nextVisionDpi =
      visionPatch?.dpi !== undefined
        ? parseBoundedInt(
            visionPatch.dpi,
            'vision.dpi',
            MIN_OCR_DPI,
            MAX_OCR_DPI,
          )
        : (current?.vision_dpi ?? DEFAULT_VISION_OCR_DPI);
    const nextVisionConcurrency =
      visionPatch?.concurrency !== undefined
        ? parseBoundedInt(
            visionPatch.concurrency,
            'vision.concurrency',
            MIN_VISION_OCR_CONCURRENCY,
            MAX_VISION_OCR_CONCURRENCY,
          )
        : (current?.vision_concurrency ?? DEFAULT_VISION_OCR_CONCURRENCY);

    const updatedAt = clock.toIsoString();

    db.prepare(
      `INSERT INTO ocr_settings (
         id, enabled, engine, fallback_engine,
         model, base_url, api_key_encrypted, api_key_masked,
         dpi, poll_interval_ms, timeout_ms,
         mineru_base_url, mineru_api_key_encrypted, mineru_api_key_masked,
         mineru_model_version, mineru_batch_size, mineru_poll_interval_ms, mineru_timeout_ms,
         local_ppocr_tier, local_ppocr_model_dir, local_ppocr_mirror_url,
         vision_model_id, vision_dpi, vision_concurrency, updated_at
       )
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         enabled = excluded.enabled,
         engine = excluded.engine,
         fallback_engine = excluded.fallback_engine,
         model = excluded.model,
         base_url = excluded.base_url,
         api_key_encrypted = excluded.api_key_encrypted,
         api_key_masked = excluded.api_key_masked,
         dpi = excluded.dpi,
         poll_interval_ms = excluded.poll_interval_ms,
         timeout_ms = excluded.timeout_ms,
         mineru_base_url = excluded.mineru_base_url,
         mineru_api_key_encrypted = excluded.mineru_api_key_encrypted,
         mineru_api_key_masked = excluded.mineru_api_key_masked,
         mineru_model_version = excluded.mineru_model_version,
         mineru_batch_size = excluded.mineru_batch_size,
         mineru_poll_interval_ms = excluded.mineru_poll_interval_ms,
         mineru_timeout_ms = excluded.mineru_timeout_ms,
         local_ppocr_tier = excluded.local_ppocr_tier,
         local_ppocr_model_dir = excluded.local_ppocr_model_dir,
         local_ppocr_mirror_url = excluded.local_ppocr_mirror_url,
         vision_model_id = excluded.vision_model_id,
         vision_dpi = excluded.vision_dpi,
         vision_concurrency = excluded.vision_concurrency,
         updated_at = excluded.updated_at`,
    ).run(
      nextEnabled ? 1 : 0,
      nextEngine,
      nextFallbackEngine,
      nextModel,
      nextBaseUrl,
      paddleKey.encrypted,
      paddleKey.masked,
      nextDpi,
      nextPollIntervalMs,
      nextTimeoutMs,
      nextMineruBaseUrl,
      mineruKey.encrypted,
      mineruKey.masked,
      nextMineruModelVersion,
      nextMineruBatchSize,
      nextMineruPoll,
      nextMineruTimeout,
      nextLocalTier,
      nextLocalModelDir,
      nextLocalMirrorUrl,
      nextVisionModelId,
      nextVisionDpi,
      nextVisionConcurrency,
      updatedAt,
    );

    return getSettingsView();
  }

  function resolveCloudApiKey(params: {
    readonly request: TestOcrConnectionRequest;
    readonly targetBaseUrl: string;
    readonly savedBaseUrl: string;
    readonly savedEncrypted: string | null | undefined;
    readonly aad: string;
    readonly engineLabel: string;
  }): string {
    if (
      params.request.apiKey !== undefined &&
      typeof params.request.apiKey !== 'string'
    ) {
      throw new OcrServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Field "apiKey" must be a string.',
      });
    }
    const suppliedKey = params.request.apiKey?.trim() ?? '';
    const baseUrlOverriddenToDifferentTarget =
      params.request.baseUrl !== undefined &&
      params.targetBaseUrl !== params.savedBaseUrl;

    if (suppliedKey.length > 0) {
      return suppliedKey;
    }
    if (baseUrlOverriddenToDifferentTarget) {
      // CRITICAL: Never attach the saved decrypted API key when caller overrides baseUrl!
      throw new OcrServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message:
          'When testing a different OCR baseUrl than the saved endpoint, you must supply apiKey explicitly.',
      });
    }
    const savedKey = decryptKey(params.savedEncrypted, params.aad);
    if (!savedKey) {
      throw new OcrServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: `${params.engineLabel} API key is not configured.`,
      });
    }
    return savedKey;
  }

  function resolveTestConfig(
    request: TestOcrConnectionRequest,
  ): OcrRuntimeConfig {
    const savedRow = readRawRow();
    const engine: OcrEngineKind =
      request.engine !== undefined
        ? parseOcrEngine(request.engine)
        : (savedRow?.engine ?? DEFAULT_OCR_ENGINE);

    if (engine === 'local_ppocr') {
      return {
        engine: 'local_ppocr',
        model: savedRow?.model ?? DEFAULT_OCR_MODEL,
        baseUrl: '',
        apiKey: '',
        pollIntervalMs: DEFAULT_OCR_POLL_INTERVAL_MS,
        timeoutMs: DEFAULT_OCR_TIMEOUT_MS,
        tier:
          request.tier !== undefined
            ? parseLocalPpocrTier(request.tier)
            : (savedRow?.local_ppocr_tier ?? DEFAULT_LOCAL_PPOCR_TIER),
        modelDir:
          request.modelDir !== undefined
            ? (parseOptionalString(request.modelDir, 'modelDir') ?? '')
            : (savedRow?.local_ppocr_model_dir ?? ''),
        mirrorUrl: resolveEffectiveUrl(
          savedRow?.local_ppocr_mirror_url,
          DEFAULT_LOCAL_PPOCR_MIRROR_URL,
        ),
      };
    }

    if (engine === 'vision') {
      return {
        engine: 'vision',
        model: savedRow?.model ?? DEFAULT_OCR_MODEL,
        baseUrl: '',
        apiKey: '',
        pollIntervalMs: DEFAULT_OCR_POLL_INTERVAL_MS,
        timeoutMs: DEFAULT_OCR_TIMEOUT_MS,
        dpi: savedRow?.vision_dpi ?? DEFAULT_VISION_OCR_DPI,
        modelId:
          request.modelId !== undefined
            ? (parseOptionalString(request.modelId, 'modelId') ?? null)
            : (savedRow?.vision_model_id ?? null),
        concurrency:
          request.concurrency !== undefined
            ? parseBoundedInt(
                request.concurrency,
                'concurrency',
                MIN_VISION_OCR_CONCURRENCY,
                MAX_VISION_OCR_CONCURRENCY,
              )
            : (savedRow?.vision_concurrency ?? DEFAULT_VISION_OCR_CONCURRENCY),
      };
    }

    if (engine === 'mineru') {
      const rawSavedBaseUrl = resolveEffectiveUrl(
        savedRow?.mineru_base_url,
        DEFAULT_MINERU_BASE_URL,
      );
      let savedBaseUrl: string;
      try {
        savedBaseUrl = validateOcrBaseUrl(rawSavedBaseUrl);
      } catch {
        savedBaseUrl = rawSavedBaseUrl;
      }
      const targetBaseUrl =
        request.baseUrl !== undefined
          ? validateAndNormalizeUrl(request.baseUrl, false)
          : validateAndNormalizeUrl(savedBaseUrl, false);
      const apiKey = resolveCloudApiKey({
        request,
        targetBaseUrl,
        savedBaseUrl,
        savedEncrypted: savedRow?.mineru_api_key_encrypted,
        aad: MINERU_KEY_AAD,
        engineLabel: 'MinerU',
      });
      return {
        engine: 'mineru',
        model: savedRow?.model ?? DEFAULT_OCR_MODEL,
        modelVersion:
          request.modelVersion !== undefined
            ? (parseOptionalString(request.modelVersion, 'modelVersion') ??
              DEFAULT_MINERU_MODEL_VERSION)
            : savedRow?.mineru_model_version || DEFAULT_MINERU_MODEL_VERSION,
        batchSize: savedRow?.mineru_batch_size ?? DEFAULT_MINERU_BATCH_SIZE,
        baseUrl: targetBaseUrl,
        apiKey,
        pollIntervalMs:
          request.pollIntervalMs !== undefined
            ? parseBoundedInt(
                request.pollIntervalMs,
                'pollIntervalMs',
                MIN_OCR_POLL_INTERVAL_MS,
                MAX_OCR_POLL_INTERVAL_MS,
              )
            : (savedRow?.mineru_poll_interval_ms ??
              DEFAULT_OCR_POLL_INTERVAL_MS),
        timeoutMs:
          request.timeoutMs !== undefined
            ? parseBoundedInt(
                request.timeoutMs,
                'timeoutMs',
                MIN_OCR_TIMEOUT_MS,
                MAX_OCR_TIMEOUT_MS,
              )
            : (savedRow?.mineru_timeout_ms ?? DEFAULT_OCR_TIMEOUT_MS),
      };
    }

    // Default: paddleocr
    const rawSavedBaseUrl = resolveEffectiveUrl(
      savedRow?.base_url,
      DEFAULT_PADDLEOCR_BASE_URL,
    );
    let savedBaseUrl = DEFAULT_PADDLEOCR_BASE_URL;
    if (rawSavedBaseUrl.length > 0) {
      try {
        savedBaseUrl = validateOcrBaseUrl(rawSavedBaseUrl);
      } catch {
        savedBaseUrl = rawSavedBaseUrl;
      }
    }

    const model: OcrModel =
      request.model !== undefined
        ? parseOcrModel(request.model)
        : (savedRow?.model ?? DEFAULT_OCR_MODEL);

    const targetBaseUrl =
      request.baseUrl !== undefined
        ? validateAndNormalizeUrl(request.baseUrl, false)
        : validateAndNormalizeUrl(savedBaseUrl, false);

    const pollIntervalMs =
      request.pollIntervalMs !== undefined
        ? parseBoundedInt(
            request.pollIntervalMs,
            'pollIntervalMs',
            MIN_OCR_POLL_INTERVAL_MS,
            MAX_OCR_POLL_INTERVAL_MS,
          )
        : (savedRow?.poll_interval_ms ?? DEFAULT_OCR_POLL_INTERVAL_MS);

    const timeoutMs =
      request.timeoutMs !== undefined
        ? parseBoundedInt(
            request.timeoutMs,
            'timeoutMs',
            MIN_OCR_TIMEOUT_MS,
            MAX_OCR_TIMEOUT_MS,
          )
        : (savedRow?.timeout_ms ?? DEFAULT_OCR_TIMEOUT_MS);

    const apiKey = resolveCloudApiKey({
      request,
      targetBaseUrl,
      savedBaseUrl,
      savedEncrypted: savedRow?.api_key_encrypted,
      aad: PADDLEOCR_KEY_AAD,
      engineLabel: 'OCR',
    });

    return {
      engine: 'paddleocr',
      model,
      baseUrl: targetBaseUrl,
      apiKey,
      pollIntervalMs,
      timeoutMs,
    };
  }

  function scrubUnsavedAndRegisteredSecrets(
    raw: string,
    apiKey: string,
  ): string {
    return redactSecrets(
      redactor.redact(raw),
      apiKey.length > 0 ? [apiKey] : undefined,
    );
  }

  async function testConnection(
    request: TestOcrConnectionRequest,
    signal?: AbortSignal,
  ): Promise<TestOcrConnectionResponse> {
    const runtimeConfig = resolveTestConfig(request);
    const engine = resolveOcrEngineAdapter(registry, runtimeConfig.engine);
    const startedAt = Date.now();
    try {
      const result = await engine.testConnection(runtimeConfig, signal);
      return {
        ...result,
        message: scrubUnsavedAndRegisteredSecrets(
          result.message,
          runtimeConfig.apiKey,
        ),
      };
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const rawMessage =
        error instanceof Error
          ? error.message
          : typeof error === 'string'
            ? error
            : 'OCR connectivity test failed.';
      const safeMessage = scrubUnsavedAndRegisteredSecrets(
        rawMessage,
        runtimeConfig.apiKey,
      );

      if (error instanceof OcrServiceError) {
        throw new OcrServiceError({
          statusCode: error.statusCode,
          code: error.code,
          category: error.category,
          retryable: error.retryable,
          message: safeMessage,
        });
      }

      return {
        ok: false,
        engine: runtimeConfig.engine,
        model:
          runtimeConfig.engine === 'mineru'
            ? runtimeConfig.modelVersion || DEFAULT_MINERU_MODEL_VERSION
            : runtimeConfig.model,
        latencyMs,
        errorCategory:
          error instanceof OcrEngineError ? error.category : 'network',
        message: safeMessage,
      };
    }
  }

  /**
   * Fresh-install auto-default: ONLY when `ocr_settings` has no row yet (fresh DB,
   * never upgraded from an existing user config with saved cloud keys), and bundled
   * `PP-OCRv6 Small` + sidecar runtime are detected ready, default primaryEngine
   * to `'local_ppocr'` (`small`). Existing user rows are NEVER modified.
   */
  function applyFreshInstallDefault(isBundledSmallReady: boolean): boolean {
    if (!isBundledSmallReady || !hasSettingsTable()) {
      return false;
    }
    const existing = readRawRow();
    if (existing !== null) {
      return false;
    }
    const updatedAt = clock.toIsoString();
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO ocr_settings (
           id, enabled, engine, fallback_engine,
           model, base_url, api_key_encrypted, api_key_masked,
           dpi, poll_interval_ms, timeout_ms,
           mineru_base_url, mineru_api_key_encrypted, mineru_api_key_masked,
           mineru_model_version, mineru_batch_size, mineru_poll_interval_ms, mineru_timeout_ms,
           local_ppocr_tier, local_ppocr_model_dir, local_ppocr_mirror_url,
           vision_model_id, vision_dpi, vision_concurrency, updated_at
         )
         VALUES (
           1, 1, 'local_ppocr', NULL,
           ?, ?, NULL, NULL,
           ?, ?, ?,
           ?, NULL, NULL,
           ?, ?, ?, ?,
           'small', '', ?,
           NULL, ?, ?, ?
         )`,
      )
      .run(
        DEFAULT_OCR_MODEL,
        DEFAULT_PADDLEOCR_BASE_URL,
        DEFAULT_OCR_DPI,
        DEFAULT_OCR_POLL_INTERVAL_MS,
        DEFAULT_OCR_TIMEOUT_MS,
        DEFAULT_MINERU_BASE_URL,
        DEFAULT_MINERU_MODEL_VERSION,
        DEFAULT_MINERU_BATCH_SIZE,
        DEFAULT_OCR_POLL_INTERVAL_MS,
        DEFAULT_OCR_TIMEOUT_MS,
        DEFAULT_LOCAL_PPOCR_MIRROR_URL,
        DEFAULT_VISION_OCR_DPI,
        DEFAULT_VISION_OCR_CONCURRENCY,
        updatedAt,
      );
    return Number(result.changes) > 0;
  }

  return {
    registerSavedSecrets,
    applyFreshInstallDefault,
    getSettingsView,
    getRuntimeState,
    getEngineStatus,
    getEngineRuntime,
    updateSettings,
    testConnection,
  };
}

export type OcrConfigService = ReturnType<typeof createOcrConfigService>;
