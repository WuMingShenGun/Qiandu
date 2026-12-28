import type { DatabaseSync } from 'node:sqlite';
import {
  GATEWAY_TASK_TYPES,
  USAGE_ANALYTICS_DIMENSIONS,
  type Clock,
  type GatewayTaskType,
  type ModelUnitPrice,
  type UsageAnalyticsBucket,
  type UsageAnalyticsDimension,
  type UsageAnalyticsQuery,
  type UsageAnalyticsResponse,
  type UsageCurrencyCost,
  type UsageLogStatus,
} from '@qiandu/shared';
import type { SecretRedactor } from '../secrets/redaction.ts';
import { ModelServiceError } from './errors.ts';

export const GLOBAL_BOOK_BUCKET_KEY = '__global__';
export const GLOBAL_BOOK_BUCKET_LABEL = '全局 / 未绑定书籍';
const MAX_TZ_OFFSET_MINUTES = 840;

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const FORMULA_INJECTION_PATTERN = /^[=+\-@\t\r]/;
const CSV_BOM = '\uFEFF';
const CSV_HEADER_COLUMNS = [
  'created_at',
  'request_id',
  'provider_id',
  'provider_name',
  'model_id',
  'task_type',
  'sub_task',
  'book_id',
  'book_title',
  'status',
  'input_tokens',
  'output_tokens',
  'cache_hit_tokens',
  'cache_write_tokens',
  'usage_estimated',
  'latency_ms',
  'reference_cost',
  'currency',
  'error_code',
  'error_detail_redacted',
] as const;

interface UsageAnalyticsRow {
  readonly id: string;
  readonly request_id: string | null;
  readonly provider_id: string;
  readonly provider_name: string | null;
  readonly model_id: string;
  readonly model_display_name: string | null;
  readonly unit_price_json: string | null;
  readonly task_type: GatewayTaskType;
  readonly sub_task: string | null;
  readonly book_id: string | null;
  readonly book_title: string | null;
  readonly book_deleted_at: string | null;
  readonly status: UsageLogStatus;
  readonly latency_ms: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_hit_tokens: number;
  readonly cache_write_tokens: number;
  readonly usage_estimated: number;
  readonly error_code: string | null;
  readonly error_detail_redacted: string | null;
  readonly created_at: string;
}

interface ParsedUnitPrice {
  readonly currency: string;
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cacheReadPerMillion: number;
  readonly cacheWritePerMillion: number;
}

interface CostAccumulator {
  amount: number;
  pricedCallCount: number;
}

interface BucketAccumulator {
  readonly key: string;
  readonly label: string;
  totalCalls: number;
  succeededCalls: number;
  failedCalls: number;
  canceledCalls: number;
  estimatedUsageCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheWriteTokens: number;
  latencySumMs: number;
  readonly costsByCurrency: Map<string, CostAccumulator>;
}

interface UsageFilterParams {
  readonly from?: string;
  readonly to?: string;
  readonly providerId?: string;
  readonly bookId?: string;
  readonly taskType?: GatewayTaskType;
  readonly tzOffsetMinutes?: number;
}

interface UsageAnalyticsServiceOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly redactor: SecretRedactor;
}

interface UsageCsvExportResult {
  readonly filename: string;
  readonly body: Buffer;
}

function validationError(message: string): ModelServiceError {
  return new ModelServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: 'network',
    message,
    retryable: false,
  });
}

function roundTo6(value: number): number {
  const rounded = Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
  return rounded === 0 ? 0 : rounded;
}

function validateTzOffsetMinutes(raw: number | undefined): number {
  if (raw === undefined) {
    return 0;
  }
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    Math.abs(raw) > MAX_TZ_OFFSET_MINUTES
  ) {
    throw validationError(
      `Query parameter "tzOffsetMinutes" must be an integer in [-${MAX_TZ_OFFSET_MINUTES}, ${MAX_TZ_OFFSET_MINUTES}].`,
    );
  }
  return raw;
}

function validateDimension(
  raw: UsageAnalyticsDimension,
): UsageAnalyticsDimension {
  if (!USAGE_ANALYTICS_DIMENSIONS.includes(raw)) {
    throw validationError(
      `Query parameter "dimension" must be one of: ${USAGE_ANALYTICS_DIMENSIONS.join(', ')}.`,
    );
  }
  return raw;
}

function parseDateBound(
  raw: string | undefined,
  bound: 'from' | 'to',
  tzOffsetMinutes: number,
): number | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const dateOnly = DATE_ONLY_PATTERN.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      throw validationError(
        `Query parameter "${bound}" is not a valid calendar date: "${raw}".`,
      );
    }
    const utcBase =
      bound === 'from'
        ? Date.UTC(year, month - 1, day, 0, 0, 0, 0)
        : Date.UTC(year, month - 1, day, 23, 59, 59, 999);
    return utcBase - tzOffsetMinutes * 60_000;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    throw validationError(
      `Query parameter "${bound}" must be an ISO timestamp or YYYY-MM-DD date.`,
    );
  }
  return parsedMs;
}

function formatLocalDay(timestampMs: number, tzOffsetMinutes: number): string {
  return new Date(timestampMs + tzOffsetMinutes * 60_000)
    .toISOString()
    .slice(0, 10);
}

function parseUnitPrice(raw: string | null): ParsedUnitPrice | null {
  if (!raw) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const price = parsed as ModelUnitPrice;
  const input = finiteNonNegative(price.inputPerMillion);
  const output = finiteNonNegative(price.outputPerMillion);
  const cacheRead = finiteNonNegative(price.cacheReadPerMillion);
  const cacheWrite = finiteNonNegative(price.cacheWritePerMillion);
  if (
    input === null &&
    output === null &&
    cacheRead === null &&
    cacheWrite === null
  ) {
    return null;
  }
  const currency =
    typeof price.currency === 'string' && price.currency.trim().length > 0
      ? price.currency.trim().toUpperCase()
      : 'USD';
  return {
    currency,
    inputPerMillion: input ?? 0,
    outputPerMillion: output ?? 0,
    cacheReadPerMillion: cacheRead ?? 0,
    cacheWritePerMillion: cacheWrite ?? 0,
  };
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function computeRowReferenceCost(
  row: UsageAnalyticsRow,
): { readonly currency: string; readonly amount: number } | null {
  const price = parseUnitPrice(row.unit_price_json);
  if (!price) {
    return null;
  }
  const amount =
    (row.input_tokens * price.inputPerMillion +
      row.output_tokens * price.outputPerMillion +
      row.cache_hit_tokens * price.cacheReadPerMillion +
      row.cache_write_tokens * price.cacheWritePerMillion) /
    1_000_000;
  return {
    currency: price.currency,
    amount,
  };
}

function resolveBookLabel(row: UsageAnalyticsRow): string {
  if (row.book_id === null) {
    return GLOBAL_BOOK_BUCKET_LABEL;
  }
  if (row.book_title !== null && row.book_deleted_at === null) {
    return row.book_title;
  }
  return `已移除书籍 (${row.book_id.slice(0, 8)})`;
}

function resolveBucketIdentity(
  row: UsageAnalyticsRow,
  dimension: UsageAnalyticsDimension,
  createdAtMs: number,
  tzOffsetMinutes: number,
): { readonly key: string; readonly label: string } {
  switch (dimension) {
    case 'day': {
      const day = Number.isFinite(createdAtMs)
        ? formatLocalDay(createdAtMs, tzOffsetMinutes)
        : row.created_at.slice(0, 10);
      return { key: day, label: day };
    }
    case 'provider':
      return {
        key: row.provider_id,
        label: row.provider_name ?? row.provider_id,
      };
    case 'model':
      return {
        key: `${row.provider_id}:${row.model_id}`,
        label: row.model_display_name ?? row.model_id,
      };
    case 'task_type':
      return {
        key: row.task_type,
        label: row.task_type,
      };
    case 'book':
      if (row.book_id === null) {
        return { key: GLOBAL_BOOK_BUCKET_KEY, label: GLOBAL_BOOK_BUCKET_LABEL };
      }
      return { key: row.book_id, label: resolveBookLabel(row) };
  }
}

function createAccumulator(key: string, label: string): BucketAccumulator {
  return {
    key,
    label,
    totalCalls: 0,
    succeededCalls: 0,
    failedCalls: 0,
    canceledCalls: 0,
    estimatedUsageCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheWriteTokens: 0,
    latencySumMs: 0,
    costsByCurrency: new Map<string, CostAccumulator>(),
  };
}

function addRowToAccumulator(
  acc: BucketAccumulator,
  row: UsageAnalyticsRow,
  cost: { readonly currency: string; readonly amount: number } | null,
): void {
  acc.totalCalls += 1;
  if (row.status === 'succeeded') {
    acc.succeededCalls += 1;
  } else if (row.status === 'failed') {
    acc.failedCalls += 1;
  } else if (row.status === 'canceled') {
    acc.canceledCalls += 1;
  }
  if (row.usage_estimated === 1) {
    acc.estimatedUsageCalls += 1;
  }
  acc.inputTokens += row.input_tokens;
  acc.outputTokens += row.output_tokens;
  acc.cacheHitTokens += row.cache_hit_tokens;
  acc.cacheWriteTokens += row.cache_write_tokens;
  acc.latencySumMs += row.latency_ms;
  if (cost) {
    const existing = acc.costsByCurrency.get(cost.currency);
    if (existing) {
      existing.amount += cost.amount;
      existing.pricedCallCount += 1;
    } else {
      acc.costsByCurrency.set(cost.currency, {
        amount: cost.amount,
        pricedCallCount: 1,
      });
    }
  }
}

function finalizeReferenceCosts(
  costsByCurrency: ReadonlyMap<string, CostAccumulator>,
): readonly UsageCurrencyCost[] {
  return Array.from(costsByCurrency.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, entry]) => ({
      currency,
      amount: roundTo6(entry.amount),
      pricedCallCount: entry.pricedCallCount,
    }));
}

function finalizeMetrics(
  acc: BucketAccumulator,
): Omit<UsageAnalyticsBucket, 'key' | 'label'> {
  const cacheDenominator =
    acc.inputTokens + acc.cacheHitTokens + acc.cacheWriteTokens;
  const outcomeDenominator = acc.succeededCalls + acc.failedCalls;
  return {
    totalCalls: acc.totalCalls,
    succeededCalls: acc.succeededCalls,
    failedCalls: acc.failedCalls,
    canceledCalls: acc.canceledCalls,
    estimatedUsageCalls: acc.estimatedUsageCalls,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheHitTokens: acc.cacheHitTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    cacheHitRate:
      cacheDenominator === 0 ? null : acc.cacheHitTokens / cacheDenominator,
    // Excludes canceled calls so reader-aborted streams do not distort reliability.
    successRate:
      outcomeDenominator === 0 ? null : acc.succeededCalls / outcomeDenominator,
    avgLatencyMs:
      acc.totalCalls === 0 ? null : acc.latencySumMs / acc.totalCalls,
    referenceCosts: finalizeReferenceCosts(acc.costsByCurrency),
  };
}

function compareBuckets(
  a: UsageAnalyticsBucket,
  b: UsageAnalyticsBucket,
  dimension: UsageAnalyticsDimension,
): number {
  if (dimension === 'day') {
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  }
  const tokensA =
    a.inputTokens + a.outputTokens + a.cacheHitTokens + a.cacheWriteTokens;
  const tokensB =
    b.inputTokens + b.outputTokens + b.cacheHitTokens + b.cacheWriteTokens;
  if (tokensA !== tokensB) {
    return tokensB - tokensA;
  }
  if (a.totalCalls !== b.totalCalls) {
    return b.totalCalls - a.totalCalls;
  }
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function escapeCsvCell(
  value: string | number | null | undefined,
  options?: { readonly isNumeric?: boolean },
): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (options?.isNumeric) {
    return String(value);
  }
  const raw = String(value);
  const safe =
    FORMULA_INJECTION_PATTERN.test(raw) ||
    FORMULA_INJECTION_PATTERN.test(raw.trimStart())
      ? `'${raw}`
      : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function createUsageAnalyticsService(
  options: UsageAnalyticsServiceOptions,
) {
  const { db, clock, redactor } = options;

  function queryFilteredRows(filters?: UsageFilterParams): {
    readonly tzOffsetMinutes: number;
    readonly rows: readonly {
      readonly row: UsageAnalyticsRow;
      readonly createdAtMs: number;
    }[];
  } {
    const tzOffsetMinutes = validateTzOffsetMinutes(filters?.tzOffsetMinutes);
    const fromMs = parseDateBound(filters?.from, 'from', tzOffsetMinutes);
    const toMs = parseDateBound(filters?.to, 'to', tzOffsetMinutes);
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      throw validationError(
        'Query parameter "from" must not be later than "to".',
      );
    }

    const clauses: string[] = [];
    const params: string[] = [];

    if (filters?.providerId && filters.providerId.length > 0) {
      clauses.push('l.provider_id = ?');
      params.push(filters.providerId);
    }
    if (filters?.bookId && filters.bookId.length > 0) {
      if (filters.bookId === GLOBAL_BOOK_BUCKET_KEY) {
        clauses.push('l.book_id IS NULL');
      } else {
        clauses.push('l.book_id = ?');
        params.push(filters.bookId);
      }
    }
    if (filters?.taskType !== undefined) {
      if (!GATEWAY_TASK_TYPES.includes(filters.taskType)) {
        throw validationError(`Invalid taskType filter "${filters.taskType}".`);
      }
      clauses.push('l.task_type = ?');
      params.push(filters.taskType);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rawRows = db
      .prepare(
        `SELECT
          l.id,
          l.request_id,
          l.provider_id,
          p.display_name AS provider_name,
          l.model_id,
          mc.display_name AS model_display_name,
          mc.unit_price_json AS unit_price_json,
          l.task_type,
          l.sub_task,
          l.book_id,
          b.title AS book_title,
          b.deleted_at AS book_deleted_at,
          l.status,
          l.latency_ms,
          l.input_tokens,
          l.output_tokens,
          l.cache_hit_tokens,
          l.cache_write_tokens,
          l.usage_estimated,
          l.error_code,
          l.error_detail_redacted,
          l.created_at
        FROM model_usage_logs l
        LEFT JOIN model_providers p ON p.id = l.provider_id
        LEFT JOIN model_catalog mc
          ON mc.provider_id = l.provider_id AND mc.model_id = l.model_id
        LEFT JOIN books b ON b.id = l.book_id
        ${whereSql}
        ORDER BY l.created_at DESC, l.rowid DESC`,
      )
      .all(...params) as unknown as UsageAnalyticsRow[];

    const matched: Array<{
      readonly row: UsageAnalyticsRow;
      readonly createdAtMs: number;
    }> = [];
    for (const row of rawRows) {
      const createdAtMs = Date.parse(row.created_at);
      if (
        fromMs !== null &&
        (!Number.isFinite(createdAtMs) || createdAtMs < fromMs)
      ) {
        continue;
      }
      if (
        toMs !== null &&
        (!Number.isFinite(createdAtMs) || createdAtMs > toMs)
      ) {
        continue;
      }
      matched.push({ row, createdAtMs });
    }

    return { tzOffsetMinutes, rows: matched };
  }

  function getAnalytics(query: UsageAnalyticsQuery): UsageAnalyticsResponse {
    const dimension = validateDimension(query.dimension);
    const { tzOffsetMinutes, rows } = queryFilteredRows(query);

    const totalsAcc = createAccumulator('__totals__', '__totals__');
    const bucketMap = new Map<string, BucketAccumulator>();

    for (const { row, createdAtMs } of rows) {
      const cost = computeRowReferenceCost(row);
      addRowToAccumulator(totalsAcc, row, cost);

      const { key, label } = resolveBucketIdentity(
        row,
        dimension,
        createdAtMs,
        tzOffsetMinutes,
      );
      let bucket = bucketMap.get(key);
      if (!bucket) {
        bucket = createAccumulator(key, label);
        bucketMap.set(key, bucket);
      }
      addRowToAccumulator(bucket, row, cost);
    }

    const buckets: UsageAnalyticsBucket[] = Array.from(bucketMap.values())
      .map((acc) => ({
        key: acc.key,
        label: acc.label,
        ...finalizeMetrics(acc),
      }))
      .sort((a, b) => compareBuckets(a, b, dimension));

    return {
      dimension,
      totals: finalizeMetrics(totalsAcc),
      buckets,
    };
  }

  function exportCsv(filters?: UsageFilterParams): UsageCsvExportResult {
    const { tzOffsetMinutes, rows } = queryFilteredRows(filters);
    const lines: string[] = [CSV_HEADER_COLUMNS.join(',')];

    for (const { row } of rows) {
      const cost = computeRowReferenceCost(row);
      const bookTitle = row.book_id === null ? '' : resolveBookLabel(row);
      const cells = [
        escapeCsvCell(row.created_at),
        escapeCsvCell(
          row.request_id !== null ? redactor.redact(row.request_id) : '',
        ),
        escapeCsvCell(row.provider_id),
        escapeCsvCell(row.provider_name ?? row.provider_id),
        escapeCsvCell(row.model_id),
        escapeCsvCell(row.task_type),
        escapeCsvCell(row.sub_task ?? ''),
        escapeCsvCell(row.book_id ?? ''),
        escapeCsvCell(bookTitle),
        escapeCsvCell(row.status),
        escapeCsvCell(row.input_tokens, { isNumeric: true }),
        escapeCsvCell(row.output_tokens, { isNumeric: true }),
        escapeCsvCell(row.cache_hit_tokens, { isNumeric: true }),
        escapeCsvCell(row.cache_write_tokens, { isNumeric: true }),
        escapeCsvCell(row.usage_estimated, { isNumeric: true }),
        escapeCsvCell(row.latency_ms, { isNumeric: true }),
        escapeCsvCell(cost ? roundTo6(cost.amount) : '', {
          isNumeric: Boolean(cost),
        }),
        escapeCsvCell(cost ? cost.currency : ''),
        escapeCsvCell(
          row.error_code !== null ? redactor.redact(row.error_code) : '',
        ),
        escapeCsvCell(
          row.error_detail_redacted !== null
            ? redactor.redact(row.error_detail_redacted)
            : '',
        ),
      ];
      lines.push(cells.join(','));
    }

    const nowMs = Date.parse(clock.toIsoString());
    const dateStamp = formatLocalDay(
      Number.isFinite(nowMs) ? nowMs : 0,
      tzOffsetMinutes,
    );
    const csvContent = `${CSV_BOM}${lines.join('\r\n')}\r\n`;
    return {
      filename: `qiandu-usage-${dateStamp}.csv`,
      body: Buffer.from(csvContent, 'utf8'),
    };
  }

  return {
    getAnalytics,
    exportCsv,
  };
}

export type UsageAnalyticsService = ReturnType<
  typeof createUsageAnalyticsService
>;
