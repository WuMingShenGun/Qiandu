import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  createManualClock,
  type BookChapterSummary,
  type BookSummary,
  type ParseJobSummary,
} from '@qiandu/shared';
import { prepAnswer, sourceText } from '../../test/prep-model.ts';
import { openDatabase } from '../db/database.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createExtractionQueue, runPipeline } from './prep-pipeline.ts';

const dirs: string[] = [];
const openDatabases: Array<{ close(): void }> = [];

afterEach(() => {
  while (openDatabases.length) openDatabases.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setupPipeline() {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-prep-reasoning-'));
  dirs.push(dir);
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-14T12:00:00.000Z');
  const database = openDatabase({ dataDir, clock });
  openDatabases.push(database);
  const { db } = database;
  db.exec(`
    INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, import_status, created_at, updated_at)
    VALUES ('book-1', 'hash-1', 'Test Book', 'test.pdf', 128, 'books/book-1.pdf', 'cognitive', 'readable', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO book_pages (book_id, physical_page, layer_type, printed_page, canonical_text, paragraphs_json, has_native_text, char_count, extracted_at)
    VALUES ('book-1', 1, 'native', '1', '${sourceText}', '[]', 1, ${sourceText.length}, '2026-01-01T00:00:00.000Z'),
      ('book-1', 2, 'native', '2', '${sourceText}', '[]', 1, ${sourceText.length}, '2026-01-01T00:00:00.000Z');
    INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at)
    VALUES ('chapter-1', 'book-1', 0, 'Topic 1', 1, 1, 1, '1', '1', 'outline', 1, '2026-01-01T00:00:00.000Z'),
      ('chapter-2', 'book-1', 1, 'Topic 2', 1, 2, 2, '2', '2', 'outline', 1, '2026-01-01T00:00:00.000Z');
    INSERT INTO async_jobs (id, job_type, book_id, status, stage, created_at, updated_at)
    VALUES ('job-1', 'prep', 'book-1', 'running', 'prep', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO chapter_prep_states (chapter_id, book_id, status, updated_at)
    VALUES ('chapter-1', 'book-1', 'queued', '2026-01-01T00:00:00.000Z'),
      ('chapter-2', 'book-1', 'queued', '2026-01-01T00:00:00.000Z');
    UPDATE runtime_settings SET prep_max_parallel=1 WHERE id=1;
  `);
  async function run(gateway: ModelGatewayService) {
    await runPipeline({
      db,
      clock,
      gateway,
      appRoot: resolve(import.meta.dirname, '../..'),
      job: { id: 'job-1', bookId: 'book-1', attempt: 1 } as ParseJobSummary,
      book: {
        id: 'book-1',
        title: 'Test Book',
        fileHash: 'hash-1',
      } as BookSummary,
      chapters: [
        {
          id: 'chapter-1',
          bookId: 'book-1',
          chapterIndex: 0,
          title: 'Topic 1',
          level: 1,
          startPhysicalPage: 1,
          endPhysicalPage: 1,
        },
        {
          id: 'chapter-2',
          bookId: 'book-1',
          chapterIndex: 1,
          title: 'Topic 2',
          level: 1,
          startPhysicalPage: 2,
          endPhysicalPage: 2,
        },
      ] as BookChapterSummary[],
      sourceLanguage: 'en',
      readQaLanguage: () => 'zh',
      keepHistory: false,
      prepMode: 'full',
      incremental: true,
      queue: createExtractionQueue(db),
      signal: new AbortController().signal,
      progress: () => {},
      mutate: (update) => update(),
    });
  }
  function chapterStatuses() {
    return db
      .prepare(
        'SELECT chapter_id, status FROM chapter_prep_states ORDER BY chapter_id',
      )
      .all();
  }
  return { db, run, chapterStatuses };
}

type Call = {
  readonly task: string;
  readonly chapterId: string;
  readonly reasoningLevel: unknown;
};

function makeGateway(calls: Call[], onCall?: (call: Call) => void) {
  return {
    invoke: async (request: {
      readonly requestId: string;
      readonly reasoningLevel?: string;
      readonly messages: readonly { readonly content: unknown }[];
    }) => {
      const prompt = String(request.messages[0]?.content ?? '');
      const call = {
        task: prompt.match(/Task (prep-[a-z-]+)/)?.[1] ?? '',
        chapterId: request.requestId.match(/chapter-\d+/)?.[0] ?? '',
        reasoningLevel: request.reasoningLevel,
      };
      calls.push(call);
      onCall?.(call);
      return {
        requestId: request.requestId,
        text: JSON.stringify(prepAnswer(prompt)),
        thought: '',
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheHitTokens: 0,
          cacheWriteTokens: 0,
          usageEstimated: true,
        },
        latencyMs: 1,
        idempotentReplay: false,
      };
    },
    getConcurrencySnapshot: () => ({
      activeByTaskType: {},
      activeByProvider: {},
      backgroundActiveByProvider: {},
      reservedForegroundByProvider: {},
      queued: 0,
      queuedForeground: 0,
    }),
    waitForForegroundDrain: async () => undefined,
  } as unknown as ModelGatewayService;
}

it('sends the default prep reasoning level on every prep call', async () => {
  const { run, chapterStatuses } = setupPipeline();
  const calls: Call[] = [];
  await run(makeGateway(calls));
  expect(chapterStatuses()).toEqual([
    { chapter_id: 'chapter-1', status: 'ready' },
    { chapter_id: 'chapter-2', status: 'ready' },
  ]);
  const tasks = new Set(calls.map((call) => call.task));
  for (const task of [
    'prep-extract-chapter',
    'prep-structure',
    'prep-questions',
    'prep-qc-chapter',
  ])
    expect(tasks, task).toContain(task);
  expect(
    calls.map((call) => call.reasoningLevel),
    JSON.stringify(calls),
  ).toEqual(calls.map(() => 'medium'));
});

it('sends the configured prep reasoning level instead of the default', async () => {
  const { db, run } = setupPipeline();
  db.prepare(
    "UPDATE runtime_settings SET prep_reasoning_level='xhigh' WHERE id=1",
  ).run();
  const calls: Call[] = [];
  await run(makeGateway(calls));
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.map((call) => call.reasoningLevel)).toEqual(
    calls.map(() => 'xhigh'),
  );
});

it('applies a settings change to the next chapter', async () => {
  const { db, run, chapterStatuses } = setupPipeline();
  db.prepare(
    "UPDATE runtime_settings SET prep_reasoning_level='low' WHERE id=1",
  ).run();
  const calls: Call[] = [];
  let changed = false;
  await run(
    makeGateway(calls, (call) => {
      if (changed || call.chapterId !== 'chapter-1') return;
      changed = true;
      db.prepare(
        "UPDATE runtime_settings SET prep_reasoning_level='high' WHERE id=1",
      ).run();
    }),
  );
  expect(chapterStatuses()).toEqual([
    { chapter_id: 'chapter-1', status: 'ready' },
    { chapter_id: 'chapter-2', status: 'ready' },
  ]);
  expect(calls[0]).toMatchObject({
    chapterId: 'chapter-1',
    reasoningLevel: 'low',
  });
  const secondChapter = calls.filter((call) => call.chapterId === 'chapter-2');
  expect(secondChapter.length).toBeGreaterThan(0);
  expect(secondChapter.map((call) => call.reasoningLevel)).toEqual(
    secondChapter.map(() => 'high'),
  );
});
