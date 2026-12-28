import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBookChaptersMergeRoute,
  createManualClock,
  LIBRARY_API_ROUTES,
  type UploadBookResponse,
} from '@qiandu/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const activeServers: QianduServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) await activeServers.pop()!.stop();
  while (tempDirs.length > 0)
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function startServer() {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-merge-'));
  tempDirs.push(root);
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(root, 'data'),
    webDistDir: join(root, 'web'),
    authMode: 'none',
    clock: createManualClock('2026-12-25T00:00:00.000Z'),
  });
  activeServers.push(server);
  const { url } = await server.start();
  return { server, url };
}

function fixture() {
  return buildValidPdfFixture({
    outlines: [
      { title: '第一章', pageNumber: 1 },
      { title: '第二章', pageNumber: 4 },
      { title: '第三章', pageNumber: 7 },
    ],
    pages: Array.from({ length: 9 }, (_, index) => ({
      lines: [
        {
          text: `第 ${Math.floor(index / 3) + 1} 章 正文内容 ${index + 1}`,
          y: 700,
          fontSize: 12,
        },
      ],
    })),
  });
}

async function upload(url: string) {
  const response = await fetch(url + LIBRARY_API_ROUTES.booksUpload, {
    method: 'POST',
    headers: {
      'content-type': 'application/pdf',
      'x-filename': 'merge.pdf',
    },
    body: Buffer.from(fixture()),
  });
  expect(response.status).toBe(201);
  const bookId = ((await response.json()) as UploadBookResponse).book.id;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const detail = await fetch(`${url}/v1/books/${bookId}`);
    const body = (await detail.json()) as { book: { importStatus: string } };
    if (body.book.importStatus === 'readable') return bookId;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('book did not become readable');
}

describe('POST /v1/books/:bookId/chapters/merge', () => {
  it('validates adjacency and keeps the first ID while rebinding references', async () => {
    const { server, url } = await startServer();
    const bookId = await upload(url);
    const db = server.getDatabase()!.db;
    const rows = db
      .prepare(
        'SELECT id FROM book_chapters WHERE book_id=? ORDER BY chapter_index',
      )
      .all(bookId) as Array<{ id: string }>;
    expect(rows.length).toBeGreaterThanOrEqual(3);
    const invalid = await fetch(url + buildBookChaptersMergeRoute(bookId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chapterIds: [rows[0]!.id, rows[2]!.id] }),
    });
    expect(invalid.status).toBe(400);
    const first = rows[0]!.id;
    const second = rows[1]!.id;
    db.prepare(
      `INSERT INTO notes (id,book_id,type,body,anchor_kind,physical_page,chapter_id,created_at,updated_at)
       VALUES ('merge-note',?,'margin','keep me','chapter',2,?,'2026-12-25T00:00:00.000Z','2026-12-25T00:00:00.000Z')`,
    ).run(bookId, second);
    db.prepare(
      `INSERT INTO reading_progress (book_id,current_physical_page,current_chapter_id,chapter_states_json,updated_at)
       VALUES (?,2,?,'{}','2026-12-25T00:00:00.000Z')`,
    ).run(bookId, second);
    const merged = await fetch(url + buildBookChaptersMergeRoute(bookId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chapterIds: [first, second],
        title: '合并后的章节',
      }),
    });
    expect(merged.status).toBe(200);
    const body = (await merged.json()) as {
      mergedChapter: { id: string; title: string };
      reboundNotesCount: number;
      chapters: Array<{ id: string; chapterIndex: number }>;
    };
    expect(body.mergedChapter).toMatchObject({
      id: first,
      title: '合并后的章节',
    });
    expect(body.reboundNotesCount).toBe(1);
    expect(
      db.prepare('SELECT chapter_id FROM notes WHERE id=?').get('merge-note'),
    ).toMatchObject({ chapter_id: first });
    expect(
      db
        .prepare(
          'SELECT current_chapter_id FROM reading_progress WHERE book_id=?',
        )
        .get(bookId),
    ).toMatchObject({ current_chapter_id: first });
    expect(body.chapters.map((chapter) => chapter.chapterIndex)).toEqual([
      0, 1,
    ]);
  });

  it('blocks selected learning history but preserves untouched chapter rows and prep', async () => {
    const { server, url } = await startServer();
    const bookId = await upload(url);
    const db = server.getDatabase()!.db;
    const rows = db
      .prepare(
        'SELECT id FROM book_chapters WHERE book_id=? ORDER BY chapter_index',
      )
      .all(bookId) as Array<{ id: string }>;
    const [first, second, third] = rows.map((row) => row.id) as [
      string,
      string,
      string,
    ];
    db.prepare(
      `INSERT INTO chapter_prep_states(chapter_id,book_id,status,total_clusters,usable_clusters,total_objects,updated_at)
       VALUES (?,?,'ready',1,1,1,'2026-12-25T00:00:00.000Z')`,
    ).run(third, bookId);
    db.prepare(
      `INSERT INTO learning_sessions(id,book_id,chapter_id,mode,stage,status,started_at,updated_at)
       VALUES ('merge-session',?,?,'cognitive','reading','closed','2026-12-25T00:00:00.000Z','2026-12-25T00:00:00.000Z')`,
    ).run(bookId, second);
    db.prepare(
      `INSERT INTO learning_events(id,session_id,book_id,chapter_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,answer_mode,started_at,local_day,created_at)
       VALUES ('merge-event','merge-session',?,?,'[]','post_free_recall','manual','{}','free_text','2026-12-25T00:00:00.000Z','2026-12-25','2026-12-25T00:00:00.000Z')`,
    ).run(bookId, second);
    const blocked = await fetch(url + buildBookChaptersMergeRoute(bookId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chapterIds: [first, second] }),
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      error: { reason: 'needs_clear_learning_history' },
    });
    const merged = await fetch(url + buildBookChaptersMergeRoute(bookId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chapterIds: [first, second],
        clearLearningHistory: true,
      }),
    });
    expect(merged.status).toBe(200);
    expect(
      db
        .prepare(
          'SELECT count(*) AS count FROM chapter_prep_states WHERE chapter_id=?',
        )
        .get(third),
    ).toMatchObject({ count: 1 });
    expect(
      db
        .prepare('SELECT id FROM learning_events WHERE id=?')
        .get('merge-event'),
    ).toBeUndefined();
  });
});
