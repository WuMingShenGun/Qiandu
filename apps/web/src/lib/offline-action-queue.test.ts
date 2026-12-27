import { afterEach, describe, expect, it } from 'vitest';
import {
  OFFLINE_API_ROUTES,
  REVIEW_API_ROUTES,
  buildBookOfflinePackRoute,
  buildReviewMentalRevealRoute,
  buildReviewNextRoute,
  buildReviewOfflineSnapshotRoute,
  buildReviewRatingRoute,
  createInitialFsrsCardState,
  createManualClock,
  scheduleFsrsReview,
  type BookOfflinePackResponse,
  type NextReviewQuestionResponse,
  type ReviewOfflineSnapshotResponse,
  type ReviewSessionResponse,
} from '@qiandu/shared';
import {
  createInMemoryIdbFactory,
  createOfflineCache,
} from './offline-cache.ts';
import {
  enqueueOfflineCreateNote,
  enqueueOfflineMentalReview,
} from './offline-action-queue.ts';
import { syncOfflineReplayQueue } from './offline-replay-sync.ts';

type TestServer = { stop(): Promise<void> };
const servers: TestServer[] = [];
const stubs: Array<{ close(): Promise<void> }> = [];
const roots: string[] = [];
afterEach(async () => {
  while (stubs.length) await stubs.pop()!.close();
  while (servers.length) await servers.pop()!.stop();
  const fsModuleName = 'node:' + 'fs';
  const fs = await import(/* @vite-ignore */ fsModuleName);
  while (roots.length)
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('offline action queue loopback replay', () => {
  it('drains a mixed four-action batch once and preserves reanchor notes', async () => {
    const fsModuleName = 'node:' + 'fs';
    const osModuleName = 'node:' + 'os';
    const pathModuleName = 'node:' + 'path';
    const fs = await import(/* @vite-ignore */ fsModuleName);
    const os = await import(/* @vite-ignore */ osModuleName);
    const path = await import(/* @vite-ignore */ pathModuleName);
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qiandu-offline-queue-'),
    );
    roots.push(root);
    const clock = createManualClock('2026-12-27T10:00:00.000Z');
    const serverModule = '../../../server/src/http/server.ts';
    const { createQianduServer } = await import(serverModule);
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: root,
      webDistDir: path.join(root, 'web'),
      authMode: 'none',
      clock,
      appVersion: 'test',
      purgeSweepIntervalMs: 0,
    });
    servers.push(server);
    const { url } = await server.start();
    const database = server.getDatabase();
    if (!database) throw new Error('Server database was not initialized');
    const db = database.db;
    const bookId = 'book-offline-queue';
    const now = clock.toIsoString();
    const page1 = '雨水沿着青石阶流下。河面映出两岸灯火。';
    const page2 = '山谷尽头有一座旧桥。桥边的树叶仍挂着雨滴。';
    db.prepare(
      "INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,file_format,preferred_render_mode,reading_mode,allow_outbound_content,page_count,import_status,created_at,updated_at) VALUES (?,?,'离线测试','sample.pdf',1000,?,'pdf','auto','cognitive',1,2,'readable',?,?)",
    ).run(
      bookId,
      'hash-offline-queue',
      'books/' + bookId + '/original.pdf',
      now,
      now,
    );
    const chapterId = bookId + '-chapter';
    db.prepare(
      "INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,section_kind,prep_enabled,created_at) VALUES (?,?,0,'测试章节',1,1,2,'1','2','outline',1,'content',1,?)",
    ).run(chapterId, bookId, now);
    for (const [page, text] of [
      [1, page1],
      [2, page2],
    ] as const) {
      db.prepare(
        "INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,extracted_at) VALUES (?,?,'native',?,?, '[]',1,?,?)",
      ).run(bookId, page, String(page), text, text.length, now);
    }
    db.prepare(
      "INSERT INTO book_media_assets (id,book_id,asset_kind,logical_key,physical_page,footnote_text,created_at) VALUES ('footnote-1',?,'footnote','fn:one',1,'本地缓存脚注内容',?)",
    ).run(bookId, now);
    seedDueObject(db, bookId, chapterId, 'obj-review-a', now, '同步卡片 A');
    seedDueObject(db, bookId, chapterId, 'obj-review-b', now, '同步卡片 B');

    const packResponse = await fetch(url + buildBookOfflinePackRoute(bookId));
    expect(packResponse.status).toBe(200);
    const pack = (await packResponse.json()) as BookOfflinePackResponse;
    const snapshotResponse = await fetch(
      url + buildReviewOfflineSnapshotRoute(),
    );
    expect(snapshotResponse.status).toBe(200);
    const snapshot =
      (await snapshotResponse.json()) as ReviewOfflineSnapshotResponse;
    expect(snapshot.items).toHaveLength(2);
    const cache = createOfflineCache(createInMemoryIdbFactory(), {
      dbName: 'offline-queue-loopback',
    });
    await cache.cacheOfflinePack(pack);
    await cache.cacheReviewSnapshot(snapshot);
    await enqueueOfflineCreateNote(
      {
        actionType: 'create_note',
        bookId,
        chapterId,
        type: 'margin',
        body: '离线笔记 A',
        createdAt: now,
        anchor: makeAnchor(page1, '青石阶流下。', 1),
      },
      cache,
    );
    await enqueueOfflineCreateNote(
      {
        actionType: 'create_note',
        bookId,
        chapterId,
        type: 'margin',
        body: '离线笔记 B',
        createdAt: now,
        anchor: makeAnchor(page2, '一座旧桥。', 2),
      },
      cache,
    );
    const reviewedAt = clock.toIsoString();
    for (const item of snapshot.items) {
      await enqueueOfflineMentalReview(
        {
          actionType: 'mental_review',
          objectId: item.objectId,
          bookId,
          chapterId,
          expectedStateVersion: item.currentStateVersion,
          rating: 'good',
          offlineReviewedAt: reviewedAt,
          localDay: '2026-12-27',
          tzOffsetMinutes: 480,
        },
        cache,
      );
    }
    const stubModule = '../../../../scripts/lib/e2e-stubs.ts';
    const { startLlmUpstreamStub } = await import(stubModule);
    const apiKey = globalThis.crypto.randomUUID();
    const upstream = await startLlmUpstreamStub(apiKey, () => ({}));
    stubs.push(upstream);
    await post(url + '/v1/providers', {
      id: 'local',
      kind: 'http',
      displayName: 'Loop',
      baseUrl: upstream.baseUrl,
      defaultProtocol: 'openai-chat',
      apiKey,
    });
    await post(url + '/v1/models', {
      providerId: 'local',
      modelId: 'memory',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
      tier: 'standard',
    });

    const started = await post<ReviewSessionResponse>(
      url + REVIEW_API_ROUTES.sessions,
      { requestId: 'online-start' },
    );
    expect(started.response.status).toBe(200);
    const next = await post<NextReviewQuestionResponse>(
      url + buildReviewNextRoute(started.data.session.id),
      { requestId: 'online-next' },
    );
    const question = next.data.question!;
    const reveal = await post<ReviewSessionResponse>(
      url + buildReviewMentalRevealRoute(started.data.session.id),
      { requestId: 'online-reveal', leaseToken: question.leaseToken },
    );
    const ratings = reveal.data.session.draft!.ratings.map((value) => ({
      ...value,
      finalRating: 'good' as const,
    }));
    await post(url + buildReviewRatingRoute(started.data.session.id), {
      requestId: 'online-rating',
      leaseToken: question.leaseToken,
      ratings,
    });
    await post(
      url + '/v1/review/sessions/' + started.data.session.id + '/submit',
      { requestId: 'online-submit', leaseToken: question.leaseToken, ratings },
    );
    await post(
      url + '/v1/review/sessions/' + started.data.session.id + '/close',
      {
        requestId: 'online-close',
      },
    );
    db.prepare(
      "UPDATE book_pages SET canonical_text=?, char_count=? WHERE book_id=? AND physical_page=2 AND layer_type='native'",
    ).run('完全替换的陌生文本，没有任何原句或上下文。', 21, bookId);

    let batchCount = 0;
    const responseStatuses: number[] = [];
    const summary = await syncOfflineReplayQueue(undefined, undefined, {
      cache,
      baseUrl: url,
      isOnline: () => true,
      onBatch: () => {
        batchCount += 1;
      },
      onResponse: (status) => responseStatuses.push(status),
    });
    expect(batchCount).toBe(1);
    expect(responseStatuses).toEqual([200]);
    expect(summary).toMatchObject({
      applied: 2,
      appliedNotes: 1,
      appliedReviews: 1,
      appliedReanchor: 1,
      superseded: 1,
    });
    expect(await cache.listOfflineActions()).toHaveLength(0);
    const notes = db
      .prepare('SELECT quote,anchor_status FROM notes WHERE book_id=?')
      .all(bookId) as Array<{ quote: string; anchor_status: string }>;
    expect(notes).toHaveLength(2);
    expect(notes.find((note) => note.quote === '一座旧桥。')).toEqual({
      quote: '一座旧桥。',
      anchor_status: 'needs_reanchor',
    });
    expect(
      notes.find((note) => note.quote === '青石阶流下。')?.anchor_status,
    ).toBe('anchored');
    const emptyReplay = await fetch(
      url + OFFLINE_API_ROUTES.replayOfflineQueue,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items: [] }),
      },
    );
    expect(emptyReplay.status).toBe(200);
  });

  it('retains queued actions intact on 401/429/500 responses and strips queuedAtMs from request payload', async () => {
    const httpModuleName = 'node:' + 'http';
    const http = await import(/* @vite-ignore */ httpModuleName);
    let nextStatus = 401;
    const receivedBodies: Array<{ items: Array<Record<string, unknown>> }> = [];
    const server = http.createServer(
      (
        req: {
          on(event: 'data', cb: (chunk: Uint8Array) => void): void;
          on(event: 'end', cb: () => void): void;
        },
        res: {
          statusCode: number;
          setHeader(name: string, value: string): void;
          end(body: string): void;
        },
      ) => {
        const chunks: Uint8Array[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          receivedBodies.push(JSON.parse(new TextDecoder().decode(merged)));
          res.statusCode = nextStatus;
          res.setHeader('content-type', 'application/json');
          res.end(
            nextStatus === 200
              ? JSON.stringify({
                  results: [
                    {
                      requestId: 'req-keep',
                      actionType: 'create_note',
                      itemStatus: 'applied',
                      noteId: 'note-keep',
                    },
                  ],
                })
              : JSON.stringify({ error: { message: 'temporary failure' } }),
          );
        });
      },
    );
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    stubs.push({
      close: () =>
        new Promise<void>((resolve) => server.close(() => resolve())),
    });
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cache = createOfflineCache(createInMemoryIdbFactory(), {
      dbName: 'offline-queue-4xx-retention',
    });
    await cache.enqueueOfflineAction(
      {
        actionType: 'create_note',
        requestId: 'req-keep',
        noteId: 'note-keep',
        bookId: 'book-1',
        chapterId: null,
        type: 'margin',
        body: '必须保留的离线批注',
        createdAt: '2026-12-27T10:00:00.000Z',
        anchor: { kind: 'book' },
      },
      123456,
    );

    for (const status of [401, 429, 500]) {
      nextStatus = status;
      await syncOfflineReplayQueue(undefined, undefined, {
        cache,
        baseUrl,
        isOnline: () => true,
      });
      const stillQueued = await cache.listOfflineActions();
      expect(stillQueued).toHaveLength(1);
      expect(stillQueued[0]?.requestId).toBe('req-keep');
    }

    // Verify internal queuedAtMs was stripped from every outbound HTTP body.
    for (const body of receivedBodies) {
      expect(body.items).toHaveLength(1);
      expect('queuedAtMs' in body.items[0]!).toBe(false);
    }

    // Now return 200 and verify both coalesced refreshBookNotes callbacks fire.
    nextStatus = 200;
    const refreshedA: string[] = [];
    const refreshedB: string[] = [];
    await Promise.all([
      syncOfflineReplayQueue(undefined, (id) => refreshedA.push(id), {
        cache,
        baseUrl,
        isOnline: () => true,
      }),
      syncOfflineReplayQueue(undefined, (id) => refreshedB.push(id), {
        cache,
        baseUrl,
        isOnline: () => true,
      }),
    ]);
    expect(refreshedA).toEqual(['book-1']);
    expect(refreshedB).toEqual(['book-1']);
    expect(await cache.listOfflineActions()).toHaveLength(0);
  });
});

function makeAnchor(text: string, quote: string, page: number) {
  const startOffset = text.indexOf(quote);
  return {
    kind: 'quote' as const,
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native' as const,
    startOffset,
    endOffset: startOffset + quote.length,
    quote,
    contextBefore: text.slice(Math.max(0, startOffset - 20), startOffset),
    contextAfter: text.slice(
      startOffset + quote.length,
      startOffset + quote.length + 20,
    ),
  };
}

function seedDueObject(
  db: { prepare(sql: string): { run(...values: unknown[]): unknown } },
  bookId: string,
  chapterId: string,
  objectId: string,
  now: string,
  statement: string,
) {
  const anchors = JSON.stringify([
    makeAnchor('雨水沿着青石阶流下。河面映出两岸灯火。', '雨水沿着', 1),
  ]);
  db.prepare(
    "INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at) VALUES (?,?,?,1,'claim',?,?,'scheduled',3,0,2,?,?)",
  ).run(objectId, bookId, chapterId, statement, anchors, now, now);
  const initial = createInitialFsrsCardState('2026-12-01T00:00:00.000Z');
  const state = scheduleFsrsReview({
    state: initial,
    rating: 'again',
    targetRetention: 0.8,
    nowIso: '2026-12-01T08:00:00.000Z',
  }).after;
  db.prepare(
    "INSERT INTO review_items (id,book_id,knowledge_object_id,fsrs_state_json,baseline_before_today_json,last_judged_local_day,due_at,postponed_until_at,last_verdict,last_rating,consecutive_easy,is_stabilized,first_reviewed_at,state_version,created_at,updated_at) VALUES (?,?,?, ?,?,'2026-12-01','2026-12-02T00:00:00.000Z',NULL,'missed','again',0,0,'2026-12-01T08:00:00.000Z',2,?,?)",
  ).run(
    'review-' + objectId,
    bookId,
    objectId,
    JSON.stringify(state),
    JSON.stringify(initial),
    now,
    now,
  );
  db.prepare(
    "INSERT INTO questions (id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,question_version,qc_status,created_at) VALUES (?,?,?,NULL,'single_checkpoint',?,?,?, ?,1,'passed',?)",
  ).run(
    'question-' + objectId,
    bookId,
    chapterId,
    statement + '?',
    JSON.stringify([{ objectId, text: statement }]),
    JSON.stringify([objectId]),
    anchors,
    now,
  );
}

async function post<T = unknown>(
  url: string,
  body: unknown,
): Promise<{ response: Response; data: T }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { response, data: (await response.json()) as T };
}
