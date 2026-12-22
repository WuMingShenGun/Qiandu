import type { DatabaseSync } from 'node:sqlite';
import type {
  AcpAccountUsageSnapshot,
  AcpAuthStatus,
  Clock,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';

export interface AcpAccountRow {
  readonly id: string;
  readonly provider_id: string;
  readonly nickname: string | null;
  readonly account_label: string | null;
  readonly auth_home: string;
  readonly auth_status: AcpAuthStatus;
  readonly is_active: number;
  readonly usage_snapshot_json: string | null;
  readonly usage_updated_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface AcpAccountStoreOptions {
  readonly db: DatabaseSync;
  readonly dataDir: DataDirLayout;
  readonly clock: Clock;
}

const ACCOUNT_COLUMNS = `
  id, provider_id, nickname, account_label, auth_home, auth_status,
  is_active, usage_snapshot_json, usage_updated_at, created_at, updated_at
`;

export function createAcpAccountStore(options: AcpAccountStoreOptions) {
  const { db, dataDir, clock } = options;

  function listAccountRows(providerId: string): AcpAccountRow[] {
    return db
      .prepare(
        `SELECT ${ACCOUNT_COLUMNS} FROM acp_provider_accounts
         WHERE provider_id = ? ORDER BY rowid ASC`,
      )
      .all(providerId) as unknown as AcpAccountRow[];
  }

  function getAccountRow(
    providerId: string,
    accountId: string,
  ): AcpAccountRow | null {
    const row = db
      .prepare(
        `SELECT ${ACCOUNT_COLUMNS} FROM acp_provider_accounts
         WHERE provider_id = ? AND id = ?`,
      )
      .get(providerId, accountId) as AcpAccountRow | undefined;
    return row ?? null;
  }

  function getActiveAccountRow(providerId: string): AcpAccountRow | null {
    const row = db
      .prepare(
        `SELECT ${ACCOUNT_COLUMNS} FROM acp_provider_accounts
         WHERE provider_id = ? AND is_active = 1 LIMIT 1`,
      )
      .get(providerId) as AcpAccountRow | undefined;
    return row ?? null;
  }

  function readProviderAuthStatus(providerId: string): AcpAuthStatus {
    const row = db
      .prepare(
        'SELECT auth_status FROM acp_provider_configs WHERE provider_id = ?',
      )
      .get(providerId) as { readonly auth_status: AcpAuthStatus } | undefined;
    return row?.auth_status ?? 'logged_out';
  }

  function syncProviderConfig(
    providerId: string,
    account: Pick<AcpAccountRow, 'auth_home' | 'auth_status' | 'account_label'>,
    nowIso: string,
  ): void {
    db.prepare(
      `UPDATE acp_provider_configs
       SET auth_home = ?, auth_status = ?, account_label = ?, updated_at = ?
       WHERE provider_id = ?`,
    ).run(
      account.auth_home,
      account.auth_status,
      account.account_label,
      nowIso,
      providerId,
    );
  }

  function insertAccount(
    input: {
      readonly id: string;
      readonly providerId: string;
      readonly nickname: string | null;
      readonly accountLabel: string | null;
      readonly authHome: string;
      readonly authStatus: AcpAuthStatus;
    },
    assertPrecondition?: () => void,
  ): AcpAccountRow {
    return withImmediateTransaction(db, () => {
      assertPrecondition?.();
      const nowIso = clock.toIsoString();
      const hasActive = db
        .prepare(
          'SELECT 1 FROM acp_provider_accounts WHERE provider_id = ? AND is_active = 1 LIMIT 1',
        )
        .get(input.providerId);
      const active = hasActive ? 0 : 1;
      db.prepare(
        `INSERT INTO acp_provider_accounts (
           id, provider_id, nickname, account_label, auth_home, auth_status,
           is_active, usage_snapshot_json, usage_updated_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      ).run(
        input.id,
        input.providerId,
        input.nickname,
        input.accountLabel,
        input.authHome,
        input.authStatus,
        active,
        nowIso,
        nowIso,
      );
      const created: AcpAccountRow = {
        id: input.id,
        provider_id: input.providerId,
        nickname: input.nickname,
        account_label: input.accountLabel,
        auth_home: input.authHome,
        auth_status: input.authStatus,
        is_active: active,
        usage_snapshot_json: null,
        usage_updated_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      if (active === 1) {
        syncProviderConfig(input.providerId, created, nowIso);
      }
      return created;
    });
  }

  function updateAccountRow(
    input: {
      readonly providerId: string;
      readonly accountId: string;
      readonly nickname: string | null;
      readonly authHome: string;
      readonly authHomeChanged: boolean;
    },
    assertPrecondition?: () => void,
  ): AcpAccountRow | null {
    return withImmediateTransaction(db, () => {
      const existing = getAccountRow(input.providerId, input.accountId);
      if (!existing) {
        return null;
      }
      assertPrecondition?.();
      const nowIso = clock.toIsoString();
      if (input.authHomeChanged) {
        db.prepare(
          `UPDATE acp_provider_accounts
           SET nickname = ?, auth_home = ?, usage_snapshot_json = NULL,
               usage_updated_at = NULL, updated_at = ?
           WHERE provider_id = ? AND id = ?`,
        ).run(
          input.nickname,
          input.authHome,
          nowIso,
          input.providerId,
          input.accountId,
        );
      } else {
        db.prepare(
          `UPDATE acp_provider_accounts
           SET nickname = ?, auth_home = ?, updated_at = ?
           WHERE provider_id = ? AND id = ?`,
        ).run(
          input.nickname,
          input.authHome,
          nowIso,
          input.providerId,
          input.accountId,
        );
      }
      const updated: AcpAccountRow = {
        ...existing,
        nickname: input.nickname,
        auth_home: input.authHome,
        usage_snapshot_json: input.authHomeChanged
          ? null
          : existing.usage_snapshot_json,
        usage_updated_at: input.authHomeChanged
          ? null
          : existing.usage_updated_at,
        updated_at: nowIso,
      };
      if (existing.is_active === 1 && input.authHomeChanged) {
        syncProviderConfig(input.providerId, updated, nowIso);
      }
      return updated;
    });
  }

  function setAccountAuthStatus(
    providerId: string,
    accountId: string,
    status: AcpAuthStatus,
    accountLabel?: string | null,
  ): AcpAccountRow | null {
    return withImmediateTransaction(db, () => {
      const existing = getAccountRow(providerId, accountId);
      if (!existing) {
        return null;
      }
      const nowIso = clock.toIsoString();
      const nextLabel =
        accountLabel !== undefined ? accountLabel : existing.account_label;
      db.prepare(
        `UPDATE acp_provider_accounts
         SET auth_status = ?, account_label = ?, updated_at = ?
         WHERE provider_id = ? AND id = ?`,
      ).run(status, nextLabel, nowIso, providerId, accountId);
      const updated: AcpAccountRow = {
        ...existing,
        auth_status: status,
        account_label: nextLabel,
        updated_at: nowIso,
      };
      if (existing.is_active === 1) {
        db.prepare(
          `UPDATE acp_provider_configs
           SET auth_status = ?, account_label = ?, updated_at = ?
           WHERE provider_id = ?`,
        ).run(status, nextLabel, nowIso, providerId);
      }
      return updated;
    });
  }

  function activateAccountRow(
    providerId: string,
    accountId: string,
    assertPrecondition?: (target: AcpAccountRow) => void,
  ): { readonly account: AcpAccountRow; readonly changed: boolean } | null {
    return withImmediateTransaction(db, () => {
      const target = getAccountRow(providerId, accountId);
      if (!target) {
        return null;
      }
      assertPrecondition?.(target);
      const nowIso = clock.toIsoString();
      if (target.is_active === 1) {
        syncProviderConfig(providerId, target, nowIso);
        return { account: target, changed: false };
      }
      db.prepare(
        `UPDATE acp_provider_accounts
         SET is_active = 0, updated_at = ?
         WHERE provider_id = ? AND is_active = 1`,
      ).run(nowIso, providerId);
      db.prepare(
        `UPDATE acp_provider_accounts
         SET is_active = 1, updated_at = ?
         WHERE provider_id = ? AND id = ?`,
      ).run(nowIso, providerId, accountId);
      const updated: AcpAccountRow = {
        ...target,
        is_active: 1,
        updated_at: nowIso,
      };
      syncProviderConfig(providerId, updated, nowIso);
      return { account: updated, changed: true };
    });
  }

  function updateAccountUsageSnapshot(
    providerId: string,
    accountId: string,
    snapshot: AcpAccountUsageSnapshot,
    options?: { readonly markExpiredOnNotLoggedIn?: boolean },
  ): AcpAccountRow | null {
    return withImmediateTransaction(db, () => {
      const existing = getAccountRow(providerId, accountId);
      if (!existing) {
        return null;
      }
      const nowIso = clock.toIsoString();
      const snapshotJson = JSON.stringify(snapshot);
      const updatedAt = snapshot.fetchedAt;
      const shouldExpire =
        options?.markExpiredOnNotLoggedIn === true &&
        (existing.auth_status === 'logged_in' ||
          existing.auth_status === 'expired');
      const nextStatus: AcpAuthStatus = shouldExpire
        ? 'expired'
        : existing.auth_status;
      db.prepare(
        `UPDATE acp_provider_accounts
         SET usage_snapshot_json = ?, usage_updated_at = ?, auth_status = ?,
             updated_at = ?
         WHERE provider_id = ? AND id = ?`,
      ).run(snapshotJson, updatedAt, nextStatus, nowIso, providerId, accountId);
      if (shouldExpire && existing.is_active === 1) {
        db.prepare(
          `UPDATE acp_provider_configs
           SET auth_status = ?, updated_at = ?
           WHERE provider_id = ?`,
        ).run('expired', nowIso, providerId);
      }
      return {
        ...existing,
        auth_status: nextStatus,
        usage_snapshot_json: snapshotJson,
        usage_updated_at: updatedAt,
        updated_at: nowIso,
      };
    });
  }

  function listEnabledActiveLoggedInAccounts(): readonly {
    readonly providerId: string;
    readonly account: AcpAccountRow;
  }[] {
    const rows = db
      .prepare(
        `SELECT a.id, a.provider_id, a.nickname, a.account_label, a.auth_home,
                a.auth_status, a.is_active, a.usage_snapshot_json,
                a.usage_updated_at, a.created_at, a.updated_at
         FROM acp_provider_accounts a
         JOIN acp_provider_configs c ON c.provider_id = a.provider_id
         JOIN model_providers p ON p.id = a.provider_id
         WHERE p.kind = 'acp'
           AND p.enabled = 1
           AND c.driver = 'agy'
           AND a.is_active = 1
           AND a.auth_status = 'logged_in'
         ORDER BY p.sort_order ASC, a.id ASC`,
      )
      .all() as unknown as AcpAccountRow[];
    return rows.map((account) => ({
      providerId: account.provider_id,
      account,
    }));
  }

  function deleteAccountRow(
    providerId: string,
    accountId: string,
  ): {
    readonly deleted: AcpAccountRow;
    readonly activeAccountId: string | null;
    readonly providerAuthStatus: AcpAuthStatus;
  } | null {
    return withImmediateTransaction(db, () => {
      const target = getAccountRow(providerId, accountId);
      if (!target) {
        return null;
      }
      const nowIso = clock.toIsoString();
      const others = listAccountRows(providerId).filter(
        (row) => row.id !== accountId,
      );
      db.prepare(
        'DELETE FROM acp_provider_accounts WHERE provider_id = ? AND id = ?',
      ).run(providerId, accountId);
      let activeAccountId: string | null;
      if (target.is_active === 1) {
        const fallback = others.find((row) => row.auth_status === 'logged_in');
        if (fallback) {
          db.prepare(
            `UPDATE acp_provider_accounts
             SET is_active = 1, updated_at = ?
             WHERE provider_id = ? AND id = ?`,
          ).run(nowIso, providerId, fallback.id);
          const activated: AcpAccountRow = {
            ...fallback,
            is_active: 1,
            updated_at: nowIso,
          };
          syncProviderConfig(providerId, activated, nowIso);
          activeAccountId = fallback.id;
        } else if (others[0]) {
          const nextActive = others[0];
          db.prepare(
            `UPDATE acp_provider_accounts
             SET is_active = 1, updated_at = ?
             WHERE provider_id = ? AND id = ?`,
          ).run(nowIso, providerId, nextActive.id);
          syncProviderConfig(providerId, nextActive, nowIso);
          activeAccountId = nextActive.id;
        } else {
          const defaultAuthHome = dataDir.resolveRelative(
            'secrets',
            'acp',
            providerId,
          ).relativePath;
          db.prepare(
            `UPDATE acp_provider_configs
             SET auth_home = ?, auth_status = 'logged_out', account_label = NULL, updated_at = ?
             WHERE provider_id = ?`,
          ).run(defaultAuthHome, nowIso, providerId);
          activeAccountId = null;
        }
      } else {
        activeAccountId = getActiveAccountRow(providerId)?.id ?? null;
      }
      return {
        deleted: target,
        activeAccountId,
        providerAuthStatus: readProviderAuthStatus(providerId),
      };
    });
  }

  function logoutAccountRow(
    providerId: string,
    accountId: string,
  ): {
    readonly account: AcpAccountRow;
    readonly activeAccountId: string | null;
    readonly providerAuthStatus: AcpAuthStatus;
    readonly activatedFallback: boolean;
  } | null {
    return withImmediateTransaction(db, () => {
      const target = getAccountRow(providerId, accountId);
      if (!target) {
        return null;
      }
      const nowIso = clock.toIsoString();
      db.prepare(
        `UPDATE acp_provider_accounts
         SET auth_status = 'logged_out', account_label = NULL,
             usage_snapshot_json = NULL, usage_updated_at = NULL,
             updated_at = ?
         WHERE provider_id = ? AND id = ?`,
      ).run(nowIso, providerId, accountId);
      const loggedOut: AcpAccountRow = {
        ...target,
        auth_status: 'logged_out',
        account_label: null,
        usage_snapshot_json: null,
        usage_updated_at: null,
        updated_at: nowIso,
      };
      let activeAccountId: string | null;
      let activatedFallback = false;
      if (target.is_active === 1) {
        const others = listAccountRows(providerId).filter(
          (row) => row.id !== accountId,
        );
        const fallback =
          others.find((row) => row.auth_status === 'logged_in') ?? null;
        if (fallback) {
          db.prepare(
            `UPDATE acp_provider_accounts
             SET is_active = 0, updated_at = ?
             WHERE provider_id = ? AND id = ?`,
          ).run(nowIso, providerId, accountId);
          db.prepare(
            `UPDATE acp_provider_accounts
             SET is_active = 1, updated_at = ?
             WHERE provider_id = ? AND id = ?`,
          ).run(nowIso, providerId, fallback.id);
          const activated: AcpAccountRow = {
            ...fallback,
            is_active: 1,
            updated_at: nowIso,
          };
          syncProviderConfig(providerId, activated, nowIso);
          activeAccountId = fallback.id;
          activatedFallback = true;
        } else {
          db.prepare(
            `UPDATE acp_provider_configs
             SET auth_status = 'logged_out', account_label = NULL, updated_at = ?
             WHERE provider_id = ?`,
          ).run(nowIso, providerId);
          activeAccountId = accountId;
        }
      } else {
        activeAccountId = getActiveAccountRow(providerId)?.id ?? null;
      }
      return {
        account: loggedOut,
        activeAccountId,
        providerAuthStatus: readProviderAuthStatus(providerId),
        activatedFallback,
      };
    });
  }

  return {
    listAccountRows,
    getAccountRow,
    getActiveAccountRow,
    insertAccount,
    updateAccountRow,
    setAccountAuthStatus,
    activateAccountRow,
    deleteAccountRow,
    logoutAccountRow,
    updateAccountUsageSnapshot,
    listEnabledActiveLoggedInAccounts,
  };
}
