import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createManualClock } from '@qiandu/shared';
import { openDatabase } from '../db/database.ts';
import { createModelCatalogService } from '../models/catalog-service.ts';
import { createModelGatewayService } from '../models/gateway-service.ts';
import { createSecretCipher } from '../secrets/crypto.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createCognitiveArchetypeService } from './cognitive-archetype-service.ts';

const appRoot = resolve(import.meta.dirname, '../..');
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function setupHarness(options?: {
  readonly registerFastModel?: boolean;
  readonly timeoutMs?: number;
  readonly responder?: (
    prompt: string,
    signal: AbortSignal,
  ) => Promise<string> | string;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-archetype-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-27T05:00:00.000Z');
  const database = openDatabase({ dataDir, clock });
  cleanups.push(() => database.close());
  const redactor = createSecretRedactor();
  const cipher = createSecretCipher(Buffer.alloc(32, 7));

  const prompts: string[] = [];
  const stub = createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    const parsed = JSON.parse(rawBody) as {
      messages: Array<{ content: string }>;
    };
    const prompt = parsed.messages[0]?.content ?? '';
    prompts.push(prompt);
    try {
      const content = options?.responder
        ? await options.responder(prompt, controller.signal)
        : '{"cognitiveArchetype":"system_tech","reason":"Distributed systems."}';
      if (controller.signal.aborted || res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { role: 'assistant', content },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    } catch {
      if (!res.destroyed) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stub error' } }));
      }
    }
  });
  await new Promise<void>((done) => stub.listen(0, '127.0.0.1', done));
  cleanups.push(async () => {
    stub.closeAllConnections();
    await new Promise<void>((done) => stub.close(() => done()));
  });
  const address = stub.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected loopback port');
  }

  const catalogService = createModelCatalogService({
    db: database.db,
    clock,
    cipher,
    redactor,
  });
  if (options?.registerFastModel !== false) {
    catalogService.createProvider({
      id: 'loop',
      displayName: 'Loopback',
      defaultProtocol: 'openai-chat',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'local-test-archetype-key',
    });
    catalogService.createModel({
      providerId: 'loop',
      modelId: 'fast-model',
      tier: 'fast',
      contextWindow: 32000,
      maxOutput: 2048,
      enabled: true,
    });
  }
  const gateway = createModelGatewayService({
    db: database.db,
    catalogService,
    clock,
    redactor,
    maxRetries: 0,
  });
  const warnings: string[] = [];
  const service = createCognitiveArchetypeService({
    db: database.db,
    clock,
    gateway,
    appRoot,
    timeoutMs: options?.timeoutMs,
    logger: { warn: (message) => warnings.push(message) },
  });
  cleanups.push(() => service.shutdown());

  function seedBook(params: {
    id: string;
    title: string;
    readingMode?: 'cognitive' | 'reflective';
    cognitiveArchetype?: string;
    archetypeConfirmed?: 0 | 1;
    allowOutboundContent?: 0 | 1;
    chapters?: string[];
    pages?: string[];
  }) {
    const now = clock.toIsoString();
    database.db
      .prepare(
        `INSERT INTO books (
          id, file_hash, title, original_filename, file_size_bytes,
          original_pdf_path, reading_mode, cognitive_archetype, archetype_confirmed,
          allow_outbound_content, import_status, page_count, created_at, updated_at
        ) VALUES (?, ?, ?, 'book.pdf', 1024, 'books/book.pdf', ?, ?, ?, ?, 'readable', ?, ?, ?)`,
      )
      .run(
        params.id,
        `hash-${params.id}`,
        params.title,
        params.readingMode ?? 'cognitive',
        params.cognitiveArchetype ?? 'general',
        params.archetypeConfirmed ?? 0,
        params.allowOutboundContent ?? 1,
        params.pages?.length ?? 0,
        now,
        now,
      );
    for (const [index, title] of (params.chapters ?? []).entries()) {
      database.db
        .prepare(
          `INSERT INTO book_chapters (
            id, book_id, chapter_index, title, level,
            start_physical_page, end_physical_page, start_printed_page, end_printed_page,
            source, confidence, created_at
          ) VALUES (?, ?, ?, ?, 1, 1, 1, '1', '1', 'outline', 1, ?)`,
        )
        .run(`${params.id}-ch-${index}`, params.id, index, title, now);
    }
    const insertPage = database.db.prepare(
      `INSERT INTO book_pages (
        book_id, physical_page, layer_type, printed_page, canonical_text,
        paragraphs_json, has_native_text, char_count, extracted_at
      ) VALUES (?, ?, 'native', ?, ?, '[]', 1, ?, ?)`,
    );
    for (const [index, text] of (params.pages ?? []).entries()) {
      const page = index + 1;
      insertPage.run(params.id, page, String(page), text, text.length, now);
    }
  }

  return { db: database.db, service, seedBook, prompts, warnings, clock };
}

describe('cognitiveArchetypeService', () => {
  it('infers archetype for unconfirmed cognitive book, keeps archetype_confirmed=0, and logs parse/infer_archetype usage', async () => {
    const { db, service, seedBook, prompts } = await setupHarness({
      responder: () =>
        '{"cognitiveArchetype":"system_tech","reason":"Architecture and replication protocols."}',
    });
    const longPage = 'A'.repeat(5000);
    seedBook({
      id: 'b-cog',
      title: 'Distributed Data Systems',
      chapters: ['1. Replication', '2. Partitioning'],
      pages: [
        longPage,
        'B'.repeat(5000),
        'C'.repeat(5000),
        'PAGE_FOUR_IGNORED',
      ],
    });

    const result = await service.inferBookArchetypeIfNeeded('b-cog');
    expect(result).toBe('system_tech');
    expect(prompts).toHaveLength(1);
    const prompt = prompts[0]!;
    expect(prompt).toContain('Task cognitive-infer-archetype.v1');
    const jsonMarker = prompt.indexOf('INPUT JSON\n');
    expect(jsonMarker).toBeGreaterThan(-1);
    const payload = JSON.parse(
      prompt.slice(jsonMarker + 'INPUT JSON\n'.length),
    ) as {
      title: string;
      chapters: string[];
      openingPagesText: string;
    };
    expect(payload.title).toBe('Distributed Data Systems');
    expect(payload.chapters).toEqual(['1. Replication', '2. Partitioning']);
    expect(payload.openingPagesText).not.toContain('PAGE_FOUR_IGNORED');
    expect(payload.openingPagesText.length).toBe(12_000);

    const bookRow = db
      .prepare(
        'SELECT cognitive_archetype, archetype_confirmed FROM books WHERE id = ?',
      )
      .get('b-cog');
    expect(bookRow).toEqual({
      cognitive_archetype: 'system_tech',
      archetype_confirmed: 0,
    });

    const usageRow = db
      .prepare(
        'SELECT task_type, book_id, sub_task FROM model_usage_logs WHERE book_id = ?',
      )
      .get('b-cog');
    expect(usageRow).toEqual({
      task_type: 'parse',
      book_id: 'b-cog',
      sub_task: 'infer_archetype',
    });
  });

  it('skips model calls for reflective books and already-confirmed cognitive books', async () => {
    const { db, service, seedBook, prompts } = await setupHarness();
    seedBook({
      id: 'b-ref',
      title: 'Collected Essays',
      readingMode: 'reflective',
      pages: ['Some prose.'],
    });
    seedBook({
      id: 'b-confirmed',
      title: 'Confirmed Methodology',
      readingMode: 'cognitive',
      cognitiveArchetype: 'methodology',
      archetypeConfirmed: 1,
      pages: ['Step one.'],
    });

    expect(await service.inferBookArchetypeIfNeeded('b-ref')).toBe('general');
    expect(await service.inferBookArchetypeIfNeeded('b-confirmed')).toBe(
      'methodology',
    );
    expect(prompts).toHaveLength(0);
    expect(
      db
        .prepare('SELECT cognitive_archetype FROM books WHERE id = ?')
        .get('b-ref'),
    ).toEqual({ cognitive_archetype: 'general' });
    expect(
      db
        .prepare('SELECT cognitive_archetype FROM books WHERE id = ?')
        .get('b-confirmed'),
    ).toEqual({ cognitive_archetype: 'methodology' });
  });

  it('does not overwrite a concurrent manual archetype confirmation', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { db, service, seedBook } = await setupHarness({
      responder: async () => {
        started.resolve();
        await release.promise;
        return '{"cognitiveArchetype":"system_tech","reason":"Tech book."}';
      },
    });
    seedBook({
      id: 'b-race',
      title: 'Race Book',
      pages: ['Content.'],
    });

    const pending = service.inferBookArchetypeIfNeeded('b-race');
    await started.promise;

    // Simulate concurrent user PATCH confirming 'argument_history'.
    db.prepare(
      `UPDATE books SET cognitive_archetype = 'argument_history', archetype_confirmed = 1 WHERE id = 'b-race'`,
    ).run();
    release.resolve();

    const returned = await pending;
    expect(returned).toBe('argument_history');
    expect(
      db
        .prepare(
          'SELECT cognitive_archetype, archetype_confirmed FROM books WHERE id = ?',
        )
        .get('b-race'),
    ).toEqual({
      cognitive_archetype: 'argument_history',
      archetype_confirmed: 1,
    });
  });

  it('falls back silently to general on invalid enum, timeout, unauthorized outbound, or missing model', async () => {
    const invalidHarness = await setupHarness({
      responder: () => '{"cognitiveArchetype":"poetry","reason":"Not valid"}',
    });
    invalidHarness.seedBook({
      id: 'b-invalid',
      title: 'Invalid Enum Book',
      pages: ['Text'],
    });
    expect(
      await invalidHarness.service.inferBookArchetypeIfNeeded('b-invalid'),
    ).toBe('general');
    expect(invalidHarness.warnings.length).toBeGreaterThan(0);

    const unauthHarness = await setupHarness();
    unauthHarness.seedBook({
      id: 'b-unauth',
      title: 'Local Only',
      allowOutboundContent: 0,
      pages: ['Private text'],
    });
    expect(
      await unauthHarness.service.inferBookArchetypeIfNeeded('b-unauth'),
    ).toBe('general');
    expect(unauthHarness.prompts).toHaveLength(0);

    const noModelHarness = await setupHarness({ registerFastModel: false });
    noModelHarness.seedBook({
      id: 'b-nomodel',
      title: 'No Fast Model',
      pages: ['Text'],
    });
    expect(
      await noModelHarness.service.inferBookArchetypeIfNeeded('b-nomodel'),
    ).toBe('general');

    const timeoutHarness = await setupHarness({
      timeoutMs: 80,
      responder: async (_prompt, signal) => {
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, 2000);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolveWait();
            },
            { once: true },
          );
        });
        return '{"cognitiveArchetype":"system_tech","reason":"Late"}';
      },
    });
    timeoutHarness.seedBook({
      id: 'b-timeout',
      title: 'Slow Model',
      pages: ['Text'],
    });
    expect(
      await timeoutHarness.service.inferBookArchetypeIfNeeded('b-timeout'),
    ).toBe('general');
    expect(
      timeoutHarness.db
        .prepare('SELECT cognitive_archetype FROM books WHERE id = ?')
        .get('b-timeout'),
    ).toEqual({ cognitive_archetype: 'general' });
  });

  it('aborts in-flight inference promptly on shutdown', async () => {
    const started = Promise.withResolvers<void>();
    const stubAborted = Promise.withResolvers<void>();
    let aborted = false;
    const { service, seedBook } = await setupHarness({
      responder: async (_prompt, signal) => {
        started.resolve();
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, 5000);
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              stubAborted.resolve();
              clearTimeout(timer);
              resolveWait();
            },
            { once: true },
          );
        });
        return '{"cognitiveArchetype":"system_tech"}';
      },
    });
    seedBook({ id: 'b-shutdown', title: 'Shutdown Book', pages: ['Text'] });

    service.scheduleInference('b-shutdown');
    await started.promise;
    await service.shutdown();
    await stubAborted.promise;
    expect(aborted).toBe(true);
  });
});
