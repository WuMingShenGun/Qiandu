import type { HostUpdateAction, HostUpdateState } from '@qiandu/shared';
import {
  formatDownloadingText,
  isSafeReleaseUrl,
  useHostUpdateStatus,
} from './useHostUpdateStatus.ts';

const ROW_BASE =
  'mb-3 inline-flex max-w-full items-center gap-2 rounded-lg border px-2.5 py-1 font-sans text-[11px]';
const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--qiandu-accent)]';
const ACCENT_BTN = `shrink-0 rounded px-1.5 py-0.5 font-medium text-[var(--qiandu-accent)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50 ${FOCUS_RING}`;

export function DesktopUpdateStatusView({
  state,
  busy,
  onAction,
}: {
  readonly state: HostUpdateState;
  readonly busy: boolean;
  readonly onAction: (action: HostUpdateAction) => void;
}) {
  if (state.phase === 'idle') return null;

  const version = state.version
    ? `v${state.version.replace(/^v/i, '')}`
    : '新版本';
  const pct =
    state.percent !== null && Number.isFinite(state.percent)
      ? Math.max(0, Math.min(100, Math.round(state.percent)))
      : null;

  if (state.phase === 'downloading') {
    return (
      <div
        role="status"
        aria-live="polite"
        className={`${ROW_BASE} border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-muted)]`}
      >
        <span className="truncate">{formatDownloadingText(state)}</span>
        {pct !== null && (
          <span
            aria-hidden="true"
            className="h-1 w-16 shrink-0 overflow-hidden rounded-full bg-[var(--qiandu-wash)]"
          >
            <span
              className="block h-full rounded-full bg-[var(--qiandu-accent)]"
              style={{ width: `${pct}%` }}
            />
          </span>
        )}
        <button
          type="button"
          aria-label="取消下载更新"
          disabled={busy}
          onClick={() => onAction('cancel')}
          className={ACCENT_BTN}
        >
          取消
        </button>
      </div>
    );
  }

  if (state.phase === 'staged') {
    return (
      <div
        role="status"
        aria-live="polite"
        className={`${ROW_BASE} border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-ink)]`}
      >
        <span className="truncate">{version} 已就绪</span>
        <button
          type="button"
          aria-label="立即重启并安装更新"
          disabled={busy}
          onClick={() => onAction('apply_and_restart')}
          className={ACCENT_BTN}
        >
          立即重启
        </button>
      </div>
    );
  }

  const safeUrl = isSafeReleaseUrl(state.releasePageUrl)
    ? state.releasePageUrl
    : null;
  return (
    <div
      role="status"
      aria-live="polite"
      className={`${ROW_BASE} border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]`}
    >
      <span className="truncate">
        更新失败：{state.message ?? '请稍后重试'}
      </span>
      {safeUrl && (
        <a
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="打开发布页"
          className={`shrink-0 font-medium underline underline-offset-2 ${FOCUS_RING}`}
        >
          打开发布页
        </a>
      )}
      <button
        type="button"
        aria-label="关闭更新失败提示"
        disabled={busy}
        onClick={() => onAction('dismiss_error')}
        className={`shrink-0 rounded px-1.5 py-0.5 font-medium underline underline-offset-2 hover:opacity-80 disabled:opacity-50 ${FOCUS_RING}`}
      >
        关闭
      </button>
    </div>
  );
}

export function DesktopUpdateStatusLine({
  isOffline,
}: {
  readonly isOffline: boolean;
}) {
  const { state, busy, sendAction } = useHostUpdateStatus(isOffline);
  if (!state || state.phase === 'idle') return null;
  return (
    <DesktopUpdateStatusView state={state} busy={busy} onAction={sendAction} />
  );
}
