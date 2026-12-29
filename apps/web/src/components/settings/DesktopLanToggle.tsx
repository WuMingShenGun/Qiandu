import { AlertCircle, Loader2, ShieldCheck, Wifi, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { UseHostLanStatusResult } from './useHostLanStatus.ts';

interface DesktopLanToggleProps {
  readonly variant: 'banner' | 'card';
  readonly hostLan: UseHostLanStatusResult;
}

export function DesktopLanToggle({ variant, hostLan }: DesktopLanToggleProps) {
  const { state, busy, error } = hostLan;
  const [showSetupForm, setShowSetupForm] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  if (!state?.supported) {
    return null;
  }

  const handleEnableClick = () => {
    setFormError(null);
    if (state.requiresPasswordSetup) {
      setShowSetupForm(true);
      return;
    }
    void hostLan.enable();
  };

  const handleSetupSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    if (password.length < 8) {
      setFormError('局域网访问密码至少需要 8 位字符。');
      return;
    }
    if (password !== confirmPassword) {
      setFormError('两次输入的密码不一致。');
      return;
    }
    void hostLan.enable(password).then((accepted) => {
      if (accepted) {
        setShowSetupForm(false);
        setPassword('');
        setConfirmPassword('');
      }
    });
  };

  const visibleError = formError ?? error ?? state.lastError;
  const containerClass =
    variant === 'banner'
      ? 'mb-4 space-y-2.5 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-xs text-[var(--qiandu-warn-text)]'
      : 'space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs';

  return (
    <section className={containerClass} aria-label="局域网扫码访问设置">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          {state.enabled ? (
            <ShieldCheck
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
          ) : (
            <Wifi className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <div className="space-y-0.5">
            <h3
              className={
                variant === 'card'
                  ? 'text-sm font-medium text-[var(--qiandu-ink)]'
                  : 'font-medium'
              }
            >
              {state.restarting
                ? '正在重启本地服务切换监听模式…'
                : state.enabled
                  ? '局域网扫码访问已开启（单人密码保护）'
                  : '局域网扫码访问未开启（仅限本机回环）'}
            </h3>
            <p className="opacity-90">
              {state.enabled
                ? '本机桌面窗口保持免密直入；同局域网其他未配对设备需输入访问密码。关闭后仍保留已有密码。'
                : state.requiresPasswordSetup
                  ? '开启后将自动重启本地服务至全网卡监听并启用单人密码保护。首次开启需设置至少 8 位访问密码。'
                  : '将复用已保存的单人访问密码，点击即可自动重启本地服务并开启手机扫码连接。'}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {state.restarting ? (
            <span
              role="status"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-medium text-[var(--qiandu-muted)]"
            >
              <Loader2
                className="h-3.5 w-3.5 animate-spin"
                aria-hidden="true"
              />
              重启中…
            </span>
          ) : state.enabled ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void hostLan.disable()}
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
            >
              关闭局域网访问
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={handleEnableClick}
              className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-1.5 font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
            >
              开启局域网扫码访问
            </button>
          )}
        </div>
      </div>

      {!state.enabled && !state.restarting && showSetupForm && (
        <form
          onSubmit={handleSetupSubmit}
          className="space-y-2.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-[var(--qiandu-ink)]"
        >
          <p className="text-[11px] text-[var(--qiandu-muted)]">
            提示：首次开启后，请在 Windows
            防火墙弹窗中勾选「专用网络」并点击「允许访问」。
          </p>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--qiandu-muted)]">
                局域网访问密码（至少 8 位）
              </span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.currentTarget.value)}
                required
                minLength={8}
                autoComplete="new-password"
                className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--qiandu-muted)]">
                确认访问密码
              </span>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.currentTarget.value)}
                required
                minLength={8}
                autoComplete="new-password"
                className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setShowSetupForm(false);
                setFormError(null);
              }}
              className="rounded-lg border border-[var(--qiandu-border)] px-3 py-1 font-medium text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-1 font-medium text-[var(--qiandu-contrast)] hover:opacity-90 disabled:opacity-50"
            >
              保存密码并重启开启
            </button>
          </div>
        </form>
      )}

      {visibleError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-surface)] px-2.5 py-2 text-[var(--qiandu-warn-text)]"
        >
          <span className="flex items-start gap-1.5">
            <AlertCircle
              className="mt-0.5 h-3.5 w-3.5 shrink-0"
              aria-hidden="true"
            />
            <span>{visibleError}</span>
          </span>
          {!formError && state.lastError && (
            <button
              type="button"
              aria-label="关闭局域网错误提示"
              onClick={() => void hostLan.dismissError()}
              className="shrink-0 rounded p-0.5 hover:bg-black/5"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </section>
  );
}
