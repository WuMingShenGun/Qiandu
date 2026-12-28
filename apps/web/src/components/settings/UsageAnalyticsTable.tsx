import type { UsageAnalyticsResponse } from '@qiandu/shared';
import {
  formatBucketLabel,
  formatLatencyMs,
  formatPercent,
  formatReferenceCosts,
  formatTokenCount,
} from './usage-analytics-format.ts';

interface UsageAnalyticsTableProps {
  readonly colHeader: string;
  readonly analytics: UsageAnalyticsResponse;
}

export function UsageAnalyticsTable({
  colHeader,
  analytics,
}: UsageAnalyticsTableProps) {
  const { dimension, buckets, totals } = analytics;
  return (
    <div className="overflow-x-auto rounded-xl border border-[var(--qiandu-border)]">
      <table className="w-full min-w-[760px] border-collapse font-sans text-xs">
        <thead>
          <tr className="border-b border-[var(--qiandu-border)] bg-[var(--qiandu-wash)] text-left text-[11px] text-[var(--qiandu-muted)]">
            <th className="px-3 py-2 font-medium">{colHeader}</th>
            <th className="px-2.5 py-2 text-right font-medium">调用</th>
            <th className="px-2.5 py-2 text-right font-medium">输入</th>
            <th className="px-2.5 py-2 text-right font-medium">输出</th>
            <th className="px-2.5 py-2 text-right font-medium">缓存命中</th>
            <th className="px-2.5 py-2 text-right font-medium">缓存写入</th>
            <th className="px-2.5 py-2 text-right font-medium">命中率</th>
            <th className="px-2.5 py-2 text-right font-medium">成功率</th>
            <th className="px-2.5 py-2 text-right font-medium">平均耗时</th>
            <th className="px-3 py-2 text-right font-medium">参考花费</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--qiandu-border)] bg-[var(--qiandu-surface)]">
          {buckets.map((bucket) => {
            const label = formatBucketLabel(dimension, bucket);
            return (
              <tr key={bucket.key} className="hover:bg-[var(--qiandu-paper)]">
                <td
                  className="max-w-[190px] truncate px-3 py-2 font-medium text-[var(--qiandu-ink)]"
                  title={label}
                >
                  {label}
                </td>
                <td className="px-2.5 py-2 text-right font-mono text-[var(--qiandu-ink)]">
                  {bucket.totalCalls}
                </td>
                <td className="px-2.5 py-2 text-right font-mono text-[var(--qiandu-ink)]">
                  {formatTokenCount(bucket.inputTokens)}
                </td>
                <td className="px-2.5 py-2 text-right font-mono text-[var(--qiandu-ink)]">
                  {formatTokenCount(bucket.outputTokens)}
                </td>
                <td className="px-2.5 py-2 text-right font-mono text-[var(--qiandu-ink)]">
                  {formatTokenCount(bucket.cacheHitTokens)}
                </td>
                <td className="px-2.5 py-2 text-right font-mono text-[var(--qiandu-ink)]">
                  {formatTokenCount(bucket.cacheWriteTokens)}
                </td>
                <td className="px-2.5 py-2 text-right font-mono text-[var(--qiandu-muted)]">
                  {formatPercent(bucket.cacheHitRate)}
                </td>
                <td className="px-2.5 py-2 text-right font-mono text-[var(--qiandu-muted)]">
                  {formatPercent(bucket.successRate)}
                </td>
                <td className="px-2.5 py-2 text-right font-mono text-[var(--qiandu-muted)]">
                  {formatLatencyMs(bucket.avgLatencyMs)}
                </td>
                <td className="px-3 py-2 text-right font-mono text-[var(--qiandu-ink)]">
                  {formatReferenceCosts(bucket.referenceCosts)}
                </td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr className="border-t border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] font-medium text-[var(--qiandu-ink)]">
            <td className="px-3 py-2">合计</td>
            <td className="px-2.5 py-2 text-right font-mono">
              {totals.totalCalls}
            </td>
            <td className="px-2.5 py-2 text-right font-mono">
              {formatTokenCount(totals.inputTokens)}
            </td>
            <td className="px-2.5 py-2 text-right font-mono">
              {formatTokenCount(totals.outputTokens)}
            </td>
            <td className="px-2.5 py-2 text-right font-mono">
              {formatTokenCount(totals.cacheHitTokens)}
            </td>
            <td className="px-2.5 py-2 text-right font-mono">
              {formatTokenCount(totals.cacheWriteTokens)}
            </td>
            <td className="px-2.5 py-2 text-right font-mono">
              {formatPercent(totals.cacheHitRate)}
            </td>
            <td className="px-2.5 py-2 text-right font-mono">
              {formatPercent(totals.successRate)}
            </td>
            <td className="px-2.5 py-2 text-right font-mono">
              {formatLatencyMs(totals.avgLatencyMs)}
            </td>
            <td className="px-3 py-2 text-right font-mono">
              {formatReferenceCosts(totals.referenceCosts)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
