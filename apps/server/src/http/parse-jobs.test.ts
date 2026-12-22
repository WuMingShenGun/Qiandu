import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LIBRARY_API_ROUTES,
  buildBookChaptersRoute,
  buildBookPagesRoute,
  buildBookRestoreRoute,
  buildBookRoute,
  buildJobCancelRoute,
  buildJobEventsRoute,
  buildJobRetryRoute,
  buildJobRoute,
  createManualClock,
  type BookChaptersResponse,
  type BookDetailResponse,
  type BookPagesResponse,
  type JobResponse,
  type ParseJobSsePayload,
  type RestoreBookResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { blockWrites } from '../../test/controlled-io.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ParsedSseFrame {
  readonly event: string;
  readonly data: ParseJobSsePayload;
}

async function collectSseEvents(
  url: string,
  options?: { readonly onFirstEvent?: () => void },
): Promise<ParsedSseFrame[]> {
  const response = await fetch(url, {
    headers: { accept: 'text/event-stream' },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const frames: ParsedSseFrame[] = [];
  let notifiedFirst = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });

    while (true) {
      const sepIndex = buffer.indexOf('\n\n');
      if (sepIndex === -1) {
        break;
      }
      const rawBlock = buffer.slice(0, sepIndex);
      buffer = buffer.slice(sepIndex + 2);

      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of rawBlock.split('\n')) {
        if (line.startsWith('event:')) {
          eventName = line.slice('event:'.length).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice('data:'.length).trim());
        }
      }
      if (dataLines.length > 0) {
        const parsed = JSON.parse(dataLines.join('\n')) as ParseJobSsePayload;
        frames.push({ event: eventName, data: parsed });
        if (!notifiedFirst) {
          notifiedFirst = true;
          options?.onFirstEvent?.();
        }
      }
    }
  }

  return frames;
}

function makeUploadForm(bytes: Uint8Array, filename: string): FormData {
  const form = new FormData();
  form.append(
    'file',
    new Blob([Uint8Array.from(bytes)], { type: 'application/pdf' }),
    filename,
  );
  return form;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const server = runningServers.pop();
    if (server) {
      await server.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('resumable 6-state async parse queue and SSE progress projection', () => {
  it.each(['upload', 'restore'])(
    'deduplicates a concurrent %s after another connection restores the book',
    async (route) => {
      const dataDir = makeTempDir('qiandu-concurrent-restore-');
      const first = createQianduServer({
        host: '127.0.0.1',
        port: 0,
        authMode: 'none',
        dataDir,
        webDistDir: makeTempDir('qiandu-concurrent-web-'),
      });
      runningServers.push(first);
      const { url } = await first.start();
      const pdf = buildValidPdfFixture({
        pages: [{ lines: [{ text: 'Text', y: 720 }] }],
      });
      const uploaded = (await (
        await fetch(url + LIBRARY_API_ROUTES.booksUpload, {
          method: 'POST',
          body: makeUploadForm(pdf, 'race.pdf'),
        })
      ).json()) as UploadBookResponse;
      await collectSseEvents(url + buildJobEventsRoute(uploaded.job!.id));
      const bookId = uploaded.book.id;
      const db = first.getDatabase()!.db;
      db.prepare(
        "UPDATE book_pages SET canonical_text='',has_native_text=0,char_count=0,paragraphs_json='[]' WHERE book_id=?",
      ).run(bookId);
      await fetch(url + buildBookRoute(bookId), { method: 'DELETE' });
      const clock = createManualClock(new Date().toISOString());
      let compete = false;
      const second = createQianduServer({
        host: '127.0.0.1',
        port: 0,
        authMode: 'none',
        dataDir,
        webDistDir: makeTempDir('qiandu-concurrent-web-'),
        clock: {
          ...clock,
          toIsoString() {
            // Commit on connection one before connection two writes the restore timestamp.
            if (compete) {
              compete = false;
              first.getBookService()!.restoreBook(bookId);
            }
            return clock.toIsoString();
          },
        },
      });
      runningServers.push(second);
      await second.start();
      const books = second.getBookService()!;
      using failure = blockWrites(second.getDatabase()!.db, 'async_jobs');
      expect(() => books.restoreBook(bookId)).toThrow('test write unavailable');
      expect(failure.attempts).toBe(1);
      expect(
        db
          .prepare(
            "SELECT job_id FROM parse_checkpoints WHERE book_id=? AND stage='chapterize'",
          )
          .get(bookId),
      ).toEqual({ job_id: uploaded.job!.id });
      failure.restore();
      compete = true;
      if (route === 'upload') {
        const { result } = books.uploadBook({
          bytes: pdf,
          filename: 'race.pdf',
          title: 'Stale title',
        });
        expect.soft(result.restoredFromTrash).toBe(false);
        expect.soft(result.book.title).toBe(uploaded.book.title);
      } else {
        expect
          .soft(() => books.restoreBook(bookId))
          .toThrow(/not found in trash/);
      }
      expect(compete).toBe(false);
      expect(
        db
          .prepare(
            "SELECT id FROM async_jobs WHERE book_id=? AND job_type='pdf_parse'",
          )
          .all(bookId),
      ).toHaveLength(2);
    },
  );
  it.each(['failed', 'canceled', 'legacy'])(
    'continues an interrupted recovery after a page gained text (%s)',
    async (scenario) => {
      const reachedSecondPage = makeDeferred<void>();
      const releaseSecondPage = makeDeferred<void>();
      let hold = false;
      const server = createQianduServer({
        host: '127.0.0.1',
        port: 0,
        authMode: 'none',
        dataDir: makeTempDir('qiandu-retry-'),
        webDistDir: makeTempDir('qiandu-retry-web-'),
        parseQueueHooks: {
          async onBeforePage(ctx) {
            if (hold && ctx.physicalPage === 2) {
              hold = false;
              reachedSecondPage.resolve();
              if (scenario === 'failed') throw new Error('Page failure');
              await releaseSecondPage.promise;
            }
          },
        },
      });
      runningServers.push(server);
      const { url } = await server.start();
      const pdf = buildValidPdfFixture({
        pages: [
          { lines: [{ text: 'First page', y: 720 }] },
          { lines: [{ text: 'Second page', y: 720 }] },
        ],
      });
      const uploaded = (await (
        await fetch(url + LIBRARY_API_ROUTES.booksUpload, {
          method: 'POST',
          body: makeUploadForm(pdf, 'retry.pdf'),
        })
      ).json()) as UploadBookResponse;
      await collectSseEvents(url + buildJobEventsRoute(uploaded.job!.id));
      const bookId = uploaded.book.id;
      const db = server.getDatabase()!.db;
      db.prepare(
        "UPDATE book_pages SET canonical_text='',has_native_text=0,char_count=0,paragraphs_json='[]' WHERE book_id=?",
      ).run(bookId);
      const bookUrl = url + buildBookRoute(bookId);
      await fetch(bookUrl, { method: 'DELETE' });
      hold = true;
      await fetch(url + buildBookRestoreRoute(bookId), { method: 'POST' });
      await reachedSecondPage.promise;
      const interrupted = (await (
        await fetch(bookUrl)
      ).json()) as BookDetailResponse;
      const partial = (await (
        await fetch(url + buildBookPagesRoute(bookId, 'native'))
      ).json()) as BookPagesResponse;
      await fetch(bookUrl, { method: 'DELETE' });
      releaseSecondPage.resolve();
      expect(partial.pages.map((page) => page.canonicalText)).toEqual([
        'First page',
        '',
      ]);
      expect(interrupted.latestJob!.status).toBe(
        scenario === 'failed' ? 'failed' : 'running',
      );
      if (scenario === 'legacy') {
        db.prepare(
          "UPDATE parse_checkpoints SET payload_json=NULL WHERE book_id=? AND stage='upload'",
        ).run(bookId);
      }
      await fetch(url + buildBookRestoreRoute(bookId), { method: 'POST' });
      const resumed = (await (
        await fetch(bookUrl)
      ).json()) as BookDetailResponse;
      expect(resumed.latestJob!.id).not.toBe(interrupted.latestJob!.id);
      const frames = await collectSseEvents(
        url + buildJobEventsRoute(resumed.latestJob!.id),
      );
      expect(frames.at(-1)?.data.job.status).toBe('succeeded');
      const pages = (await (
        await fetch(url + buildBookPagesRoute(bookId, 'native'))
      ).json()) as BookPagesResponse;
      expect(pages.pages.map((page) => page.canonicalText)).toEqual([
        'First page',
        'Second page',
      ]);
    },
  );
  it('preserves prepared learning structure when a textless book is restored', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      authMode: 'none',
      dataDir: makeTempDir('qiandu-history-'),
      webDistDir: makeTempDir('qiandu-history-web-'),
    });
    runningServers.push(server);
    const { url } = await server.start();
    const pdf = buildValidPdfFixture({
      outlines: [
        { title: 'Start', pageNumber: 1 },
        { title: 'End', pageNumber: 2 },
      ],
      pages: [{ lines: [{ text: 'History', y: 720 }] }, { lines: [] }],
    });
    const uploaded = (await (
      await fetch(url + LIBRARY_API_ROUTES.booksUpload, {
        method: 'POST',
        body: makeUploadForm(pdf, 'history.pdf'),
      })
    ).json()) as UploadBookResponse;
    await collectSseEvents(url + buildJobEventsRoute(uploaded.job!.id));
    const bookId = uploaded.book.id;
    const db = server.getDatabase()!.db;
    const { chapters } = (await (
      await fetch(url + buildBookChaptersRoute(bookId))
    ).json()) as BookChaptersResponse;
    const chapterId = chapters[0]!.id;
    expect(chapters).toHaveLength(2);
    db.prepare('DELETE FROM book_chapters WHERE id=?').run(chapters[1]!.id);
    db.prepare('UPDATE book_chapters SET end_physical_page=2 WHERE id=?').run(
      chapterId,
    );
    db.prepare(
      "INSERT INTO chapter_prep_states(chapter_id,book_id,status,updated_at) VALUES (?,?,'ready',datetime('now'))",
    ).run(chapterId, bookId);
    db.prepare(
      "INSERT INTO reading_units(id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,created_at) VALUES ('unit',?,?,0,'{}','{}',1,1,datetime('now'))",
    ).run(bookId, chapterId);
    db.prepare(
      "INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,created_at,updated_at) VALUES ('object',?,?,'concept','Keep','[]',datetime('now'),datetime('now'))",
    ).run(bookId, chapterId);
    db.prepare(
      "INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,created_at,updated_at) VALUES ('claim',?,?,'claim','Related','[]',datetime('now'),datetime('now'))",
    ).run(bookId, chapterId);
    db.prepare(
      `INSERT INTO learning_events(id,book_id,chapter_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,started_at,local_day,created_at) VALUES ('event',?,?,'["object"]','checkpoint','manual','{}','now','today','now')`,
    ).run(bookId, chapterId);
    db.prepare(
      "INSERT INTO knowledge_edges(id,book_id,layer,source_id,target_id,edge_type,evidence_anchor_json,created_at) VALUES ('edge',?,'l2','object','claim','support','{}',datetime('now'))",
    ).run(bookId);
    db.prepare(
      "UPDATE book_pages SET canonical_text='',has_native_text=0,char_count=0,paragraphs_json='[]' WHERE book_id=?",
    ).run(bookId);
    await fetch(url + buildBookRoute(bookId), { method: 'DELETE' });
    await fetch(url + buildBookRestoreRoute(bookId), { method: 'POST' });
    const detail = (await (
      await fetch(url + buildBookRoute(bookId))
    ).json()) as BookDetailResponse;
    expect(detail.latestJob!.id).not.toBe(uploaded.job!.id);
    const frames = await collectSseEvents(
      url + buildJobEventsRoute(detail.latestJob!.id),
    );
    expect(frames.at(-1)?.data.job.status).toBe('succeeded');
    expect(
      server
        .getBookService()!
        .getBookDetail(bookId)
        .chapters.map((chapter) => chapter.id),
    ).toEqual([chapterId]);
    expect(
      db
        .prepare(
          "SELECT json_extract(payload_json,'$.chapterCount') AS count FROM parse_checkpoints WHERE job_id=? AND stage='chapterize'",
        )
        .get(detail.latestJob!.id),
    ).toEqual({ count: 1 });
    expect(
      db
        .prepare("SELECT chapter_id FROM learning_events WHERE id='event'")
        .get(),
    ).toEqual({ chapter_id: chapterId });
    expect(
      db.prepare('SELECT chapter_id FROM reading_units WHERE id=?').get('unit'),
    ).toEqual({ chapter_id: chapterId });
    expect(
      db
        .prepare('SELECT chapter_id FROM knowledge_objects WHERE id=?')
        .get('object'),
    ).toEqual({ chapter_id: chapterId });
    expect(
      db.prepare('SELECT id FROM knowledge_edges WHERE id=?').get('edge'),
    ).toEqual({ id: 'edge' });
  });
  it.each(['upload', 'restore'])(
    'reparses a textless book once via %s and rebuilds its index',
    async (route) => {
      const server = createQianduServer({
        host: '127.0.0.1',
        port: 0,
        authMode: 'none',
        dataDir: makeTempDir('qiandu-restore-'),
        webDistDir: makeTempDir('qiandu-web-'),
        clock: createManualClock('2026-12-14T13:00:00.000Z'),
      });
      runningServers.push(server);
      const { url } = await server.start();
      const db = server.getDatabase()!.db;
      const pdf = buildValidPdfFixture({
        outlines: [
          { title: 'Opening', pageNumber: 1 },
          { title: 'Middle', pageNumber: 2 },
        ],
        pages: [
          { lines: [] },
          { lines: [{ text: 'Recovered passage', y: 720 }] },
          { lines: [] },
        ],
      });
      const upload = async () =>
        (await (
          await fetch(url + LIBRARY_API_ROUTES.booksUpload, {
            method: 'POST',
            body: makeUploadForm(pdf, 'restore.pdf'),
          })
        ).json()) as UploadBookResponse;
      const waitForParse = async (id: string) => {
        const frames = await collectSseEvents(url + buildJobEventsRoute(id));
        expect(frames.at(-1)?.data.job.status).toBe('succeeded');
      };
      const original = await upload();
      const bookId = original.book.id;
      await waitForParse(original.job!.id);
      const bookUrl = url + buildBookRoute(bookId);
      const restore = async () => {
        expect((await fetch(bookUrl, { method: 'DELETE' })).status).toBe(200);
        if (route === 'upload') {
          const result = await upload();
          expect(result.restoredFromTrash).toBe(true);
          expect(result.book.id).toBe(bookId);
          return result.job!.id;
        }
        const response = await fetch(url + buildBookRestoreRoute(bookId), {
          method: 'POST',
        });
        expect(await response.json()).toEqual({
          book: expect.objectContaining({ id: bookId }),
        });
        const detail = (await (
          await fetch(bookUrl)
        ).json()) as BookDetailResponse;
        return detail.latestJob!.id;
      };
      expect(await restore()).toBe(original.job!.id);
      // An OCR-only page is equally usable and must not cause a reparse.
      db.prepare(
        "UPDATE book_pages SET layer_type='ocr' WHERE book_id=? AND physical_page=2",
      ).run(bookId);
      expect(await restore()).toBe(original.job!.id);
      db.prepare(
        "UPDATE book_pages SET layer_type='native' WHERE book_id=? AND physical_page=2",
      ).run(bookId);
      db.prepare(
        "UPDATE book_pages SET canonical_text='', has_native_text=0, char_count=0, paragraphs_json='[]' WHERE book_id=?",
      ).run(bookId);
      expect((await upload()).job!.id).toBe(original.job!.id);
      const checkpoints = db.prepare(
        "SELECT DISTINCT job_id FROM parse_checkpoints WHERE book_id=? AND stage IN ('parse','chapterize')",
      );
      expect(checkpoints.all(bookId)).toEqual([{ job_id: original.job!.id }]);
      // Simulate a legacy chapter split on page 3. The pause was in a different chapter.
      db.exec(
        "UPDATE book_chapters SET id='old-opening' WHERE title='Opening'; UPDATE book_chapters SET id='old-end', start_physical_page=3 WHERE title='Middle'",
      );
      db.prepare(
        `INSERT INTO reading_progress(book_id,current_physical_page,current_chapter_id,zoom,pause_point_json,updated_at)
      VALUES (?,3,'old-end',1.4,?,datetime('now'))`,
      ).run(
        bookId,
        JSON.stringify({
          chapterId: 'old-opening',
          chapterTitle: 'Old',
          physicalPage: 1,
          firstSentence: 'Trace',
        }),
      );
      db.prepare(
        `INSERT INTO notes(id,book_id,type,body,anchor_kind,chapter_id,created_at,updated_at)
      VALUES ('note',?,'insight','Keep me','chapter','old-end',datetime('now'),datetime('now'))`,
      ).run(bookId);
      const newJob = await restore();
      expect(newJob).not.toBe(original.job!.id);
      await waitForParse(newJob);
      expect(checkpoints.all(bookId)).toEqual([{ job_id: newJob }]);
      const { chapters } = (await (
        await fetch(url + buildBookChaptersRoute(bookId))
      ).json()) as BookChaptersResponse;
      expect(chapters.map((chapter) => chapter.title)).toEqual([
        'Opening',
        'Middle',
      ]);
      expect(
        db
          .prepare(
            `SELECT current_physical_page, current_chapter_id, zoom,
      json_extract(pause_point_json,'$.chapterId') AS pauseId,
      json_extract(pause_point_json,'$.chapterTitle') AS pauseTitle,
      json_extract(pause_point_json,'$.firstSentence') AS sentence FROM reading_progress WHERE book_id=?`,
          )
          .get(bookId),
      ).toEqual({
        current_physical_page: 3,
        current_chapter_id: chapters[1]!.id,
        zoom: 1.4,
        pauseId: chapters[0]!.id,
        pauseTitle: 'Opening',
        sentence: 'Trace',
      });
      expect(
        db.prepare('SELECT body FROM notes WHERE book_id=?').all(bookId),
      ).toEqual([{ body: 'Keep me' }]);
      expect(
        db.prepare('SELECT chapter_id FROM notes WHERE id=?').get('note'),
      ).toEqual({ chapter_id: chapters[1]!.id });
      const pages = (await (
        await fetch(url + buildBookPagesRoute(bookId, 'native'))
      ).json()) as BookPagesResponse;
      expect(pages.pages[1]?.canonicalText).toBe('Recovered passage');
      expect(
        db
          .prepare('SELECT physical_page,text FROM book_chunks WHERE book_id=?')
          .all(bookId),
      ).toEqual([{ physical_page: 2, text: 'Recovered passage' }]);
      expect(
        db
          .prepare(
            "SELECT id FROM async_jobs WHERE book_id=? AND job_type='pdf_parse'",
          )
          .all(bookId),
      ).toHaveLength(2);
    },
  );

  it('streams immediate SSE snapshot then incremental stage updates, persists native pages & outline chapters, and replays terminal snapshot on reconnect', async () => {
    const gatePage1 = makeDeferred<void>();
    const reachedPage1 = makeDeferred<void>();

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-jobs-sse-'),
      webDistDir: makeTempDir('qiandu-jobs-sse-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T13:00:00.000Z'),
      parseQueueHooks: {
        async onBeforePage(ctx) {
          if (ctx.physicalPage === 1) {
            reachedPage1.resolve();
            await gatePage1.promise;
          }
        },
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      pageLabels: [
        { startPageIndex: 0, style: 'r' },
        { startPageIndex: 1, style: 'D', startNumber: 1 },
      ],
      outlines: [
        { title: 'Foreword', pageNumber: 1 },
        { title: 'Chapter 1 Signal and Noise', pageNumber: 2 },
      ],
      pages: [
        { lines: [{ text: 'Foreword opening line.', y: 720, fontSize: 12 }] },
        {
          lines: [
            { text: 'Chapter 1 first paragraph.', y: 720, fontSize: 12 },
            { text: 'Chapter 1 second paragraph.', y: 660, fontSize: 12 },
          ],
        },
        { lines: [{ text: 'Chapter 1 closing page.', y: 720, fontSize: 12 }] },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'signal-and-noise.pdf'),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    expect(uploaded.job).not.toBeNull();
    const jobId = uploaded.job!.id;
    const bookId = uploaded.book.id;

    // Wait until parser hits page 1, then attach SSE client and release the gate once snapshot arrives.
    await reachedPage1.promise;

    const frames = await collectSseEvents(
      `${url}${buildJobEventsRoute(jobId)}`,
      {
        onFirstEvent: () => gatePage1.resolve(),
      },
    );

    expect(frames.length).toBeGreaterThanOrEqual(3);
    // First SSE event MUST be an immediate snapshot (F5: 重挂载先拉快照再订阅增量).
    expect(frames[0]!.event).toBe('snapshot');
    expect(frames[0]!.data.type).toBe('snapshot');
    expect(frames[0]!.data.job.id).toBe(jobId);

    // Subsequent events are incremental deltas covering parse -> chapterize -> succeeded.
    const updates = frames.slice(1);
    expect(
      updates.every((f) => f.event === 'update' && f.data.type === 'update'),
    ).toBe(true);
    const stagesSeen = updates.map((f) => f.data.job.stage);
    expect(stagesSeen).toContain('parse');
    expect(stagesSeen).toContain('chapterize');

    const finalFrame = frames[frames.length - 1]!;
    expect(finalFrame.data.job.status).toBe('succeeded');
    expect(finalFrame.data.job.progressPercent).toBe(100);
    expect(finalFrame.data.job.processedPages).toBe(3);
    expect(finalFrame.data.job.totalPages).toBe(3);

    // Reconnecting SSE after completion immediately sends a terminal snapshot and closes cleanly.
    const replayFrames = await collectSseEvents(
      `${url}${buildJobEventsRoute(jobId)}`,
    );
    expect(replayFrames).toHaveLength(1);
    expect(replayFrames[0]!.event).toBe('snapshot');
    expect(replayFrames[0]!.data.job.status).toBe('succeeded');

    // Verify REST snapshots: book detail, pages (native layer + printedPage), chapters, job.
    const detail = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(detail.book.importStatus).toBe('readable');
    expect(detail.book.pageCount).toBe(3);
    expect(detail.latestJob?.status).toBe('succeeded');

    const pagesRes = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'native')}`)
    ).json()) as BookPagesResponse;
    expect(pagesRes.layerType).toBe('native');
    expect(pagesRes.pages.map((p) => p.printedPage)).toEqual(['i', '1', '2']);
    expect(pagesRes.pages[1]!.paragraphs).toHaveLength(2);
    expect(pagesRes.pages[1]!.hasNativeText).toBe(true);

    const chaptersRes = (await (
      await fetch(`${url}${buildBookChaptersRoute(bookId)}`)
    ).json()) as BookChaptersResponse;
    expect(chaptersRes.chapters).toHaveLength(2);
    expect(chaptersRes.chapters[0]).toMatchObject({
      title: 'Foreword',
      startPhysicalPage: 1,
      endPhysicalPage: 1,
      startPrintedPage: 'i',
      source: 'outline',
    });
    expect(chaptersRes.chapters[1]).toMatchObject({
      title: 'Chapter 1 Signal and Noise',
      startPhysicalPage: 2,
      endPhysicalPage: 3,
      startPrintedPage: '1',
      endPrintedPage: '2',
      source: 'outline',
    });

    const jobSnapshot = (await (
      await fetch(`${url}${buildJobRoute(jobId)}`)
    ).json()) as JobResponse;
    expect(jobSnapshot.job.status).toBe('succeeded');
    expect(jobSnapshot.completedCheckpoints).toBeGreaterThanOrEqual(4); // 3 pages + chapters
  });

  it('persists per-page checkpoints on failure and skips already-parsed pages on POST /v1/jobs/:jobId/retry', async () => {
    const attemptPages = new Map<number, number[]>();

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-jobs-retry-'),
      webDistDir: makeTempDir('qiandu-jobs-retry-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T14:00:00.000Z'),
      parseQueueHooks: {
        onBeforePage(ctx) {
          const list = attemptPages.get(ctx.attempt) ?? [];
          list.push(ctx.physicalPage);
          attemptPages.set(ctx.attempt, list);
          if (ctx.attempt === 1 && ctx.physicalPage === 3) {
            throw new Error('simulated transient failure on page 3');
          }
        },
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      pages: [
        { lines: [{ text: 'Page one content', y: 720 }] },
        { lines: [{ text: 'Page two content', y: 720 }] },
        { lines: [{ text: 'Page three content', y: 720 }] },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'resumable.pdf'),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const jobId = uploaded.job!.id;
    const bookId = uploaded.book.id;

    // Wait via SSE for attempt 1 to fail on page 3.
    const failedFrames = await collectSseEvents(
      `${url}${buildJobEventsRoute(jobId)}`,
    );
    const lastFailed = failedFrames[failedFrames.length - 1]!;
    expect(lastFailed.data.job.status).toBe('failed');
    expect(lastFailed.data.job.errorMessage).toContain('page 3');
    expect(attemptPages.get(1)).toEqual([1, 2, 3]);

    // Pages 1 & 2 are already persisted in SQLite!
    const partialPages = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'native')}`)
    ).json()) as BookPagesResponse;
    expect(partialPages.pages.map((p) => p.physicalPage)).toEqual([1, 2]);

    const detailBeforeRetry = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(detailBeforeRetry.book.importStatus).toBe('parse_failed');

    // Trigger retry -> transitions through retrying -> running -> succeeded, parsing ONLY page 3!
    const retryRes = await fetch(`${url}${buildJobRetryRoute(jobId)}`, {
      method: 'POST',
    });
    expect(retryRes.status).toBe(200);
    const retriedBody = (await retryRes.json()) as JobResponse;
    expect(retriedBody.job.status).toBe('retrying');
    expect(retriedBody.job.attempt).toBe(2);

    const retryFrames = await collectSseEvents(
      `${url}${buildJobEventsRoute(jobId)}`,
    );
    expect(retryFrames[retryFrames.length - 1]!.data.job.status).toBe(
      'succeeded',
    );
    // Crucial checkpoint assertion: pages 1 and 2 were NEVER re-parsed on attempt 2!
    expect(attemptPages.get(2)).toEqual([3]);

    const allPages = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'native')}`)
    ).json()) as BookPagesResponse;
    expect(allPages.pages.map((p) => p.physicalPage)).toEqual([1, 2, 3]);
  });

  it('recovers interrupted parse jobs after server restart without re-parsing completed checkpoints', async () => {
    const dataDir = makeTempDir('qiandu-jobs-restart-');
    const webDistDir = makeTempDir('qiandu-jobs-restart-web-');
    const clock = createManualClock('2026-12-14T15:00:00.000Z');

    const reachedPage2 = makeDeferred<void>();
    const pagesBeforeRestart: number[] = [];

    const server1 = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock,
      parseQueueHooks: {
        async onBeforePage(ctx) {
          pagesBeforeRestart.push(ctx.physicalPage);
          if (ctx.physicalPage === 2) {
            reachedPage2.resolve();
            await new Promise<void>((_, reject) => {
              ctx.signal.addEventListener(
                'abort',
                () => reject(new Error('server shutdown')),
                { once: true },
              );
            });
          }
        },
      },
    });
    runningServers.push(server1);
    const { url: url1 } = await server1.start();

    const pdfBytes = buildValidPdfFixture({
      pages: [
        { lines: [{ text: 'Restart test page 1', y: 720 }] },
        { lines: [{ text: 'Restart test page 2', y: 720 }] },
        { lines: [{ text: 'Restart test page 3', y: 720 }] },
      ],
    });

    const uploadRes = await fetch(`${url1}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'restart-recovery.pdf'),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const jobId = uploaded.job!.id;
    const bookId = uploaded.book.id;

    // Wait until page 1 is checkpointed and page 2 is mid-flight, then stop server1 (simulating restart).
    await reachedPage2.promise;
    expect(pagesBeforeRestart).toEqual([1, 2]);
    await server1.stop();

    // Boot a brand-new server instance against the SAME dataDir.
    const pagesAfterRestart: number[] = [];
    const server2 = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock,
      parseQueueHooks: {
        onBeforePage(ctx) {
          pagesAfterRestart.push(ctx.physicalPage);
        },
      },
    });
    runningServers.push(server2);
    const { url: url2 } = await server2.start();

    // Follow SSE to completion on server2.
    const recoveryFrames = await collectSseEvents(
      `${url2}${buildJobEventsRoute(jobId)}`,
    );
    expect(recoveryFrames[recoveryFrames.length - 1]!.data.job.status).toBe(
      'succeeded',
    );
    // Page 1 was already checkpointed in SQLite before restart, so server2 only parses pages 2 & 3!
    expect(pagesAfterRestart).toEqual([2, 3]);

    const detail = (await (
      await fetch(`${url2}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(detail.book.importStatus).toBe('readable');
    expect(detail.book.pageCount).toBe(3);
  });

  it('cancels a running job cleanly via AbortController retaining partial pages, and marks corrupted PDFs parse_failed', async () => {
    const reachedPage2 = makeDeferred<void>();
    let observedAbort = false;
    const pagesParsed: number[] = [];

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-jobs-cancel-'),
      webDistDir: makeTempDir('qiandu-jobs-cancel-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T16:00:00.000Z'),
      parseQueueHooks: {
        async onBeforePage(ctx) {
          pagesParsed.push(ctx.physicalPage);
          if (ctx.attempt === 1 && ctx.physicalPage === 2) {
            reachedPage2.resolve();
            await new Promise<void>((_, reject) => {
              ctx.signal.addEventListener(
                'abort',
                () => {
                  observedAbort = true;
                  reject(new DOMException('Canceled', 'AbortError'));
                },
                { once: true },
              );
            });
          }
        },
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      pages: [
        { lines: [{ text: 'Cancelable page 1', y: 720 }] },
        { lines: [{ text: 'Cancelable page 2', y: 720 }] },
        { lines: [{ text: 'Cancelable page 3', y: 720 }] },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'cancelable.pdf'),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const jobId = uploaded.job!.id;
    const bookId = uploaded.book.id;

    await reachedPage2.promise;

    const cancelRes = await fetch(`${url}${buildJobCancelRoute(jobId)}`, {
      method: 'POST',
    });
    expect(cancelRes.status).toBe(200);
    const canceledBody = (await cancelRes.json()) as JobResponse;
    expect(canceledBody.job.status).toBe('canceled');
    expect(observedAbort).toBe(true);

    // Partial artifact (page 1) is preserved cleanly without corruption.
    const partialPages = (await (
      await fetch(`${url}${buildBookPagesRoute(bookId, 'native')}`)
    ).json()) as BookPagesResponse;
    expect(partialPages.pages.map((p) => p.physicalPage)).toEqual([1]);

    const detailCanceled = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(detailCanceled.book.importStatus).toBe('parse_canceled');

    // Retrying the canceled job finishes pages 2 & 3 without re-parsing page 1!
    pagesParsed.length = 0;
    const resumeRes = await fetch(`${url}${buildJobRetryRoute(jobId)}`, {
      method: 'POST',
    });
    expect(resumeRes.status).toBe(200);

    const resumedFrames = await collectSseEvents(
      `${url}${buildJobEventsRoute(jobId)}`,
    );
    expect(resumedFrames[resumedFrames.length - 1]!.data.job.status).toBe(
      'succeeded',
    );
    expect(pagesParsed).toEqual([2, 3]);

    // Corrupted PDF passing %PDF- header check registers immediately and transitions to parse_failed.
    const corruptUploadRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksUpload}`,
      {
        method: 'POST',
        body: makeUploadForm(
          new TextEncoder().encode('%PDF-1.4\n%%corrupted-garbage-body'),
          'corrupted.pdf',
        ),
      },
    );
    expect(corruptUploadRes.status).toBe(201);
    const corruptUploaded =
      (await corruptUploadRes.json()) as UploadBookResponse;
    const corruptJobFrames = await collectSseEvents(
      `${url}${buildJobEventsRoute(corruptUploaded.job!.id)}`,
    );
    expect(corruptJobFrames[corruptJobFrames.length - 1]!.data.job.status).toBe(
      'failed',
    );

    const corruptDetail = (await (
      await fetch(`${url}${buildBookRoute(corruptUploaded.book.id)}`)
    ).json()) as BookDetailResponse;
    expect(corruptDetail.book.importStatus).toBe('parse_failed');
  });

  it('handles cancelJob immediately followed by retryJob while the aborted attempt is still tearing down without stranding or overwriting status', async () => {
    const reachedPage2Attempt1 = makeDeferred<void>();
    const finishAttempt1Teardown = makeDeferred<void>();
    const attemptPages = new Map<number, number[]>();

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-jobs-cancel-retry-race-'),
      webDistDir: makeTempDir('qiandu-jobs-cancel-retry-race-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T16:15:00.000Z'),
      parseQueueHooks: {
        async onBeforePage(ctx) {
          const list = attemptPages.get(ctx.attempt) ?? [];
          list.push(ctx.physicalPage);
          attemptPages.set(ctx.attempt, list);
          if (ctx.attempt === 1 && ctx.physicalPage === 2) {
            reachedPage2Attempt1.resolve();
            // Intentionally keep attempt 1 in-flight until AFTER retryJob has been invoked.
            await finishAttempt1Teardown.promise;
            throw new DOMException('Delayed abort teardown', 'AbortError');
          }
        },
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      pages: [
        { lines: [{ text: 'Race test page 1', y: 720 }] },
        { lines: [{ text: 'Race test page 2', y: 720 }] },
        { lines: [{ text: 'Race test page 3', y: 720 }] },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'cancel-retry-race.pdf'),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const jobId = uploaded.job!.id;
    const bookId = uploaded.book.id;

    await reachedPage2Attempt1.promise;

    // 1. Cancel while attempt 1 is still active and tearing down.
    const cancelRes = await fetch(`${url}${buildJobCancelRoute(jobId)}`, {
      method: 'POST',
    });
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as JobResponse).job.status).toBe(
      'canceled',
    );

    // 2. IMMEDIATELY retry BEFORE attempt 1 finishes teardown!
    const retryRes = await fetch(`${url}${buildJobRetryRoute(jobId)}`, {
      method: 'POST',
    });
    expect(retryRes.status).toBe(200);
    const retried = (await retryRes.json()) as JobResponse;
    expect(retried.job.status).toBe('retrying');
    expect(retried.job.attempt).toBe(2);

    // 3. Attach SSE stream, then allow aborted attempt 1 to throw and finish teardown.
    const frames = await collectSseEvents(
      `${url}${buildJobEventsRoute(jobId)}`,
      {
        onFirstEvent: () => finishAttempt1Teardown.resolve(),
      },
    );

    const finalJob = frames[frames.length - 1]!.data.job;
    expect(finalJob.status).toBe('succeeded');
    expect(finalJob.attempt).toBe(2);
    expect(finalJob.processedPages).toBe(3);
    expect(attemptPages.get(2)).toEqual([2, 3]);

    const detail = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(detail.book.importStatus).toBe('readable');
    expect(detail.book.pageCount).toBe(3);
  });

  it('transitions books.import_status out of parsing when soft-deleted mid-parse so restoring never leaves the book stuck in parsing', async () => {
    const reachedPage2 = makeDeferred<void>();

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-jobs-soft-delete-'),
      webDistDir: makeTempDir('qiandu-jobs-soft-delete-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T16:30:00.000Z'),
      parseQueueHooks: {
        async onBeforePage(ctx) {
          if (ctx.attempt === 1 && ctx.physicalPage === 2) {
            reachedPage2.resolve();
            await new Promise<void>((_, reject) => {
              ctx.signal.addEventListener(
                'abort',
                () => reject(new DOMException('Deleted', 'AbortError')),
                { once: true },
              );
            });
          }
        },
      },
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      pages: [
        { lines: [{ text: 'Soft-delete page 1', y: 720 }] },
        { lines: [{ text: 'Soft-delete page 2', y: 720 }] },
      ],
    });

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makeUploadForm(pdfBytes, 'delete-while-parsing.pdf'),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;
    const jobId = uploaded.job!.id;

    await reachedPage2.promise;

    // Soft-delete while parsing is actively in progress.
    const deleteRes = await fetch(`${url}${buildBookRoute(bookId)}`, {
      method: 'DELETE',
    });
    expect(deleteRes.status).toBe(200);

    // Restore from trash -> must NOT be stuck in 'parsing'.
    const restoreRes = await fetch(`${url}${buildBookRestoreRoute(bookId)}`, {
      method: 'POST',
    });
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()) as RestoreBookResponse;
    expect(restored.book.importStatus).toBe('parse_canceled');

    const detail = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(detail.book.importStatus).toBe('parse_canceled');
    expect(detail.latestJob?.id).toBe(jobId);
    expect(detail.latestJob?.status).toBe('canceled');

    // Retrying the canceled job after restore completes cleanly to readable.
    const retryRes = await fetch(`${url}${buildJobRetryRoute(jobId)}`, {
      method: 'POST',
    });
    expect(retryRes.status).toBe(200);
    const frames = await collectSseEvents(
      `${url}${buildJobEventsRoute(jobId)}`,
    );
    expect(frames[frames.length - 1]!.data.job.status).toBe('succeeded');

    const detailAfterRetry = (await (
      await fetch(`${url}${buildBookRoute(bookId)}`)
    ).json()) as BookDetailResponse;
    expect(detailAfterRetry.book.importStatus).toBe('readable');
  });
});
