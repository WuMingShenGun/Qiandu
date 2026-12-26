import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBookChaptersRedetectRoute,
  buildBookChaptersRoute,
  buildBookNotesRoute,
  createManualClock,
  LIBRARY_API_ROUTES,
  type RedetectChaptersResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const activeServers: QianduServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startTestServer() {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-redetect-'));
  tempDirs.push(root);
  const clock = createManualClock('2026-12-25T00:00:00.000Z');
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(root, 'data'),
    webDistDir: join(root, 'web'),
    authMode: 'none',
    clock,
  });
  activeServers.push(server);
  const { url } = await server.start();
  return { server, url };
}

function buildJunkOutlineBookPdf(): Uint8Array {
  const totalPages = 14;
  const outlines = [
    { title: 'cov001', pageNumber: 1 },
    { title: '!00001', pageNumber: 2 },
    ...Array.from({ length: totalPages - 2 }, (_, idx) => ({
      title: String(idx + 1).padStart(6, '0'),
      pageNumber: idx + 3,
    })),
  ];
  return buildValidPdfFixture({
    outlines,
    pages: Array.from({ length: totalPages }, (_, idx) => {
      const p = idx + 1;
      if (p === 1) {
        return {
          lines: [{ text: 'Flow Book Cover', y: 700, fontSize: 22 }],
        };
      }
      if (p === 2) {
        return {
          lines: [
            { text: 'Contents', y: 740, fontSize: 18 },
            { text: 'Chapter 1 Foundations ...... 1', y: 700, fontSize: 12 },
            { text: 'Chapter 2 Deep Flow ...... 7', y: 680, fontSize: 12 },
          ],
        };
      }
      if (p === 3) {
        return {
          lines: [
            { text: 'Chapter 1 Foundations', y: 720, fontSize: 20 },
            {
              text: 'Body prose introducing the foundations of attention and flow.',
              y: 680,
              fontSize: 12,
            },
          ],
        };
      }
      if (p === 9) {
        return {
          lines: [
            { text: 'Chapter 2 Deep Flow', y: 720, fontSize: 20 },
            {
              text: 'Body prose explaining how challenge and skill create flow.',
              y: 680,
              fontSize: 12,
            },
          ],
        };
      }
      return {
        lines: [
          {
            text: `Ordinary body paragraph on page ${p} describing daily engagement.`,
            y: 700,
            fontSize: 12,
          },
          {
            text: p < 9 ? 'Chapter 1 Foundations' : 'Chapter 2 Deep Flow',
            y: 80,
            fontSize: 10,
          },
        ],
      };
    }),
  });
}

async function uploadAndWaitForReadable(
  url: string,
  pdfBytes: Uint8Array,
): Promise<string> {
  const res = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/pdf',
      'x-filename': encodeURIComponent('flow-book.pdf'),
    },
    body: Buffer.from(pdfBytes),
  });
  expect(res.status).toBe(201);
  const uploaded = (await res.json()) as UploadBookResponse;
  const bookId = uploaded.book.id;

  for (let i = 0; i < 60; i += 1) {
    const detailRes = await fetch(`${url}/v1/books/${bookId}`);
    const detail = (await detailRes.json()) as {
      book: { importStatus: string };
    };
    if (detail.book.importStatus === 'readable') {
      return bookId;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Book did not become readable in time');
}

describe('POST /v1/books/:bookId/chapters/redetect', () => {
  it('filters junk PDG outlines on import, and redetects legacy broken books with prep-clear confirmation and learning-history protection', async () => {
    const { server, url } = await startTestServer();
    const bookId = await uploadAndWaitForReadable(
      url,
      buildJunkOutlineBookPdf(),
    );

    // 1. Fresh import already rejected the junk PDG outline and extracted 2 clean chapters from TOC.
    const initialChaptersRes = await fetch(
      `${url}${buildBookChaptersRoute(bookId)}`,
    );
    expect(initialChaptersRes.status).toBe(200);
    const initialChapters = (await initialChaptersRes.json()) as {
      chapters: Array<{
        id: string;
        title: string;
        startPhysicalPage: number;
        endPhysicalPage: number;
      }>;
    };
    expect(
      initialChapters.chapters.map((c) => ({
        title: c.title,
        start: c.startPhysicalPage,
        end: c.endPhysicalPage,
      })),
    ).toEqual([
      { title: 'Chapter 1 Foundations', start: 3, end: 8 },
      { title: 'Chapter 2 Deep Flow', start: 9, end: 14 },
    ]);

    // 2. Simulate an already-imported legacy book with 12 broken 1-page PDG chapters + a note + canceled prep artifacts.
    const db = server.getDatabase()!.db;
    db.prepare('DELETE FROM book_chapters WHERE book_id = ?').run(bookId);
    for (let i = 0; i < 12; i += 1) {
      const page = i + 3;
      db.prepare(
        `INSERT INTO book_chapters (
           id, book_id, chapter_index, title, level, start_physical_page, end_physical_page,
           start_printed_page, end_printed_page, source, confidence, created_at,
           section_kind, kind_source, kind_confidence, kind_disagreement,
           prep_start_physical_page, prep_end_physical_page
         ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 'outline', 0.95, '2026-12-25T00:00:00.000Z', 'content', 'ai', 0.9, 0, ?, ?)`,
      ).run(
        `legacy_ch_${i}`,
        bookId,
        i,
        String(i + 1).padStart(6, '0'),
        page,
        page,
        String(page),
        String(page),
        page,
        page,
      );
    }

    // Attach a user chapter note on legacy_ch_0 (page 3) so we verify it remaps cleanly.
    const noteRes = await fetch(`${url}${buildBookNotesRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'margin',
        body: 'Important insight on foundations',
        anchor: { kind: 'chapter', chapterId: 'legacy_ch_0' },
      }),
    });
    expect(noteRes.status).toBe(201);

    // Add canceled prep artifacts on legacy_ch_0 (matching user screenshot: prepared chapter, 0 evaluated).
    db.prepare(`UPDATE books SET prep_status = 'partial' WHERE id = ?`).run(
      bookId,
    );
    db.prepare(
      `INSERT INTO chapter_prep_states (chapter_id, book_id, status, total_clusters, usable_clusters, total_objects, prepared_at, updated_at)
       VALUES ('legacy_ch_0', ?, 'ready', 1, 1, 3, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`,
    ).run(bookId);
    db.prepare(
      `INSERT INTO async_jobs (id, job_type, book_id, status, stage, progress_percent, processed_pages, total_pages, attempt, created_at, updated_at, finished_at)
       VALUES ('job_old_prep', 'prep', ?, 'canceled', 'qc', 8, 1, 12, 1, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`,
    ).run(bookId);

    // 2a. Invalid request field returns 400.
    const badRes = await fetch(
      `${url}${buildBookChaptersRedetectRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clearExistingPrep: 'yes' }),
      },
    );
    expect(badRes.status).toBe(400);

    // 2b. Without clearExistingPrep, returns 409 because old prep artifacts exist.
    const blockedRes = await fetch(
      `${url}${buildBookChaptersRedetectRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(blockedRes.status).toBe(409);

    // 2c. With clearExistingPrep: true, clears obsolete prep + old prep job, rebuilds 2 real chapters, remaps note!
    const okRes = await fetch(
      `${url}${buildBookChaptersRedetectRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clearExistingPrep: true }),
      },
    );
    expect(okRes.status).toBe(200);
    const redetected = (await okRes.json()) as RedetectChaptersResponse;
    expect(redetected.clearedExistingPrep).toBe(true);
    expect(redetected.detectionMethod).toBe('toc');
    expect(redetected.chapters.map((c) => c.title)).toEqual([
      'Chapter 1 Foundations',
      'Chapter 2 Deep Flow',
    ]);

    // Verify old prep status and obsolete prep job were cleanly reset.
    const prepRes = await fetch(`${url}/v1/books/${bookId}/prep`);
    const prepBody = (await prepRes.json()) as {
      prepStatus: string;
      latestPrepJob: unknown;
    };
    expect(prepBody.prepStatus).toBe('not_started');
    expect(prepBody.latestPrepJob).toBeNull();

    // Verify user note was remapped to the new Chapter 1 ID.
    const notesRow = db
      .prepare('SELECT chapter_id FROM notes WHERE book_id = ?')
      .get(bookId) as { chapter_id: string };
    expect(notesRow.chapter_id).toBe(redetected.chapters[0]!.id);

    // 3. Once learning history exists, redetect is strictly rejected with 409 even with clearExistingPrep: true.
    db.prepare(
      `INSERT INTO learning_sessions (id, book_id, chapter_id, mode, stage, status, started_at, updated_at)
       VALUES ('sess_1', ?, ?, 'cognitive', 'reading', 'active', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`,
    ).run(bookId, redetected.chapters[0]!.id);

    const historyBlockedRes = await fetch(
      `${url}${buildBookChaptersRedetectRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clearExistingPrep: true }),
      },
    );
    expect(historyBlockedRes.status).toBe(409);
  });
});
