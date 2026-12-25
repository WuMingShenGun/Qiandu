import * as Dialog from '@radix-ui/react-dialog';
import { Plus, RefreshCw, Users } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  AcpAccountSummary,
  AcpLoginStartResponse,
  AcpProviderSummary,
  UpdateAcpAccountRequest,
} from '@qiandu/shared';
import { acpClient } from '../../lib/acp-client.ts';
import { AcpAccountList, acpAccountDisplayName } from './AcpAccountList.tsx';
import { AcpAddAccountForm } from './AcpAddAccountForm.tsx';

interface AcpAccountPoolSectionProps {
  readonly provider: AcpProviderSummary;
  readonly busy: boolean;
  readonly reloadToken: number;
  readonly onBusyChange: (action: string | null) => void;
  readonly onNotice: (message: string | null) => void;
  readonly onError: (message: string | null) => void;
  readonly onReloadProvider: () => void;
}

export function AcpAccountPoolSection({
  provider,
  busy,
  reloadToken,
  onBusyChange,
  onNotice,
  onError,
  onReloadProvider,
}: AcpAccountPoolSectionProps) {
  const [accounts, setAccounts] = useState<readonly AcpAccountSummary[]>([]);
  const [loadingAccounts, setLoadingAccounts] = useState(true);
  const [localReload, setLocalReload] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  const [addNickname, setAddNickname] = useState('');
  const [addAuthHome, setAddAuthHome] = useState('');
  const [loginSessions, setLoginSessions] = useState<
    Record<string, AcpLoginStartResponse>
  >({});
  const [callbackInputs, setCallbackInputs] = useState<Record<string, string>>(
    {},
  );
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [editingAuthHomeId, setEditingAuthHomeId] = useState<string | null>(
    null,
  );
  const [editAuthHome, setEditAuthHome] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<AcpAccountSummary | null>(
    null,
  );

  useEffect(() => {
    const controller = new AbortController();
    void acpClient.listAccounts(provider.id, controller.signal).then(
      (res) => {
        if (controller.signal.aborted) {
          return;
        }
        setAccounts(res.accounts);
        setLoadingAccounts(false);
      },
      (err: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setLoadingAccounts(false);
        onError(err instanceof Error ? err.message : '加载 AGY 账号池失败。');
      },
    );
    return () => controller.abort();
  }, [provider.id, reloadToken, localReload, onError]);

  const refreshAccounts = () => {
    setLoadingAccounts(true);
    setLocalReload((n) => n + 1);
    onReloadProvider();
  };

  const clearLoginSession = (accountId: string) => {
    setLoginSessions((prev) => {
      if (!(accountId in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
    setCallbackInputs((prev) => {
      if (!(accountId in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
  };

  const runAction = useCallback(
    async (key: string, fn: () => Promise<void>, fallbackError: string) => {
      onBusyChange(key);
      onError(null);
      onNotice(null);
      try {
        await fn();
      } catch (err) {
        onError(err instanceof Error ? err.message : fallbackError);
      } finally {
        onBusyChange(null);
      }
    },
    [onBusyChange, onError, onNotice],
  );

  const nameFor = (accountId: string): string => {
    const account = accounts.find((item) => item.id === accountId);
    return account ? acpAccountDisplayName(account) : accountId;
  };

  const handleAdd = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nickname = addNickname.trim();
    const authHome = addAuthHome.trim();
    await runAction(
      'acp-account-add',
      async () => {
        const res = await acpClient.addAccount(provider.id, {
          ...(nickname ? { nickname } : {}),
          ...(authHome ? { authHome } : {}),
        });
        setAddOpen(false);
        setAddNickname('');
        setAddAuthHome('');
        onNotice(
          `已添加 AGY 账号「${acpAccountDisplayName(res.account)}」（${
            authHome ? '挂载外部目录' : '独立受管隔离目录'
          }）。`,
        );
        refreshAccounts();
      },
      '添加 AGY 账号失败。',
    );
  };

  const handleActivate = (accountId: string) =>
    void runAction(
      `acp-account-activate:${accountId}`,
      async () => {
        const res = await acpClient.activateAccount(provider.id, accountId);
        onNotice(
          `已切换当前使用账号为「${acpAccountDisplayName(res.account)}」；若 AGY 进程正在运行，将按新凭据目录重启。`,
        );
        refreshAccounts();
      },
      '切换 AGY 账号失败。',
    );

  const handleStartLogin = (accountId: string) =>
    void runAction(
      `acp-account-login:${accountId}`,
      async () => {
        const res = await acpClient.startAccountLogin(provider.id, accountId);
        if (res.authUrl) {
          setLoginSessions((prev) => ({ ...prev, [accountId]: res }));
          onNotice(
            '已生成 OAuth 授权链接，请打开链接完成后粘贴回调 URL 或授权码。',
          );
        } else {
          clearLoginSession(accountId);
          onNotice(res.message);
        }
        refreshAccounts();
      },
      '启动 AGY 账号 OAuth 登录失败。',
    );

  const handleCompleteLogin = (accountId: string) =>
    void runAction(
      `acp-account-complete:${accountId}`,
      async () => {
        const raw = (callbackInputs[accountId] ?? '').trim();
        const isUrl = /^https?:\/\//i.test(raw);
        const res = await acpClient.completeAccountLogin(
          provider.id,
          accountId,
          {
            sessionId: loginSessions[accountId]?.sessionId,
            ...(isUrl ? { callbackUrl: raw } : { code: raw }),
          },
        );
        if (res.ok) {
          clearLoginSession(accountId);
          onNotice(res.message);
        } else {
          onError(res.message);
        }
        refreshAccounts();
      },
      '提交 AGY 账号登录回调失败。',
    );

  const handleVerifyExisting = (accountId: string) =>
    void runAction(
      `acp-account-verify:${accountId}`,
      async () => {
        const res = await acpClient.verifyAccountExisting(
          provider.id,
          accountId,
        );
        if (res.ok) {
          onNotice(
            `账号「${nameFor(accountId)}」凭据校验通过（${res.latencyMs}ms）：${res.message}`,
          );
        } else {
          onError(
            `账号「${nameFor(accountId)}」凭据校验未通过：${res.message}`,
          );
        }
        refreshAccounts();
      },
      '校验 AGY 账号目录失败。',
    );

  const handleTest = (accountId: string) =>
    void runAction(
      `acp-account-test:${accountId}`,
      async () => {
        const res = await acpClient.testAccount(provider.id, accountId);
        if (res.ok) {
          onNotice(
            `账号「${nameFor(accountId)}」连通测试通过（${res.latencyMs}ms）：${res.message}`,
          );
        } else {
          onError(`账号「${nameFor(accountId)}」连通测试失败：${res.message}`);
        }
        refreshAccounts();
      },
      '测试 AGY 账号失败。',
    );

  const handleLogout = (accountId: string) =>
    void runAction(
      `acp-account-logout:${accountId}`,
      async () => {
        const res = await acpClient.logoutAccount(provider.id, accountId);
        clearLoginSession(accountId);
        onNotice(res.message);
        refreshAccounts();
      },
      '登出 AGY 账号失败。',
    );

  const handleDeleteConfirm = () => {
    const target = deleteTarget;
    if (!target) {
      return;
    }
    void runAction(
      `acp-account-delete:${target.id}`,
      async () => {
        const res = await acpClient.deleteAccount(provider.id, target.id);
        setDeleteTarget(null);
        clearLoginSession(target.id);
        if (renamingId === target.id) {
          setRenamingId(null);
        }
        if (editingAuthHomeId === target.id) {
          setEditingAuthHomeId(null);
        }
        onNotice(res.message);
        refreshAccounts();
      },
      '删除 AGY 账号失败。',
    );
  };

  const handleStartRename = (account: AcpAccountSummary) => {
    setEditingAuthHomeId(null);
    setRenamingId(account.id);
    setRenameValue(account.nickname ?? '');
  };

  const handleSaveRename = (accountId: string) => {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) {
      return;
    }
    const trimmedNickname = renameValue.trim();
    const payload: UpdateAcpAccountRequest = {
      nickname: trimmedNickname ? trimmedNickname : null,
    };
    void runAction(
      `acp-account-rename:${accountId}`,
      async () => {
        const res = await acpClient.updateAccount(
          provider.id,
          accountId,
          payload,
        );
        setRenamingId(null);
        onNotice(
          `已更新 AGY 账号名称为「${acpAccountDisplayName(res.account)}」。`,
        );
        refreshAccounts();
      },
      '更新 AGY 账号名称失败。',
    );
  };

  const handleStartEditAuthHome = (account: AcpAccountSummary) => {
    setRenamingId(null);
    setEditingAuthHomeId(account.id);
    setEditAuthHome(account.isManagedAuthHome ? '' : account.authHome);
  };

  const handleSaveAuthHome = (accountId: string) => {
    const account = accounts.find((item) => item.id === accountId);
    if (!account) {
      return;
    }
    const trimmedAuthHome = editAuthHome.trim();
    if (!trimmedAuthHome) {
      setEditingAuthHomeId(null);
      return;
    }
    const payload: UpdateAcpAccountRequest = {
      authHome: trimmedAuthHome,
    };
    void runAction(
      `acp-account-auth-home:${accountId}`,
      async () => {
        const res = await acpClient.updateAccount(
          provider.id,
          accountId,
          payload,
        );
        setEditingAuthHomeId(null);
        onNotice(
          `已更新 AGY 账号「${acpAccountDisplayName(res.account)}」的凭据目录。`,
        );
        refreshAccounts();
      },
      '更新 AGY 账号凭据目录失败。',
    );
  };

  return (
    <section
      aria-label="AGY 账号池"
      className="space-y-2 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h4 className="flex items-center gap-1.5 text-xs font-medium text-[var(--qiandu-ink)]">
            <Users
              className="h-3.5 w-3.5 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
            AGY 账号池
          </h4>
          <p className="text-[11px] text-[var(--qiandu-muted)]">
            单逻辑接入点下管理多个彼此隔离的凭据目录；触发额度耗尽或 429
            时不会自动切换，请在下方手动「设为当前使用」。
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setAddOpen((open) => !open);
              onError(null);
              onNotice(null);
            }}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            添加 AGY 账号
          </button>
          <button
            type="button"
            disabled={busy || loadingAccounts}
            aria-label="刷新 AGY 账号池"
            onClick={() => refreshAccounts()}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3 w-3 ${loadingAccounts ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            刷新
          </button>
        </div>
      </div>

      {addOpen && (
        <AcpAddAccountForm
          busy={busy}
          nickname={addNickname}
          authHome={addAuthHome}
          onChangeNickname={setAddNickname}
          onChangeAuthHome={setAddAuthHome}
          onSubmit={(e) => void handleAdd(e)}
          onCancel={() => {
            setAddOpen(false);
            setAddNickname('');
            setAddAuthHome('');
          }}
        />
      )}

      <AcpAccountList
        accounts={accounts}
        busy={busy}
        loading={loadingAccounts}
        loginSessions={loginSessions}
        callbackInputs={callbackInputs}
        renamingId={renamingId}
        renameValue={renameValue}
        editingAuthHomeId={editingAuthHomeId}
        editAuthHome={editAuthHome}
        onActivate={handleActivate}
        onStartLogin={handleStartLogin}
        onChangeCallbackInput={(accountId, value) =>
          setCallbackInputs((prev) => ({ ...prev, [accountId]: value }))
        }
        onCompleteLogin={handleCompleteLogin}
        onVerifyExisting={handleVerifyExisting}
        onStartRename={handleStartRename}
        onChangeRenameValue={setRenameValue}
        onSaveRename={handleSaveRename}
        onCancelRename={() => setRenamingId(null)}
        onStartEditAuthHome={handleStartEditAuthHome}
        onChangeEditAuthHome={setEditAuthHome}
        onSaveAuthHome={handleSaveAuthHome}
        onCancelEditAuthHome={() => setEditingAuthHomeId(null)}
        onTest={handleTest}
        onLogout={handleLogout}
        onRequestDelete={(account) => setDeleteTarget(account)}
        onAccountChanged={onReloadProvider}
      />

      <Dialog.Root
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-50 bg-black/30" />
          <Dialog.Content className="qiandu-dialog-panel fixed left-1/2 top-1/2 z-50 w-[min(420px,92vw)] -translate-x-1/2 -translate-y-1/2 space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-4 text-xs shadow-[var(--qiandu-shadow)]">
            <Dialog.Title className="text-sm font-medium text-[var(--qiandu-ink)]">
              删除 AGY 账号
            </Dialog.Title>
            <Dialog.Description className="text-[11px] leading-relaxed text-[var(--qiandu-muted)]">
              {deleteTarget
                ? `确定删除 AGY 账号「${acpAccountDisplayName(deleteTarget)}」吗？将取消其登录会话并清理受管凭据目录（外部挂载目录不会被删除）；若删除的是当前使用账号，将自动回退到下一个已登录账号。`
                : ''}
            </Dialog.Description>
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={busy}
                  className="rounded-md border border-[var(--qiandu-border)] px-2.5 py-1 text-[11px] disabled:opacity-50"
                >
                  取消
                </button>
              </Dialog.Close>
              <button
                type="button"
                disabled={busy}
                onClick={handleDeleteConfirm}
                className="rounded-md bg-[var(--qiandu-danger-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--qiandu-danger-text)] disabled:opacity-50"
              >
                确认删除
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
