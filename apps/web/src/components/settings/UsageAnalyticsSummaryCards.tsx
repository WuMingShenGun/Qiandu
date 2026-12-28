import type { UsageAnalyticsResponse } from '@qiandu/shared';
import {
  TOKEN_SERIES,
  formatLatencyMs,
  formatPercent,
  formatReferenceCosts,
  formatTokenCount,
  totalBucketTokens,
} from './usage-analytics-format.ts';

export function UsageAnalyticsSummaryCards({
  totals,
}: {
  readonly totals: UsageAnalyticsResponse['totals'];
}) {
  const totalTokens = totalBucketTokens(totals);
  const completedCalls = totals.succeededCalls + totals.failedCalls;
  return (
    <div className="grid gap-3 font-sans sm:grid-cols-2 lg:grid-cols-4">
      <div className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <p className="text-[11px] font-medium text-[var(--qiandu-muted)]">
          总 Token 明细
        </p>
        <p className="mt-1 font-mono text-lg font-semibold text-[var(--qiandu-ink)]">
          {formatTokenCount(totalTokens)}
        </p>
        <dl className="mt-2 grid grid-cols-2 gap-x-2 gap-y-1 text-[11px]">
          {TOKEN_SERIES.map((series) => (
            <div
              key={series.key}
              className="flex items-center justify-between gap-1"
            >
              <dt className="truncate text-[var(--qiandu-muted)]">
                {series.label}
              </dt>
              <dd className="font-mono text-[var(--qiandu-ink)]">
                {formatTokenCount(totals[series.key])}
              </dd>
            </div>
          ))}
        </dl>
      </div>

      <div className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <p className="text-[11px] font-medium text-[var(--qiandu-muted)]">
          缓存命中率
        </p>
        <p className="mt-1 font-mono text-lg font-semibold text-[var(--qiandu-ink)]">
          {formatPercent(totals.cacheHitRate)}
        </p>
        <p className="mt-2 text-[11px] text-[var(--qiandu-muted)]">
          {totals.cacheHitTokens > 0
            ? `已命中 ${formatTokenCount(totals.cacheHitTokens)} 输入 Token`
            : '暂无缓存命中样本'}
        </p>
      </div>

      <div className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <p className="text-[11px] font-medium text-[var(--qiandu-muted)]">
          调用成功率与平均耗时
        </p>
        <p className="mt-1 flex items-baseline gap-2">
          <span className="font-mono text-lg font-semibold text-[var(--qiandu-ink)]">
            {formatPercent(totals.successRate)}
          </span>
          <span className="font-mono text-[11px] text-[var(--qiandu-muted)]">
            {totals.succeededCalls} / {completedCalls || totals.totalCalls}
          </span>
        </p>
        <p className="mt-2 text-[11px] text-[var(--qiandu-muted)]">
          平均响应耗时：{formatLatencyMs(totals.avgLatencyMs)}
        </p>
      </div>

      <div className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <p className="text-[11px] font-medium text-[var(--qiandu-muted)]">
          参考估算花费
        </p>
        <p className="mt-1 font-mono text-base leading-snug font-semibold text-[var(--qiandu-ink)]">
          {formatReferenceCosts(totals.referenceCosts)}
        </p>
        <p className="mt-2 text-[10px] leading-relaxed text-[var(--qiandu-muted)]">
          基于模型能力表公开单价估算，ACP 订阅额度与未标价本地模型不计入金额
        </p>
      </div>
    </div>
  );
}
