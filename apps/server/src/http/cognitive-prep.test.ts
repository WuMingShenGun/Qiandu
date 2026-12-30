import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  computeDeterministicChapterId,
  relocateQuoteAnchor,
  type BookPrepResponse,
  type BookLearningRecordsResponse,
  type JobResponse,
  type QuoteAnchor,
  type UploadBookResponse,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { startPaddleOcrStubServer } from '../../test/paddleocr-stub.ts';
import { prepAnswer, sourceText } from '../../test/prep-model.ts';
import { detectBookSourceLanguage } from '../library/chapter-detector.ts';
import { loadChapterPages } from '../library/chapter-pages.ts';
import { createAnchorResolver } from '../cognitive/prep-anchor-resolver.ts';
import { createExtractionQueue } from '../cognitive/prep-pipeline.ts';
import {
  PROMPT_REGISTRY,
  verifyPromptRegistry,
} from '../cognitive/prompt-registry.ts';
import { createQianduServer } from './server.ts';
import { resolveAppRoot } from '../config.ts';

const appRoot = resolve(import.meta.dirname, '../..');
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

it('starts with the repository appRoot independently of the working directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-root-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const server = createQianduServer({
    appRoot: resolveAppRoot(),
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: root,
  });
  cleanup.push(() => server.stop());
  const previous = process.cwd();
  try {
    process.chdir(tmpdir());
    await expect(server.start()).resolves.toHaveProperty('url');
  } finally {
    process.chdir(previous);
  }
});

async function setup(maxRetries = 0) {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-prep-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const parsed: string[] = [];
  let inFlightModelCalls = 0;
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: root,
    gateway: { maxRetries },
    parseQueueHooks: {
      onParseFinished: ({ bookId }) => {
        parsed.push(bookId);
      },
    },
  });
  cleanup.push(() => server.stop());
  let { url } = await server.start();
  const db = server.getDatabase()!.db;
  function request(path: string, method = 'GET', body?: unknown) {
    return fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  async function model(
    respond: (prompt: string) => Promise<unknown> | unknown = (prompt) =>
      prepAnswer(prompt),
  ) {
    const calls: string[] = [];
    const stub = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const prompt: string = JSON.parse(body).messages[0].content;
      calls.push(prompt);
      inFlightModelCalls++;
      try {
        const answer = await respond(prompt);
        const content =
          typeof answer === 'string' ? answer : JSON.stringify(answer);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content },
                finish_reason: 'stop',
              },
            ],
          }),
        );
      } finally {
        inFlightModelCalls--;
      }
    });
    await new Promise<void>((done) => stub.listen(0, '127.0.0.1', done));
    cleanup.push(() => {
      stub.closeAllConnections();
      stub.close();
    });
    const address = stub.address();
    if (!address || typeof address === 'string')
      throw new Error('Expected port');
    expect(
      (
        await request('/v1/providers', 'POST', {
          id: 'loop',
          displayName: 'Local',
          defaultProtocol: 'openai-chat',
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey: 'local-test-model-key',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await request('/v1/models', 'POST', {
          providerId: 'loop',
          modelId: 'deep',
          tier: 'deep',
          contextWindow: 64000,
          maxOutput: 8192,
          enabled: true,
        })
      ).status,
    ).toBe(201);
    return calls;
  }
  async function events(id: string) {
    const response = await request(`/v1/jobs/${id}/events`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('event: snapshot');
    return text;
  }
  async function upload(
    count = 1,
    query = 'readingMode=cognitive&prepStrategy=full_book&allowOutboundContent=true',
    blank: number[] = [],
    outline = true,
  ) {
    const pages = Array.from({ length: count }, (_, index) =>
      blank.includes(index + 1)
        ? { lines: [], scannedImage: {} }
        : { lines: [{ text: sourceText, y: 700 }] },
    );
    const bytes = buildValidPdfFixture({
      pages,
      outlines: outline
        ? pages.map((_, index) => ({
            title: `Topic ${index + 1}`,
            pageNumber: index + 1,
          }))
        : [],
    });
    const response = await fetch(`${url}/v1/books?${query}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/pdf',
        'x-filename': 'Recall.pdf',
      },
      body: Uint8Array.from(bytes),
    });
    expect(response.status).toBe(201);
    const { book, job } = (await response.json()) as UploadBookResponse;
    await events(job!.id);
    expect(parsed).toContain(book.id);
    return book.id;
  }
  const inspect = async (id: string) =>
    (await (await request(`/v1/books/${id}/prep`)).json()) as BookPrepResponse;
  async function finish(id: string) {
    const first = await inspect(id);
    expect(first.latestPrepJob).toBeTruthy();
    await events(first.latestPrepJob!.id);
    return inspect(id);
  }
  async function restart() {
    await server.stop();
    url = (await server.start()).url;
  }
  return {
    server,
    db,
    root,
    model,
    request,
    events,
    upload,
    inspect,
    finish,
    restart,
    waitForModelIdle: () =>
      vi.waitFor(() => expect(inFlightModelCalls).toBe(0)),
  };
}

function seedHistory(db: DatabaseSync, bookId: string, chapterId: string) {
  const objectId = String(
    db
      .prepare(
        'SELECT id FROM knowledge_objects WHERE chapter_id=? AND chapter_seq=0',
      )
      .get(chapterId)!.id,
  );
  const clusterId = String(
    db
      .prepare('SELECT id FROM argument_clusters WHERE chapter_id=?')
      .get(chapterId)!.id,
  );
  db.prepare(
    `UPDATE knowledge_objects SET status='scheduled',state_version=7 WHERE id=?`,
  ).run(objectId);
  db.prepare(
    `INSERT INTO learning_sessions(id,book_id,chapter_id,stage,started_at,updated_at) VALUES(?,?,?,'post_apply','now','now')`,
  ).run(chapterId, bookId, chapterId);
  db.prepare(
    `INSERT INTO learning_events(id,session_id,book_id,chapter_id,cluster_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,answer_text,started_at,local_day,created_at)
    VALUES(?,?,?,?,?,?,'post_apply','manual','{}','如果空闲，那么我会练习。','now','today','now')`,
  ).run(
    objectId,
    chapterId,
    bookId,
    chapterId,
    clusterId,
    JSON.stringify([objectId]),
  );
  db.prepare(
    `INSERT INTO review_items(id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,created_at,updated_at) VALUES(?,?,?,'{}','now','partial','hard','now','now')`,
  ).run(objectId, bookId, objectId);
  db.prepare(
    `INSERT INTO review_logs(id,book_id,review_item_id,learning_event_id,rating,rating_source,scheduler_before_json,scheduler_after_json,local_day,reviewed_at)
    VALUES(?,?,?,?,'hard','user_confirmed','{}','{}','today','now')`,
  ).run(objectId, bookId, objectId, objectId);
  return { objectId, clusterId };
}

const historyTables = ['review_items', 'review_logs', 'learning_events'];

it('builds anchored structure on demand and adds only questions on switching back', async () => {
  const { model, upload, request, inspect, finish, db } = await setup();
  const calls = await model();
  const id = await upload(
    2,
    'readingMode=reflective&allowOutboundContent=false',
  );
  const base = `/v1/books/${id}`;
  const generate = () => request(`${base}/prep/structure`, 'POST');
  expect(
    (await request(`${base}/prep/structure?force=true`, 'POST')).status,
  ).toBe(400);
  expect((await generate()).status).toBe(403);
  await request(base, 'PATCH', { allowOutboundContent: true });
  expect((await inspect(id)).latestPrepJob).toBeNull();
  expect(calls).toHaveLength(0);
  expect((await generate()).status).toBe(202);
  const structure = await finish(id);
  expect(structure.prepStatus).toBe('completed');
  for (const chapter of structure.chapters)
    expect(chapter).toMatchObject({
      prepMode: 'structure_only',
      unitCount: 1,
      objectCount: 3,
      clusterCount: 1,
      questionCount: 0,
    });
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-extract')),
  ).toHaveLength(2);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-structure')),
  ).toHaveLength(2);
  expect(calls).toHaveLength(4);
  expect(
    db.prepare('SELECT layer FROM knowledge_edges ORDER BY layer').all(),
  ).toEqual([{ layer: 'l1' }, { layer: 'l2' }, { layer: 'l2' }]);
  const clusters = () =>
    db.prepare('SELECT * FROM argument_clusters ORDER BY id').all();
  const original = clusters();
  db.prepare(
    `INSERT INTO notes(id,book_id,type,body,anchor_kind,created_at,updated_at) VALUES ('reflection',?,'insight','我想起了童年。','book',datetime('now'),datetime('now'))`,
  ).run(id);
  const reflection = db.prepare('SELECT * FROM notes').get();
  expect(structure).toMatchObject({
    latestPrepMode: 'structure_only',
    outline: [
      { physicalPage: 1 },
      {
        physicalPage: 2,
        children: [
          { physicalPage: 1 },
          { physicalPage: 2 },
          { physicalPage: 2 },
        ],
      },
      { kind: 'chapter', physicalPage: 2, children: [{ physicalPage: 2 }] },
    ],
  });
  await request(base, 'PATCH', { readingMode: 'cognitive' });
  const full = await finish(id);
  for (const chapter of full.chapters)
    expect(chapter).toMatchObject({ prepMode: 'full', questionCount: 5 });
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-questions')),
  ).toHaveLength(2);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-qc')),
  ).toHaveLength(2);
  expect(calls).toHaveLength(10);
  expect(clusters()).toEqual(original);
  seedHistory(db, id, full.chapters[0]!.chapterId);
  await request(base, 'PATCH', {
    readingMode: 'reflective',
    subGenre: 'memoir',
  });
  expect((await generate()).status).toBe(409);
  await request(base, 'PATCH', { readingMode: 'cognitive' });
  expect((await inspect(id)).latestPrepJob?.id).toBe(full.latestPrepJob?.id);
  expect(db.prepare('SELECT * FROM notes').all()).toEqual([reflection]);
  expect(calls).toHaveLength(10);
  for (const table of historyTables)
    expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n).toBe(1);
});

it('infers from local opening text and invokes the fast gateway at most once only when undecided and authorized', async () => {
  const { model, upload, request, db } = await setup();
  const calls = await model(() => ({ subGenre: 'memoir' }));
  const id = await upload(1, 'readingMode=reflective');
  const base = `/v1/books/${id}`;
  const infer = async () =>
    (await request(`${base}/infer-sub-genre`, 'POST')).json();
  await request(base, 'PATCH', { title: '诗集' });
  expect(await infer()).toMatchObject({
    subGenre: 'literature',
    source: 'rules',
  });
  await request(base, 'PATCH', { title: '远方' });
  expect(await infer()).toMatchObject({
    subGenre: 'undecided',
    source: 'rules',
  });
  const catalog = String(db.prepare('SELECT id FROM model_catalog').get()!.id);
  expect(
    await (
      await request(`/v1/models/${encodeURIComponent(catalog)}`, 'PATCH', {
        tier: 'fast',
      })
    ).json(),
  ).toMatchObject({ model: { tier: 'fast', enabled: true } });
  await request(base, 'PATCH', { allowOutboundContent: false });
  expect(await infer()).toMatchObject({ subGenre: 'undecided' });
  await request(base, 'PATCH', { allowOutboundContent: true });
  await request('/v1/settings/ai-enabled', 'PATCH', { aiEnabled: false });
  expect(await infer()).toMatchObject({ subGenre: 'undecided' });
  expect(calls).toHaveLength(0);
  await request('/v1/settings/ai-enabled', 'PATCH', { aiEnabled: true });
  expect(await infer()).toMatchObject({ subGenre: 'memoir', source: 'model' });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain(sourceText);
  expect((await request(base)).status).toBe(200);
  expect(await (await request(base)).json()).toMatchObject({
    book: { subGenre: 'undecided' },
  });
  db.prepare(
    `UPDATE book_pages SET canonical_text='This memoir records a personal journey.' WHERE book_id=?`,
  ).run(id);
  expect(await infer()).toMatchObject({ subGenre: 'memoir', source: 'rules' });
  expect(calls).toHaveLength(1);
});

it.each(['literature', 'undecided'])(
  'restricts %s cards to verified document facts without reading narrative metadata',
  async (subGenre) => {
    const { model, upload, request, db } = await setup();
    const calls = await model(() => ({
      facts: ['两位旅人没能返回故乡。', '此书证明孤独终会战胜信任。'],
    }));
    const id = await upload(1, `readingMode=reflective&subGenre=${subGenre}`);
    db.prepare(
      `UPDATE book_chapters SET title='两位旅人没能返回故乡。' WHERE book_id=?`,
    ).run(id);
    db.prepare(`UPDATE books SET entry_card_cache_json=? WHERE id=?`).run(
      JSON.stringify({
        subGenre,
        facts: ['两位旅人没能返回故乡。', '此书证明孤独终会战胜信任。'],
      }),
      id,
    );
    const path = `/v1/books/${id}/reflective/entry-card`;
    const catalog = String(
      db.prepare('SELECT id FROM model_catalog').get()!.id,
    );
    await request(`/v1/models/${encodeURIComponent(catalog)}`, 'PATCH', {
      tier: 'fast',
    });
    expect((await request(path, 'HEAD')).status).toBe(200);
    expect((await request(`${path}?regenerate=true`)).status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(await (await request(path)).json()).toMatchObject({
      entryCard: {
        facts: [],
        documentFacts: { physicalPages: 1, textLayerPages: 1 },
      },
    });
    const cache = db
      .prepare('SELECT entry_card_cache_json FROM books WHERE id=?')
      .get(id);
    expect(JSON.stringify(cache)).not.toContain('旅人');
    expect(JSON.stringify(cache)).not.toContain('孤独');
    expect(calls).toHaveLength(0);
    db.prepare('DELETE FROM book_pages WHERE book_id=?').run(id);
    expect(await (await request(path)).json()).toEqual({ entryCard: null });
  },
);

it('coalesces entry cards, caches by genre and rejects old results after dismiss or genre changes', async () => {
  const { model, upload, request, db } = await setup();
  let hold: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  const calls = await model(async () => {
    if (hold) await hold.promise;
    return { facts: ['这是关于时代背景的事实。', '这是一条关于文体的事实。'] };
  });
  const id = await upload(1, 'readingMode=reflective&subGenre=philosophy');
  const base = `/v1/books/${id}`;
  const card = async () =>
    (await request(`${base}/reflective/entry-card`)).json();
  expect(await card()).toEqual({ entryCard: null });
  const catalog = String(db.prepare('SELECT id FROM model_catalog').get()!.id);
  expect(
    await (
      await request(`/v1/models/${encodeURIComponent(catalog)}`, 'PATCH', {
        tier: 'fast',
      })
    ).json(),
  ).toMatchObject({ model: { tier: 'fast', enabled: true } });
  hold = Promise.withResolvers<void>();
  cleanup.push(() => hold?.resolve());
  const first = card(),
    second = card();
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).toContain('剧透');
  hold.resolve();
  expect(await first).toMatchObject({
    entryCard: {
      subGenre: 'philosophy',
      facts: ['这是关于时代背景的事实。', '这是一条关于文体的事实。'],
    },
  });
  await second;
  expect(await card()).toMatchObject({ entryCard: { cached: true } });
  expect(calls).toHaveLength(1);
  await request(base, 'PATCH', { subGenre: 'biography' });
  hold = Promise.withResolvers<void>();
  const dismissed = card();
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(
    (
      await request(`${base}/reflective/entry-card/dismiss`, 'POST', {
        subGenre: 'biography',
      })
    ).status,
  ).toBe(200);
  hold.resolve();
  expect(await dismissed).toEqual({ entryCard: null });
  expect(await card()).toMatchObject({ entryCard: { dismissed: true } });
  expect(calls).toHaveLength(2);
  await request(base, 'PATCH', { subGenre: 'memoir' });
  hold = Promise.withResolvers<void>();
  const outdated = card();
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  await request(base, 'PATCH', { subGenre: 'philosophy' });
  await request(base, 'PATCH', { subGenre: 'memoir' });
  hold.resolve();
  expect(await outdated).toEqual({ entryCard: null });
  expect(await card()).toMatchObject({ entryCard: { subGenre: 'memoir' } });
  expect(calls).toHaveLength(4);
  expect(
    (
      await request(`${base}/reflective/entry-card/dismiss`, 'POST', {
        subGenre: 'philosophy',
      })
    ).status,
  ).toBe(409);
  await request(base, 'PATCH', {
    allowOutboundContent: false,
    subGenre: 'undecided',
  });
  expect(await card()).toMatchObject({
    entryCard: { facts: [], documentFacts: { physicalPages: 1 } },
  });
  expect(calls).toHaveLength(4);
  expect(
    (
      await request(`${base}/reflective/entry-card/dismiss`, 'POST', {
        subGenre: 'invalid',
      })
    ).status,
  ).toBe(400);
  await request(base, 'DELETE');
  for (const [path, method] of [
    [`${base}/reflective/entry-card`, 'GET'],
    [`${base}/infer-sub-genre`, 'POST'],
    [`${base}/reflective/entry-card/dismiss`, 'POST'],
  ] as const)
    expect(
      (
        await request(
          path,
          method,
          path.endsWith('dismiss') ? { subGenre: 'memoir' } : undefined,
        )
      ).status,
    ).toBe(404);
});

it('persists a terminal no-card result across repeat opens and restart, invalidating only on genre changes', async () => {
  const { model, upload, request, db, restart } = await setup();
  const calls = await model(() => ({ facts: ['one invalid fact'] }));
  const id = await upload(1, 'readingMode=reflective&subGenre=memoir');
  const base = `/v1/books/${id}`;
  const card = async () =>
    (await request(`${base}/reflective/entry-card`)).json();
  expect(await card()).toEqual({ entryCard: null });
  expect(calls).toHaveLength(0);
  const catalog = String(db.prepare('SELECT id FROM model_catalog').get()!.id);
  await request(`/v1/models/${encodeURIComponent(catalog)}`, 'PATCH', {
    tier: 'fast',
  });
  expect(await card()).toEqual({ entryCard: null });
  expect(calls).toHaveLength(1);
  const marker = db
    .prepare('SELECT entry_card_cache_json FROM books WHERE id=?')
    .get(id);
  expect(JSON.parse(String(marker?.entry_card_cache_json))).toMatchObject({
    attempted: true,
    subGenre: 'memoir',
  });
  await request(base, 'PATCH', {
    title: '新书名',
    allowOutboundContent: false,
  });
  await request(base, 'PATCH', { allowOutboundContent: true });
  expect(await card()).toEqual({ entryCard: null });
  await restart();
  expect(await card()).toEqual({ entryCard: null });
  expect(calls).toHaveLength(1);
  await request(base, 'PATCH', { subGenre: 'biography' });
  expect(await card()).toEqual({ entryCard: null });
  expect(calls).toHaveLength(2);
});

it('does not auto-prepare an authorized reflective import', async () => {
  const { model, upload, inspect, db } = await setup();
  const calls = await model();
  const id = await upload(
    1,
    'readingMode=reflective&allowOutboundContent=true',
  );
  expect((await inspect(id)).latestPrepJob).toBeNull();
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM async_jobs WHERE book_id=? AND job_type='prep'",
      )
      .get(id)?.n,
  ).toBe(0);
  expect(calls).toHaveLength(0);
});

it.each(['no_l1', 'invalid_anchor', 'empty'])(
  'provides navigable L2 or a recoverable failure for %s structure',
  async (variant) => {
    const { model, upload, request, inspect, finish } = await setup();
    let repaired = false;
    const calls = await model((prompt) => {
      const answer = prepAnswer(prompt);
      if (
        !repaired &&
        prompt.includes('Task prep-structure') &&
        answer.clusters
      ) {
        if (variant === 'invalid_anchor')
          for (const cluster of answer.clusters)
            cluster.anchors = [
              { physicalPage: 1, quote: 'An unverified anchor.' },
            ];
        else answer.clusters.length = 0;
      }
      if (
        !repaired &&
        variant === 'empty' &&
        prompt.includes('Task prep-extract') &&
        answer.objects
      )
        answer.objects.length = 0;
      return answer;
    });
    const id = await upload(1, 'readingMode=reflective');
    const path = `/v1/books/${id}/prep/structure`;
    expect((await request(path, 'POST')).status).toBe(202);
    const first = await finish(id);
    if (variant === 'no_l1') {
      expect(first.prepStatus).toBe('completed');
      expect(first.chapters[0]?.chapterPrepState).toMatchObject({
        status: 'ready',
        errorCode: null,
      });
      expect(first.outline).toMatchObject([
        {
          kind: 'chapter',
          children: [
            { physicalPage: 1 },
            { physicalPage: 1 },
            { physicalPage: 1 },
          ],
        },
      ]);
      return;
    }
    expect(first.prepStatus).toBe(variant === 'empty' ? 'failed' : 'partial');
    if (variant === 'empty') expect(first.outline).toEqual([]);
    else {
      expect(first.chapters[0]?.chapterPrepState.errorCode).toBe(
        'STRUCTURE_ANCHOR_INVALID',
      );
      expect(first.outline?.[0]?.children).toHaveLength(3);
    }
    repaired = true;
    const retry =
      variant === 'empty' ? `/v1/jobs/${first.latestPrepJob!.id}/retry` : path;
    expect((await request(retry, 'POST')).status).toBe(
      variant === 'empty' ? 200 : 202,
    );
    expect((await finish(id)).prepStatus).toBe('completed');
    expect(
      (await inspect(id)).outline?.some((node) => node.kind !== 'chapter'),
    ).toBe(true);
    expect(
      calls.filter((prompt) => prompt.includes('Task prep-extract')),
    ).toHaveLength(variant === 'empty' ? 2 : 1);
  },
);

it('retains the structural retry action after a canceled anchor repair', async () => {
  const { model, upload, request, inspect, finish } = await setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cleanup.push(() => release.resolve());
  let structures = 0;
  const calls = await model(async (prompt) => {
    const answer = prepAnswer(prompt);
    if (prompt.includes('Task prep-structure') && answer.clusters) {
      structures++;
      if (structures === 1)
        for (const cluster of answer.clusters)
          cluster.anchors = [
            { physicalPage: 1, quote: 'An unverified anchor.' },
          ];
      if (structures === 2) {
        entered.resolve();
        await release.promise;
      }
    }
    return answer;
  });
  const id = await upload(1, 'readingMode=reflective');
  const path = `/v1/books/${id}/prep/structure`;
  await request(path, 'POST');
  expect((await finish(id)).prepStatus).toBe('partial');
  await request(path, 'POST');
  await entered.promise;
  const job = (await inspect(id)).latestPrepJob!;
  expect((await request(`/v1/jobs/${job.id}/cancel`, 'POST')).status).toBe(200);
  release.resolve();
  expect((await inspect(id)).chapters[0]?.chapterPrepState.errorCode).toBe(
    'STRUCTURE_ANCHOR_INVALID',
  );
  expect((await request(`/v1/jobs/${job.id}/retry`, 'POST')).status).toBe(200);
  const complete = await finish(id);
  expect(complete.prepStatus).toBe('completed');
  expect(complete.chapters[0]?.chapterPrepState.errorCode).toBeNull();
  expect(structures).toBe(3);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-extract')),
  ).toHaveLength(1);
});

it.each([1, 2])(
  'fills an empty full/ready chapter in a %i-chapter book without changing other chapters',
  async (count) => {
    const { model, upload, request, inspect, finish, db } = await setup();
    let cognitive = true;
    const calls = await model((prompt) => {
      if (cognitive && prompt.includes('Topic 1')) {
        if (prompt.includes('Task prep-extract'))
          return { readingUnits: [], objects: [], edges: [] };
        return { clusters: [], questions: [], edges: [] };
      }
      return prepAnswer(prompt);
    });
    const id = await upload(count);
    const base = `/v1/books/${id}`;
    const initial = await finish(id);
    expect(initial.prepStatus).toBe('completed');
    expect(initial.chapters[0]).toMatchObject({
      prepMode: 'full',
      objectCount: 0,
      chapterPrepState: { status: 'ready' },
    });
    const snapshot = () =>
      ['knowledge_objects', 'argument_clusters', 'questions'].map((table) =>
        db
          .prepare(`SELECT * FROM ${table} WHERE chapter_id!=? ORDER BY id`)
          .all(initial.chapters[0]!.chapterId),
      );
    const existing = snapshot();
    if (count === 2)
      expect(existing.map((rows) => rows.length)).toEqual([3, 1, 5]);
    cognitive = false;
    expect(
      (await request(base, 'PATCH', { readingMode: 'reflective' })).status,
    ).toBe(200);
    const before = await inspect(id);
    expect(before.chapters[0]?.structureState).toBe('missing');
    if (count === 1) expect(before.outline).toEqual([]);
    const start = calls.length;
    expect((await request(`${base}/prep/structure`, 'POST')).status).toBe(202);
    const repaired = await finish(id);
    expect(repaired.chapters[0]).toMatchObject({
      structureState: 'available',
      prepMode: 'structure_only',
      objectCount: 3,
      questionCount: 0,
      clusterCount: 1,
    });
    expect(repaired.outline?.[0]).toMatchObject({ physicalPage: 1 });
    expect(calls.slice(start)).toEqual([
      expect.stringContaining('Task prep-extract'),
      expect.stringContaining('Task prep-structure'),
    ]);
    expect(snapshot()).toEqual(existing);
    expect((await request(`${base}/prep/structure`, 'POST')).status).toBe(409);
  },
);

it('reports OCR guidance until readable text exists and then admits structure generation', async () => {
  const { model, upload, request, inspect, finish, db } = await setup();
  const calls = await model();
  const id = await upload(1, undefined, [1]);
  const base = `/v1/books/${id}`;
  const scanned = await finish(id);
  expect(scanned.chapters[0]?.chapterPrepState.status).toBe('needs_ocr');
  await request(base, 'PATCH', { readingMode: 'reflective' });
  expect((await inspect(id)).chapters[0]?.structureState).toBe('needs_ocr');
  const blocked = await request(`${base}/prep/structure`, 'POST');
  expect(blocked.status).toBe(409);
  expect(await blocked.text()).toContain('OCR');
  expect((await inspect(id)).latestPrepJob?.id).toBe(scanned.latestPrepJob?.id);
  expect(calls).toHaveLength(0);
  db.prepare(
    `INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,char_count,extracted_at)
    SELECT book_id,physical_page,'ocr',printed_page,?,'[]',?,extracted_at FROM book_pages WHERE book_id=?`,
  ).run(sourceText, sourceText.length, id);
  expect((await inspect(id)).chapters[0]?.structureState).toBe('missing');
  expect((await request(`${base}/prep/structure`, 'POST')).status).toBe(202);
  expect((await finish(id)).chapters[0]).toMatchObject({
    structureState: 'available',
    objectCount: 3,
  });
  expect(calls).toHaveLength(2);
});

it('keeps verified L1 and L2 rows when a mixed anchor retry reorders the clusters', async () => {
  const { model, upload, request, finish, db } = await setup();
  let repaired = false;
  const calls = await model((prompt) => {
    const answer = prepAnswer(prompt, true);
    if (answer.clusters && prompt.includes('Task prep-structure')) {
      if (repaired) answer.clusters.reverse();
      else
        answer.clusters[2]!.anchors = [
          { physicalPage: 1, quote: 'Absent passage.' },
        ];
    }
    return answer;
  });
  const id = await upload(1, 'readingMode=reflective');
  const path = `/v1/books/${id}/prep/structure`;
  expect((await request(path, 'POST')).status).toBe(202);
  const first = await finish(id);
  expect(first.prepStatus).toBe('partial');
  expect(first.chapters[0]).toMatchObject({
    structureState: 'missing',
    objectCount: 3,
    clusterCount: 1,
    chapterPrepState: {
      status: 'partial_available',
      errorCode: 'STRUCTURE_ANCHOR_INVALID',
      totalClusters: 2,
      usableClusters: 1,
    },
  });
  expect(first.outline).toHaveLength(1);
  expect(first.outline?.[0]?.children).toHaveLength(3);
  const objects = db
    .prepare('SELECT * FROM knowledge_objects ORDER BY id')
    .all();
  const original = db.prepare('SELECT * FROM argument_clusters').get()!;
  repaired = true;
  expect((await request(path, 'POST')).status).toBe(202);
  const next = await finish(id);
  expect(next.chapters[0]).toMatchObject({
    structureState: 'available',
    clusterCount: 2,
    chapterPrepState: {
      status: 'ready',
      errorCode: null,
      totalClusters: 2,
      usableClusters: 2,
    },
  });
  expect(new Set(next.outline?.map((node) => node.text)).size).toBe(2);
  expect(
    db
      .prepare('SELECT * FROM argument_clusters WHERE id=?')
      .get(String(original.id)),
  ).toEqual(original);
  expect(
    db.prepare('SELECT * FROM knowledge_objects ORDER BY id').all(),
  ).toEqual(objects);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-extract')),
  ).toHaveLength(1);
});

it('repairs a legacy completed structure without navigable objects', async () => {
  const { model, upload, request, finish, db } = await setup();
  let empty = true;
  const calls = await model((prompt) => {
    const answer = prepAnswer(prompt);
    if (empty && answer.objects) answer.objects.length = 0;
    if (empty && answer.clusters) answer.clusters.length = 0;
    return answer;
  });
  const id = await upload(1, 'readingMode=reflective');
  const path = `/v1/books/${id}/prep/structure`;
  expect((await request(path, 'POST')).status).toBe(202);
  const first = await finish(id);
  expect(first.outline).toEqual([]);
  db.prepare(
    `UPDATE chapter_prep_states SET status='ready',prep_mode='structure_only',prepared_at='2026-12-01T00:00:00.000Z',error_code=NULL WHERE book_id=?`,
  ).run(id);
  db.prepare("UPDATE books SET prep_status='completed' WHERE id=?").run(id);
  db.prepare("UPDATE async_jobs SET status='succeeded' WHERE id=?").run(
    first.latestPrepJob!.id,
  );
  empty = false;
  expect((await request(path, 'POST')).status).toBe(202);
  const repaired = await finish(id);
  expect(repaired.prepStatus).toBe('completed');
  expect(repaired.outline?.length).toBeGreaterThan(0);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-extract')),
  ).toHaveLength(2);
});

it('keeps structure work on metadata edits, cancels on revocation and resumes a pending switch', async () => {
  const { model, upload, request, inspect, finish, restart } = await setup();
  const hold = Promise.withResolvers<void>();
  cleanup.push(() => hold.resolve());
  const calls = await model(async (prompt) => {
    if (prompt.includes('Topic 2') && prompt.includes('Task prep-structure'))
      await hold.promise;
    return prepAnswer(prompt);
  });
  const id = await upload(2, 'readingMode=reflective');
  const base = `/v1/books/${id}`;
  expect((await request(`${base}/prep/structure`, 'POST')).status).toBe(202);
  await vi.waitFor(() => expect(calls).toHaveLength(4));
  await request(base, 'PATCH', {
    title: '新的书名',
    subGenre: 'literature',
    readingGoal: '沉浸阅读',
  });
  expect((await inspect(id)).latestPrepJob?.status).toBe('running');
  await request(base, 'PATCH', { allowOutboundContent: false });
  hold.resolve();
  expect((await inspect(id)).latestPrepJob?.status).toBe('canceled');
  await request(base, 'PATCH', { readingMode: 'cognitive' });
  expect((await inspect(id)).latestPrepJob?.status).toBe('queued');
  await restart();
  await request('/v1/settings/ai-enabled', 'PATCH', { aiEnabled: false });
  await request(base, 'PATCH', { allowOutboundContent: true });
  expect((await inspect(id)).latestPrepJob?.status).toBe('queued');
  expect(calls).toHaveLength(4);
  await request('/v1/settings/ai-enabled', 'PATCH', { aiEnabled: true });
  expect((await finish(id)).prepStatus).toBe('completed');
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-extract')),
  ).toHaveLength(2);
});

it('durably queues one cognitive upgrade during a held structure task through revoke and restart', async () => {
  const fixture = await setup();
  const { model, upload, request, inspect, finish, db, restart } = fixture;
  const structureHeld = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const fullHeld = Promise.withResolvers<void>();
  const releaseFull = Promise.withResolvers<void>();
  cleanup.push(() => release.resolve());
  cleanup.push(() => releaseFull.resolve());
  let hold = true;
  const calls = await model(async (prompt) => {
    if (
      hold &&
      prompt.includes('Topic 2') &&
      prompt.includes('Task prep-structure')
    ) {
      structureHeld.resolve();
      await release.promise;
    }
    if (
      hold &&
      prompt.includes('Topic 2') &&
      prompt.includes('Task prep-questions')
    ) {
      fullHeld.resolve();
      await releaseFull.promise;
    }
    return prepAnswer(prompt);
  });
  const id = await upload(2, 'readingMode=reflective');
  const base = `/v1/books/${id}`;
  await request(`${base}/prep/structure`, 'POST');
  await structureHeld.promise;
  const before = await inspect(id);
  expect(before.chapters[0]?.preparedAt).toBeTruthy();
  const retained = db
    .prepare('SELECT * FROM argument_clusters WHERE chapter_id=?')
    .all(before.chapters[0]!.chapterId);
  expect(retained).toHaveLength(1);
  const upgrades = await Promise.all([
    request(base, 'PATCH', { readingMode: 'cognitive' }),
    request(base, 'PATCH', { readingMode: 'cognitive' }),
  ]);
  expect(upgrades.map((response) => response.status)).toEqual([200, 200]);
  const active = () =>
    db
      .prepare(
        "SELECT * FROM async_jobs WHERE book_id=? AND job_type='prep' AND status IN ('queued','running','retrying')",
      )
      .all(id);
  expect(active()).toHaveLength(1);
  const upgradeId = (await inspect(id)).latestPrepJob!.id;
  expect(upgradeId).not.toBe(before.latestPrepJob!.id);
  expect(
    db
      .prepare('SELECT status FROM async_jobs WHERE id=?')
      .get(before.latestPrepJob!.id)?.status,
  ).toBe('canceled');
  release.resolve();
  await fullHeld.promise;
  expect(active()).toHaveLength(1);
  const questions = db
    .prepare('SELECT * FROM questions WHERE book_id=? ORDER BY id')
    .all(id);
  expect(questions).toHaveLength(5);
  await request(base, 'PATCH', { allowOutboundContent: false });
  expect((await inspect(id)).latestPrepJob).toMatchObject({
    id: upgradeId,
    status: 'queued',
  });
  hold = false;
  releaseFull.resolve();
  await fixture.waitForModelIdle();
  await restart();
  expect((await inspect(id)).latestPrepJob).toMatchObject({
    id: upgradeId,
    status: 'queued',
  });
  await request(base, 'PATCH', { allowOutboundContent: true });
  const full = await finish(id);
  expect(full.prepStatus).toBe('completed');
  expect(full.chapters.map((chapter) => chapter.questionCount)).toEqual([5, 5]);
  const reopened = fixture.server.getDatabase()!.db;
  expect(
    reopened
      .prepare('SELECT * FROM argument_clusters WHERE chapter_id=?')
      .all(before.chapters[0]!.chapterId),
  ).toEqual(retained);
  expect(
    reopened
      .prepare(
        "SELECT count(*) AS n FROM async_jobs WHERE book_id=? AND job_type='prep' AND status IN ('queued','running','retrying')",
      )
      .get(id)?.n,
  ).toBe(0);
  const after = reopened
    .prepare('SELECT * FROM questions WHERE book_id=? ORDER BY id')
    .all(id);
  for (const question of questions) expect(after).toContainEqual(question);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-extract')),
  ).toHaveLength(2);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-structure')),
  ).toHaveLength(3);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-questions')),
  ).toHaveLength(3);
});

it('cancels cognitive work on switching to reflective without backfilling old annotations', async () => {
  const { model, upload, request, inspect, db, waitForModelIdle } =
    await setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cleanup.push(() => release.resolve());
  const calls = await model(async (prompt) => {
    if (prompt.includes('Task prep-extract')) {
      entered.resolve();
      await release.promise;
    }
    return prepAnswer(prompt);
  });
  const id = await upload();
  await entered.promise;
  db.prepare(
    `INSERT INTO notes(id,book_id,type,body,anchor_kind,created_at,updated_at) VALUES('historical',?,'margin','我的既有批注','book','now','now')`,
  ).run(id);
  const original = db.prepare('SELECT * FROM notes WHERE book_id=?').all(id);
  expect(
    (await request(`/v1/books/${id}`, 'PATCH', { readingMode: 'reflective' }))
      .status,
  ).toBe(200);
  expect((await inspect(id)).latestPrepJob?.status).toBe('canceled');
  release.resolve();
  await waitForModelIdle();
  expect(db.prepare('SELECT * FROM notes WHERE book_id=?').all(id)).toEqual(
    original,
  );
  expect(calls).toHaveLength(1);
  expect(calls.some((prompt) => prompt.includes('我的既有批注'))).toBe(false);
  expect(
    db.prepare('SELECT count(*) AS n FROM questions WHERE book_id=?').get(id)
      ?.n,
  ).toBe(0);
});

it('fills only missing questions in a mixed full and structure retry without overwriting either history', async () => {
  const { model, upload, request, db, finish } = await setup();
  let reject = true;
  const calls = await model((prompt) => {
    const answer = prepAnswer(prompt);
    if (reject && prompt.includes('Topic 2') && answer.verdicts)
      for (const verdict of answer.verdicts)
        if (verdict.questionKey === 'variant0')
          verdict.answerableFromBook = false;
    return answer;
  });
  const id = await upload(2, 'readingMode=reflective');
  const base = `/v1/books/${id}`;
  await request(`${base}/prep/structure`, 'POST');
  await finish(id);
  await request(base, 'PATCH', { readingMode: 'cognitive' });
  const partial = await finish(id);
  expect(partial.chapters.map((chapter) => chapter.questionCount)).toEqual([
    5, 4,
  ]);
  const originalQuestions = db
    .prepare('SELECT * FROM questions ORDER BY id')
    .all();
  const originalObjects = db
    .prepare('SELECT id FROM knowledge_objects ORDER BY id')
    .all();
  seedHistory(db, id, partial.chapters[0]!.chapterId);
  await request(base, 'PATCH', { readingMode: 'reflective' });
  reject = false;
  await request(base, 'PATCH', { readingMode: 'cognitive' });
  const full = await finish(id);
  expect(full.chapters.map((chapter) => chapter.questionCount)).toEqual([5, 5]);
  expect(full.chapters.map((chapter) => chapter.prepMode)).toEqual([
    'full',
    'full',
  ]);
  const questions = db.prepare('SELECT * FROM questions ORDER BY id').all();
  for (const question of originalQuestions)
    expect(questions).toContainEqual(question);
  expect(
    db.prepare('SELECT id FROM knowledge_objects ORDER BY id').all(),
  ).toEqual(originalObjects);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-extract')),
  ).toHaveLength(2);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-structure')),
  ).toHaveLength(2);
  const lastQc = calls
    .filter((prompt) => prompt.includes('Task prep-qc'))
    .at(-1)!;
  expect(JSON.parse(lastQc.split('INPUT JSON\n')[1]!).questions).toHaveLength(
    1,
  );
  for (const table of historyTables)
    expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n).toBe(1);
});

it('requires explicit strategies, validates chapter ownership and checks gates before destructive changes', async () => {
  const { model, upload, request, finish, db } = await setup();
  const hits = await model();
  const id = await upload();
  const first = await finish(id);
  expect(hits.length).toBeGreaterThan(0);
  const count = hits.length;
  const chapter = first.chapters[0]!.chapterId;
  seedHistory(db, id, chapter);
  const base = `/v1/books/${id}`;
  for (const url of [
    `${base}/prep/rerun`,
    `${base}/chapters/${chapter}/prep/rerun`,
  ]) {
    for (const body of [undefined, {}, { strategy: 'reset' }]) {
      const response = await request(url, 'POST', body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: 'VALIDATION_ERROR' },
      });
    }
  }
  const clear = { strategy: 'clear_history' };
  expect(
    (await request(`${base}/chapters/missing/prep/rerun`, 'POST', clear))
      .status,
  ).toBe(404);
  expect((await request(`${base}/prep`, 'POST')).status).toBe(409);
  db.exec('UPDATE runtime_settings SET ai_enabled=0');
  expect((await request(`${base}/prep/rerun`, 'POST', clear)).status).toBe(503);
  db.exec('UPDATE runtime_settings SET ai_enabled=1');
  await request(base, 'PATCH', { allowOutboundContent: false });
  expect((await request(`${base}/prep/rerun`, 'POST', clear)).status).toBe(403);
  expect(db.prepare('SELECT count(*) AS n FROM review_logs').get()?.n).toBe(1);
  expect(hits).toHaveLength(count);
});

it.each(['through practice', 'Active recall strengthens'])(
  'assigns C27 object and cluster history to the strongest overlap before an earlier fingerprint match on "%s"',
  async (quote) => {
    const { model, upload, request, finish, db } = await setup();
    let rerunning = false;
    const original = { physicalPage: 1, quote: 'Active recall' };
    const earlier = { physicalPage: 1, quote };
    await model((prompt) => {
      const answer = prepAnswer(
        prompt,
        rerunning &&
          (prompt.includes('Task prep-structure') ||
            prompt.includes('Task prep-questions')),
      );
      if (answer.objects) {
        answer.objects[0]!.anchors = [rerunning ? earlier : original];
        if (rerunning) answer.objects[1]!.anchors = [original];
      }
      if (answer.clusters?.length) {
        answer.clusters[0]!.anchors = [rerunning ? earlier : original];
        if (rerunning) answer.clusters[2]!.anchors = [original];
      }
      return answer;
    });
    const id = await upload();
    const first = await finish(id);
    expect(first.prepStatus).toBe('completed');
    const { objectId, clusterId } = seedHistory(
      db,
      id,
      first.chapters[0]!.chapterId,
    );
    rerunning = true;
    await request(`/v1/books/${id}/prep/rerun`, 'POST', {
      strategy: 'keep_history',
    });
    expect((await finish(id)).chapters[0]).toMatchObject({
      objectCount: 3,
      clusterCount: 2,
    });
    expect(
      db
        .prepare('SELECT statement, status FROM knowledge_objects WHERE id=?')
        .get(objectId),
    ).toEqual({ statement: '记忆', status: 'scheduled' });
    expect(
      db
        .prepare('SELECT claim FROM argument_clusters WHERE id=?')
        .get(clusterId)?.claim,
    ).toBe('练习能够改善记忆。');
  },
);

it('reuses C27 ids and preserves history across identical, shifted and fingerprint-only full reruns', async () => {
  const { model, upload, request, finish, db } = await setup();
  let quote = sourceText;
  let changed = false;
  const hits = await model((prompt) => {
    const answer = prepAnswer(prompt);
    if ('objects' in answer && answer.objects) {
      answer.objects[0]!.anchors = [{ physicalPage: 1, quote }];
      if (changed) answer.objects[0]!.statement = '新版主动回忆';
    }
    if (changed && 'clusters' in answer && answer.clusters)
      answer.clusters[0]!.claim = '新的记忆主张。';
    return answer;
  });
  const id = await upload();
  const first = await finish(id);
  const { objectId, clusterId } = seedHistory(
    db,
    id,
    first.chapters[0]!.chapterId,
  );
  const history = () =>
    historyTables.map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  const ids = () =>
    db.prepare('SELECT id FROM knowledge_objects ORDER BY id').all();
  const original = ids();
  const saved = history();
  expect(original).toHaveLength(3);
  expect(hits.length).toBeGreaterThan(0);
  async function rerun() {
    const before = hits.length;
    expect(
      (
        await request(`/v1/books/${id}/prep/rerun`, 'POST', {
          strategy: 'keep_history',
        })
      ).status,
    ).toBe(202);
    expect(await finish(id)).toMatchObject({
      prepStatus: 'completed',
      activeL2Denominator: 3,
      chapters: [
        {
          orphanedObjectCount: 0,
          clusterCount: 1,
          questionCount: 5,
          evaluatedObjectCount: 1,
        },
      ],
    });
    expect(hits.length).toBeGreaterThan(before);
    expect(ids()).toEqual(original);
    expect(history()).toEqual(saved);
  }
  await rerun();
  changed = true;
  quote = sourceText.slice(7);
  await rerun();
  expect(
    db.prepare('SELECT * FROM knowledge_objects WHERE id=?').get(objectId),
  ).toMatchObject({
    statement: '新版主动回忆',
    status: 'scheduled',
    state_version: 7,
  });
  expect(
    db.prepare('SELECT * FROM argument_clusters WHERE id=?').get(clusterId),
  ).toMatchObject({ claim: '新的记忆主张。', stale: 0 });
  expect(
    db
      .prepare(
        `SELECT cluster_id FROM questions WHERE question_type='cluster_checkpoint'`,
      )
      .get()?.cluster_id,
  ).toBe(clusterId);
  changed = false;
  quote = 'Active recall';
  await rerun();
  expect(
    db
      .prepare('SELECT anchors_json FROM knowledge_objects WHERE id=?')
      .get(objectId)?.anchors_json,
  ).toContain(quote);
  expect(
    (
      await request(`/v1/books/${id}/prep/rerun`, 'POST', {
        strategy: 'clear_history',
      })
    ).status,
  ).toBe(202);
  expect(await finish(id)).toMatchObject({
    prepStatus: 'completed',
    activeL2Denominator: 3,
    prepDenominatorLocked: false,
  });
  expect(history()).toEqual([[], [], []]);
  expect(
    db
      .prepare('SELECT status,state_version FROM knowledge_objects WHERE id=?')
      .get(objectId),
  ).toEqual({ status: 'candidate', state_version: 1 });
});

it.each(['clear_history', 'keep_history'])(
  'scopes %s to chapter one and only stales downstream snapshots',
  async (strategy) => {
    const { model, upload, request, finish, db } = await setup();
    let removed = false;
    const hits = await model((prompt) => {
      const answer = prepAnswer(prompt);
      if (removed && 'objects' in answer && answer.objects) {
        answer.objects[0]!.statement = '新主张';
        answer.objects[0]!.anchors = [
          { physicalPage: 1, quote: 'Active recall' },
        ];
        answer.objects.pop();
      }
      return answer;
    });
    const id = await upload(2);
    const first = await finish(id);
    const chapter = first.chapters[0]!.chapterId;
    const next = first.chapters[1]!.chapterId;
    const { objectId } = seedHistory(db, id, chapter);
    const downstream = seedHistory(db, id, next);
    const cluster = () =>
      db
        .prepare('SELECT * FROM argument_clusters WHERE id=?')
        .get(downstream.clusterId);
    const member = () =>
      db
        .prepare('SELECT * FROM knowledge_objects WHERE id=?')
        .get(downstream.objectId);
    const priorCluster = cluster();
    const priorMember = member();
    expect(priorCluster?.child_object_ids_json).toContain(objectId);
    const count = hits.length;
    expect(count).toBeGreaterThan(0);
    removed = true;
    expect(
      (
        await request(
          `/v1/books/${id}/chapters/${chapter}/prep/rerun`,
          'POST',
          { strategy },
        )
      ).status,
    ).toBe(202);
    const result = await finish(id);
    expect(result).toMatchObject({
      prepStatus: 'completed',
      latestPrepJob: { totalPages: 1, status: 'succeeded' },
      activeL2Denominator: 6,
      prepDenominatorLocked: false,
    });
    expect(hits.length).toBeGreaterThan(count);
    expect(
      hits.slice(count).every((prompt) => prompt.includes('Topic 1')),
    ).toBe(true);
    expect(cluster()).toEqual({ ...priorCluster, stale: 1 });
    expect(member()).toEqual(priorMember);
    expect(result.chapters[1]?.staleClusterCount).toBe(1);
    const kept = strategy === 'keep_history';
    expect(result.chapters[0]?.orphanedObjectCount).toBe(Number(kept));
    if (kept)
      expect(result.chapters[0]?.orphanedObjects[0]).toMatchObject({
        id: objectId,
        status: 'scheduled',
        statement: '主动回忆',
      });
    for (const table of historyTables)
      expect(
        db
          .prepare(`SELECT id FROM ${table} ORDER BY rowid`)
          .all()
          .map((row) => row.id),
      ).toEqual(kept ? [objectId, downstream.objectId] : [downstream.objectId]);
  },
);

it('questions_only reuses structure and preserves IDs, notes, history and stale cluster snapshots', async () => {
  const { model, upload, request, finish, db } = await setup();
  const calls = await model();
  const id = await upload(2);
  const first = await finish(id);
  const [firstChapter, secondChapter] = first.chapters;
  const { objectId } = seedHistory(db, id, firstChapter!.chapterId);
  const oldPre = db
    .prepare(
      "SELECT id,stem FROM questions WHERE chapter_id=? AND question_type='pre_reading' LIMIT 1",
    )
    .get(firstChapter!.chapterId) as { id: string; stem: string };
  db.prepare(
    `INSERT INTO notes(id,book_id,chapter_id,type,body,anchor_kind,created_at,updated_at)
     VALUES('note-1',?,?,'margin','锚定笔记','book','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`,
  ).run(id, firstChapter!.chapterId);
  db.prepare(
    `UPDATE learning_events SET question_id=?, question_snapshot_json=? WHERE book_id=? AND chapter_id=?`,
  ).run(
    oldPre.id,
    JSON.stringify({
      questionType: 'pre_reading',
      stem: oldPre.stem,
      answerPoints: [],
      coverageObjectIds: [objectId],
      evidenceAnchors: [],
    }),
    id,
    firstChapter!.chapterId,
  );
  const staleCluster = db
    .prepare(
      'SELECT id FROM argument_clusters WHERE chapter_id=? ORDER BY id LIMIT 1',
    )
    .get(secondChapter!.chapterId) as { id: string };
  db.prepare('UPDATE argument_clusters SET stale=1 WHERE id=?').run(
    staleCluster.id,
  );
  const snapshots = () =>
    Object.fromEntries(
      [
        'reading_units',
        'knowledge_objects',
        'argument_clusters',
        'knowledge_edges',
        'notes',
        'review_items',
        'review_logs',
        'learning_events',
      ].map((table) => [
        table,
        db.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),
      ]),
    );
  const before = snapshots();
  const oldQuestions = db.prepare('SELECT * FROM questions ORDER BY id').all();
  const count = (task: string) =>
    calls.filter((prompt) => prompt.includes(`Task ${task}`)).length;
  const beforeCounts = {
    extract: count('prep-extract'),
    structure: count('prep-structure'),
    questions: count('prep-questions'),
    qc: count('prep-qc'),
  };
  const base = `/v1/books/${id}`;
  expect(
    (
      await request(`${base}/prep/rerun`, 'POST', {
        strategy: 'questions_only',
      })
    ).status,
  ).toBe(202);
  const second = await finish(id);
  expect(second.latestPrepJob?.status).toBe('succeeded');
  // D75: stale cluster is skipped in questions_only yet retained in total_clusters, so chapter 2 is partial_available.
  expect(second.prepStatus).toBe('partial');
  expect(second.chapters[0]?.chapterPrepState.status).toBe('ready');
  expect(second.chapters[1]?.chapterPrepState.status).toBe('partial_available');
  expect(second.chapters[1]?.staleClusterCount).toBe(1);
  expect(snapshots()).toEqual(before);
  expect(count('prep-extract')).toBe(beforeCounts.extract);
  expect(count('prep-structure')).toBe(beforeCounts.structure);
  expect(count('prep-questions')).toBeGreaterThan(beforeCounts.questions);
  expect(count('prep-qc')).toBeGreaterThan(beforeCounts.qc);
  const questions = db
    .prepare('SELECT * FROM questions ORDER BY id')
    .all() as Array<{ id: string; cluster_id: string | null }>;
  expect(questions.length).toBeGreaterThan(0);
  const oldIds = new Set(
    oldQuestions.map((question) => String((question as { id: string }).id)),
  );
  expect(questions.every((question) => !oldIds.has(question.id))).toBe(true);
  expect(
    questions.some((question) => question.cluster_id === staleCluster.id),
  ).toBe(false);
  const event = db
    .prepare(
      'SELECT question_id,question_snapshot_json FROM learning_events WHERE book_id=?',
    )
    .get(id) as { question_id: string; question_snapshot_json: string };
  expect(event.question_id).toBe(oldPre.id);
  expect(event.question_snapshot_json).toContain(oldPre.stem);
  expect(db.prepare('SELECT id FROM notes').all()).toEqual([{ id: 'note-1' }]);
});

it('rejects questions_only without reusable structure and skips unprepared chapters in whole-book reruns', async () => {
  const { model, upload, request, finish } = await setup();
  const calls = await model();
  const id = await upload(2, undefined, [2]);
  const first = await finish(id);
  expect(
    first.chapters.map((chapter) => chapter.chapterPrepState.status),
  ).toEqual(['ready', 'needs_ocr']);
  const [ready, unprepared] = first.chapters;
  const base = `/v1/books/${id}`;
  const before = calls.length;
  const rejected = await request(
    `${base}/chapters/${unprepared!.chapterId}/prep/rerun`,
    'POST',
    { strategy: 'questions_only' },
  );
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({
    error: { code: 'SUBMISSION_CONFLICT' },
  });
  expect(calls).toHaveLength(before);
  const accepted = await request(`${base}/prep/rerun`, 'POST', {
    strategy: 'questions_only',
  });
  expect(accepted.status).toBe(202);
  const result = await finish(id);
  expect(result.latestPrepJob?.status).toBe('succeeded');
  expect(result.chapters[0]?.chapterPrepState.status).toBe('ready');
  expect(result.chapters[1]?.chapterPrepState.status).toBe('needs_ocr');
  expect(ready?.chapterPrepState.status).toBe('ready');
  const rerunCalls = calls.slice(before);
  expect(
    rerunCalls.some((prompt) => prompt.includes('Task prep-extract')),
  ).toBe(false);
  expect(
    rerunCalls.some((prompt) => prompt.includes('Task prep-structure')),
  ).toBe(false);
  expect(rerunCalls.some((prompt) => prompt.includes('Topic 2'))).toBe(false);
  expect(
    rerunCalls.filter((prompt) => prompt.includes('Task prep-questions')),
  ).toHaveLength(1);
  expect(
    rerunCalls.filter((prompt) => prompt.includes('Task prep-qc')),
  ).toHaveLength(1);
});

it('rejects questions_only for a whole book without any extracted structure', async () => {
  const { model, upload, request, finish } = await setup();
  const calls = await model();
  const id = await upload(1, undefined, [1]);
  const first = await finish(id);
  expect(first.chapters[0]?.chapterPrepState.status).toBe('needs_ocr');
  const before = calls.length;
  const rejected = await request(`/v1/books/${id}/prep/rerun`, 'POST', {
    strategy: 'questions_only',
  });
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({
    error: { code: 'SUBMISSION_CONFLICT' },
  });
  expect(calls).toHaveLength(before);
});

it.each(['cancel', 'revoke'] as const)(
  'restores chapter states and keeps old questions when a questions_only rerun is %s',
  async (mode) => {
    const { model, upload, request, finish, inspect, db, waitForModelIdle } =
      await setup();
    const hold = Promise.withResolvers<void>();
    cleanup.push(() => hold.resolve());
    let rerunning = false;
    const calls = await model(async (prompt) => {
      if (rerunning && prompt.includes('Task prep-questions'))
        await hold.promise;
      return prepAnswer(prompt);
    });
    const id = await upload(2);
    const first = await finish(id);
    const oldQuestions = db
      .prepare('SELECT * FROM questions ORDER BY id')
      .all();
    const count = calls.length;
    rerunning = true;
    const base = `/v1/books/${id}`;
    expect(
      (
        await request(`${base}/prep/rerun`, 'POST', {
          strategy: 'questions_only',
        })
      ).status,
    ).toBe(202);
    await vi.waitFor(() =>
      expect(
        calls
          .slice(count)
          .some((prompt) => prompt.includes('Task prep-questions')),
      ).toBe(true),
    );
    const active = await inspect(id);
    const job = active.latestPrepJob!;
    expect(active.chapters[0]?.chapterPrepState.status).toBe('clustering');
    if (mode === 'cancel')
      expect((await request(`/v1/jobs/${job.id}/cancel`, 'POST')).status).toBe(
        200,
      );
    else
      expect(
        (
          await request(base, 'PATCH', {
            allowOutboundContent: false,
          })
        ).status,
      ).toBe(200);
    hold.resolve();
    await waitForModelIdle();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stopped = await inspect(id);
    expect(stopped.latestPrepJob?.status).toBe('canceled');
    expect(stopped.chapters.map((chapter) => chapter.chapterPrepState)).toEqual(
      first.chapters.map((chapter) => chapter.chapterPrepState),
    );
    expect(db.prepare('SELECT * FROM questions ORDER BY id').all()).toEqual(
      oldQuestions,
    );
    expect(
      calls.slice(count).some((prompt) => prompt.includes('Task prep-extract')),
    ).toBe(false);
  },
);

it('counts both QA settings as Chinese for a Chinese source book', async () => {
  const { model, upload, request, finish, db } = await setup();
  await model();
  const id = await upload();
  expect((await finish(id)).chapters[0]?.qaLanguageUsed).toBe('zh');
  db.prepare("UPDATE books SET source_language='zh' WHERE id=?").run(id);
  const response = await request(`/v1/books/${id}/qa-language`, 'PATCH', {
    qaLanguage: 'book',
  });
  expect(await response.json()).toMatchObject({
    sourceLanguage: 'zh',
    preparedChaptersInOtherLanguageCount: 0,
  });
});

it('switches QA language without enqueuing, and returns strictly read-only session, weak and action records', async () => {
  const { model, upload, request, finish, db, inspect } = await setup();
  const hits = await model();
  const id = await upload(2);
  const first = await finish(id);
  const chapter = first.chapters[0]!.chapterId;
  const { objectId } = seedHistory(db, id, chapter);
  const base = `/v1/books/${id}`;
  const before = hits.length;
  expect(before).toBeGreaterThan(0);
  expect(
    (await request(`${base}/qa-language`, 'PATCH', { qaLanguage: 'en' }))
      .status,
  ).toBe(400);
  expect(
    await (
      await request(`${base}/qa-language`, 'PATCH', { qaLanguage: 'book' })
    ).json(),
  ).toEqual({
    bookId: id,
    qaLanguage: 'book',
    sourceLanguage: 'en',
    preparedChaptersInOtherLanguageCount: 2,
  });
  const detail = await inspect(id);
  expect(detail.latestPrepJob?.id).toBe(first.latestPrepJob?.id);
  expect(detail.qaLanguage).toBe('book');
  expect(detail.chapters[0]).toMatchObject({
    qaLanguageUsed: 'zh',
    preparedAt: expect.any(String),
  });
  const writes = () =>
    db.prepare('SELECT total_changes() AS count').get()?.count;
  const initial = writes();
  const response = await request(`${base}/learning-records`);
  const records = (await response.json()) as BookLearningRecordsResponse;
  expect(records).toMatchObject({
    sessions: [{ sessionId: chapter, chapterTitle: 'Topic 1', eventCount: 1 }],
    weakPoints: [
      {
        objectId,
        lastVerdict: 'partial',
        lastRating: 'hard',
        anchors: [{ physicalPage: 1 }],
      },
    ],
    implementationIntentions: [
      {
        intentionText: '如果空闲，那么我会练习。',
        anchors: [{ physicalPage: 1 }],
      },
    ],
    summary: {
      totalSessions: 1,
      totalEvents: 1,
      evaluatedCount: 1,
      weakCount: 1,
      orphanedCount: 0,
    },
  });
  expect(writes()).toBe(initial);
  expect(hits).toHaveLength(before);
  await request(`${base}/chapters/${chapter}/prep/rerun`, 'POST', {
    strategy: 'keep_history',
  });
  expect(
    (await finish(id)).chapters.map((item) => item.qaLanguageUsed),
  ).toEqual(['book', 'zh']);
  expect(
    await (
      await request(`${base}/qa-language`, 'PATCH', { qaLanguage: 'book' })
    ).json(),
  ).toMatchObject({ preparedChaptersInOtherLanguageCount: 1 });
});

it('keeps event-only orphans permanent even when their exact fingerprints return', async () => {
  const { model, upload, request, db, finish } = await setup();
  let changed = false;
  const hits = await model((prompt) => {
    const answer = prepAnswer(prompt);
    if (changed && 'objects' in answer && answer.objects) {
      for (const [index, object] of answer.objects.entries()) {
        object.statement = `Replacement ${index}`;
        object.anchors = [{ physicalPage: 1, quote: 'Active recall' }];
      }
    }
    if (changed && 'clusters' in answer && answer.clusters) {
      answer.clusters[0]!.claim = 'New claim';
      answer.clusters[0]!.anchors = [
        { physicalPage: 1, quote: 'Active recall' },
      ];
    }
    return answer;
  });
  const id = await upload();
  const first = await finish(id);
  const chapter = first.chapters[0]!.chapterId;
  const { objectId, clusterId } = seedHistory(db, id, chapter);
  db.exec(
    `DELETE FROM review_items; UPDATE knowledge_objects SET status='candidate'`,
  );
  const originalUnit = db.prepare('SELECT id FROM reading_units').get()!;
  db.prepare(
    `INSERT INTO reading_progress(book_id,current_unit_id,updated_at) VALUES(?,?,'now')`,
  ).run(id, String(originalUnit.id));
  for (changed of [true, false, false]) {
    const before = hits.length;
    expect(before).toBeGreaterThan(0);
    await request(`/v1/books/${id}/prep/rerun`, 'POST', {
      strategy: 'keep_history',
    });
    const result = await finish(id);
    expect(hits.length).toBeGreaterThan(before);
    expect(result.latestPrepJob?.status).toBe('succeeded');
    expect(result.chapters[0]?.orphanedObjectCount).toBe(1);
    expect(result.activeL2Denominator).toBe(changed ? 4 : 3);
    expect(
      db.prepare('SELECT id FROM knowledge_objects WHERE is_orphaned=1').all(),
    ).toEqual([{ id: objectId }]);
    expect(
      db.prepare('SELECT id FROM argument_clusters WHERE is_orphaned=1').all(),
    ).toEqual([{ id: clusterId }]);
    expect(
      db.prepare('SELECT cluster_id FROM learning_events').get()?.cluster_id,
    ).toBe(clusterId);
    expect(
      db.prepare('SELECT current_unit_id FROM reading_progress').get()
        ?.current_unit_id,
    ).toBe(originalUnit.id);
  }
});

it('keeps committed ready and partial chapters when a whole-book rerun is canceled during QC', async () => {
  const { model, upload, request, finish, inspect } = await setup();
  const hold = Promise.withResolvers<void>();
  cleanup.push(() => hold.resolve());
  let rerunning = false;
  const calls = await model(async (prompt) => {
    if (rerunning && prompt.includes('Task prep-qc')) await hold.promise;
    return prepAnswer(prompt, !rerunning && prompt.includes('Topic 2'));
  });
  const id = await upload(2);
  const first = await finish(id);
  expect(
    first.chapters.map((chapter) => chapter.chapterPrepState.status),
  ).toEqual(['ready', 'partial_available']);
  const before = calls.length;
  rerunning = true;
  await request(`/v1/books/${id}/prep/rerun`, 'POST', {
    strategy: 'keep_history',
  });
  await vi.waitFor(() =>
    expect(
      calls.slice(before).some((prompt) => prompt.includes('Task prep-qc')),
    ).toBe(true),
  );
  const job = (await inspect(id)).latestPrepJob!;
  expect((await request(`/v1/jobs/${job.id}/cancel`, 'POST')).status).toBe(200);
  hold.resolve();
  expect((await inspect(id)).chapters).toEqual(first.chapters);
  await request(`/v1/jobs/${job.id}/retry`, 'POST');
  expect((await finish(id)).prepStatus).toBe('completed');
  expect(
    calls
      .slice(before)
      .filter((prompt) => prompt.includes('Task prep-extract')),
  ).toHaveLength(2);
});

it.each(['retry', 'restart'])(
  'retains chapter scope and matching after %s and rejects concurrent reruns',
  async (mode) => {
    const { model, upload, request, db, finish, inspect, restart } =
      await setup();
    const hold = Promise.withResolvers<void>();
    cleanup.push(() => hold.resolve());
    let pause = false;
    const hits = await model(async (prompt) => {
      if (pause) await hold.promise;
      return prepAnswer(prompt);
    });
    const id = await upload(2);
    const first = await finish(id);
    const chapter = first.chapters[1]!.chapterId;
    const { objectId } = seedHistory(db, id, chapter);
    const count = hits.length;
    expect(count).toBeGreaterThan(0);
    pause = true;
    const base = `/v1/books/${id}`;
    expect(
      (
        await request(`${base}/chapters/${chapter}/prep/rerun`, 'POST', {
          strategy: 'keep_history',
        })
      ).status,
    ).toBe(202);
    await vi.waitFor(() => expect(hits.length).toBeGreaterThan(count));
    const job = (await inspect(id)).latestPrepJob!;
    const conflict = await request(`${base}/prep/rerun`, 'POST', {
      strategy: 'clear_history',
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { code: 'SUBMISSION_CONFLICT' },
    });
    if (mode === 'retry') {
      expect((await request(`/v1/jobs/${job.id}/cancel`, 'POST')).status).toBe(
        200,
      );
      const canceled = await inspect(id);
      expect(canceled.prepStatus).toBe('completed');
      expect(canceled.chapters[1]?.chapterPrepState).toEqual(
        first.chapters[1]?.chapterPrepState,
      );
      expect((await request(`/v1/jobs/${job.id}/retry`, 'POST')).status).toBe(
        200,
      );
    } else await restart();
    hold.resolve();
    const result = await finish(id);
    expect(result.latestPrepJob).toMatchObject({
      status: 'succeeded',
      totalPages: 1,
      attempt: 2,
    });
    expect(result.chapters[1]).toMatchObject({
      orphanedObjectCount: 0,
      evaluatedObjectCount: 1,
    });
    expect(
      hits.slice(count).every((prompt) => prompt.includes('Topic 2')),
    ).toBe(true);
    expect(hits.slice(count).some((prompt) => prompt.includes(objectId))).toBe(
      true,
    );
  },
);

it('checks all registered files and prompt call sites, failing startup for missing prompts', async () => {
  verifyPromptRegistry(appRoot);
  expect(readdirSync(join(appRoot, 'prompts')).sort()).toEqual(
    PROMPT_REGISTRY.map((entry) => entry.filename).sort(),
  );
  const source = ['cognitive', 'notes', 'chat', 'ocr']
    .flatMap((folder) => {
      const directory = join(appRoot, 'src', folder);
      return readdirSync(directory)
        .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
        .map((name) => readFileSync(join(directory, name), 'utf8'));
    })
    .join('\n');
  const used = new Set(
    [
      ...source.matchAll(
        /\b(?:invoke|loadPromptTemplate)\(\s*(?:appRoot,\s*)?'([^']+)'/g,
      ),
    ].map((match) => match[1]),
  );
  expect(used).toEqual(new Set(PROMPT_REGISTRY.map((entry) => entry.promptId)));
  const { root } = await setup();
  const server = createQianduServer({
    appRoot: root,
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: root,
  });
  await expect(server.start()).rejects.toThrow('prep-extract-chapter.v3.md');
});

it('splits 33 pages into 15+18, persists C27 and detects languages without configured AI', async () => {
  const { server, request, upload, inspect } = await setup();
  const id = await upload(33, undefined, [], false);
  const { book, chapters } = server.getBookService()!.getBookDetail(id);
  expect(
    chapters.map((item) => [
      item.source,
      item.startPhysicalPage,
      item.endPhysicalPage,
      item.confidence,
    ]),
  ).toEqual([
    ['fallback', 1, 15, 0.5],
    ['fallback', 16, 33, 0.5],
  ]);
  for (const chapter of chapters)
    expect(chapter.id).toBe(
      computeDeterministicChapterId(
        book.fileHash,
        chapter.title,
        chapter.startPhysicalPage,
      ),
    );
  expect(await inspect(id)).toMatchObject({
    sourceLanguage: 'en',
    latestPrepJob: null,
  });
  expect(detectBookSourceLanguage([{ canonicalText: '中文阅读' }])).toBe('zh');
  expect(detectBookSourceLanguage([{ canonicalText: sourceText }])).toBe('en');
  expect((await request(`/v1/books/${id}/prep`, 'POST')).status).toBe(503);
});

it('overlaps three extractions, finishes chapter one while three waits and reads prior snapshots immutably', async () => {
  const { model, db, upload, finish, inspect, server } = await setup();
  const release = Promise.withResolvers<void>();
  const third = Promise.withResolvers<void>();
  const calls = await model(async (prompt) => {
    if (prompt.includes('Task prep-extract')) {
      if (prompt.includes('Topic 3')) {
        third.resolve();
        await release.promise;
      } else await third.promise;
    }
    return prepAnswer(prompt);
  });
  const id = await upload(3);
  await vi.waitFor(async () =>
    expect((await inspect(id)).chapters[1]?.chapterPrepState.status).toBe(
      'ready',
    ),
  );
  const prior = db
    .prepare('SELECT * FROM argument_clusters ORDER BY rowid LIMIT 1')
    .get()!;
  expect((await inspect(id)).chapters[2]?.chapterPrepState.status).toBe(
    'extracting',
  );
  release.resolve();
  const summary = await finish(id);
  expect(summary).toMatchObject({
    prepStatus: 'completed',
    prepDenominatorLocked: false,
    activeL2Denominator: 9,
    sourceLanguage: 'en',
    qaLanguage: 'zh',
  });
  expect(
    summary.chapters.every(
      (chapter) =>
        chapter.unitCount === 1 &&
        chapter.objectCount === 3 &&
        chapter.clusterCount === 1 &&
        chapter.questionCount === 5,
    ),
  ).toBe(true);
  expect(server.getBookService()!.getBookDetail(id).latestJob?.jobType).toBe(
    'pdf_parse',
  );
  expect(
    calls.slice(0, 3).every((prompt) => prompt.includes('Task prep-extract')),
  ).toBe(true);
  const stages = calls.filter(
    (prompt) =>
      prompt.includes('Task prep-structure') &&
      !prompt.includes('repairFailures'),
  );
  expect(stages.map((prompt) => prompt.match(/Topic \d/)?.[0])).toEqual([
    'Topic 1',
    'Topic 2',
    'Topic 3',
  ]);
  expect(stages[1]).toContain(String(prior.id));
  expect(stages[1]).toContain(
    JSON.parse(String(prior.child_object_ids_json))[0],
  );
  expect(
    db
      .prepare('SELECT * FROM argument_clusters WHERE id=?')
      .get(String(prior.id)),
  ).toEqual(prior);
  expect(
    db
      .prepare("SELECT count(*) AS n FROM knowledge_edges WHERE layer='l2'")
      .get()?.n,
  ).toBe(3);
  expect(
    db
      .prepare("SELECT count(*) AS n FROM knowledge_edges WHERE layer='l1'")
      .get()?.n,
  ).toBe(2);
  expect(
    calls.every(
      (prompt) =>
        prompt.includes('in Chinese') &&
        prompt.includes('Never translate quotes'),
    ),
  ).toBe(true);
  expect(prior.claim).toContain('记忆');
  for (const row of db
    .prepare(
      `SELECT evidence_anchors_json AS anchors,stem FROM questions UNION ALL SELECT anchors_json,statement FROM knowledge_objects`,
    )
    .all()) {
    const [anchor] = JSON.parse(String(row.anchors)) as QuoteAnchor[];
    expect(anchor?.quote).toBe(sourceText);
    expect(
      relocateQuoteAnchor({
        anchor: anchor!,
        pageCanonicalText: sourceText,
        pageLayerType: 'native',
      }).stage,
    ).toBe('exact_offset');
    expect(String(row.stem)).toMatch(/\p{Script=Han}/u);
  }
});

it('skips scanned chapters, retries failed QC once and retains usable clusters and D50 variants', async () => {
  const { model, db, upload, finish } = await setup();
  const calls = await model((prompt) => prepAnswer(prompt, true));
  const result = await finish(await upload(2, undefined, [1]));
  expect(result.prepStatus).toBe('partial');
  expect(result.chapters[0]?.chapterPrepState.status).toBe('needs_ocr');
  expect(result.chapters[1]?.chapterPrepState).toMatchObject({
    status: 'partial_available',
    totalClusters: 2,
    usableClusters: 1,
  });
  expect(
    calls.filter((prompt) => prompt.includes('repairFailures')),
  ).toHaveLength(1);
  expect(
    calls.some((prompt) =>
      prompt.includes('The stem discloses the mechanism.'),
    ),
  ).toBe(true);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-qc')),
  ).toHaveLength(2);
  expect(calls.some((prompt) => prompt.includes('Topic 1'))).toBe(false);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM knowledge_objects WHERE status='candidate'",
      )
      .get()?.n,
  ).toBe(3);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE question_type='variant'",
      )
      .get()?.n,
  ).toBe(3);
});

it.each(['cancel', 'restart'])(
  'resumes committed chapter checkpoints after %s',
  async (mode) => {
    const { model, upload, request, inspect, finish, restart } = await setup();
    const hold = Promise.withResolvers<void>();
    let paused = false;
    const calls = await model(async (prompt) => {
      if (
        !paused &&
        prompt.includes('Task prep-structure') &&
        prompt.includes('Topic 2')
      ) {
        paused = true;
        await hold.promise;
      }
      return prepAnswer(prompt);
    });
    const id = await upload(
      2,
      'readingMode=reflective&allowOutboundContent=true',
    );
    expect((await inspect(id)).latestPrepJob).toBeNull();
    expect(
      (await request(`/v1/books/${id}`, 'PATCH', { readingMode: 'cognitive' }))
        .status,
    ).toBe(200);
    await vi.waitFor(() => expect(paused).toBe(true));
    const job = (await inspect(id)).latestPrepJob!;
    expect((await request(`/v1/books/${id}/prep`, 'POST')).status).toBe(409);
    if (mode === 'cancel') {
      const canceled = (await (
        await request(`/v1/jobs/${job.id}/cancel`, 'POST')
      ).json()) as JobResponse;
      expect(canceled.job.status).toBe('canceled');
      expect(canceled.completedCheckpoints).toBe(4);
      expect((await inspect(id)).prepDenominatorLocked).toBe(false);
      const retry = await request(`/v1/jobs/${job.id}/retry`, 'POST');
      expect(retry.status).toBe(200);
    } else await restart();
    hold.resolve();
    const result = await finish(id);
    expect(result).toMatchObject({
      prepStatus: 'completed',
      activeL2Denominator: 6,
      prepDenominatorLocked: false,
      latestPrepJob: { attempt: 2, status: 'succeeded' },
    });
    expect(
      calls.filter(
        (prompt) =>
          prompt.includes('Topic 1') && prompt.includes('Task prep-extract'),
      ),
    ).toHaveLength(1);
    expect(
      calls.filter((prompt) => prompt.includes('Task prep-extract')),
    ).toHaveLength(2);
    expect(
      ((await (await request(`/v1/jobs/${job.id}`)).json()) as JobResponse)
        .completedCheckpoints,
    ).toBe(6);
  },
);

it('enforces consent and AI settings and cancels active prep when consent is revoked', async () => {
  const { model, upload, request, inspect, db, server, waitForModelIdle } =
    await setup();
  const hold = Promise.withResolvers<void>();
  const calls = await model(async (prompt) => {
    await hold.promise;
    return prepAnswer(prompt);
  });
  const id = await upload(
    1,
    'readingMode=cognitive&allowOutboundContent=false',
  );
  expect((await inspect(id)).latestPrepJob).toBeNull();
  const trigger = () => request(`/v1/books/${id}/prep`, 'POST');
  expect((await trigger()).status).toBe(403);
  await request(`/v1/books/${id}`, 'PATCH', { allowOutboundContent: true });
  db.exec('UPDATE runtime_settings SET ai_enabled=0');
  expect((await trigger()).status).toBe(503);
  db.exec('UPDATE runtime_settings SET ai_enabled=1');
  expect((await trigger()).status).toBe(202);
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  await request(`/v1/books/${id}`, 'PATCH', { allowOutboundContent: false });
  hold.resolve();
  await server.getPrepOrchestrator()!.shutdown();
  await waitForModelIdle();
  expect((await inspect(id)).latestPrepJob?.status).toBe('canceled');
  expect(
    db.prepare('SELECT count(*) AS n FROM knowledge_objects').get()?.n,
  ).toBe(0);
});

it.each([false, true])(
  'retries only failed chapters after a partial failure (legacy=%s)',
  async (legacy) => {
    const { model, upload, finish, request, db } = await setup();
    let failFirst = true;
    const calls = await model((prompt) =>
      failFirst && prompt.includes('Topic 1')
        ? { readingUnits: [], objects: 6 }
        : prepAnswer(prompt),
    );
    const bookId = await upload(2);
    const result = await finish(bookId);
    expect(
      result.chapters.map((chapter) => chapter.chapterPrepState.status),
    ).toEqual(['failed', 'ready']);
    expect(result.prepStatus).toBe('partial');
    const job = result.latestPrepJob!;
    expect(job.status).toBe('failed');
    expect(calls.filter((prompt) => prompt.includes('Topic 1'))).toHaveLength(
      2,
    );
    expect(result.prepDenominatorLocked).toBe(false);
    expect(calls.some((prompt) => prompt.includes('$.objects'))).toBe(true);
    if (legacy)
      db.prepare("UPDATE async_jobs SET status='succeeded' WHERE id=?").run(
        job.id,
      );
    const successfulCalls = calls.filter((prompt) =>
      prompt.includes('Chapter: Topic 2'),
    ).length;
    failFirst = false;
    expect(
      (await request('/v1/jobs/' + job.id + '/retry', 'POST')).status,
    ).toBe(200);
    const recovered = await finish(bookId);
    expect(recovered.prepStatus).toBe('completed');
    expect(recovered.latestPrepJob).toMatchObject({
      id: job.id,
      attempt: 2,
      status: 'succeeded',
    });
    expect(
      calls.filter((prompt) => prompt.includes('Chapter: Topic 2')),
    ).toHaveLength(successfulCalls);
  },
);

it('extracts long chapters in page batches and retains anchors from each batch', async () => {
  const { model, upload, finish, request, db } = await setup();
  const calls = await model();
  const id = await upload(
    2,
    'readingMode=cognitive&allowOutboundContent=false',
  );
  const text = sourceText + ' ' + 'Supplemental context. '.repeat(300);
  db.prepare(
    'UPDATE book_pages SET canonical_text=?, char_count=? WHERE book_id=?',
  ).run(text, text.length, id);
  db.prepare(
    'DELETE FROM book_chapters WHERE book_id=? AND chapter_index=1',
  ).run(id);
  db.prepare(
    'UPDATE book_chapters SET end_physical_page=2, prep_end_physical_page=2 WHERE book_id=?',
  ).run(id);
  await request('/v1/books/' + id, 'PATCH', { allowOutboundContent: true });
  expect((await request('/v1/books/' + id + '/prep', 'POST')).status).toBe(202);
  const result = await finish(id);
  const extractionCalls = calls.filter((prompt) =>
    prompt.includes('Task prep-extract'),
  );
  expect(extractionCalls).toHaveLength(2);
  expect(extractionCalls[0]).toContain('[Page 1]');
  expect(extractionCalls[0]).not.toContain('[Page 2]');
  expect(extractionCalls[1]).toContain('[Page 2]');
  expect(result.chapters[0]?.objectCount).toBe(6);
});

it.each([true, false])(
  're-chapterizes empty fallback after real OCR only without learning history (history=%s)',
  async (history) => {
    const { db, upload, request, events, inspect, server } = await setup();
    const id = await upload(2, undefined, [1, 2], false);
    const before = server.getBookService()!.getBookDetail(id);
    expect(before.chapters[0]?.source).toBe('fallback');
    if (history)
      db.prepare(
        `INSERT INTO learning_events (id,book_id,chapter_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,started_at,local_day,created_at)
    VALUES ('history',?,?,'[]','checkpoint','manual','{}','now','today','now')`,
      ).run(id, before.chapters[0]!.id);
    const stub = await startPaddleOcrStubServer({
      onSubmit: (submission) => {
        const title = `Chapter ${submission.index + 1} Recall`;
        return {
          pollStatuses: ['done'],
          resultPayload: {
            ocrResults: [
              {
                prunedResult: {
                  rec_texts: [title],
                  rec_scores: [0.99],
                  text_word: [[title]],
                  text_word_region: [
                    [
                      [
                        [30, 40],
                        [210, 40],
                        [210, 64],
                        [30, 64],
                      ],
                    ],
                  ],
                },
              },
            ],
          },
        };
      },
    });
    cleanup.push(() => stub.close());
    expect(
      (
        await request('/v1/ocr/settings', 'PUT', {
          enabled: true,
          model: 'PP-OCRv6',
          baseUrl: stub.baseUrl,
          apiKey: 'local-prep-ocr-test-key',
          dpi: 150,
          pollIntervalMs: 20,
          timeoutMs: 5000,
        })
      ).status,
    ).toBe(200);
    const job = (await (
      await request(`/v1/books/${id}/ocr`, 'POST', {})
    ).json()) as JobResponse;
    expect(await events(job.job.id)).toContain('succeeded');
    expect(stub.submissions.length).toBe(2);
    const after = server.getBookService()!.getBookDetail(id);
    expect((await inspect(id)).sourceLanguage).toBe('en');
    if (history) expect(after.chapters).toEqual(before.chapters);
    else {
      expect(after.chapters.map((chapter) => chapter.source)).toEqual([
        'heuristic',
        'heuristic',
      ]);
      for (const chapter of after.chapters)
        expect(chapter.id).toBe(
          computeDeterministicChapterId(
            before.book.fileHash,
            chapter.title,
            chapter.startPhysicalPage,
          ),
        );
    }
  },
);

async function configureAcp(
  request: Awaited<ReturnType<typeof setup>>['request'],
  tier: 'fast' | 'deep',
  env: string,
) {
  const provider = await request('/v1/acp/providers', 'POST', {
    id: 'local-acp',
    driver: 'agy',
    displayName: 'Local ACP',
    command: process.execPath,
    args: [join(appRoot, 'test/mock-acp-cli.mjs'), 'acp'],
    envRaw: `MOCK_ACP_NO_AUTH=1\n${env}`,
  });
  expect(provider.status).toBe(201);
  expect(
    await (
      await request('/v1/acp/providers/local-acp/test', 'POST', {})
    ).json(),
  ).toMatchObject({ ok: true, toolCallCount: 0 });
  const model = await request('/v1/models', 'POST', {
    providerId: 'local-acp',
    modelId: 'gemini-2.5-pro',
    tier,
    contextWindow: 64000,
    maxOutput: 8192,
    enabled: true,
  });
  expect(model.status).toBe(201);
}

it.each(['infer-sub-genre', 'reflective/entry-card', 'crash'])(
  'guards real reflective HTTP to ACP sends for %s',
  async (scenario) => {
    const { root, request, server, upload, db } = await setup(2);
    const log = join(root, 'prompts.log');
    const crash = join(root, 'crashed');
    writeFileSync(crash, 'skip connectivity test');
    await configureAcp(
      request,
      'fast',
      `MOCK_ACP_PROMPT_LOG="${log}"\nMOCK_ACP_CRASH_ONCE_FILE="${crash}"`,
    );
    const prompts = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
    expect(prompts()).toHaveLength(1);
    const id = await upload(
      1,
      'readingMode=reflective&subGenre=philosophy&allowOutboundContent=true',
    );
    writeFileSync(log, '');
    const base = `/v1/books/${id}`;
    const entry = scenario === 'reflective/entry-card';
    const call = async () => {
      const response = await request(
        `${base}/${entry ? 'reflective/entry-card' : 'infer-sub-genre'}`,
        entry ? 'GET' : 'POST',
      );
      expect(response.status).toBe(200);
      return response.json();
    };
    const fallback = { bookId: id, source: 'rules', subGenre: 'undecided' };
    if (scenario === 'crash') {
      rmSync(crash);
      expect(await call()).toEqual(fallback);
      expect(existsSync(crash)).toBe(true);
      expect(prompts()).toHaveLength(1);
      return;
    }
    const acquired = await server
      .getAcpProcessManager()!
      .acquireProcess('local-acp');
    const client = acquired.process.client;
    acquired.release();
    const original = client.request.bind(client);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const spy = vi
      .spyOn(client, 'request')
      .mockImplementation(async (...args) => {
        const reply = await original(...args);
        if (args[0] === 'session/new') {
          entered.resolve();
          await release.promise;
        }
        return reply;
      });
    const pending = call();
    try {
      await entered.promise;
      expect(
        (await request(base, 'PATCH', { allowOutboundContent: false })).status,
      ).toBe(200);
    } finally {
      release.resolve();
      spy.mockRestore();
    }
    expect(await pending).toEqual(entry ? { entryCard: null } : fallback);
    expect(prompts()).toEqual([]);
    expect(
      db.prepare('SELECT entry_card_cache_json FROM books WHERE id=?').get(id)
        ?.entry_card_cache_json,
    ).toBeNull();
    expect(
      (await request(base, 'PATCH', { allowOutboundContent: true })).status,
    ).toBe(200);
    expect(await call()).toMatchObject(
      entry
        ? { entryCard: { facts: ['第一条背景。', '第二条背景。'] } }
        : { source: 'model', subGenre: 'memoir' },
    );
    expect(prompts()).toHaveLength(1);
  },
);

it('runs all three prompt types through Mock ACP CLI with no tool calls', async () => {
  const { root, request, server, upload, finish } = await setup();
  const log = join(root, 'acp-prep.log');
  await configureAcp(request, 'deep', `MOCK_ACP_PREP_LOG="${log}"`);
  const result = await finish(await upload());
  expect(result.prepStatus).toBe('completed');
  const reflective = await upload(2, 'readingMode=reflective');
  const base = `/v1/books/${reflective}`;
  expect((await request(`${base}/prep/structure`, 'POST')).status).toBe(202);
  expect(
    (await finish(reflective)).chapters.map((chapter) => chapter.questionCount),
  ).toEqual([0, 0]);
  await request(base, 'PATCH', { readingMode: 'cognitive' });
  expect(
    (await finish(reflective)).chapters.map((chapter) => chapter.questionCount),
  ).toEqual([5, 5]);
  expect(
    readFileSync(log, 'utf8').trim().split('\n').length,
  ).toBeGreaterThanOrEqual(3);
  const acquired = await server
    .getAcpProcessManager()!
    .acquireProcess('local-acp');
  try {
    expect(acquired.process.client.getGuardrailStats().toolCallCount).toBe(0);
  } finally {
    acquired.release();
  }
});

it('applies live extraction limits and cancels running and waiting work on book deletion', async () => {
  const { model, upload, request, db, inspect, server, waitForModelIdle } =
    await setup();
  const hold = Promise.withResolvers<void>();
  const calls = await model(async (prompt) => {
    await hold.promise;
    return prepAnswer(prompt);
  });
  const changeLimit = (prepMaxParallel: number) =>
    request('/v1/settings/cognitive', 'PATCH', { prepMaxParallel });
  expect((await changeLimit(1)).status).toBe(200);
  const id = await upload(4);
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).toContain('Topic 1');
  expect((await changeLimit(3)).status).toBe(200);
  await vi.waitFor(() => expect(calls).toHaveLength(3));
  const job = (await inspect(id)).latestPrepJob!;
  expect((await request(`/v1/books/${id}`, 'DELETE')).status).toBe(200);
  hold.resolve();
  await server.getPrepOrchestrator()!.shutdown();
  await waitForModelIdle();
  expect(
    db.prepare('SELECT status FROM async_jobs WHERE id=?').get(job.id)?.status,
  ).toBe('canceled');
  expect((await request(`/v1/books/${id}/prep`)).status).toBe(404);
  expect((await request(`/v1/jobs/${job.id}`)).status).toBe(404);
  expect(calls).toHaveLength(3);
});

it('prefers native text, uses OCR for empty pages and relocates only unambiguous quotes on the stated layer', async () => {
  const { db, upload } = await setup();
  const id = await upload(2, undefined, [2]);
  db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,extracted_at)
    SELECT book_id,physical_page,'ocr',printed_page,'The scanned paragraph.','[]',extracted_at FROM book_pages WHERE book_id=?`,
  ).run(id);
  const pages = loadChapterPages(db, id);
  expect(pages.map((page) => page.layerType)).toEqual(['native', 'ocr']);
  const locate = createAnchorResolver(pages);
  expect(
    locate({ physicalPage: 1, quote: 'The scanned paragraph.' }),
  ).toBeNull();
  expect(
    locate({ physicalPage: 2, quote: 'The scannad paragraph.' }),
  ).toMatchObject({
    layerType: 'ocr',
    quote: 'The scanned paragraph.',
    startOffset: 0,
    endOffset: 22,
  });
  expect(locate({ physicalPage: 1, quote: sourceText })).toMatchObject({
    layerType: 'native',
    quote: sourceText,
  });
  expect(locate({ physicalPage: 2, quote: sourceText })).toBeNull();
});

it('keeps the highest 800 objects and breaks equal importance ties by sequence', async () => {
  const { model, upload, finish, db } = await setup();
  const calls = await model((prompt) => {
    if (!prompt.includes('Task prep-extract')) return prepAnswer(prompt);
    return {
      readingUnits: [],
      edges: [],
      objects: Array.from({ length: 802 }, (_, seq) => ({
        objectKey: `o${seq}`,
        objectType: 'claim',
        statement: `Statement ${seq}`,
        importance: seq === 801 ? 5 : 3,
        anchors: [{ physicalPage: 1, quote: sourceText }],
      })),
    };
  });
  const result = await finish(await upload());
  expect(calls.length).toBeGreaterThan(0);
  expect(result.activeL2Denominator).toBe(800);
  expect(
    db
      .prepare(
        'SELECT chapter_seq FROM knowledge_objects WHERE chapter_seq>=798 ORDER BY chapter_seq',
      )
      .all()
      .map((row) => row.chapter_seq),
  ).toEqual([798, 801]);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE question_type='variant'",
      )
      .get()?.n,
  ).toBe(800);
});

it('locks the empty denominator for an entirely scanned book without model traffic', async () => {
  const { model, upload, finish } = await setup();
  const calls = await model();
  const result = await finish(await upload(2, undefined, [1, 2]));
  expect(result).toMatchObject({
    prepStatus: 'partial',
    activeL2Denominator: 0,
    prepDenominatorLocked: false,
  });
  expect(
    result.chapters.map((chapter) => chapter.chapterPrepState.status),
  ).toEqual(['needs_ocr', 'needs_ocr']);
  expect(calls).toHaveLength(0);
});

it('uses the original book language directive and persists English model output', async () => {
  const { model, upload, request, finish, db } = await setup();
  const calls = await model((prompt) => {
    expect(prompt).toContain("in the book's original language");
    return JSON.parse(
      JSON.stringify(prepAnswer(prompt))
        .replaceAll(
          '主动回忆有助于巩固记忆。',
          'Active recall strengthens memory.',
        )
        .replaceAll(
          '请从机制与边界说明怎样改善记忆？',
          'How can memory improve?',
        )
        .replaceAll('怎样改善记忆？', 'How can memory improve?')
        .replaceAll('提取练习', 'Recall practice')
        .replaceAll('主动回忆', 'Active recall')
        .replaceAll('记忆', 'Memory')
        .replaceAll('练习', 'Practice'),
    );
  });
  const id = await upload(
    1,
    'readingMode=reflective&allowOutboundContent=true',
  );
  db.prepare("UPDATE books SET qa_language='book' WHERE id=?").run(id);
  await request(`/v1/books/${id}`, 'PATCH', { readingMode: 'cognitive' });
  expect((await finish(id)).prepStatus).toBe('completed');
  expect(calls).toHaveLength(5);
  expect(
    db.prepare('SELECT qa_language_used FROM chapter_prep_states').get()
      ?.qa_language_used,
  ).toBe('book');
  expect(db.prepare('SELECT claim FROM argument_clusters').get()?.claim).toBe(
    'Active recall strengthens memory.',
  );
  expect(db.prepare('SELECT DISTINCT stem FROM questions').all()).toEqual([
    { stem: 'How can memory improve?' },
  ]);
  expect(
    db
      .prepare('SELECT statement FROM knowledge_objects ORDER BY chapter_seq')
      .all()
      .map((row) => row.statement),
  ).toEqual(['Active recall', 'Memory', 'Practice']);
});

it('switches to reflective during prep and resets only unfinished chapters', async () => {
  const { model, upload, request, inspect, db, server, waitForModelIdle } =
    await setup();
  const hold = Promise.withResolvers<void>();
  cleanup.push(() => hold.resolve());
  let blocked = false;
  const calls = await model(async (prompt) => {
    if (prompt.includes('Topic 2') && prompt.includes('Task prep-structure')) {
      blocked = true;
      await hold.promise;
    }
    return prepAnswer(prompt);
  });
  const id = await upload(3, undefined, [3]);
  await vi.waitFor(() => expect(blocked).toBe(true));
  expect(
    (await inspect(id)).chapters.map(
      (chapter) => chapter.chapterPrepState.status,
    ),
  ).toEqual(['ready', 'clustering', 'needs_ocr']);
  expect(
    (await request(`/v1/books/${id}`, 'PATCH', { readingMode: 'reflective' }))
      .status,
  ).toBe(200);
  hold.resolve();
  await server.getPrepOrchestrator()!.shutdown();
  await waitForModelIdle();
  const result = await inspect(id);
  expect(result).toMatchObject({
    prepStatus: 'partial',
    prepDenominatorLocked: false,
    latestPrepJob: { status: 'canceled' },
  });
  expect(
    result.chapters.map((chapter) => chapter.chapterPrepState.status),
  ).toEqual(['ready', 'not_started', 'needs_ocr']);
  expect(db.prepare('SELECT count(*) AS n FROM questions').get()?.n).toBe(5);
  expect(calls).toHaveLength(7);
});

it('retries unfinished chapters in the newly selected QA language and leaves completed chapters alone', async () => {
  const { model, upload, request, inspect, finish } = await setup();
  const hold = Promise.withResolvers<void>();
  cleanup.push(() => hold.resolve());
  const calls = await model(async (prompt) => {
    if (prompt.includes('Topic 2') && prompt.includes('Task prep-structure'))
      await hold.promise;
    return prepAnswer(prompt);
  });
  const id = await upload(2);
  await vi.waitFor(() => expect(calls).toHaveLength(7));
  const job = (await inspect(id)).latestPrepJob!;
  await request(`/v1/jobs/${job.id}/cancel`, 'POST');
  await request(`/v1/books/${id}/qa-language`, 'PATCH', { qaLanguage: 'book' });
  await request(`/v1/jobs/${job.id}/retry`, 'POST');
  hold.resolve();
  const result = await finish(id);
  expect(result.chapters.map((chapter) => chapter.qaLanguageUsed)).toEqual([
    'zh',
    'book',
  ]);
  expect(calls).toHaveLength(11);
  for (const prompt of calls.slice(7)) {
    expect(prompt).toContain('Topic 2');
    expect(prompt).toContain("in the book's original language");
  }
});

it('cancels before any chapter finishes and immediately retries without stale writes', async () => {
  const { model, upload, request, inspect, finish } = await setup();
  const hold = Promise.withResolvers<void>();
  cleanup.push(() => hold.resolve());
  const calls = await model(async (prompt) => {
    if (prompt.includes('Task prep-extract') && !prompt.includes('Topic 2'))
      await hold.promise;
    return prepAnswer(prompt);
  });
  await request('/v1/settings/cognitive', 'PATCH', { prepMaxParallel: 1 });
  const id = await upload(2);
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  const job = (await inspect(id)).latestPrepJob!;
  expect((await request(`/v1/jobs/${job.id}/cancel`, 'POST')).status).toBe(200);
  const canceled = await inspect(id);
  expect(canceled.prepStatus).toBe('not_started');
  expect(
    canceled.chapters.every(
      (chapter) => chapter.chapterPrepState.status === 'not_started',
    ),
  ).toBe(true);
  expect((await request(`/v1/jobs/${job.id}/retry`, 'POST')).status).toBe(200);
  hold.resolve();
  const result = await finish(id);
  expect(result).toMatchObject({
    prepStatus: 'completed',
    activeL2Denominator: 6,
    latestPrepJob: { attempt: 2 },
  });
  expect(result.chapters.every((chapter) => chapter.objectCount === 3)).toBe(
    true,
  );
});

it('trims the whole book to the most important 800 objects once the run finishes', async () => {
  const { model, upload, inspect, finish, db } = await setup();
  const hold = Promise.withResolvers<void>();
  cleanup.push(() => hold.resolve());
  let waiting = false;
  let l2EdgesBeforeTrim: number | undefined;
  const calls = await model(async (prompt) => {
    if (prompt.includes('Topic 2') && prompt.includes('Task prep-extract')) {
      waiting = true;
      await hold.promise;
      return {
        readingUnits: [],
        objects: Array.from({ length: 800 }, (_, seq) => ({
          objectKey: `incoming${seq}`,
          objectType: 'claim',
          statement: `Incoming ${seq}`,
          importance: seq === 799 ? 5 : 4,
          anchors: [{ physicalPage: 2, quote: sourceText }],
        })),
        edges: [
          {
            source: 'incoming799',
            target: 'incoming798',
            edgeType: 'support',
            evidenceAnchor: { physicalPage: 2, quote: sourceText },
          },
        ],
      };
    }
    if (prompt.includes('Topic 2') && prompt.includes('Task prep-structure'))
      // Chapter 2 extraction is stored now, before the final trim runs.
      l2EdgesBeforeTrim = Number(
        db
          .prepare("SELECT count(*) AS n FROM knowledge_edges WHERE layer='l2'")
          .get()?.n,
      );
    return prepAnswer(prompt);
  });
  const id = await upload(2);
  await vi.waitFor(async () => {
    expect(waiting).toBe(true);
    expect((await inspect(id)).chapters[0]?.chapterPrepState.status).toBe(
      'ready',
    );
  });
  const priorChapter = (await inspect(id)).chapters[0]!.chapterId;
  // The least important object of the committed chapter carries learning history.
  db.prepare(
    "UPDATE knowledge_objects SET status='judged' WHERE chapter_id=? AND chapter_seq=2",
  ).run(priorChapter);
  const judgedId = String(
    db
      .prepare(
        'SELECT id FROM knowledge_objects WHERE chapter_id=? AND chapter_seq=2',
      )
      .get(priorChapter)!.id,
  );
  const questionsCovering = (objectId: string) =>
    Number(
      db
        .prepare(
          `SELECT count(*) AS n FROM questions q WHERE q.book_id=? AND EXISTS (SELECT 1 FROM json_each(q.coverage_object_ids_json) covered WHERE covered.value=?)`,
        )
        .get(id, objectId)?.n,
    );
  expect(questionsCovering(judgedId)).toBeGreaterThan(0);
  hold.resolve();
  const result = await finish(id);
  expect(result.activeL2Denominator).toBe(800);
  // Importance 5: chapter 1 seq 0, chapter 2 seq 799. Importance 4: chapter 1
  // seq 1, chapter 2 seq 0..796. The rest is cut: chapter 2 seq 797 and 798,
  // and the importance 3 object of chapter 1, which keeps its history.
  expect(
    db
      .prepare(
        'SELECT chapter_seq FROM knowledge_objects WHERE chapter_id=? AND is_orphaned=0 ORDER BY chapter_seq',
      )
      .all(priorChapter)
      .map((row) => row.chapter_seq),
  ).toEqual([0, 1]);
  expect(result.chapters[0]?.objectCount).toBe(2);
  expect(result.chapters[0]?.orphanedObjects).toHaveLength(1);
  expect(result.chapters[1]?.objectCount).toBe(798);
  expect(
    db
      .prepare(
        'SELECT count(*) AS n FROM knowledge_objects WHERE book_id=? AND is_orphaned=0',
      )
      .get(id)?.n,
  ).toBe(800);
  expect(
    db
      .prepare('SELECT is_orphaned FROM knowledge_objects WHERE id=?')
      .get(judgedId),
  ).toEqual({ is_orphaned: 1 });
  expect(questionsCovering(judgedId)).toBe(0);
  expect(
    db.prepare('SELECT count(*) AS n FROM questions WHERE book_id=?').get(id)
      ?.n,
  ).toBeGreaterThan(0);
  expect(
    db
      .prepare(
        `SELECT count(*) AS n FROM questions q WHERE q.book_id=? AND EXISTS (SELECT 1 FROM json_each(q.coverage_object_ids_json) covered
        LEFT JOIN knowledge_objects ko ON ko.id=covered.value WHERE ko.id IS NULL OR ko.is_orphaned=1)`,
      )
      .get(id)?.n,
  ).toBe(0);
  // Before trimming, both chapters' extraction edges exist: chapter 1's
  // o0 -> o1 and chapter 2's incoming799 -> incoming798. Only chapter 1's
  // survives because incoming798 is dropped.
  expect(l2EdgesBeforeTrim).toBe(2);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM knowledge_edges WHERE book_id=? AND layer='l2'",
      )
      .get(id)?.n,
  ).toBe(1);
  expect(
    db
      .prepare(
        `SELECT count(*) AS n FROM knowledge_edges e
        WHERE e.book_id=? AND e.layer='l2' AND (
          NOT EXISTS (SELECT 1 FROM knowledge_objects ko WHERE ko.id=e.source_id)
          OR NOT EXISTS (SELECT 1 FROM knowledge_objects ko WHERE ko.id=e.target_id)
          OR EXISTS (SELECT 1 FROM knowledge_objects ko WHERE ko.id IN (e.source_id,e.target_id) AND ko.is_orphaned=1)
        )`,
      )
      .get(id)?.n,
  ).toBe(0);
  expect(
    calls.some(
      (prompt) =>
        prompt.includes('Topic 2') && prompt.includes('Task prep-structure'),
    ),
  ).toBe(true);
});

it('trims globally on a single-chapter rerun and refreshes the locked denominator', async () => {
  const { model, upload, request, finish, inspect, db } = await setup();
  let rerunning = false;
  const calls = await model((prompt) => {
    if (prompt.includes('Topic 2') && prompt.includes('Task prep-extract'))
      return {
        readingUnits: [],
        objects: Array.from({ length: 797 }, (_, seq) => ({
          objectKey: `incoming${seq}`,
          objectType: 'claim',
          statement: `Incoming ${seq}`,
          importance: 4,
          anchors: [{ physicalPage: 2, quote: sourceText }],
        })),
        edges: [
          {
            source: 'incoming0',
            target: 'incoming796',
            edgeType: 'support',
            evidenceAnchor: { physicalPage: 2, quote: sourceText },
          },
        ],
      };
    if (
      rerunning &&
      prompt.includes('Topic 1') &&
      prompt.includes('Task prep-extract')
    )
      return {
        readingUnits: [],
        objects: Array.from({ length: 5 }, (_, seq) => ({
          objectKey: `higher${seq}`,
          objectType: 'claim',
          statement: `Higher ${seq}`,
          importance: 5,
          anchors: [{ physicalPage: 1, quote: sourceText }],
        })),
        edges: [
          {
            source: 'higher0',
            target: 'higher1',
            edgeType: 'support',
            evidenceAnchor: { physicalPage: 1, quote: sourceText },
          },
        ],
      };
    return prepAnswer(prompt);
  });
  const id = await upload(2);
  const first = await finish(id);
  expect(first).toMatchObject({
    prepStatus: 'completed',
    prepDenominatorLocked: false,
    activeL2Denominator: 800,
  });
  expect(
    db.prepare('SELECT active_l2_denominator FROM books WHERE id=?').get(id),
  ).toEqual({ active_l2_denominator: 800 });
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM knowledge_edges WHERE book_id=? AND layer='l2'",
      )
      .get(id)?.n,
  ).toBe(2);
  const preparedChapters = (await inspect(id)).chapters;
  const firstChapter = preparedChapters[0]!.chapterId;
  const secondChapter = preparedChapters[1]!.chapterId;
  const judgedId = String(
    db
      .prepare(
        'SELECT id FROM knowledge_objects WHERE chapter_id=? AND chapter_seq=796',
      )
      .get(secondChapter)!.id,
  );
  const droppedId = String(
    db
      .prepare(
        'SELECT id FROM knowledge_objects WHERE chapter_id=? AND chapter_seq=795',
      )
      .get(secondChapter)!.id,
  );
  db.prepare("UPDATE knowledge_objects SET status='judged' WHERE id=?").run(
    judgedId,
  );
  const questionsCovering = (objectId: string) =>
    Number(
      db
        .prepare(
          `SELECT count(*) AS n FROM questions q WHERE q.book_id=? AND EXISTS (SELECT 1 FROM json_each(q.coverage_object_ids_json) covered WHERE covered.value=?)`,
        )
        .get(id, objectId)?.n,
    );
  expect(questionsCovering(judgedId)).toBeGreaterThan(0);
  expect(questionsCovering(droppedId)).toBeGreaterThan(0);
  const countCalls = calls.length;
  rerunning = true;
  expect(
    (
      await request(
        `/v1/books/${id}/chapters/${firstChapter}/prep/rerun`,
        'POST',
        { strategy: 'clear_history' },
      )
    ).status,
  ).toBe(202);
  const result = await finish(id);
  expect(calls.length).toBeGreaterThan(countCalls);
  expect(
    calls.slice(countCalls).every((prompt) => prompt.includes('Topic 1')),
  ).toBe(true);
  // D75: enforceL2Budget atomically resyncs affected chapters whose questions were deleted to partial_available.
  expect(result).toMatchObject({
    prepStatus: 'partial',
    prepDenominatorLocked: false,
    activeL2Denominator: 800,
  });
  expect(
    db.prepare('SELECT active_l2_denominator FROM books WHERE id=?').get(id),
  ).toEqual({ active_l2_denominator: 800 });
  expect(
    db
      .prepare(
        'SELECT chapter_seq,importance FROM knowledge_objects WHERE chapter_id=? AND is_orphaned=0 ORDER BY chapter_seq',
      )
      .all(firstChapter),
  ).toEqual(
    Array.from({ length: 5 }, (_, seq) => ({
      chapter_seq: seq,
      importance: 5,
    })),
  );
  expect(
    db
      .prepare(
        'SELECT chapter_seq FROM knowledge_objects WHERE chapter_id=? AND is_orphaned=0 ORDER BY chapter_seq',
      )
      .all(secondChapter)
      .map((row) => row.chapter_seq),
  ).toEqual(Array.from({ length: 795 }, (_, seq) => seq));
  expect(
    db
      .prepare(
        'SELECT count(*) AS n FROM knowledge_objects WHERE book_id=? AND is_orphaned=0',
      )
      .get(id)?.n,
  ).toBe(800);
  expect(
    db
      .prepare('SELECT is_orphaned,status FROM knowledge_objects WHERE id=?')
      .get(judgedId),
  ).toEqual({ is_orphaned: 1, status: 'judged' });
  expect(
    db
      .prepare('SELECT count(*) AS n FROM knowledge_objects WHERE id=?')
      .get(droppedId)?.n,
  ).toBe(0);
  expect(questionsCovering(judgedId)).toBe(0);
  expect(questionsCovering(droppedId)).toBe(0);
  expect(
    db.prepare('SELECT count(*) AS n FROM questions WHERE book_id=?').get(id)
      ?.n,
  ).toBeGreaterThan(0);
  expect(
    db
      .prepare(
        `SELECT count(*) AS n FROM questions q WHERE q.book_id=? AND EXISTS (SELECT 1 FROM json_each(q.coverage_object_ids_json) covered
        LEFT JOIN knowledge_objects ko ON ko.id=covered.value WHERE ko.id IS NULL OR ko.is_orphaned=1)`,
      )
      .get(id)?.n,
  ).toBe(0);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM knowledge_edges WHERE book_id=? AND layer='l2'",
      )
      .get(id)?.n,
  ).toBe(1);
  expect(
    db
      .prepare(
        `SELECT count(*) AS n FROM knowledge_edges e
        WHERE e.book_id=? AND e.layer='l2' AND (
          NOT EXISTS (SELECT 1 FROM knowledge_objects ko WHERE ko.id=e.source_id)
          OR NOT EXISTS (SELECT 1 FROM knowledge_objects ko WHERE ko.id=e.target_id)
          OR EXISTS (SELECT 1 FROM knowledge_objects ko WHERE ko.id IN (e.source_id,e.target_id) AND ko.is_orphaned=1)
        )`,
      )
      .get(id)?.n,
  ).toBe(0);
});

it('gives every chapter the same cluster budget regardless of existing clusters', async () => {
  const { model, upload, request, finish, db, server } = await setup();
  const id = await upload(
    2,
    'readingMode=reflective&allowOutboundContent=true',
  );
  const chapter = server.getBookService()!.getBookChapters(id)[0]!;
  for (let index = 0; index < 80; index++)
    db.prepare(
      `INSERT INTO argument_clusters(id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,created_at,updated_at) VALUES(?,?,?,?,?,'[]','[]','[]','[]','now','now')`,
    ).run(`existing${index}`, id, chapter.id, index, `Existing ${index}`);
  const seeded = db
    .prepare(
      "SELECT * FROM argument_clusters WHERE id LIKE 'existing%' ORDER BY id",
    )
    .all();
  const calls = await model();
  await request(`/v1/books/${id}`, 'PATCH', { readingMode: 'cognitive' });
  const result = await finish(id);
  // D75: seeded 80 clusters have no cluster_checkpoint questions, so actual chapter counts report partial_available (usable < total).
  expect(result.prepStatus).toBe('partial');
  expect(calls.some((prompt) => prompt.includes('repairFailures'))).toBe(false);
  const structurePrompts = calls.filter((prompt) =>
    prompt.includes('Task prep-structure'),
  );
  expect(structurePrompts).toHaveLength(2);
  expect(
    structurePrompts.every((prompt) =>
      prompt.includes('"remainingClusterBudget":40'),
    ),
  ).toBe(true);
  expect(
    db.prepare('SELECT count(*) AS n FROM argument_clusters').get()?.n,
  ).toBe(82);
  expect(
    server
      .getBookService()!
      .getBookChapters(id)
      .map(
        (item) =>
          db
            .prepare(
              'SELECT count(*) AS n FROM argument_clusters WHERE chapter_id=?',
            )
            .get(item.id)?.n,
      ),
  ).toEqual([81, 1]);
  expect(
    db
      .prepare(
        "SELECT * FROM argument_clusters WHERE id LIKE 'existing%' ORDER BY id",
      )
      .all(),
  ).toEqual(seeded);
});

it('caps new clusters at the equal share of a many-chapter book', async () => {
  const { model, upload, finish, db } = await setup();
  const calls = await model((prompt) => {
    const answer = prepAnswer(prompt);
    if (prompt.includes('Task prep-structure') && answer.clusters) {
      const template = answer.clusters[0]!;
      return {
        ...answer,
        clusters: Array.from({ length: 8 }, (_, seq) => ({
          ...template,
          clusterKey: `c${seq}`,
          claim: `Claim ${seq}`,
          importance: seq === 7 ? 5 : 3,
        })),
      };
    }
    if (prompt.includes('Task prep-questions') && answer.questions) {
      const checkpoint = answer.questions.find(
        (question) => question.questionType === 'cluster_checkpoint',
      )!;
      return {
        ...answer,
        questions: [
          ...answer.questions.filter(
            (question) => question.questionType !== 'cluster_checkpoint',
          ),
          ...Array.from({ length: 8 }, (_, seq) => ({
            ...checkpoint,
            questionKey: `check${seq}`,
            clusterKey: `c${seq}`,
          })),
        ],
      };
    }
    return answer;
  });
  expect((await finish(await upload(27))).prepStatus).toBe('completed');
  const structurePrompts = calls.filter((prompt) =>
    prompt.includes('Task prep-structure'),
  );
  expect(structurePrompts).toHaveLength(27);
  expect(
    structurePrompts.every((prompt) =>
      prompt.includes('"remainingClusterBudget":2'),
    ),
  ).toBe(true);
  expect(
    db.prepare('SELECT count(*) AS n FROM argument_clusters').get()?.n,
  ).toBe(54);
  expect(
    db
      .prepare(
        'SELECT count(*) AS n FROM (SELECT chapter_id FROM argument_clusters GROUP BY chapter_id HAVING count(*)=2)',
      )
      .get()?.n,
  ).toBe(27);
});

it('caps new cluster checkpoints at six per chapter', async () => {
  const { model, upload, finish, db } = await setup();
  const calls = await model((prompt) => {
    const answer = prepAnswer(prompt);
    if (prompt.includes('Task prep-structure') && answer.clusters) {
      const template = answer.clusters[0]!;
      return {
        ...answer,
        clusters: Array.from({ length: 8 }, (_, seq) => ({
          ...template,
          clusterKey: `c${seq}`,
          claim: `Claim ${seq}`,
          importance: seq === 7 ? 5 : 3,
        })),
      };
    }
    if (prompt.includes('Task prep-questions') && answer.questions) {
      const checkpoint = answer.questions.find(
        (question) => question.questionType === 'cluster_checkpoint',
      )!;
      return {
        ...answer,
        questions: [
          ...answer.questions.filter(
            (question) => question.questionType !== 'cluster_checkpoint',
          ),
          ...Array.from({ length: 8 }, (_, seq) => ({
            ...checkpoint,
            questionKey: `check${seq}`,
            clusterKey: `c${seq}`,
          })),
        ],
      };
    }
    return answer;
  });
  expect((await finish(await upload())).prepStatus).toBe('completed');
  expect(calls).toHaveLength(5);
  expect(
    db.prepare('SELECT count(*) AS n FROM argument_clusters').get()?.n,
  ).toBe(6);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE question_type='cluster_checkpoint'",
      )
      .get()?.n,
  ).toBe(6);
  expect(
    db
      .prepare(
        'SELECT claim FROM argument_clusters ORDER BY importance DESC LIMIT 1',
      )
      .get()?.claim,
  ).toBe('Claim 7');
});

it('leaves the denominator unlocked on a forced pipeline failure', async () => {
  const { model, upload, request, finish, db } = await setup();
  const calls = await model();
  const id = await upload(
    1,
    'readingMode=reflective&allowOutboundContent=true',
  );
  db.exec(
    `CREATE TRIGGER fail_prep_progress BEFORE UPDATE OF processed_pages ON async_jobs WHEN NEW.job_type='prep' AND NEW.status='running' AND NEW.processed_pages=NEW.total_pages BEGIN SELECT RAISE(ABORT, 'Forced pipeline failure'); END;`,
  );
  await request(`/v1/books/${id}`, 'PATCH', { readingMode: 'cognitive' });
  expect(await finish(id)).toMatchObject({
    prepStatus: 'failed',
    prepDenominatorLocked: false,
    latestPrepJob: { status: 'failed' },
    activeL2Denominator: 3,
    chapters: [{ chapterPrepState: { status: 'ready' } }],
  });
  expect(calls.some((prompt) => prompt.includes('Task prep-extract'))).toBe(
    true,
  );
});

it('validates malformed metadata before looking up a missing book', async () => {
  const { request } = await setup();
  expect(
    (await request('/v1/books/missing', 'PATCH', { readingMode: 123 })).status,
  ).toBe(400);
});

it('settles aborted waiting extraction work while another task retains its slot', async () => {
  const { db } = await setup();
  db.exec('UPDATE runtime_settings SET prep_max_parallel=1');
  const queue = createExtractionQueue(db);
  const hold = Promise.withResolvers<void>();
  const controller = new AbortController();
  let active = false;
  let waitingStarted = false;
  let waitingSettled = false;
  const occupied = queue.schedule(async () => {
    active = true;
    await hold.promise;
  }, new AbortController().signal);
  const waiting = queue
    .schedule(async () => {
      waitingStarted = true;
    }, controller.signal)
    .then(() => {
      waitingSettled = true;
    });
  try {
    expect(active).toBe(true);
    expect(waitingSettled).toBe(false);
    controller.abort();
    await vi.waitFor(() => expect(waitingSettled).toBe(true));
    expect(waitingStarted).toBe(false);
  } finally {
    hold.resolve();
    await Promise.all([occupied, waiting]);
  }
  let nextStarted = false;
  await queue.schedule(async () => {
    nextStarted = true;
  }, new AbortController().signal);
  expect(nextStarted).toBe(true);
  expect(waitingStarted).toBe(false);
});

it('keeps chapter one Stage 2 moving while eight extraction workers occupy the gateway', async () => {
  const { model, upload, request, inspect, finish } = await setup();
  const hold = Promise.withResolvers<void>();
  const allStarted = Promise.withResolvers<void>();
  cleanup.push(() => hold.resolve());
  let extractions = 0;
  const calls = await model(async (prompt) => {
    if (prompt.includes('Task prep-extract')) {
      extractions++;
      if (extractions === 8) allStarted.resolve();
      if (prompt.includes('Chapter: Topic 1\n')) await allStarted.promise;
      else await hold.promise;
    }
    return prepAnswer(prompt);
  });
  expect(
    (await request('/v1/settings/cognitive', 'PATCH', { prepMaxParallel: 8 }))
      .status,
  ).toBe(200);
  const id = await upload(9);
  try {
    await vi.waitFor(
      async () => {
        expect(extractions).toBe(9);
        expect((await inspect(id)).chapters[0]?.chapterPrepState.status).toBe(
          'ready',
        );
      },
      { timeout: 5000 },
    );
    expect(calls.some((prompt) => prompt.includes('Task prep-qc'))).toBe(true);
    expect(
      (await inspect(id)).chapters
        .slice(1)
        .every((chapter) => chapter.chapterPrepState.status === 'extracting'),
    ).toBe(true);
  } finally {
    hold.resolve();
  }
  expect((await finish(id)).prepStatus).toBe('completed');
});

it('allows OCR submission and retry while prep is active', async () => {
  const { model, upload, request, inspect, events, finish } = await setup();
  const hold = Promise.withResolvers<void>();
  cleanup.push(() => hold.resolve());
  const calls = await model(async (prompt) => {
    await hold.promise;
    return prepAnswer(prompt);
  });
  const stub = await startPaddleOcrStubServer({
    onSubmit: () => ({
      submitStatusCode: 500,
      submitBody: { error: 'OCR unavailable' },
    }),
  });
  cleanup.push(() => stub.close());
  const id = await upload(2, undefined, [1]);
  expect(
    (
      await request('/v1/ocr/settings', 'PUT', {
        enabled: true,
        model: 'PP-OCRv6',
        baseUrl: stub.baseUrl,
        apiKey: 'local-prep-ocr-test-key',
        dpi: 150,
        pollIntervalMs: 20,
        timeoutMs: 5000,
      })
    ).status,
  ).toBe(200);
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  expect((await inspect(id)).chapters[0]?.chapterPrepState.status).toBe(
    'needs_ocr',
  );
  const submitted = await request(`/v1/books/${id}/ocr`, 'POST', {
    pages: [1],
  });
  expect(submitted.status).toBe(202);
  const { job } = (await submitted.json()) as JobResponse;
  expect(await events(job.id)).toContain('failed');
  expect(stub.submissions.length).toBeGreaterThan(0);
  expect((await inspect(id)).latestPrepJob?.status).toBe('running');
  expect((await request(`/v1/jobs/${job.id}/retry`, 'POST')).status).toBe(200);
  expect(await events(job.id)).toContain('failed');
  expect(stub.submissions.length).toBeGreaterThan(1);
  hold.resolve();
  expect((await finish(id)).prepStatus).toBe('partial');
});

it.each([2, 3])('applies the isolated-object rule to %i L2s', async (count) => {
  const { model, upload, finish, db } = await setup();
  const calls = await model((prompt) => {
    const answer = prepAnswer(prompt);
    if (
      prompt.includes('Task prep-extract') &&
      'objects' in answer &&
      answer.objects
    )
      return { ...answer, objects: answer.objects.slice(0, count) };
    if (
      prompt.includes('Task prep-structure') &&
      'clusters' in answer &&
      answer.clusters
    )
      return { ...answer, clusters: [] };
    if (
      prompt.includes('Task prep-questions') &&
      'questions' in answer &&
      answer.questions
    ) {
      const variants = answer.questions.filter(
        (question) => question.questionType === 'variant',
      );
      const singles = variants.map((question) => ({
        ...question,
        questionType: 'single_checkpoint',
        questionKey: `single${question.questionKey}`,
      }));
      return {
        ...answer,
        questions: [...answer.questions, ...singles],
      };
    }
    return answer;
  });
  const result = await finish(await upload());
  expect(calls).toHaveLength(5);
  expect(result.prepStatus).toBe('completed');
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE question_type='single_checkpoint'",
      )
      .get()?.n,
  ).toBe(count === 2 ? 0 : 2);
});

it('accepts an empty extraction and keeps the chapter ready without questions', async () => {
  const { model, upload, finish, db } = await setup();
  const calls = await model((prompt) => {
    if (prompt.includes('Task prep-extract'))
      return { readingUnits: [], objects: [], edges: [] };
    if (prompt.includes('Task prep-structure'))
      return { clusters: [], edges: [] };
    if (prompt.includes('Task prep-questions')) return { questions: [] };
    return prepAnswer(prompt);
  });
  const result = await finish(await upload());
  expect(result.prepStatus).toBe('completed');
  expect(result.chapters[0]).toMatchObject({
    objectCount: 0,
    clusterCount: 0,
    questionCount: 0,
    chapterPrepState: {
      status: 'ready',
      totalClusters: 0,
      usableClusters: 0,
    },
  });
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-qc')),
  ).toHaveLength(0);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE question_type='single_checkpoint'",
      )
      .get()?.n,
  ).toBe(0);
});

it('discards extracted objects with importance 1', async () => {
  const { model, upload, finish, db } = await setup();
  await model((prompt) => {
    const answer = prepAnswer(prompt);
    if (
      prompt.includes('Task prep-extract') &&
      'objects' in answer &&
      answer.objects
    )
      return {
        ...answer,
        objects: [
          ...answer.objects,
          {
            objectKey: 'kept',
            objectType: 'concept',
            statement: '保底细节',
            importance: 2,
            anchors: [{ physicalPage: 1, quote: sourceText }],
          },
          {
            objectKey: 'marginal',
            objectType: 'concept',
            statement: '边缘信息',
            importance: 1,
            anchors: [{ physicalPage: 1, quote: sourceText }],
          },
        ],
      };
    return answer;
  });
  const result = await finish(await upload());
  expect(result.prepStatus).toBe('completed');
  const statements = db
    .prepare('SELECT statement FROM knowledge_objects ORDER BY statement')
    .all()
    .map((row) => row.statement);
  expect(statements).not.toContain('边缘信息');
  expect(statements).toContain('保底细节');
  expect(result.chapters[0]?.objectCount).toBe(4);
  expect(
    db.prepare('SELECT total_objects FROM chapter_prep_states').get(),
  ).toEqual({ total_objects: 4 });
});

it('rejects argument clusters with more than six child objects without truncating', async () => {
  const { model, upload, finish, db } = await setup();
  const calls = await model((prompt) => {
    if (prompt.includes('Task prep-extract'))
      return {
        readingUnits: [],
        edges: [],
        objects: Array.from({ length: 8 }, (_, index) => ({
          objectKey: `o${index}`,
          objectType: 'concept',
          statement: `要点${index}`,
          importance: 4,
          anchors: [{ physicalPage: 1, quote: sourceText }],
        })),
      };
    if (prompt.includes('Task prep-structure')) {
      const input = JSON.parse(
        prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
      ) as { objects: { objectId: string }[] };
      const ids = input.objects.map((object) => object.objectId);
      const anchor = { physicalPage: 1, quote: sourceText };
      return {
        clusters: [
          {
            clusterKey: 'valid',
            claim: '有效论点。',
            importance: 5,
            childObjectIds: ids.slice(0, 3),
            unitIds: [],
            anchors: [anchor],
          },
          {
            clusterKey: 'tooBig',
            claim: '过多子点论点。',
            importance: 5,
            childObjectIds: ids.slice(0, 7),
            unitIds: [],
            anchors: [anchor],
          },
        ],
        edges: [],
      };
    }
    return prepAnswer(prompt);
  });
  const result = await finish(await upload());
  expect(result.prepStatus).toBe('completed');
  expect(
    db
      .prepare('SELECT claim, child_object_ids_json FROM argument_clusters')
      .all(),
  ).toEqual([
    {
      claim: '有效论点。',
      child_object_ids_json: expect.any(String),
    },
  ]);
  const stored = db
    .prepare('SELECT child_object_ids_json FROM argument_clusters')
    .get();
  expect(JSON.parse(String(stored?.child_object_ids_json))).toHaveLength(3);
  expect(result.chapters[0]?.chapterPrepState).toMatchObject({
    status: 'ready',
    totalClusters: 1,
    usableClusters: 1,
  });
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-structure')),
  ).toHaveLength(1);
});

it('does not require a single checkpoint for fewer than three objects', async () => {
  const { model, upload, finish, db } = await setup();
  const calls = await model((prompt) => {
    const answer = prepAnswer(prompt);
    if (
      prompt.includes('Task prep-extract') &&
      'objects' in answer &&
      answer.objects
    )
      return {
        ...answer,
        objects: answer.objects.slice(0, 2).map((object) => ({
          ...object,
          importance: 4,
          anchors: [{ physicalPage: 1, quote: sourceText }],
        })),
      };
    if (
      prompt.includes('Task prep-structure') &&
      'clusters' in answer &&
      answer.clusters
    )
      return { ...answer, clusters: [], edges: [] };
    if (
      prompt.includes('Task prep-questions') &&
      'questions' in answer &&
      answer.questions
    )
      return {
        ...answer,
        questions: answer.questions.filter(
          (question) => question.questionType !== 'single_checkpoint',
        ),
      };
    return answer;
  });
  const result = await finish(await upload());
  expect(result.prepStatus).toBe('completed');
  expect(result.chapters[0]?.objectCount).toBe(2);
  expect(result.chapters[0]?.chapterPrepState).toMatchObject({
    status: 'ready',
    totalClusters: 0,
    usableClusters: 0,
  });
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE question_type='single_checkpoint'",
      )
      .get()?.n,
  ).toBe(0);
  expect(
    calls.filter((prompt) => prompt.includes('Task prep-questions')),
  ).toHaveLength(1);
});

it('records prompt version v3 on chapter prep states and prompts', async () => {
  const { model, upload, finish, db } = await setup();
  const calls = await model();
  const result = await finish(await upload());
  expect(result.prepStatus).toBe('completed');
  expect(
    db.prepare('SELECT DISTINCT prompt_version FROM chapter_prep_states').all(),
  ).toEqual([{ prompt_version: 'v3' }]);
  expect(calls.every((prompt) => prompt.includes('本章已归类为正文'))).toBe(
    true,
  );
});

it('disambiguates duplicate normalized outline entries deterministically on reparse', async () => {
  const { server, events } = await setup();
  const books = server.getBookService()!;
  const bytes = buildValidPdfFixture({
    pages: [{ lines: [{ text: sourceText, y: 700 }] }],
    outlines: [
      { title: 'Same title', pageNumber: 1 },
      { title: 'Same  title', pageNumber: 1 },
    ],
  });
  const {
    result: { book, job },
  } = await books.uploadBook({ filename: 'duplicate.pdf', bytes });
  await events(job!.id);
  const ids = () => books.getBookChapters(book.id).map((chapter) => chapter.id);
  const first = ids();
  expect(new Set(first).size).toBe(2);
  await events(server.getParseJobQueue()!.enqueueParseJob(book.id).id);
  expect(ids()).toEqual(first);
});

it('repairs non-textAnswerable questions via HTTP prep, soft-retains borderline rewrites, and drops hard failures', async () => {
  const { model, upload, request, finish, db } = await setup();
  const drawingStem = '请画一张演化流程图并列出五个要素。';
  const cleanRewrite = '主动回忆为什么比单纯重读更能记住东西？';
  const borderlineRewrite = '请结合练习过程说明主动回忆与记忆巩固的关系。';
  let topic1QcCalls = 0;
  const calls = await model((prompt) => {
    const answer = prepAnswer(prompt);
    if (prompt.includes('Task prep-questions') && answer.questions) {
      const check = answer.questions.find(
        (question) => question.questionKey === 'check',
      );
      if (check) {
        if (!prompt.includes('repairFailures')) check.stem = drawingStem;
        else if (prompt.includes('Topic 1')) check.stem = cleanRewrite;
        else if (prompt.includes('Topic 2')) check.stem = borderlineRewrite;
      }
    }
    if (prompt.includes('Task prep-qc') && answer.verdicts) {
      const check = answer.verdicts.find(
        (verdict) => verdict.questionKey === 'check',
      );
      if (check) {
        if (prompt.includes('Topic 1')) {
          topic1QcCalls++;
          if (topic1QcCalls === 1) {
            check.textAnswerable = false;
            check.reason = 'Requires drawing a flowchart.';
          }
        } else if (prompt.includes('Topic 2')) {
          check.textAnswerable = false;
          check.reason = 'Still borderline multi-part phrasing.';
        } else if (prompt.includes('Topic 3')) {
          check.textAnswerable = false;
          check.answerableFromBook = false;
          check.reason = 'Requires drawing and unsupported external facts.';
        }
      }
    }
    return answer;
  });
  const id = await upload(3);
  const result = await finish(id);
  const repairPrompts = calls.filter((prompt) =>
    prompt.includes('repairFailures'),
  );
  // 3 textAnswerable=false repairs + 1 fallback single_checkpoint request when Topic 3 ends with 0 qualified cluster checkpoints.
  expect(repairPrompts).toHaveLength(4);
  for (const repairPrompt of repairPrompts.slice(0, 3))
    expect(repairPrompt).toContain('textAnswerable=false');
  expect(repairPrompts[3]).toContain('single_checkpoint');
  expect(
    result.chapters.map((chapter) => chapter.chapterPrepState?.status),
  ).toEqual(['ready', 'ready', 'partial_available']);
  expect(
    result.chapters.map((chapter) => chapter.chapterPrepState?.usableClusters),
  ).toEqual([1, 1, 0]);
  const chapterStems = await Promise.all(
    result.chapters.map(async (chapter) => {
      const response = await request(
        `/v1/books/${id}/chapters/${chapter.chapterId}/checkpoints`,
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        checkpoints: { stem: string }[];
      };
      return body.checkpoints.map((item) => item.stem);
    }),
  );
  // D75: Topic 3 has 0 qualified cluster_checkpoints, so the checkpoints endpoint surfaces its 2 fallback single_checkpoints.
  expect(chapterStems).toEqual([
    [cleanRewrite],
    [borderlineRewrite],
    ['怎样改善记忆？', '怎样改善记忆？'],
  ]);
  const storedCheckpoints = db
    .prepare(
      `SELECT ch.chapter_index AS chapterIndex, q.stem
       FROM questions q
       JOIN book_chapters ch ON ch.id = q.chapter_id
       WHERE q.book_id = ? AND q.question_type = 'cluster_checkpoint'
       ORDER BY ch.chapter_index`,
    )
    .all(id);
  expect(storedCheckpoints).toEqual([
    { chapterIndex: 0, stem: cleanRewrite },
    { chapterIndex: 1, stem: borderlineRewrite },
  ]);
  // D75: Topic 3's cluster persists even though its checkpoint question failed hard QC.
  expect(
    db
      .prepare('SELECT count(*) AS n FROM argument_clusters WHERE book_id=?')
      .get(id)?.n,
  ).toBe(3);
});

it('supports stage2_only rerun (202), rejects invalid strategies (400), and rejects chapters without extracted knowledge (409)', async () => {
  const { model, upload, request, finish, db } = await setup();
  const calls = await model();
  const id = await upload(1, undefined, [1]);
  await finish(id);
  const base = `/v1/books/${id}`;

  // 400 on invalid strategy with updated error text
  const invalidRes = await request(`${base}/prep/rerun`, 'POST', {
    strategy: 'bogus',
  });
  expect(invalidRes.status).toBe(400);
  expect(await invalidRes.json()).toMatchObject({
    error: {
      code: 'VALIDATION_ERROR',
      message:
        'Expected strategy: keep_history, clear_history, questions_only or stage2_only.',
    },
  });

  // 409 when chapter has no extracted reading_units / knowledge_objects
  const info = await finish(id);
  const chapterId = info.chapters[0]!.chapterId;
  const rejectedRes = await request(
    `${base}/chapters/${chapterId}/prep/rerun`,
    'POST',
    { strategy: 'stage2_only' },
  );
  expect(rejectedRes.status).toBe(409);
  expect(await rejectedRes.json()).toMatchObject({
    error: {
      code: 'SUBMISSION_CONFLICT',
      message:
        '该章节尚无已提取的知识点，无法只重跑结构与出题；请先完成整章备课或选择其他重跑方式。',
    },
  });

  // Seed extracted units + knowledge objects (without prepared_at or clusters/questions)
  const book2 = await upload(1);
  const finished2 = await finish(book2);
  const ch2 = finished2.chapters[0]!.chapterId;
  db.prepare('DELETE FROM questions WHERE chapter_id=?').run(ch2);
  db.prepare('DELETE FROM argument_clusters WHERE chapter_id=?').run(ch2);
  db.prepare(
    "UPDATE chapter_prep_states SET status='partial_available', prepared_at=NULL, total_clusters=0, usable_clusters=0 WHERE chapter_id=?",
  ).run(ch2);
  const before = calls.length;
  const accepted = await request(
    `/v1/books/${book2}/chapters/${ch2}/prep/rerun`,
    'POST',
    { strategy: 'stage2_only' },
  );
  expect(accepted.status).toBe(202);
  const recovered = await finish(book2);
  expect(recovered.latestPrepJob?.status).toBe('succeeded');
  expect(recovered.chapters[0]?.chapterPrepState).toMatchObject({
    status: 'ready',
    totalClusters: 1,
    usableClusters: 1,
  });
  const rerunCalls = calls.slice(before);
  expect(
    rerunCalls.some((prompt) => prompt.includes('Task prep-extract')),
  ).toBe(false);
  expect(
    rerunCalls.filter((prompt) => prompt.includes('Task prep-structure')),
  ).toHaveLength(1);
  expect(
    rerunCalls.filter((prompt) => prompt.includes('Task prep-questions')),
  ).toHaveLength(1);
  expect(
    rerunCalls.filter((prompt) => prompt.includes('Task prep-qc')),
  ).toHaveLength(1);
});

it('returns archived legacy checkpoint threads read-only in learning records ordered by chapter and sequence', async () => {
  const { db, upload, request, finish, model } = await setup();
  await model();
  const bookId = await upload(
    2,
    'readingMode=cognitive&prepStrategy=full_book&allowOutboundContent=true',
  );
  await finish(bookId);
  const chapters = db
    .prepare(
      'SELECT id,title FROM book_chapters WHERE book_id=? ORDER BY chapter_index ASC',
    )
    .all(bookId) as Array<{ id: string; title: string }>;
  expect(chapters).toHaveLength(2);
  const firstChapter = chapters[0]!;
  const secondChapter = chapters[1]!;
  const question = db
    .prepare(
      'SELECT id,stem FROM questions WHERE book_id=? AND chapter_id=? LIMIT 1',
    )
    .get(bookId, firstChapter.id) as { id: string; stem: string };
  const secondQuestion = db
    .prepare(
      'SELECT id,stem FROM questions WHERE book_id=? AND chapter_id=? LIMIT 1',
    )
    .get(bookId, secondChapter.id) as { id: string; stem: string };
  const insertThread = db.prepare(
    `INSERT INTO checkpoint_threads (id,book_id,chapter_id,question_id,seq,title,is_confirmed,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  // Insert the later chapter first and with a smaller seq than the earlier
  // chapter's threads so the response order can only come from
  // chapter_index ASC, seq ASC (not insertion order or seq alone).
  insertThread.run(
    'legacy-thread-3',
    bookId,
    secondChapter.id,
    'legacy-question-missing',
    1,
    '旧版回顾 · 第二章第一次',
    0,
    '2026-12-03T00:00:00.000Z',
    '2026-12-03T00:00:00.000Z',
  );
  insertThread.run(
    'legacy-thread-4',
    bookId,
    secondChapter.id,
    secondQuestion.id,
    2,
    '旧版回顾 · 第二章第二次',
    1,
    '2026-12-04T00:00:00.000Z',
    '2026-12-04T00:00:00.000Z',
  );
  insertThread.run(
    'legacy-thread-2',
    bookId,
    firstChapter.id,
    question.id,
    2,
    '旧版回顾 · 第二次',
    0,
    '2026-12-02T00:00:00.000Z',
    '2026-12-02T00:00:00.000Z',
  );
  insertThread.run(
    'legacy-thread-1',
    bookId,
    firstChapter.id,
    question.id,
    1,
    '旧版回顾 · 第一次',
    1,
    '2026-12-01T00:00:00.000Z',
    '2026-12-01T00:00:00.000Z',
  );
  const anchors = JSON.stringify([
    {
      kind: 'quote',
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      startOffset: 0,
      endOffset: 4,
      quote: sourceText.slice(0, 4),
      contextBefore: '',
      contextAfter: '',
    },
  ]);
  const insertMessage = db.prepare(
    `INSERT INTO checkpoint_messages (id,thread_id,book_id,role,intent,content,thought,evidence_anchors_json,created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  // Insert the later message first to prove ordering derives from created_at, not rowid.
  insertMessage.run(
    'legacy-message-2',
    'legacy-thread-1',
    bookId,
    'assistant',
    'grade_feedback',
    '第二段反馈',
    '思考二',
    anchors,
    '2026-12-01T00:00:02.000Z',
  );
  insertMessage.run(
    'legacy-message-1',
    'legacy-thread-1',
    bookId,
    'user',
    'answer',
    '第一段回答',
    null,
    '[]',
    '2026-12-01T00:00:01.000Z',
  );
  const writesBefore = (
    db.prepare('SELECT total_changes() AS n').get() as { n: number }
  ).n;
  const response = await request(`/v1/books/${bookId}/learning-records`);
  expect(response.status).toBe(200);
  const records = (await response.json()) as BookLearningRecordsResponse;
  expect(records.archivedCheckpoints).toHaveLength(4);
  expect(records.archivedCheckpoints.map((thread) => thread.threadId)).toEqual([
    'legacy-thread-1',
    'legacy-thread-2',
    'legacy-thread-3',
    'legacy-thread-4',
  ]);
  expect(records.archivedCheckpoints[0]).toMatchObject({
    threadId: 'legacy-thread-1',
    chapterId: firstChapter.id,
    chapterTitle: firstChapter.title,
    questionId: question.id,
    questionStem: question.stem,
    title: '旧版回顾 · 第一次',
    seq: 1,
    isConfirmed: true,
    messages: [
      {
        messageId: 'legacy-message-1',
        seq: 1,
        role: 'user',
        intent: 'answer',
        content: '第一段回答',
        thought: null,
        evidenceAnchors: [],
      },
      {
        messageId: 'legacy-message-2',
        seq: 2,
        role: 'assistant',
        intent: 'grade_feedback',
        content: '第二段反馈',
        thought: '思考二',
        evidenceAnchors: [{ physicalPage: 1, quote: sourceText.slice(0, 4) }],
      },
    ],
  });
  expect(records.archivedCheckpoints[1]).toMatchObject({
    threadId: 'legacy-thread-2',
    chapterId: firstChapter.id,
    questionStem: question.stem,
    seq: 2,
    isConfirmed: false,
    messages: [],
  });
  expect(records.archivedCheckpoints[2]).toMatchObject({
    threadId: 'legacy-thread-3',
    chapterId: secondChapter.id,
    chapterTitle: secondChapter.title,
    questionId: 'legacy-question-missing',
    questionStem: null,
    title: '旧版回顾 · 第二章第一次',
    seq: 1,
    isConfirmed: false,
    messages: [],
  });
  expect(records.archivedCheckpoints[3]).toMatchObject({
    threadId: 'legacy-thread-4',
    chapterId: secondChapter.id,
    questionId: secondQuestion.id,
    questionStem: secondQuestion.stem,
    seq: 2,
    isConfirmed: true,
    messages: [],
  });
  expect(
    (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n,
  ).toBe(writesBefore);

  db.prepare('DELETE FROM checkpoint_threads WHERE book_id=?').run(bookId);
  const emptyResponse = await request(`/v1/books/${bookId}/learning-records`);
  expect(emptyResponse.status).toBe(200);
  expect(
    ((await emptyResponse.json()) as BookLearningRecordsResponse)
      .archivedCheckpoints,
  ).toEqual([]);
});
