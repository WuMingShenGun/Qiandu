import { AlertCircle, Database, RefreshCw } from 'lucide-react';
import type { CapabilityCatalogResponse } from '@qiandu/shared';

interface CapabilityCatalogSectionProps {
  readonly status: CapabilityCatalogResponse | null;
  readonly refreshing: boolean;
  readonly busy: boolean;
  readonly errorMessage?: string | null;
  readonly onRefresh: () => void;
}

function formatCapabilityCatalogTime(value: string | null | undefined): string {
  if (!value) {
    return '—';
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return parsed.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function CapabilityCatalogSection({
  status,
  refreshing,
  busy,
  errorMessage,
  onRefresh,
}: CapabilityCatalogSectionProps) {
  const sourceLabel =
    status === null
      ? ''
      : status.source === 'cached'
        ? '运行期热更新缓存'
        : '内置 Pi 基线';
  return (
    <section
      aria-label="模型能力库"
      className="space-y-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <Database
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-serif text-sm font-bold text-[var(--qiandu-ink)]">
                模型能力库
              </h3>
              {status ? (
                <>
                  <span className="rounded bg-[var(--qiandu-paper)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--qiandu-ink)]">
                    v{status.version}
                  </span>
                  <span className="rounded bg-[var(--qiandu-paper)] px-1.5 py-0.5 text-[10px] text-[var(--qiandu-muted)]">
                    {sourceLabel}
                  </span>
                </>
              ) : (
                <span className="text-[11px] text-[var(--qiandu-muted)]">
                  {errorMessage && !refreshing
                    ? '模型能力库状态读取失败'
                    : '正在读取模型能力库状态…'}
                </span>
              )}
            </div>
            {status && (
              <p className="font-mono text-[11px] text-[var(--qiandu-muted)]">
                上次更新：
                <time dateTime={status.updatedAt}>
                  {formatCapabilityCatalogTime(status.updatedAt)}
                </time>
                {' · '}上次检查：
                {status.lastCheckedAt ? (
                  <time dateTime={status.lastCheckedAt}>
                    {formatCapabilityCatalogTime(status.lastCheckedAt)}
                  </time>
                ) : (
                  '尚未检查'
                )}
                {' · '}共 {status.modelCount} 个模型
              </p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={busy}
          aria-label="更新模型能力库"
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          {refreshing ? '正在更新模型能力库…' : '更新模型能力库'}
        </button>
      </div>
      {errorMessage && (
        <p
          role="alert"
          className="flex items-start gap-1.5 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-2.5 py-2 text-[11px] text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{errorMessage}</span>
        </p>
      )}
    </section>
  );
}
