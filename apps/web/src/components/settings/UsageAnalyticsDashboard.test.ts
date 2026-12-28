import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  ModelUsageLogEntry,
  UsageAnalyticsResponse,
} from '@qiandu/shared';
import { SettingsSectionNav } from './SettingsSectionNav.tsx';
import {
  UsageAnalyticsDashboardView,
  type UsageAnalyticsDashboardViewProps,
} from './UsageAnalyticsDashboard.tsx';
import { UsageRecentFailuresView } from './UsageRecentFailuresSection.tsx';
import {
  formatReferenceCosts,
  formatTaskTypeLabel,
  formatTokenCount,
} from './usage-analytics-format.ts';

const SAMPLE_DAY_ANALYTICS: UsageAnalyticsResponse = {
  dimension: 'day',
  totals: {
    totalCalls: 12,
    succeededCalls: 10,
    failedCalls: 2,
    canceledCalls: 0,
    estimatedUsageCalls: 1,
    inputTokens: 15_000,
    outputTokens: 4_500,
    cacheHitTokens: 6_000,
    cacheWriteTokens: 1_200,
    cacheHitRate: 6_000 / 22_200,
    successRate: 10 / 12,
    avgLatencyMs: 840,
    referenceCosts: [
      { currency: 'USD', amount: 1.24, pricedCallCount: 8 },
      { currency: 'CNY', amount: 3.5, pricedCallCount: 4 },
    ],
  },
  buckets: [
    {
      key: '2026-12-26',
      label: '2026-12-26',
      totalCalls: 5,
      succeededCalls: 4,
      failedCalls: 1,
      canceledCalls: 0,
      estimatedUsageCalls: 0,
      inputTokens: 7_000,
      outputTokens: 2_000,
      cacheHitTokens: 2_500,
      cacheWriteTokens: 500,
      cacheHitRate: 0.25,
      successRate: 0.8,
      avgLatencyMs: 900,
      referenceCosts: [{ currency: 'USD', amount: 0.64, pricedCallCount: 5 }],
    },
    {
      key: '2026-12-27',
      label: '2026-12-27',
      totalCalls: 7,
      succeededCalls: 6,
      failedCalls: 1,
      canceledCalls: 0,
      estimatedUsageCalls: 1,
      inputTokens: 8_000,
      outputTokens: 2_500,
      cacheHitTokens: 3_500,
      cacheWriteTokens: 700,
      cacheHitRate: 3_500 / 12_200,
      successRate: 6 / 7,
      avgLatencyMs: 797,
      referenceCosts: [
        { currency: 'USD', amount: 0.6, pricedCallCount: 3 },
        { currency: 'CNY', amount: 3.5, pricedCallCount: 4 },
      ],
    },
  ],
};

const EMPTY_ANALYTICS: UsageAnalyticsResponse = {
  dimension: 'day',
  totals: {
    totalCalls: 0,
    succeededCalls: 0,
    failedCalls: 0,
    canceledCalls: 0,
    estimatedUsageCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheWriteTokens: 0,
    cacheHitRate: null,
    successRate: null,
    avgLatencyMs: null,
    referenceCosts: [],
  },
  buckets: [],
};

const SAMPLE_FAILED_LOG: ModelUsageLogEntry = {
  id: 'log-fail-1',
  requestId: 'req-fail-1',
  bookId: 'book-1',
  subTask: 'stage1',
  providerId: 'prov-main',
  modelId: 'gpt-4o',
  protocol: 'openai-chat',
  taskType: 'prep',
  status: 'failed',
  latencyMs: 1250,
  inputTokens: 1200,
  outputTokens: 0,
  cacheHitTokens: 0,
  cacheWriteTokens: 0,
  usageEstimated: false,
  errorCode: 'UPSTREAM_ERROR',
  errorDetailRedacted: 'Upstream 502 with key [REDACTED]',
  createdAt: '2026-12-27T10:15:00.000Z',
};

function makeProps(
  overrides: Partial<UsageAnalyticsDashboardViewProps> = {},
): UsageAnalyticsDashboardViewProps {
  return {
    dimension: 'day',
    activePreset: '30d',
    from: '2026-11-28',
    to: '2026-12-27',
    analytics: SAMPLE_DAY_ANALYTICS,
    loading: false,
    error: null,
    exporting: false,
    exportError: null,
    onSelectDimension: () => undefined,
    onSelectPreset: () => undefined,
    onFromChange: () => undefined,
    onToChange: () => undefined,
    onRetry: () => undefined,
    onExportCsv: () => undefined,
    ...overrides,
  };
}

describe('UsageAnalyticsDashboard', () => {
  it('renders all 5 dimensions, 4 token categories, multi-currency costs, accessible SVG chart, CSV export button, and recent failures', () => {
    const html = renderToStaticMarkup(
      createElement(
        UsageAnalyticsDashboardView,
        makeProps({
          recentFailuresSlot: createElement(UsageRecentFailuresView, {
            logs: [SAMPLE_FAILED_LOG],
            loading: false,
            error: null,
            onRefresh: () => undefined,
            defaultOpen: true,
          }),
        }),
      ),
    );

    // 5 dimension buttons
    for (const label of [
      '按日期',
      '按接入点',
      '按模型',
      '按任务类型',
      '按书籍',
    ]) {
      expect(html).toContain(label);
    }

    // 4 token labels & formatted values
    for (const label of ['输入', '输出', '缓存命中', '缓存写入']) {
      expect(html).toContain(label);
    }
    expect(html).toContain(formatTokenCount(15_000));
    expect(html).toContain(formatTokenCount(4_500));
    expect(html).toContain(formatTokenCount(6_000));
    expect(html).toContain(formatTokenCount(1_200));

    // Multi-currency reference costs rendered separately + footnote
    expect(html).toContain('$1.24 USD · ¥3.50 CNY');
    expect(html).toContain('ACP 订阅额度与未标价本地模型不计入金额');

    // Accessible SVG chart with title & aria-label
    expect(html).toContain('<svg');
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="按日期 Token 用量堆叠柱状图"');
    expect(html).toContain('<title>');

    // Quick range buttons + CSV export button
    expect(html).toContain('近 7 天');
    expect(html).toContain('近 30 天');
    expect(html).toContain('全部时间');
    expect(html).toContain('导出 CSV 明细');

    // Recent failed call details
    expect(html).toContain('最近失败调用');
    expect(html).toContain('备课');
    expect(html).toContain('gpt-4o');
    expect(html).toContain('AI 服务暂时不可用，请稍后重试');
    expect(html).toContain('Upstream 502 with key [REDACTED]');

    // Zero NaN / Infinity
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
  });

  it('renders Chinese task type labels for all 8 GatewayTaskType values in task_type horizontal bar mode', () => {
    const allTasks: ReadonlyArray<readonly [string, string]> = [
      ['prep', '备课'],
      ['learn', '读中回顾'],
      ['post', '读后沉淀'],
      ['review', '日常复习'],
      ['chat', '对话'],
      ['parse', '解析识别'],
      ['classify', '分类检索'],
      ['research', '深化检索'],
    ];
    for (const [key, expectedLabel] of allTasks) {
      expect(formatTaskTypeLabel(key)).toBe(expectedLabel);
    }

    const html = renderToStaticMarkup(
      createElement(
        UsageAnalyticsDashboardView,
        makeProps({
          dimension: 'task_type',
          analytics: {
            ...SAMPLE_DAY_ANALYTICS,
            dimension: 'task_type',
            buckets: allTasks.map(([key]) => ({
              ...SAMPLE_DAY_ANALYTICS.buckets[0]!,
              key,
              label: key,
            })),
          },
        }),
      ),
    );
    for (const [, expectedLabel] of allTasks) {
      expect(html).toContain(expectedLabel);
    }
    expect(html).toContain('任务类型 Token 占比图');
    expect(html).toContain('role="img"');
  });

  it('renders calm empty state with zero NaN or Infinity when totalCalls is 0', () => {
    const html = renderToStaticMarkup(
      createElement(
        UsageAnalyticsDashboardView,
        makeProps({ analytics: EMPTY_ANALYTICS }),
      ),
    );
    expect(html).toContain('暂无模型调用记录');
    expect(html).toContain('—');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
  });

  it('renders SettingsSectionNav with active usage tab pointing to #/settings/usage', () => {
    const html = renderToStaticMarkup(
      createElement(SettingsSectionNav, {
        active: 'usage',
        appVersion: '0.7.3',
      }),
    );
    expect(html).toContain('href="#/settings/usage"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('用量统计');
    expect(html).toContain('当前版本 v0.7.3');
  });

  it('formats multi-currency costs separately without summing across currencies', () => {
    expect(
      formatReferenceCosts([
        { currency: 'USD', amount: 1.24, pricedCallCount: 2 },
        { currency: 'CNY', amount: 3.5, pricedCallCount: 1 },
      ]),
    ).toBe('$1.24 USD · ¥3.50 CNY');
    expect(formatReferenceCosts([])).toBe('—');
  });
});
