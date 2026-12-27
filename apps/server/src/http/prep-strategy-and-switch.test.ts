import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBookGraphRoute,
  buildBookPrepRoute,
  buildChapterPrepEnabledRoute,
  createManualClock,
  type BookGraphResponse,
  type BookPrepResponse,
  type ChapterPrepEnabledResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { prepAnswer, sourceText } from '../../test/prep-model.ts';
import { createQianduServer } from './server.ts';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-prep-strategy-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const clock = createManualClock('2026-12-27T01:00:00.000Z');
  let responder: (prompt: string) => unknown | Promise<unknown> = (prompt) =>
    prepAnswer(prompt);
  const calls: string[] = [];

  const mock = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      messages?: Array<{ content?: string }>;
    };
    const prompt = (body.messages ?? []).map((m) => m.content ?? '').join('\n');
    calls.push(prompt);
    const answer = prompt.includes('Task prep-')
      ? await responder(prompt)
      : { sections: [] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: { role: 'assistant', content: JSON.stringify(answer) },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        mock.closeAllConnections();
        mock.close(() => resolve());
      }),
  );
  const address = mock.address();
  if (!address || typeof address === 'string') throw new Error('bad address');

  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: root,
    webDistDir: root,
    clock,
    authMode: 'none',
    gateway: { maxRetries: 0, baseRetryDelayMs: 1, maxRetryDelayMs: 1 },
  });
  cleanup.push(() => server.stop());
  const { url } = await server.start();
  const db = server.getDatabase()!.db;

  async function request(path: string, method = 'GET', body?: unknown) {
    return fetch(`${url}${path}`, {
      method,
      headers:
        body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  expect(
    (
      await request('/v1/providers', 'POST', {
        id: 'loop',
        displayName: 'Local',
        defaultProtocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'loop-key',
      })
    ).status,
  ).toBe(201);
  for (const [modelId, tier] of [
    ['fast-model', 'fast'],
    ['standard-model', 'standard'],
    ['deep-model', 'deep'],
  ] as const) {
    expect(
      (
        await request('/v1/models', 'POST', {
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

  async function waitForJob(jobId: string) {
    const res = await request(`/v1/jobs/${jobId}/events`);
    expect(res.status).toBe(200);
    await res.text();
  }

  async function upload(
    chapterCount: number,
    query = 'readingMode=cognitive&allowOutboundContent=true',
  ) {
    const pages = Array.from({ length: chapterCount }, () => ({
      lines: [{ text: sourceText, y: 700 }],
    }));
    const bytes = buildValidPdfFixture({
      pages,
      outlines: pages.map((_, i) => ({
        title: `Topic ${i + 1}`,
        pageNumber: i + 1,
      })),
    });
    const res = await fetch(`${url}/v1/books?${query}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/pdf',
        'x-filename': 'Strategy.pdf',
      },
      body: Uint8Array.from(bytes),
    });
    expect(res.status).toBe(201);
    const { book, job } = (await res.json()) as UploadBookResponse;
    await waitForJob(job!.id);
    return book.id;
  }

  async function inspect(bookId: string): Promise<BookPrepResponse> {
    const res = await request(buildBookPrepRoute(bookId));
    expect(res.status).toBe(200);
    return (await res.json()) as BookPrepResponse;
  }

  async function finish(bookId: string): Promise<BookPrepResponse> {
    const current = await inspect(bookId);
    if (current.latestPrepJob) await waitForJob(current.latestPrepJob.id);
    return inspect(bookId);
  }

  function setResponder(fn: typeof responder) {
    responder = fn;
  }

  return {
    server,
    db,
    url,
    calls,
    request,
    upload,
    inspect,
    finish,
    waitForJob,
    setResponder,
  };
}

describe('D77 prep strategy, per-chapter prep_enabled switch and dynamic denominator', () => {
  it('defaults cognitive books to progressive (first 2 chapters) and triggers K, K+1 via PUT /v1/books/:bookId/progress', async () => {
    const { upload, finish, inspect, request, waitForJob } = await setup();
    const bookId = await upload(4);
    const afterInitial = await finish(bookId);
    expect(afterInitial.prepStrategy).toBe('progressive');
    expect(afterInitial.prepDenominatorLocked).toBe(false);
    expect(
      afterInitial.chapters.map((ch) => ch.chapterPrepState.status),
    ).toEqual(['ready', 'ready', 'not_started', 'not_started']);

    // Entering chapter 3 (index 2) triggers chapters 3 and 4 via progress hook.
    const ch3 = afterInitial.chapters[2]!;
    const putRes = await request(`/v1/books/${bookId}/progress`, 'PUT', {
      currentPhysicalPage: 3,
      currentChapterId: ch3.chapterId,
      scrollRatio: 0,
      zoom: 1,
    });
    expect(putRes.status).toBe(200);

    // Repeat call is idempotent while running or after completion.
    const firstJob = (await inspect(bookId)).latestPrepJob!;
    expect(firstJob).toBeTruthy();
    const putRepeat = await request(`/v1/books/${bookId}/progress`, 'PUT', {
      currentPhysicalPage: 3,
      currentChapterId: ch3.chapterId,
      scrollRatio: 0.1,
      zoom: 1,
    });
    expect(putRepeat.status).toBe(200);
    await waitForJob(firstJob.id);

    // Drain any chained pending rerun for ch4.
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const snap = await inspect(bookId);
      if (snap.chapters.every((ch) => ch.chapterPrepState.status === 'ready')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const finalSnap = await inspect(bookId);
    expect(finalSnap.chapters.map((ch) => ch.chapterPrepState.status)).toEqual([
      'ready',
      'ready',
      'ready',
      'ready',
    ]);
  });

  it('prepares all chapters when uploaded with full_book, and allows switching progressive -> full_book while rejecting reflective PATCH (Q16A)', async () => {
    const { upload, finish, request, inspect, waitForJob } = await setup();

    // Reflective book rejects prepStrategy PATCH with 409
    const reflectiveId = await upload(
      2,
      'readingMode=reflective&allowOutboundContent=true',
    );
    const badPatch = await request(`/v1/books/${reflectiveId}`, 'PATCH', {
      prepStrategy: 'full_book',
    });
    expect(badPatch.status).toBe(409);
    expect(
      (await badPatch.json()) as { error: { message: string } },
    ).toMatchObject({
      error: {
        message: '体悟模式固定使用渐进备课，不支持切换备课策略。',
      },
    });

    // Progressive cognitive book switches to full_book -> queues remaining chapter 3.
    const bookId = await upload(3);
    const initial = await finish(bookId);
    expect(initial.chapters.map((ch) => ch.chapterPrepState.status)).toEqual([
      'ready',
      'ready',
      'not_started',
    ]);
    const patchRes = await request(`/v1/books/${bookId}`, 'PATCH', {
      prepStrategy: 'full_book',
    });
    expect(patchRes.status).toBe(200);
    const switchedJob = (await inspect(bookId)).latestPrepJob!;
    await waitForJob(switchedJob.id);
    const afterSwitch = await inspect(bookId);
    expect(afterSwitch.prepStrategy).toBe('full_book');
    expect(
      afterSwitch.chapters.map((ch) => ch.chapterPrepState.status),
    ).toEqual(['ready', 'ready', 'ready']);

    // Switching from cognitive (full_book) to reflective resets derived prepStrategy to progressive.
    const toReflective = await request(`/v1/books/${bookId}`, 'PATCH', {
      readingMode: 'reflective',
    });
    expect(toReflective.status).toBe(200);
    const updatedBook = (await toReflective.json()) as {
      book: { readingMode: string; prepStrategy: string };
    };
    expect(updatedBook.book).toMatchObject({
      readingMode: 'reflective',
      prepStrategy: 'progressive',
    });
  });

  it('validates PATCH prep-enabled, hides disabled chapter without deleting rows (D72a), never demotes judged objects, and re-enables with quota rebalance (Q13A)', async () => {
    const { db, upload, finish, request, inspect } = await setup();
    const bookId = await upload(
      2,
      'readingMode=cognitive&prepStrategy=full_book&allowOutboundContent=true',
    );
    const ready = await finish(bookId);
    const ch1 = ready.chapters[0]!;
    const ch2 = ready.chapters[1]!;

    // Validation & error branches
    expect(
      (
        await request(
          buildChapterPrepEnabledRoute(bookId, 'missing-ch'),
          'PATCH',
          { prepEnabled: false },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await request(
          buildChapterPrepEnabledRoute(bookId, ch1.chapterId),
          'PATCH',
          { prepEnabled: 'no' },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          buildChapterPrepEnabledRoute(bookId, ch1.chapterId),
          'PATCH',
          { prepEnabled: false, extra: true },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(
          buildChapterPrepEnabledRoute(bookId, ch1.chapterId),
          'GET',
        )
      ).status,
    ).toBe(405);

    // Non-content chapter cannot be enabled
    db.prepare(
      "UPDATE book_chapters SET section_kind='front_matter', prep_enabled=0 WHERE id=?",
    ).run(ch2.chapterId);
    const nonContentRes = await request(
      buildChapterPrepEnabledRoute(bookId, ch2.chapterId),
      'PATCH',
      { prepEnabled: true },
    );
    expect(nonContentRes.status).toBe(409);
    // Restore ch2 to content + prep_enabled=1
    db.prepare(
      "UPDATE book_chapters SET section_kind='content', prep_enabled=1 WHERE id=?",
    ).run(ch2.chapterId);

    // Mark one object on ch1 as judged and one on ch2 as paused_quota
    const ch1Obj = (
      db
        .prepare(
          'SELECT id FROM knowledge_objects WHERE chapter_id=? ORDER BY chapter_seq LIMIT 1',
        )
        .get(ch1.chapterId) as { id: string }
    ).id;
    const ch2Obj = (
      db
        .prepare(
          'SELECT id FROM knowledge_objects WHERE chapter_id=? ORDER BY chapter_seq LIMIT 1',
        )
        .get(ch2.chapterId) as { id: string }
    ).id;
    db.prepare("UPDATE knowledge_objects SET status='judged' WHERE id=?").run(
      ch1Obj,
    );
    db.prepare(
      "UPDATE knowledge_objects SET status='paused_quota' WHERE id=?",
    ).run(ch2Obj);

    const rowCounts = () => ({
      units: Number(
        db
          .prepare('SELECT count(*) AS n FROM reading_units WHERE book_id=?')
          .get(bookId)?.n,
      ),
      objects: Number(
        db
          .prepare(
            'SELECT count(*) AS n FROM knowledge_objects WHERE book_id=?',
          )
          .get(bookId)?.n,
      ),
      clusters: Number(
        db
          .prepare(
            'SELECT count(*) AS n FROM argument_clusters WHERE book_id=?',
          )
          .get(bookId)?.n,
      ),
      questions: Number(
        db
          .prepare('SELECT count(*) AS n FROM questions WHERE book_id=?')
          .get(bookId)?.n,
      ),
    });
    const beforeCounts = rowCounts();
    const initialDenominator = ready.activeL2Denominator;

    // Disable ch1
    const disableRes = await request(
      buildChapterPrepEnabledRoute(bookId, ch1.chapterId),
      'PATCH',
      { prepEnabled: false },
    );
    expect(disableRes.status).toBe(200);
    const disabledBody =
      (await disableRes.json()) as ChapterPrepEnabledResponse;
    expect(disabledBody.chapter.prepEnabled).toBe(false);
    expect(disabledBody.quota.denominator).toBeLessThan(initialDenominator);

    // Underlying rows strictly preserved (D72a)
    expect(rowCounts()).toEqual(beforeCounts);
    // Judged object on ch1 is NOT demoted (Q13A)
    expect(
      (
        db
          .prepare('SELECT status FROM knowledge_objects WHERE id=?')
          .get(ch1Obj) as { status: string }
      ).status,
    ).toBe('judged');

    // Hidden in inspect, graph, post-reading, pre-reading
    const afterDisable = await inspect(bookId);
    const snapCh1 = afterDisable.chapters.find(
      (ch) => ch.chapterId === ch1.chapterId,
    )!;
    expect(snapCh1.prepEnabled).toBe(false);
    expect(snapCh1.objectCount).toBe(0);
    expect(snapCh1.clusterCount).toBe(0);
    expect(snapCh1.questionCount).toBe(0);

    const graphRes = await request(buildBookGraphRoute(bookId));
    expect(graphRes.status).toBe(200);
    const graph = (await graphRes.json()) as BookGraphResponse;
    expect(graph.objects.some((obj) => obj.chapterId === ch1.chapterId)).toBe(
      false,
    );
    expect(graph.clusters.some((cl) => cl.chapterId === ch1.chapterId)).toBe(
      false,
    );

    const postRes = await request(
      `/v1/books/${bookId}/chapters/${ch1.chapterId}/post-reading`,
    );
    expect(postRes.status).toBe(200);
    const post = (await postRes.json()) as {
      prepared: boolean;
      consolidation: { objects: unknown[]; clusters: unknown[] };
    };
    expect(post.prepared).toBe(false);
    expect(post.consolidation.objects).toEqual([]);
    expect(post.consolidation.clusters).toEqual([]);

    const preRes = await request(
      `/v1/books/${bookId}/chapters/${ch1.chapterId}/pre-reading`,
    );
    expect(preRes.status).toBe(200);
    const pre = (await preRes.json()) as { questions: unknown[] };
    expect(pre.questions).toEqual([]);

    // Re-enable ch1 -> expands denominator back and releases ch2's paused_quota to candidate
    const enableRes = await request(
      buildChapterPrepEnabledRoute(bookId, ch1.chapterId),
      'PATCH',
      { prepEnabled: true },
    );
    expect(enableRes.status).toBe(200);
    const enabledBody = (await enableRes.json()) as ChapterPrepEnabledResponse;
    expect(enabledBody.chapter.prepEnabled).toBe(true);
    expect(enabledBody.quota.denominator).toBe(initialDenominator);
    expect(
      (
        db
          .prepare('SELECT status FROM knowledge_objects WHERE id=?')
          .get(ch2Obj) as { status: string }
      ).status,
    ).toBe('candidate');

    // Cleanly wait for the triggered rerun job if any
    if (enabledBody.job) {
      await request(`/v1/jobs/${enabledBody.job.id}/events`).then((r) =>
        r.text(),
      );
    }
  });

  it('cancels an active single-chapter prep job when that chapter is disabled via prep-enabled', async () => {
    const { upload, finish, inspect, request, setResponder } = await setup();
    const bookId = await upload(
      2,
      'readingMode=cognitive&prepStrategy=full_book&allowOutboundContent=true',
    );
    const ready = await finish(bookId);
    const ch1 = ready.chapters[0]!;

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    cleanup.push(() => release.resolve());
    setResponder(async (prompt) => {
      if (prompt.includes('Task prep-extract')) {
        entered.resolve();
        await release.promise;
      }
      return prepAnswer(prompt);
    });

    const rerunRes = await request(
      `/v1/books/${bookId}/chapters/${ch1.chapterId}/prep/rerun`,
      'POST',
      { strategy: 'keep_history' },
    );
    expect(rerunRes.status).toBe(202);
    await entered.promise;

    const disableRes = await request(
      buildChapterPrepEnabledRoute(bookId, ch1.chapterId),
      'PATCH',
      { prepEnabled: false },
    );
    expect(disableRes.status).toBe(200);
    const body = (await disableRes.json()) as ChapterPrepEnabledResponse;
    expect(body.job?.status).toBe('canceled');
    release.resolve();
    expect((await inspect(bookId)).latestPrepJob?.status).toBe('canceled');
  });
});
