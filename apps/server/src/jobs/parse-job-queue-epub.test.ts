import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createManualClock, type ParseJobSummary } from '@qiandu/shared';
import { openDatabase, type QianduDatabase } from '../db/database.ts';
import { createBookService } from '../library/book-service.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createParseJobQueue, type ParseJobQueue } from './parse-job-queue.ts';
import { createSseHub } from './sse-hub.ts';

const tempDirs: string[] = [];
const openDbs: QianduDatabase[] = [];
const activeQueues: ParseJobQueue[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-epub-job-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeQueues.length > 0) {
    await activeQueues.pop()!.shutdown();
  }
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitForTerminalJob(
  queue: ParseJobQueue,
  jobId: string,
): Promise<ParseJobSummary> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const snap = queue.getJobSnapshot(jobId).job;
    if (
      snap.status === 'succeeded' ||
      snap.status === 'failed' ||
      snap.status === 'canceled'
    ) {
      return snap;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return queue.getJobSnapshot(jobId).job;
}

describe('parse-job-queue epub_parse fan-out', () => {
  it('recognizes epub_parse jobs and fails explicitly when no handler is registered', async () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T09:00:00.000Z');
    const database = openDatabase({ dataDir, clock });
    openDbs.push(database);

    const bookService = createBookService({
      db: database.db,
      dataDir,
      clock,
    });
    const sseHub = createSseHub({ clock });
    const queue = createParseJobQueue({
      db: database.db,
      clock,
      bookService,
      sseHub,
      dataDir,
    });
    activeQueues.push(queue);

    database.db
      .prepare(
        `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, file_format, preferred_render_mode, import_status, created_at, updated_at)
         VALUES ('b-epub-1', 'h-epub-1', 'EPUB 1', 'book.epub', 120, 'books/b-epub-1/original.epub', 'epub', 'reflow', 'parsing', '2026-12-27T09:00:00Z', '2026-12-27T09:00:00Z')`,
      )
      .run();
    database.db
      .prepare(
        `INSERT INTO async_jobs (id, job_type, book_id, status, stage, progress_percent, created_at, updated_at)
         VALUES ('job-epub-1', 'epub_parse', 'b-epub-1', 'queued', 'upload', 5, '2026-12-27T09:00:00Z', '2026-12-27T09:00:00Z')`,
      )
      .run();

    expect(queue.getJobSnapshot('job-epub-1').job.jobType).toBe('epub_parse');
    expect(queue.getLatestJobForBook('b-epub-1')?.id).toBe('job-epub-1');
    expect(queue.recoverInterruptedJobs()).toBe(1);

    const finalJob = await waitForTerminalJob(queue, 'job-epub-1');
    expect(finalJob.status).toBe('failed');
    expect(finalJob.errorMessage).toMatch(
      /epub_parse handler pending ticket 05/,
    );
  });

  it('dispatches epub_parse jobs to an injected epubParseHandler without invoking pdf parsing', async () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T09:00:00.000Z');
    const database = openDatabase({ dataDir, clock });
    openDbs.push(database);

    const bookService = createBookService({
      db: database.db,
      dataDir,
      clock,
    });
    const sseHub = createSseHub({ clock });
    const handled: Array<{ jobId: string; bookId: string }> = [];
    const queue = createParseJobQueue({
      db: database.db,
      clock,
      bookService,
      sseHub,
      dataDir,
      epubParseHandler: async ({ jobId, bookId }) => {
        handled.push({ jobId, bookId });
        database.db
          .prepare(
            `UPDATE async_jobs SET status = 'succeeded', stage = 'chapterize', progress_percent = 100 WHERE id = ?`,
          )
          .run(jobId);
      },
    });
    activeQueues.push(queue);

    database.db
      .prepare(
        `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, file_format, preferred_render_mode, import_status, created_at, updated_at)
         VALUES ('b-epub-2', 'h-epub-2', 'EPUB 2', 'book.epub', 120, 'books/b-epub-2/original.epub', 'epub', 'reflow', 'parsing', '2026-12-27T09:00:00Z', '2026-12-27T09:00:00Z')`,
      )
      .run();
    database.db
      .prepare(
        `INSERT INTO async_jobs (id, job_type, book_id, status, stage, progress_percent, created_at, updated_at)
         VALUES ('job-epub-2', 'epub_parse', 'b-epub-2', 'queued', 'upload', 5, '2026-12-27T09:00:00Z', '2026-12-27T09:00:00Z')`,
      )
      .run();

    expect(queue.recoverInterruptedJobs()).toBe(1);
    const finalJob = await waitForTerminalJob(queue, 'job-epub-2');
    expect(handled).toEqual([{ jobId: 'job-epub-2', bookId: 'b-epub-2' }]);
    expect(finalJob.status).toBe('succeeded');
  });
});
