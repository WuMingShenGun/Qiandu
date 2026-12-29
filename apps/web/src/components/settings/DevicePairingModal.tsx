import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Smartphone,
  Wifi,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  CreatePairTokenResponse,
  PairingTlsMode,
  SystemTlsStatusResponse,
} from '@qiandu/shared';
import { authClient } from '../../lib/auth-client.ts';
import { DesktopLanToggle } from './DesktopLanToggle.tsx';
import { useHostLanStatus } from './useHostLanStatus.ts';
import {
  PairingCertCard,
  QrSvgBox,
  TRACK_LABELS,
  TRACK_MODES,
  formatOriginHostLabel,
  resolveCertBaseForSelection,
  resolveDefaultPairingTrack,
  resolveOriginForTrack,
} from './pairing-qr-box.tsx';

export { resolveDefaultPairingTrack } from './pairing-qr-box.tsx';

interface DevicePairingModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly initialTrack?: PairingTlsMode;
  readonly initialStatus?: SystemTlsStatusResponse | null;
  readonly initialPairToken?: CreatePairTokenResponse | null;
}

export function DevicePairingModal({
  open,
  onClose,
  initialTrack,
  initialStatus = null,
  initialPairToken = null,
}: DevicePairingModalProps) {
  const [status, setStatus] = useState(initialStatus);
  const [track, setTrack] = useState<PairingTlsMode>(
    initialTrack ??
      (initialStatus
        ? resolveDefaultPairingTrack(initialStatus)
        : 'local_ca_https'),
  );
  const [pairToken, setPairToken] = useState(initialPairToken);
  const [selectedLanIndex, setSelectedLanIndex] = useState(0);
  const [loading, setLoading] = useState(open && !initialStatus);
  const [error, setError] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(60);
  const [refreshTick, setRefreshTick] = useState(0);
  const [statusTick, setStatusTick] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);

  const handleHostLanSettled = useCallback(() => {
    setPairToken(null);
    setError(null);
    setLoading(true);
    setStatusTick((t) => t + 1);
  }, []);
  const hostLan = useHostLanStatus({
    enabled: open && !initialStatus,
    onStateSettled: handleHostLanSettled,
  });

  // Reset stale error / token when dialog re-opens (false -> true).
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setError(null);
      setPairToken(initialPairToken);
      setSelectedLanIndex(0);
      setRefreshTick(0);
      setSecondsLeft(60);
      setLoading(!initialStatus);
    }
  }

  const handleSelectTrack = useCallback((nextTrack: PairingTlsMode) => {
    setTrack(nextTrack);
    setPairToken(null);
    setError(null);
    setRefreshTick((t) => t + 1);
  }, []);

  const handleSelectLanIndex = useCallback((nextIndex: number) => {
    setSelectedLanIndex(nextIndex);
    setPairToken(null);
    setError(null);
    setLoading(true);
    setRefreshTick((t) => t + 1);
  }, []);

  const lanOrigins =
    !status || track === 'external_https'
      ? []
      : track === 'local_ca_https'
        ? status.localCaHttpsOrigins
        : status.lanHttpOrigins;
  const effectiveLanIndex =
    selectedLanIndex < lanOrigins.length ? selectedLanIndex : 0;
  const selectedOrigin = resolveOriginForTrack(
    status,
    track,
    effectiveLanIndex,
  );
  const hasLan =
    status !== null &&
    (status.externalHttpsOrigin !== null ||
      status.localCaHttpsOrigins.length > 0 ||
      status.lanHttpOrigins.length > 0);
  const secureOk =
    typeof window !== 'undefined' ? window.isSecureContext : false;

  const triggerRefresh = useCallback(() => {
    setError(null);
    setLoading(true);
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!open || initialStatus) return;
    const ctrl = new AbortController();
    void authClient
      .getTlsStatus(ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) {
          setError(null);
          setStatus(res);
          setTrack(initialTrack ?? resolveDefaultPairingTrack(res));
        }
      })
      .catch((err: unknown) => {
        if (!ctrl.signal.aborted)
          setError(err instanceof Error ? err.message : '读取局域网状态失败。');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [open, initialStatus, initialTrack, statusTick]);

  useEffect(() => {
    if (
      !open ||
      !selectedOrigin ||
      (refreshTick === 0 &&
        effectiveLanIndex === 0 &&
        initialPairToken?.tlsMode === track)
    ) {
      return;
    }
    const ctrl = new AbortController();
    void authClient
      .createPairToken(
        { targetOrigin: selectedOrigin, tlsMode: track },
        ctrl.signal,
      )
      .then((next) => {
        if (!ctrl.signal.aborted) {
          setError(null);
          setPairToken(next);
          setSecondsLeft(
            Math.max(0, Math.ceil((next.expiresAtMs - Date.now()) / 1000)),
          );
        }
      })
      .catch((err: unknown) => {
        if (!ctrl.signal.aborted) {
          setError(err instanceof Error ? err.message : '生成配对码失败。');
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [
    open,
    selectedOrigin,
    track,
    refreshTick,
    effectiveLanIndex,
    initialPairToken,
  ]);

  useEffect(() => {
    if (!open || !pairToken || !selectedOrigin || error !== null) return;
    const id = window.setInterval(() => {
      const left = Math.max(
        0,
        Math.ceil((pairToken.expiresAtMs - Date.now()) / 1000),
      );
      setSecondsLeft(left);
      if (left <= 3 && !loading) triggerRefresh();
    }, 1000);
    return () => window.clearInterval(id);
  }, [open, pairToken, selectedOrigin, loading, error, triggerRefresh]);

  if (!open) return null;
  const certBase = resolveCertBaseForSelection(
    status,
    selectedOrigin,
    effectiveLanIndex,
  );

  const dialog = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="手机 / 平板扫码连接"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
    >
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-5 font-sans text-sm shadow-xl">
        <header className="mb-4 flex items-center justify-between border-b border-[var(--qiandu-border)] pb-3">
          <div className="flex items-center gap-2">
            <Smartphone className="h-4 w-4 text-[var(--qiandu-accent)]" />
            <h2 className="font-serif text-base font-bold">
              手机 / 平板扫码连接
            </h2>
          </div>
          <button
            type="button"
            aria-label="关闭扫码连接弹窗"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)]"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        {status &&
          !hasLan &&
          (hostLan.state?.supported ? (
            <DesktopLanToggle variant="banner" hostLan={hostLan} />
          ) : (
            <div className="mb-4 flex items-start gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-xs text-[var(--qiandu-warn-text)]">
              <Wifi className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                当前仅监听本机回环（127.0.0.1）。如需局域网连接，请设置{' '}
                <code>QIANDU_HOST=0.0.0.0</code> 与{' '}
                <code>QIANDU_AUTH_MODE=password</code> 后重启服务。
              </p>
            </div>
          ))}

        <div className="mb-4 flex flex-wrap gap-2">
          {TRACK_MODES.map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => handleSelectTrack(m)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium ${track === m ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]' : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] text-[var(--qiandu-muted)]'}`}
            >
              {TRACK_LABELS[m]}
            </button>
          ))}
        </div>

        {lanOrigins.length > 1 && (
          <label className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-2 text-xs text-[var(--qiandu-muted)]">
            <span className="shrink-0 font-medium text-[var(--qiandu-ink)]">
              局域网地址
            </span>
            <select
              aria-label="选择局域网地址"
              value={effectiveLanIndex}
              onChange={(event) =>
                handleSelectLanIndex(Number(event.currentTarget.value))
              }
              className="min-w-0 flex-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1 font-mono text-xs text-[var(--qiandu-ink)] focus:border-[var(--qiandu-accent)] focus:outline-none"
            >
              {lanOrigins.map((origin, index) => (
                <option key={origin} value={index}>
                  {formatOriginHostLabel(origin)}
                </option>
              ))}
            </select>
          </label>
        )}

        {track === 'lan_http_online_only' && (
          <div className="mb-4 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-xs text-[var(--qiandu-warn-text)]">
            零装证书即扫即读（仅限局域网在线阅读与快刷，不支持离线随身包）。
          </div>
        )}

        {track === 'local_ca_https' && <PairingCertCard certBase={certBase} />}

        {error && (
          <div
            role="alert"
            className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-xs text-[var(--qiandu-warn-text)]"
          >
            <span className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </span>
            {selectedOrigin && (
              <button
                type="button"
                onClick={triggerRefresh}
                className="shrink-0 rounded-md border border-[var(--qiandu-warn-border)] px-2 py-0.5 font-medium hover:bg-black/5"
              >
                重试
              </button>
            )}
          </div>
        )}

        <section className="flex flex-col items-center gap-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-center">
          <p className="text-xs font-medium text-[var(--qiandu-ink)]">
            {track === 'local_ca_https'
              ? '第二步：信任证书后扫码登录（60 秒自动刷新）'
              : '扫码一键登录（90 天独立手机会话）'}
          </p>
          {loading && !pairToken ? (
            <Loader2 className="my-6 h-5 w-5 animate-spin text-[var(--qiandu-muted)]" />
          ) : pairToken ? (
            <>
              <QrSvgBox
                value={pairToken.pairingUrl}
                label="设备扫码配对二维码"
              />
              <p className="font-mono text-[11px] text-[var(--qiandu-muted)]">
                剩余 {secondsLeft} 秒 · 单次有效
              </p>
              <button
                type="button"
                disabled={loading || !selectedOrigin}
                onClick={triggerRefresh}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1 text-xs font-medium disabled:opacity-50"
              >
                <RefreshCw className="h-3 w-3" />
                立即刷新
              </button>
            </>
          ) : (
            <p className="py-4 text-xs text-[var(--qiandu-muted)]">
              当前轨道暂无可用地址，请切换其他轨道或开启局域网监听。
            </p>
          )}
          <p className="flex items-center gap-1 pt-1 text-[11px] text-[var(--qiandu-muted)]">
            <CheckCircle2 className="h-3.5 w-3.5" />
            {secureOk
              ? '安全上下文已就绪（HTTPS / 本地回环）'
              : '安全上下文：非 HTTPS'}
          </p>
        </section>
      </div>
    </div>
  );

  return typeof document !== 'undefined'
    ? createPortal(dialog, document.body)
    : dialog;
}

export function DevicePairingTrigger({
  label = '手机 / 平板扫码连接',
  className = 'inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-accent)] transition hover:bg-[var(--qiandu-wash)]',
}: {
  readonly label?: string;
  readonly className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={className}>
        <Smartphone className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{label}</span>
      </button>
      {open && <DevicePairingModal open onClose={() => setOpen(false)} />}
    </>
  );
}
