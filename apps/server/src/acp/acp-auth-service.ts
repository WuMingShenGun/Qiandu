import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import {
  ACP_USAGE_STATUSES,
  D9_MODEL_DEFAULTS,
  type AcpAccountDeleteResponse,
  type AcpAccountResponse,
  type AcpAccountsListResponse,
  type AcpAccountSummary,
  type AcpAccountUsageSnapshot,
  type AcpAuthStatus,
  type AcpLoginCompleteRequest,
  type AcpLoginCompleteResponse,
  type AcpLoginStartRequest,
  type AcpLoginStartResponse,
  type AcpLogoutResponse,
  type AcpProviderSummary,
  type AcpRefreshModelsResponse,
  type AcpTestRequest,
  type AcpTestResponse,
  type AcpUsageGroup,
  type AcpUsageResponse,
  type AcpUsageStatus,
  type AcpVerifyExistingRequest,
  type AcpVerifyExistingResponse,
  type Clock,
  type CreateAcpAccountRequest,
  type CreateAcpProviderRequest,
  type ModelCatalogEntry,
  type ReasoningLevel,
  type UpdateAcpAccountRequest,
  type UpdateAcpProviderRequest,
} from '@qiandu/shared';
import { inferInitialModelTier } from '../models/model-capabilities.ts';
import type { ModelCatalogService } from '../models/catalog-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { SecretCipher } from '../secrets/crypto.ts';
import type { SecretRedactor } from '../secrets/redaction.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import { discoverAcpModels, runAcpConnectivityTest } from './acp-adapter.ts';
import {
  createAcpAccountStore,
  type AcpAccountRow,
} from './acp-account-store.ts';
import { decryptAcpEnv } from './acp-env.ts';
import { AcpJsonRpcError } from './acp-jsonrpc.ts';
import { runAcpUsageQuery, type UsageInvocationResolver } from './acp-usage.ts';
import {
  createAcpLoginRunner,
  type LoginInvocationResolver,
} from './acp-login-runner.ts';
import {
  createAcpProcessManager,
  type AcpProcessManager,
  type AcpProviderRuntimeSpec,
} from './acp-process-manager.ts';
import {
  acpConflictError,
  acpNotFoundError,
  acpValidationError,
  createAcpProviderStore,
} from './acp-provider-store.ts';
import {
  clearManagedCredentials,
  ensureAuthHomeDir,
  resolveAuthHome,
  resolveStoredAuthHome,
  tightenAuthHomePermissions,
  type ResolvedAuthHome,
} from './acp-workspace.ts';

interface AcpAuthServiceOptions {
  readonly db: DatabaseSync;
  readonly dataDir: DataDirLayout;
  readonly clock: Clock;
  readonly cipher: SecretCipher;
  readonly redactor: SecretRedactor;
  readonly catalogService: ModelCatalogService;
  readonly getProcessManager: () => AcpProcessManager;
  readonly loginSessionTtlMs?: number;
  readonly killGraceMs?: number;
  readonly resolveLoginInvocation?: LoginInvocationResolver;
  readonly usageTimeoutMs?: number;
  readonly resolveUsageInvocation?: UsageInvocationResolver;
}

const DEFAULT_TEST_TIMEOUT_MS = 20_000;
const DEFAULT_USAGE_TIMEOUT_MS = 15_000;
const MAX_NICKNAME_LENGTH = 120;
const UNFETCHED_USAGE_MESSAGE = '尚未刷新额度，点击「刷新额度」获取最新数据。';

function mergeReasoningLevels(
  acpLevels: readonly ReasoningLevel[],
  catalogLevels: readonly ReasoningLevel[] | undefined,
  fallbackLevels: readonly ReasoningLevel[] = [],
): readonly ReasoningLevel[] {
  if (acpLevels.length > 0) {
    return acpLevels;
  }
  if (catalogLevels && catalogLevels.length > 0) {
    return catalogLevels;
  }
  return fallbackLevels;
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseUsageSnapshot(
  raw: string | null,
): AcpAccountUsageSnapshot | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.status !== 'string' ||
      !(ACP_USAGE_STATUSES as readonly string[]).includes(record.status) ||
      typeof record.message !== 'string' ||
      typeof record.fetchedAt !== 'string' ||
      !Array.isArray(record.groups)
    ) {
      return null;
    }
    return {
      status: record.status as AcpUsageStatus,
      message: record.message,
      groups: record.groups as readonly AcpUsageGroup[],
      fetchedAt: record.fetchedAt,
    };
  } catch {
    return null;
  }
}

function generateAccountId(): string {
  return `acct-${randomBytes(6).toString('hex')}`;
}

function normalizeNickname(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw acpValidationError('Field "nickname" must be a string or null.');
  }
  const trimmed = value.trim();
  if (
    trimmed.includes('\0') ||
    trimmed.includes('\n') ||
    trimmed.includes('\r')
  ) {
    throw acpValidationError('Field "nickname" contains invalid characters.');
  }
  if (trimmed.length > MAX_NICKNAME_LENGTH) {
    throw acpValidationError(
      `Field "nickname" must be at most ${MAX_NICKNAME_LENGTH} characters.`,
    );
  }
  return trimmed.length > 0 ? trimmed : null;
}

export function createAcpAuthService(options: AcpAuthServiceOptions) {
  const { db, dataDir, clock, cipher, redactor, catalogService } = options;

  const store = createAcpProviderStore({
    db,
    dataDir,
    clock,
    cipher,
    redactor,
    isProcessRunning: (providerId) =>
      options.getProcessManager().isRunning(providerId),
  });
  const accountStore = createAcpAccountStore({ db, dataDir, clock });

  type ProviderRow = NonNullable<ReturnType<typeof store.getRow>>;

  const usageTimeoutMs = options.usageTimeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS;
  let activeUsageRefreshInFlight = false;
  const shutdownController = new AbortController();
  const backgroundUsageRefreshes = new Set<Promise<unknown>>();

  function trackBackgroundUsageRefresh<T>(task: Promise<T>): Promise<T> {
    backgroundUsageRefreshes.add(task);
    void task.then(
      () => backgroundUsageRefreshes.delete(task),
      () => backgroundUsageRefreshes.delete(task),
    );
    return task;
  }

  function requireProviderRow(providerId: string): ProviderRow {
    const row = store.getRow(providerId);
    if (!row) {
      throw acpNotFoundError(`ACP provider not found: ${providerId}`);
    }
    return row;
  }

  function requireAccountRow(
    providerId: string,
    accountId: string,
  ): AcpAccountRow {
    const row = accountStore.getAccountRow(providerId, accountId);
    if (!row) {
      throw acpNotFoundError(
        `AGY account not found: ${accountId} (provider ${providerId})`,
      );
    }
    return row;
  }

  function requireActiveAccountRow(providerId: string): AcpAccountRow {
    requireProviderRow(providerId);
    const active = accountStore.getActiveAccountRow(providerId);
    if (!active) {
      throw acpNotFoundError(
        `ACP provider "${providerId}" has no active AGY account. Add an AGY account first.`,
      );
    }
    return active;
  }

  function accountAuthHome(account: AcpAccountRow): ResolvedAuthHome {
    return resolveStoredAuthHome({
      dataDir,
      providerId: account.provider_id,
      accountId: account.id,
      configuredAuthHome: account.auth_home,
    });
  }

  function accountRuntimeSpec(
    providerRow: ProviderRow,
    account: AcpAccountRow,
  ): AcpProviderRuntimeSpec {
    return {
      providerId: providerRow.id,
      driver: providerRow.driver,
      command: providerRow.command,
      args: parseStringArray(providerRow.args_json),
      authHome: accountAuthHome(account),
      parsedEnv: decryptAcpEnv(
        providerRow.id,
        providerRow.env_encrypted,
        cipher,
        redactor,
      ),
      pureChat: true,
      idleTimeoutMs: providerRow.idle_timeout_ms,
    };
  }

  function getRuntimeSpec(providerId: string): AcpProviderRuntimeSpec | null {
    const row = store.getRow(providerId);
    if (!row) {
      return null;
    }
    const active = accountStore.getActiveAccountRow(providerId);
    if (!active) {
      return store.getRuntimeSpec(providerId);
    }
    return store.getRuntimeSpec(providerId, {
      authHome: accountAuthHome(active),
    });
  }

  function mapAccountRow(row: AcpAccountRow): AcpAccountSummary {
    const resolved = accountAuthHome(row);
    return {
      id: row.id,
      providerId: row.provider_id,
      nickname: row.nickname,
      accountLabel: row.account_label,
      authHome: resolved.storedPath,
      isManagedAuthHome: resolved.isManaged,
      authStatus: row.auth_status,
      isActive: row.is_active === 1,
      usageSnapshot: parseUsageSnapshot(row.usage_snapshot_json),
      usageUpdatedAt: row.usage_updated_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function resolveRequestedAccountAuthHome(
    providerId: string,
    accountId: string,
    rawAuthHome: string | null | undefined,
    existingStoredAuthHome: string | null = null,
  ): ResolvedAuthHome {
    const trimmed = typeof rawAuthHome === 'string' ? rawAuthHome.trim() : '';
    try {
      if (
        existingStoredAuthHome !== null &&
        trimmed.length > 0 &&
        rawAuthHome === existingStoredAuthHome
      ) {
        return resolveStoredAuthHome({
          dataDir,
          providerId,
          accountId,
          configuredAuthHome: existingStoredAuthHome,
        });
      }
      return resolveAuthHome({
        dataDir,
        providerId,
        accountId,
        configuredAuthHome: trimmed.length > 0 ? trimmed : null,
      });
    } catch (error) {
      throw acpValidationError(
        error instanceof Error ? error.message : 'Invalid "authHome".',
      );
    }
  }

  function hasConflictingAuthHome(
    providerId: string,
    resolved: ResolvedAuthHome,
    excludeAccountId?: string,
  ): boolean {
    for (const row of accountStore.listAccountRows(providerId)) {
      if (row.id === excludeAccountId) {
        continue;
      }
      let other: ResolvedAuthHome;
      try {
        other = accountAuthHome(row);
      } catch {
        continue;
      }
      if (
        other.storedPath === resolved.storedPath ||
        other.absolutePath === resolved.absolutePath
      ) {
        return true;
      }
    }
    return false;
  }

  function assertNoDuplicateAuthHome(
    providerId: string,
    resolved: ResolvedAuthHome,
    excludeAccountId?: string,
  ): void {
    if (hasConflictingAuthHome(providerId, resolved, excludeAccountId)) {
      throw acpConflictError(
        '该凭据目录已被本 AGY 接入点下的其他账号占用，请为每个账号使用独立的隔离目录或不同的外部挂载目录。',
      );
    }
  }

  function isAuthHomeShared(
    providerId: string,
    accountId: string,
    resolved: ResolvedAuthHome,
  ): boolean {
    return hasConflictingAuthHome(providerId, resolved, accountId);
  }

  const loginRunner = createAcpLoginRunner({
    dataDir,
    redactor,
    sessionTtlMs: options.loginSessionTtlMs,
    killGraceMs: options.killGraceMs,
    resolveLoginInvocation: options.resolveLoginInvocation,
    onSessionFinished: (event) => {
      if (event.accountId !== null) {
        const account = accountStore.getAccountRow(
          event.providerId,
          event.accountId,
        );
        if (!account) {
          return;
        }
        if (event.outcome === 'auto_completed') {
          accountStore.setAccountAuthStatus(
            event.providerId,
            event.accountId,
            'logged_in',
          );
          if (account.is_active === 1) {
            void options
              .getProcessManager()
              .stopProvider(event.providerId)
              .catch(() => undefined);
          }
          void refreshAccountUsageBestEffort(event.providerId, event.accountId);
        } else if (account.auth_status === 'logging_in') {
          accountStore.setAccountAuthStatus(
            event.providerId,
            event.accountId,
            'logged_out',
          );
        }
        return;
      }
      const row = store.getRow(event.providerId);
      if (!row) {
        return;
      }
      if (event.outcome === 'auto_completed') {
        store.setAuthStatus(event.providerId, 'logged_in');
        void options
          .getProcessManager()
          .stopProvider(event.providerId)
          .catch(() => undefined);
        const activeAccount = accountStore.getActiveAccountRow(
          event.providerId,
        );
        if (activeAccount) {
          void refreshAccountUsageBestEffort(
            event.providerId,
            activeAccount.id,
          );
        }
      } else if (row.auth_status === 'logging_in') {
        store.setAuthStatus(event.providerId, 'logged_out');
      }
    },
  });

  function markAuthError(providerId: string): void {
    const row = store.getRow(providerId);
    if (!row) {
      return;
    }
    const active = accountStore.getActiveAccountRow(providerId);
    if (!active) {
      const nextStatus: AcpAuthStatus =
        row.auth_status === 'logged_in' ? 'expired' : 'logged_out';
      store.setAuthStatus(providerId, nextStatus);
      return;
    }
    const nextStatus: AcpAuthStatus =
      active.auth_status === 'logged_in' || active.auth_status === 'expired'
        ? 'expired'
        : 'logged_out';
    accountStore.setAccountAuthStatus(providerId, active.id, nextStatus);
  }

  async function updateProvider(
    providerId: string,
    input: UpdateAcpProviderRequest,
  ): Promise<AcpProviderSummary> {
    const { runtimeConfigChanged } = store.updateProvider(providerId, input);
    if (runtimeConfigChanged) {
      await options.getProcessManager().restartIfRunning(providerId);
    }
    return store.getProviderById(providerId)!;
  }

  async function cleanupProviderResources(providerId: string): Promise<void> {
    const existing = store.getRow(providerId);
    await loginRunner.cancelForProvider(providerId);
    await options.getProcessManager().stopProvider(providerId);

    if (existing) {
      const homes = new Map<string, ResolvedAuthHome>();
      try {
        const providerHome = resolveStoredAuthHome({
          dataDir,
          providerId,
          configuredAuthHome: existing.auth_home,
        });
        homes.set(providerHome.absolutePath, providerHome);
      } catch {
        // Ignore malformed legacy paths during best-effort cleanup.
      }
      for (const account of accountStore.listAccountRows(providerId)) {
        try {
          const home = accountAuthHome(account);
          homes.set(home.absolutePath, home);
        } catch {
          // Ignore malformed legacy paths during best-effort cleanup.
        }
      }
      for (const home of homes.values()) {
        clearManagedCredentials(home, dataDir);
      }
    }
  }

  async function deleteProvider(providerId: string): Promise<boolean> {
    const existing = store.getRow(providerId);
    if (!existing) {
      return false;
    }
    await cleanupProviderResources(providerId);
    return store.deleteRow(providerId);
  }

  function listAccounts(providerId: string): AcpAccountsListResponse {
    requireProviderRow(providerId);
    return {
      providerId,
      accounts: accountStore.listAccountRows(providerId).map(mapAccountRow),
    };
  }

  async function addAccount(
    providerId: string,
    input: CreateAcpAccountRequest,
  ): Promise<AcpAccountResponse> {
    requireProviderRow(providerId);
    const nickname =
      input.nickname === undefined ? null : normalizeNickname(input.nickname);
    const accountId = generateAccountId();
    const resolved = resolveRequestedAccountAuthHome(
      providerId,
      accountId,
      input.authHome ?? null,
    );
    const row = accountStore.insertAccount(
      {
        id: accountId,
        providerId,
        nickname,
        accountLabel: null,
        authHome: resolved.storedPath,
        authStatus: 'logged_out',
      },
      () => assertNoDuplicateAuthHome(providerId, resolved),
    );
    if (resolved.isManaged) {
      ensureAuthHomeDir(resolved);
    }
    return { account: mapAccountRow(row) };
  }

  async function updateAccount(
    providerId: string,
    accountId: string,
    input: UpdateAcpAccountRequest,
  ): Promise<AcpAccountResponse> {
    requireProviderRow(providerId);
    const existing = requireAccountRow(providerId, accountId);
    const nickname =
      input.nickname !== undefined
        ? normalizeNickname(input.nickname)
        : existing.nickname;
    const existingResolved = accountAuthHome(existing);
    let nextResolved = existingResolved;
    let authHomeChanged = false;
    if (input.authHome !== undefined) {
      const candidate = resolveRequestedAccountAuthHome(
        providerId,
        accountId,
        input.authHome,
        existing.auth_home,
      );
      if (candidate.storedPath !== existingResolved.storedPath) {
        nextResolved = candidate;
        authHomeChanged = true;
      }
    }
    const updated = accountStore.updateAccountRow(
      {
        providerId,
        accountId,
        nickname,
        authHome: authHomeChanged
          ? nextResolved.storedPath
          : existing.auth_home,
        authHomeChanged,
      },
      () => {
        if (authHomeChanged) {
          assertNoDuplicateAuthHome(providerId, nextResolved, accountId);
        }
      },
    );
    if (!updated) {
      throw acpNotFoundError(`AGY account not found: ${accountId}`);
    }
    if (authHomeChanged && nextResolved.isManaged) {
      ensureAuthHomeDir(nextResolved);
    }
    if (authHomeChanged) {
      if (updated.is_active === 1) {
        await options.getProcessManager().restartIfRunning(providerId);
      }
    }
    return { account: mapAccountRow(updated) };
  }

  async function activateAccount(
    providerId: string,
    accountId: string,
  ): Promise<AcpAccountResponse> {
    requireProviderRow(providerId);
    const result = accountStore.activateAccountRow(
      providerId,
      accountId,
      (target) => {
        if (target.auth_status !== 'logged_in') {
          throw acpConflictError(
            '仅已登录的 AGY 账号可设为当前使用；请先完成 OAuth 登录或校验已有凭据目录。',
          );
        }
      },
    );
    if (!result) {
      throw acpNotFoundError(`AGY account not found: ${accountId}`);
    }
    if (result.changed) {
      await options.getProcessManager().restartIfRunning(providerId);
      await refreshAccountUsageBestEffort(providerId, accountId);
    }
    const latest =
      accountStore.getAccountRow(providerId, accountId) ?? result.account;
    return { account: mapAccountRow(latest) };
  }

  async function deleteAccount(
    providerId: string,
    accountId: string,
  ): Promise<AcpAccountDeleteResponse> {
    requireProviderRow(providerId);
    const target = requireAccountRow(providerId, accountId);
    await loginRunner.cancelForAccount(providerId, accountId);
    if (target.is_active === 1) {
      await options.getProcessManager().stopProvider(providerId);
    }
    const resolved = accountAuthHome(target);
    const shared = isAuthHomeShared(providerId, accountId, resolved);
    const result = accountStore.deleteAccountRow(providerId, accountId);
    if (!result) {
      throw acpNotFoundError(`AGY account not found: ${accountId}`);
    }
    const credentialsCleared = shared
      ? false
      : clearManagedCredentials(resolved, dataDir);
    const parts: string[] = [];
    if (credentialsCleared) {
      parts.push('已删除 AGY 账号并清理其受管凭据目录。');
    } else if (shared) {
      parts.push('已删除 AGY 账号（该凭据目录由其他账号共享，未清理）。');
    } else if (!resolved.isManaged) {
      parts.push('已删除 AGY 账号（外部凭据目录保持原样，未删除）。');
    } else {
      parts.push('已删除 AGY 账号。');
    }
    if (target.is_active === 1) {
      if (result.activeAccountId === null) {
        parts.push('当前无可用账号，AGY 接入点已置为未登录态。');
      } else if (result.providerAuthStatus === 'logged_in') {
        parts.push('已自动切换到下一个可用账号。');
      } else {
        parts.push('当前无其余已登录账号，已切换到剩余账号，请重新登录。');
      }
    }
    return {
      ok: true,
      id: accountId,
      providerId,
      accountId,
      credentialsCleared,
      activeAccountId: result.activeAccountId,
      providerAuthStatus: result.providerAuthStatus,
      message: parts.join(''),
    };
  }

  async function logoutAccount(
    providerId: string,
    accountId: string,
  ): Promise<AcpLogoutResponse> {
    requireProviderRow(providerId);
    const target = requireAccountRow(providerId, accountId);
    await loginRunner.cancelForAccount(providerId, accountId);
    if (target.is_active === 1) {
      await options.getProcessManager().stopProvider(providerId);
    }
    const resolved = accountAuthHome(target);
    const shared = isAuthHomeShared(providerId, accountId, resolved);
    const result = accountStore.logoutAccountRow(providerId, accountId);
    if (!result) {
      throw acpNotFoundError(`AGY account not found: ${accountId}`);
    }
    const credentialsCleared = shared
      ? false
      : clearManagedCredentials(resolved, dataDir);
    let message: string;
    if (target.is_active === 1 && result.activatedFallback) {
      message = `已停止 AGY 托管进程并登出当前账号，自动切换到下一个已登录账号${
        credentialsCleared ? '（受管凭据已清理）' : ''
      }。`;
    } else if (target.is_active === 1) {
      message = credentialsCleared
        ? '已停止 AGY 托管进程并登出当前账号（受管凭据已清理；当前无其余已登录账号）。'
        : '已停止 AGY 托管进程并登出当前账号（外部凭据目录保留；当前无其余已登录账号）。';
    } else {
      message = credentialsCleared
        ? '已登出 AGY 账号并清理其受管凭据目录。'
        : '已登出 AGY 账号（外部或共享凭据目录保持原样）。';
    }
    return {
      ok: true,
      providerId,
      accountId,
      authStatus: 'logged_out',
      credentialsCleared,
      activeAccountId: result.activeAccountId,
      providerAuthStatus: result.providerAuthStatus,
      message,
    };
  }

  async function runAccountConnectivity(
    providerId: string,
    providerRow: ProviderRow,
    account: AcpAccountRow,
    req?: AcpTestRequest,
    signal?: AbortSignal,
  ): Promise<AcpTestResponse & { readonly accountLabel: string | null }> {
    if (account.is_active === 1) {
      return runAcpConnectivityTest({
        processManager: options.getProcessManager(),
        providerId,
        modelId: req?.modelId,
        timeoutMs: req?.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
        signal,
      });
    }
    const spec = accountRuntimeSpec(providerRow, account);
    const transient = createAcpProcessManager({
      dataDir,
      clock,
      redactor,
      resolveSpec: (id) => (id === providerId ? spec : null),
      idleSweepIntervalMs: 0,
      ...(options.killGraceMs !== undefined
        ? { killGraceMs: options.killGraceMs }
        : {}),
    });
    try {
      return await runAcpConnectivityTest({
        processManager: transient,
        providerId,
        modelId: req?.modelId,
        timeoutMs: req?.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
        signal,
      });
    } finally {
      await transient.shutdownAll().catch(() => undefined);
    }
  }

  async function testAccount(
    providerId: string,
    accountId: string,
    req?: AcpTestRequest,
    signal?: AbortSignal,
  ): Promise<AcpTestResponse> {
    const providerRow = requireProviderRow(providerId);
    const account = requireAccountRow(providerId, accountId);
    const started = performance.now();
    try {
      const result = await runAccountConnectivity(
        providerId,
        providerRow,
        account,
        req,
        signal,
      );
      if (result.ok) {
        accountStore.setAccountAuthStatus(
          providerId,
          accountId,
          'logged_in',
          result.accountLabel ?? account.account_label ?? null,
        );
      }
      const { accountLabel: _ignored, ...publicResult } = result;
      return result.ok
        ? { ...publicResult, accountId }
        : { ...publicResult, accountId, authStatus: account.auth_status };
    } catch (error) {
      const latencyMs = Math.max(0, Math.round(performance.now() - started));
      const isAuth = error instanceof AcpJsonRpcError && error.isAuthRequired;
      const nextStatus: AcpAuthStatus = isAuth
        ? account.auth_status === 'logged_in'
          ? 'expired'
          : 'logged_out'
        : account.auth_status;
      if (isAuth) {
        accountStore.setAccountAuthStatus(providerId, accountId, nextStatus);
      }
      return {
        ok: false,
        providerId,
        accountId,
        latencyMs,
        authStatus: nextStatus,
        toolCallCount: 0,
        permissionRequestCount: 0,
        blockedMethodCount: 0,
        message: redactor.redactError(error),
      };
    }
  }

  async function verifyAccountExisting(
    providerId: string,
    accountId: string,
    req?: AcpVerifyExistingRequest,
    signal?: AbortSignal,
  ): Promise<AcpVerifyExistingResponse> {
    const started = performance.now();
    requireProviderRow(providerId);
    requireAccountRow(providerId, accountId);
    if (req?.authHome !== undefined) {
      await updateAccount(providerId, accountId, { authHome: req.authHome });
    }
    const account = requireAccountRow(providerId, accountId);
    const authHome = accountAuthHome(account);
    if (
      !existsSync(authHome.absolutePath) ||
      !statSync(authHome.absolutePath).isDirectory()
    ) {
      accountStore.setAccountAuthStatus(
        providerId,
        accountId,
        'logged_out',
        null,
      );
      return {
        ok: false,
        providerId,
        accountId,
        authHome: authHome.storedPath,
        authStatus: 'logged_out',
        accountLabel: null,
        latencyMs: Math.max(0, Math.round(performance.now() - started)),
        message: 'Configured authHome directory does not exist.',
      };
    }
    tightenAuthHomePermissions(authHome);
    if (account.is_active === 1) {
      await options.getProcessManager().stopProvider(providerId);
    }
    const tested = await testAccount(
      providerId,
      accountId,
      { timeoutMs: req?.timeoutMs },
      signal,
    );
    if (tested.ok) {
      tightenAuthHomePermissions(authHome);
      await refreshAccountUsageBestEffort(providerId, accountId);
    }
    const latest = accountStore.getAccountRow(providerId, accountId);
    return {
      ok: tested.ok,
      providerId,
      accountId,
      authHome: authHome.storedPath,
      authStatus: latest?.auth_status ?? tested.authStatus,
      accountLabel: latest?.account_label ?? null,
      latencyMs: tested.latencyMs,
      message: tested.message,
    };
  }

  async function startAccountLogin(
    providerId: string,
    accountId: string,
    req?: AcpLoginStartRequest,
  ): Promise<AcpLoginStartResponse> {
    const providerRow = requireProviderRow(providerId);
    const account = requireAccountRow(providerId, accountId);
    accountStore.setAccountAuthStatus(providerId, accountId, 'logging_in');
    try {
      const spec = accountRuntimeSpec(providerRow, account);
      const started = await loginRunner.start(spec, req, accountId);
      if (started.kind === 'awaiting_completion') {
        let latest = accountStore.getAccountRow(providerId, accountId);
        let status = latest?.auth_status ?? 'logging_in';
        if (status === 'logged_in') {
          await refreshAccountUsageBestEffort(providerId, accountId);
          latest = accountStore.getAccountRow(providerId, accountId);
          status = latest?.auth_status ?? status;
        }
        return {
          sessionId: started.sessionId,
          providerId,
          accountId,
          authUrl: started.authUrl,
          status,
          message:
            status === 'logged_in'
              ? 'ACP login completed automatically.'
              : 'Open the authorization URL and submit the callback URL or code to finish login.',
        };
      }
      if (account.is_active === 1) {
        await options.getProcessManager().stopProvider(providerId);
      }
      const verified = await testAccount(providerId, accountId, {});
      if (verified.ok) {
        await refreshAccountUsageBestEffort(providerId, accountId);
      }
      const latest = accountStore.getAccountRow(providerId, accountId);
      return {
        sessionId: started.sessionId,
        providerId,
        accountId,
        authUrl: null,
        status: latest?.auth_status ?? verified.authStatus,
        accountLabel: latest?.account_label ?? null,
        message: verified.ok
          ? 'ACP provider is already authenticated.'
          : verified.message,
      };
    } catch (error) {
      accountStore.setAccountAuthStatus(providerId, accountId, 'logged_out');
      throw error;
    }
  }

  async function completeAccountLogin(
    providerId: string,
    accountId: string,
    req: AcpLoginCompleteRequest,
  ): Promise<AcpLoginCompleteResponse> {
    requireProviderRow(providerId);
    const account = requireAccountRow(providerId, accountId);
    const result = await loginRunner.complete(providerId, req, accountId);
    if (!result.ok) {
      accountStore.setAccountAuthStatus(providerId, accountId, 'logged_out');
      return {
        ok: false,
        providerId,
        accountId,
        authStatus: 'logged_out',
        accountLabel: null,
        message: result.message,
      };
    }
    if (account.is_active === 1) {
      await options.getProcessManager().stopProvider(providerId);
    }
    const verified = await testAccount(providerId, accountId, {
      timeoutMs: req.timeoutMs,
    });
    let authStatus = verified.authStatus;
    if (!verified.ok && authStatus === 'logging_in') {
      accountStore.setAccountAuthStatus(providerId, accountId, 'logged_out');
      authStatus = 'logged_out';
    }
    if (verified.ok) {
      await refreshAccountUsageBestEffort(providerId, accountId);
      const refreshedAccount = accountStore.getAccountRow(
        providerId,
        accountId,
      );
      if (refreshedAccount) {
        authStatus = refreshedAccount.auth_status;
      }
    }
    const latest = accountStore.getAccountRow(providerId, accountId);
    return {
      ok: verified.ok,
      providerId,
      accountId,
      authStatus,
      accountLabel: latest?.account_label ?? null,
      message: verified.ok
        ? 'ACP login completed and verified via live ping.'
        : verified.message,
    };
  }

  async function startLogin(
    providerId: string,
    req?: AcpLoginStartRequest,
  ): Promise<AcpLoginStartResponse> {
    const active = requireActiveAccountRow(providerId);
    return startAccountLogin(providerId, active.id, req);
  }

  async function completeLogin(
    providerId: string,
    req: AcpLoginCompleteRequest,
  ): Promise<AcpLoginCompleteResponse> {
    const active = requireActiveAccountRow(providerId);
    return completeAccountLogin(providerId, active.id, req);
  }

  async function verifyExisting(
    providerId: string,
    req?: AcpVerifyExistingRequest,
    signal?: AbortSignal,
  ): Promise<AcpVerifyExistingResponse> {
    const active = requireActiveAccountRow(providerId);
    return verifyAccountExisting(providerId, active.id, req, signal);
  }

  async function logout(providerId: string): Promise<AcpLogoutResponse> {
    const row = requireProviderRow(providerId);
    const active = accountStore.getActiveAccountRow(providerId);
    if (active) {
      return logoutAccount(providerId, active.id);
    }
    await loginRunner.cancelForProvider(providerId);
    await options.getProcessManager().stopProvider(providerId);
    const credentialsCleared = clearManagedCredentials(
      resolveStoredAuthHome({
        dataDir,
        providerId,
        configuredAuthHome: row.auth_home,
      }),
      dataDir,
    );
    store.setAuthStatus(providerId, 'logged_out', null);
    return {
      ok: true,
      providerId,
      authStatus: 'logged_out',
      credentialsCleared,
      activeAccountId: null,
      providerAuthStatus: 'logged_out',
      message: credentialsCleared
        ? 'ACP process stopped and managed credentials cleared.'
        : 'ACP process stopped and marked logged out (external credential directory left untouched).',
    };
  }

  async function testProvider(
    providerId: string,
    req?: AcpTestRequest,
    signal?: AbortSignal,
  ): Promise<AcpTestResponse> {
    const active = requireActiveAccountRow(providerId);
    return testAccount(providerId, active.id, req, signal);
  }

  async function refreshModels(
    providerId: string,
    signal?: AbortSignal,
  ): Promise<AcpRefreshModelsResponse> {
    requireProviderRow(providerId);
    const active = requireActiveAccountRow(providerId);

    let discovered: Awaited<ReturnType<typeof discoverAcpModels>>;
    try {
      discovered = await discoverAcpModels({
        processManager: options.getProcessManager(),
        providerId,
        timeoutMs: DEFAULT_TEST_TIMEOUT_MS,
        signal,
      });
    } catch (error) {
      if (error instanceof AcpJsonRpcError && error.isAuthRequired) {
        markAuthError(providerId);
        throw new ModelServiceError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          category: 'auth',
          message: `ACP authentication required for provider "${providerId}": ${redactor.redactError(error)}`,
          retryable: false,
        });
      }
      throw new ModelServiceError({
        statusCode: 502,
        code: 'UPSTREAM_ERROR',
        category: 'upstream',
        message: redactor.redactError(error),
        retryable: true,
      });
    }

    if (
      active.auth_status === 'logged_out' ||
      active.auth_status === 'expired'
    ) {
      accountStore.setAccountAuthStatus(
        providerId,
        active.id,
        'logged_in',
        undefined,
        (current) =>
          current.is_active === 1 &&
          (current.auth_status === 'logged_out' ||
            current.auth_status === 'expired') &&
          current.auth_status === active.auth_status &&
          current.updated_at === active.updated_at,
      );
    }

    const existingByModelId = new Map<string, ModelCatalogEntry>();
    for (const entry of catalogService.listModels({ providerId })) {
      existingByModelId.set(entry.modelId, entry);
    }

    const syncedCatalogModels: ModelCatalogEntry[] = [];
    for (const item of discovered.models) {
      const existing = existingByModelId.get(item.modelId);
      // manual > synced > default: user-confirmed entries are never touched.
      if (existing?.capabilitySource === 'manual') {
        syncedCatalogModels.push(existing);
        continue;
      }
      const capabilities = catalogService.resolveModelCapabilities(
        item.modelId,
      );
      if (!existing) {
        if (capabilities) {
          const reasoningLevels = mergeReasoningLevels(
            item.reasoningLevels,
            capabilities.reasoningLevels,
          );
          syncedCatalogModels.push(
            catalogService.createModel({
              providerId,
              modelId: item.modelId,
              displayName: item.displayName,
              protocol: null,
              tier: inferInitialModelTier(item.modelId),
              contextWindow: capabilities.contextWindow,
              maxOutput: capabilities.maxOutput,
              inputModalities: [...capabilities.inputModalities],
              ...(reasoningLevels.length > 0 ? { reasoningLevels } : {}),
              capabilitySource: 'synced',
              enabled: true,
            }),
          );
        } else {
          syncedCatalogModels.push(
            catalogService.createModel({
              providerId,
              modelId: item.modelId,
              displayName: item.displayName,
              protocol: null,
              inputModalities: [...D9_MODEL_DEFAULTS.inputModalities],
              reasoningLevels: item.reasoningLevels,
              capabilitySource: 'default',
              enabled: false,
            }),
          );
        }
        continue;
      }
      if (capabilities) {
        const reasoningLevels = mergeReasoningLevels(
          item.reasoningLevels,
          capabilities.reasoningLevels,
          existing.reasoningLevels,
        );
        syncedCatalogModels.push(
          catalogService.updateModel(existing.id, {
            capabilitySource: 'synced',
            contextWindow: capabilities.contextWindow,
            maxOutput: capabilities.maxOutput,
            inputModalities: [...capabilities.inputModalities],
            reasoningLevels: [...reasoningLevels],
          }),
        );
      } else {
        const reasoningLevels = mergeReasoningLevels(
          item.reasoningLevels,
          undefined,
          existing.reasoningLevels,
        );
        const reasoningChanged =
          reasoningLevels.length !== existing.reasoningLevels.length ||
          reasoningLevels.some(
            (level, index) => level !== existing.reasoningLevels[index],
          );
        syncedCatalogModels.push(
          reasoningChanged
            ? catalogService.updateModel(existing.id, {
                capabilitySource: 'synced',
                reasoningLevels: [...reasoningLevels],
              })
            : existing,
        );
      }
    }

    return {
      providerId,
      models: discovered.models,
      syncedCatalogModels,
      configOptionsSupported: discovered.configOptionsSupported,
      modelOptionId: discovered.modelOptionId,
      thoughtLevelOptionId: discovered.thoughtLevelOptionId,
    };
  }

  function readPersistedUsage(
    providerId: string,
    account: AcpAccountRow,
  ): AcpUsageResponse {
    const snapshot = parseUsageSnapshot(account.usage_snapshot_json);
    if (!snapshot) {
      return {
        providerId,
        accountId: account.id,
        status: 'not_fetched',
        message: UNFETCHED_USAGE_MESSAGE,
        fetchedAt: null,
        cached: true,
        groups: [],
      };
    }
    return {
      providerId,
      accountId: account.id,
      status: snapshot.status,
      message: snapshot.message,
      fetchedAt: snapshot.fetchedAt,
      cached: true,
      groups: snapshot.groups,
    };
  }

  async function refreshAccountUsage(
    providerId: string,
    accountId: string,
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<AcpUsageResponse> {
    const providerRow = requireProviderRow(providerId);
    const account = requireAccountRow(providerId, accountId);
    const spec = accountRuntimeSpec(providerRow, account);
    const result = await runAcpUsageQuery({
      spec,
      dataDir,
      redactor,
      timeoutMs: opts?.timeoutMs ?? usageTimeoutMs,
      killGraceMs: options.killGraceMs,
      signal: opts?.signal,
      resolveUsageInvocation: options.resolveUsageInvocation,
    });
    if (opts?.signal?.aborted) {
      throw (
        opts.signal.reason ??
        new DOMException('ACP usage query aborted.', 'AbortError')
      );
    }
    const fetchedAt = clock.toIsoString();
    const snapshot: AcpAccountUsageSnapshot = {
      status: result.status,
      message: result.message,
      groups: result.groups,
      fetchedAt,
    };
    accountStore.updateAccountUsageSnapshot(providerId, accountId, snapshot);
    return {
      providerId,
      accountId,
      status: result.status,
      message: result.message,
      fetchedAt,
      cached: false,
      groups: result.groups,
    };
  }

  function refreshAccountUsageBestEffort(
    providerId: string,
    accountId: string,
  ): Promise<void> {
    const task = (async () => {
      if (shutdownController.signal.aborted) {
        return;
      }
      try {
        const account = accountStore.getAccountRow(providerId, accountId);
        if (
          !account ||
          (account.is_active !== 1 && account.auth_status !== 'logged_in')
        ) {
          return;
        }
        await refreshAccountUsage(providerId, accountId, {
          signal: shutdownController.signal,
        });
      } catch {
        // Best-effort: automatic usage refresh failures never fail the caller.
      }
    })();
    return trackBackgroundUsageRefresh(task);
  }

  async function getAccountUsage(
    providerId: string,
    accountId: string,
    opts?: {
      readonly refresh?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<AcpUsageResponse> {
    requireProviderRow(providerId);
    const account = requireAccountRow(providerId, accountId);
    if (!opts?.refresh) {
      return readPersistedUsage(providerId, account);
    }
    if (account.is_active !== 1 && account.auth_status !== 'logged_in') {
      throw acpConflictError(
        '仅已登录的 AGY 账号可刷新额度；请先完成 OAuth 登录或校验已有凭据目录。',
      );
    }
    return refreshAccountUsage(providerId, accountId, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  }

  async function getUsage(
    providerId: string,
    opts?: {
      readonly refresh?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<AcpUsageResponse> {
    requireProviderRow(providerId);
    const active = accountStore.getActiveAccountRow(providerId);
    if (!active) {
      return {
        providerId,
        status: 'not_logged_in',
        message:
          '当前 ACP 接入点尚未添加 AGY 账号，请先在「设置 → 模型」中添加并登录账号。',
        fetchedAt: null,
        cached: true,
        groups: [],
      };
    }
    if (!opts?.refresh) {
      return readPersistedUsage(providerId, active);
    }
    return refreshAccountUsage(providerId, active.id, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  }

  function refreshActiveAccountUsageIfEligible(): Promise<boolean> {
    if (activeUsageRefreshInFlight) {
      return Promise.resolve(false);
    }
    activeUsageRefreshInFlight = true;
    const task = (async () => {
      try {
        if (shutdownController.signal.aborted) {
          return false;
        }
        const target = accountStore.listEnabledActiveLoggedInAccounts()[0];
        if (!target) {
          return false;
        }
        await refreshAccountUsage(target.providerId, target.account.id, {
          signal: shutdownController.signal,
        });
        return true;
      } catch {
        return false;
      } finally {
        activeUsageRefreshInFlight = false;
      }
    })();
    return trackBackgroundUsageRefresh(task);
  }

  async function shutdown(): Promise<void> {
    shutdownController.abort(new Error('ACP auth service is shutting down.'));
    await Promise.allSettled([
      loginRunner.shutdown(),
      ...Array.from(backgroundUsageRefreshes),
    ]);
  }

  return {
    listProviders: store.listProviders,
    getProviderById: store.getProviderById,
    getRuntimeSpec,
    createProvider: (input: CreateAcpProviderRequest) =>
      store.createProvider(input),
    updateProvider,
    cleanupProviderResources,
    deleteProvider,
    listAccounts,
    addAccount,
    updateAccount,
    activateAccount,
    deleteAccount,
    startAccountLogin,
    completeAccountLogin,
    verifyAccountExisting,
    testAccount,
    logoutAccount,
    startLogin,
    completeLogin,
    verifyExisting,
    logout,
    testProvider,
    refreshModels,
    getUsage,
    getAccountUsage,
    refreshActiveAccountUsageIfEligible,
    markAuthError,
    shutdown,
  };
}

export type AcpAuthService = ReturnType<typeof createAcpAuthService>;
