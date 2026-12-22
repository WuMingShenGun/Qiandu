import { AlertCircle, CheckCircle2, Database, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { offlineCache, type OfflineCacheStats } from '../lib/offline-cache.ts';

interface OfflineCacheControlSectionProps {
  readonly stats?: OfflineCacheStats;
  readonly busy?: boolean;
  readonly onCleared?: () => void;
  readonly onError?: (message: string) => void;
  readonly showInlineFeedback?: boolean;
}

const EMPTY_STATS: OfflineCacheStats = {
  bookCount: 0,
  pageCount: 0,
  noteCount: 0,
};

export function OfflineCacheControlSection({
  stats: controlledStats,
  busy: externalBusy = false,
  onCleared,
  onError,
  showInlineFeedback = false,
}: OfflineCacheControlSectionProps) {
  const [localStats, setLocalStats] = useState<OfflineCacheStats>(
    controlledStats ?? EMPTY_STATS,
  );
  const [clearing, setClearing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (controlledStats !== undefined) {
      return;
    }
    let cancelled = false;
    void offlineCache
      .getStats()
      .then((loaded) => {
        if (!cancelled) {
          setLocalStats(loaded);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLocalStats(EMPTY_STATS);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [controlledStats]);

  const effectiveStats = controlledStats ?? localStats;
  const isDisabled = externalBusy || clearing;

  const handleClear = async () => {
    setClearing(true);
    setNotice(null);
    setErrorMessage(null);
    try {
      await offlineCache.clearAll();
      setLocalStats(EMPTY_STATS);
      if (showInlineFeedback) {
        setNotice('已彻底清理本设备上的本地离线只读缓存。');
      }
      onCleared?.();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : '清理本地离线缓存失败。';
      if (showInlineFeedback) {
        setErrorMessage(message);
      }
      onError?.(message);
    } finally {
      setClearing(false);
    }
  };

  return (
    <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <Database
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <div>
            <h3 className="text-sm font-medium">
              本地离线只读缓存（IndexedDB）
            </h3>
            <p className="text-xs text-[var(--qiandu-muted)]">
              仅缓存书目元数据、已访问页面的只读正文与只读笔记；退出登录时也会自动彻底销毁。
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void handleClear()}
          disabled={isDisabled}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-danger-text)] transition hover:opacity-90 disabled:opacity-50"
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          {clearing ? '清理中…' : '清理本地离线缓存'}
        </button>
      </div>

      {showInlineFeedback && notice && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] px-3 py-2 text-xs text-[var(--qiandu-ok-text)]"
        >
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{notice}</span>
        </div>
      )}

      {showInlineFeedback && errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-3 py-2 text-xs text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{errorMessage}</span>
        </div>
      )}

      <dl className="grid grid-cols-3 gap-2 text-xs">
        <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
          <dt className="text-[var(--qiandu-muted)]">已缓存书籍</dt>
          <dd className="mt-0.5 font-mono text-[11px] font-medium">
            {effectiveStats.bookCount}
          </dd>
        </div>
        <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
          <dt className="text-[var(--qiandu-muted)]">已访问缓存页</dt>
          <dd className="mt-0.5 font-mono text-[11px] font-medium">
            {effectiveStats.pageCount}
          </dd>
        </div>
        <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
          <dt className="text-[var(--qiandu-muted)]">只读笔记缓存</dt>
          <dd className="mt-0.5 font-mono text-[11px] font-medium">
            {effectiveStats.noteCount}
          </dd>
        </div>
      </dl>
    </section>
  );
}
