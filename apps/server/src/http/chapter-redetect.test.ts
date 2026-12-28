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
import { buildNestedTocEpub } from '../../test/epub-fixture.ts';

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

function buildNestedOutlineBookPdf(): Uint8Array {
  return buildValidPdfFixture({
    outlines: [
      {
        title: '第一章 开始',
        pageNumber: 1,
        children: [
          { title: '小节一', pageNumber: 2 },
          { title: '小节二', pageNumber: 4 },
        ],
      },
      { title: '第二章 结束', pageNumber: 7 },
    ],
    pages: Array.from({ length: 12 }, (_, index) => ({
      lines: [
        {
          text: '正文页 ' + String(index + 1) + ' 提供可识别文字内容。',
          y: 700,
          fontSize: 12,
        },
      ],
    })),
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
  it('returns separate conflict reasons while import and page extraction are incomplete', async () => {
    const { server, url } = await startTestServer();
    const bookId = await uploadAndWaitForReadable(
      url,
      buildJunkOutlineBookPdf(),
    );
    const db = server.getDatabase()!.db;
    db.prepare("UPDATE books SET import_status='parsing' WHERE id=?").run(
      bookId,
    );
    const unreadable = await fetch(
      url + buildBookChaptersRedetectRoute(bookId),
      { method: 'POST' },
    );
    expect(unreadable.status).toBe(409);
    expect(await unreadable.json()).toMatchObject({
      error: { reason: 'book_not_readable' },
    });

    db.prepare("UPDATE books SET import_status='readable' WHERE id=?").run(
      bookId,
    );
    db.prepare('DELETE FROM book_pages WHERE book_id=?').run(bookId);
    const noPages = await fetch(url + buildBookChaptersRedetectRoute(bookId), {
      method: 'POST',
    });
    expect(noPages.status).toBe(409);
    expect(await noPages.json()).toMatchObject({
      error: { reason: 'pages_not_extracted' },
    });
  });

  it('redetects PDF outlines at all three granularity settings', async () => {
    const { url } = await startTestServer();
    const bookId = await uploadAndWaitForReadable(
      url,
      buildNestedOutlineBookPdf(),
    );
    const request = (granularity?: 'auto' | 'level1' | 'level2') =>
      fetch(url + buildBookChaptersRedetectRoute(bookId), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(granularity ? { granularity } : {}),
      });
    const auto = await request();
    const autoBody = (await auto.json()) as RedetectChaptersResponse;
    expect(auto.status).toBe(200);
    const level1 = await request('level1');
    const level1Body = (await level1.json()) as RedetectChaptersResponse;
    expect(level1.status).toBe(200);
    expect(level1Body.chapters.map((chapter) => chapter.title)).toEqual([
      '第一章 开始',
      '第二章 结束',
    ]);
    const level2 = await request('level2');
    const level2Body = (await level2.json()) as RedetectChaptersResponse;
    expect(level2.status).toBe(200);
    expect(level2Body.chapters.length).toBeGreaterThan(
      level1Body.chapters.length,
    );
    expect(autoBody.chapters.length).toBeGreaterThanOrEqual(
      level1Body.chapters.length,
    );
  });

  it('redetects EPUB books at selected nested TOC granularities', async () => {
    const { url } = await startTestServer();
    const response = await fetch(url + LIBRARY_API_ROUTES.booksUpload, {
      method: 'POST',
      headers: {
        'content-type': 'application/epub+zip',
        'x-filename': 'nested.epub',
      },
      body: Buffer.from(buildNestedTocEpub()),
    });
    expect(response.status).toBe(201);
    const bookId = ((await response.json()) as UploadBookResponse).book.id;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const detail = await fetch(url + '/v1/books/' + bookId);
      if (
        ((await detail.json()) as { book: { importStatus: string } }).book
          .importStatus === 'readable'
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const level1 = await fetch(url + buildBookChaptersRedetectRoute(bookId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ granularity: 'level1' }),
    });
    expect(level1.status).toBe(200);
    const level1Body = (await level1.json()) as RedetectChaptersResponse;
    expect(level1Body.chapters.map((chapter) => chapter.title)).toEqual([
      '第一章 开始',
      '第二章 结束',
    ]);

    const level2 = await fetch(url + buildBookChaptersRedetectRoute(bookId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ granularity: 'level2' }),
    });
    expect(level2.status).toBe(200);
    expect(
      ((await level2.json()) as RedetectChaptersResponse).chapters.length,
    ).toBeGreaterThan(level1Body.chapters.length);

    const automatic = await fetch(
      url + buildBookChaptersRedetectRoute(bookId),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(automatic.status).toBe(200);
    expect(
      ((await automatic.json()) as RedetectChaptersResponse).chapters,
    ).toHaveLength(2);
  });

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

    db.prepare(
      "INSERT INTO notes (id,book_id,type,body,anchor_kind,physical_page,chapter_id,created_at,updated_at) VALUES ('note_page_10',?,'margin','页码锚定笔记','chapter',10,'legacy_ch_0','2026-12-25T00:00:00.000Z','2026-12-25T00:00:00.000Z')",
    ).run(bookId);
    db.prepare(
      "INSERT INTO reading_progress (book_id,current_physical_page,current_chapter_id,chapter_states_json,updated_at) VALUES (?,11,'legacy_ch_0','{\"legacy\":\"stale\"}','2026-12-25T00:00:00.000Z')",
    ).run(bookId);
    db.prepare(
      "INSERT INTO chat_threads (id,kind,book_id,title,scope,created_at,updated_at) VALUES ('free_chat_kept','free_chat',?,'自由对话','book','2026-12-25T00:00:00.000Z','2026-12-25T00:00:00.000Z')",
    ).run(bookId);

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

    const detailWithPrep = await fetch(url + '/v1/books/' + bookId);
    expect(
      ((await detailWithPrep.json()) as { chapterMaintenance: unknown })
        .chapterMaintenance,
    ).toMatchObject({
      hasActiveJob: false,
      hasExistingPrep: true,
      hasRealLearningHistory: false,
      chapters: expect.arrayContaining([
        expect.objectContaining({
          chapterId: 'legacy_ch_0',
          hasPrep: true,
          hasRealLearningHistory: false,
        }),
      ]),
    });
    db.prepare(
      "UPDATE async_jobs SET status='queued',finished_at=NULL WHERE id='job_old_prep'",
    ).run();
    const activeJobRes = await fetch(
      url + buildBookChaptersRedetectRoute(bookId),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(activeJobRes.status).toBe(409);
    expect(await activeJobRes.json()).toMatchObject({
      error: { reason: 'active_job' },
    });
    db.prepare(
      "UPDATE async_jobs SET status='canceled' WHERE id='job_old_prep'",
    ).run();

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
    expect(await blockedRes.json()).toMatchObject({
      error: {
        reason: 'needs_clear_prep',
        message: expect.stringContaining('清理旧备课'),
      },
    });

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
      .prepare(
        "SELECT chapter_id FROM notes WHERE book_id = ? AND body='Important insight on foundations'",
      )
      .get(bookId) as { chapter_id: string };
    expect(notesRow.chapter_id).toBe(redetected.chapters[0]!.id);
    expect(
      db.prepare('SELECT chapter_id FROM notes WHERE id=?').get('note_page_10')
        ?.chapter_id,
    ).toBe(redetected.chapters[1]!.id);

    // 3. An empty session is cleaned automatically and does not block redetection.
    db.prepare(
      `INSERT INTO learning_sessions (id, book_id, chapter_id, mode, stage, status, started_at, updated_at)
       VALUES ('sess_1', ?, ?, 'cognitive', 'reading', 'active', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`,
    ).run(bookId, redetected.chapters[0]!.id);

    db.prepare(
      "INSERT INTO learning_events (id,session_id,book_id,chapter_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,answer_mode,started_at,local_day,created_at) VALUES ('event_skipped','sess_1',?,?,'[]','pre_reading','manual','{}','skipped','2026-12-25T00:00:00.000Z','2026-12-25','2026-12-25T00:00:00.000Z')",
    ).run(bookId, redetected.chapters[0]!.id);
    const emptySessionRes = await fetch(
      `${url}${buildBookChaptersRedetectRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clearExistingPrep: true }),
      },
    );
    expect(emptySessionRes.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT count(*) AS count FROM learning_sessions WHERE book_id=?',
        )
        .get(bookId)?.count,
    ).toBe(0);
    const currentChapter = (
      (await emptySessionRes.json()) as RedetectChaptersResponse
    ).chapters[0]!;
    db.prepare(
      `INSERT INTO learning_sessions (id, book_id, chapter_id, mode, stage, status, started_at, updated_at)
       VALUES ('sess_real', ?, ?, 'cognitive', 'reading', 'closed', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`,
    ).run(bookId, currentChapter.id);
    db.prepare(
      `INSERT INTO learning_events (id, session_id, book_id, chapter_id, object_ids_json, event_type, trigger_reason, question_snapshot_json, answer_mode, started_at, local_day, created_at)
       VALUES ('event_real', 'sess_real', ?, ?, '[]', 'post_free_recall', 'manual', '{}', 'free_text', '2026-12-25T00:00:00.000Z', '2026-12-25', '2026-12-25T00:00:00.000Z')`,
    ).run(bookId, currentChapter.id);
    db.prepare('UPDATE learning_events SET takeaway_json=? WHERE id=?').run(
      JSON.stringify({
        schemaVer: 1,
        kind: 'if_then',
        title: '保留收获',
        body: '清晰保留',
        source: { chapterId: null, objectIds: [], noteId: null, anchorPage: 3 },
      }),
      'event_real',
    );
    const historyBlockedRes = await fetch(
      `${url}${buildBookChaptersRedetectRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clearExistingPrep: true }),
      },
    );
    expect(historyBlockedRes.status).toBe(409);
    expect(await historyBlockedRes.json()).toMatchObject({
      error: { reason: 'needs_clear_learning_history' },
    });
    const clearedRes = await fetch(
      `${url}${buildBookChaptersRedetectRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clearExistingPrep: true,
          clearLearningHistory: true,
        }),
      },
    );
    expect(clearedRes.status).toBe(200);
    const clearedBody = (await clearedRes.json()) as RedetectChaptersResponse;
    expect(clearedBody).toMatchObject({ clearedLearningHistory: true });
    expect(
      db
        .prepare(
          'SELECT count(*) AS count FROM learning_events WHERE book_id=?',
        )
        .get(bookId)?.count,
    ).toBe(0);
    expect(
      db
        .prepare(
          'SELECT current_physical_page, current_chapter_id, chapter_states_json FROM reading_progress WHERE book_id=?',
        )
        .get(bookId),
    ).toEqual({
      current_physical_page: 11,
      current_chapter_id: clearedBody.chapters[1]!.id,
      chapter_states_json: '{}',
    });
    expect(
      db
        .prepare('SELECT count(*) AS count FROM chat_threads WHERE id=?')
        .get('free_chat_kept')?.count,
    ).toBe(1);
    expect(
      db
        .prepare('SELECT count(*) AS count FROM notes WHERE book_id=?')
        .get(bookId)?.count,
    ).toBe(3);
    const takeawayResponse = await fetch(
      url + '/v1/books/' + bookId + '/takeaways',
    );
    expect(
      ((await takeawayResponse.json()) as { items: unknown }).items,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ body: '保留收获\n\n清晰保留' }),
      ]),
    );
  });
});
