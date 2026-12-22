import {
  CheckCircle2,
  KeyRound,
  LogIn,
  LogOut,
  Pencil,
  ShieldCheck,
  Trash2,
  UserCheck,
} from 'lucide-react';
import type {
  AcpAccountSummary,
  AcpAuthStatus,
  AcpLoginStartResponse,
} from '@qiandu/shared';
import { AcpAccountUsageBlock } from './AcpUsagePanel.tsx';

const ACP_ACCOUNT_STATUS_META: Readonly<
  Record<AcpAuthStatus, { readonly label: string; readonly className: string }>
> = {
  logged_in: {
    label: '已登录',
    className: 'bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]',
  },
  logging_in: {
    label: '登录中',
    className: 'bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]',
  },
  expired: {
    label: '登录已过期',
    className: 'bg-[var(--qiandu-danger-bg)] text-[var(--qiandu-danger-text)]',
  },
  logged_out: {
    label: '未登录',
    className: 'bg-[var(--qiandu-paper)] text-[var(--qiandu-muted)]',
  },
};

export function acpAccountDisplayName(
  account: Pick<AcpAccountSummary, 'nickname' | 'accountLabel'>,
): string {
  const nickname = account.nickname?.trim();
  if (nickname) {
    return nickname;
  }
  const label = account.accountLabel?.trim();
  return label && label.length > 0 ? label : '默认账号';
}

function acpActivateHint(
  account: Pick<AcpAccountSummary, 'isActive' | 'authStatus'>,
  busy: boolean,
): string {
  if (account.isActive) {
    return '当前正在使用此账号。';
  }
  switch (account.authStatus) {
    case 'logged_in':
      return busy ? '正在处理其他操作，请稍候。' : '点击将此账号设为当前使用。';
    case 'logging_in':
      return '该账号正在 OAuth 登录中，请先完成当前登录后再设为当前使用。';
    case 'expired':
      return '该账号登录已过期，请先重新完成 OAuth 登录或校验已有凭据目录后再设为当前使用。';
    case 'logged_out':
      return '该账号未登录，请先完成 OAuth 登录或校验已有凭据目录后再设为当前使用。';
  }
}

interface AcpAccountListProps {
  readonly accounts: readonly AcpAccountSummary[];
  readonly busy: boolean;
  readonly loading: boolean;
  readonly loginSessions: Readonly<Record<string, AcpLoginStartResponse>>;
  readonly callbackInputs: Readonly<Record<string, string>>;
  readonly editingId: string | null;
  readonly editNickname: string;
  readonly editAuthHome: string;
  readonly onActivate: (accountId: string) => void;
  readonly onStartLogin: (accountId: string) => void;
  readonly onChangeCallbackInput: (accountId: string, value: string) => void;
  readonly onCompleteLogin: (accountId: string) => void;
  readonly onVerifyExisting: (accountId: string) => void;
  readonly onStartEdit: (account: AcpAccountSummary) => void;
  readonly onChangeEditNickname: (value: string) => void;
  readonly onChangeEditAuthHome: (value: string) => void;
  readonly onSaveEdit: (accountId: string) => void;
  readonly onCancelEdit: () => void;
  readonly onTest: (accountId: string) => void;
  readonly onLogout: (accountId: string) => void;
  readonly onRequestDelete: (account: AcpAccountSummary) => void;
  readonly onAccountChanged?: () => void;
}

export function AcpAccountList({
  accounts,
  busy,
  loading,
  loginSessions,
  callbackInputs,
  editingId,
  editNickname,
  editAuthHome,
  onActivate,
  onStartLogin,
  onChangeCallbackInput,
  onCompleteLogin,
  onVerifyExisting,
  onStartEdit,
  onChangeEditNickname,
  onChangeEditAuthHome,
  onSaveEdit,
  onCancelEdit,
  onTest,
  onLogout,
  onRequestDelete,
  onAccountChanged,
}: AcpAccountListProps) {
  if (loading && accounts.length === 0) {
    return (
      <p className="text-[11px] text-[var(--qiandu-muted)]">
        正在加载 AGY 账号池…
      </p>
    );
  }
  if (accounts.length === 0) {
    return (
      <p className="rounded-md border border-dashed border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-2 text-[11px] text-[var(--qiandu-muted)]">
        暂无 AGY 账号。点击「添加 AGY
        账号」创建独立隔离目录，或挂载已有外部凭据目录。
      </p>
    );
  }
  return (
    <ul aria-label="AGY 账号池列表" className="space-y-2">
      {accounts.map((account) => {
        const displayName = acpAccountDisplayName(account);
        const statusMeta = ACP_ACCOUNT_STATUS_META[account.authStatus];
        const activeLogin = loginSessions[account.id];
        const callbackValue = callbackInputs[account.id] ?? '';
        const isEditing = editingId === account.id;
        const activateHint = acpActivateHint(account, busy);
        const needsActivateHint =
          !account.isActive && account.authStatus !== 'logged_in';
        const activateHintId = `acp-account-activate-hint-${account.id}`;
        return (
          <li
            key={account.id}
            data-account-id={account.id}
            className={`space-y-2 rounded-md border bg-[var(--qiandu-surface)] p-2.5 text-xs ${
              account.isActive
                ? 'border-[var(--qiandu-accent)]'
                : 'border-[var(--qiandu-border)]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-[var(--qiandu-ink)]">
                    {displayName}
                  </span>
                  {account.isActive && (
                    <span className="inline-flex items-center gap-1 rounded bg-[var(--qiandu-ok-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--qiandu-ok-text)]">
                      <UserCheck className="h-3 w-3" aria-hidden="true" />
                      当前使用
                    </span>
                  )}
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${statusMeta.className}`}
                  >
                    {statusMeta.label}
                  </span>
                  <span className="rounded bg-[var(--qiandu-paper)] px-1.5 py-0.5 text-[10px] text-[var(--qiandu-muted)]">
                    {account.isManagedAuthHome
                      ? '受管隔离目录'
                      : '外部挂载目录'}
                  </span>
                </div>
                <p className="flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--qiandu-muted)]">
                  {account.accountLabel && (
                    <span className="font-mono">
                      CLI 标识：{account.accountLabel}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 font-mono">
                    <KeyRound className="h-3 w-3" aria-hidden="true" />
                    {account.authHome}
                  </span>
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={
                  busy || account.isActive || account.authStatus !== 'logged_in'
                }
                title={activateHint}
                aria-label={`设为当前使用 ${displayName}`}
                aria-describedby={
                  needsActivateHint ? activateHintId : undefined
                }
                onClick={() => onActivate(account.id)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1 text-[11px] text-[var(--qiandu-ink)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
              >
                <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                设为当前使用
              </button>
              <button
                type="button"
                disabled={busy}
                aria-label={`OAuth 登录 ${displayName}`}
                onClick={() => onStartLogin(account.id)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
              >
                <LogIn className="h-3 w-3" aria-hidden="true" />
                OAuth 登录
              </button>
              <button
                type="button"
                disabled={busy}
                aria-label={`校验已有目录 ${displayName}`}
                onClick={() => onVerifyExisting(account.id)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
              >
                <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                校验已有目录
              </button>
              <button
                type="button"
                disabled={busy}
                aria-label={`编辑备注 ${displayName}`}
                onClick={() => onStartEdit(account)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
              >
                <Pencil className="h-3 w-3" aria-hidden="true" />
                编辑备注
              </button>
              <button
                type="button"
                disabled={busy}
                aria-label={`测试 AGY 账号 ${displayName}`}
                onClick={() => onTest(account.id)}
                className="rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
              >
                测试
              </button>
              <button
                type="button"
                disabled={busy}
                aria-label={`登出 AGY 账号 ${displayName}`}
                onClick={() => onLogout(account.id)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] text-[var(--qiandu-warn-text)] hover:bg-[var(--qiandu-warn-bg)] disabled:opacity-50"
              >
                <LogOut className="h-3 w-3" aria-hidden="true" />
                登出
              </button>
              <button
                type="button"
                disabled={busy}
                aria-label={`删除 AGY 账号 ${displayName}`}
                onClick={() => onRequestDelete(account)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] text-[var(--qiandu-danger-text)] hover:bg-[var(--qiandu-danger-bg)] disabled:opacity-50"
              >
                <Trash2 className="h-3 w-3" aria-hidden="true" />
                删除
              </button>
            </div>

            {needsActivateHint && (
              <p
                id={activateHintId}
                data-activate-hint={account.id}
                className="text-[11px] text-[var(--qiandu-muted)]"
              >
                {activateHint}
              </p>
            )}

            <AcpAccountUsageBlock
              key={`${account.id}:${account.usageUpdatedAt ?? 'none'}:${account.usageSnapshot?.fetchedAt ?? 'none'}`}
              providerId={account.providerId}
              account={account}
              displayName={displayName}
              onAccountChanged={onAccountChanged}
            />

            {isEditing && (
              <div className="space-y-2 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2">
                <label className="block space-y-1 text-[11px]">
                  <span className="text-[var(--qiandu-muted)]">账号备注名</span>
                  <input
                    type="text"
                    value={editNickname}
                    onChange={(e) => onChangeEditNickname(e.target.value)}
                    placeholder="例如：主号 / 备用号"
                    className="w-full rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[11px]"
                  />
                </label>
                <label className="block space-y-1 text-[11px]">
                  <span className="text-[var(--qiandu-muted)]">
                    凭据目录（留空保持当前目录；填写外部挂载目录可切换）
                  </span>
                  <input
                    type="text"
                    value={editAuthHome}
                    onChange={(e) => onChangeEditAuthHome(e.target.value)}
                    placeholder={account.authHome}
                    className="w-full rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 font-mono text-[11px]"
                  />
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSaveEdit(account.id)}
                    className="rounded-md bg-[var(--qiandu-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={onCancelEdit}
                    className="rounded-md border border-[var(--qiandu-border)] px-2.5 py-1 text-[11px] disabled:opacity-50"
                  >
                    取消
                  </button>
                </div>
              </div>
            )}

            {activeLogin?.authUrl && (
              <div className="space-y-2 rounded-md border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-2">
                <p className="text-[11px] text-[var(--qiandu-warn-text)]">
                  通道 A（无头
                  OAuth）：请在新窗口打开以下授权链接，完成后粘贴完整回调 URL
                  或授权码：
                </p>
                <a
                  href={activeLogin.authUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="block break-all font-mono text-[11px] text-[var(--qiandu-accent)] underline"
                >
                  {activeLogin.authUrl}
                </a>
                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    aria-label={`账号登录回调或授权码 ${displayName}`}
                    value={callbackValue}
                    onChange={(e) =>
                      onChangeCallbackInput(account.id, e.target.value)
                    }
                    placeholder="粘贴 http://127.0.0.1:... 回调 URL 或授权码"
                    className="min-w-[200px] flex-1 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1 font-mono text-[11px]"
                  />
                  <button
                    type="button"
                    disabled={busy || callbackValue.trim().length === 0}
                    onClick={() => onCompleteLogin(account.id)}
                    className="rounded-md bg-[var(--qiandu-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
                  >
                    完成登录
                  </button>
                </div>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
