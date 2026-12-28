import { AlertCircle, BarChart3, Download, Loader2 } from 'lucide-react';
import type { ReactNode } from 'react';
import type {
  UsageAnalyticsDimension,
  UsageAnalyticsResponse,
} from '@qiandu/shared';
import { UsageAnalyticsChart } from './UsageAnalyticsChart.tsx';
import { UsageAnalyticsSummaryCards } from './UsageAnalyticsSummaryCards.tsx';
import { UsageRecentFailuresSection } from './UsageRecentFailuresSection.tsx';
import { useUsageAnalytics } from './useUsageAnalytics.ts';
import {
  USAGE_DIMENSIONS,
  type QuickDateRangePreset,
} from './usage-analytics-format.ts';

export interface UsageAnalyticsDashboardViewProps {
  readonly dimension: UsageAnalyticsDimension;
  readonly activePreset: QuickDateRangePreset | null;
  readonly from: string;
  readonly to: string;
  readonly analytics: UsageAnalyticsResponse | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly exporting: boolean;
  readonly exportError: string | null;
  readonly onSelectDimension: (dimension: UsageAnalyticsDimension) => void;
  readonly onSelectPreset: (preset: QuickDateRangePreset) => void;
  readonly onFromChange: (value: string) => void;
  readonly onToChange: (value: string) => void;
  readonly onRetry: () => void;
  readonly onExportCsv: () => void;
  readonly recentFailuresSlot?: ReactNode;
}

const PRESET_OPTIONS: readonly {
  readonly key: QuickDateRangePreset;
  readonly label: string;
}[] = [
  { key: '7d', label: '近 7 天' },
  { key: '30d', label: '近 30 天' },
  { key: 'all', label: '全部时间' },
];

export function UsageAnalyticsDashboardView({
  dimension,
  activePreset,
  from,
  to,
  analytics,
  loading,
  error,
  exporting,
  exportError,
  onSelectDimension,
  onSelectPreset,
  onFromChange,
  onToChange,
  onRetry,
  onExportCsv,
  recentFailuresSlot,
}: UsageAnalyticsDashboardViewProps) {
  const isEmpty = analytics !== null && analytics.totals.totalCalls === 0;
  return (
    <section aria-labelledby="usage-analytics-heading" className="space-y-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2
            id="usage-analytics-heading"
            className="flex items-center gap-2 font-serif text-xl text-[var(--qiandu-ink)]"
          >
            <BarChart3
              className="h-5 w-5 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
            用量统计
          </h2>
          <p className="mt-1 font-sans text-xs text-[var(--qiandu-muted)]">
            按日期、接入点、模型、任务类型与书籍五维对账 Token
            消耗与调用健康度。
          </p>
        </div>
        <button
          type="button"
          disabled={exporting}
          onClick={onExportCsv}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3.5 py-2 font-sans text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
        >
          {exporting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {exporting ? '正在导出…' : '导出 CSV 明细'}
        </button>
      </header>
      <div className="flex flex-wrap items-center justify-between gap-3 font-sans text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {PRESET_OPTIONS.map((preset) => (
            <button
              key={preset.key}
              type="button"
              aria-pressed={activePreset === preset.key}
              onClick={() => onSelectPreset(preset.key)}
              className={`rounded-lg px-3 py-1.5 font-medium transition ${
                activePreset === preset.key
                  ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                  : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] text-[var(--qiandu-muted)] hover:text-[var(--qiandu-ink)]'
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--qiandu-muted)]">
          <input
            type="date"
            aria-label="起始日期"
            value={from}
            max={to || undefined}
            onChange={(event) => onFromChange(event.target.value)}
            className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 font-mono text-xs text-[var(--qiandu-ink)]"
          />
          <span>至</span>
          <input
            type="date"
            aria-label="结束日期"
            value={to}
            min={from || undefined}
            onChange={(event) => onToChange(event.target.value)}
            className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 font-mono text-xs text-[var(--qiandu-ink)]"
          />
        </div>
      </div>
      {exportError && (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] px-3.5 py-2.5 font-sans text-xs text-[var(--qiandu-danger-text)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{exportError}</span>
        </p>
      )}
      <div
        role="tablist"
        aria-label="统计维度"
        className="flex flex-wrap items-center gap-1.5 border-b border-[var(--qiandu-border)] pb-3 font-sans text-xs"
      >
        {USAGE_DIMENSIONS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={dimension === item.key}
            onClick={() => onSelectDimension(item.key)}
            className={`rounded-lg px-3 py-1.5 font-medium transition ${
              dimension === item.key
                ? 'bg-[var(--qiandu-wash)] text-[var(--qiandu-ink)] ring-1 ring-[var(--qiandu-accent)]'
                : 'text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-paper)] hover:text-[var(--qiandu-ink)]'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>
      {error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] px-4 py-3 font-sans text-xs text-[var(--qiandu-danger-text)]"
        >
          <span className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            {error}
          </span>
          <button
            type="button"
            onClick={onRetry}
            className="rounded-lg border border-[var(--qiandu-danger-border)] bg-[var(--qiandu-surface)] px-3 py-1 font-medium text-[var(--qiandu-ink)]"
          >
            重试
          </button>
        </div>
      )}
      {analytics && <UsageAnalyticsSummaryCards totals={analytics.totals} />}
      {loading && !analytics && !error && (
        <div className="flex items-center justify-center gap-2 py-12 font-sans text-xs text-[var(--qiandu-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>正在加载用量统计…</span>
        </div>
      )}
      {isEmpty && (
        <div className="rounded-xl border border-dashed border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-6 py-12 text-center font-sans">
          <p className="text-sm font-medium text-[var(--qiandu-ink)]">
            暂无模型调用记录
          </p>
          <p className="mt-1 text-xs text-[var(--qiandu-muted)]">
            在所选时间范围内还没有产生任何 AI 调用。
          </p>
        </div>
      )}
      {analytics && !isEmpty && (
        <div className={loading ? 'opacity-60 transition-opacity' : ''}>
          <UsageAnalyticsChart analytics={analytics} />
        </div>
      )}
      {recentFailuresSlot}
    </section>
  );
}

export function UsageAnalyticsDashboard() {
  const { reloadKey, ...viewProps } = useUsageAnalytics();
  return (
    <UsageAnalyticsDashboardView
      {...viewProps}
      recentFailuresSlot={<UsageRecentFailuresSection reloadKey={reloadKey} />}
    />
  );
}
