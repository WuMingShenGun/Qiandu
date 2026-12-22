import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ACP_DRIVERS,
  DEFAULT_ACP_IDLE_TIMEOUT_MS,
  DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY,
  type AcpAuthStatus,
  type AcpDriver,
  type AcpProviderSummary,
  type Clock,
  type CreateAcpProviderRequest,
  type UpdateAcpProviderRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { SecretCipher } from '../secrets/crypto.ts';
import type { SecretRedactor } from '../secrets/redaction.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import {
  AcpEnvParseError,
  buildParsedAcpEnvFromEntries,
  decryptAcpEnv,
  encryptAcpEnv,
  parseAcpEnv,
  type ParsedAcpEnv,
} from './acp-env.ts';
import { getAcpDriverPreset } from './acp-presets.ts';
import type { AcpProviderRuntimeSpec } from './acp-process-manager.ts';
import {
  ensureAuthHomeDir,
  pruneOrphanedAcpArtifacts,
  resolveAuthHome,
  resolveStoredAuthHome,
  validateAcpProviderId,
  type ResolvedAuthHome,
} from './acp-workspace.ts';

interface AcpProviderJoinedRow {
  readonly id: string;
  readonly display_name: string;
  readonly allow_fallback: number;
  readonly max_concurrency: number;
  readonly enabled: number;
  readonly sort_order: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly driver: AcpDriver;
  readonly command: string;
  readonly args_json: string;
  readonly auth_home: string;
  readonly auth_status: AcpAuthStatus;
  readonly account_label: string | null;
  readonly env_encrypted: string | null;
  readonly env_keys_json: string;
  readonly env_hash: string;
  readonly pure_chat: number;
  readonly idle_timeout_ms: number;
}

interface AcpProviderStoreOptions {
  readonly db: DatabaseSync;
  readonly dataDir: DataDirLayout;
  readonly clock: Clock;
  readonly cipher: SecretCipher;
  readonly redactor: SecretRedactor;
  readonly isProcessRunning: (providerId: string) => boolean;
}

const SELECT_ACP_PROVIDER_SQL = `
  SELECT
    p.id, p.display_name, p.allow_fallback, p.max_concurrency,
    p.enabled, p.sort_order, p.created_at, p.updated_at,
    c.driver, c.command, c.args_json, c.auth_home, c.auth_status,
    c.account_label, c.env_encrypted, c.env_keys_json, c.env_hash,
    c.pure_chat, c.idle_timeout_ms
  FROM model_providers p
  INNER JOIN acp_provider_configs c ON c.provider_id = p.id
  WHERE p.kind = 'acp'
`;

export function acpValidationError(message: string): ModelServiceError {
  return new ModelServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: 'network',
    message,
    retryable: false,
  });
}

export function acpNotFoundError(message: string): ModelServiceError {
  return new ModelServiceError({
    statusCode: 404,
    code: 'NOT_FOUND',
    category: 'network',
    message,
    retryable: false,
  });
}

export function acpConflictError(message: string): ModelServiceError {
  return new ModelServiceError({
    statusCode: 409,
    code: 'SUBMISSION_CONFLICT',
    category: 'network',
    message,
    retryable: false,
  });
}

function requireIntMin(value: number, min: number, field: string): number {
  if (!Number.isInteger(value) || value < min) {
    throw acpValidationError(`Field "${field}" must be an integer >= ${min}.`);
  }
  return value;
}

function requireNonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw acpValidationError(`Field "${field}" must be a non-empty string.`);
  }
  return trimmed;
}

function generateAcpProviderId(seed: string): string {
  const slug = seed
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return `${slug || 'acp'}-${randomBytes(3).toString('hex')}`;
}

function safeJsonParseArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export function validateAcpArgs(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw acpValidationError('Field "args" must be an array of strings.');
  }
  const args: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.includes('\0')) {
      throw acpValidationError(
        'Each element of "args" must be a valid string.',
      );
    }
    args.push(item);
  }
  return args;
}

function parseEnvOrThrow(raw: string): ParsedAcpEnv {
  try {
    return parseAcpEnv(raw);
  } catch (error) {
    if (error instanceof AcpEnvParseError) {
      throw acpValidationError(error.message);
    }
    throw error;
  }
}

function resolveValidatedAuthHome(
  dataDir: DataDirLayout,
  providerId: string,
  configuredAuthHome?: string | null,
) {
  try {
    return resolveAuthHome({ dataDir, providerId, configuredAuthHome });
  } catch (error) {
    throw acpValidationError(
      error instanceof Error ? error.message : 'Invalid "authHome".',
    );
  }
}

export function createAcpProviderStore(options: AcpProviderStoreOptions) {
  const { db, dataDir, clock, cipher, redactor } = options;

  // Best-effort cleanup of managed credential/workspace directories left behind
  // by purged legacy non-agy providers (the v15 migration removes DB rows only).
  const activeProviderIds = new Set(
    (
      db
        .prepare(
          `SELECT provider_id FROM acp_provider_configs
           UNION
           SELECT id FROM model_providers WHERE kind = 'acp'`,
        )
        .all() as Array<{ provider_id: string }>
    ).map((row) => row.provider_id),
  );
  let preservedAccountAuthHomes: string[];
  try {
    preservedAccountAuthHomes = (
      db.prepare('SELECT auth_home FROM acp_provider_accounts').all() as Array<{
        auth_home: string;
      }>
    ).map((row) => row.auth_home);
  } catch {
    preservedAccountAuthHomes = [];
  }
  pruneOrphanedAcpArtifacts(
    dataDir,
    activeProviderIds,
    preservedAccountAuthHomes,
  );

  // Register all persisted encrypted acp.env secrets with redactor on startup.
  const persistedRows = db
    .prepare(
      'SELECT provider_id, env_encrypted FROM acp_provider_configs WHERE env_encrypted IS NOT NULL',
    )
    .all() as Array<{ provider_id: string; env_encrypted: string }>;
  for (const row of persistedRows) {
    try {
      decryptAcpEnv(row.provider_id, row.env_encrypted, cipher, redactor);
    } catch {
      // Surface decryption error only when provider is accessed.
    }
  }

  function getRow(providerId: string): AcpProviderJoinedRow | null {
    const row = db
      .prepare(`${SELECT_ACP_PROVIDER_SQL} AND p.id = ?`)
      .get(providerId) as AcpProviderJoinedRow | undefined;
    return row ?? null;
  }

  function mapRow(row: AcpProviderJoinedRow): AcpProviderSummary {
    const resolvedAuth = resolveStoredAuthHome({
      dataDir,
      providerId: row.id,
      configuredAuthHome: row.auth_home,
    });
    return {
      id: row.id,
      kind: 'acp',
      displayName: row.display_name,
      driver: row.driver,
      command: row.command,
      args: safeJsonParseArray(row.args_json),
      authHome: resolvedAuth.storedPath,
      authHomeExternal: resolvedAuth.isExternal,
      authStatus: row.auth_status,
      accountLabel: row.account_label,
      envKeys: safeJsonParseArray(row.env_keys_json),
      envHash: row.env_hash,
      pureChat: true,
      idleTimeoutMs: row.idle_timeout_ms,
      allowFallback: row.allow_fallback === 1,
      maxConcurrency: row.max_concurrency,
      enabled: row.enabled === 1,
      sortOrder: row.sort_order,
      running: options.isProcessRunning(row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function listProviders(): AcpProviderSummary[] {
    const rows = db
      .prepare(
        `${SELECT_ACP_PROVIDER_SQL} ORDER BY p.sort_order ASC, p.created_at ASC`,
      )
      .all() as unknown as AcpProviderJoinedRow[];
    return rows.map(mapRow);
  }

  function getProviderById(providerId: string): AcpProviderSummary | null {
    const row = getRow(providerId);
    return row ? mapRow(row) : null;
  }

  function getRuntimeSpec(
    providerId: string,
    options?: { readonly authHome?: ResolvedAuthHome },
  ): AcpProviderRuntimeSpec | null {
    const row = getRow(providerId);
    if (!row) {
      return null;
    }
    return {
      providerId: row.id,
      driver: row.driver,
      command: row.command,
      args: safeJsonParseArray(row.args_json),
      authHome:
        options?.authHome ??
        resolveStoredAuthHome({
          dataDir,
          providerId: row.id,
          configuredAuthHome: row.auth_home,
        }),
      parsedEnv: decryptAcpEnv(row.id, row.env_encrypted, cipher, redactor),
      pureChat: true,
      idleTimeoutMs: row.idle_timeout_ms,
    };
  }

  function setAuthStatus(
    providerId: string,
    status: AcpAuthStatus,
    accountLabel?: string | null,
  ): void {
    const nowIso = clock.toIsoString();
    withImmediateTransaction(db, () => {
      if (accountLabel !== undefined) {
        db.prepare(
          `UPDATE acp_provider_configs
           SET auth_status = ?, account_label = ?, updated_at = ?
           WHERE provider_id = ?`,
        ).run(status, accountLabel, nowIso, providerId);
      } else {
        db.prepare(
          `UPDATE acp_provider_configs
           SET auth_status = ?, updated_at = ?
           WHERE provider_id = ?`,
        ).run(status, nowIso, providerId);
      }
      const activeAccount = db
        .prepare(
          `SELECT id, account_label FROM acp_provider_accounts
           WHERE provider_id = ? AND is_active = 1
           LIMIT 1`,
        )
        .get(providerId) as
        | { readonly id: string; readonly account_label: string | null }
        | undefined;
      if (activeAccount) {
        const nextLabel =
          accountLabel !== undefined
            ? accountLabel
            : activeAccount.account_label;
        db.prepare(
          `UPDATE acp_provider_accounts
           SET auth_status = ?, account_label = ?, updated_at = ?
           WHERE id = ?`,
        ).run(status, nextLabel, nowIso, activeAccount.id);
      }
    });
  }

  function createProvider(input: CreateAcpProviderRequest): AcpProviderSummary {
    if (!ACP_DRIVERS.includes(input.driver)) {
      throw acpValidationError(
        `Field "driver" must be one of: ${ACP_DRIVERS.join(', ')}.`,
      );
    }
    const preset = getAcpDriverPreset(input.driver);
    const displayName =
      input.displayName !== undefined && input.displayName.trim().length > 0
        ? input.displayName.trim()
        : preset.displayName;
    const command = requireNonEmpty(
      input.command !== undefined ? input.command : preset.command,
      'command',
    );
    const args =
      input.args !== undefined ? validateAcpArgs(input.args) : [...preset.args];

    if (input.pureChat === false) {
      throw acpValidationError(
        'Field "pureChat" must remain true (chat-only guardrails are mandatory).',
      );
    }

    const rawId = input.id?.trim();
    const id =
      rawId && rawId.length > 0 ? rawId : generateAcpProviderId(input.driver);
    try {
      validateAcpProviderId(id);
    } catch (error) {
      throw acpValidationError(
        error instanceof Error
          ? error.message
          : `Invalid ACP provider id "${id}".`,
      );
    }
    if (id === 'reorder') {
      throw acpValidationError(`Invalid ACP provider id "${id}".`);
    }

    const maxConcurrency =
      input.maxConcurrency !== undefined
        ? requireIntMin(input.maxConcurrency, 1, 'maxConcurrency')
        : DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY;
    const idleTimeoutMs =
      input.idleTimeoutMs !== undefined
        ? requireIntMin(input.idleTimeoutMs, 1_000, 'idleTimeoutMs')
        : DEFAULT_ACP_IDLE_TIMEOUT_MS;

    const parsedEnv =
      input.envRaw !== undefined && input.envRaw.trim().length > 0
        ? parseEnvOrThrow(input.envRaw)
        : buildParsedAcpEnvFromEntries({});

    const authHome = resolveValidatedAuthHome(dataDir, id, input.authHome);

    const envEncrypted = encryptAcpEnv(id, parsedEnv, cipher, redactor);
    const nowIso = clock.toIsoString();

    const created = withImmediateTransaction(db, () => {
      if (db.prepare('SELECT id FROM model_providers WHERE id = ?').get(id)) {
        throw acpConflictError(`Provider with id "${id}" already exists.`);
      }
      const existingAcpProvider = db
        .prepare("SELECT id FROM model_providers WHERE kind = 'acp' LIMIT 1")
        .get() as { readonly id: string } | undefined;
      if (existingAcpProvider) {
        throw acpConflictError(
          `系统仅支持一个 AGY 模型接入点（当前已有 "${existingAcpProvider.id}"）。请勿重复新增接入点；请在现有 AGY 接入点卡片的「AGY 账号池」中添加或切换账号。`,
        );
      }
      const nextSort = (
        db
          .prepare(
            'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_sort FROM model_providers',
          )
          .get() as { next_sort: number }
      ).next_sort;
      const sortOrder =
        input.sortOrder !== undefined && Number.isInteger(input.sortOrder)
          ? input.sortOrder
          : nextSort;

      db.prepare(
        `INSERT INTO model_providers (
          id, kind, display_name, default_protocol, base_url,
          protocol_base_urls_json, api_key_encrypted, api_key_masked,
          preset, allow_fallback, max_concurrency, enabled, sort_order,
          created_at, updated_at
        ) VALUES (?, 'acp', ?, NULL, NULL, '{}', NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        displayName,
        input.driver,
        input.allowFallback === true ? 1 : 0,
        maxConcurrency,
        input.enabled !== false ? 1 : 0,
        sortOrder,
        nowIso,
        nowIso,
      );

      db.prepare(
        `INSERT INTO acp_provider_configs (
          provider_id, driver, command, args_json, auth_home,
          auth_status, account_label, env_encrypted, env_keys_json,
          env_hash, pure_chat, idle_timeout_ms, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'logged_out', NULL, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.driver,
        command,
        JSON.stringify(args),
        authHome.storedPath,
        envEncrypted,
        JSON.stringify(parsedEnv.keys),
        parsedEnv.hash,
        1,
        idleTimeoutMs,
        nowIso,
      );

      const defaultAccountId = `acct-${id}-default`;
      db.prepare(
        `INSERT INTO acp_provider_accounts (
           id, provider_id, nickname, account_label, auth_home, auth_status,
           is_active, usage_snapshot_json, usage_updated_at, created_at, updated_at
         ) VALUES (?, ?, NULL, NULL, ?, 'logged_out', 1, NULL, NULL, ?, ?)`,
      ).run(defaultAccountId, id, authHome.storedPath, nowIso, nowIso);

      return getProviderById(id)!;
    });

    ensureAuthHomeDir(authHome);
    return created;
  }

  function updateProvider(
    providerId: string,
    input: UpdateAcpProviderRequest,
  ): {
    readonly provider: AcpProviderSummary;
    readonly runtimeConfigChanged: boolean;
  } {
    const existing = getRow(providerId);
    if (!existing) {
      throw acpNotFoundError(`ACP provider not found: ${providerId}`);
    }

    const displayName =
      input.displayName !== undefined
        ? requireNonEmpty(input.displayName, 'displayName')
        : existing.display_name;
    const command =
      input.command !== undefined
        ? requireNonEmpty(input.command, 'command')
        : existing.command;
    const argsJson =
      input.args !== undefined
        ? JSON.stringify(validateAcpArgs(input.args))
        : existing.args_json;

    let envEncrypted = existing.env_encrypted;
    let envKeysJson = existing.env_keys_json;
    let envHash = existing.env_hash;
    if (input.envRaw !== undefined) {
      const parsedEnv =
        input.envRaw === null || input.envRaw.trim().length === 0
          ? buildParsedAcpEnvFromEntries({})
          : parseEnvOrThrow(input.envRaw);
      envEncrypted = encryptAcpEnv(providerId, parsedEnv, cipher, redactor);
      envKeysJson = JSON.stringify(parsedEnv.keys);
      envHash = parsedEnv.hash;
    }

    const maxConcurrency =
      input.maxConcurrency !== undefined
        ? requireIntMin(input.maxConcurrency, 1, 'maxConcurrency')
        : existing.max_concurrency;
    const idleTimeoutMs =
      input.idleTimeoutMs !== undefined
        ? requireIntMin(input.idleTimeoutMs, 1_000, 'idleTimeoutMs')
        : existing.idle_timeout_ms;
    if (input.pureChat === false) {
      throw acpValidationError(
        'Field "pureChat" must remain true (chat-only guardrails are mandatory).',
      );
    }
    const pureChat = 1;
    const allowFallback =
      input.allowFallback !== undefined
        ? input.allowFallback
          ? 1
          : 0
        : existing.allow_fallback;
    const enabled =
      input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled;
    const sortOrder =
      input.sortOrder !== undefined && Number.isInteger(input.sortOrder)
        ? input.sortOrder
        : existing.sort_order;
    const accountLabel =
      input.accountLabel !== undefined
        ? input.accountLabel
        : existing.account_label;

    const nowIso = clock.toIsoString();
    const { authHomePath } = withImmediateTransaction(db, () => {
      const activeAccountBefore = db
        .prepare(
          `SELECT id, auth_home FROM acp_provider_accounts
           WHERE provider_id = ? AND is_active = 1
           LIMIT 1`,
        )
        .get(providerId) as
        { readonly id: string; readonly auth_home: string } | undefined;

      let nextAuthHomePath = existing.auth_home;
      let syncActiveAuthHome = false;
      if (input.authHome !== undefined) {
        const requestedAuthHome = input.authHome;
        const resolvesToUnset =
          requestedAuthHome === null ||
          (typeof requestedAuthHome === 'string' &&
            requestedAuthHome.trim().length === 0);
        if (activeAccountBefore && resolvesToUnset) {
          // Provider edit forms submit authHome=null for managed providers. Never
          // overwrite the active account's credential directory (migrated legacy
          // managed root, isolated account dir, or external mount) with the
          // canonical provider root; keep the provider mirror aligned with it.
          nextAuthHomePath = activeAccountBefore.auth_home;
        } else {
          let echoedActiveAuthHome = false;
          if (activeAccountBefore && typeof requestedAuthHome === 'string') {
            try {
              const activeResolved = resolveStoredAuthHome({
                dataDir,
                providerId,
                accountId: activeAccountBefore.id,
                configuredAuthHome: activeAccountBefore.auth_home,
              });
              const candidateResolved = resolveStoredAuthHome({
                dataDir,
                providerId,
                accountId: activeAccountBefore.id,
                configuredAuthHome: requestedAuthHome,
              });
              if (
                candidateResolved.storedPath === activeResolved.storedPath ||
                candidateResolved.absolutePath === activeResolved.absolutePath
              ) {
                // Echoing the active account's own advertised directory (including a
                // migrated legacy managed root) is a no-op rather than a 400 or reset.
                echoedActiveAuthHome = true;
                nextAuthHomePath = activeAccountBefore.auth_home;
              }
            } catch {
              // Fall through to strict validation below so invalid payloads raise 400.
            }
          }
          if (!echoedActiveAuthHome) {
            const resolved = resolveValidatedAuthHome(
              dataDir,
              providerId,
              requestedAuthHome,
            );
            if (activeAccountBefore) {
              syncActiveAuthHome = true;
            }
            ensureAuthHomeDir(resolved);
            nextAuthHomePath = resolved.storedPath;
          }
        }
      }

      db.prepare(
        `UPDATE model_providers
         SET display_name = ?, allow_fallback = ?, max_concurrency = ?,
             enabled = ?, sort_order = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        displayName,
        allowFallback,
        maxConcurrency,
        enabled,
        sortOrder,
        nowIso,
        providerId,
      );
      db.prepare(
        `UPDATE acp_provider_configs
         SET command = ?, args_json = ?, auth_home = ?, account_label = ?,
             env_encrypted = ?, env_keys_json = ?, env_hash = ?,
             pure_chat = ?, idle_timeout_ms = ?, updated_at = ?
         WHERE provider_id = ?`,
      ).run(
        command,
        argsJson,
        nextAuthHomePath,
        accountLabel,
        envEncrypted,
        envKeysJson,
        envHash,
        pureChat,
        idleTimeoutMs,
        nowIso,
        providerId,
      );
      const activeAccount = db
        .prepare(
          `SELECT id FROM acp_provider_accounts
           WHERE provider_id = ? AND is_active = 1
           LIMIT 1`,
        )
        .get(providerId) as { readonly id: string } | undefined;
      if (activeAccount) {
        if (syncActiveAuthHome) {
          db.prepare(
            `UPDATE acp_provider_accounts
             SET auth_home = ?, updated_at = ?
             WHERE id = ?`,
          ).run(nextAuthHomePath, nowIso, activeAccount.id);
        }
        if (input.accountLabel !== undefined) {
          db.prepare(
            `UPDATE acp_provider_accounts
             SET account_label = ?, updated_at = ?
             WHERE id = ?`,
          ).run(accountLabel, nowIso, activeAccount.id);
        }
      }
      return { authHomePath: nextAuthHomePath };
    });

    const runtimeConfigChanged =
      command !== existing.command ||
      argsJson !== existing.args_json ||
      authHomePath !== existing.auth_home ||
      envHash !== existing.env_hash ||
      pureChat !== existing.pure_chat ||
      idleTimeoutMs !== existing.idle_timeout_ms;

    return { provider: getProviderById(providerId)!, runtimeConfigChanged };
  }

  function deleteRow(providerId: string): boolean {
    const res = db
      .prepare("DELETE FROM model_providers WHERE id = ? AND kind = 'acp'")
      .run(providerId);
    return Number(res.changes) > 0;
  }

  return {
    getRow,
    listProviders,
    getProviderById,
    getRuntimeSpec,
    setAuthStatus,
    createProvider,
    updateProvider,
    deleteRow,
  };
}
