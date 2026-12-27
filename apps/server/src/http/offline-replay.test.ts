import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OFFLINE_API_ROUTES,
  REVIEW_API_ROUTES,
  buildBookOfflinePackRoute,
  buildReviewOfflineSnapshotRoute,
  createInitialFsrsCardState,
  createManualClock,
  scheduleFsrsReview,
  type BookOfflinePackResponse,
  type NextReviewQuestionResponse,
  type OfflineReplayResponse,
  type ReviewOfflineSnapshotResponse,
  type ReviewSessionResponse,
} from '@qiandu/shared';
import { startLlmUpstreamStub } from '../../../../scripts/lib/e2e-stubs.ts';
import { createQianduServer } from './server.ts';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup(initialIso = '2026-12-10T10:00:00.000Z') {
  const root = mkdtempSync(join(tmpdir(), 'offline-replay-'));
  const clock = createManualClock(initialIso);
  const server = createQianduServer({
    clock,
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: join(root, 'web'),
    purgeSweepIntervalMs: 0,
  });
  cleanup.push(async () => {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const { url } = await server.start();
  const db = server.getDatabase()!.db;

  async function request<T>(
    path: string,
    method: 'GET' | 'POST' = 'GET',
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const response = await fetch(`${url}${path}`, {
      method,
      headers:
        body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await response.json()) as T;
    return { status: response.status, data };
  }

  function seedBook(opts: {
    bookId: string;
    title?: string;
    importStatus?:
      'uploading' | 'parsing' | 'parse_failed' | 'parse_canceled' | 'readable';
    readingMode?: 'cognitive' | 'reflective';
    pageText?: string;
  }) {
    const nowIso = clock.toIsoString();
    const pageText =
      opts.pageText ??
      '这是第一页的正文内容，包含关键论点与详细论证。第二句话补充说明背景条件。';
    db.prepare(
      `INSERT INTO books (
         id, file_hash, title, original_filename, file_size_bytes,
         original_pdf_path, file_format, preferred_render_mode,
         reading_mode, allow_outbound_content, page_count, import_status,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'test.pdf', 1024, ?, 'pdf', 'auto', ?, 1, 1, ?, ?, ?)`,
    ).run(
      opts.bookId,
      `sha-${opts.bookId}`,
      opts.title ?? `Book ${opts.bookId}`,
      `books/${opts.bookId}/original.pdf`,
      opts.readingMode ?? 'cognitive',
      opts.importStatus ?? 'readable',
      nowIso,
      nowIso,
    );
    db.prepare(
      `INSERT INTO book_chapters (
         id, book_id, chapter_index, title, level,
         start_physical_page, end_physical_page,
         start_printed_page, end_printed_page,
         source, confidence, section_kind, prep_enabled, created_at
       ) VALUES (?, ?, 0, '第一章', 1, 1, 1, '1', '1', 'outline', 1, 'content', 1, ?)`,
    ).run(`${opts.bookId}-ch1`, opts.bookId, nowIso);
    db.prepare(
      `INSERT INTO book_pages (
         book_id, physical_page, layer_type, printed_page,
         canonical_text, paragraphs_json, has_native_text, char_count, extracted_at
       ) VALUES (?, 1, 'native', '1', ?, '[]', 1, ?, ?)`,
    ).run(opts.bookId, pageText, pageText.length, nowIso);
    return { chapterId: `${opts.bookId}-ch1`, pageText };
  }

  function seedDueObject(opts: {
    bookId: string;
    objectId: string;
    chapterId?: string;
    dueAt?: string;
    lastReviewIso?: string;
    stateVersion?: number;
    status?: 'scheduled' | 'disabled';
    postponedUntilAt?: string | null;
    statement?: string;
    questionStem?: string;
  }) {
    const nowIso = clock.toIsoString();
    const chapterId = opts.chapterId ?? `${opts.bookId}-ch1`;
    const statement = opts.statement ?? `核心结论 ${opts.objectId}`;
    db.prepare(
      `INSERT INTO knowledge_objects (
         id, book_id, chapter_id, chapter_seq, object_type,
         statement, anchors_json, status, importance, is_orphaned,
         state_version, created_at, updated_at
       ) VALUES (?, ?, ?, 1, 'claim', ?, ?, ?, 3, 0, ?, ?, ?)`,
    ).run(
      opts.objectId,
      opts.bookId,
      chapterId,
      statement,
      JSON.stringify([
        {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          startOffset: 0,
          endOffset: 9,
          quote: '这是第一页的正文内',
          contextBefore: '',
          contextAfter: '容',
        },
      ]),
      opts.status ?? 'scheduled',
      opts.stateVersion ?? 2,
      nowIso,
      nowIso,
    );
    const baseState = createInitialFsrsCardState('2026-12-01T00:00:00.000Z');
    const reviewedIso = opts.lastReviewIso ?? '2026-12-01T08:00:00.000Z';
    const fsrsState = scheduleFsrsReview({
      state: baseState,
      rating: 'again',
      targetRetention: 0.8,
      nowIso: reviewedIso,
    }).after;
    db.prepare(
      `INSERT INTO review_items (
         id, book_id, knowledge_object_id, fsrs_state_json,
         baseline_before_today_json, last_judged_local_day,
         due_at, postponed_until_at, last_verdict, last_rating,
         consecutive_easy, is_stabilized, first_reviewed_at, state_version,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, '2026-12-01', ?, ?, 'missed', 'again', 0, 0, ?, 1, ?, ?)`,
    ).run(
      `ri-${opts.objectId}`,
      opts.bookId,
      opts.objectId,
      JSON.stringify(fsrsState),
      JSON.stringify(baseState),
      opts.dueAt ?? '2026-12-09T00:00:00.000Z',
      opts.postponedUntilAt ?? null,
      reviewedIso,
      nowIso,
      nowIso,
    );
    if (opts.questionStem) {
      db.prepare(
        `INSERT INTO questions (
           id, book_id, chapter_id, cluster_id, question_type,
           stem, answer_points_json, coverage_object_ids_json,
           evidence_anchors_json, question_version, qc_status, created_at
         ) VALUES (?, ?, ?, NULL, 'single_checkpoint', ?, ?, ?, ?, 1, 'passed', ?)`,
      ).run(
        `q-${opts.objectId}`,
        opts.bookId,
        chapterId,
        opts.questionStem,
        JSON.stringify([{ objectId: opts.objectId, text: statement }]),
        JSON.stringify([opts.objectId]),
        JSON.stringify([]),
        nowIso,
      );
    }
    return { fsrsState, itemId: `ri-${opts.objectId}` };
  }

  async function enableReviewModel() {
    const secret = randomUUID();
    const upstream = await startLlmUpstreamStub(secret, () => ({}));
    cleanup.push(() => upstream.close());
    await request('/v1/providers', 'POST', {
      id: 'local',
      kind: 'http',
      displayName: 'Loop',
      baseUrl: upstream.baseUrl,
      defaultProtocol: 'openai-chat',
      apiKey: secret,
    });
    await request('/v1/models', 'POST', {
      providerId: 'local',
      modelId: 'memory',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
      tier: 'standard',
    });
  }

  return {
    clock,
    db,
    url,
    request,
    seedBook,
    seedDueObject,
    enableReviewModel,
  };
}

describe('offline pack and lease-free review snapshot', () => {
  it('returns book offline pack, backfills legacy PDF page_blocks, includes footnotes and active notes, and rejects missing/non-readable books', async () => {
    const { db, request, seedBook } = await setup();
    const { pageText } = seedBook({
      bookId: 'book-pack-1',
      title: 'Offline Book',
    });
    seedBook({ bookId: 'book-parsing', importStatus: 'parsing' });

    // Seed footnote in book_media_assets
    db.prepare(
      `INSERT INTO book_media_assets (
         id, book_id, asset_kind, logical_key, physical_page, footnote_text, created_at
       ) VALUES ('fn-1', 'book-pack-1', 'footnote', 'fn:1', 1, '这是第一条脚注说明。', '2026-12-10T10:00:00.000Z')`,
    ).run();

    // Seed one active note and one soft-deleted note
    db.prepare(
      `INSERT INTO notes (
         id, book_id, type, body, anchor_kind, physical_page, printed_page,
         layer_type, start_offset, end_offset, quote, context_before, context_after,
         anchor_status, created_at, updated_at
       ) VALUES ('n-active', 'book-pack-1', 'margin', '活跃笔记', 'quote', 1, '1',
         'native', 0, 5, '这是第一页', '', '', 'anchored', '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO notes (
         id, book_id, type, body, anchor_kind, physical_page, printed_page,
         layer_type, start_offset, end_offset, quote, context_before, context_after,
         anchor_status, deleted_at, created_at, updated_at
       ) VALUES ('n-deleted', 'book-pack-1', 'margin', '已删笔记', 'quote', 1, '1',
         'native', 0, 5, '这是第一页', '', '', 'anchored', '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:00.000Z', '2026-12-10T10:00:00.000Z')`,
    ).run();

    // Ensure book_page_blocks starts empty (legacy PDF)
    expect(
      Number(
        db
          .prepare(
            'SELECT COUNT(*) AS n FROM book_page_blocks WHERE book_id = ?',
          )
          .get('book-pack-1')!.n,
      ),
    ).toBe(0);

    const missing = await request(buildBookOfflinePackRoute('no-such-book'));
    expect(missing.status).toBe(404);

    const parsing = await request(buildBookOfflinePackRoute('book-parsing'));
    expect(parsing.status).toBe(409);

    const pack = await request<BookOfflinePackResponse>(
      buildBookOfflinePackRoute('book-pack-1'),
    );
    expect(pack.status).toBe(200);
    expect(pack.data.book.id).toBe('book-pack-1');
    expect(pack.data.book.title).toBe('Offline Book');
    expect(pack.data.chapters).toHaveLength(1);
    expect(pack.data.pageBlocks).toHaveLength(1);
    expect(pack.data.pageBlocks[0]!.canonicalText).toBe(pageText);
    expect(pack.data.pageBlocks[0]!.blocks.length).toBeGreaterThan(0);
    expect(pack.data.footnotes).toEqual({ 'fn:1': '这是第一条脚注说明。' });
    expect(pack.data.notes.map((n) => n.id)).toEqual(['n-active']);
    expect(pack.data.packedAt).toBe('2026-12-10T10:00:00.000Z');

    // Backfill persisted in book_page_blocks
    expect(
      Number(
        db
          .prepare(
            'SELECT COUNT(*) AS n FROM book_page_blocks WHERE book_id = ?',
          )
          .get('book-pack-1')!.n,
      ),
    ).toBe(1);
  });

  it('returns strictly lease-free review offline snapshot, leaves desktop review session unlocked, excludes postponed/disabled/hidden items, and returns empty during vacation pause', async () => {
    const { db, request, seedBook, seedDueObject, enableReviewModel } =
      await setup();
    await enableReviewModel();
    seedBook({ bookId: 'book-rev-1' });
    seedDueObject({
      bookId: 'book-rev-1',
      objectId: 'obj-due',
      questionStem: '为什么第一页是关键论证？',
    });
    seedDueObject({
      bookId: 'book-rev-1',
      objectId: 'obj-postponed',
      postponedUntilAt: '2026-12-12T00:00:00.000Z',
    });
    seedDueObject({
      bookId: 'book-rev-1',
      objectId: 'obj-disabled',
      status: 'disabled',
    });
    seedDueObject({
      bookId: 'book-rev-1',
      objectId: 'obj-hidden',
    });
    db.prepare(
      `INSERT INTO graph_corrections (
         id, book_id, action_type, target_layer, target_id,
         anchor_fingerprint_json, payload_json, review_status, created_at
       ) VALUES ('gc-1', 'book-rev-1', 'hide_node', 'l2', 'obj-hidden', '{}', '{}', 'applied', '2026-12-10T00:00:00.000Z')`,
    ).run();

    // Limit validation
    expect(
      (await request(`${OFFLINE_API_ROUTES.reviewOfflineSnapshot}?limit=101`))
        .status,
    ).toBe(400);
    expect(
      (await request(`${OFFLINE_API_ROUTES.reviewOfflineSnapshot}?limit=0`))
        .status,
    ).toBe(400);

    // Fetch pack & snapshot
    const packRes = await request<BookOfflinePackResponse>(
      buildBookOfflinePackRoute('book-rev-1'),
    );
    expect(packRes.status).toBe(200);

    const snap = await request<ReviewOfflineSnapshotResponse>(
      buildReviewOfflineSnapshotRoute(50),
    );
    expect(snap.status).toBe(200);
    expect(snap.data.snapshotAt).toBe('2026-12-10T10:00:00.000Z');
    expect(snap.data.items.map((i) => i.objectId)).toEqual(['obj-due']);
    expect(snap.data.items[0]!.questionStem).toBe('为什么第一页是关键论证？');
    expect(snap.data.items[0]!.currentStateVersion).toBe(2);
    expect(snap.data.items[0]!.currentLastReview).toBe(
      '2026-12-01T08:00:00.000Z',
    );
    expect(snap.data.items[0]!.answerPoints).toEqual([
      { objectId: 'obj-due', text: '核心结论 obj-due' },
    ]);

    // STRICTLY ZERO leases and reservations!
    expect(
      Number(db.prepare('SELECT COUNT(*) AS n FROM review_leases').get()!.n),
    ).toBe(0);
    expect(
      Number(
        db.prepare('SELECT COUNT(*) AS n FROM review_reservations').get()!.n,
      ),
    ).toBe(0);

    // Desktop online review session can still immediately draw the exact same card!
    const started = await request<ReviewSessionResponse>(
      REVIEW_API_ROUTES.sessions,
      'POST',
      { requestId: 'desktop-start-1' },
    );
    expect(started.status).toBe(200);
    const nextRes = await request<NextReviewQuestionResponse>(
      `/v1/review/sessions/${started.data.session.id}/next`,
      'POST',
      { requestId: 'desktop-next-1' },
    );
    expect(nextRes.status).toBe(200);
    expect(nextRes.data.question?.coverage.map((c) => c.objectId)).toEqual([
      'obj-due',
    ]);

    // During vacation pause -> snapshot returns empty list
    db.prepare(
      `UPDATE runtime_settings SET vacation_paused_at = '2026-12-10T09:00:00.000Z' WHERE id = 1`,
    ).run();
    const pausedSnap = await request<ReviewOfflineSnapshotResponse>(
      OFFLINE_API_ROUTES.reviewOfflineSnapshot,
    );
    expect(pausedSnap.status).toBe(200);
    expect(pausedSnap.data.items).toEqual([]);
  });
});

describe('POST /v1/offline/replay — create_note 4-branch state machine', () => {
  it('validates top-level payload shape and max batch size of 100', async () => {
    const { request } = await setup();

    expect(
      (await request(OFFLINE_API_ROUTES.replayOfflineQueue, 'POST', {})).status,
    ).toBe(400);
    expect(
      (
        await request(OFFLINE_API_ROUTES.replayOfflineQueue, 'POST', {
          items: 'bad',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(OFFLINE_API_ROUTES.replayOfflineQueue, 'POST', {
          items: Array.from({ length: 101 }, () => ({})),
        })
      ).status,
    ).toBe(400);

    const empty = await request<OfflineReplayResponse>(
      OFFLINE_API_ROUTES.replayOfflineQueue,
      'POST',
      { items: [] },
    );
    expect(empty.status).toBe(200);
    expect(empty.data.results).toEqual([]);
  });

  it('handles normal insert, duplicate_ack, 50-char shifted relocation, neighbor/clamped page relocation, 4-level miss applied_reanchor, and missing_skipped with HTTP 200', async () => {
    const { db, request, seedBook } = await setup();
    const { chapterId, pageText } = seedBook({
      bookId: 'book-note-1',
      pageText:
        '前文铺垫段落内容足够长以便测试定位锚点。这是唯一需要精准定位的核心原句。后文继续展开论证细节和具体案例。',
    });
    const quote = '这是唯一需要精准定位的核心原句。';
    const quoteStart = pageText.indexOf(quote);
    const quoteEnd = quoteStart + quote.length;
    const contextBefore = pageText.slice(0, quoteStart);
    const contextAfter = pageText.slice(quoteEnd);

    // 1. Normal insert + highlight (type: 'highlight' maps to DB type 'margin' with empty body)
    const first = await request<OfflineReplayResponse>(
      OFFLINE_API_ROUTES.replayOfflineQueue,
      'POST',
      {
        items: [
          {
            actionType: 'create_note',
            requestId: 'req-note-1',
            noteId: 'note-off-1',
            bookId: 'book-note-1',
            chapterId,
            type: 'margin',
            category: 'thought',
            body: '离线写下的批注',
            anchor: {
              kind: 'quote',
              physicalPage: 1,
              layerType: 'native',
              startOffset: quoteStart,
              endOffset: quoteEnd,
              quote,
              contextBefore,
              contextAfter,
            },
            createdAt: '2026-12-10T09:00:00.000Z',
          },
          {
            actionType: 'create_note',
            requestId: 'req-hl-1',
            noteId: 'note-hl-1',
            bookId: 'book-note-1',
            chapterId,
            type: 'highlight',
            body: '',
            anchor: {
              kind: 'quote',
              physicalPage: 1,
              layerType: 'native',
              startOffset: quoteStart,
              endOffset: quoteEnd,
              quote,
              contextBefore,
              contextAfter,
            },
            createdAt: '2026-12-10T09:01:00.000Z',
          },
        ],
      },
    );
    expect(first.status).toBe(200);
    expect(first.data.results).toEqual([
      {
        requestId: 'req-note-1',
        actionType: 'create_note',
        itemStatus: 'applied',
        noteId: 'note-off-1',
      },
      {
        requestId: 'req-hl-1',
        actionType: 'create_note',
        itemStatus: 'applied',
        noteId: 'note-hl-1',
      },
    ]);

    const storedNote1 = db
      .prepare(
        'SELECT id, type, body, category, start_offset, end_offset, anchor_status, client_request_id FROM notes WHERE id = ?',
      )
      .get('note-off-1') as Record<string, unknown>;
    expect(storedNote1.type).toBe('margin');
    expect(storedNote1.body).toBe('离线写下的批注');
    expect(storedNote1.category).toBe('thought');
    expect(storedNote1.start_offset).toBe(quoteStart);
    expect(storedNote1.end_offset).toBe(quoteEnd);
    expect(storedNote1.anchor_status).toBe('anchored');
    expect(storedNote1.client_request_id).toBe('req-note-1');

    // Duplicate retry by same requestId (and also by same noteId with different requestId)
    const dup = await request<OfflineReplayResponse>(
      OFFLINE_API_ROUTES.replayOfflineQueue,
      'POST',
      {
        items: [
          {
            actionType: 'create_note',
            requestId: 'req-note-1',
            noteId: 'note-off-1-alt',
            bookId: 'book-note-1',
            chapterId,
            type: 'margin',
            body: '离线写下的批注',
            anchor: {
              kind: 'quote',
              physicalPage: 1,
              layerType: 'native',
              startOffset: quoteStart,
              endOffset: quoteEnd,
              quote,
              contextBefore,
              contextAfter,
            },
            createdAt: '2026-12-10T09:00:00.000Z',
          },
          {
            actionType: 'create_note',
            requestId: 'req-note-1-new-req',
            noteId: 'note-off-1',
            bookId: 'book-note-1',
            chapterId,
            type: 'margin',
            body: '离线写下的批注',
            anchor: {
              kind: 'quote',
              physicalPage: 1,
              layerType: 'native',
              startOffset: quoteStart,
              endOffset: quoteEnd,
              quote,
              contextBefore,
              contextAfter,
            },
            createdAt: '2026-12-10T09:00:00.000Z',
          },
        ],
      },
    );
    expect(dup.status).toBe(200);
    expect(dup.data.results).toEqual([
      {
        requestId: 'req-note-1',
        actionType: 'create_note',
        itemStatus: 'duplicate_ack',
        noteId: 'note-off-1',
      },
      {
        requestId: 'req-note-1-new-req',
        actionType: 'create_note',
        itemStatus: 'duplicate_ack',
        noteId: 'note-off-1',
      },
    ]);
    expect(
      Number(
        db
          .prepare('SELECT COUNT(*) AS n FROM notes WHERE book_id = ?')
          .get('book-note-1')!.n,
      ),
    ).toBe(2);

    // 2. Simulate re-parse inserting 50 chars at start of page 1 -> anchor-engine relocates
    const prefix50 = '一二三四五六七八九十'.repeat(5);
    expect(prefix50.length).toBe(50);
    const shiftedText = prefix50 + pageText;
    db.prepare(
      `UPDATE book_pages SET canonical_text = ?, char_count = ? WHERE book_id = 'book-note-1' AND physical_page = 1 AND layer_type = 'native'`,
    ).run(shiftedText, shiftedText.length);

    // 3. Also test 4-level miss on completely rewritten quote -> applied_reanchor (HTTP 200!)
    // 4. Also test deleted/non-existent book -> missing_skipped
    const batch2 = await request<OfflineReplayResponse>(
      OFFLINE_API_ROUTES.replayOfflineQueue,
      'POST',
      {
        items: [
          {
            actionType: 'create_note',
            requestId: 'req-note-shifted',
            noteId: 'note-shifted',
            bookId: 'book-note-1',
            chapterId,
            type: 'margin',
            body: '偏移重定位批注',
            anchor: {
              kind: 'quote',
              physicalPage: 1,
              layerType: 'native',
              startOffset: quoteStart,
              endOffset: quoteEnd,
              quote,
              contextBefore,
              contextAfter,
            },
            createdAt: '2026-12-10T09:05:00.000Z',
          },
          {
            actionType: 'create_note',
            requestId: 'req-note-miss',
            noteId: 'note-miss',
            bookId: 'book-note-1',
            chapterId,
            type: 'margin',
            body: '重解析后失配也要完整保留的感悟',
            anchor: {
              kind: 'quote',
              physicalPage: 99,
              layerType: 'native',
              startOffset: 10,
              endOffset: 25,
              quote: '这段文字已经被新版彻底删改不复存在',
              contextBefore: '旧前文',
              contextAfter: '旧后文',
            },
            createdAt: '2026-12-10T09:06:00.000Z',
          },
          {
            actionType: 'create_note',
            requestId: 'req-note-deleted-book',
            noteId: 'note-deleted-book',
            bookId: 'book-gone',
            chapterId: null,
            type: 'margin',
            body: '已删书籍的笔记',
            anchor: { kind: 'book' },
            createdAt: '2026-12-10T09:07:00.000Z',
          },
        ],
      },
    );
    expect(batch2.status).toBe(200);
    expect(batch2.data.results).toEqual([
      {
        requestId: 'req-note-shifted',
        actionType: 'create_note',
        itemStatus: 'applied',
        noteId: 'note-shifted',
      },
      {
        requestId: 'req-note-miss',
        actionType: 'create_note',
        itemStatus: 'applied_reanchor',
        noteId: 'note-miss',
      },
      {
        requestId: 'req-note-deleted-book',
        actionType: 'create_note',
        itemStatus: 'missing_skipped',
      },
    ]);

    const shiftedRow = db
      .prepare(
        'SELECT start_offset, end_offset, anchor_status FROM notes WHERE id = ?',
      )
      .get('note-shifted') as Record<string, unknown>;
    expect(shiftedRow.anchor_status).toBe('anchored');
    expect(shiftedRow.start_offset).toBe(quoteStart + 50);
    expect(shiftedRow.end_offset).toBe(quoteEnd + 50);

    const missRow = db
      .prepare(
        'SELECT body, quote, physical_page, context_before, context_after, anchor_status FROM notes WHERE id = ?',
      )
      .get('note-miss') as Record<string, unknown>;
    expect(missRow.anchor_status).toBe('needs_reanchor');
    expect(missRow.body).toBe('重解析后失配也要完整保留的感悟');
    expect(missRow.quote).toBe('这段文字已经被新版彻底删改不复存在');
    expect(missRow.context_before).toBe('旧前文');
    expect(missRow.context_after).toBe('旧后文');
    expect(missRow.physical_page).toBe(1); // safely clamped to max page 1
  });
});

describe('POST /v1/offline/replay — mental_review anti-regression and mixed 8-item batch', () => {
  it('advances FSRS for fresh mental_review, deduplicates retries, blocks stale/regressing reviews byte-for-byte with state_write=0, and skips missing objects', async () => {
    const { db, request, seedBook, seedDueObject } = await setup();
    const { chapterId } = seedBook({ bookId: 'book-mr-1' });
    const freshObj = seedDueObject({
      bookId: 'book-mr-1',
      objectId: 'obj-fresh',
      chapterId,
      stateVersion: 2,
      lastReviewIso: '2026-12-01T08:00:00.000Z',
    });
    const staleVerObj = seedDueObject({
      bookId: 'book-mr-1',
      objectId: 'obj-stale-ver',
      chapterId,
      stateVersion: 5, // desktop already bumped version from 4 -> 5
      lastReviewIso: '2026-12-01T08:00:00.000Z',
    });
    const olderTimeObj = seedDueObject({
      bookId: 'book-mr-1',
      objectId: 'obj-older-time',
      chapterId,
      stateVersion: 2,
      lastReviewIso: '2026-12-10T09:30:00.000Z', // desktop reviewed later than offline 09:00
    });

    const staleBefore = db
      .prepare(
        `SELECT ri.fsrs_state_json, ri.state_version AS item_ver, ko.state_version AS obj_ver
         FROM review_items ri JOIN knowledge_objects ko ON ko.id = ri.knowledge_object_id
         WHERE ri.knowledge_object_id = 'obj-stale-ver'`,
      )
      .get() as Record<string, unknown>;
    const olderBefore = db
      .prepare(
        `SELECT ri.fsrs_state_json, ri.state_version AS item_ver, ko.state_version AS obj_ver
         FROM review_items ri JOIN knowledge_objects ko ON ko.id = ri.knowledge_object_id
         WHERE ri.knowledge_object_id = 'obj-older-time'`,
      )
      .get() as Record<string, unknown>;

    const res = await request<OfflineReplayResponse>(
      OFFLINE_API_ROUTES.replayOfflineQueue,
      'POST',
      {
        items: [
          {
            actionType: 'mental_review',
            requestId: 'req-mr-apply',
            objectId: 'obj-fresh',
            bookId: 'book-mr-1',
            chapterId,
            expectedStateVersion: 2,
            rating: 'good',
            offlineReviewedAt: '2026-12-10T09:00:00.000Z',
            localDay: '2026-12-10',
            tzOffsetMinutes: 480,
          },
          {
            actionType: 'mental_review',
            requestId: 'req-mr-stale-ver',
            objectId: 'obj-stale-ver',
            bookId: 'book-mr-1',
            chapterId,
            expectedStateVersion: 4, // behind current 5
            rating: 'again',
            offlineReviewedAt: '2026-12-10T09:10:00.000Z',
            localDay: '2026-12-10',
            tzOffsetMinutes: 480,
          },
          {
            actionType: 'mental_review',
            requestId: 'req-mr-older-time',
            objectId: 'obj-older-time',
            bookId: 'book-mr-1',
            chapterId,
            expectedStateVersion: 2,
            rating: 'again',
            offlineReviewedAt: '2026-12-10T09:00:00.000Z', // earlier than 09:30
            localDay: '2026-12-10',
            tzOffsetMinutes: 480,
          },
          {
            actionType: 'mental_review',
            requestId: 'req-mr-missing',
            objectId: 'obj-deleted',
            bookId: 'book-mr-1',
            chapterId,
            expectedStateVersion: 1,
            rating: 'good',
            offlineReviewedAt: '2026-12-10T09:00:00.000Z',
            localDay: '2026-12-10',
            tzOffsetMinutes: 480,
          },
        ],
      },
    );

    expect(res.status).toBe(200);
    expect(res.data.results).toEqual([
      {
        requestId: 'req-mr-apply',
        actionType: 'mental_review',
        itemStatus: 'applied',
      },
      {
        requestId: 'req-mr-stale-ver',
        actionType: 'mental_review',
        itemStatus: 'superseded_ack',
      },
      {
        requestId: 'req-mr-older-time',
        actionType: 'mental_review',
        itemStatus: 'superseded_ack',
      },
      {
        requestId: 'req-mr-missing',
        actionType: 'mental_review',
        itemStatus: 'missing_skipped',
      },
    ]);

    // Verify obj-fresh advanced at offlineReviewedAt
    const freshAfter = db
      .prepare(
        `SELECT ri.fsrs_state_json, ri.last_rating, ko.state_version AS obj_ver
         FROM review_items ri JOIN knowledge_objects ko ON ko.id = ri.knowledge_object_id
         WHERE ri.knowledge_object_id = 'obj-fresh'`,
      )
      .get() as {
      fsrs_state_json: string;
      last_rating: string;
      obj_ver: number;
    };
    const freshFsrs = JSON.parse(freshAfter.fsrs_state_json) as {
      lastReview: string;
      reps: number;
    };
    expect(freshAfter.obj_ver).toBe(3);
    expect(freshAfter.last_rating).toBe('good');
    expect(freshFsrs.lastReview).toBe('2026-12-10T09:00:00.000Z');
    expect(freshFsrs.reps).toBe(freshObj.fsrsState.reps + 1);

    const logRow = db
      .prepare(
        `SELECT rating, rating_source, reviewed_at FROM review_logs WHERE review_item_id = ?`,
      )
      .get(freshObj.itemId) as Record<string, unknown>;
    expect(logRow).toEqual({
      rating: 'good',
      rating_source: 'user_self_rated',
      reviewed_at: '2026-12-10T09:00:00.000Z',
    });

    const appliedEvent = db
      .prepare(
        `SELECT event_type, answer_mode, state_write FROM learning_events WHERE request_id = 'req-mr-apply'`,
      )
      .get() as Record<string, unknown>;
    expect(appliedEvent).toEqual({
      event_type: 'review',
      answer_mode: 'mental_self_check',
      state_write: 1,
    });

    // Verify stale version & older time items are BYTE-FOR-BYTE untouched!
    const staleAfter = db
      .prepare(
        `SELECT ri.fsrs_state_json, ri.state_version AS item_ver, ko.state_version AS obj_ver
         FROM review_items ri JOIN knowledge_objects ko ON ko.id = ri.knowledge_object_id
         WHERE ri.knowledge_object_id = 'obj-stale-ver'`,
      )
      .get() as Record<string, unknown>;
    const olderAfter = db
      .prepare(
        `SELECT ri.fsrs_state_json, ri.state_version AS item_ver, ko.state_version AS obj_ver
         FROM review_items ri JOIN knowledge_objects ko ON ko.id = ri.knowledge_object_id
         WHERE ri.knowledge_object_id = 'obj-older-time'`,
      )
      .get() as Record<string, unknown>;
    expect(staleAfter).toEqual(staleBefore);
    expect(olderAfter).toEqual(olderBefore);

    expect(
      Number(
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM review_logs WHERE review_item_id IN (?, ?)`,
          )
          .get(staleVerObj.itemId, olderTimeObj.itemId)!.n,
      ),
    ).toBe(0);

    // Audit learning_events with state_write = 0 recorded for both superseded reviews
    const supersededEvents = db
      .prepare(
        `SELECT request_id, event_type, answer_mode, state_write
         FROM learning_events
         WHERE request_id IN ('req-mr-stale-ver', 'req-mr-older-time')
         ORDER BY request_id ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    expect(supersededEvents).toEqual([
      {
        request_id: 'req-mr-older-time',
        event_type: 'review',
        answer_mode: 'mental_self_check',
        state_write: 0,
      },
      {
        request_id: 'req-mr-stale-ver',
        event_type: 'review',
        answer_mode: 'mental_self_check',
        state_write: 0,
      },
    ]);

    // Retry req-mr-apply -> duplicate_ack, no double advance
    const retryRes = await request<OfflineReplayResponse>(
      OFFLINE_API_ROUTES.replayOfflineQueue,
      'POST',
      {
        items: [
          {
            actionType: 'mental_review',
            requestId: 'req-mr-apply',
            objectId: 'obj-fresh',
            bookId: 'book-mr-1',
            chapterId,
            expectedStateVersion: 2,
            rating: 'good',
            offlineReviewedAt: '2026-12-10T09:00:00.000Z',
            localDay: '2026-12-10',
            tzOffsetMinutes: 480,
          },
        ],
      },
    );
    expect(retryRes.status).toBe(200);
    expect(retryRes.data.results).toEqual([
      {
        requestId: 'req-mr-apply',
        actionType: 'mental_review',
        itemStatus: 'duplicate_ack',
      },
    ]);
  });

  it('processes an 8-item mixed batch covering all create_note and mental_review branches in one HTTP 200 pass with zero 4xx deadlocks', async () => {
    const { db, request, seedBook, seedDueObject } = await setup();
    const { chapterId, pageText } = seedBook({
      bookId: 'book-mix',
      pageText: '混合队列基准句在这里用于验证偏移定位。',
    });
    const quote = '混合队列基准句在这里';
    const qStart = pageText.indexOf(quote);
    const qEnd = qStart + quote.length;

    // Seed pre-existing note & learning_event for duplicate_ack items
    db.prepare(
      `INSERT INTO notes (
         id, book_id, type, body, anchor_kind, anchor_status,
         client_request_id, created_at, updated_at
       ) VALUES ('mix-dup-note', 'book-mix', 'margin', '已存在', 'book', 'anchored',
         'mix-req-note-dup', '2026-12-10T08:00:00.000Z', '2026-12-10T08:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO learning_events (
         id, book_id, object_ids_json, event_type, trigger_reason,
         question_snapshot_json, answer_mode, state_write,
         request_id, started_at, local_day, tz_offset, created_at
       ) VALUES ('mix-dup-ev', 'book-mix', '["obj-mix-apply"]', 'review', 'due',
         '{}', 'mental_self_check', 1, 'mix-req-mr-dup',
         '2026-12-10T08:00:00.000Z', '2026-12-10', 480, '2026-12-10T08:00:00.000Z')`,
    ).run();

    seedDueObject({
      bookId: 'book-mix',
      objectId: 'obj-mix-apply',
      chapterId,
      stateVersion: 2,
      lastReviewIso: '2026-12-01T08:00:00.000Z',
    });
    seedDueObject({
      bookId: 'book-mix',
      objectId: 'obj-mix-superseded',
      chapterId,
      stateVersion: 9,
      lastReviewIso: '2026-12-01T08:00:00.000Z',
    });

    const res = await request<OfflineReplayResponse>(
      OFFLINE_API_ROUTES.replayOfflineQueue,
      'POST',
      {
        items: [
          // 1. create_note -> applied
          {
            actionType: 'create_note',
            requestId: 'mix-req-note-apply',
            noteId: 'mix-note-apply',
            bookId: 'book-mix',
            chapterId,
            type: 'margin',
            body: '正常入库',
            anchor: {
              kind: 'quote',
              physicalPage: 1,
              layerType: 'native',
              startOffset: qStart,
              endOffset: qEnd,
              quote,
              contextBefore: '',
              contextAfter: '用于验证偏移定位。',
            },
            createdAt: '2026-12-10T09:00:00.000Z',
          },
          // 2. create_note -> duplicate_ack
          {
            actionType: 'create_note',
            requestId: 'mix-req-note-dup',
            noteId: 'mix-note-dup-retry',
            bookId: 'book-mix',
            chapterId,
            type: 'margin',
            body: '已存在',
            anchor: { kind: 'book' },
            createdAt: '2026-12-10T09:01:00.000Z',
          },
          // 3. create_note -> applied_reanchor
          {
            actionType: 'create_note',
            requestId: 'mix-req-note-reanchor',
            noteId: 'mix-note-reanchor',
            bookId: 'book-mix',
            chapterId,
            type: 'margin',
            body: '失配柔性保留',
            anchor: {
              kind: 'quote',
              physicalPage: 1,
              layerType: 'native',
              startOffset: 0,
              endOffset: 10,
              quote: '完全不存在于当前页面中的片段内容',
              contextBefore: '',
              contextAfter: '',
            },
            createdAt: '2026-12-10T09:02:00.000Z',
          },
          // 4. create_note -> missing_skipped
          {
            actionType: 'create_note',
            requestId: 'mix-req-note-missing',
            noteId: 'mix-note-missing',
            bookId: 'deleted-book-xyz',
            chapterId: null,
            type: 'margin',
            body: '删书跳过',
            anchor: { kind: 'book' },
            createdAt: '2026-12-10T09:03:00.000Z',
          },
          // 5. mental_review -> applied
          {
            actionType: 'mental_review',
            requestId: 'mix-req-mr-apply',
            objectId: 'obj-mix-apply',
            bookId: 'book-mix',
            chapterId,
            expectedStateVersion: 2,
            rating: 'easy',
            offlineReviewedAt: '2026-12-10T09:04:00.000Z',
            localDay: '2026-12-10',
            tzOffsetMinutes: 480,
          },
          // 6. mental_review -> duplicate_ack
          {
            actionType: 'mental_review',
            requestId: 'mix-req-mr-dup',
            objectId: 'obj-mix-apply',
            bookId: 'book-mix',
            chapterId,
            expectedStateVersion: 2,
            rating: 'good',
            offlineReviewedAt: '2026-12-10T09:05:00.000Z',
            localDay: '2026-12-10',
            tzOffsetMinutes: 480,
          },
          // 7. mental_review -> superseded_ack
          {
            actionType: 'mental_review',
            requestId: 'mix-req-mr-superseded',
            objectId: 'obj-mix-superseded',
            bookId: 'book-mix',
            chapterId,
            expectedStateVersion: 8,
            rating: 'again',
            offlineReviewedAt: '2026-12-10T09:06:00.000Z',
            localDay: '2026-12-10',
            tzOffsetMinutes: 480,
          },
          // 8. mental_review -> missing_skipped
          {
            actionType: 'mental_review',
            requestId: 'mix-req-mr-missing',
            objectId: 'obj-gone',
            bookId: 'book-mix',
            chapterId,
            expectedStateVersion: 1,
            rating: 'good',
            offlineReviewedAt: '2026-12-10T09:07:00.000Z',
            localDay: '2026-12-10',
            tzOffsetMinutes: 480,
          },
        ],
      },
    );

    expect(res.status).toBe(200);
    expect(res.data.results).toEqual([
      {
        requestId: 'mix-req-note-apply',
        actionType: 'create_note',
        itemStatus: 'applied',
        noteId: 'mix-note-apply',
      },
      {
        requestId: 'mix-req-note-dup',
        actionType: 'create_note',
        itemStatus: 'duplicate_ack',
        noteId: 'mix-dup-note',
      },
      {
        requestId: 'mix-req-note-reanchor',
        actionType: 'create_note',
        itemStatus: 'applied_reanchor',
        noteId: 'mix-note-reanchor',
      },
      {
        requestId: 'mix-req-note-missing',
        actionType: 'create_note',
        itemStatus: 'missing_skipped',
      },
      {
        requestId: 'mix-req-mr-apply',
        actionType: 'mental_review',
        itemStatus: 'applied',
      },
      {
        requestId: 'mix-req-mr-dup',
        actionType: 'mental_review',
        itemStatus: 'duplicate_ack',
      },
      {
        requestId: 'mix-req-mr-superseded',
        actionType: 'mental_review',
        itemStatus: 'superseded_ack',
      },
      {
        requestId: 'mix-req-mr-missing',
        actionType: 'mental_review',
        itemStatus: 'missing_skipped',
      },
    ]);
  });

  it('isolates a throwing savepoint item so sibling items still commit cleanly', async () => {
    const { db, clock, seedBook, request } = await setup();
    const now = clock.toIsoString();
    const { chapterId } = seedBook({
      bookId: 'book-sp',
      title: '事务隔离测试',
      pageText: '第一句用于隔离验证。',
    });

    // Install a temporary trigger that raises ABORT on one specific note id.
    db.exec(`
      CREATE TRIGGER trig_fail_poison_note
      BEFORE INSERT ON notes
      WHEN NEW.id = 'note-poison'
      BEGIN
        SELECT RAISE(ABORT, 'simulated constraint failure');
      END;
    `);

    const res = await request<OfflineReplayResponse>(
      OFFLINE_API_ROUTES.replayOfflineQueue,
      'POST',
      {
        items: [
          {
            actionType: 'create_note',
            requestId: 'sp-req-1',
            noteId: 'note-good-before',
            bookId: 'book-sp',
            chapterId,
            type: 'margin',
            body: '前置成功笔记',
            anchor: { kind: 'book' },
            createdAt: now,
          },
          {
            actionType: 'create_note',
            requestId: 'sp-req-poison',
            noteId: 'note-poison',
            bookId: 'book-sp',
            chapterId,
            type: 'margin',
            body: '触发回滚的坏项',
            anchor: { kind: 'book' },
            createdAt: now,
          },
          {
            actionType: 'create_note',
            requestId: 'sp-req-3',
            noteId: 'note-good-after',
            bookId: 'book-sp',
            chapterId,
            type: 'margin',
            body: '后置成功笔记',
            anchor: { kind: 'book' },
            createdAt: now,
          },
        ],
      },
    );

    expect(res.status).toBe(200);
    expect(res.data.results).toEqual([
      {
        requestId: 'sp-req-1',
        actionType: 'create_note',
        itemStatus: 'applied',
        noteId: 'note-good-before',
      },
      {
        requestId: 'sp-req-poison',
        actionType: 'create_note',
        itemStatus: 'missing_skipped',
      },
      {
        requestId: 'sp-req-3',
        actionType: 'create_note',
        itemStatus: 'applied',
        noteId: 'note-good-after',
      },
    ]);

    const saved = db
      .prepare('SELECT id FROM notes WHERE book_id = ? ORDER BY id ASC')
      .all('book-sp') as Array<{ id: string }>;
    expect(saved.map((row) => row.id)).toEqual([
      'note-good-after',
      'note-good-before',
    ]);
  });
});
