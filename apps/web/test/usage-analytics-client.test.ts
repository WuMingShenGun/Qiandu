import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  USAGE_ANALYTICS_DIMENSIONS,
  createManualClock,
  type UsageAnalyticsDimension,
} from '@qiandu/shared';
import { createQianduServer } from '../../server/src/http/server.ts';
import { createCapabilitiesClient } from '../src/lib/capabilities-client.ts';
import { createModelsClient } from '../src/lib/models-client.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('usage analytics client against loopback createQianduServer', () => {
  it('reconciles totals across all 5 dimensions and downloads UTF-8 BOM CSV over real HTTP', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'qiandu-usage-client-'));
    tempDirs.push(dataDir);

    const clock = createManualClock('2026-12-27T17:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock,
      appVersion: 'test',
    });

    const { url } = await server.start();
    try {
      const db = server.getDatabase()!.db;
      const now = clock.toIsoString();

      db.prepare(
        `INSERT INTO model_providers (
          id, kind, display_name, default_protocol, base_url, protocol_base_urls_json,
          api_key_encrypted, preset, allow_fallback, max_concurrency, enabled, sort_order,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'prov-1',
        'http',
        'Alpha Provider',
        'openai-chat',
        'https://api.example.invalid/v1',
        '{}',
        null,
        null,
        0,
        4,
        1,
        0,
        now,
        now,
      );

      db.prepare(
        `INSERT INTO model_catalog (
          id, provider_id, model_id, display_name, protocol, tier,
          context_window, max_output, input_modalities_json, reasoning_levels_json,
          capability_source, unit_price_json, enabled, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'cat-usd-1',
        'prov-1',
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

      db.prepare(
        `INSERT INTO model_catalog (
          id, provider_id, model_id, display_name, protocol, tier,
          context_window, max_output, input_modalities_json, reasoning_levels_json,
          capability_source, unit_price_json, enabled, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'cat-cny-1',
        'prov-1',
        'model-cny',
        'Model CNY',
        'openai-chat',
        'fast',
        64000,
        4096,
        '["text"]',
        '["low"]',
        'manual',
        JSON.stringify({
          inputPerMillion: 2,
          outputPerMillion: 8,
          currency: 'CNY',
        }),
        1,
        1,
        now,
        now,
      );

      db.prepare(
        `INSERT INTO books (
          id, file_hash, title, original_filename, file_size_bytes, original_pdf_path,
          page_count, import_status, deleted_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'book-1',
        'hash-book-1',
        '认知觉醒',
        'cognitive.pdf',
        512,
        'books/book-1/original.pdf',
        20,
        'readable',
        null,
        now,
        now,
      );

      const insertLog = db.prepare(
        `INSERT INTO model_usage_logs (
          id, request_id, book_id, sub_task, provider_id, model_id, protocol,
          task_type, status, latency_ms, input_tokens, output_tokens,
          cache_hit_tokens, cache_write_tokens, usage_estimated,
          error_code, error_detail_redacted, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertLog.run(
        'log-1',
        'req-1',
        'book-1',
        'stage1',
        'prov-1',
        'model-usd',
        'openai-chat',
        'prep',
        'succeeded',
        500,
        1000,
        400,
        200,
        50,
        0,
        null,
        null,
        now,
      );
      insertLog.run(
        'log-2',
        'req-2',
        null,
        null,
        'prov-1',
        'model-cny',
        'openai-chat',
        'chat',
        'failed',
        300,
        2000,
        600,
        500,
        100,
        0,
        'UPSTREAM_ERROR',
        'Upstream timeout [REDACTED]',
        now,
      );

      const loopbackFetch = (input: RequestInfo | URL, init?: RequestInit) =>
        fetch(new URL(String(input), url), init);
      const capabilities = createCapabilitiesClient({
        clock,
        fetchImpl: loopbackFetch,
      });
      const client = createModelsClient({
        capabilities,
        fetchImpl: loopbackFetch,
      });

      const expectedOffset = -new Date().getTimezoneOffset();
      const exportUrl = client.buildUsageExportCsvUrl({
        from: '2026-12-01',
        to: '2026-12-31',
      });
      expect(exportUrl).toContain('/v1/usage/export.csv?');
      expect(exportUrl).toContain(
        `tzOffsetMinutes=${expectedOffset === 0 ? 0 : expectedOffset}`,
      );

      const totalsByDim: Array<{
        dimension: UsageAnalyticsDimension;
        totalCalls: number;
        inputTokens: number;
        outputTokens: number;
        cacheHitTokens: number;
        cacheWriteTokens: number;
      }> = [];

      for (const dimension of USAGE_ANALYTICS_DIMENSIONS) {
        const res = await client.getUsageAnalytics({
          dimension,
          tzOffsetMinutes: 480,
        });
        expect(res.dimension).toBe(dimension);
        expect(res.totals.totalCalls).toBe(2);
        expect(res.totals.succeededCalls).toBe(1);
        expect(res.totals.failedCalls).toBe(1);
        expect(res.totals.inputTokens).toBe(3000);
        expect(res.totals.outputTokens).toBe(1000);
        expect(res.totals.cacheHitTokens).toBe(700);
        expect(res.totals.cacheWriteTokens).toBe(150);
        expect(res.totals.referenceCosts.map((c) => c.currency).sort()).toEqual(
          ['CNY', 'USD'],
        );

        const bucketSum = res.buckets.reduce(
          (acc, bucket) => ({
            calls: acc.calls + bucket.totalCalls,
            input: acc.input + bucket.inputTokens,
            output: acc.output + bucket.outputTokens,
            hit: acc.hit + bucket.cacheHitTokens,
            write: acc.write + bucket.cacheWriteTokens,
          }),
          { calls: 0, input: 0, output: 0, hit: 0, write: 0 },
        );
        expect(bucketSum).toEqual({
          calls: 2,
          input: 3000,
          output: 1000,
          hit: 700,
          write: 150,
        });
        totalsByDim.push({
          dimension,
          totalCalls: res.totals.totalCalls,
          inputTokens: res.totals.inputTokens,
          outputTokens: res.totals.outputTokens,
          cacheHitTokens: res.totals.cacheHitTokens,
          cacheWriteTokens: res.totals.cacheWriteTokens,
        });
      }
      expect(totalsByDim).toHaveLength(5);

      const exported = await client.downloadUsageExportCsv({
        tzOffsetMinutes: 480,
      });
      expect(exported.filename).toBe('qiandu-usage-2026-12-28.csv');
      expect(exported.bytes[0]).toBe(0xef);
      expect(exported.bytes[1]).toBe(0xbb);
      expect(exported.bytes[2]).toBe(0xbf);
      const csvText = new TextDecoder('utf-8').decode(
        exported.bytes.subarray(3),
      );
      expect(csvText).toContain('req-1');
      expect(csvText).toContain('req-2');
      expect(csvText).toContain('认知觉醒');
      expect(csvText).toContain('Upstream timeout [REDACTED]');
    } finally {
      await server.stop();
    }
  });
});
