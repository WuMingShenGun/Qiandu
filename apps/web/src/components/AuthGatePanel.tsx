import { AlertCircle, KeyRound, Lock, ShieldCheck } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { AuthStatusResponse } from '@qiandu/shared';
import { ApiClientError, authClient } from '../lib/auth-client.ts';

interface AuthGatePanelProps {
  readonly status: AuthStatusResponse;
  readonly onAuthenticated: () => void;
}

export function AuthGatePanel({ status, onAuthenticated }: AuthGatePanelProps) {
  const isSetup = !status.initialized;
  const [resetMode, setResetMode] = useState(false);
  const [username, setUsername] = useState('owner');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    setInfoMessage(null);

    if (isSetup || resetMode) {
      if (password.length < 8) {
        setErrorMessage('密码长度至少为 8 位字符。');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMessage('两次输入的密码不一致。');
        return;
      }
    }

    setSubmitting(true);
    try {
      if (isSetup) {
        await authClient.setupOwner({
          username: username.trim() || undefined,
          password,
        });
        onAuthenticated();
        return;
      }

      if (resetMode) {
        await authClient.resetPassword({
          token: resetToken.trim(),
          newPassword: password,
        });
        setResetMode(false);
        setResetToken('');
        setPassword('');
        setConfirmPassword('');
        setInfoMessage('密码已重置且全部旧会话已吊销，请使用新密码登录。');
        return;
      }

      await authClient.login({ password });
      onAuthenticated();
    } catch (error) {
      if (error instanceof ApiClientError) {
        if (
          error.code === 'RATE_LIMITED' &&
          error.retryAfterSeconds !== undefined
        ) {
          const minutes = Math.ceil(error.retryAfterSeconds / 60);
          setErrorMessage(
            `连续登录失败次数过多，已锁定约 ${minutes} 分钟（${error.retryAfterSeconds} 秒后可重试）。`,
          );
        } else {
          setErrorMessage(error.message);
        }
      } else {
        setErrorMessage(
          error instanceof Error ? error.message : '操作失败，请稍后重试。',
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5 font-sans text-sm">
      <div className="flex items-start gap-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="mt-0.5 text-[var(--qiandu-accent)]">
          {isSetup ? (
            <ShieldCheck className="h-5 w-5" aria-hidden="true" />
          ) : resetMode ? (
            <KeyRound className="h-5 w-5" aria-hidden="true" />
          ) : (
            <Lock className="h-5 w-5" aria-hidden="true" />
          )}
        </div>
        <div>
          <h2 className="font-semibold text-[var(--qiandu-ink)]">
            {isSetup
              ? '首次启动：设置单人访问密码'
              : resetMode
                ? '使用服务端重置令牌重置密码'
                : '登录你的个人书房'}
          </h2>
          <p className="mt-1 text-xs text-[var(--qiandu-muted)]">
            {isSetup
              ? '潜读为纯单人自部署应用，不开放公开注册。请设置本人密码以保护书库、笔记与模型密钥。'
              : resetMode
                ? '在宿主机运行 pnpm --filter @qiandu/server auth:reset-token 获取 15 分钟一次性令牌。'
                : '请输入你设置的访问密码（连续 5 次输错将锁定 15 分钟）。'}
          </p>
        </div>
      </div>

      {infoMessage && (
        <div
          role="status"
          className="rounded-xl border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] p-3 text-xs text-[var(--qiandu-ok-text)]"
        >
          {infoMessage}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-xs text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
        {isSetup && (
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--qiandu-muted)]">
              称呼 / 用户名（可选）
            </span>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              maxLength={64}
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-2 text-sm text-[var(--qiandu-ink)] outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>
        )}

        {!isSetup && resetMode && (
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--qiandu-muted)]">
              一次性重置令牌
            </span>
            <input
              type="text"
              value={resetToken}
              onChange={(e) => setResetToken(e.target.value)}
              required
              placeholder="粘贴 CLI 输出的重置令牌"
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-2 font-mono text-xs text-[var(--qiandu-ink)] outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>
        )}

        <label className="block space-y-1">
          <span className="text-xs font-medium text-[var(--qiandu-muted)]">
            {resetMode
              ? '新密码（至少 8 位）'
              : isSetup
                ? '设置密码（至少 8 位）'
                : '访问密码'}
          </span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            autoComplete={
              isSetup || resetMode ? 'new-password' : 'current-password'
            }
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-2 text-sm text-[var(--qiandu-ink)] outline-none focus:border-[var(--qiandu-accent)]"
          />
        </label>

        {(isSetup || resetMode) && (
          <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--qiandu-muted)]">
              确认密码
            </span>
            <input
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              autoComplete="new-password"
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-2 text-sm text-[var(--qiandu-ink)] outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>
        )}

        <div className="flex items-center justify-between gap-3 pt-1">
          {!isSetup ? (
            <button
              type="button"
              onClick={() => {
                setResetMode((prev) => !prev);
                setErrorMessage(null);
                setInfoMessage(null);
              }}
              className="text-xs text-[var(--qiandu-muted)] underline-offset-2 hover:text-[var(--qiandu-ink)] hover:underline"
            >
              {resetMode ? '返回密码登录' : '忘记密码？使用服务端重置令牌'}
            </button>
          ) : (
            <span />
          )}

          <button
            type="submit"
            disabled={submitting}
            className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-xs font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
          >
            {submitting
              ? '提交中…'
              : isSetup
                ? '完成初始化并进入'
                : resetMode
                  ? '重置密码'
                  : '登录'}
          </button>
        </div>
      </form>
    </div>
  );
}
