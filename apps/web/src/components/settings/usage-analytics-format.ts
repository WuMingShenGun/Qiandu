import type {
  GatewayTaskType,
  UsageAnalyticsBucket,
  UsageAnalyticsDimension,
  UsageCurrencyCost,
} from '@qiandu/shared';

export type QuickDateRangePreset = '7d' | '30d' | 'all';

interface UsageDimensionMeta {
  readonly key: UsageAnalyticsDimension;
  readonly label: string;
}

export const USAGE_DIMENSIONS: readonly UsageDimensionMeta[] = [
  { key: 'day', label: '按日期' },
  { key: 'provider', label: '按接入点' },
  { key: 'model', label: '按模型' },
  { key: 'task_type', label: '按任务类型' },
  { key: 'book', label: '按书籍' },
];

const TASK_TYPE_LABELS: Readonly<Record<GatewayTaskType, string>> = {
  prep: '备课',
  learn: '读中回顾',
  post: '读后沉淀',
  review: '日常复习',
  chat: '对话',
  parse: '解析识别',
  classify: '分类检索',
  research: '深化检索',
};

interface TokenSeriesMeta {
  readonly key:
    'inputTokens' | 'outputTokens' | 'cacheHitTokens' | 'cacheWriteTokens';
  readonly label: string;
  readonly color: string;
}

export const TOKEN_SERIES: readonly TokenSeriesMeta[] = [
  { key: 'inputTokens', label: '输入', color: 'var(--qiandu-accent)' },
  { key: 'outputTokens', label: '输出', color: 'var(--qiandu-sage)' },
  {
    key: 'cacheHitTokens',
    label: '缓存命中',
    color: 'var(--qiandu-highlight-solid)',
  },
  { key: 'cacheWriteTokens', label: '缓存写入', color: 'var(--qiandu-muted)' },
];

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  USD: '$',
  CNY: '¥',
  JPY: '¥',
  EUR: '€',
  GBP: '£',
};

export function formatTaskTypeLabel(taskType: string): string {
  return (
    (TASK_TYPE_LABELS as Readonly<Record<string, string>>)[taskType] ?? taskType
  );
}

export function formatBucketLabel(
  dimension: UsageAnalyticsDimension,
  bucket: Pick<UsageAnalyticsBucket, 'key' | 'label'>,
): string {
  if (dimension === 'task_type') {
    const labels = TASK_TYPE_LABELS as Readonly<Record<string, string>>;
    return labels[bucket.key] ?? labels[bucket.label] ?? bucket.label;
  }
  if (dimension === 'book') {
    return bucket.label.trim().length > 0 ? bucket.label : '未关联书籍';
  }
  return bucket.label.trim().length > 0 ? bucket.label : bucket.key;
}

export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return '0';
  }
  return Math.round(value).toLocaleString('zh-CN');
}

export function formatCompactTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(Math.round(value));
}

export function formatPercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) {
    return '—';
  }
  const pct = rate * 100;
  if (pct === 0 || pct === 100) {
    return `${pct.toFixed(0)}%`;
  }
  return `${pct.toFixed(1)}%`;
}

export function formatLatencyMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)} s`;
  }
  return `${Math.round(ms)} ms`;
}

function formatCurrencyCost(cost: UsageCurrencyCost): string {
  if (!Number.isFinite(cost.amount)) {
    return `— ${cost.currency}`;
  }
  const code = cost.currency.toUpperCase();
  const symbol = CURRENCY_SYMBOLS[code] ?? '';
  const digits = cost.amount > 0 && cost.amount < 0.01 ? 4 : 2;
  const formatted = cost.amount.toFixed(digits);
  return `${symbol}${formatted} ${code}`;
}

export function formatReferenceCosts(
  costs: readonly UsageCurrencyCost[],
): string {
  if (costs.length === 0) {
    return '—';
  }
  return costs.map((cost) => formatCurrencyCost(cost)).join(' · ');
}

export function totalBucketTokens(
  bucket: Pick<
    UsageAnalyticsBucket,
    'inputTokens' | 'outputTokens' | 'cacheHitTokens' | 'cacheWriteTokens'
  >,
): number {
  const sum =
    bucket.inputTokens +
    bucket.outputTokens +
    bucket.cacheHitTokens +
    bucket.cacheWriteTokens;
  return Number.isFinite(sum) ? sum : 0;
}

function formatLocalDateInput(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function computeQuickDateRange(
  preset: QuickDateRangePreset,
  now = new Date(),
): { readonly from: string; readonly to: string } {
  if (preset === 'all') {
    return { from: '', to: '' };
  }
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(end);
  start.setDate(end.getDate() - (preset === '7d' ? 6 : 29));
  return {
    from: formatLocalDateInput(start),
    to: formatLocalDateInput(end),
  };
}

export function formatUsageTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return parsed.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export function triggerCsvFileDownload(
  filename: string,
  bytes: Uint8Array,
): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: 'text/csv;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1000);
}
