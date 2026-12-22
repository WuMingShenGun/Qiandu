import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createManualClock,
  type ApiErrorBody,
  type ParseJobSummary,
} from '@qiandu/shared';
import { openDatabase, type QianduDatabase } from '../db/database.ts';
import { createBookService } from '../library/book-service.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { createParseJobQueue, type ParseJobQueue } from './parse-job-queue.ts';
import {
  DEFAULT_MAX_SSE_SUBSCRIBERS_PER_JOB,
  createSseHub,
} from './sse-hub.ts';

const tempDirs: string[] = [];
const openDbs: QianduDatabase[] = [];
const activeQueues: ParseJobQueue[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDeferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

class FakeSseResponse extends EventEmitter {
  statusCode = 0;
  headers: Record<string, unknown> = {};
  chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  private readonly failOnWriteIndex: number | null;
  private writeCount = 0;

  constructor(options?: { readonly failOnWriteIndex?: number }) {
    super();
    this.failOnWriteIndex = options?.failOnWriteIndex ?? null;
  }

  writeHead(status: number, headers?: Record<string, unknown>): this {
    this.statusCode = status;
    this.headers = headers ?? {};
    return this;
  }

  flushHeaders(): void {
    // no-op
  }

  write(chunk: string): boolean {
    const currentIndex = this.writeCount;
    this.writeCount += 1;
    if (
      this.failOnWriteIndex !== null &&
      currentIndex >= this.failOnWriteIndex
    ) {
      throw new Error('EPIPE: broken subscriber socket');
    }
    this.chunks.push(chunk);
    return true;
  }

  end(chunk?: string): this {
    if (chunk !== undefined) {
      this.chunks.push(chunk);
    }
    this.writableEnded = true;
    this.emit('close');
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    this.emit('close');
    return this;
  }
}

function makeFakeReq(): IncomingMessage {
  return new EventEmitter() as unknown as IncomingMessage;
}

afterEach(async () => {
  while (activeQueues.length > 0) {
    const q = activeQueues.pop();
    if (q) {
      await q.shutdown();
    }
  }
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    db?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SSE hub resilience and subscriber caps', () => {
  it('isolates a throwing subscriber socket so the parse job still succeeds and healthy subscribers receive progress and completion', async () => {
    const clock = createManualClock('2026-12-14T18:00:00.000Z');
    const dataDir = initializeDataDir(makeTempDir('qiandu-sse-resilience-'));
    const database = openDatabase({ dataDir, clock });
    openDbs.push(database);

    const sseHub = createSseHub({ clock });
    const bookService = createBookService({ db: database.db, dataDir, clock });

    const reachedPage1 = makeDeferred<void>();
    const releasePage1 = makeDeferred<void>();

    const queue = createParseJobQueue({
      db: database.db,
      clock,
      bookService,
      sseHub,
      hooks: {
        async onBeforePage(ctx) {
          if (ctx.physicalPage === 1) {
            reachedPage1.resolve();
            await releasePage1.promise;
          }
        },
      },
    });
    activeQueues.push(queue);

    bookService.setHooks({
      onBookUploaded: (bookId) => queue.enqueueParseJob(bookId),
      onBeforeBookDelete: (bookId) => queue.cancelJobsForBook(bookId),
      onFindLatestJob: (bookId) => queue.getLatestJobForBook(bookId),
    });

    const pdfBytes = buildValidPdfFixture({
      pages: [
        { lines: [{ text: 'SSE isolation page 1', y: 720 }] },
        { lines: [{ text: 'SSE isolation page 2', y: 720 }] },
      ],
    });

    const { result: uploaded } = bookService.uploadBook({
      bytes: pdfBytes,
      filename: 'sse-isolation.pdf',
      mimeType: 'application/pdf',
    });
    const jobId = uploaded.job!.id;
    const bookId = uploaded.book.id;

    await reachedPage1.promise;

    const snapshot = queue.getJobSnapshot(jobId).job;
    // Subscriber 1 throws EPIPE on the first incremental update (write index 1).
    const brokenRes = new FakeSseResponse({ failOnWriteIndex: 1 });
    // Subscriber 2 is healthy and must receive every progress update + terminal succeeded frame.
    const healthyRes = new FakeSseResponse();
    const healthyClosed = makeDeferred<void>();
    healthyRes.once('close', () => healthyClosed.resolve());

    sseHub.subscribe(
      jobId,
      makeFakeReq(),
      brokenRes as unknown as ServerResponse,
      snapshot,
    );
    sseHub.subscribe(
      jobId,
      makeFakeReq(),
      healthyRes as unknown as ServerResponse,
      snapshot,
    );

    releasePage1.resolve();
    await healthyClosed.promise;

    // Parse job MUST succeed and book MUST become readable despite the broken subscriber!
    const finalSnapshot = queue.getJobSnapshot(jobId);
    expect(finalSnapshot.job.status).toBe('succeeded');
    expect(finalSnapshot.job.processedPages).toBe(2);
    expect(bookService.getBook(bookId).importStatus).toBe('readable');

    // Broken subscriber was cleanly removed and destroyed.
    expect(brokenRes.destroyed).toBe(true);

    // Healthy subscriber received initial snapshot, progress updates, and final succeeded frame.
    const combined = healthyRes.chunks.join('');
    expect(combined).toContain('event: snapshot');
    expect(combined).toContain('event: update');
    expect(combined).toContain('"status":"succeeded"');
    expect(healthyRes.writableEnded).toBe(true);
  });

  it('enforces a max subscriber cap per job (default 64) and rejects excess non-terminal subscribers with 429', () => {
    expect(DEFAULT_MAX_SSE_SUBSCRIBERS_PER_JOB).toBe(64);

    const clock = createManualClock('2026-12-14T18:10:00.000Z');
    const sseHub = createSseHub({ clock, maxSubscribersPerJob: 2 });

    const runningJob: ParseJobSummary = {
      id: 'job_cap_test',
      jobType: 'pdf_parse',
      bookId: 'book_cap_test',
      status: 'running',
      stage: 'parse',
      progressPercent: 25,
      processedPages: 1,
      totalPages: 4,
      attempt: 1,
      errorCode: null,
      errorMessage: null,
      createdAt: clock.toIsoString(),
      updatedAt: clock.toIsoString(),
      startedAt: clock.toIsoString(),
      finishedAt: null,
    };

    const res1 = new FakeSseResponse();
    const res2 = new FakeSseResponse();
    const res3 = new FakeSseResponse();

    sseHub.subscribe(
      runningJob.id,
      makeFakeReq(),
      res1 as unknown as ServerResponse,
      runningJob,
    );
    sseHub.subscribe(
      runningJob.id,
      makeFakeReq(),
      res2 as unknown as ServerResponse,
      runningJob,
    );
    sseHub.subscribe(
      runningJob.id,
      makeFakeReq(),
      res3 as unknown as ServerResponse,
      runningJob,
    );

    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);
    expect(res3.statusCode).toBe(429);
    const errBody = JSON.parse(res3.chunks.join('')) as ApiErrorBody;
    expect(errBody.error.code).toBe('RATE_LIMITED');
    expect(errBody.error.retryable).toBe(true);
    expect(res3.writableEnded).toBe(true);

    // Once an active subscriber disconnects, a new subscriber is accepted again.
    res1.destroy();
    const res4 = new FakeSseResponse();
    sseHub.subscribe(
      runningJob.id,
      makeFakeReq(),
      res4 as unknown as ServerResponse,
      runningJob,
    );
    expect(res4.statusCode).toBe(200);

    sseHub.closeAll();
  });
});
