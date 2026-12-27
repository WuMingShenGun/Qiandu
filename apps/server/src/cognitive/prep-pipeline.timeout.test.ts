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
import { prepAnswer } from '../../test/prep-model.ts';
import { openDatabase } from '../db/database.ts';
import { createTwoLevelConcurrencyQueue } from '../models/concurrency-queue.ts';
import { ModelServiceError } from '../models/errors.ts';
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
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-prep-timeout-'));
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
    VALUES ('book-1', 1, 'native', '1', 'Active recall strengthens memory through practice.', '[]', 1, 49, '2026-01-01T00:00:00.000Z');
    INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at)
    VALUES ('chapter-1', 'book-1', 0, 'Topic 1', 1, 1, 1, '1', '1', 'outline', 1, '2026-01-01T00:00:00.000Z');
    INSERT INTO async_jobs (id, job_type, book_id, status, stage, created_at, updated_at)
    VALUES ('job-1', 'prep', 'book-1', 'running', 'prep', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO chapter_prep_states (chapter_id, book_id, status, updated_at)
    VALUES ('chapter-1', 'book-1', 'queued', '2026-01-01T00:00:00.000Z');
  `);
  async function run(gateway: ModelGatewayService, signal?: AbortSignal) {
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
        } as BookChapterSummary,
      ],
      sourceLanguage: 'en',
      readQaLanguage: () => 'zh',
      keepHistory: false,
      prepMode: 'full',
      incremental: true,
      queue: createExtractionQueue(db),
      signal: signal ?? new AbortController().signal,
      progress: () => {},
      mutate: (update) => update(),
    });
  }
  return { db, run };
}

type Call = {
  readonly prompt: string;
  readonly requestId: string;
  readonly options: unknown;
};

const timeoutError = (upstreamCode: 'IDLE_TIMEOUT' | 'HARD_TIMEOUT') =>
  new ModelServiceError({
    statusCode: 503,
    code: 'MODEL_UNAVAILABLE',
    category: 'model_unavailable',
    message: upstreamCode,
    retryable: true,
    upstreamCode,
    requestId: 'req-1',
  });

function makeGateway(
  behave: (prompt: string, callIndex: number) => 'idle' | 'hard' | 'ok',
  calls: Call[],
) {
  return {
    invoke: async (
      request: {
        readonly requestId: string;
        readonly messages: readonly { readonly content: unknown }[];
      },
      options?: unknown,
    ) => {
      const prompt = String(request.messages[0]?.content ?? '');
      const callIndex = calls.length;
      calls.push({ prompt, requestId: request.requestId, options });
      const action = behave(prompt, callIndex);
      if (action === 'idle') throw timeoutError('IDLE_TIMEOUT');
      if (action === 'hard') throw timeoutError('HARD_TIMEOUT');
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

it('passes default prep timeouts and does not retry HARD_TIMEOUT', async () => {
  const { db, run } = setupPipeline();
  const calls: Call[] = [];
  await run(makeGateway(() => 'hard', calls));
  expect(calls).toHaveLength(1);
  expect(calls[0]!.prompt).toContain('Task prep-extract');
  expect(calls[0]!.options).toMatchObject({
    idleTimeoutMs: 90_000,
    hardTimeoutMs: 900_000,
  });
  expect(
    db
      .prepare(
        'SELECT status, error_code FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({ status: 'failed', error_code: 'TIMEOUT' });
});

it('retries IDLE_TIMEOUT once using runtime timeout settings', async () => {
  const { db, run } = setupPipeline();
  db.prepare(
    'UPDATE runtime_settings SET prep_idle_timeout_seconds=45, prep_hard_timeout_seconds=300 WHERE id=1',
  ).run();
  let extracts = 0;
  const calls: Call[] = [];
  await run(
    makeGateway((prompt) => {
      if (prompt.includes('Task prep-extract')) {
        extracts += 1;
        return extracts === 1 ? 'idle' : 'ok';
      }
      return 'hard';
    }, calls),
  );
  const extractCalls = calls.filter((call) =>
    call.prompt.includes('Task prep-extract'),
  );
  expect(extractCalls).toHaveLength(2);
  expect(extractCalls[0]!.requestId).toBe(extractCalls[1]!.requestId);
  for (const call of extractCalls) {
    expect(call.options).toMatchObject({
      idleTimeoutMs: 45_000,
      hardTimeoutMs: 300_000,
    });
  }
  expect(
    db
      .prepare(
        'SELECT status, error_code FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({ status: 'failed', error_code: 'TIMEOUT' });
});

it('stops after one IDLE_TIMEOUT retry', async () => {
  const { db, run } = setupPipeline();
  const calls: Call[] = [];
  await run(makeGateway(() => 'idle', calls));
  expect(calls).toHaveLength(2);
  expect(
    db
      .prepare(
        'SELECT status, error_code FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({ status: 'failed', error_code: 'TIMEOUT' });
});

it('yields between atomic prep steps so a queued foreground chat request preempts at maxConcurrency=1', async () => {
  const { run } = setupPipeline();
  const queue = createTwoLevelConcurrencyQueue({ defaultTaskTypeLimit: 6 });
  const events: string[] = [];
  const subTasks: string[] = [];
  const drainWaitCalls: number[] = [];
  const fgPromises: Promise<void>[] = [];
  let releaseFg1!: () => void;
  let releaseFg2!: () => void;
  const fg1Gate = new Promise<void>((resolve) => {
    releaseFg1 = resolve;
  });
  const fg2Gate = new Promise<void>((resolve) => {
    releaseFg2 = resolve;
  });

  const gateway = {
    getConcurrencySnapshot: () => queue.getSnapshot(),
    waitForForegroundDrain: (signal?: AbortSignal) => {
      drainWaitCalls.push(queue.getSnapshot().queuedForeground);
      return queue.waitForForegroundDrain(signal);
    },
    invoke: async (
      request: {
        readonly requestId: string;
        readonly messages: readonly { readonly content: unknown }[];
      },
      options?: { readonly signal?: AbortSignal; readonly subTask?: string },
    ) => {
      const prompt = String(request.messages[0]?.content ?? '');
      const task = prompt.match(/Task (prep-[a-z-]+)/)?.[1] ?? 'unknown';
      const subTask = options?.subTask ?? task;
      subTasks.push(subTask);
      const permit = await queue.acquirePermit({
        taskType: 'prep',
        providerId: 'prov-1',
        providerLimit: 1,
        signal: options?.signal,
      });
      try {
        events.push(`prep-start:${task}`);
        if (fgPromises.length === 0) {
          // Queue two foreground chat requests while step 1 holds the single slot so step 1->2
          // exercises both immediate preemption (fg1) and explicit waitForForegroundDrain (fg2).
          fgPromises.push(
            queue
              .acquirePermit({
                taskType: 'chat',
                providerId: 'prov-1',
                providerLimit: 1,
              })
              .then(async (fgPermit) => {
                events.push('chat-fg1-start');
                await fg1Gate;
                events.push('chat-fg1-end');
                fgPermit.release();
              }),
            queue
              .acquirePermit({
                taskType: 'chat',
                providerId: 'prov-1',
                providerLimit: 1,
              })
              .then(async (fgPermit) => {
                events.push('chat-fg2-start');
                await fg2Gate;
                events.push('chat-fg2-end');
                fgPermit.release();
              }),
          );
          expect(queue.getSnapshot().queuedForeground).toBe(2);
          setImmediate(() => {
            releaseFg1();
            setImmediate(() => releaseFg2());
          });
        }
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
      } finally {
        events.push(`prep-end:${task}`);
        permit.release();
      }
    },
  } as unknown as ModelGatewayService;

  await run(gateway);
  expect(fgPromises).toHaveLength(2);
  await Promise.all(fgPromises);

  const firstStepEnd = events.indexOf('prep-end:prep-extract-chapter');
  const fg1Start = events.indexOf('chat-fg1-start');
  const fg1End = events.indexOf('chat-fg1-end');
  const fg2Start = events.indexOf('chat-fg2-start');
  const fg2End = events.indexOf('chat-fg2-end');
  const secondStepStart = events.indexOf('prep-start:prep-structure');

  expect(drainWaitCalls.length).toBeGreaterThanOrEqual(1);
  expect(firstStepEnd).toBeGreaterThanOrEqual(0);
  expect(fg1Start).toBeGreaterThan(firstStepEnd);
  expect(fg1End).toBeGreaterThan(fg1Start);
  expect(fg2Start).toBeGreaterThan(fg1End);
  expect(fg2End).toBeGreaterThan(fg2Start);
  expect(secondStepStart).toBeGreaterThan(fg2End);
  expect(subTasks.length).toBeGreaterThanOrEqual(2);
  expect(subTasks[0]).toContain('prep-extract-chapter');
  expect(subTasks).toContain('prep-structure');
  expect(queue.getSnapshot().activeByProvider).toEqual({});
  expect(queue.getSnapshot().queued).toBe(0);
});

it('rejects immediately when aborted while yielding for foreground traffic', async () => {
  const { db, run } = setupPipeline();
  const queue = createTwoLevelConcurrencyQueue({ defaultTaskTypeLimit: 6 });
  const abortCtrl = new AbortController();
  const bgHolder = await queue.acquirePermit({
    taskType: 'prep',
    providerId: 'prov-1',
    providerLimit: 1,
  });
  const fgWaiter = queue.acquirePermit({
    taskType: 'chat',
    providerId: 'prov-1',
    providerLimit: 1,
  });

  let invokeCalled = false;
  const gateway = {
    getConcurrencySnapshot: () => queue.getSnapshot(),
    waitForForegroundDrain: (signal?: AbortSignal) => {
      setImmediate(() => abortCtrl.abort(new Error('job canceled')));
      return queue.waitForForegroundDrain(signal);
    },
    invoke: async () => {
      invokeCalled = true;
      throw new Error('should not invoke while aborted');
    },
  } as unknown as ModelGatewayService;

  await expect(run(gateway, abortCtrl.signal)).rejects.toThrow('job canceled');
  expect(invokeCalled).toBe(false);
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get('chapter-1'),
  ).toEqual({ status: 'extracting' });

  bgHolder.release();
  const fg = await fgWaiter;
  fg.release();
});
