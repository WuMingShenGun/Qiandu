import {
  knownModelCapabilities,
  type ModelCapabilityMetadata,
} from './model-capabilities.ts';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  CAPABILITY_SOURCES,
  D9_MODEL_DEFAULTS,
  DEFAULT_HTTP_PROVIDER_MAX_CONCURRENCY,
  HTTP_PROTOCOLS,
  INPUT_MODALITIES,
  MODEL_TIERS,
  PROVIDER_KINDS,
  REASONING_LEVELS,
  type AcpAuthStatus,
  type CapabilityModelSummary,
  type CapabilitySource,
  type Clock,
  type ConfirmModelCapabilitiesRequest,
  type CreateModelRequest,
  type CreateProviderRequest,
  type HttpProtocol,
  type InputModality,
  type ModelCatalogEntry,
  type ModelProviderSummary,
  type ModelTier,
  type ModelUnitPrice,
  type ProtocolBaseUrls,
  type ProviderKind,
  type ReasoningLevel,
  type UpdateModelRequest,
  type UpdateProviderRequest,
  type UpstreamModelInfo,
} from '@qiandu/shared';
import { SecretDecryptionError, type SecretCipher } from '../secrets/crypto.ts';
import { maskSecretTail4, type SecretRedactor } from '../secrets/redaction.ts';
import { ModelServiceError } from './errors.ts';
import { resolvePresetUrls } from './presets.ts';

interface ProviderRow {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly display_name: string;
  readonly default_protocol: HttpProtocol | null;
  readonly base_url: string | null;
  readonly protocol_base_urls_json: string;
  readonly api_key_encrypted: string | null;
  readonly api_key_masked: string | null;
  readonly preset: string | null;
  readonly allow_fallback: number;
  readonly max_concurrency: number;
  readonly enabled: number;
  readonly sort_order: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ModelRow {
  readonly id: string;
  readonly provider_id: string;
  readonly provider_kind: ProviderKind;
  readonly provider_display_name: string;
  readonly provider_sort_order: number;
  readonly provider_default_protocol: HttpProtocol | null;
  readonly provider_enabled: number;
  readonly acp_auth_status: AcpAuthStatus | null;
  readonly model_id: string;
  readonly display_name: string;
  readonly protocol: HttpProtocol | null;
  readonly tier: ModelTier;
  readonly context_window: number;
  readonly max_output: number;
  readonly input_modalities_json: string;
  readonly reasoning_levels_json: string;
  readonly capability_source: CapabilitySource;
  readonly unit_price_json: string | null;
  readonly enabled: number;
  readonly sort_order: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface InternalProviderRecord {
  readonly summary: ModelProviderSummary;
  readonly apiKey: string | null;
}

export interface ResolvedModelCandidate {
  readonly visionFallbackUsed: boolean;
  readonly model: ModelCatalogEntry;
  readonly provider: InternalProviderRecord;
  readonly effectiveProtocol: HttpProtocol | null;
  readonly resolvedBaseUrl: string | null;
}

interface ModelCatalogServiceOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly cipher: SecretCipher;
  readonly redactor: SecretRedactor;
  readonly onBeforeProviderDelete?: (provider: ModelProviderSummary) => void;
  readonly onProviderDeleted?: (providerId: string) => void;
  readonly resolveModelCapabilities?: (
    modelId: string,
  ) => ModelCapabilityMetadata | null;
}

function providerKeyAad(providerId: string): string {
  return `provider:${providerId}:apiKey`;
}

function validationError(message: string): ModelServiceError {
  return new ModelServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: 'network',
    message,
    retryable: false,
  });
}

function notFoundError(message: string): ModelServiceError {
  return new ModelServiceError({
    statusCode: 404,
    code: 'NOT_FOUND',
    category: 'network',
    message,
    retryable: false,
  });
}

function conflictError(message: string): ModelServiceError {
  return new ModelServiceError({
    statusCode: 409,
    code: 'SUBMISSION_CONFLICT',
    category: 'network',
    message,
    retryable: false,
  });
}

function isSqliteConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const rec = error as { code?: unknown; errcode?: unknown; errstr?: unknown };
  if (typeof rec.errcode === 'number' && (rec.errcode & 0xff) === 19) {
    return true;
  }
  if (typeof rec.errstr === 'string' && /constraint/i.test(rec.errstr)) {
    return true;
  }
  if (
    typeof rec.code === 'string' &&
    rec.code.startsWith('SQLITE_CONSTRAINT')
  ) {
    return true;
  }
  return /SQLITE_CONSTRAINT|UNIQUE constraint failed|PRIMARY KEY constraint failed|constraint failed/i.test(
    error.message,
  );
}

function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK;');
    }
    throw error;
  }
}

function isBlockedCloudMetadataHost(rawHostname: string): boolean {
  const normalized = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  return (
    normalized === '169.254.169.254' ||
    normalized === '::ffff:a9fe:a9fe' ||
    normalized === '::ffff:169.254.169.254'
  );
}

export function parseHttpUrl(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw validationError(
      `Field "${fieldName}" must be a non-empty HTTP(S) URL.`,
    );
  }
  const trimmed = raw.trim();
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw validationError(
      `Field "${fieldName}" must not contain query parameters or URL fragments.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw validationError(`Field "${fieldName}" must be a valid HTTP(S) URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw validationError(
      `Field "${fieldName}" must use http:// or https:// protocol.`,
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw validationError(
      `Field "${fieldName}" must not contain embedded credentials.`,
    );
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw validationError(
      `Field "${fieldName}" must not contain query parameters or URL fragments.`,
    );
  }
  if (
    parsed.hostname.length === 0 ||
    isBlockedCloudMetadataHost(parsed.hostname)
  ) {
    throw validationError(
      `Field "${fieldName}" targets a disallowed host address.`,
    );
  }
  return trimmed.replace(/\/+$/, '');
}

export function validateProtocolBaseUrls(raw: unknown): ProtocolBaseUrls {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw validationError('Field "protocolBaseUrls" must be an object.');
  }

  const out: Partial<Record<HttpProtocol, string>> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!HTTP_PROTOCOLS.includes(key as HttpProtocol)) {
      throw validationError(
        `Unsupported protocol "${key}" in "protocolBaseUrls".`,
      );
    }
    if (value === undefined || value === null || value === '') {
      continue;
    }
    if (typeof value !== 'string') {
      throw validationError(
        `Field "protocolBaseUrls.${key}" must be a string URL or root-relative path.`,
      );
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.startsWith('/')) {
      if (trimmed.startsWith('//') || trimmed.includes('\\')) {
        throw validationError(
          `Field "protocolBaseUrls.${key}" must not be a protocol-relative URL.`,
        );
      }
      if (trimmed.includes('?') || trimmed.includes('#')) {
        throw validationError(
          `Field "protocolBaseUrls.${key}" must not contain query parameters or URL fragments.`,
        );
      }
      if (
        /\s/.test(trimmed) ||
        Array.from(trimmed).some((ch) => {
          const code = ch.charCodeAt(0);
          return code <= 0x1f || code === 0x7f;
        })
      ) {
        throw validationError(
          `Field "protocolBaseUrls.${key}" contains invalid whitespace or control characters.`,
        );
      }
      let resolved: URL;
      try {
        resolved = new URL(trimmed, 'http://example.invalid');
      } catch {
        throw validationError(
          `Field "protocolBaseUrls.${key}" must be a valid root-relative path.`,
        );
      }
      if (
        resolved.origin !== 'http://example.invalid' ||
        resolved.search.length > 0 ||
        resolved.hash.length > 0 ||
        resolved.username.length > 0 ||
        resolved.password.length > 0
      ) {
        throw validationError(
          `Field "protocolBaseUrls.${key}" must stay within the configured base URL origin.`,
        );
      }
      out[key as HttpProtocol] = trimmed.replace(/\/+$/, '') || '/';
    } else {
      out[key as HttpProtocol] = parseHttpUrl(
        trimmed,
        `protocolBaseUrls.${key}`,
      );
    }
  }
  return out;
}

export function resolveEffectiveBaseUrl(
  baseUrl: string,
  protocolBaseUrls: ProtocolBaseUrls,
  protocol: HttpProtocol,
): string {
  const override = protocolBaseUrls[protocol]?.trim();
  if (override && override.length > 0) {
    if (override.startsWith('/')) {
      const origin = new URL(baseUrl).origin;
      return `${origin}${override}`.replace(/\/+$/, '');
    }
    return override.replace(/\/+$/, '');
  }
  return baseUrl.trim().replace(/\/+$/, '');
}

function validateHttpProtocol(raw: unknown, fieldName: string): HttpProtocol {
  if (
    typeof raw !== 'string' ||
    !HTTP_PROTOCOLS.includes(raw as HttpProtocol)
  ) {
    throw validationError(
      `Field "${fieldName}" must be one of: ${HTTP_PROTOCOLS.join(', ')}.`,
    );
  }
  return raw as HttpProtocol;
}

function validateModelTier(raw: unknown): ModelTier {
  if (typeof raw !== 'string' || !MODEL_TIERS.includes(raw as ModelTier)) {
    throw validationError(
      `Field "tier" must be one of: ${MODEL_TIERS.join(', ')}.`,
    );
  }
  return raw as ModelTier;
}

function validateCapabilitySource(raw: unknown): CapabilitySource {
  if (
    typeof raw !== 'string' ||
    !CAPABILITY_SOURCES.includes(raw as CapabilitySource)
  ) {
    throw validationError(
      `Field "capabilitySource" must be one of: ${CAPABILITY_SOURCES.join(', ')}.`,
    );
  }
  return raw as CapabilitySource;
}

function validatePositiveInt(raw: unknown, fieldName: string): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw validationError(`Field "${fieldName}" must be a positive integer.`);
  }
  return raw;
}

function validateInputModalities(raw: unknown): readonly InputModality[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw validationError('Field "inputModalities" must be a non-empty array.');
  }
  const unique = new Set<InputModality>();
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      !INPUT_MODALITIES.includes(item as InputModality)
    ) {
      throw validationError(
        `Invalid input modality "${String(item)}". Expected one of: ${INPUT_MODALITIES.join(', ')}.`,
      );
    }
    unique.add(item as InputModality);
  }
  return Array.from(unique);
}

function validateReasoningLevels(raw: unknown): readonly ReasoningLevel[] {
  if (!Array.isArray(raw)) {
    throw validationError('Field "reasoningLevels" must be an array.');
  }
  const unique = new Set<ReasoningLevel>();
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      !REASONING_LEVELS.includes(item as ReasoningLevel)
    ) {
      throw validationError(
        `Invalid reasoning level "${String(item)}". Expected one of: ${REASONING_LEVELS.join(', ')}.`,
      );
    }
    unique.add(item as ReasoningLevel);
  }
  return Array.from(unique);
}

function validateUnitPrice(raw: unknown): ModelUnitPrice | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw validationError('Field "unitPrice" must be an object or null.');
  }
  const src = raw as Record<string, unknown>;
  const out: {
    inputPerMillion?: number;
    outputPerMillion?: number;
    cacheReadPerMillion?: number;
    cacheWritePerMillion?: number;
    currency?: string;
  } = {};

  for (const key of [
    'inputPerMillion',
    'outputPerMillion',
    'cacheReadPerMillion',
    'cacheWritePerMillion',
  ] as const) {
    const val = src[key];
    if (val !== undefined) {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
        throw validationError(
          `Field "unitPrice.${key}" must be a non-negative finite number.`,
        );
      }
      out[key] = val;
    }
  }
  if (src.currency !== undefined) {
    if (typeof src.currency !== 'string' || src.currency.trim().length === 0) {
      throw validationError(
        'Field "unitPrice.currency" must be a non-empty string.',
      );
    }
    out.currency = src.currency.trim();
  }
  return out;
}

function generateProviderId(seed: string): string {
  const slug = seed
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const suffix = randomBytes(3).toString('hex');
  return slug.length > 0 ? `${slug}-${suffix}` : `provider-${suffix}`;
}

function safeJsonParse<T>(raw: string | null, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapProviderRow(
  row: ProviderRow,
  hasDecryptableKey = row.api_key_encrypted !== null,
): ModelProviderSummary {
  const protocolBaseUrls = safeJsonParse<ProtocolBaseUrls>(
    row.protocol_base_urls_json,
    {},
  );
  return {
    id: row.id,
    kind: row.kind,
    displayName: row.display_name,
    defaultProtocol: row.default_protocol,
    ...resolvePresetUrls(row.preset, row.base_url, protocolBaseUrls),
    hasApiKey: hasDecryptableKey,
    apiKeyMasked: hasDecryptableKey ? row.api_key_masked : null,
    preset: row.preset,
    allowFallback: row.allow_fallback === 1,
    maxConcurrency: row.max_concurrency,
    enabled: row.enabled === 1,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapModelRow(row: ModelRow): ModelCatalogEntry {
  const effectiveProtocol =
    row.provider_kind === 'http'
      ? (row.protocol ?? row.provider_default_protocol)
      : null;

  const levels = safeJsonParse<(ReasoningLevel | 'minimum')[]>(
    row.reasoning_levels_json,
    [...D9_MODEL_DEFAULTS.reasoningLevels],
  );
  return {
    id: row.id,
    providerId: row.provider_id,
    providerKind: row.provider_kind,
    providerDisplayName: row.provider_display_name,
    providerSortOrder: row.provider_sort_order,
    modelId: row.model_id,
    displayName: row.display_name,
    protocol: row.protocol,
    effectiveProtocol,
    tier: row.tier,
    contextWindow: row.context_window,
    maxOutput: row.max_output,
    inputModalities: safeJsonParse<InputModality[]>(row.input_modalities_json, [
      ...D9_MODEL_DEFAULTS.inputModalities,
    ]),
    reasoningLevels: [
      ...new Set(
        levels.map((level) => (level === 'minimum' ? 'minimal' : level)),
      ),
    ],
    capabilitySource: row.capability_source,
    unitPrice: safeJsonParse<ModelUnitPrice | null>(row.unit_price_json, null),
    enabled: row.enabled === 1,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const MODEL_SELECT_SQL = `
  SELECT
    m.id,
    m.provider_id,
    p.kind AS provider_kind,
    p.display_name AS provider_display_name,
    p.sort_order AS provider_sort_order,
    p.default_protocol AS provider_default_protocol,
    p.enabled AS provider_enabled,
    acp.auth_status AS acp_auth_status,
    m.model_id,
    m.display_name,
    m.protocol,
    m.tier,
    m.context_window,
    m.max_output,
    m.input_modalities_json,
    m.reasoning_levels_json,
    m.capability_source,
    m.unit_price_json,
    m.enabled,
    m.sort_order,
    m.created_at,
    m.updated_at
  FROM model_catalog m
  INNER JOIN model_providers p ON p.id = m.provider_id
  LEFT JOIN acp_provider_configs acp ON acp.provider_id = p.id
`;

export function createModelCatalogService(options: ModelCatalogServiceOptions) {
  const { db, clock, cipher, redactor } = options;
  const resolveCapability =
    options.resolveModelCapabilities ?? knownModelCapabilities;

  function decryptProviderKey(row: ProviderRow): string | null {
    if (!row.api_key_encrypted) {
      return null;
    }
    try {
      return cipher.decrypt(row.api_key_encrypted, providerKeyAad(row.id));
    } catch (error) {
      if (error instanceof SecretDecryptionError) {
        return null;
      }
      throw error;
    }
  }

  // Register all persisted provider secrets with the redactor immediately on startup.
  const storedKeyRows = db
    .prepare(
      'SELECT id, api_key_encrypted FROM model_providers WHERE api_key_encrypted IS NOT NULL',
    )
    .all() as Array<{ id: string; api_key_encrypted: string }>;

  for (const row of storedKeyRows) {
    try {
      const plaintext = cipher.decrypt(
        row.api_key_encrypted,
        providerKeyAad(row.id),
      );
      redactor.register(plaintext);
    } catch {
      // Do not crash startup if a stale/unreadable row exists; decryption error surfaces if used.
    }
  }

  function toProviderSummary(row: ProviderRow): ModelProviderSummary {
    const hasDecryptableKey =
      row.api_key_encrypted !== null && decryptProviderKey(row) !== null;
    return mapProviderRow(row, hasDecryptableKey);
  }

  function listProviders(): ModelProviderSummary[] {
    const rows = db
      .prepare(
        `SELECT * FROM model_providers ORDER BY sort_order ASC, created_at ASC`,
      )
      .all() as unknown as ProviderRow[];
    return rows.map(toProviderSummary);
  }

  function getProviderRow(providerId: string): ProviderRow | null {
    const row = db
      .prepare('SELECT * FROM model_providers WHERE id = ?')
      .get(providerId) as ProviderRow | undefined;
    return row ?? null;
  }

  function getProviderById(providerId: string): ModelProviderSummary | null {
    const row = getProviderRow(providerId);
    return row ? toProviderSummary(row) : null;
  }

  function getProviderInternal(
    providerId: string,
  ): InternalProviderRecord | null {
    const row = getProviderRow(providerId);
    if (!row) {
      return null;
    }
    const apiKey = decryptProviderKey(row);
    if (apiKey) {
      redactor.register(apiKey);
    }
    return {
      summary: mapProviderRow(row, apiKey !== null),
      apiKey,
    };
  }

  function createProvider(input: CreateProviderRequest): ModelProviderSummary {
    const kind: ProviderKind = input.kind ?? 'http';
    if (!PROVIDER_KINDS.includes(kind)) {
      throw validationError(
        `Field "kind" must be one of: ${PROVIDER_KINDS.join(', ')}.`,
      );
    }
    if (kind !== 'http') {
      throw validationError(
        'ACP providers are managed by the ACP runtime (not yet enabled in this HTTP endpoint).',
      );
    }

    if (
      typeof input.displayName !== 'string' ||
      input.displayName.trim().length === 0
    ) {
      throw validationError('Field "displayName" must be a non-empty string.');
    }
    const displayName = input.displayName.trim();
    const defaultProtocol = validateHttpProtocol(
      input.defaultProtocol,
      'defaultProtocol',
    );
    const baseUrl = parseHttpUrl(input.baseUrl, 'baseUrl');
    const protocolBaseUrls = validateProtocolBaseUrls(input.protocolBaseUrls);

    const maxConcurrency =
      input.maxConcurrency !== undefined
        ? validatePositiveInt(input.maxConcurrency, 'maxConcurrency')
        : DEFAULT_HTTP_PROVIDER_MAX_CONCURRENCY;

    if (
      input.allowFallback !== undefined &&
      typeof input.allowFallback !== 'boolean'
    ) {
      throw validationError('Field "allowFallback" must be a boolean.');
    }
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw validationError('Field "enabled" must be a boolean.');
    }
    if (input.id !== undefined && typeof input.id !== 'string') {
      throw validationError('Field "id" must be a string.');
    }
    if (
      input.preset !== undefined &&
      input.preset !== null &&
      typeof input.preset !== 'string'
    ) {
      throw validationError('Field "preset" must be a string or null.');
    }

    const allowFallback = input.allowFallback === true;
    const enabled = input.enabled !== false;

    const rawId = input.id?.trim();
    const id =
      rawId && rawId.length > 0
        ? rawId
        : generateProviderId(input.preset ?? displayName);

    if (id.includes('/')) {
      throw validationError('Provider "id" must not contain "/".');
    }
    if (id === 'reorder') {
      throw validationError(
        'Provider "id" cannot be the reserved word "reorder".',
      );
    }

    let apiKeyEncrypted: string | null = null;
    let apiKeyMasked: string | null = null;
    if (input.apiKey !== undefined) {
      if (typeof input.apiKey !== 'string') {
        throw validationError('Field "apiKey" must be a string.');
      }
      const trimmedKey = input.apiKey.trim();
      if (trimmedKey.length > 0) {
        redactor.register(trimmedKey);
        apiKeyEncrypted = cipher.encrypt(trimmedKey, providerKeyAad(id));
        apiKeyMasked = maskSecretTail4(trimmedKey);
      }
    }

    if (input.sortOrder !== undefined && !Number.isInteger(input.sortOrder)) {
      throw validationError('Field "sortOrder" must be an integer.');
    }

    const nowIso = clock.toIsoString();
    const preset =
      input.preset === undefined || input.preset === null
        ? null
        : input.preset.trim() || null;

    try {
      return withImmediateTransaction(db, () => {
        if (getProviderRow(id) !== null) {
          throw conflictError(`Provider with id "${id}" already exists.`);
        }

        const nextSortRow = db
          .prepare(
            'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_sort FROM model_providers',
          )
          .get() as { next_sort: number };
        const sortOrder =
          input.sortOrder !== undefined
            ? input.sortOrder
            : nextSortRow.next_sort;

        db.prepare(
          `INSERT INTO model_providers (
            id, kind, display_name, default_protocol, base_url,
            protocol_base_urls_json, api_key_encrypted, api_key_masked,
            preset, allow_fallback, max_concurrency, enabled, sort_order,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          kind,
          displayName,
          defaultProtocol,
          baseUrl,
          JSON.stringify(protocolBaseUrls),
          apiKeyEncrypted,
          apiKeyMasked,
          preset,
          allowFallback ? 1 : 0,
          maxConcurrency,
          enabled ? 1 : 0,
          sortOrder,
          nowIso,
          nowIso,
        );

        return getProviderById(id)!;
      });
    } catch (error) {
      if (isSqliteConstraintError(error)) {
        throw conflictError(`Provider with id "${id}" already exists.`);
      }
      throw error;
    }
  }

  function updateProvider(
    providerId: string,
    input: UpdateProviderRequest,
  ): ModelProviderSummary {
    const existing = getProviderRow(providerId);
    if (!existing) {
      throw notFoundError(`Provider not found: ${providerId}`);
    }

    if (existing.kind === 'acp') {
      const httpOnlyFields: string[] = [];
      if (input.defaultProtocol !== undefined) {
        httpOnlyFields.push('defaultProtocol');
      }
      if (input.baseUrl !== undefined) {
        httpOnlyFields.push('baseUrl');
      }
      if (input.protocolBaseUrls !== undefined) {
        httpOnlyFields.push('protocolBaseUrls');
      }
      if (input.apiKey !== undefined) {
        httpOnlyFields.push('apiKey');
      }
      if (input.preset !== undefined) {
        httpOnlyFields.push('preset');
      }
      if (httpOnlyFields.length > 0) {
        throw validationError(
          `Cannot mutate HTTP-only field(s) (${httpOnlyFields.join(', ')}) on ACP provider "${providerId}". Use PATCH /v1/acp/providers/:id instead.`,
        );
      }
    }

    const displayName =
      input.displayName !== undefined
        ? typeof input.displayName === 'string' &&
          input.displayName.trim().length > 0
          ? input.displayName.trim()
          : (() => {
              throw validationError(
                'Field "displayName" must be a non-empty string.',
              );
            })()
        : existing.display_name;

    const defaultProtocol =
      input.defaultProtocol !== undefined
        ? validateHttpProtocol(input.defaultProtocol, 'defaultProtocol')
        : existing.default_protocol;

    const baseUrl =
      input.baseUrl !== undefined
        ? parseHttpUrl(input.baseUrl, 'baseUrl')
        : existing.base_url;

    const protocolBaseUrlsJson =
      input.protocolBaseUrls !== undefined
        ? JSON.stringify(validateProtocolBaseUrls(input.protocolBaseUrls))
        : existing.protocol_base_urls_json;

    let apiKeyEncrypted = existing.api_key_encrypted;
    let apiKeyMasked = existing.api_key_masked;
    if (input.apiKey !== undefined) {
      if (input.apiKey !== null && typeof input.apiKey !== 'string') {
        throw validationError('Field "apiKey" must be a string or null.');
      }
      if (input.apiKey === null || input.apiKey.trim().length === 0) {
        apiKeyEncrypted = null;
        apiKeyMasked = null;
      } else {
        const trimmedKey = input.apiKey.trim();
        redactor.register(trimmedKey);
        apiKeyEncrypted = cipher.encrypt(
          trimmedKey,
          providerKeyAad(providerId),
        );
        apiKeyMasked = maskSecretTail4(trimmedKey);
      }
    }

    if (
      input.preset !== undefined &&
      input.preset !== null &&
      typeof input.preset !== 'string'
    ) {
      throw validationError('Field "preset" must be a string or null.');
    }
    const preset =
      input.preset !== undefined
        ? input.preset === null || input.preset.trim().length === 0
          ? null
          : input.preset.trim()
        : existing.preset;

    const allowFallback =
      input.allowFallback !== undefined
        ? typeof input.allowFallback === 'boolean'
          ? input.allowFallback
            ? 1
            : 0
          : (() => {
              throw validationError('Field "allowFallback" must be a boolean.');
            })()
        : existing.allow_fallback;

    const maxConcurrency =
      input.maxConcurrency !== undefined
        ? validatePositiveInt(input.maxConcurrency, 'maxConcurrency')
        : existing.max_concurrency;

    const enabled =
      input.enabled !== undefined
        ? typeof input.enabled === 'boolean'
          ? input.enabled
            ? 1
            : 0
          : (() => {
              throw validationError('Field "enabled" must be a boolean.');
            })()
        : existing.enabled;

    const sortOrder =
      input.sortOrder !== undefined
        ? Number.isInteger(input.sortOrder)
          ? input.sortOrder
          : (() => {
              throw validationError('Field "sortOrder" must be an integer.');
            })()
        : existing.sort_order;

    const nowIso = clock.toIsoString();

    db.prepare(
      `UPDATE model_providers
       SET display_name = ?,
           default_protocol = ?,
           base_url = ?,
           protocol_base_urls_json = ?,
           api_key_encrypted = ?,
           api_key_masked = ?,
           preset = ?,
           allow_fallback = ?,
           max_concurrency = ?,
           enabled = ?,
           sort_order = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      displayName,
      defaultProtocol,
      baseUrl,
      protocolBaseUrlsJson,
      apiKeyEncrypted,
      apiKeyMasked,
      preset,
      allowFallback,
      maxConcurrency,
      enabled,
      sortOrder,
      nowIso,
      providerId,
    );

    return getProviderById(providerId)!;
  }

  function deleteProvider(providerId: string): boolean {
    const existing = getProviderRow(providerId);
    if (!existing) {
      return false;
    }
    options.onBeforeProviderDelete?.(toProviderSummary(existing));
    const result = db
      .prepare('DELETE FROM model_providers WHERE id = ?')
      .run(providerId);
    const deleted = Number(result.changes) > 0;
    if (deleted) {
      options.onProviderDeleted?.(providerId);
    }
    return deleted;
  }

  function reorderProviders(
    orderedIds: readonly string[],
  ): ModelProviderSummary[] {
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      throw validationError('Field "orderedIds" must be a non-empty array.');
    }
    const seen = new Set<string>();
    for (const id of orderedIds) {
      if (typeof id !== 'string' || id.trim().length === 0) {
        throw validationError(
          'Each entry in "orderedIds" must be a non-empty string.',
        );
      }
      if (seen.has(id)) {
        throw validationError(`Duplicate provider id "${id}" in "orderedIds".`);
      }
      seen.add(id);
    }

    const nowIso = clock.toIsoString();
    const stmt = db.prepare(
      'UPDATE model_providers SET sort_order = ?, updated_at = ? WHERE id = ?',
    );

    withImmediateTransaction(db, () => {
      for (const id of orderedIds) {
        if (!getProviderRow(id)) {
          throw notFoundError(`Provider not found: ${id}`);
        }
      }
      orderedIds.forEach((id, index) => {
        stmt.run(index, nowIso, id);
      });

      const remaining = (
        db
          .prepare(
            'SELECT id FROM model_providers ORDER BY sort_order ASC, created_at ASC',
          )
          .all() as Array<{ id: string }>
      ).filter((row) => !seen.has(row.id));

      remaining.forEach((row, offset) => {
        stmt.run(orderedIds.length + offset, nowIso, row.id);
      });
    });

    return listProviders();
  }

  function listModels(filter?: {
    readonly providerId?: string;
  }): ModelCatalogEntry[] {
    const rows = filter?.providerId
      ? (db
          .prepare(
            `${MODEL_SELECT_SQL} WHERE m.provider_id = ? ORDER BY m.sort_order ASC, m.created_at ASC`,
          )
          .all(filter.providerId) as unknown as ModelRow[])
      : (db
          .prepare(
            `${MODEL_SELECT_SQL} ORDER BY p.sort_order ASC, m.sort_order ASC, m.created_at ASC`,
          )
          .all() as unknown as ModelRow[]);

    return rows.map(mapModelRow);
  }

  function getModelRow(id: string): ModelRow | null {
    const row = db.prepare(`${MODEL_SELECT_SQL} WHERE m.id = ?`).get(id) as
      ModelRow | undefined;
    return row ?? null;
  }

  function getModelById(id: string): ModelCatalogEntry | null {
    const row = getModelRow(id);
    return row ? mapModelRow(row) : null;
  }

  function createModel(input: CreateModelRequest): ModelCatalogEntry {
    if (
      typeof input.providerId !== 'string' ||
      input.providerId.trim().length === 0
    ) {
      throw validationError('Field "providerId" is required.');
    }
    const providerId = input.providerId.trim();

    if (
      typeof input.modelId !== 'string' ||
      input.modelId.trim().length === 0
    ) {
      throw validationError('Field "modelId" must be a non-empty string.');
    }
    if (input.id !== undefined && typeof input.id !== 'string') {
      throw validationError('Field "id" must be a string.');
    }
    if (
      input.displayName !== undefined &&
      typeof input.displayName !== 'string'
    ) {
      throw validationError('Field "displayName" must be a string.');
    }
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw validationError('Field "enabled" must be a boolean.');
    }

    const modelId = input.modelId.trim();
    const displayName =
      typeof input.displayName === 'string' &&
      input.displayName.trim().length > 0
        ? input.displayName.trim()
        : modelId;

    const protocol: HttpProtocol | null =
      input.protocol === undefined || input.protocol === null
        ? null
        : validateHttpProtocol(input.protocol, 'protocol');

    const tier: ModelTier =
      input.tier !== undefined ? validateModelTier(input.tier) : 'standard';

    const knownCapabilities = resolveCapability(modelId);
    // Explicit synced creation is reserved for callers that supply the full
    // verified capability bundle (e.g. ACP refresh sync).
    const explicitSynced =
      input.capabilitySource === 'synced' &&
      input.contextWindow !== undefined &&
      input.maxOutput !== undefined &&
      input.inputModalities !== undefined;
    const contextWindow =
      input.contextWindow !== undefined
        ? validatePositiveInt(input.contextWindow, 'contextWindow')
        : (knownCapabilities?.contextWindow ?? D9_MODEL_DEFAULTS.contextWindow);

    const userConfirmed =
      !knownCapabilities &&
      !explicitSynced &&
      input.contextWindow !== undefined;
    const maxOutput = userConfirmed
      ? validatePositiveInt(Math.floor(contextWindow / 4), 'maxOutput')
      : input.maxOutput !== undefined
        ? validatePositiveInt(input.maxOutput, 'maxOutput')
        : (knownCapabilities?.maxOutput ?? D9_MODEL_DEFAULTS.maxOutput);

    const inputModalities =
      input.inputModalities !== undefined
        ? validateInputModalities(input.inputModalities)
        : (knownCapabilities?.inputModalities ??
          D9_MODEL_DEFAULTS.inputModalities);

    const resolvedReasoningLevels =
      knownCapabilities && knownCapabilities.reasoningLevels.length > 0
        ? knownCapabilities.reasoningLevels
        : D9_MODEL_DEFAULTS.reasoningLevels;
    const reasoningLevels =
      input.reasoningLevels !== undefined
        ? validateReasoningLevels(input.reasoningLevels)
        : validateReasoningLevels(resolvedReasoningLevels);

    const capabilitySource: CapabilitySource = explicitSynced
      ? 'synced'
      : knownCapabilities
        ? 'known'
        : userConfirmed
          ? 'user-confirmed'
          : 'default';

    if (capabilitySource === 'default' && input.enabled === true) {
      throw validationError(
        'Cannot enable a model while capabilitySource is "default". Confirm capabilities first via POST /v1/models/:id/confirm-capabilities.',
      );
    }

    const enabled = explicitSynced
      ? (input.enabled ?? true)
      : capabilitySource !== 'default';

    const unitPrice = validateUnitPrice(input.unitPrice);

    if (input.sortOrder !== undefined && !Number.isInteger(input.sortOrder)) {
      throw validationError('Field "sortOrder" must be an integer.');
    }

    const nowIso = clock.toIsoString();

    try {
      return withImmediateTransaction(db, () => {
        const provider = getProviderRow(providerId);
        if (!provider) {
          throw notFoundError(`Provider not found: ${input.providerId}`);
        }

        const id = input.id?.trim() || `${provider.id}/${modelId}`;

        if (getModelRow(id) !== null) {
          throw conflictError(`Model with id "${id}" already exists.`);
        }

        const existingPair = db
          .prepare(
            'SELECT id FROM model_catalog WHERE provider_id = ? AND model_id = ?',
          )
          .get(provider.id, modelId) as { id: string } | undefined;
        if (existingPair) {
          throw conflictError(
            `Model "${modelId}" already exists under provider "${provider.id}".`,
          );
        }

        const nextSortRow = db
          .prepare(
            'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_sort FROM model_catalog',
          )
          .get() as { next_sort: number };
        const sortOrder =
          input.sortOrder !== undefined
            ? input.sortOrder
            : nextSortRow.next_sort;

        db.prepare(
          `INSERT INTO model_catalog (
            id, provider_id, model_id, display_name, protocol, tier,
            context_window, max_output, input_modalities_json, reasoning_levels_json,
            capability_source, unit_price_json, enabled, sort_order,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          provider.id,
          modelId,
          displayName,
          protocol,
          tier,
          contextWindow,
          maxOutput,
          JSON.stringify(inputModalities),
          JSON.stringify(reasoningLevels),
          capabilitySource,
          unitPrice ? JSON.stringify(unitPrice) : null,
          enabled ? 1 : 0,
          sortOrder,
          nowIso,
          nowIso,
        );

        return getModelById(id)!;
      });
    } catch (error) {
      if (isSqliteConstraintError(error)) {
        throw conflictError(
          `Model "${modelId}" already exists under provider "${providerId}".`,
        );
      }
      throw error;
    }
  }

  function updateModel(
    id: string,
    input: UpdateModelRequest,
  ): ModelCatalogEntry {
    const existingRow = getModelRow(id);
    if (!existingRow) {
      throw notFoundError(`Model not found: ${id}`);
    }
    const existing = mapModelRow(existingRow);

    const isSyncUpdate = input.capabilitySource === 'synced';

    // Sync updates obey manual > synced > default and never touch tier, enabled, or sortOrder.
    if (isSyncUpdate) {
      if (existing.capabilitySource === 'manual') {
        return existing;
      }

      const hasVerifiedDimensions =
        input.contextWindow !== undefined && input.maxOutput !== undefined;

      const nextContextWindow =
        input.contextWindow !== undefined
          ? validatePositiveInt(input.contextWindow, 'contextWindow')
          : existing.contextWindow;
      const nextMaxOutput =
        input.maxOutput !== undefined
          ? validatePositiveInt(input.maxOutput, 'maxOutput')
          : existing.maxOutput;
      const nextInputModalities =
        input.inputModalities !== undefined
          ? validateInputModalities(input.inputModalities)
          : existing.inputModalities;
      const nextReasoningLevels =
        input.reasoningLevels !== undefined
          ? validateReasoningLevels(input.reasoningLevels)
          : existing.reasoningLevels;

      const nextCapabilitySource: CapabilitySource = !hasVerifiedDimensions
        ? existing.capabilitySource
        : 'synced';

      db.prepare(
        `UPDATE model_catalog
         SET context_window = ?,
             max_output = ?,
             input_modalities_json = ?,
             reasoning_levels_json = ?,
             capability_source = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        nextContextWindow,
        nextMaxOutput,
        JSON.stringify(nextInputModalities),
        JSON.stringify(nextReasoningLevels),
        nextCapabilitySource,
        clock.toIsoString(),
        id,
      );

      return getModelById(id)!;
    }

    const displayName =
      input.displayName !== undefined
        ? typeof input.displayName === 'string' &&
          input.displayName.trim().length > 0
          ? input.displayName.trim()
          : (() => {
              throw validationError(
                'Field "displayName" must be a non-empty string.',
              );
            })()
        : existing.displayName;

    const protocol =
      input.protocol !== undefined
        ? input.protocol === null
          ? null
          : validateHttpProtocol(input.protocol, 'protocol')
        : existing.protocol;

    const tier =
      input.tier !== undefined ? validateModelTier(input.tier) : existing.tier;

    const contextWindow =
      input.contextWindow !== undefined
        ? validatePositiveInt(input.contextWindow, 'contextWindow')
        : existing.contextWindow;

    const maxOutput =
      input.maxOutput !== undefined
        ? validatePositiveInt(input.maxOutput, 'maxOutput')
        : existing.maxOutput;

    const inputModalities =
      input.inputModalities !== undefined
        ? validateInputModalities(input.inputModalities)
        : existing.inputModalities;

    const reasoningLevels =
      input.reasoningLevels !== undefined
        ? validateReasoningLevels(input.reasoningLevels)
        : existing.reasoningLevels;

    const hasManualCapabilityEdit =
      input.contextWindow !== undefined ||
      input.maxOutput !== undefined ||
      input.inputModalities !== undefined ||
      input.reasoningLevels !== undefined;

    const capabilitySource =
      input.capabilitySource !== undefined
        ? validateCapabilitySource(input.capabilitySource)
        : hasManualCapabilityEdit
          ? 'manual'
          : existing.capabilitySource;

    const enabled =
      input.enabled !== undefined
        ? typeof input.enabled === 'boolean'
          ? input.enabled
          : (() => {
              throw validationError('Field "enabled" must be a boolean.');
            })()
        : existing.enabled;

    if (enabled && capabilitySource === 'default') {
      throw validationError(
        'Cannot enable a model while capabilitySource is "default". Confirm capabilities first via POST /v1/models/:id/confirm-capabilities.',
      );
    }

    const unitPrice =
      input.unitPrice !== undefined
        ? validateUnitPrice(input.unitPrice)
        : existing.unitPrice;

    const sortOrder =
      input.sortOrder !== undefined
        ? Number.isInteger(input.sortOrder)
          ? input.sortOrder
          : (() => {
              throw validationError('Field "sortOrder" must be an integer.');
            })()
        : existing.sortOrder;

    db.prepare(
      `UPDATE model_catalog
       SET display_name = ?,
           protocol = ?,
           tier = ?,
           context_window = ?,
           max_output = ?,
           input_modalities_json = ?,
           reasoning_levels_json = ?,
           capability_source = ?,
           unit_price_json = ?,
           enabled = ?,
           sort_order = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      displayName,
      protocol,
      tier,
      contextWindow,
      maxOutput,
      JSON.stringify(inputModalities),
      JSON.stringify(reasoningLevels),
      capabilitySource,
      unitPrice ? JSON.stringify(unitPrice) : null,
      enabled ? 1 : 0,
      sortOrder,
      clock.toIsoString(),
      id,
    );

    return getModelById(id)!;
  }

  function confirmModelCapabilities(
    id: string,
    input?: ConfirmModelCapabilitiesRequest,
  ): ModelCatalogEntry {
    const existingRow = getModelRow(id);
    if (!existingRow) {
      throw notFoundError(`Model not found: ${id}`);
    }
    const existing = mapModelRow(existingRow);

    const contextWindow =
      input?.contextWindow !== undefined
        ? validatePositiveInt(input.contextWindow, 'contextWindow')
        : existing.contextWindow;
    const maxOutput =
      input?.maxOutput !== undefined
        ? validatePositiveInt(input.maxOutput, 'maxOutput')
        : existing.maxOutput;
    const inputModalities =
      input?.inputModalities !== undefined
        ? validateInputModalities(input.inputModalities)
        : existing.inputModalities;
    const reasoningLevels =
      input?.reasoningLevels !== undefined
        ? validateReasoningLevels(input.reasoningLevels)
        : existing.reasoningLevels;
    if (input?.enable !== undefined && typeof input.enable !== 'boolean') {
      throw validationError('Field "enable" must be a boolean.');
    }
    const enabled = input?.enable === true ? true : existing.enabled;

    db.prepare(
      `UPDATE model_catalog
       SET context_window = ?,
           max_output = ?,
           input_modalities_json = ?,
           reasoning_levels_json = ?,
           capability_source = 'manual',
           enabled = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      contextWindow,
      maxOutput,
      JSON.stringify(inputModalities),
      JSON.stringify(reasoningLevels),
      enabled ? 1 : 0,
      clock.toIsoString(),
      id,
    );

    return getModelById(id)!;
  }

  function syncModelCapabilities(
    providerId: string,
    upstreamModels: readonly UpstreamModelInfo[],
  ): number {
    const nowIso = clock.toIsoString();

    return withImmediateTransaction(db, () => {
      const existingModels = listModels({ providerId });
      const byModelId = new Map<string, ModelCatalogEntry>();
      for (const entry of existingModels) {
        byModelId.set(entry.modelId, entry);
      }

      let updatedCount = 0;

      for (const upstream of upstreamModels) {
        const target = byModelId.get(upstream.id);
        if (!target) {
          continue;
        }
        // Enforce manual > synced > default.
        if (target.capabilitySource === 'manual') {
          continue;
        }
        if (
          upstream.contextWindow === undefined ||
          upstream.maxOutput === undefined
        ) {
          continue;
        }

        const nextContext = validatePositiveInt(
          upstream.contextWindow,
          'contextWindow',
        );
        const nextOutput = validatePositiveInt(upstream.maxOutput, 'maxOutput');
        const nextModalities = upstream.inputModalities
          ? validateInputModalities(upstream.inputModalities)
          : target.inputModalities;
        const nextReasoning = upstream.reasoningLevels
          ? validateReasoningLevels(upstream.reasoningLevels)
          : target.reasoningLevels;

        // Never overwrite tier, enabled, or sortOrder.
        db.prepare(
          `UPDATE model_catalog
           SET context_window = ?,
               max_output = ?,
               input_modalities_json = ?,
               reasoning_levels_json = ?,
               capability_source = 'synced',
               updated_at = ?
           WHERE id = ?`,
        ).run(
          nextContext,
          nextOutput,
          JSON.stringify(nextModalities),
          JSON.stringify(nextReasoning),
          nowIso,
          target.id,
        );
        updatedCount += 1;
      }

      return updatedCount;
    });
  }

  function resolveModelCapabilities(
    modelId: string,
  ): ModelCapabilityMetadata | null {
    return resolveCapability(modelId);
  }

  function recomputeModelCapabilities(): number {
    const nowIso = clock.toIsoString();
    return withImmediateTransaction(db, () => {
      const rows = db
        .prepare(
          `SELECT id, model_id, capability_source, reasoning_levels_json
           FROM model_catalog
           ORDER BY id ASC`,
        )
        .all() as Array<{
        id: string;
        model_id: string;
        capability_source: CapabilitySource;
        reasoning_levels_json: string;
      }>;
      const update = db.prepare(
        `UPDATE model_catalog
         SET context_window = ?,
             max_output = ?,
             input_modalities_json = ?,
             reasoning_levels_json = ?,
             capability_source = 'synced',
             updated_at = ?
         WHERE id = ?`,
      );
      let recomputed = 0;
      for (const row of rows) {
        if (row.capability_source === 'manual') {
          continue;
        }
        const resolved = resolveCapability(row.model_id);
        if (!resolved) {
          continue;
        }
        const contextWindow = validatePositiveInt(
          resolved.contextWindow,
          'contextWindow',
        );
        const maxOutput = validatePositiveInt(resolved.maxOutput, 'maxOutput');
        const inputModalities = validateInputModalities([
          ...resolved.inputModalities,
        ]);
        const existingReasoning = safeJsonParse<readonly ReasoningLevel[]>(
          row.reasoning_levels_json,
          D9_MODEL_DEFAULTS.reasoningLevels,
        );
        const reasoningLevels = validateReasoningLevels(
          resolved.reasoningLevels.length > 0
            ? [...resolved.reasoningLevels]
            : [...existingReasoning],
        );
        update.run(
          contextWindow,
          maxOutput,
          JSON.stringify(inputModalities),
          JSON.stringify(reasoningLevels),
          nowIso,
          row.id,
        );
        recomputed += 1;
      }
      return recomputed;
    });
  }

  function reorderModels(orderedIds: readonly string[]): ModelCatalogEntry[] {
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      throw validationError('Field "orderedIds" must be a non-empty array.');
    }
    const seen = new Set<string>();
    for (const id of orderedIds) {
      if (typeof id !== 'string' || id.trim().length === 0) {
        throw validationError(
          'Each entry in "orderedIds" must be a non-empty string.',
        );
      }
      if (seen.has(id)) {
        throw validationError(`Duplicate model id "${id}" in "orderedIds".`);
      }
      seen.add(id);
    }

    const nowIso = clock.toIsoString();
    const stmt = db.prepare(
      'UPDATE model_catalog SET sort_order = ?, updated_at = ? WHERE id = ?',
    );

    withImmediateTransaction(db, () => {
      for (const id of orderedIds) {
        if (!getModelRow(id)) {
          throw notFoundError(`Model not found: ${id}`);
        }
      }
      orderedIds.forEach((id, index) => {
        stmt.run(index, nowIso, id);
      });
    });

    return listModels();
  }

  function deleteModel(id: string): boolean {
    const result = db.prepare('DELETE FROM model_catalog WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  function listCapabilityModels(): CapabilityModelSummary[] {
    const rows = db
      .prepare(
        `${MODEL_SELECT_SQL} ORDER BY p.sort_order ASC, m.sort_order ASC, m.created_at ASC`,
      )
      .all() as unknown as ModelRow[];

    const summaries: CapabilityModelSummary[] = rows.map((row) => {
      if (row.provider_kind === 'acp') {
        const isLoggedIn = row.acp_auth_status === 'logged_in';
        if (row.provider_enabled === 1 && !isLoggedIn) {
          return {
            id: row.id,
            providerId: row.provider_id,
            providerKind: row.provider_kind,
            tier: row.tier,
            displayName: row.display_name,
            available: false,
            reason: 'acp_auth_required',
          };
        }
        const modelReady =
          row.provider_enabled === 1 &&
          row.enabled === 1 &&
          row.capability_source !== 'default';
        if (!modelReady) {
          return {
            id: row.id,
            providerId: row.provider_id,
            providerKind: row.provider_kind,
            tier: row.tier,
            displayName: row.display_name,
            available: false,
            reason: 'model_unavailable',
          };
        }
        return {
          id: row.id,
          providerId: row.provider_id,
          providerKind: row.provider_kind,
          tier: row.tier,
          displayName: row.display_name,
          available: true,
          reason: null,
        };
      }

      const available =
        row.provider_enabled === 1 &&
        row.enabled === 1 &&
        row.capability_source !== 'default' &&
        row.provider_kind === 'http';
      return {
        id: row.id,
        providerId: row.provider_id,
        providerKind: row.provider_kind,
        tier: row.tier,
        displayName: row.display_name,
        available,
        reason: available ? null : 'model_unavailable',
      };
    });

    // Enabled ACP providers not yet logged in with zero synced catalog entries still surface acp_auth_required.
    const unauthEmptyAcpRows = db
      .prepare(
        `SELECT p.id, p.display_name
         FROM model_providers p
         INNER JOIN acp_provider_configs c ON c.provider_id = p.id
         WHERE p.kind = 'acp'
           AND p.enabled = 1
           AND c.auth_status != 'logged_in'
           AND NOT EXISTS (
             SELECT 1 FROM model_catalog m WHERE m.provider_id = p.id
           )
         ORDER BY p.sort_order ASC, p.created_at ASC`,
      )
      .all() as Array<{ id: string; display_name: string }>;

    for (const acpRow of unauthEmptyAcpRows) {
      summaries.push({
        id: acpRow.id,
        providerId: acpRow.id,
        providerKind: 'acp',
        displayName: acpRow.display_name,
        available: false,
        reason: 'acp_auth_required',
      });
    }

    return summaries;
  }

  function isAcpProviderLoggedIn(providerId: string): boolean {
    const row = db
      .prepare(
        'SELECT auth_status FROM acp_provider_configs WHERE provider_id = ?',
      )
      .get(providerId) as { auth_status: AcpAuthStatus } | undefined;
    return row?.auth_status === 'logged_in';
  }

  function toCandidate(
    model: ModelCatalogEntry,
  ): ResolvedModelCandidate | null {
    const provider = getProviderInternal(model.providerId);
    if (
      !provider ||
      !provider.summary.enabled ||
      !model.enabled ||
      model.capabilitySource === 'default'
    ) {
      return null;
    }

    if (provider.summary.kind === 'acp') {
      if (!isAcpProviderLoggedIn(provider.summary.id)) {
        return null;
      }
      return {
        visionFallbackUsed: false,
        model,
        provider,
        effectiveProtocol: null,
        resolvedBaseUrl: null,
      };
    }

    if (provider.summary.kind !== 'http' || !provider.summary.baseUrl) {
      return null;
    }
    const effectiveProtocol =
      model.protocol ?? provider.summary.defaultProtocol;
    if (!effectiveProtocol) {
      return null;
    }
    const resolvedBaseUrl = resolveEffectiveBaseUrl(
      provider.summary.baseUrl,
      provider.summary.protocolBaseUrls,
      effectiveProtocol,
    );
    return {
      visionFallbackUsed: false,
      model,
      provider,
      effectiveProtocol,
      resolvedBaseUrl,
    };
  }

  function resolveCandidatesForInvocation(
    input:
      | { readonly model: string; readonly providerId?: string }
      | {
          readonly tier: ModelTier;
          readonly providerId?: string;
          readonly preferImage?: boolean;
        },
  ): ResolvedModelCandidate[] {
    const allModels = listModels();
    let primary: ResolvedModelCandidate | null = null;

    if ('tier' in input) {
      for (const model of allModels) {
        if (
          (input.providerId && model.providerId !== input.providerId) ||
          (input.tier === 'vision'
            ? !model.inputModalities.includes('image')
            : model.tier !== input.tier)
        )
          continue;
        const candidate = toCandidate(model);
        if (!candidate) continue;
        primary ??= candidate;
        if (!input.preferImage || model.inputModalities.includes('image')) {
          primary = candidate;
          break;
        }
      }
    } else if (input.providerId) {
      const match = allModels.find(
        (m) =>
          m.providerId === input.providerId &&
          (m.modelId === input.model || m.id === input.model),
      );
      if (match) {
        primary = toCandidate(match);
      }
    } else {
      // Exact catalog id match first, then logical modelId match ordered by provider/model sort order.
      const exact = allModels.find((m) => m.id === input.model);
      if (exact) {
        primary = toCandidate(exact);
      } else {
        const logicalMatches = allModels
          .filter((m) => m.modelId === input.model)
          .map(toCandidate)
          .filter((c): c is ResolvedModelCandidate => c !== null)
          .sort(
            (a, b) =>
              a.provider.summary.sortOrder - b.provider.summary.sortOrder ||
              a.model.sortOrder - b.model.sortOrder,
          );
        primary = logicalMatches[0] ?? null;
      }
    }

    if (!primary) {
      return [];
    }

    // Build fallback chain strictly restricted to the SAME logical modelId across OTHER enabled providers.
    const sameLogicalFallbacks = allModels
      .filter(
        (m) =>
          m.modelId === primary!.model.modelId &&
          m.providerId !== primary!.model.providerId,
      )
      .map(toCandidate)
      .filter((c): c is ResolvedModelCandidate => c !== null)
      .sort(
        (a, b) =>
          a.provider.summary.sortOrder - b.provider.summary.sortOrder ||
          a.model.sortOrder - b.model.sortOrder,
      );

    return [primary, ...sameLogicalFallbacks];
  }

  return {
    listProviders,
    getProviderById,
    getProviderInternal,
    createProvider,
    updateProvider,
    reorderProviders,
    deleteProvider,
    listModels,
    getModelById,
    createModel,
    updateModel,
    confirmModelCapabilities,
    syncModelCapabilities,
    resolveModelCapabilities,
    recomputeModelCapabilities,
    reorderModels,
    deleteModel,
    listCapabilityModels,
    resolveCandidatesForInvocation,
  };
}

export type ModelCatalogService = ReturnType<typeof createModelCatalogService>;
