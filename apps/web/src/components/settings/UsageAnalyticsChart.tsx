import type {
  UsageAnalyticsBucket,
  UsageAnalyticsDimension,
  UsageAnalyticsResponse,
} from '@qiandu/shared';
import { UsageAnalyticsTable } from './UsageAnalyticsTable.tsx';
import {
  TOKEN_SERIES,
  formatBucketLabel,
  formatCompactTokenCount,
  formatTokenCount,
  totalBucketTokens,
} from './usage-analytics-format.ts';

function dimensionColumnHeader(dimension: UsageAnalyticsDimension): string {
  switch (dimension) {
    case 'day':
      return '日期';
    case 'provider':
      return '接入点';
    case 'model':
      return '模型';
    case 'task_type':
      return '任务类型';
    case 'book':
      return '书籍';
  }
}

function formatBucketTooltip(
  label: string,
  bucket: UsageAnalyticsBucket,
): string {
  return [
    `${label}（${bucket.totalCalls} 次调用）`,
    `输入: ${formatTokenCount(bucket.inputTokens)}`,
    `输出: ${formatTokenCount(bucket.outputTokens)}`,
    `缓存命中: ${formatTokenCount(bucket.cacheHitTokens)}`,
    `缓存写入: ${formatTokenCount(bucket.cacheWriteTokens)}`,
  ].join('\n');
}

function DailyStackedBarChart({
  buckets,
}: {
  readonly buckets: readonly UsageAnalyticsBucket[];
}) {
  const ordered = [...buckets].sort((a, b) => a.key.localeCompare(b.key));
  const maxTotal = Math.max(...ordered.map((b) => totalBucketTokens(b)), 1);
  const viewWidth = 720;
  const viewHeight = 230;
  const padLeft = 52;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 38;
  const plotW = viewWidth - padLeft - padRight;
  const plotH = viewHeight - padTop - padBottom;
  const slotW = plotW / Math.max(ordered.length, 1);
  const barW = Math.min(44, Math.max(6, slotW * 0.62));
  const xLabelStep = ordered.length > 12 ? Math.ceil(ordered.length / 8) : 1;

  return (
    <div className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3 sm:p-4">
      <svg
        role="img"
        aria-label="按日期 Token 用量堆叠柱状图"
        viewBox={`0 0 ${viewWidth} ${viewHeight}`}
        className="block h-auto w-full font-sans"
      >
        <title>按日期 Token 用量堆叠柱状图</title>
        {[0, 0.5, 1].map((ratio) => {
          const y = padTop + plotH * (1 - ratio);
          return (
            <g key={ratio}>
              <line
                x1={padLeft}
                x2={viewWidth - padRight}
                y1={y}
                y2={y}
                stroke="var(--qiandu-border)"
                strokeWidth={ratio === 0 ? 1 : 0.75}
                strokeDasharray={ratio === 0 ? undefined : '3 3'}
              />
              <text
                x={padLeft - 8}
                y={y + 3.5}
                textAnchor="end"
                fill="var(--qiandu-muted)"
                fontSize={10}
              >
                {formatCompactTokenCount(maxTotal * ratio)}
              </text>
            </g>
          );
        })}
        {ordered.map((bucket, index) => {
          const centerX = padLeft + slotW * index + slotW / 2;
          const x = centerX - barW / 2;
          const label = formatBucketLabel('day', bucket);
          let currentY = padTop + plotH;
          const showXLabel =
            index % xLabelStep === 0 || index === ordered.length - 1;
          const shortLabel = label.length >= 10 ? label.slice(5) : label;
          return (
            <g
              key={bucket.key}
              tabIndex={0}
              role="group"
              aria-label={`${label} 总 Token ${formatTokenCount(totalBucketTokens(bucket))}`}
              className="outline-none focus-visible:opacity-90"
            >
              <title>{formatBucketTooltip(label, bucket)}</title>
              {TOKEN_SERIES.map((series) => {
                const value = bucket[series.key];
                if (!Number.isFinite(value) || value <= 0) return null;
                const h = (value / maxTotal) * plotH;
                currentY -= h;
                return (
                  <rect
                    key={series.key}
                    x={x}
                    y={currentY}
                    width={barW}
                    height={Math.max(h, 0.75)}
                    fill={series.color}
                    rx={1}
                  />
                );
              })}
              {showXLabel && (
                <text
                  x={centerX}
                  y={viewHeight - 14}
                  textAnchor="middle"
                  fill="var(--qiandu-muted)"
                  fontSize={10}
                >
                  {shortLabel}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function HorizontalProportionBars({
  dimension,
  buckets,
}: {
  readonly dimension: UsageAnalyticsDimension;
  readonly buckets: readonly UsageAnalyticsBucket[];
}) {
  const maxTotal = Math.max(...buckets.map((b) => totalBucketTokens(b)), 1);
  return (
    <div
      className="space-y-2.5 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3 sm:p-4"
      aria-label={`${dimensionColumnHeader(dimension)} Token 占比图`}
    >
      {buckets.map((bucket) => {
        const label = formatBucketLabel(dimension, bucket);
        const total = totalBucketTokens(bucket);
        let xCursor = 0;
        return (
          <div key={bucket.key} className="space-y-1 font-sans text-xs">
            <div className="flex items-center justify-between gap-3">
              <span
                className="min-w-0 truncate font-medium text-[var(--qiandu-ink)]"
                title={label}
              >
                {label}
              </span>
              <span className="shrink-0 font-mono text-[11px] text-[var(--qiandu-muted)]">
                {formatTokenCount(total)} Token · {bucket.totalCalls} 次
              </span>
            </div>
            <svg
              role="img"
              aria-label={`${label} Token 构成比例条`}
              viewBox="0 0 100 6"
              preserveAspectRatio="none"
              className="block h-2.5 w-full overflow-hidden rounded-full bg-[var(--qiandu-wash)]"
            >
              <title>{formatBucketTooltip(label, bucket)}</title>
              {TOKEN_SERIES.map((series) => {
                const value = bucket[series.key];
                if (!Number.isFinite(value) || value <= 0) return null;
                const width = (value / maxTotal) * 100;
                const x = xCursor;
                xCursor += width;
                return (
                  <rect
                    key={series.key}
                    x={x}
                    y={0}
                    width={width}
                    height={6}
                    fill={series.color}
                  />
                );
              })}
            </svg>
          </div>
        );
      })}
    </div>
  );
}

export function UsageAnalyticsChart({
  analytics,
}: {
  readonly analytics: UsageAnalyticsResponse;
}) {
  const colHeader = dimensionColumnHeader(analytics.dimension);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-sans text-[11px] text-[var(--qiandu-muted)]">
        {TOKEN_SERIES.map((series) => (
          <span key={series.key} className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="h-2.5 w-2.5 rounded-xs"
              style={{ backgroundColor: series.color }}
            />
            {series.label}
          </span>
        ))}
      </div>
      {analytics.dimension === 'day' ? (
        <DailyStackedBarChart buckets={analytics.buckets} />
      ) : (
        <HorizontalProportionBars
          dimension={analytics.dimension}
          buckets={analytics.buckets}
        />
      )}
      <UsageAnalyticsTable colHeader={colHeader} analytics={analytics} />
    </div>
  );
}
