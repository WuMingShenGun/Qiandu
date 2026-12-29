import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  LogOut,
  MonitorSmartphone,
  Shield,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  AuthSessionSummary,
  AuthStatusResponse,
  CapabilitiesResponse,
} from '@qiandu/shared';
import { ApiClientError, authClient } from '../lib/auth-client.ts';
import { capabilitiesClient } from '../lib/capabilities-client.ts';
import { offlineCache, type OfflineCacheStats } from '../lib/offline-cache.ts';
import { OfflineCacheControlSection } from './OfflineCacheControlSection.tsx';
import { CognitiveSettingsSection } from './CognitiveSettingsSection.tsx';
import { PrivacyReadingSettingsSection } from './PrivacyReadingSettingsSection.tsx';
import { DevicePairingTrigger } from './settings/DevicePairingModal.tsx';
import { DesktopLanToggle } from './settings/DesktopLanToggle.tsx';
import { useHostLanStatus } from './settings/useHostLanStatus.ts';

interface AccessPrivacySettingsPanelProps {
  readonly authStatus: AuthStatusResponse;
  readonly onAuthChanged: () => void;
}

export function AccessPrivacySettingsPanel({
  authStatus,
  onAuthChanged,
}: AccessPrivacySettingsPanelProps) {
  const [sessions, setSessions] = useState<AuthSessionSummary[]>([]);
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(
    null,
  );
  const [cacheStats, setCacheStats] = useState<OfflineCacheStats>({
    bookCount: 0,
    pageCount: 0,
    noteCount: 0,
  });
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [revokeOtherSessions, setRevokeOtherSessions] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);
  const handleHostLanSettled = useCallback(() => {
    onAuthChanged();
    setReloadTick((tick) => tick + 1);
  }, [onAuthChanged]);
  const hostLan = useHostLanStatus({ onStateSettled: handleHostLanSettled });

  const refreshData = useCallback(() => {
    setLoading(true);
    setReloadTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();

    void Promise.all([
      authClient.listSessions(controller.signal),
      capabilitiesClient.get({ signal: controller.signal }),
      offlineCache.getStats().catch(() => ({
        bookCount: 0,
        pageCount: 0,
        noteCount: 0,
      })),
    ]).then(
      ([sessionsRes, capsRes, stats]) => {
        if (!controller.signal.aborted) {
          setSessions(sessionsRes.sessions);
          setCapabilities(capsRes);
          setCacheStats(stats);
          setLoading(false);
        }
      },
      (error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setErrorMessage(
          error instanceof Error ? error.message : '加载访问与隐私配置失败。',
        );
        setLoading(false);
      },
    );

    return () => {
      controller.abort();
    };
  }, [reloadTick]);

  const handleToggleAi = async () => {
    if (!capabilities) {
      return;
    }
    setBusyAction('ai-toggle');
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const next = !capabilities.aiEnabled;
      await authClient.setAiEnabled(next);
      const updatedCaps = await capabilitiesClient.get();
      setCapabilities(updatedCaps);
      setNoticeMessage(next ? '全局 AI 能力已开启。' : '全局 AI 能力已关闭。');
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '切换全局 AI 开关失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleOfflineCacheCleared = () => {
    setErrorMessage(null);
    setCacheStats({ bookCount: 0, pageCount: 0, noteCount: 0 });
    setNoticeMessage('已彻底清理本设备上的本地离线只读缓存。');
  };

  const handleOfflineCacheError = (message: string) => {
    setNoticeMessage(null);
    setErrorMessage(message);
  };

  const handleRevokeSession = async (session: AuthSessionSummary) => {
    setBusyAction(`revoke:${session.id}`);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      await authClient.revokeSession(session.id, {
        isCurrent: session.isCurrent,
      });
      if (session.isCurrent && authStatus.authMode === 'password') {
        onAuthChanged();
        return;
      }
      setNoticeMessage(`已吊销会话「${session.deviceLabel}」。`);
      refreshData();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '吊销会话失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleLogout = async () => {
    setBusyAction('logout');
    setErrorMessage(null);
    try {
      await authClient.logout();
      onAuthChanged();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '退出登录失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleChangePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    setNoticeMessage(null);

    if (newPassword.length < 8) {
      setErrorMessage('新密码长度至少为 8 位字符。');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setErrorMessage('两次输入的新密码不一致。');
      return;
    }

    setBusyAction('change-password');
    try {
      const res = await authClient.changePassword({
        currentPassword,
        newPassword,
        revokeOtherSessions,
      });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setNoticeMessage(
        res.revokedSessionCount && res.revokedSessionCount > 0
          ? `密码已更新，并已吊销 ${res.revokedSessionCount} 个其他会话。`
          : '密码已更新。',
      );
      refreshData();
    } catch (error) {
      setErrorMessage(
        error instanceof ApiClientError || error instanceof Error
          ? error.message
          : '修改密码失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="space-y-6 font-sans text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Shield
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h2 className="font-serif text-lg font-bold">访问与隐私</h2>
          <span className="rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-0.5 font-mono text-xs text-[var(--qiandu-muted)]">
            {authStatus.authMode === 'password'
              ? `单人密码保护${authStatus.username ? ` · ${authStatus.username}` : ''}`
              : 'AUTH_MODE=none（私网直连）'}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <DevicePairingTrigger />
          {authStatus.authMode === 'password' && (
            <button
              type="button"
              onClick={() => void handleLogout()}
              disabled={busyAction !== null}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              退出登录
            </button>
          )}
        </div>
      </div>

      {noticeMessage && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] p-3 text-xs text-[var(--qiandu-ok-text)]"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{noticeMessage}</span>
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

      {/* Global AI Master Switch & Capabilities Manifest */}
      <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <Sparkles
              className="h-4 w-4 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
            <div>
              <h3 className="text-sm font-medium">全局 AI 总开关与可用功能</h3>
              <p className="text-xs text-[var(--qiandu-muted)]">
                关闭后所有 AI 能力立即降级为 ai_off，阅读与本地笔记不受影响。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleToggleAi()}
            disabled={loading || busyAction !== null || capabilities === null}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
              capabilities?.aiEnabled
                ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-ink)] hover:bg-[var(--qiandu-wash)]'
            }`}
          >
            {capabilities?.aiEnabled
              ? 'AI 已开启（点击关闭）'
              : 'AI 已关闭（点击开启）'}
          </button>
        </div>

        {capabilities && (
          <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
            <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
              <dt className="text-[var(--qiandu-muted)]">全局 AI 开关</dt>
              <dd className="mt-0.5 font-mono text-[11px] font-medium">
                {capabilities.aiEnabled ? 'enabled' : 'ai_off'}
              </dd>
            </div>
            <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
              <dt className="text-[var(--qiandu-muted)]">已配置模型</dt>
              <dd className="mt-0.5 font-mono text-[11px] font-medium">
                {capabilities.models.length}
              </dd>
            </div>
            <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
              <dt className="text-[var(--qiandu-muted)]">能力门禁状态</dt>
              <dd className="mt-0.5 font-mono text-[11px] font-medium">
                {capabilities.features.ocr.available
                  ? 'available'
                  : (capabilities.features.ocr.reason ?? 'unavailable')}
              </dd>
            </div>
          </dl>
        )}
      </section>

      {/* Local Read-Only Offline Cache Control */}
      <DesktopLanToggle variant="card" hostLan={hostLan} />
      <CognitiveSettingsSection />
      <PrivacyReadingSettingsSection />
      <OfflineCacheControlSection
        stats={cacheStats}
        busy={busyAction !== null}
        onCleared={handleOfflineCacheCleared}
        onError={handleOfflineCacheError}
      />

      {/* Active Sessions List & Revocation */}
      <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="flex items-center gap-2">
          <MonitorSmartphone
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h3 className="text-sm font-medium">活动会话列表</h3>
        </div>

        {loading ? (
          <p className="text-xs text-[var(--qiandu-muted)]">
            正在加载活动会话…
          </p>
        ) : sessions.length === 0 ? (
          <p className="text-xs text-[var(--qiandu-muted)]">
            暂无活动登录会话。
          </p>
        ) : (
          <ul className="space-y-2">
            {sessions.map((session) => (
              <li
                key={session.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-2.5 text-xs"
              >
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-[var(--qiandu-ink)]">
                      {session.deviceLabel}
                    </span>
                    {session.isCurrent && (
                      <span className="rounded bg-[var(--qiandu-tint)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--qiandu-accent)]">
                        当前会话
                      </span>
                    )}
                  </div>
                  <p className="font-mono text-[11px] text-[var(--qiandu-muted)]">
                    IP: {session.ip ?? 'unknown'} · 最近活跃:{' '}
                    {session.lastSeenAt}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleRevokeSession(session)}
                  disabled={busyAction !== null}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--qiandu-border)] px-2.5 py-1 text-xs text-[var(--qiandu-danger-text)] transition hover:bg-[var(--qiandu-danger-bg)] disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  吊销
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Password Change Form */}
      {authStatus.authMode === 'password' && (
        <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
          <div className="flex items-center gap-2">
            <KeyRound
              className="h-4 w-4 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
            <h3 className="text-sm font-medium">修改访问密码</h3>
          </div>

          <form
            onSubmit={(e) => void handleChangePassword(e)}
            className="space-y-3"
          >
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block space-y-1">
                <span className="text-xs text-[var(--qiandu-muted)]">
                  当前密码
                </span>
                <input
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  required
                  autoComplete="current-password"
                  className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs text-[var(--qiandu-muted)]">
                  新密码（至少 8 位）
                </span>
                <input
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                  autoComplete="new-password"
                  className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs text-[var(--qiandu-muted)]">
                  确认新密码
                </span>
                <input
                  type="password"
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  required
                  autoComplete="new-password"
                  className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <label className="inline-flex items-center gap-2 text-xs text-[var(--qiandu-muted)]">
                <input
                  type="checkbox"
                  checked={revokeOtherSessions}
                  onChange={(e) => setRevokeOtherSessions(e.target.checked)}
                />
                修改密码后同时吊销其他设备会话
              </label>

              <button
                type="submit"
                disabled={busyAction !== null}
                className="rounded-lg bg-[var(--qiandu-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
              >
                更新密码
              </button>
            </div>
          </form>
        </section>
      )}
    </div>
  );
}
