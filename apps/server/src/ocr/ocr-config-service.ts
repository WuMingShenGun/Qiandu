import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_OCR_DPI,
  DEFAULT_OCR_ENGINE,
  DEFAULT_OCR_MODEL,
  DEFAULT_OCR_POLL_INTERVAL_MS,
  DEFAULT_OCR_TIMEOUT_MS,
  DEFAULT_PADDLEOCR_BASE_URL,
  MAX_OCR_DPI,
  MAX_OCR_POLL_INTERVAL_MS,
  MAX_OCR_TIMEOUT_MS,
  MIN_OCR_DPI,
  MIN_OCR_POLL_INTERVAL_MS,
  MIN_OCR_TIMEOUT_MS,
  OCR_ENGINES,
  OCR_MODELS,
  type ApiErrorCode,
  type Clock,
  type ErrorCategory,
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
  type OcrEngine,
  type OcrRuntimeConfig,
} from './ocr-engine.ts';
import { validateOcrBaseUrl } from './paddleocr-adapter.ts';

export { DEFAULT_PADDLEOCR_BASE_URL };

const OCR_KEY_AAD = 'ocr_settings:api_key';

function resolveEffectiveBaseUrl(rawUrl: string | null | undefined): string {
  const trimmed = rawUrl?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : DEFAULT_PADDLEOCR_BASE_URL;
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
  readonly model: OcrModel;
  readonly base_url: string;
  readonly api_key_encrypted: string | null;
  readonly api_key_masked: string | null;
  readonly dpi: number;
  readonly poll_interval_ms: number;
  readonly timeout_ms: number;
  readonly updated_at: string;
}

interface OcrRuntimeState {
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly dpi: number;
  readonly runtime: OcrRuntimeConfig | null;
}

interface OcrConfigServiceOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly secretCipher: SecretCipher;
  readonly redactor: SecretRedactor;
  readonly ocrEngine: OcrEngine;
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

function parseOcrEngine(raw: unknown): OcrEngineKind {
  if (!isOcrEngineKind(raw)) {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Unsupported OCR engine "${String(raw)}".`,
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

function validateAndNormalizeUrl(raw: unknown, allowEmpty: boolean): string {
  if (typeof raw !== 'string') {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Field "baseUrl" must be a string.',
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
      message: 'Field "baseUrl" must be a valid HTTP or HTTPS URL.',
    });
  }
  try {
    return validateOcrBaseUrl(trimmed);
  } catch (error) {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: error instanceof Error ? error.message : 'Invalid OCR baseUrl.',
    });
  }
}

export function createOcrConfigService(options: OcrConfigServiceOptions) {
  const { db, clock, secretCipher, redactor, ocrEngine } = options;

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
        `SELECT enabled, engine, model, base_url, api_key_encrypted, api_key_masked,
                dpi, poll_interval_ms, timeout_ms, updated_at
         FROM ocr_settings
         WHERE id = 1`,
      )
      .get() as OcrSettingsRow | undefined;
    return row ?? null;
  }

  function decryptStoredKey(row: OcrSettingsRow | null): string | null {
    if (!row || !row.api_key_encrypted) {
      return null;
    }
    try {
      const plaintext = secretCipher.decrypt(
        row.api_key_encrypted,
        OCR_KEY_AAD,
      );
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
        decryptStoredKey(row);
      }
    } catch {
      // Do not crash boot if an unrelated test fixture has no valid ciphertext.
    }
  }

  function getSettingsView(): OcrSettingsView {
    const row = readRawRow();
    if (!row) {
      return {
        enabled: true,
        engine: DEFAULT_OCR_ENGINE,
        model: DEFAULT_OCR_MODEL,
        baseUrl: DEFAULT_PADDLEOCR_BASE_URL,
        hasApiKey: false,
        apiKeyMasked: null,
        dpi: DEFAULT_OCR_DPI,
        pollIntervalMs: DEFAULT_OCR_POLL_INTERVAL_MS,
        timeoutMs: DEFAULT_OCR_TIMEOUT_MS,
        updatedAt: clock.toIsoString(),
      };
    }

    let hasApiKey =
      row.api_key_encrypted !== null && row.api_key_encrypted.length > 0;
    let apiKeyMasked: string | null = null;
    if (hasApiKey) {
      if (row.api_key_masked && row.api_key_masked.length > 0) {
        apiKeyMasked = row.api_key_masked;
      } else {
        const decrypted = decryptStoredKey(row);
        if (decrypted) {
          apiKeyMasked = maskSecretTail4(decrypted);
        } else {
          // Cross-machine master.key mismatch: prompt user to re-enter API key.
          hasApiKey = false;
          apiKeyMasked = null;
        }
      }
    }

    return {
      enabled: row.enabled === 1,
      engine: row.engine,
      model: row.model,
      baseUrl: resolveEffectiveBaseUrl(row.base_url),
      hasApiKey,
      apiKeyMasked,
      dpi: row.dpi,
      pollIntervalMs: row.poll_interval_ms,
      timeoutMs: row.timeout_ms,
      updatedAt: row.updated_at,
    };
  }

  function getRuntimeState(): OcrRuntimeState {
    const row = readRawRow();
    if (!row) {
      return {
        enabled: true,
        configured: false,
        dpi: DEFAULT_OCR_DPI,
        runtime: null,
      };
    }

    const enabled = row.enabled === 1;
    const baseUrl = resolveEffectiveBaseUrl(row.base_url);
    const apiKey = decryptStoredKey(row);
    const configured =
      baseUrl.length > 0 && apiKey !== null && apiKey.length > 0;

    return {
      enabled,
      configured,
      dpi: row.dpi,
      runtime: configured
        ? {
            engine: row.engine,
            model: row.model,
            baseUrl,
            apiKey,
            pollIntervalMs: row.poll_interval_ms,
            timeoutMs: row.timeout_ms,
          }
        : null,
    };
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
      patch.engine !== undefined
        ? parseOcrEngine(patch.engine)
        : (current?.engine ?? DEFAULT_OCR_ENGINE);

    const nextModel: OcrModel =
      patch.model !== undefined
        ? parseOcrModel(patch.model)
        : (current?.model ?? DEFAULT_OCR_MODEL);

    const currentBaseUrl = resolveEffectiveBaseUrl(current?.base_url);
    let nextBaseUrl = currentBaseUrl;
    if (patch.baseUrl !== undefined) {
      const validated = validateAndNormalizeUrl(patch.baseUrl, true);
      nextBaseUrl =
        validated.length > 0 ? validated : DEFAULT_PADDLEOCR_BASE_URL;
    }

    const previousOrigin = extractUrlOrigin(currentBaseUrl);
    const nextOrigin = extractUrlOrigin(nextBaseUrl);
    const originChanged =
      patch.baseUrl !== undefined && previousOrigin !== nextOrigin;

    let nextKeyEncrypted = current?.api_key_encrypted ?? null;
    let nextKeyMasked = current?.api_key_masked ?? null;
    if (patch.apiKey !== undefined) {
      if (patch.apiKey === null) {
        nextKeyEncrypted = null;
        nextKeyMasked = null;
      } else if (typeof patch.apiKey === 'string') {
        const trimmedKey = patch.apiKey.trim();
        if (trimmedKey.length === 0) {
          nextKeyEncrypted = null;
          nextKeyMasked = null;
        } else {
          redactor.register(trimmedKey);
          nextKeyEncrypted = secretCipher.encrypt(trimmedKey, OCR_KEY_AAD);
          nextKeyMasked = maskSecretTail4(trimmedKey);
        }
      } else {
        throw new OcrServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Field "apiKey" must be a string or null.',
        });
      }
    } else if (originChanged) {
      // Prevent two-step origin-swap stored-key exfiltration: changing baseUrl
      // to a different origin without supplying a new apiKey clears the stored key.
      nextKeyEncrypted = null;
      nextKeyMasked = null;
    }

    const nextDpi =
      patch.dpi !== undefined
        ? parseBoundedInt(patch.dpi, 'dpi', MIN_OCR_DPI, MAX_OCR_DPI)
        : (current?.dpi ?? DEFAULT_OCR_DPI);

    const nextPollIntervalMs =
      patch.pollIntervalMs !== undefined
        ? parseBoundedInt(
            patch.pollIntervalMs,
            'pollIntervalMs',
            MIN_OCR_POLL_INTERVAL_MS,
            MAX_OCR_POLL_INTERVAL_MS,
          )
        : (current?.poll_interval_ms ?? DEFAULT_OCR_POLL_INTERVAL_MS);

    const nextTimeoutMs =
      patch.timeoutMs !== undefined
        ? parseBoundedInt(
            patch.timeoutMs,
            'timeoutMs',
            MIN_OCR_TIMEOUT_MS,
            MAX_OCR_TIMEOUT_MS,
          )
        : (current?.timeout_ms ?? DEFAULT_OCR_TIMEOUT_MS);

    const updatedAt = clock.toIsoString();

    db.prepare(
      `INSERT INTO ocr_settings (
         id, enabled, engine, model, base_url, api_key_encrypted, api_key_masked,
         dpi, poll_interval_ms, timeout_ms, updated_at
       )
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         enabled = excluded.enabled,
         engine = excluded.engine,
         model = excluded.model,
         base_url = excluded.base_url,
         api_key_encrypted = excluded.api_key_encrypted,
         api_key_masked = excluded.api_key_masked,
         dpi = excluded.dpi,
         poll_interval_ms = excluded.poll_interval_ms,
         timeout_ms = excluded.timeout_ms,
         updated_at = excluded.updated_at`,
    ).run(
      nextEnabled ? 1 : 0,
      nextEngine,
      nextModel,
      nextBaseUrl,
      nextKeyEncrypted,
      nextKeyMasked,
      nextDpi,
      nextPollIntervalMs,
      nextTimeoutMs,
      updatedAt,
    );

    return getSettingsView();
  }

  function resolveTestConfig(
    request: TestOcrConnectionRequest,
  ): OcrRuntimeConfig {
    const savedRow = readRawRow();
    const rawSavedBaseUrl = resolveEffectiveBaseUrl(savedRow?.base_url);
    let savedBaseUrl = DEFAULT_PADDLEOCR_BASE_URL;
    if (rawSavedBaseUrl.length > 0) {
      try {
        savedBaseUrl = validateOcrBaseUrl(rawSavedBaseUrl);
      } catch {
        savedBaseUrl = rawSavedBaseUrl;
      }
    }

    const engine: OcrEngineKind =
      request.engine !== undefined
        ? parseOcrEngine(request.engine)
        : (savedRow?.engine ?? DEFAULT_OCR_ENGINE);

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

    if (request.apiKey !== undefined && typeof request.apiKey !== 'string') {
      throw new OcrServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Field "apiKey" must be a string.',
      });
    }

    const suppliedKey = request.apiKey?.trim() ?? '';
    const baseUrlOverriddenToDifferentTarget =
      request.baseUrl !== undefined && targetBaseUrl !== savedBaseUrl;

    let apiKey: string;
    if (suppliedKey.length > 0) {
      apiKey = suppliedKey;
    } else if (baseUrlOverriddenToDifferentTarget) {
      // CRITICAL: Never attach the saved decrypted API key when caller overrides baseUrl!
      throw new OcrServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message:
          'When testing a different OCR baseUrl than the saved endpoint, you must supply apiKey explicitly.',
      });
    } else {
      const savedKey = decryptStoredKey(savedRow);
      if (!savedKey) {
        throw new OcrServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'OCR API key is not configured.',
        });
      }
      apiKey = savedKey;
    }

    return {
      engine,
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
    const startedAt = Date.now();
    try {
      const result = await ocrEngine.testConnection(runtimeConfig, signal);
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
        model: runtimeConfig.model,
        latencyMs,
        errorCategory:
          error instanceof OcrEngineError ? error.category : 'network',
        message: safeMessage,
      };
    }
  }

  return {
    registerSavedSecrets,
    getSettingsView,
    getRuntimeState,
    updateSettings,
    testConnection,
  };
}

export type OcrConfigService = ReturnType<typeof createOcrConfigService>;
