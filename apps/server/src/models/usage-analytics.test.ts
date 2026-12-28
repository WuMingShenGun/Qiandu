import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  MODEL_API_ROUTES,
  USAGE_ANALYTICS_DIMENSIONS,
  createManualClock,
  type ApiErrorBody,
  type GatewayTaskType,
  type ProviderResponse,
  type UsageAnalyticsDimension,
  type UsageAnalyticsResponse,
  type UsageLogStatus,
} from '@qiandu/shared';
import { openDatabase } from '../db/database.ts';
import { createQianduServer, type QianduServer } from '../http/server.ts';
import { createSecretCipher } from '../secrets/crypto.ts';
import { loadOrCreateMasterKey } from '../secrets/master-key.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  GLOBAL_BOOK_BUCKET_KEY,
  GLOBAL_BOOK_BUCKET_LABEL,
  createUsageAnalyticsService,
} from './usage-analytics-service.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createServiceHarness(initialIso = '2026-12-28T04:00:00.000Z') {
  const dataDir = makeTempDir('qiandu-usage-analytics-');
  const layout = initializeDataDir(dataDir);
  const clock = createManualClock(initialIso);
  const database = openDatabase({ dataDir: layout, clock });
  const redactor = createSecretRedactor();
  const service = createUsageAnalyticsService({
    db: database.db,
    clock,
    redactor,
  });
  return {
    dataDir,
    layout,
    database,
    clock,
    redactor,
    service,
  };
}

afterEach(async () => {
  while (runningServers.length > 0) {
    await runningServers.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface FixtureLogRow {
  readonly id: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly taskType: GatewayTaskType;
  readonly subTask?: string | null;
  readonly bookId: string | null;
  readonly status: UsageLogStatus;
  readonly latencyMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheWriteTokens: number;
  readonly usageEstimated: 0 | 1;
  readonly errorCode?: string | null;
  readonly errorDetailRedacted?: string | null;
  readonly createdAt: string;
}

const EXPECTED_SECRET_PLAINTEXT = 'sk-test-super-secret-usage-analytics-987654';

function seedFixtureDataset(
  db: DatabaseSync,
  encryptedApiKey: string,
): readonly FixtureLogRow[] {
  const now = '2026-12-20T00:00:00.000Z';

  db.prepare(
    `INSERT INTO model_providers (
      id, kind, display_name, default_protocol, base_url, protocol_base_urls_json,
      api_key_encrypted, api_key_masked, preset, allow_fallback, max_concurrency,
      enabled, sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'prov-http',
    'http',
    'OpenAI & DeepSeek',
    'openai-chat',
    'https://api.example.invalid/v1',
    '{}',
    encryptedApiKey,
    '****7654',
    null,
    1,
    10,
    1,
    0,
    now,
    now,
  );
  db.prepare(
    `INSERT INTO model_providers (
      id, kind, display_name, default_protocol, base_url, protocol_base_urls_json,
      api_key_encrypted, api_key_masked, preset, allow_fallback, max_concurrency,
      enabled, sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'prov-acp',
    'acp',
    'Local ACP',
    null,
    null,
    '{}',
    null,
    null,
    null,
    0,
    2,
    1,
    1,
    now,
    now,
  );

  const insertModel = db.prepare(
    `INSERT INTO model_catalog (
      id, provider_id, model_id, display_name, protocol, tier,
      context_window, max_output, input_modalities_json, reasoning_levels_json,
      capability_source, unit_price_json, enabled, sort_order, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertModel.run(
    'cat-gpt-usd',
    'prov-http',
    'gpt-usd',
    'GPT USD',
    'openai-chat',
    'standard',
    128000,
    16384,
    '["text"]',
    '["medium"]',
    'manual',
    JSON.stringify({
      inputPerMillion: 2,
      outputPerMillion: 8,
      cacheReadPerMillion: 0.5,
      cacheWritePerMillion: 2.5,
      currency: 'USD',
    }),
    1,
    0,
    now,
    now,
  );
  insertModel.run(
    'cat-ds-cny',
    'prov-http',
    'ds-cny',
    'DeepSeek CNY',
    'openai-chat',
    'fast',
    64000,
    8192,
    '["text"]',
    '["low"]',
    'manual',
    JSON.stringify({
      inputPerMillion: 1,
      outputPerMillion: 4,
      cacheReadPerMillion: 0.25,
      cacheWritePerMillion: 1.5,
      currency: 'CNY',
    }),
    1,
    1,
    now,
    now,
  );
  insertModel.run(
    'cat-acp-free',
    'prov-acp',
    'acp-free',
    'ACP Free',
    null,
    'deep',
    200000,
    16384,
    '["text"]',
    '["high"]',
    'default',
    null,
    1,
    2,
    now,
    now,
  );

  const insertBook = db.prepare(
    `INSERT INTO books (
      id, file_hash, title, original_filename, file_size_bytes, original_pdf_path,
      page_count, import_status, deleted_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertBook.run(
    'book-alpha-0001',
    'hash-alpha',
    '认知阅读',
    'alpha.pdf',
    1024,
    'books/alpha/original.pdf',
    120,
    'readable',
    null,
    now,
    now,
  );
  insertBook.run(
    'book-beta-0002',
    'hash-beta',
    '思考快与慢',
    'beta.pdf',
    2048,
    'books/beta/original.pdf',
    300,
    'readable',
    null,
    now,
    now,
  );

  const models = [
    { providerId: 'prov-http', modelId: 'gpt-usd' },
    { providerId: 'prov-http', modelId: 'ds-cny' },
    { providerId: 'prov-acp', modelId: 'acp-free' },
  ] as const;
  const tasks: readonly GatewayTaskType[] = ['prep', 'chat', 'learn', 'review'];
  const books: readonly (string | null)[] = [
    'book-alpha-0001',
    'book-beta-0002',
    null,
  ];
  const statuses: readonly UsageLogStatus[] = [
    'succeeded',
    'succeeded',
    'failed',
    'canceled',
  ];
  const timestamps = [
    '2026-12-20T16:30:00.000Z', // UTC 12-20, UTC+8 12-21, UTC-5 12-20
    '2026-12-21T02:00:00.000Z', // UTC 12-21, UTC+8 12-21, UTC-5 12-20
    '2026-12-21T18:00:00.000Z', // UTC 12-21, UTC+8 12-22, UTC-5 12-21
  ] as const;

  const insertLog = db.prepare(
    `INSERT INTO model_usage_logs (
      id, request_id, book_id, sub_task, provider_id, model_id, protocol,
      task_type, status, latency_ms, input_tokens, output_tokens,
      cache_hit_tokens, cache_write_tokens, usage_estimated,
      error_code, error_detail_redacted, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const rows: FixtureLogRow[] = [];
  for (let i = 0; i < 20; i += 1) {
    const m = models[i % models.length]!;
    const taskType = tasks[i % tasks.length]!;
    const bookId = books[(i + 1) % books.length]!;
    const status = statuses[i % statuses.length]!;
    const createdAt = timestamps[i % timestamps.length]!;
    const row: FixtureLogRow = {
      id: `log-${String(i + 1).padStart(2, '0')}`,
      providerId: m.providerId,
      modelId: m.modelId,
      taskType,
      subTask: i % 2 === 0 ? 'stage1' : 'stage2',
      bookId,
      status,
      latencyMs: 100 + i * 25,
      inputTokens: 1000 + i * 100,
      outputTokens: 200 + i * 20,
      cacheHitTokens: 300 + i * 15,
      cacheWriteTokens: 50 + i * 5,
      usageEstimated: i % 5 === 0 ? 1 : 0,
      errorCode: status === 'failed' ? 'UPSTREAM_ERROR' : null,
      errorDetailRedacted:
        status === 'failed' ? `Timeout on call ${i + 1}` : null,
      createdAt,
    };
    rows.push(row);
    insertLog.run(
      row.id,
      `req-${row.id}`,
      row.bookId,
      row.subTask ?? null,
      row.providerId,
      row.modelId,
      m.providerId === 'prov-http' ? 'openai-chat' : null,
      row.taskType,
      row.status,
      row.latencyMs,
      row.inputTokens,
      row.outputTokens,
      row.cacheHitTokens,
      row.cacheWriteTokens,
      row.usageEstimated,
      row.errorCode ?? null,
      row.errorDetailRedacted ?? null,
      row.createdAt,
    );
  }
  return rows;
}

function parseRfc4180Csv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i += 1;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      i += 1;
    } else if (ch === '\r' && input[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 2;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else {
      field += ch;
      i += 1;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

describe('usage-analytics-service', () => {
  it('returns zero totals, null rates, and empty buckets on an empty database for every dimension', () => {
    const { database, service } = createServiceHarness();
    try {
      for (const dimension of USAGE_ANALYTICS_DIMENSIONS) {
        const result = service.getAnalytics({
          dimension: dimension as UsageAnalyticsDimension,
        });
        expect(result).toEqual({
          dimension,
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
        });
      }
    } finally {
      database.close();
    }
  });

  it('reconciles all five facets strictly against raw SQL sums, separates currencies, and applies tzOffsetMinutes', () => {
    const harness = createServiceHarness();
    const { database, layout, service } = harness;
    try {
      const masterKey = loadOrCreateMasterKey({ dataDir: layout });
      const cipher = createSecretCipher(masterKey.key);
      const encryptedKey = cipher.encrypt(EXPECTED_SECRET_PLAINTEXT);
      const seededRows = seedFixtureDataset(database.db, encryptedKey);

      const rawSum = database.db
        .prepare(
          `SELECT
            COUNT(*) AS total_calls,
            SUM(input_tokens) AS input_tokens,
            SUM(output_tokens) AS output_tokens,
            SUM(cache_hit_tokens) AS cache_hit_tokens,
            SUM(cache_write_tokens) AS cache_write_tokens,
            SUM(latency_ms) AS latency_sum,
            SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded_calls,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_calls,
            SUM(CASE WHEN status = 'canceled' THEN 1 ELSE 0 END) AS canceled_calls,
            SUM(usage_estimated) AS estimated_calls
          FROM model_usage_logs`,
        )
        .get() as Record<string, number>;

      // Independent hand-checked totals for i = 0..19:
      // input = sum(1000 + 100i) = 20*1000 + 100*190 = 39000
      // output = sum(200 + 20i) = 20*200 + 20*190 = 7800
      // cacheHit = sum(300 + 15i) = 20*300 + 15*190 = 8850
      // cacheWrite = sum(50 + 5i) = 20*50 + 5*190 = 1950
      // latencySum = sum(100 + 25i) = 20*100 + 25*190 = 6750 => avg = 337.5
      // statuses cycle ['succeeded','succeeded','failed','canceled'] x 5 => 10, 5, 5
      expect(rawSum.total_calls).toBe(20);
      expect(rawSum.input_tokens).toBe(39000);
      expect(rawSum.output_tokens).toBe(7800);
      expect(rawSum.cache_hit_tokens).toBe(8850);
      expect(rawSum.cache_write_tokens).toBe(1950);

      for (const dimension of USAGE_ANALYTICS_DIMENSIONS) {
        const res = service.getAnalytics({ dimension, tzOffsetMinutes: 480 });
        expect(res.dimension).toBe(dimension);
        expect(res.totals.totalCalls).toBe(20);
        expect(res.totals.succeededCalls).toBe(10);
        expect(res.totals.failedCalls).toBe(5);
        expect(res.totals.canceledCalls).toBe(5);
        expect(res.totals.estimatedUsageCalls).toBe(4);
        expect(res.totals.inputTokens).toBe(39000);
        expect(res.totals.outputTokens).toBe(7800);
        expect(res.totals.cacheHitTokens).toBe(8850);
        expect(res.totals.cacheWriteTokens).toBe(1950);
        expect(res.totals.cacheHitRate).toBeCloseTo(
          8850 / (39000 + 8850 + 1950),
          12,
        );
        // successRate excludes canceled calls: 10 / (10 + 5)
        expect(res.totals.successRate).toBeCloseTo(10 / 15, 12);
        expect(res.totals.avgLatencyMs).toBeCloseTo(337.5, 12);

        const sum = res.buckets.reduce(
          (acc, bucket) => ({
            totalCalls: acc.totalCalls + bucket.totalCalls,
            succeededCalls: acc.succeededCalls + bucket.succeededCalls,
            failedCalls: acc.failedCalls + bucket.failedCalls,
            canceledCalls: acc.canceledCalls + bucket.canceledCalls,
            estimatedUsageCalls:
              acc.estimatedUsageCalls + bucket.estimatedUsageCalls,
            inputTokens: acc.inputTokens + bucket.inputTokens,
            outputTokens: acc.outputTokens + bucket.outputTokens,
            cacheHitTokens: acc.cacheHitTokens + bucket.cacheHitTokens,
            cacheWriteTokens: acc.cacheWriteTokens + bucket.cacheWriteTokens,
          }),
          {
            totalCalls: 0,
            succeededCalls: 0,
            failedCalls: 0,
            canceledCalls: 0,
            estimatedUsageCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheHitTokens: 0,
            cacheWriteTokens: 0,
          },
        );
        expect(sum).toEqual({
          totalCalls: res.totals.totalCalls,
          succeededCalls: res.totals.succeededCalls,
          failedCalls: res.totals.failedCalls,
          canceledCalls: res.totals.canceledCalls,
          estimatedUsageCalls: res.totals.estimatedUsageCalls,
          inputTokens: res.totals.inputTokens,
          outputTokens: res.totals.outputTokens,
          cacheHitTokens: res.totals.cacheHitTokens,
          cacheWriteTokens: res.totals.cacheWriteTokens,
        });
      }

      // Verify exact separated currency reference costs:
      // gpt-usd (i = 0,3,6,9,12,15,18 -> 7 rows)
      //   input=13300, output=2660, cacheHit=3045, cacheWrite=665
      //   USD = (13300*2 + 2660*8 + 3045*0.5 + 665*2.5) / 1_000_000 = 0.051065
      // ds-cny (i = 1,4,7,10,13,16,19 -> 7 rows)
      //   input=14000, output=2800, cacheHit=3150, cacheWrite=700
      //   CNY = (14000*1 + 2800*4 + 3150*0.25 + 700*1.5) / 1_000_000 = 0.027038 (rounded 6dp from 0.0270375)
      // acp-free (6 rows) excluded from referenceCosts
      const modelView = service.getAnalytics({ dimension: 'model' });
      expect(modelView.totals.referenceCosts).toEqual([
        { currency: 'CNY', amount: 0.027038, pricedCallCount: 7 },
        { currency: 'USD', amount: 0.051065, pricedCallCount: 7 },
      ]);
      const acpBucket = modelView.buckets.find(
        (b) => b.key === 'prov-acp:acp-free',
      );
      expect(acpBucket?.referenceCosts).toEqual([]);
      expect(acpBucket?.totalCalls).toBe(6);

      // Verify global NULL book bucket is present and never dropped.
      const bookView = service.getAnalytics({ dimension: 'book' });
      const globalBucket = bookView.buckets.find(
        (b) => b.key === GLOBAL_BOOK_BUCKET_KEY,
      );
      expect(globalBucket?.label).toBe(GLOBAL_BOOK_BUCKET_LABEL);
      expect(globalBucket?.totalCalls).toBe(7);

      // Verify cross-midnight tzOffsetMinutes shifts day buckets accurately.
      const dayUtc = service.getAnalytics({
        dimension: 'day',
        tzOffsetMinutes: 0,
      });
      const dayShanghai = service.getAnalytics({
        dimension: 'day',
        tzOffsetMinutes: 480,
      });
      expect(dayUtc.buckets.map((b) => [b.key, b.totalCalls])).toEqual([
        ['2026-12-20', 7],
        ['2026-12-21', 13],
      ]);
      expect(dayShanghai.buckets.map((b) => [b.key, b.totalCalls])).toEqual([
        ['2026-12-21', 14],
        ['2026-12-22', 6],
      ]);

      // Verify filters stay strictly reconciled across all 5 dimensions.
      const filteredRows = seededRows.filter(
        (r) =>
          r.providerId === 'prov-http' &&
          r.bookId === null &&
          r.taskType === 'chat',
      );
      const filteredExpectedCalls = filteredRows.length;
      expect(filteredExpectedCalls).toBeGreaterThan(0);
      for (const dimension of USAGE_ANALYTICS_DIMENSIONS) {
        const filtered = service.getAnalytics({
          dimension,
          providerId: 'prov-http',
          bookId: GLOBAL_BOOK_BUCKET_KEY,
          taskType: 'chat',
        });
        expect(filtered.totals.totalCalls).toBe(filteredExpectedCalls);
        const bucketCalls = filtered.buckets.reduce(
          (acc, b) => acc + b.totalCalls,
          0,
        );
        expect(bucketCalls).toBe(filteredExpectedCalls);
      }

      // Verify date-only from/to uses tzOffsetMinutes local calendar day boundaries.
      const onlyDec22Shanghai = service.getAnalytics({
        dimension: 'day',
        from: '2026-12-22',
        to: '2026-12-22',
        tzOffsetMinutes: 480,
      });
      expect(onlyDec22Shanghai.totals.totalCalls).toBe(6);
      expect(onlyDec22Shanghai.buckets.map((b) => b.key)).toEqual([
        '2026-12-22',
      ]);
    } finally {
      database.close();
    }
  });

  it('falls back to 已移除书籍 (<shortId>) for missing and soft-deleted books', () => {
    const { database, service } = createServiceHarness();
    try {
      const now = '2026-12-20T00:00:00.000Z';
      database.db
        .prepare(
          `INSERT INTO books (
            id, file_hash, title, original_filename, file_size_bytes, original_pdf_path,
            page_count, import_status, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'book-softdel-99',
          'hash-softdel',
          'Deleted Title',
          'del.pdf',
          512,
          'books/del/original.pdf',
          10,
          'readable',
          '2026-12-22T00:00:00.000Z',
          now,
          now,
        );
      const insertLog = database.db.prepare(
        `INSERT INTO model_usage_logs (
          id, request_id, book_id, sub_task, provider_id, model_id, protocol,
          task_type, status, latency_ms, input_tokens, output_tokens,
          cache_hit_tokens, cache_write_tokens, usage_estimated,
          error_code, error_detail_redacted, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertLog.run(
        'l1',
        'r1',
        'book-softdel-99',
        null,
        'p1',
        'm1',
        'openai-chat',
        'chat',
        'succeeded',
        50,
        10,
        5,
        0,
        0,
        0,
        null,
        null,
        now,
      );
      insertLog.run(
        'l2',
        'r2',
        'missing-book-abcdef',
        null,
        'p1',
        'm1',
        'openai-chat',
        'chat',
        'canceled',
        50,
        10,
        5,
        0,
        0,
        0,
        null,
        null,
        now,
      );
      const bookView = service.getAnalytics({ dimension: 'book' });
      expect(bookView.buckets).toHaveLength(2);
      const labels = new Map(bookView.buckets.map((b) => [b.key, b.label]));
      expect(labels.get('book-softdel-99')).toBe('已移除书籍 (book-sof)');
      expect(labels.get('missing-book-abcdef')).toBe('已移除书籍 (missing-)');
      // Verify canceled-only bucket has successRate === null (no NaN).
      const missingBucket = bookView.buckets.find(
        (b) => b.key === 'missing-book-abcdef',
      );
      expect(missingBucket?.successRate).toBeNull();
    } finally {
      database.close();
    }
  });

  it('exports UTF-8 BOM CSV with RFC 4180 quoting, formula-injection neutralization, and zero secrets', () => {
    const { database, layout, service } = createServiceHarness();
    try {
      const masterKey = loadOrCreateMasterKey({ dataDir: layout });
      const cipher = createSecretCipher(masterKey.key);
      const encryptedKey = cipher.encrypt(EXPECTED_SECRET_PLAINTEXT);
      seedFixtureDataset(database.db, encryptedKey);

      const dangerousTitle = '=CMD|\' /C calc\'!A0\n"quoted",cell';
      const now = '2026-12-23T01:02:03.000Z';
      database.db
        .prepare(
          `INSERT INTO books (
            id, file_hash, title, original_filename, file_size_bytes, original_pdf_path,
            page_count, import_status, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'book-evil',
          'hash-evil',
          dangerousTitle,
          'evil.pdf',
          100,
          'books/evil/original.pdf',
          1,
          'readable',
          null,
          now,
          now,
        );
      database.db
        .prepare(
          `INSERT INTO model_usage_logs (
            id, request_id, book_id, sub_task, provider_id, model_id, protocol,
            task_type, status, latency_ms, input_tokens, output_tokens,
            cache_hit_tokens, cache_write_tokens, usage_estimated,
            error_code, error_detail_redacted, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'log-evil',
          'req-evil',
          'book-evil',
          '\t=1+1',
          'prov-http',
          'gpt-usd',
          'openai-chat',
          'chat',
          'failed',
          42,
          100,
          50,
          20,
          10,
          0,
          '@ERR',
          '   =SUM(A1:A2)',
          now,
        );

      const exported = service.exportCsv({ tzOffsetMinutes: 480 });
      expect(exported.filename).toBe('qiandu-usage-2026-12-28.csv');
      expect(exported.body[0]).toBe(0xef);
      expect(exported.body[1]).toBe(0xbb);
      expect(exported.body[2]).toBe(0xbf);

      const text = exported.body.subarray(3).toString('utf8');
      expect(text).not.toContain(encryptedKey);
      expect(text).not.toContain(EXPECTED_SECRET_PLAINTEXT);
      expect(text).not.toContain('api_key_encrypted');

      const parsed = parseRfc4180Csv(text);
      expect(parsed).toHaveLength(22); // 1 header + 20 seeded + 1 evil
      expect(parsed[0]).toEqual([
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
      ]);
      for (const row of parsed) {
        expect(row).toHaveLength(20);
      }
      const evilRow = parsed.find((r) => r[1] === 'req-evil');
      expect(evilRow).toBeDefined();
      expect(evilRow![6]).toBe("'\t=1+1");
      expect(evilRow![8]).toBe(`'${dangerousTitle}`);
      expect(evilRow![18]).toBe("'@ERR");
      expect(evilRow![19]).toBe("'   =SUM(A1:A2)");
    } finally {
      database.close();
    }
  });
});

describe('usage-analytics HTTP routes', () => {
  it('enforces auth, validates query params, serves 5-facet analytics, and exports UTF-8 BOM CSV with zero secret leaks', async () => {
    const dataDir = makeTempDir('qiandu-usage-http-data-');
    const webDistDir = makeTempDir('qiandu-usage-http-web-');
    const clock = createManualClock('2026-12-28T04:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerPassword: 'usage-owner-password!',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    // 1. Auth required on both endpoints.
    expect(
      (await fetch(`${url}${MODEL_API_ROUTES.usageAnalytics}`)).status,
    ).toBe(401);
    expect(
      (await fetch(`${url}${MODEL_API_ROUTES.usageExportCsv}`)).status,
    ).toBe(401);

    const loginRes = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'usage-owner-password!' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

    // 2. Method not allowed.
    const postAnalytics = await fetch(
      `${url}${MODEL_API_ROUTES.usageAnalytics}`,
      { method: 'POST', headers: { cookie } },
    );
    expect(postAnalytics.status).toBe(405);
    const postCsv = await fetch(`${url}${MODEL_API_ROUTES.usageExportCsv}`, {
      method: 'POST',
      headers: { cookie },
    });
    expect(postCsv.status).toBe(405);

    // 3. Create provider via HTTP API so service encrypts key & registers secret in redactor.
    const createdProviderRes = await fetch(
      `${url}${MODEL_API_ROUTES.providers}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          id: 'prov-live',
          displayName: 'Live Provider',
          defaultProtocol: 'openai-chat',
          baseUrl: 'https://api.example.invalid/v1',
          apiKey: EXPECTED_SECRET_PLAINTEXT,
        }),
      },
    );
    expect(createdProviderRes.status).toBe(201);
    const createdProvider =
      (await createdProviderRes.json()) as ProviderResponse;
    expect(createdProvider.provider.hasApiKey).toBe(true);

    // Seed priced model, book, and usage logs (including formula injection + secret text in error_detail_redacted).
    const dbPath = join(dataDir, 'db', 'qiandu.sqlite');
    const seedDb = new DatabaseSync(dbPath);
    try {
      const now = '2026-12-27T17:00:00.000Z'; // UTC 12-27, UTC+8 12-28
      seedDb
        .prepare(
          `INSERT INTO model_catalog (
            id, provider_id, model_id, display_name, protocol, tier,
            context_window, max_output, input_modalities_json, reasoning_levels_json,
            capability_source, unit_price_json, enabled, sort_order, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'cat-live-1',
          'prov-live',
          'model-usd',
          'Model USD',
          'openai-chat',
          'standard',
          128000,
          8192,
          '["text"]',
          '["medium"]',
          'manual',
          JSON.stringify({
            inputPerMillion: 5,
            outputPerMillion: 15,
            currency: 'USD',
          }),
          1,
          0,
          now,
          now,
        );
      seedDb
        .prepare(
          `INSERT INTO books (
            id, file_hash, title, original_filename, file_size_bytes, original_pdf_path,
            page_count, import_status, deleted_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'book-http-1',
          'hash-http-1',
          "=CMD|' /C calc'!A0",
          'formula.pdf',
          128,
          'books/http/original.pdf',
          12,
          'readable',
          null,
          now,
          now,
        );
      seedDb
        .prepare(
          `INSERT INTO model_usage_logs (
            id, request_id, book_id, sub_task, provider_id, model_id, protocol,
            task_type, status, latency_ms, input_tokens, output_tokens,
            cache_hit_tokens, cache_write_tokens, usage_estimated,
            error_code, error_detail_redacted, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'http-log-1',
          'http-req-1',
          'book-http-1',
          'stage1',
          'prov-live',
          'model-usd',
          'openai-chat',
          'prep',
          'failed',
          250,
          1000,
          400,
          200,
          50,
          0,
          'UPSTREAM_ERROR',
          `failed with key ${EXPECTED_SECRET_PLAINTEXT}`,
          now,
        );
      seedDb
        .prepare(
          `INSERT INTO model_usage_logs (
            id, request_id, book_id, sub_task, provider_id, model_id, protocol,
            task_type, status, latency_ms, input_tokens, output_tokens,
            cache_hit_tokens, cache_write_tokens, usage_estimated,
            error_code, error_detail_redacted, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'http-log-2',
          'http-req-2',
          null,
          null,
          'prov-live',
          'model-usd',
          'openai-chat',
          'chat',
          'succeeded',
          150,
          2000,
          600,
          500,
          100,
          0,
          null,
          null,
          now,
        );
    } finally {
      seedDb.close();
    }

    // 4. Validation errors return structured 400 VALIDATION_ERROR.
    for (const qs of [
      '?dimension=bogus',
      '?dimension=day&tzOffsetMinutes=900',
      '?dimension=day&tzOffsetMinutes=480.5',
      '?dimension=day&from=2026-02-31',
      '?dimension=day&from=2026-12-30&to=2026-12-01',
      '?dimension=day&taskType=unknown_task',
    ]) {
      const badRes = await fetch(
        `${url}${MODEL_API_ROUTES.usageAnalytics}${qs}`,
        { headers: { cookie } },
      );
      expect(badRes.status, qs).toBe(400);
      const errBody = (await badRes.json()) as ApiErrorBody;
      expect(errBody.error.code, qs).toBe('VALIDATION_ERROR');
    }

    // 5. GET /v1/usage/analytics across all 5 dimensions.
    for (const dimension of USAGE_ANALYTICS_DIMENSIONS) {
      const res = await fetch(
        `${url}${MODEL_API_ROUTES.usageAnalytics}?dimension=${dimension}&tzOffsetMinutes=480`,
        { headers: { cookie } },
      );
      expect(res.status, dimension).toBe(200);
      const body = (await res.json()) as UsageAnalyticsResponse;
      expect(body.dimension).toBe(dimension);
      expect(body.totals.totalCalls).toBe(2);
      expect(body.totals.inputTokens).toBe(3000);
      expect(body.totals.outputTokens).toBe(1000);
      expect(body.totals.cacheHitTokens).toBe(700);
      expect(body.totals.cacheWriteTokens).toBe(150);
      expect(body.totals.referenceCosts).toEqual([
        { currency: 'USD', amount: 0.03, pricedCallCount: 2 },
      ]);
      const sumTokens = body.buckets.reduce(
        (acc, b) => ({
          i: acc.i + b.inputTokens,
          o: acc.o + b.outputTokens,
          h: acc.h + b.cacheHitTokens,
          w: acc.w + b.cacheWriteTokens,
        }),
        { i: 0, o: 0, h: 0, w: 0 },
      );
      expect(sumTokens).toEqual({ i: 3000, o: 1000, h: 700, w: 150 });
    }

    // 6. GET /v1/usage/export.csv returns UTF-8 BOM, headers, neutralized formula, redacted secret.
    const csvRes = await fetch(
      `${url}${MODEL_API_ROUTES.usageExportCsv}?tzOffsetMinutes=480`,
      { headers: { cookie } },
    );
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(csvRes.headers.get('content-disposition')).toBe(
      'attachment; filename="qiandu-usage-2026-12-28.csv"',
    );
    const rawBuf = Buffer.from(await csvRes.arrayBuffer());
    expect(rawBuf[0]).toBe(0xef);
    expect(rawBuf[1]).toBe(0xbb);
    expect(rawBuf[2]).toBe(0xbf);
    const csvText = rawBuf.subarray(3).toString('utf8');
    expect(csvText).not.toContain(EXPECTED_SECRET_PLAINTEXT);
    expect(csvText).not.toContain('api_key_encrypted');
    const parsedCsv = parseRfc4180Csv(csvText);
    expect(parsedCsv).toHaveLength(3);
    const row1 = parsedCsv.find((r) => r[1] === 'http-req-1');
    expect(row1).toBeDefined();
    expect(row1![8]).toBe("'=CMD|' /C calc'!A0");
    expect(row1![19]).toContain('[REDACTED]');

    // 7. HEAD /v1/usage/export.csv returns matching content-length and empty body.
    const headRes = await fetch(
      `${url}${MODEL_API_ROUTES.usageExportCsv}?tzOffsetMinutes=480`,
      { method: 'HEAD', headers: { cookie } },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(Number(headRes.headers.get('content-length'))).toBe(
      rawBuf.byteLength,
    );
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);
  });
});
