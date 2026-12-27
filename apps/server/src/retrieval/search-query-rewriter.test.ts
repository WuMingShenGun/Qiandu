import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createManualClock } from '@qiandu/shared';
import { initializeDataDir } from '../storage/data-dir.ts';
import { openDatabase } from '../db/database.ts';
import { loadOrCreateMasterKey } from '../secrets/master-key.ts';
import { createSecretCipher } from '../secrets/crypto.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { createModelCatalogService } from '../models/catalog-service.ts';
import { createModelGatewayService } from '../models/gateway-service.ts';
import { createHybridRetrievalService } from './hybrid-retrieval.ts';
import {
  LOCAL_SEARCH_REWRITE_TIMEOUT_MS,
  rewriteLocalSearchQuery,
} from './search-query-rewriter.ts';

const appRoot = resolve(import.meta.dirname, '../..');
const servers: Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      await new Promise<void>((resolveClose) => {
        srv.closeAllConnections?.();
        srv.close(() => resolveClose());
      });
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function startStub(
  handler: (body: unknown, res: import('node:http').ServerResponse) => void,
) {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      handler(raw ? JSON.parse(raw) : null, res);
    });
  });
  servers.push(srv);
  await new Promise<void>((resolveListen) =>
    srv.listen(0, '127.0.0.1', resolveListen),
  );
  const addr = srv.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-rewriter-'));
  tempDirs.push(dir);
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-27T07:00:00.000Z');
  const masterKey = loadOrCreateMasterKey({ dataDir });
  const cipher = createSecretCipher(masterKey.key);
  const redactor = createSecretRedactor();
  const database = openDatabase({ dataDir, clock });
  const now = clock.toIsoString();
  database.db
    .prepare(
      `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,allow_outbound_content,page_count,import_status,created_at,updated_at)
       VALUES ('book-1','hash-1','认知心理导论','cog.pdf',10,'books/cog.pdf','cognitive',1,1,'readable',?,?)`,
    )
    .run(now, now);
  database.db
    .prepare(
      `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,height,extracted_at)
       VALUES ('book-1',1,'native','1','认知失调是指个体持有相互冲突的信念或行为时产生的心理不适感，通常通过调整态度或合理化行为来解决。','[]',1,50,800,?)`,
    )
    .run(now);
  const catalog = createModelCatalogService({
    db: database.db,
    clock,
    cipher,
    redactor,
  });
  const gateway = createModelGatewayService({
    db: database.db,
    catalogService: catalog,
    clock,
    redactor,
    maxRetries: 0,
  });
  const retrieval = createHybridRetrievalService(database.db, clock);
  retrieval.indexBook('book-1');
  return { database, catalog, gateway, retrieval };
}

describe('rewriteLocalSearchQuery', () => {
  it('rewrites homophones using interactive lane + subTask=local_search_rewrite and enables FTS union recall', async () => {
    const receivedPrompts: string[] = [];
    const baseUrl = await startStub((body, res) => {
      const payload = body as { messages: Array<{ content: string }> };
      receivedPrompts.push(payload.messages[0]?.content ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  rewrittenQuery: '为什么会出现认知失调及其解决机制',
                  ftsTerms: ['认知失调', '解决'],
                  correctedHomophones: [{ from: '任知师调', to: '认知失调' }],
                }),
              },
            },
          ],
        }),
      );
    });
    const fixture = makeFixture();
    try {
      fixture.catalog.createProvider({
        id: 'prov-rewrite',
        displayName: 'Rewrite Fast',
        defaultProtocol: 'openai-chat',
        baseUrl: `${baseUrl}/v1`,
        maxConcurrency: 2,
      });
      fixture.catalog.createModel({
        providerId: 'prov-rewrite',
        modelId: 'fast-rewrite',
        tier: 'fast',
        contextWindow: 32_000,
        maxOutput: 2_048,
        enabled: true,
      });

      const userQuery = '为什么会出现任知师调，它怎么解决？';
      const result = await rewriteLocalSearchQuery({
        db: fixture.database.db,
        appRoot,
        gateway: fixture.gateway,
        requestId: 'chat-req-1',
        bookId: 'book-1',
        bookTitle: '认知心理导论',
        userQuery,
        recentTurns: [
          { role: 'reader', content: '上一章讲了信念冲突。' },
          { role: 'assistant', content: '书中核心概念是认知失调。' },
        ],
        chapterTitles: ['第一章 认知失调与态度改变'],
      });

      expect(receivedPrompts).toHaveLength(1);
      expect(receivedPrompts[0]).toContain('local-search-query.v1');
      expect(receivedPrompts[0]).toContain('任知师调');
      expect(receivedPrompts[0]).toContain('第一章 认知失调与态度改变');
      expect(result).toEqual({
        rewritten: true,
        rewrittenQuery: '为什么会出现认知失调及其解决机制',
        ftsTerms: ['认知失调', '解决'],
        correctedHomophones: [{ from: '任知师调', to: '认知失调' }],
      });

      // Usage log records bookId and subTask=local_search_rewrite.
      const logs = fixture.gateway.listUsageLogs({ bookId: 'book-1' });
      expect(logs).toHaveLength(1);
      expect(logs[0]!.subTask).toBe('local_search_rewrite');
      expect(logs[0]!.taskType).toBe('classify');

      // Union retrieval recalls the exact book chunk with 认知失调.
      const hits = await fixture.retrieval.searchBooks(result.rewrittenQuery, {
        bookId: 'book-1',
        extraLexicalTerms: [userQuery, ...result.ftsTerms],
      });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]!.text).toContain('认知失调');
    } finally {
      fixture.database.close();
    }
  });

  it('silently falls back to the original query after 4s timeout, invalid JSON, or AI disabled', async () => {
    let stubHits = 0;
    const baseUrl = await startStub((_body, res) => {
      stubHits += 1;
      if (stubHits === 1) {
        // Deliberately hang longer than 4,000ms.
        const timer = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        rewrittenQuery: 'should-never-arrive',
                        ftsTerms: ['晚到'],
                        correctedHomophones: [],
                      }),
                    },
                  },
                ],
              }),
            );
          }
        }, 5_000);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'not valid json {{{' } }],
        }),
      );
    });
    const fixture = makeFixture();
    try {
      fixture.catalog.createProvider({
        id: 'prov-slow-rewrite',
        displayName: 'Slow Rewrite',
        defaultProtocol: 'openai-chat',
        baseUrl: `${baseUrl}/v1`,
      });
      fixture.catalog.createModel({
        providerId: 'prov-slow-rewrite',
        modelId: 'fast-slow',
        tier: 'fast',
        contextWindow: 32_000,
        maxOutput: 2_048,
        enabled: true,
      });

      const userQuery = '为什么会出现任知师调？';

      // 1. Timeout at ~4,000ms falls back silently.
      const started = Date.now();
      const timedOut = await rewriteLocalSearchQuery({
        db: fixture.database.db,
        appRoot,
        gateway: fixture.gateway,
        requestId: 'chat-req-timeout',
        bookId: 'book-1',
        bookTitle: '认知心理导论',
        userQuery,
        recentTurns: [],
        chapterTitles: ['第一章 认知失调'],
      });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(
        LOCAL_SEARCH_REWRITE_TIMEOUT_MS - 100,
      );
      expect(elapsed).toBeLessThan(4_900);
      expect(timedOut).toEqual({
        rewritten: false,
        rewrittenQuery: userQuery,
        ftsTerms: [],
        correctedHomophones: [],
      });

      // 2. Invalid JSON falls back silently.
      const invalid = await rewriteLocalSearchQuery({
        db: fixture.database.db,
        appRoot,
        gateway: fixture.gateway,
        requestId: 'chat-req-invalid',
        bookId: 'book-1',
        bookTitle: '认知心理导论',
        userQuery,
        recentTurns: [],
        chapterTitles: [],
      });
      expect(invalid).toEqual({
        rewritten: false,
        rewrittenQuery: userQuery,
        ftsTerms: [],
        correctedHomophones: [],
      });

      // 3. AI disabled skips without hitting upstream.
      const hitsBeforeOff = stubHits;
      fixture.database.db
        .prepare('UPDATE runtime_settings SET ai_enabled = 0 WHERE id = 1')
        .run();
      const disabled = await rewriteLocalSearchQuery({
        db: fixture.database.db,
        appRoot,
        gateway: fixture.gateway,
        requestId: 'chat-req-ai-off',
        bookId: 'book-1',
        bookTitle: '认知心理导论',
        userQuery,
        recentTurns: [],
        chapterTitles: [],
      });
      expect(stubHits).toBe(hitsBeforeOff);
      expect(disabled).toEqual({
        rewritten: false,
        rewrittenQuery: userQuery,
        ftsTerms: [],
        correctedHomophones: [],
      });
    } finally {
      fixture.database.close();
    }
  }, 10_000);
});
