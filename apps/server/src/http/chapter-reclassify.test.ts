import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBookChaptersReclassifyRoute,
  buildBookChaptersRedetectRoute,
  buildBookChaptersRoute,
  buildBookNotesRoute,
  createManualClock,
  LIBRARY_API_ROUTES,
  type ReclassifyChaptersResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { holdRequest } from '../../test/controlled-io.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { createQianduServer } from './server.ts';

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()!();
  }
});

type ClassifyResponder = (prompt: string) => unknown;

async function setupWithStubGateway() {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-reclassify-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));

  const classifyRequests: string[] = [];
  let failClassify = false;
  let classifyGate: ReturnType<typeof holdRequest<void, void>> | null = null;
  let classifyResponder: ClassifyResponder = (prompt) => {
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!) as {
      chapters: Array<{ chapterIndex: number; title: string }>;
    };
    return {
      sections: input.chapters.map((chapter) => ({
        chapterIndex: chapter.chapterIndex,
        kind:
          chapter.title === '第三章 参考文献'
            ? 'back_matter'
            : chapter.title === '二、译者序'
              ? 'front_matter'
              : 'content',
        confidence: 0.92,
      })),
    };
  };

  const stub = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body) as {
      messages: Array<{ content: string }>;
    };
    const prompt = parsed.messages[0]!.content;
    if (prompt.includes('Task section-classify')) {
      classifyRequests.push(prompt);
      if (classifyGate) {
        const controller = new AbortController();
        req.once('close', () => {
          if (!res.writableEnded) controller.abort();
        });
        await classifyGate.handle(undefined, controller.signal);
      }
      if (failClassify) {
        req.socket.destroy();
        return;
      }
      const answer = classifyResponder(prompt);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content:
                  typeof answer === 'string' ? answer : JSON.stringify(answer),
              },
              finish_reason: 'stop',
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Unexpected prompt' } }));
  });

  await new Promise<void>((done) => stub.listen(0, '127.0.0.1', done));
  cleanup.push(() => {
    stub.closeAllConnections();
    stub.close();
  });
  const address = stub.address();
  if (!address || typeof address === 'string') {
    throw new Error('Expected loopback port.');
  }

  const clock = createManualClock('2026-12-27T00:00:00.000Z');
  const finishedBooks = new Set<string>();
  const finishedWaiters = new Map<string, Array<() => void>>();
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(root, 'data'),
    webDistDir: join(root, 'web'),
    authMode: 'none',
    clock,
    gateway: { maxRetries: 0, baseRetryDelayMs: 1, maxRetryDelayMs: 1 },
    parseQueueHooks: {
      onParseFinished: ({ bookId }) => {
        finishedBooks.add(bookId);
        const waiters = finishedWaiters.get(bookId);
        if (waiters) {
          finishedWaiters.delete(bookId);
          for (const resolveWaiter of waiters) {
            resolveWaiter();
          }
        }
      },
    },
  });
  cleanup.push(() => server.stop());
  const { url } = await server.start();
  const db = server.getDatabase()!.db;

  async function requestJson(path: string, method = 'GET', body?: unknown) {
    return fetch(`${url}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  expect(
    (
      await requestJson('/v1/providers', 'POST', {
        id: 'loop',
        displayName: 'Local Stub',
        defaultProtocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'loop-key',
      })
    ).status,
  ).toBe(201);
  for (const [modelId, tier] of [
    ['fast-model', 'fast'],
    ['deep-model', 'deep'],
  ] as const) {
    expect(
      (
        await requestJson('/v1/models', 'POST', {
          providerId: 'loop',
          modelId,
          tier,
          contextWindow: 64000,
          maxOutput: 8192,
          enabled: true,
        })
      ).status,
    ).toBe(201);
  }

  async function uploadReadableBook(
    allowOutboundContent = true,
  ): Promise<string> {
    const pdf = buildValidPdfFixture({
      outlines: [
        { title: '二、译者序', pageNumber: 1 },
        { title: '第一章 认知革命', pageNumber: 2 },
        { title: '第三章 参考文献', pageNumber: 4 },
        { title: '如何阅读参考文献', pageNumber: 5 },
      ],
      pages: [
        {
          lines: [
            { text: 'Translator preface content.', y: 700, fontSize: 12 },
          ],
        },
        {
          lines: [
            { text: 'Chapter 1 body prose page 2.', y: 700, fontSize: 12 },
          ],
        },
        {
          lines: [
            { text: 'Chapter 1 body prose page 3.', y: 700, fontSize: 12 },
          ],
        },
        { lines: [{ text: 'Reference entries list.', y: 700, fontSize: 12 }] },
        {
          lines: [
            { text: 'Guide to reading references.', y: 700, fontSize: 12 },
          ],
        },
      ],
    });
    const res = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksUpload}?readingMode=cognitive&allowOutboundContent=${allowOutboundContent}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/pdf',
          'x-filename': encodeURIComponent('reclassify-test.pdf'),
        },
        body: Buffer.from(pdf),
      },
    );
    expect(res.status).toBe(201);
    const uploaded = (await res.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;
    if (!finishedBooks.has(bookId)) {
      await new Promise<void>((resolveFinished, rejectFinished) => {
        const timer = setTimeout(() => {
          rejectFinished(
            new Error('Book onParseFinished did not settle in time'),
          );
        }, 15_000);
        const list = finishedWaiters.get(bookId) ?? [];
        list.push(() => {
          clearTimeout(timer);
          resolveFinished();
        });
        finishedWaiters.set(bookId, list);
      });
    }
    const detailRes = await fetch(`${url}/v1/books/${bookId}`);
    const detail = (await detailRes.json()) as {
      book: { importStatus: string };
    };
    expect(detail.book.importStatus).toBe('readable');
    for (let j = 0; j < 400; j += 1) {
      const activePrep = db
        .prepare(
          `SELECT 1 FROM async_jobs
           WHERE book_id = ? AND job_type IN ('prep', 'qc') AND status IN ('queued', 'running', 'retrying')
           LIMIT 1`,
        )
        .get(bookId);
      if (!activePrep) return bookId;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('Auto-prep/qc job did not settle in time');
  }

  return {
    server,
    url,
    db,
    classifyRequests,
    setFailClassify(value: boolean) {
      failClassify = value;
    },
    setClassifyResponder(fn: ClassifyResponder) {
      classifyResponder = fn;
    },
    setClassifyGate(gate: ReturnType<typeof holdRequest<void, void>> | null) {
      classifyGate = gate;
    },
    uploadReadableBook,
  };
}

function snapshotChapterBoundaries(
  chapters: ReclassifyChaptersResponse['chapters'],
) {
  return chapters.map((ch) => ({
    id: ch.id,
    chapterIndex: ch.chapterIndex,
    title: ch.title,
    level: ch.level,
    startPhysicalPage: ch.startPhysicalPage,
    endPhysicalPage: ch.endPhysicalPage,
    startPrintedPage: ch.startPrintedPage,
    endPrintedPage: ch.endPrintedPage,
    source: ch.source,
    confidence: ch.confidence,
  }));
}

describe('POST /v1/books/:bookId/chapters/reclassify', () => {
  it('enforces method, empty body, and 404 validation', async () => {
    const ctx = await setupWithStubGateway();
    const bookId = await ctx.uploadReadableBook();
    const route = `${ctx.url}${buildBookChaptersReclassifyRoute(bookId)}`;

    expect((await fetch(route, { method: 'GET' })).status).toBe(405);
    expect((await fetch(route, { method: 'DELETE' })).status).toBe(405);

    const badBodyRes = await fetch(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clearExistingPrep: true }),
    });
    expect(badBodyRes.status).toBe(400);
    expect(
      ((await badBodyRes.json()) as { error: { code: string } }).error.code,
    ).toBe('VALIDATION_ERROR');

    const missingRes = await fetch(
      `${ctx.url}${buildBookChaptersReclassifyRoute('missing-book-id')}`,
      { method: 'POST' },
    );
    expect(missingRes.status).toBe(404);
  });

  it('reclassifies without moving boundaries, preserves user overrides, keeps prep/learning rows, and updates active_l2_denominator', async () => {
    const ctx = await setupWithStubGateway();
    const bookId = await ctx.uploadReadableBook(true);

    const beforeRes = await fetch(
      `${ctx.url}${buildBookChaptersRoute(bookId)}`,
    );
    const before = (await beforeRes.json()) as {
      chapters: ReclassifyChaptersResponse['chapters'];
    };
    const ch0 = before.chapters[0]!; // 二、译者序
    const ch1 = before.chapters[1]!; // 第一章 认知革命
    const ch2 = before.chapters[2]!; // 第三章 参考文献
    const ch3 = before.chapters[3]!; // 如何阅读参考文献

    // Simulate legacy misclassified rows: ch0/ch2 stuck as content, ch0 marked user with custom prep range.
    ctx.db
      .prepare(
        `UPDATE book_chapters
         SET section_kind = 'content', kind_source = 'user', kind_confidence = 1,
             prep_start_physical_page = 1, prep_end_physical_page = 2
         WHERE id = ?`,
      )
      .run(ch0.id);
    ctx.db
      .prepare(
        `UPDATE book_chapters
         SET section_kind = 'content', kind_source = 'rule', kind_confidence = 0.5
         WHERE id = ?`,
      )
      .run(ch2.id);

    // Seed prep artifacts, learning history, and a note.
    const now = '2026-12-27T00:00:00.000Z';
    ctx.db
      .prepare(
        `INSERT INTO reading_units (id, book_id, chapter_id, unit_index, start_anchor_json, end_anchor_json, start_physical_page, end_physical_page, char_count, created_at)
         VALUES ('ru_1', ?, ?, 0, '{}', '{}', 2, 3, 20, ?), ('ru_2', ?, ?, 0, '{}', '{}', 4, 4, 15, ?)`,
      )
      .run(bookId, ch1.id, now, bookId, ch2.id, now);
    ctx.db
      .prepare(
        `INSERT INTO knowledge_objects (id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, is_orphaned, created_at, updated_at)
         VALUES
           ('ko_1', ?, ?, 0, 'concept', 'S1', '[]', 'scheduled', 3, 0, ?, ?),
           ('ko_2', ?, ?, 0, 'concept', 'S2', '[]', 'scheduled', 3, 0, ?, ?)`,
      )
      .run(bookId, ch1.id, now, now, bookId, ch2.id, now, now);
    ctx.db
      .prepare(
        `INSERT OR REPLACE INTO chapter_prep_states (chapter_id, book_id, status, total_clusters, usable_clusters, total_objects, prepared_at, updated_at)
         VALUES (?, ?, 'ready', 0, 0, 1, ?, ?), (?, ?, 'ready', 0, 0, 1, ?, ?)`,
      )
      .run(ch1.id, bookId, now, now, ch2.id, bookId, now, now);
    ctx.db
      .prepare(
        `INSERT INTO learning_sessions (id, book_id, chapter_id, mode, stage, status, started_at, updated_at)
         VALUES ('sess_1', ?, ?, 'cognitive', 'reading', 'active', ?, ?)`,
      )
      .run(bookId, ch1.id, now, now);
    ctx.db
      .prepare(
        `INSERT INTO learning_events (id, session_id, book_id, chapter_id, object_ids_json, event_type, trigger_reason, question_snapshot_json, started_at, local_day, created_at)
         VALUES ('ev_1', 'sess_1', ?, ?, '["ko_1"]', 'checkpoint', 'cluster_end', '{}', ?, '2026-12-27', ?)`,
      )
      .run(bookId, ch1.id, now, now);
    ctx.db
      .prepare('UPDATE books SET active_l2_denominator = 2 WHERE id = ?')
      .run(bookId);

    const noteRes = await fetch(`${ctx.url}${buildBookNotesRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'margin',
        body: 'Keep this note intact',
        anchor: { kind: 'chapter', chapterId: ch2.id },
      }),
    });
    expect(noteRes.status).toBe(201);

    const prepStatesBefore = (
      ctx.db
        .prepare(
          'SELECT count(*) AS c FROM chapter_prep_states WHERE book_id = ?',
        )
        .get(bookId) as { c: number }
    ).c;
    const jobsBefore = (
      ctx.db
        .prepare(
          "SELECT count(*) AS c FROM async_jobs WHERE book_id = ? AND job_type IN ('prep','qc')",
        )
        .get(bookId) as { c: number }
    ).c;

    const requestsBefore = ctx.classifyRequests.length;
    ctx.setClassifyResponder((prompt) => {
      const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!) as {
        chapters: Array<{ chapterIndex: number; title: string }>;
      };
      return {
        sections: input.chapters.map((chapter) => ({
          chapterIndex: chapter.chapterIndex,
          // Try to flip user-locked ch0 too — server must ignore it for ch0!
          kind:
            chapter.chapterIndex === 0
              ? 'front_matter'
              : chapter.chapterIndex === 2
                ? 'back_matter'
                : 'content',
          confidence: 0.95,
        })),
      };
    });

    const res = await fetch(
      `${ctx.url}${buildBookChaptersReclassifyRoute(bookId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(res.status).toBe(200);
    expect(ctx.classifyRequests.length).toBeGreaterThan(requestsBefore);

    const payload = (await res.json()) as ReclassifyChaptersResponse;
    expect(payload.bookId).toBe(bookId);
    expect(payload.aiReviewStatus).toBe('applied');
    expect(payload.preservedUserCount).toBe(1);
    expect(payload.changedCount).toBe(1);

    // Chapter boundaries and IDs are untouched.
    expect(snapshotChapterBoundaries(payload.chapters)).toEqual(
      snapshotChapterBoundaries(before.chapters),
    );

    // User override survived completely (including custom prep range).
    const after0 = payload.chapters.find((c) => c.id === ch0.id)!;
    expect(after0).toMatchObject({
      sectionKind: 'content',
      kindSource: 'user',
      prepStartPhysicalPage: 1,
      prepEndPhysicalPage: 2,
    });

    // ch2 flipped to back_matter; ch3 stayed content.
    const after2 = payload.chapters.find((c) => c.id === ch2.id)!;
    const after3 = payload.chapters.find((c) => c.id === ch3.id)!;
    expect(after2.sectionKind).toBe('back_matter');
    expect(after2.kindSource).toBe('ai');
    expect(after3.sectionKind).toBe('content');

    // active_l2_denominator dropped from 2 to 1 (only ko_1 belongs to content chapter).
    const bookRow = ctx.db
      .prepare('SELECT active_l2_denominator FROM books WHERE id = ?')
      .get(bookId) as { active_l2_denominator: number };
    expect(bookRow.active_l2_denominator).toBe(1);

    // Prep artifacts, learning history, and notes were NOT deleted or modified.
    const counts = {
      units: (
        ctx.db
          .prepare('SELECT count(*) AS c FROM reading_units WHERE book_id = ?')
          .get(bookId) as { c: number }
      ).c,
      objects: (
        ctx.db
          .prepare(
            'SELECT count(*) AS c FROM knowledge_objects WHERE book_id = ?',
          )
          .get(bookId) as { c: number }
      ).c,
      prepStates: (
        ctx.db
          .prepare(
            'SELECT count(*) AS c FROM chapter_prep_states WHERE book_id = ?',
          )
          .get(bookId) as { c: number }
      ).c,
      sessions: (
        ctx.db
          .prepare(
            'SELECT count(*) AS c FROM learning_sessions WHERE book_id = ?',
          )
          .get(bookId) as { c: number }
      ).c,
      events: (
        ctx.db
          .prepare(
            'SELECT count(*) AS c FROM learning_events WHERE book_id = ?',
          )
          .get(bookId) as { c: number }
      ).c,
      notes: (
        ctx.db
          .prepare('SELECT count(*) AS c FROM notes WHERE book_id = ?')
          .get(bookId) as { c: number }
      ).c,
      jobs: (
        ctx.db
          .prepare(
            "SELECT count(*) AS c FROM async_jobs WHERE book_id = ? AND job_type IN ('prep','qc')",
          )
          .get(bookId) as { c: number }
      ).c,
    };
    expect(counts).toEqual({
      units: 2,
      objects: 2,
      prepStates: prepStatesBefore,
      sessions: 1,
      events: 1,
      notes: 1,
      jobs: jobsBefore,
    });
  });

  it('falls back to rules when AI review fails and reports aiReviewStatus=fallback', async () => {
    const ctx = await setupWithStubGateway();
    const bookId = await ctx.uploadReadableBook(true);

    // Corrupt stored classifications so rule fallback must fix them.
    ctx.db
      .prepare(
        `UPDATE book_chapters SET section_kind = 'content', kind_source = 'rule', kind_confidence = 0.5 WHERE book_id = ?`,
      )
      .run(bookId);

    ctx.setFailClassify(true);
    const res = await fetch(
      `${ctx.url}${buildBookChaptersReclassifyRoute(bookId)}`,
      { method: 'POST' },
    );
    expect(res.status).toBe(200);
    const payload = (await res.json()) as ReclassifyChaptersResponse;
    expect(payload.aiReviewStatus).toBe('fallback');
    expect(payload.changedCount).toBe(2);
    expect(
      payload.chapters.map((c) => ({
        title: c.title,
        sectionKind: c.sectionKind,
        kindSource: c.kindSource,
      })),
    ).toEqual([
      { title: '二、译者序', sectionKind: 'front_matter', kindSource: 'rule' },
      { title: '第一章 认知革命', sectionKind: 'content', kindSource: 'rule' },
      {
        title: '第三章 参考文献',
        sectionKind: 'back_matter',
        kindSource: 'rule',
      },
      {
        title: '如何阅读参考文献',
        sectionKind: 'content',
        kindSource: 'rule',
      },
    ]);
  });

  it('rejects with 409 when an active prep/qc job exists or another reclassify/redetect is running', async () => {
    const ctx = await setupWithStubGateway();
    const bookId = await ctx.uploadReadableBook(true);

    const now = '2026-12-27T00:00:00.000Z';
    ctx.db
      .prepare(
        `INSERT INTO async_jobs (id, job_type, book_id, status, stage, progress_percent, processed_pages, total_pages, attempt, created_at, updated_at)
         VALUES ('prep_active', 'prep', ?, 'running', 'prep', 10, 0, 4, 1, ?, ?)`,
      )
      .run(bookId, now, now);

    const activePrepRes = await fetch(
      `${ctx.url}${buildBookChaptersReclassifyRoute(bookId)}`,
      { method: 'POST' },
    );
    expect(activePrepRes.status).toBe(409);

    ctx.db
      .prepare(
        "UPDATE async_jobs SET status = 'succeeded' WHERE id = 'prep_active'",
      )
      .run();

    // Hold AI review open to test mutual exclusion with concurrent reclassify and redetect.
    const gate = holdRequest<void, void>();
    ctx.setClassifyGate(gate);

    const firstPromise = fetch(
      `${ctx.url}${buildBookChaptersReclassifyRoute(bookId)}`,
      { method: 'POST' },
    );
    await gate.started;

    const concurrentReclassify = await fetch(
      `${ctx.url}${buildBookChaptersReclassifyRoute(bookId)}`,
      { method: 'POST' },
    );
    expect(concurrentReclassify.status).toBe(409);

    const concurrentRedetect = await fetch(
      `${ctx.url}${buildBookChaptersRedetectRoute(bookId)}`,
      { method: 'POST' },
    );
    expect(concurrentRedetect.status).toBe(409);

    gate.release(undefined);
    expect((await firstPromise).status).toBe(200);
  });

  it('re-verifies preconditions and user overrides inside the write transaction after async AI review', async () => {
    const ctx = await setupWithStubGateway();
    const bookId = await ctx.uploadReadableBook(true);
    const ch2 = (
      (await (
        await fetch(`${ctx.url}${buildBookChaptersRoute(bookId)}`)
      ).json()) as { chapters: ReclassifyChaptersResponse['chapters'] }
    ).chapters[2]!;

    ctx.db
      .prepare(
        `UPDATE book_chapters SET section_kind = 'content', kind_source = 'rule' WHERE id = ?`,
      )
      .run(ch2.id);

    // Case A: a prep job starts while AI review is pending -> 409 and no chapter updated.
    const gateA = holdRequest<void, void>();
    ctx.setClassifyGate(gateA);
    const reqA = fetch(
      `${ctx.url}${buildBookChaptersReclassifyRoute(bookId)}`,
      {
        method: 'POST',
      },
    );
    await gateA.started;

    const now = '2026-12-27T00:00:00.000Z';
    ctx.db
      .prepare(
        `INSERT INTO async_jobs (id, job_type, book_id, status, stage, progress_percent, processed_pages, total_pages, attempt, created_at, updated_at)
         VALUES ('prep_race', 'prep', ?, 'queued', 'prep', 0, 0, 4, 1, ?, ?)`,
      )
      .run(bookId, now, now);

    gateA.release(undefined);
    expect((await reqA).status).toBe(409);
    const rowAfterA = ctx.db
      .prepare(
        'SELECT section_kind, kind_source FROM book_chapters WHERE id = ?',
      )
      .get(ch2.id) as { section_kind: string; kind_source: string };
    expect(rowAfterA).toEqual({ section_kind: 'content', kind_source: 'rule' });

    ctx.db.prepare("DELETE FROM async_jobs WHERE id = 'prep_race'").run();

    // Case B: user manually locks ch2 while AI review is pending -> user lock survives.
    const gateB = holdRequest<void, void>();
    ctx.setClassifyGate(gateB);
    const reqB = fetch(
      `${ctx.url}${buildBookChaptersReclassifyRoute(bookId)}`,
      {
        method: 'POST',
      },
    );
    await gateB.started;

    ctx.db
      .prepare(
        `UPDATE book_chapters SET section_kind = 'content', kind_source = 'user' WHERE id = ?`,
      )
      .run(ch2.id);

    gateB.release(undefined);
    const resB = await reqB;
    expect(resB.status).toBe(200);
    const bodyB = (await resB.json()) as ReclassifyChaptersResponse;
    expect(bodyB.preservedUserCount).toBe(1);
    const afterCh2 = bodyB.chapters.find((c) => c.id === ch2.id)!;
    expect(afterCh2.sectionKind).toBe('content');
    expect(afterCh2.kindSource).toBe('user');
  });

  it('syncs v19 book_chapters.prep_enabled and rebalances quota inside the reclassify transaction', async () => {
    const ctx = await setupWithStubGateway();
    const bookId = await ctx.uploadReadableBook(false);

    // On Schema v19+, prep_enabled is present unconditionally and synced for non-user chapters.
    const colsBefore = ctx.db
      .prepare('PRAGMA table_info(book_chapters)')
      .all() as Array<{ name: string }>;
    expect(colsBefore.some((c) => c.name === 'prep_enabled')).toBe(true);

    const chapters = (
      (await (
        await fetch(`${ctx.url}${buildBookChaptersRoute(bookId)}`)
      ).json()) as { chapters: ReclassifyChaptersResponse['chapters'] }
    ).chapters;

    // Set ch0 (译者序) as user-locked with prep_enabled=1, and ch2 (参考文献) as rule with prep_enabled=1.
    ctx.db
      .prepare(
        `UPDATE book_chapters SET section_kind = 'content', kind_source = 'user', prep_enabled = 1 WHERE id = ?`,
      )
      .run(chapters[0]!.id);
    ctx.db
      .prepare(
        `UPDATE book_chapters SET section_kind = 'content', kind_source = 'rule', prep_enabled = 1 WHERE id = ?`,
      )
      .run(chapters[2]!.id);
    ctx.db
      .prepare(
        `UPDATE book_chapters SET section_kind = 'back_matter', kind_source = 'rule', prep_enabled = 0 WHERE id = ?`,
      )
      .run(chapters[3]!.id);

    // Seed prepared state and paused_quota L2 objects on ch3 (which will flip back to content).
    const now = '2026-12-27T01:00:00.000Z';
    ctx.db
      .prepare(
        `INSERT INTO chapter_prep_states (chapter_id, book_id, status, updated_at) VALUES (?, ?, 'ready', ?)`,
      )
      .run(chapters[3]!.id, bookId, now);
    ctx.db
      .prepare(
        `INSERT INTO knowledge_objects (id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, is_orphaned, state_version, created_at, updated_at)
         VALUES ('ko-reclass-1', ?, ?, 0, 'claim', 'S1', '[]', 'paused_quota', 5, 0, 1, ?, ?),
                ('ko-reclass-2', ?, ?, 1, 'claim', 'S2', '[]', 'paused_quota', 4, 0, 1, ?, ?)`,
      )
      .run(
        bookId,
        chapters[3]!.id,
        now,
        now,
        bookId,
        chapters[3]!.id,
        now,
        now,
      );

    const v19Res = await fetch(
      `${ctx.url}${buildBookChaptersReclassifyRoute(bookId)}`,
      { method: 'POST' },
    );
    expect(v19Res.status).toBe(200);
    expect(
      ((await v19Res.json()) as ReclassifyChaptersResponse).aiReviewStatus,
    ).toBe('skipped');

    const rows = ctx.db
      .prepare(
        'SELECT chapter_index, section_kind, kind_source, prep_enabled FROM book_chapters WHERE book_id = ? ORDER BY chapter_index ASC',
      )
      .all(bookId) as Array<{
      chapter_index: number;
      section_kind: string;
      kind_source: string;
      prep_enabled: number;
    }>;
    expect(rows).toEqual([
      // ch0: user override kept, prep_enabled untouched (1)
      {
        chapter_index: 0,
        section_kind: 'content',
        kind_source: 'user',
        prep_enabled: 1,
      },
      // ch1: content -> prep_enabled = 1
      {
        chapter_index: 1,
        section_kind: 'content',
        kind_source: 'rule',
        prep_enabled: 1,
      },
      // ch2: flipped to back_matter -> prep_enabled = 0
      {
        chapter_index: 2,
        section_kind: 'back_matter',
        kind_source: 'rule',
        prep_enabled: 0,
      },
      // ch3: flipped back to content -> prep_enabled = 1
      {
        chapter_index: 3,
        section_kind: 'content',
        kind_source: 'rule',
        prep_enabled: 1,
      },
    ]);

    // rebalanceBookQuota refreshed active_l2_denominator to 2 and released ceil(2*0.75)=2 paused_quota -> candidate.
    const bookRow = ctx.db
      .prepare('SELECT active_l2_denominator FROM books WHERE id = ?')
      .get(bookId) as { active_l2_denominator: number };
    expect(bookRow.active_l2_denominator).toBe(2);
    const released = ctx.db
      .prepare(
        `SELECT id, status FROM knowledge_objects WHERE book_id = ? ORDER BY id ASC`,
      )
      .all(bookId) as Array<{ id: string; status: string }>;
    expect(released).toEqual([
      { id: 'ko-reclass-1', status: 'candidate' },
      { id: 'ko-reclass-2', status: 'candidate' },
    ]);
  });
});
