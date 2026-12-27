import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildBookTakeawaysRoute,
  createManualClock,
  type BookTakeawaysResponse,
  type TakeawayPayload,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from './server.ts';

const clock = createManualClock('2026-12-27T08:00:00.000Z');
let root: string;
let url: string;
let server: QianduServer;
let db: DatabaseSync;

async function getJson<T>(path: string, expectedStatus = 200): Promise<T> {
  const response = await fetch(url + path);
  const body = (await response.json()) as T;
  expect(response.status, JSON.stringify(body)).toBe(expectedStatus);
  return body;
}

beforeEach(async () => {
  clock.set('2026-12-27T08:00:00.000Z');
  root = mkdtempSync(join(tmpdir(), 'qiandu-takeaways-'));
  server = createQianduServer({
    host: '127.0.0.1',
    authMode: 'none',
    port: 0,
    clock,
    dataDir: root,
    webDistDir: root,
  });
  url = (await server.start()).url;
  db = server.getDatabase()!.db;
  db.exec(`
    INSERT INTO books(id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, allow_outbound_content, reading_goal, created_at, updated_at)
    VALUES ('book-1', 'hash-1', '测试书', 'book.pdf', 1, 'books/book-1.pdf', 1, '理解核心机制', '2026-12-27T07:00:00.000Z', '2026-12-27T07:00:00.000Z');
    INSERT INTO book_chapters(id, book_id, chapter_index, title, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at)
    VALUES ('ch-1', 'book-1', 0, '第一章 机制', 1, 5, '1', '5', 'outline', 1, '2026-12-27T07:00:00.000Z');
  `);
});

afterEach(async () => {
  await server.stop();
  rmSync(root, { recursive: true, force: true });
});

describe('GET /v1/books/:bookId/takeaways', () => {
  it('returns empty items and zeroed counts for a book without takeaways', async () => {
    const body = await getJson<BookTakeawaysResponse>(
      buildBookTakeawaysRoute('book-1'),
    );
    expect(body).toEqual({
      bookId: 'book-1',
      items: [],
      countsByKind: {
        if_then: 0,
        belief_reversal: 0,
        synthesis: 0,
        insight: 0,
      },
    });
  });

  it('returns 404 for unknown or soft-deleted books', async () => {
    await getJson(buildBookTakeawaysRoute('missing-book'), 404);
    db.exec(
      "UPDATE books SET deleted_at = '2026-12-27T07:30:00.000Z' WHERE id = 'book-1'",
    );
    await getJson(buildBookTakeawaysRoute('book-1'), 404);
  });

  it('aggregates takeaway_json kinds, legacy post_apply fallback, and read-only insight notes while skipping invalid or superseded rows', async () => {
    const reversal: TakeawayPayload = {
      schemaVer: 1,
      kind: 'belief_reversal',
      title: '认知反转',
      body: '原本以为反复阅读有效，其实主动提取更牢固。',
      source: {
        chapterId: 'ch-1',
        objectIds: ['obj-1'],
        noteId: null,
        anchorPage: null,
      },
    };
    const synthesis: TakeawayPayload = {
      schemaVer: 1,
      kind: 'synthesis',
      title: '收官统合',
      body: '全书围绕记忆提取与迁移两条主线展开。',
      source: {
        chapterId: null,
        objectIds: ['obj-1', 'obj-2'],
        noteId: null,
        anchorPage: null,
      },
    };
    const ifThen: TakeawayPayload = {
      schemaVer: 1,
      kind: 'if_then',
      title: '行动意图',
      body: '如果读完一章，我就合书写出三个要点。',
      source: {
        chapterId: 'ch-1',
        objectIds: ['obj-2'],
        noteId: null,
        anchorPage: null,
      },
    };

    const insertEvent = db.prepare(`
      INSERT INTO learning_events (
        id, book_id, chapter_id, object_ids_json, event_type, trigger_reason,
        question_snapshot_json, answer_text, answer_mode, takeaway_json,
        superseded_by, started_at, local_day, tz_offset, created_at
      ) VALUES (?, 'book-1', ?, ?, ?, 'manual', '{}', ?, 'free_text', ?, ?, ?, '2026-12-27', 480, ?)
    `);
    insertEvent.run(
      'ev-if-then',
      'ch-1',
      '["obj-2"]',
      'post_apply',
      JSON.stringify({ answerText: '应用回答', intentionText: ifThen.body }),
      JSON.stringify(ifThen),
      null,
      '2026-12-27T07:10:00.000Z',
      '2026-12-27T07:10:00.000Z',
    );
    insertEvent.run(
      'ev-reversal',
      'ch-1',
      '["obj-1"]',
      'post_reclaim',
      '读后修正',
      JSON.stringify(reversal),
      null,
      '2026-12-27T07:20:00.000Z',
      '2026-12-27T07:20:00.000Z',
    );
    insertEvent.run(
      'ev-synthesis',
      null,
      '["obj-1","obj-2"]',
      'post_reclaim',
      '收官',
      JSON.stringify(synthesis),
      null,
      '2026-12-27T07:40:00.000Z',
      '2026-12-27T07:40:00.000Z',
    );
    insertEvent.run(
      'ev-superseded',
      'ch-1',
      '["obj-1"]',
      'post_reclaim',
      '旧版本',
      JSON.stringify({ ...reversal, body: '不应出现' }),
      'ev-reversal',
      '2026-12-27T07:15:00.000Z',
      '2026-12-27T07:15:00.000Z',
    );
    insertEvent.run(
      'ev-bad-json',
      'ch-1',
      '[]',
      'post_apply',
      '',
      '{not-valid-json',
      null,
      '2026-12-27T07:25:00.000Z',
      '2026-12-27T07:25:00.000Z',
    );
    insertEvent.run(
      'ev-legacy-apply',
      'ch-1',
      '["obj-legacy"]',
      'post_apply',
      JSON.stringify({
        answerText: '旧答案',
        intentionText: '如果开会前五分钟，我就列三个问题。',
      }),
      null,
      null,
      '2026-12-27T07:05:00.000Z',
      '2026-12-27T07:05:00.000Z',
    );

    const insertNote = db.prepare(`
      INSERT INTO notes (
        id, book_id, type, body, anchor_kind, physical_page, printed_page,
        layer_type, start_offset, end_offset, quote, chapter_id, deleted_at,
        created_at, updated_at
      ) VALUES (?, 'book-1', ?, ?, 'quote', 3, '3', 'native', 0, 4, '原文引文', 'ch-1', ?, ?, ?)
    `);
    insertNote.run(
      'note-insight-1',
      'insight',
      '这是我的体悟卡内容',
      null,
      '2026-12-27T07:30:00.000Z',
      '2026-12-27T07:30:00.000Z',
    );
    insertNote.run(
      'note-insight-deleted',
      'insight',
      '已删除的体悟卡',
      '2026-12-27T07:35:00.000Z',
      '2026-12-27T07:31:00.000Z',
      '2026-12-27T07:35:00.000Z',
    );
    insertNote.run(
      'note-margin-1',
      'margin',
      '普通批注不应混入体悟卡',
      null,
      '2026-12-27T07:32:00.000Z',
      '2026-12-27T07:32:00.000Z',
    );

    const notesBefore = db
      .prepare('SELECT id, type, body, updated_at FROM notes ORDER BY id')
      .all();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const body = await getJson<BookTakeawaysResponse>(
        buildBookTakeawaysRoute('book-1'),
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(body.countsByKind).toEqual({
        if_then: 2,
        belief_reversal: 1,
        synthesis: 1,
        insight: 1,
      });
      expect(body.items.map((item) => item.id)).toEqual([
        'ev-synthesis',
        'insight:note-insight-1',
        'ev-reversal',
        'ev-if-then',
        'ev-legacy-apply',
      ]);
      expect(body.items[0]).toMatchObject({
        kind: 'synthesis',
        chapterTitle: null,
        source: { chapterId: null, objectIds: ['obj-1', 'obj-2'] },
      });
      expect(body.items[1]).toMatchObject({
        kind: 'insight',
        body: '这是我的体悟卡内容',
        chapterTitle: '第一章 机制',
        source: {
          chapterId: 'ch-1',
          objectIds: [],
          noteId: 'note-insight-1',
          anchorPage: 3,
        },
      });
      expect(body.items[4]).toMatchObject({
        kind: 'if_then',
        title: '行动意图',
        body: '如果开会前五分钟，我就列三个问题。',
        chapterTitle: '第一章 机制',
        source: { chapterId: 'ch-1', objectIds: ['obj-legacy'] },
      });
    } finally {
      warnSpy.mockRestore();
    }

    const notesAfter = db
      .prepare('SELECT id, type, body, updated_at FROM notes ORDER BY id')
      .all();
    expect(notesAfter).toEqual(notesBefore);
  });
});
