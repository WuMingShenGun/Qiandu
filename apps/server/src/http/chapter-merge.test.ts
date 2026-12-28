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
      "INSERT INTO reading_progress (book_id,current_physical_page,current_chapter_id,chapter_states_json,pause_point_json,updated_at) VALUES (?,2,?,'{}',?,'2026-12-25T00:00:00.000Z')",
    ).run(
      bookId,
      second,
      JSON.stringify({
        chapterId: second,
        chapterTitle: '第二章',
        physicalPage: 4,
      }),
    );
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
    expect(
      JSON.parse(
        (
          db
            .prepare(
              'SELECT pause_point_json FROM reading_progress WHERE book_id=?',
            )
            .get(bookId) as { pause_point_json: string }
        ).pause_point_json,
      ),
    ).toMatchObject({ chapterId: first, chapterTitle: '合并后的章节' });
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

  it('reports secondary graph correction references consistently with the merge guard', async () => {
    const { server, url } = await startServer();
    const bookId = await upload(url);
    const db = server.getDatabase()!.db;
    const rows = db
      .prepare(
        'SELECT id FROM book_chapters WHERE book_id=? ORDER BY chapter_index',
      )
      .all(bookId) as Array<{ id: string }>;
    const first = rows[0]!.id;
    const second = rows[1]!.id;
    const now = '2026-12-25T00:00:00.000Z';
    db.prepare(
      "INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,created_at,updated_at) VALUES ('merge-secondary-object',?,?,'concept','Object','[]',?,?)",
    ).run(bookId, second, now, now);
    db.prepare(
      "INSERT INTO graph_corrections(id,book_id,action_type,target_layer,target_id,secondary_id,anchor_fingerprint_json,payload_json,review_status,created_at) VALUES ('merge-secondary-correction',?,'merge_node','l2','unrelated-object','merge-secondary-object','{}','{}','applied',?)",
    ).run(bookId, now);

    const detail = await fetch(url + '/v1/books/' + bookId);
    const detailBody = (await detail.json()) as {
      chapterMaintenance: {
        chapters: Array<{ chapterId: string; hasPrep: boolean }>;
      };
    };
    expect(
      detailBody.chapterMaintenance.chapters.find(
        (chapter) => chapter.chapterId === second,
      )?.hasPrep,
    ).toBe(true);
    const conflict = await fetch(url + buildBookChaptersMergeRoute(bookId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chapterIds: [first, second] }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { reason: 'needs_clear_prep' },
    });
  });

  it('promotes an empty-own-page content parent and isolates review rows during merge', async () => {
    const { server, url } = await startServer();
    const bookId = await upload(url);
    const db = server.getDatabase()!.db;
    const rows = db
      .prepare(
        'SELECT id FROM book_chapters WHERE book_id=? ORDER BY chapter_index',
      )
      .all(bookId) as Array<{ id: string }>;
    const first = rows[0]!.id;
    const second = rows[1]!.id;
    const untouched = rows[2]!.id;
    const now = '2026-12-25T00:00:00.000Z';
    db.prepare(
      "UPDATE book_chapters SET section_kind='content',prep_enabled=0,prep_start_physical_page=NULL,prep_end_physical_page=NULL WHERE id=?",
    ).run(first);
    db.prepare(
      "INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,created_at,updated_at) VALUES ('merge-review-second',?,?,'concept','Second','[]',?,?),('merge-review-untouched',?,?,'concept','Untouched','[]',?,?)",
    ).run(bookId, second, now, now, bookId, untouched, now, now);
    db.prepare(
      "INSERT INTO review_items(id,book_id,knowledge_object_id,fsrs_state_json,due_at,created_at,updated_at) VALUES ('merge-review-item-second',?,'merge-review-second','{}',?,?,?),('merge-review-item-untouched',?,'merge-review-untouched','{}',?,?,?)",
    ).run(bookId, now, now, now, bookId, now, now, now);
    db.prepare(
      "INSERT INTO review_logs(id,book_id,review_item_id,rating,rating_source,scheduler_before_json,scheduler_after_json,local_day,reviewed_at) VALUES ('merge-review-log-second',?,'merge-review-item-second','good','user_self_rated','{}','{}','2026-12-25',?),('merge-review-log-untouched',?,'merge-review-item-untouched','good','user_self_rated','{}','{}','2026-12-25',?)",
    ).run(bookId, now, bookId, now);

    const merged = await fetch(url + buildBookChaptersMergeRoute(bookId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chapterIds: [first, second],
        clearExistingPrep: true,
        clearLearningHistory: true,
      }),
    });
    expect(merged.status).toBe(200);
    const survivor = db
      .prepare('SELECT section_kind,prep_enabled FROM book_chapters WHERE id=?')
      .get(first);
    expect(survivor).toMatchObject({
      section_kind: 'content',
      prep_enabled: 1,
    });
    expect(
      db
        .prepare(
          "SELECT count(*) AS count FROM review_items WHERE id='merge-review-item-second'",
        )
        .get(),
    ).toMatchObject({ count: 0 });
    expect(
      db
        .prepare(
          "SELECT count(*) AS count FROM review_logs WHERE id='merge-review-log-second'",
        )
        .get(),
    ).toMatchObject({ count: 0 });
    expect(
      db
        .prepare(
          "SELECT count(*) AS count FROM review_items WHERE id='merge-review-item-untouched'",
        )
        .get(),
    ).toMatchObject({ count: 1 });
    expect(
      db
        .prepare(
          "SELECT count(*) AS count FROM review_logs WHERE id='merge-review-log-untouched'",
        )
        .get(),
    ).toMatchObject({ count: 1 });
  });
});
