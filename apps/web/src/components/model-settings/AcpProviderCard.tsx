import {
  CheckCircle2,
  KeyRound,
  LogIn,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type {
  AcpAuthStatus,
  AcpLoginStartResponse,
  AcpProviderSummary,
  AcpTestResponse,
  AcpUsageResponse,
} from '@qiandu/shared';
import { AcpUsagePanel } from './AcpUsagePanel.tsx';

const AUTH_STATUS_META: Readonly<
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
    label: '未登录 (acp_auth_required)',
    className: 'bg-[var(--qiandu-paper)] text-[var(--qiandu-muted)]',
  },
};

interface AcpProviderCardProps {
  readonly controls: React.ReactNode;
  readonly catalog: React.ReactNode;
  readonly accountPool?: React.ReactNode;
  readonly provider: AcpProviderSummary;
  readonly busy: boolean;
  readonly activeLogin?: AcpLoginStartResponse;
  readonly callbackInput: string;
  readonly verifyPath: string;
  readonly testResult?: AcpTestResponse;
  readonly usageReloadToken?: number;
  readonly onUsageRefreshed?: (usage: AcpUsageResponse) => void;
  readonly onChangeCallbackInput: (value: string) => void;
  readonly onChangeVerifyPath: (value: string) => void;
  readonly onStartLogin: () => void;
  readonly onCompleteLogin: () => void;
  readonly onVerifyExisting: () => void;
  readonly onLogout: () => void;
  readonly onTest: () => void;
  readonly onRefreshModels: () => void;
  readonly onEdit: () => void;
  readonly onToggle: () => void;
  readonly onDelete: () => void;
}

export function AcpProviderCard({
  controls,
  catalog,
  accountPool,
  provider,
  busy,
  activeLogin,
  callbackInput,
  verifyPath,
  testResult,
  usageReloadToken = 0,
  onUsageRefreshed,
  onChangeCallbackInput,
  onChangeVerifyPath,
  onStartLogin,
  onCompleteLogin,
  onVerifyExisting,
  onLogout,
  onTest,
  onRefreshModels,
  onEdit,
  onToggle,
  onDelete,
}: AcpProviderCardProps) {
  const authBadge = AUTH_STATUS_META[provider.authStatus];

  return (
    <li className="space-y-2.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-[var(--qiandu-ink)]">
              {provider.displayName}
            </span>
            <span className="rounded bg-[var(--qiandu-paper)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--qiandu-muted)]">
              acp · {provider.driver}
            </span>
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${authBadge.className}`}
            >
              {authBadge.label}
            </span>
            <span className="rounded bg-[var(--qiandu-paper)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--qiandu-muted)]">
              {provider.running ? '进程运行中' : '惰性待机'}
            </span>
            {provider.accountLabel && (
              <span className="font-mono text-[10px] text-[var(--qiandu-ok-text)]">
                {provider.accountLabel}
              </span>
            )}
          </div>
          <p className="font-mono text-[11px] text-[var(--qiandu-muted)]">
            {provider.command} {provider.args.join(' ')} · 并发上限{' '}
            {provider.maxConcurrency} · 凭据 {provider.authHome}
          </p>
          {provider.envKeys.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              <KeyRound
                className="h-3 w-3 text-[var(--qiandu-muted)]"
                aria-hidden="true"
              />
              {provider.envKeys.map((keyName) => (
                <span
                  key={keyName}
                  className="rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--qiandu-ink)]"
                >
                  {keyName}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {controls}
          <button
            type="button"
            disabled={busy}
            onClick={onStartLogin}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            <LogIn className="h-3 w-3" aria-hidden="true" />
            OAuth 登录
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onTest}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            <ShieldCheck className="h-3 w-3" aria-hidden="true" />
            测试连接
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onRefreshModels}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            刷新模型
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onEdit}
            className="rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            编辑
          </button>
          {provider.authStatus !== 'logged_out' && (
            <button
              type="button"
              disabled={busy}
              onClick={onLogout}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] text-[var(--qiandu-warn-text)] hover:bg-[var(--qiandu-warn-bg)] disabled:opacity-50"
            >
              <LogOut className="h-3 w-3" aria-hidden="true" />
              登出
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={onToggle}
            className={`rounded-md px-2 py-1 text-[11px] font-medium disabled:opacity-50 ${
              provider.enabled
                ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] text-[var(--qiandu-muted)]'
            }`}
          >
            {provider.enabled ? '已启用' : '已停用'}
          </button>
          <button
            type="button"
            disabled={busy}
            aria-label={`删除 ACP 接入点 ${provider.displayName}`}
            onClick={onDelete}
            className="rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[var(--qiandu-danger-text)] hover:bg-[var(--qiandu-danger-bg)] disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {catalog}
      {accountPool}
      {!accountPool && provider.authStatus === 'logged_in' && (
        <AcpUsagePanel
          providerId={provider.id}
          reloadToken={usageReloadToken}
          onUsageRefreshed={onUsageRefreshed}
        />
      )}
      {activeLogin?.authUrl && (
        <div className="space-y-2 rounded-md border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-2.5">
          <p className="text-[11px] text-[var(--qiandu-warn-text)]">
            通道 A（无头 OAuth）：请在新窗口打开以下授权链接，完成后粘贴完整回调
            URL 或授权码：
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
              value={callbackInput}
              onChange={(e) => onChangeCallbackInput(e.target.value)}
              placeholder="粘贴 http://127.0.0.1:... 回调 URL 或授权码"
              className="min-w-[220px] flex-1 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1 font-mono text-[11px] text-[var(--qiandu-ink)]"
            />
            <button
              type="button"
              disabled={busy || callbackInput.trim().length === 0}
              onClick={onCompleteLogin}
              className="rounded-md bg-[var(--qiandu-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
            >
              完成登录
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--qiandu-border)] pt-2">
        <span className="text-[11px] text-[var(--qiandu-muted)]">
          通道 B（校验挂载/已有凭据目录）：
        </span>
        <input
          type="text"
          value={verifyPath}
          onChange={(e) => onChangeVerifyPath(e.target.value)}
          placeholder={`留空校验当前目录 (${provider.authHome})`}
          className="min-w-[200px] flex-1 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1 font-mono text-[11px]"
        />
        <button
          type="button"
          disabled={busy}
          onClick={onVerifyExisting}
          className="rounded-md border border-[var(--qiandu-border)] px-2.5 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
        >
          真实 Ping 校验
        </button>
      </div>

      {testResult && (
        <p
          className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] ${
            testResult.ok
              ? 'bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]'
              : 'bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]'
          }`}
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            {testResult.ok ? 'ACP 连通成功' : 'ACP 连通失败'}（
            {testResult.latencyMs}ms · tool_call={testResult.toolCallCount}
            ，已拒绝权限请求 {
              testResult.permissionRequestCount
            }，已拦截方法 {testResult.blockedMethodCount}）：
            {testResult.message}
          </span>
        </p>
      )}
    </li>
  );
}
