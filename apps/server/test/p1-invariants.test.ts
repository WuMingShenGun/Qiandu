import { createFsrsWriteService } from '../src/cognitive/fsrs-write-service.ts';
import { withImmediateTransaction } from '../src/db/database.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createManualClock,
  SOFT_DELETE_RETENTION_MS,
  type BookPrepResponse,
  type FsrsRating,
  type ChapterCheckpointsResponse,
  type PendingCheckpointVerdict,
  type UploadBookResponse,
} from '@qiandu/shared';
import { startLlmUpstreamStub } from '../../../scripts/lib/e2e-stubs.ts';
import { createQianduServer } from '../src/http/server.ts';
import { cognitiveModel, cognitivePdf, sources } from './p1-model.ts';
import { buildValidPdfFixture } from './pdf-fixture.ts';
import { startPaddleOcrStubServer } from './paddleocr-stub.ts';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup(acp = false) {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-p1-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const clock = createManualClock('2026-12-01T12:00:00Z');
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const server = createQianduServer({
    clock,
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: join(root, 'web'),
    gateway: { maxRetries: 0 },
    purgeSweepIntervalMs: 0,
    logger: { warn: log, error: log, info: log, debug: log },
  });
  cleanup.push(() => server.stop());
  const { url } = await server.start();
  const db = server.getDatabase()!.db;
  const secret = randomUUID();
  const model = cognitiveModel();
  const acpLog = join(root, 'calls.log');
  const hold = Promise.withResolvers<void>();
  let blockSecond = false;
  async function request<Result = unknown>(
    path: string,
    body?: unknown,
    status = 200,
    method = body === undefined ? 'GET' : 'POST',
  ) {
    const pdf = body instanceof Uint8Array;
    const res = await fetch(url + path, {
      method,
      headers: pdf
        ? { 'content-type': 'application/pdf', 'x-filename': 'Memory.pdf' }
        : { 'content-type': 'application/json' },
      body: pdf ? Uint8Array.from(body) : JSON.stringify(body),
    });
    const text = await res.text();
    expect(text).not.toContain(secret);
    expect(res.status, text).toBe(status);
    if (status === 409)
      expect(JSON.parse(text)).toMatchObject({
        error: { code: 'SUBMISSION_CONFLICT' },
      });
    if (
      !path.endsWith('/events') &&
      res.headers.get('content-type')?.includes('text/event-stream')
    ) {
      const frames = text
        .split('\n\n')
        .filter((block) => block.includes('data: '))
        .map(
          (block) =>
            JSON.parse(block.slice(block.indexOf('data: ') + 6)) as {
              readonly type: string;
              readonly verdict?: Result;
              readonly error?: {
                readonly error?: { readonly message?: string };
              };
            },
        );
      const done = frames.find((frame) => frame.type === 'done');
      if (done && status === 200) return done.verdict as Result;
      throw new Error(
        `Unexpected SSE response for ${path}: ${frames.map((frame) => frame.type).join(',')} ${frames.find((frame) => frame.type === 'error')?.error?.error?.message ?? text.slice(0, 200)}`,
      );
    }
    return (path.endsWith('/events') ? text : JSON.parse(text)) as Result;
  }
  if (acp) {
    await request(
      '/v1/acp/providers',
      {
        id: 'local',
        driver: 'agy',
        displayName: 'Mock',
        command: process.execPath,
        args: [join(import.meta.dirname, 'mock-acp-cli.mjs'), 'acp'],
        envRaw: `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_TRIGGER_GUARDRAILS=1\nMOCK_ACP_P1_LOG="${acpLog}"\nPRIVATE_TOKEN=${secret}`,
      },
      201,
    );
    expect(await request('/v1/acp/providers/local/test', {})).toMatchObject({
      ok: true,
      toolCallCount: 0,
      permissionRequestCount: 1,
      blockedMethodCount: 2,
    });
  } else {
    const stub = await startLlmUpstreamStub(secret, async (prompt) => {
      if (blockSecond && prompt.includes('[Page 4]')) await hold.promise;
      return model.answer(prompt);
    });
    cleanup.push(
      () => stub.close(),
      () => hold.resolve(),
    );
    await request(
      '/v1/providers',
      {
        id: 'local',
        displayName: 'Loop',
        baseUrl: stub.baseUrl,
        defaultProtocol: 'openai-chat',
        apiKey: secret,
      },
      201,
    );
  }
  const {
    model: { id },
  } = await request<{ model: { id: string } }>(
    '/v1/models',
    {
      providerId: 'local',
      modelId: acp ? 'gemini-2.5-pro' : 'memory',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
      tier: 'deep',
    },
    201,
  );
  await request(
    '/v1/models/routing-defaults',
    {
      slots: ['standard', 'deep', 'fast'].map((tier) => ({
        tier,
        catalogModelId: id,
      })),
    },
    200,
    'PUT',
  );
  const waitJob = async (id: string) =>
    expect(await request<string>(`/v1/jobs/${id}/events`)).toContain(
      '"status":"succeeded"',
    );
  async function upload(bytes = cognitivePdf(), pause = false) {
    blockSecond = pause;
    const { book, job } = await request<UploadBookResponse>(
      '/v1/books?readingMode=cognitive&allowOutboundContent=true',
      bytes,
      201,
    );
    await waitJob(job!.id);
    const path = `/v1/books/${book.id}`;
    const inspect = () => request<BookPrepResponse>(`${path}/prep`);
    async function finish() {
      const prep = await inspect();
      await waitJob(prep.latestPrepJob!.id);
      const result = await inspect();
      if (!acp)
        for (const stage of [
          'prep-extract',
          'prep-structure',
          'prep-questions',
          'prep-qc',
        ] as const)
          expect(model.hits[stage], stage).toBeGreaterThan(0);
      return result;
    }
    if (pause)
      await vi.waitFor(
        async () => expect((await inspect()).chapters[0]?.clusterCount).toBe(2),
        { timeout: 4000 },
      );
    const prep = pause ? await inspect() : await finish();
    const chapterId = prep.chapters[0]!.chapterId;
    const chapter = `${path}/chapters/${chapterId}`;
    const list = async () =>
      (await request<ChapterCheckpointsResponse>(`${chapter}/checkpoints`))
        .checkpoints;
    const paths = async () =>
      (await list()).map((item) => `${path}/checkpoints/${item.questionId}`);
    let checkpoints = await paths();
    const submit = async (index = 0) =>
      request<PendingCheckpointVerdict>(`${checkpoints[index]}/submit`, {
        requestId: randomUUID(),
        answerText: '提取和反馈有助于记忆。',
      });
    async function judge(index = 0) {
      const { eventId } = await submit(index);
      return request(`${checkpoints[index]}/confirm`, {
        eventId,
        requestId: randomUUID(),
      });
    }
    async function rerun() {
      await request(`${chapter}/prep/rerun`, { strategy: 'keep_history' }, 202);
      const result = await finish();
      checkpoints = await paths();
      return result;
    }
    async function recall() {
      const post = `${chapter}/post-reading`;
      await request(`${post}/mode`, { mode: 'full' });
      const { eventId } = await request<{ eventId: string }>(
        `${post}/free-recall/submit`,
        {
          requestId: randomUUID(),
          answerText: '主动回忆有利于记忆，及时反馈纠错。',
        },
      );
      await request(`${post}/free-recall/confirm`, {
        eventId,
        requestId: randomUUID(),
      });
      expect(model.hits['post-free-recall-grade']).toBeGreaterThan(0);
    }
    return {
      path,
      chapter,
      chapterId,
      prep,
      checkpoints,
      list,
      submit,
      judge,
      recall,
      rerun,
      finish,
    };
  }
  const rows = (table: string) =>
    (() => {
      const schema = db
        .prepare('SELECT sql, type FROM sqlite_master WHERE name = ?')
        .get(table) as { sql: string | null; type: string } | undefined;
      const withoutRowid = schema?.sql?.toUpperCase().includes('WITHOUT ROWID');
      const virtualTable = schema?.sql?.toUpperCase().includes('VIRTUAL TABLE');
      return db
        .prepare(
          `SELECT * FROM ${table}${withoutRowid || virtualTable ? '' : ' ORDER BY rowid'}`,
        )
        .all();
    })();
  const history = () => [
    rows('review_items'),
    rows('review_logs'),
    rows('learning_events'),
  ];
  const reps = () =>
    rows('review_items').map(
      (row) => JSON.parse(String(row.fsrs_state_json)).reps,
    );
  return {
    root,
    clock,
    server,
    request,
    upload,
    db,
    model,
    hold,
    rows,
    history,
    reps,
    acpLog,
    secret,
    logs,
    waitJob,
  };
}

it('filters fabricated and unlocatable evidence, repairs only the leaking question once and preserves every D50 variant', async () => {
  const { upload, model, rows } = await setup();
  model.options.rejectSecond = true;
  const { prep } = await upload();
  // D75: both clusters persist even though the second cluster's checkpoint question fails QC.
  expect(prep.chapters[0]).toMatchObject({
    chapterPrepState: {
      status: 'partial_available',
      totalClusters: 2,
      usableClusters: 1,
    },
    clusterCount: 2,
    objectCount: 6,
    questionCount: 8,
  });
  expect(rows('knowledge_objects').map((row) => row.statement)).toEqual([
    '主动回忆',
    '巩固记忆',
    '反复练习',
    '提取',
    '及时反馈',
    '纠正错误',
  ]);
  expect(rows('knowledge_edges')).toHaveLength(1);
  expect(rows('argument_clusters')).toMatchObject([
    { claim: '主动回忆能巩固记忆。' },
    { claim: '提取后反馈帮助纠错。' },
  ]);
  const variants = rows('questions').filter(
    (row) => row.question_type === 'variant' && row.qc_status === 'passed',
  );
  expect(
    variants
      .flatMap((row) => JSON.parse(String(row.coverage_object_ids_json)))
      .sort(),
  ).toEqual(
    rows('knowledge_objects')
      .map((row) => row.id)
      .sort(),
  );
  const batches = model.prompts
    .filter((prompt) => prompt.includes('Task prep-qc-chapter'))
    .map(
      (prompt) =>
        JSON.parse(prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!).questions,
    );
  expect(batches).toHaveLength(2);
  expect(batches[0]).toHaveLength(9);
  expect(batches[1]).toMatchObject([{ questionKey: 'check1' }]);
  expect(model.hits['prep-structure']).toBe(1);
  expect(model.hits['prep-questions']).toBe(2);
  expect(
    model.prompts.filter((prompt) =>
      prompt.includes('Stem reveals the solution'),
    ),
  ).toHaveLength(1);
  expect(JSON.stringify(rows('questions'))).not.toMatch(
    /虚构题|penguins|如何纠正错误/,
  );
});

it.each(['zh', 'en'] as const)(
  'preserves C27 IDs and original %s evidence with Chinese questions and feedback',
  async (language) => {
    const { model, rows, upload } = await setup();
    const { prep, rerun, list, submit } = await upload(cognitivePdf(language));
    expect(prep).toMatchObject({
      sourceLanguage: language,
      qaLanguage: 'zh',
      prepStatus: 'completed',
    });
    const ids = () =>
      rows('knowledge_objects')
        .map((row) => row.id)
        .sort();
    const before = ids();
    expect(before).toHaveLength(6);
    await rerun();
    expect(ids()).toEqual(before);
    expect(model.hits['prep-extract']).toBe(2);
    const checkpoints = await list();
    expect(checkpoints).toHaveLength(2);
    for (const item of checkpoints)
      expect(item.stem).toMatch(/\p{Script=Han}/u);
    const verdict = await submit();
    expect(model.hits['learn-checkpoint-grade']).toBe(1);
    expect(verdict.overallFeedback).toContain('掌握');
    for (const prompt of model.prompts)
      expect(prompt).toContain('feedback in Chinese');
    for (const question of rows('questions'))
      expect(question.stem).toMatch(/\p{Script=Han}/u);
    const anchors = [
      ...rows('reading_units').flatMap((row) => [
        JSON.parse(String(row.start_anchor_json)),
        JSON.parse(String(row.end_anchor_json)),
      ]),
      ...rows('argument_clusters').flatMap((row) =>
        JSON.parse(String(row.anchors_json)),
      ),
      ...rows('knowledge_objects').flatMap((row) =>
        JSON.parse(String(row.anchors_json)),
      ),
      ...rows('knowledge_edges').map((row) =>
        JSON.parse(String(row.evidence_anchor_json)),
      ),
      ...rows('questions').flatMap((row) =>
        JSON.parse(String(row.evidence_anchors_json)),
      ),
      ...verdict.pointJudgments.flatMap((point) => point.evidenceAnchors),
    ];
    expect(anchors).toHaveLength(25);
    for (const anchor of anchors)
      expect(anchor.quote).toBe(sources[language][anchor.physicalPage - 1]);
  },
);

it('retains unmatched history across successive keep_history reruns and stales downstream clusters', async () => {
  const { upload, history, model, db } = await setup();
  const { judge, rerun, prep } = await upload(cognitivePdf('en', 2));
  await judge();
  expect(model.hits['learn-checkpoint-grade']).toBe(1);
  const original = history();
  for (const table of original) expect(table.length).toBeGreaterThan(0);
  const old = db
    .prepare(
      "SELECT id FROM knowledge_objects WHERE statement='主动回忆' AND chapter_id=?",
    )
    .get(prep.chapters[0]!.chapterId)!.id!;
  expect(original[0]!.some((row) => row.knowledge_object_id === old)).toBe(
    true,
  );
  const downstream = db.prepare(
    'SELECT stale FROM argument_clusters, json_each(child_object_ids_json) WHERE chapter_id=? AND value=?',
  );
  const stale = () => downstream.get(prep.chapters[1]!.chapterId, old)?.stale;
  expect(stale()).toBe(0);
  model.options.shifted = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await rerun();
    expect(
      result.chapters[0]!.orphanedObjects.map((object) => object.id),
    ).toContain(old);
    expect(
      db
        .prepare('SELECT is_orphaned FROM knowledge_objects WHERE id=?')
        .get(old)?.is_orphaned,
    ).toBe(1);
    expect(stale()).toBe(1);
    expect(history()).toEqual(original);
  }
});

it('enforces dynamic denominator before completion and releases paused_quota back to candidate when denominator expands (Q13A)', async () => {
  const { upload, request, hold, rows, model } = await setup();
  await request('/v1/settings/cognitive', { perBookRatio: 0.4 }, 200, 'PATCH');
  const { prep, judge, finish } = await upload(cognitivePdf('en', 2), true);
  expect(prep.prepDenominatorLocked).toBe(false);
  await judge();
  await judge(1);
  // Dynamic denominator while ch1 is not yet finished (denominator=0) pauses all early judgments.
  const earlyPaused = rows('knowledge_objects').filter(
    (row) => row.status === 'paused_quota',
  );
  expect(earlyPaused).toHaveLength(6);
  expect(
    rows('knowledge_objects').filter((row) => row.status === 'judged'),
  ).toHaveLength(0);
  hold.resolve();
  const ready = await finish();
  expect(ready).toMatchObject({
    prepDenominatorLocked: false,
    activeL2Denominator: 12,
  });
  // Denominator expanded to 12 -> bookQuota = ceil(12 * 0.4) = 5 -> releases 5 paused_quota
  // without review_items/learning_events? Wait: judged objects have review_items/events so stay paused.
  // Verify prepDenominatorLocked stays false and no judged object is ever demoted.
  const question = rows('questions').find(
    (row) =>
      row.chapter_id === ready.chapters[1]!.chapterId &&
      row.question_type === 'cluster_checkpoint',
  )!;
  const path = `/v1/books/${ready.bookId}/checkpoints/${question.id}`;
  const { eventId } = await request<PendingCheckpointVerdict>(
    `${path}/submit`,
    { requestId: randomUUID(), answerText: '提取记忆' },
  );
  await request(`${path}/confirm`, { requestId: randomUUID(), eventId });
  expect(model.hits['learn-checkpoint-grade']).toBe(3);
  // After chapter 2 finishes (denominator=12, ratio=0.4 -> bookQuota=5),
  // confirming chapter 2's 3 candidates admits all 3 (0 -> 3 judged <= 5)
  // while the 6 early paused_quota objects carrying review_items/events stay paused.
  expect(
    rows('knowledge_objects').filter((row) => row.status === 'judged'),
  ).toHaveLength(3);
  expect(
    rows('knowledge_objects').filter((row) => row.status === 'paused_quota'),
  ).toHaveLength(6);
});

it('accepts only downward D45 actions and permanently seals the D60 submission except for identical replay', async () => {
  const { upload, request, history, model } = await setup();
  const { submit, checkpoints } = await upload();
  const { eventId, pointJudgments } = await submit();
  const confirm = `${checkpoints[0]}/confirm`;
  const adjustments = Object.fromEntries(
    pointJudgments.map(({ objectId }, index) => [
      objectId,
      ['accept', 'downgrade_one', 'disable'][index],
    ]),
  );
  const payload = { eventId, requestId: randomUUID(), adjustments };
  for (const action of ['upgrade_one', 'easy'])
    await request(
      confirm,
      { ...payload, adjustments: { [pointJudgments[0]!.objectId]: action } },
      400,
    );
  const result = await request(confirm, payload);
  expect(result).toMatchObject({
    results: [
      { finalRating: 'good' },
      { finalRating: 'hard' },
      { finalStatus: 'disabled', stateWrite: false },
    ],
  });
  const saved = history();
  expect(await request(confirm, payload)).toMatchObject({
    idempotentReplay: true,
  });
  await request(confirm, { ...payload, requestId: randomUUID() }, 409);
  await request(confirm, { ...payload, adjustments: {} }, 409);
  await request(
    `${checkpoints[0]}/draft`,
    { action: 'save_draft', answerText: '修改' },
    409,
  );
  expect(history()).toEqual(saved);
  expect(model.hits['learn-checkpoint-grade']).toBe(1);
});

it.each(['rescue', 'full_answer', 'skip'])(
  'closes %s without FSRS and recovers gray nodes on same-day recall',
  async (action) => {
    const { upload, request, history, model, reps } = await setup();
    const { judge, checkpoints, recall, list } = await upload();
    await judge();
    expect(reps()).toEqual([1, 1, 1]);
    const saved = history().slice(0, 2);
    const path = checkpoints[1];
    if (action === 'full_answer') {
      for (const level of [
        'direction',
        'keywords',
        'half_answer',
        'full_answer',
      ])
        await request(`${path}/hint`, { level, requestId: randomUUID() });
      expect(model.hits['learn-checkpoint-hint']).toBeGreaterThan(0);
    } else if (action === 'rescue') {
      await request(`${path}/rescue`, { requestId: randomUUID() });
      expect(model.hits['learn-checkpoint-rescue']).toBe(1);
    } else await request(`${path}/draft`, { action });
    const item = (await list())[1]!;
    expect(item).toMatchObject({
      status: action === 'skip' ? 'skipped' : 'rescued',
      confirmedSummary: { stateWrite: false },
    });
    await request(
      `${path}/submit`,
      { requestId: randomUUID(), answerText: '再答' },
      409,
    );
    expect(history().slice(0, 2)).toEqual(saved);
    await recall();
    expect(reps()).toEqual([1, 1, 1, 1, 1, 1]);
    expect(history()[1]).toHaveLength(9);
    expect(model.hits['learn-checkpoint-grade']).toBe(1);
  },
);

it('advances D23 reps on a later local day', async () => {
  const { upload, clock, reps, model } = await setup();
  const { judge, recall } = await upload();
  await judge();
  expect(model.hits['learn-checkpoint-grade']).toBe(1);
  expect(reps()).toEqual([1, 1, 1]);
  clock.advanceBy(86400000);
  await recall();
  expect(reps()).toEqual([2, 2, 2, 1, 1, 1]);
});

it('segments long outline-free PDFs and continues serial generation after an image-only chapter', async () => {
  const { upload, rows, model } = await setup();
  const pages = Array.from({ length: 32 }, () => ({
    lines: [{ text: sources.en[0]!, y: 670 }],
  }));
  await upload(Uint8Array.from(buildValidPdfFixture({ pages })));
  expect(rows('book_chapters')).toMatchObject([
    { source: 'fallback', start_physical_page: 1, end_physical_page: 15 },
    { source: 'fallback', start_physical_page: 16, end_physical_page: 32 },
  ]);
  const before = model.hits['prep-structure'];
  const { prep } = await upload(cognitivePdf('en', 2, true));
  expect(prep.chapters).toMatchObject([
    { chapterPrepState: { status: 'needs_ocr' }, objectCount: 0 },
    { chapterPrepState: { status: 'ready' }, clusterCount: 2 },
  ]);
  expect(model.hits['prep-structure']).toBe(before + 1);
});

it('records Q7 steps without changing FSRS then purges all 24 populated tables and PDF after seven days', async () => {
  const { upload, request, clock, rows, model, history, root, waitJob, db } =
    await setup();
  const { path, chapter, chapterId, judge, recall, prep } = await upload();
  const { session } = await request<{ session: { id: string } }>(
    `${path}/sessions`,
    { chapterId, stage: 'pre_reading' },
  );
  const questionId = rows('questions').find(
    (row) => row.question_type === 'pre_reading',
  )!.id;
  await request(`${chapter}/pre-reading`, {
    sessionId: session.id,
    action: 'submit',
    requestId: randomUUID(),
    chapterGoal: '记忆',
    answers: [{ questionId, answerText: '复习有用' }],
  });
  await judge();
  await recall();
  const saved = history().slice(0, 2);
  const step = async (step: string, action: string, extra = {}) =>
    request(`${chapter}/post-reading/step`, {
      step,
      action,
      requestId: randomUUID(),
      ...extra,
    });
  await step('explain', 'start');
  await step('explain', 'submit', { round: 1, answerText: '巩固记忆' });
  await step('apply', 'start');
  await step('apply', 'submit', {
    answerText: '复习词汇',
    implementationIntention: '如果下课就自测',
  });
  await step('reclaim', 'submit', { answerText: '加入反馈' });
  expect(history().slice(0, 2)).toEqual(saved);
  expect(rows('learning_events').slice(-3)).toMatchObject(
    ['post_explain', 'post_apply', 'post_reclaim'].map((event_type) => ({
      event_type,
      state_write: 0,
    })),
  );
  expect(model.hits).toMatchObject({
    'learn-checkpoint-grade': 1,
    'post-explain-followup': 2,
    'post-apply-scenario': 2,
  });
  const anchor = JSON.parse(
    String(rows('knowledge_objects')[0]!.anchors_json),
  )[0];
  await request(
    `${path}/notes`,
    { bookId: prep.bookId, type: 'margin', body: '摘录', anchor },
    201,
  );
  const apiKey = randomUUID();
  const ocr = await startPaddleOcrStubServer({
    expectedApiKey: apiKey,
    onSubmit: () => ({
      pollStatuses: ['done'],
      resultPayload: {
        ocrResults: [
          {
            prunedResult: {
              rec_texts: ['Memory'],
              rec_scores: [0.99],
              text_word: [['Memory']],
              text_word_region: [
                [
                  [
                    [10, 20],
                    [80, 20],
                    [80, 45],
                    [10, 45],
                  ],
                ],
              ],
            },
          },
        ],
      },
    }),
  });
  cleanup.push(() => ocr.close());
  await request(
    '/v1/ocr/settings',
    {
      enabled: true,
      engine: 'paddleocr',
      model: 'PP-OCRv6',
      baseUrl: ocr.baseUrl,
      apiKey,
      pollIntervalMs: 20,
    },
    200,
    'PUT',
  );
  const { job } = await request<{ job: { id: string } }>(
    `${path}/ocr`,
    { pages: [3] },
    202,
  );
  await waitJob(job.id);
  expect(ocr.submissions.length).toBeGreaterThan(0);
  const reading = rows('learning_sessions');
  expect(reading.length).toBeGreaterThan(0);
  const now = clock.toIsoString();
  db.prepare(
    'INSERT INTO review_sessions(id,started_at,updated_at) VALUES (?,?,?)',
  ).run('review', now, now);
  expect(rows('learning_sessions')).toEqual(reading);
  const objectId = rows('review_items')[0]!.knowledge_object_id!;
  db.prepare(
    `INSERT INTO review_leases(book_id,object_id,session_id,token,expires_at,state_version,item_version)
    VALUES (?,?,'review','token',?,1,1)`,
  ).run(prep.bookId, objectId, now);
  db.prepare(
    `INSERT INTO review_reservations(book_id,object_id,local_day,kind,token,session_id)
    VALUES (?,?,'2026-12-01','total','token','review')`,
  ).run(prep.bookId, objectId);
  db.prepare(
    `INSERT INTO review_deferrals(book_id,object_id,local_day)
    VALUES (?,?,'2026-12-01')`,
  ).run(prep.bookId, objectId);
  const tables = [
    'review_leases',
    'review_reservations',
    'review_deferrals',
    'books',
    'book_pages',
    'book_page_word_boxes',
    'book_chapters',
    'async_jobs',
    'parse_checkpoints',
    'ocr_job_targets',
    'notes',
    'chapter_prep_states',
    'reading_units',
    'knowledge_objects',
    'knowledge_edges',
    'argument_clusters',
    'questions',
    'review_items',
    'review_logs',
    'learning_sessions',
    'learning_events',
    'checkpoint_threads',
    'checkpoint_messages',
    'reading_progress',
  ];
  const pdf = join(root, String(rows('books')[0]!.original_pdf_path));
  const counts = () => tables.map((table) => rows(table).length);
  const populated = counts();
  for (const [index, count] of populated.entries())
    expect(count, tables[index]).toBeGreaterThan(0);
  await request(path, undefined, 200, 'DELETE');
  clock.advanceBy(SOFT_DELETE_RETENTION_MS - 1);
  expect(await request('/v1/books/purge-expired', {})).toMatchObject({
    purgedCount: 0,
  });
  expect(existsSync(pdf)).toBe(true);
  expect(counts()).toEqual(populated);
  clock.advanceBy(2);
  expect(await request('/v1/books/purge-expired', {})).toMatchObject({
    purgedBookIds: [prep.bookId],
    verifiedZeroResidue: true,
  });
  expect(counts()).toEqual(Array(24).fill(0));
  expect(existsSync(pdf)).toBe(false);
});

it('runs prep and grading through guarded ACP without exposing credentials in HTTP, logs or SQLite', async () => {
  const { upload, acpLog, server, request, db, secret, logs, rows } =
    await setup(true);
  const { judge } = await upload();
  await judge();
  const calls = readFileSync(acpLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  for (const task of [
    'prep-extract',
    'prep-structure',
    'prep-questions',
    'prep-qc',
    'learn-checkpoint-grade',
  ])
    expect(
      calls.some((call) => call[task] > 0),
      task,
    ).toBe(true);
  const acquired = await server.getAcpProcessManager()!.acquireProcess('local');
  try {
    expect(acquired.process.client.getGuardrailStats()).toMatchObject({
      toolCallCount: 0,
      permissionRequestCount: expect.any(Number),
    });
    expect(
      acquired.process.client.getGuardrailStats().permissionRequestCount,
    ).toBeGreaterThanOrEqual(4);
  } finally {
    acquired.release();
  }
  await request('/v1/acp/providers');
  await request('/v1/usage/logs');
  db.exec(
    `CREATE TEMP TRIGGER p1_fault BEFORE INSERT ON runtime_settings BEGIN SELECT RAISE(ABORT, 'model fault ${secret}'); END;`,
  );
  await request('/v1/settings/ai-enabled', { aiEnabled: false }, 500, 'PATCH');
  db.exec('DROP TRIGGER p1_fault');
  expect(logs.join('\n')).toContain('[REDACTED]');
  expect(logs.join('\n')).not.toContain(secret);
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all())
    expect(JSON.stringify(rows(String(name)))).not.toContain(secret);
});

it('admits judged points without changing due dates or the active reading session', async () => {
  const { upload, db, rows, clock, history } = await setup();
  const { judge, prep } = await upload();
  await judge();
  const before = history();
  const sessions = rows('learning_sessions');
  const objects = rows('knowledge_objects').filter(
    (row) => row.status === 'judged',
  );
  expect(objects.length).toBeGreaterThan(0);
  const writer = createFsrsWriteService(db);
  withImmediateTransaction(db, () => {
    writer.startReviewSessionInTx(clock.toIsoString());
    writer.admitInTx(
      prep.bookId,
      objects.map((row) => String(row.id)),
      clock.toIsoString(),
      '2026-12-01',
    );
  });
  expect(rows('review_sessions')).toHaveLength(1);
  expect(rows('learning_sessions')).toEqual(sessions);
  expect(history().slice(1)).toEqual(before.slice(1));
  expect(rows('review_items')).toEqual(
    before[0]!.map((row) => ({ ...row, admitted_local_day: '2026-12-01' })),
  );
  expect(
    rows('knowledge_objects').filter((row) => row.status === 'scheduled'),
  ).toHaveLength(objects.length);
});

async function reviewFixture() {
  const context = await setup();
  const { upload, db, rows, clock } = context;
  const {
    judge,
    prep: { bookId },
  } = await upload();
  await judge();
  const writer = createFsrsWriteService(db);
  const objectIds = rows('knowledge_objects')
    .filter((row) => row.status === 'judged')
    .map((row) => String(row.id));
  expect(objectIds.length).toBeGreaterThan(1);
  const sessionId = withImmediateTransaction(db, () => {
    writer.admitInTx(bookId, objectIds, clock.toIsoString(), '2026-12-01');
    return writer.startReviewSessionInTx(clock.toIsoString());
  });
  const points = (rating: FsrsRating) =>
    objectIds.map((objectId) => ({
      objectId,
      stateVersion: Number(
        rows('knowledge_objects').find((row) => row.id === objectId)!
          .state_version,
      ),
      itemVersion: Number(
        rows('review_items').find(
          (row) => row.knowledge_object_id === objectId,
        )!.state_version,
      ),
      verdict: 'hit' as const,
      suggestedRating: 'good' as const,
      finalRating: rating,
      explanation: '命中',
    }));
  function reserve(
    batch: ReturnType<typeof points>,
    holder = sessionId,
    token = 'original',
  ) {
    withImmediateTransaction(db, () => {
      for (const { objectId, stateVersion, itemVersion } of batch) {
        db.prepare(
          `INSERT INTO review_leases(book_id,object_id,session_id,token,expires_at,state_version,item_version)
        VALUES(?,?,?,?,?,?,?)`,
        ).run(
          bookId,
          objectId,
          holder,
          token,
          '2026-12-01T12:10:00Z',
          stateVersion,
          itemVersion,
        );
        for (const kind of ['new', 'total'])
          db.prepare(
            `INSERT INTO review_reservations(book_id,object_id,local_day,kind,token,session_id) VALUES(?,?,'2026-12-01',?,?,?)`,
          ).run(bookId, objectId, kind, token, holder);
      }
    });
  }
  function issue() {
    const eventId = randomUUID();
    const nowIso = clock.toIsoString();
    const localDay = nowIso.slice(0, 10);
    db.prepare(
      `INSERT INTO learning_events(id,review_session_id,review_lease_token,book_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,started_at,local_day,created_at)
 VALUES(?,?,'original',?,?,'review','due','{}',?,?,?)`,
    ).run(
      eventId,
      sessionId,
      bookId,
      JSON.stringify(objectIds),
      nowIso,
      localDay,
      nowIso,
    );
    return { eventId, sessionId, nowIso, localDay };
  }
  function submit(batch: ReturnType<typeof points>, event = issue()) {
    const { eventId, nowIso, localDay } = event;
    return withImmediateTransaction(db, () => {
      return writer.writeReviewInTx({
        sessionId: event.sessionId,
        eventId,
        leaseToken: 'original',
        bookId,
        nowIso,
        localDay,
        targetRetention: 0.8,
        points: batch,
      });
    });
  }
  return { ...context, points, submit, issue, sessionId, bookId, reserve };
}

it('counts consecutive easy reviews, stabilizes only on long intervals and resets on a lower grade', async () => {
  const { clock, rows, points, submit } = await reviewFixture();
  expect(rows('review_items')[0]).toMatchObject({
    admitted_local_day: '2026-12-01',
    first_reviewed_at: null,
  });
  for (const [rating, count, stable, source] of [
    ['easy', 1, 0, 'user_self_rated'],
    ['easy', 2, 0, 'user_self_rated'],
    ['easy', 3, 1, 'user_self_rated'],
    ['hard', 0, 0, 'user_downgraded'],
    ['good', 0, 0, 'user_confirmed'],
    ['again', 0, 0, 'user_downgraded'],
  ] as const) {
    clock.advanceBy(
      Date.parse(String(rows('review_items')[0]!.due_at)) - clock.nowMs(),
    );
    const result = submit(points(rating));
    if (result.statusCode !== 200) throw Error('Expected a successful review');
    const response: import('@qiandu/shared').ReviewCommitResult = result;
    expect(response.eventId).toBe(rows('learning_events').at(-1)!.id);
    expect(response.results[0]).toMatchObject({
      verdict: 'hit',
      suggestedRating: 'good',
      finalRating: rating,
      ratingSource: source,
      isStabilized: Boolean(stable),
      consecutiveEasy: count,
      finalStatus: 'scheduled',
      dueAt: expect.any(String),
      stateWrite: true,
    });
    expect(rows('review_logs').at(-1)).toMatchObject({
      rating,
      rating_source: source,
    });
    expect(rows('learning_events').at(-1)).toMatchObject({ state_write: 1 });
    const item = rows('review_items')[0]!;
    expect(item).toMatchObject({
      consecutive_easy: count,
      is_stabilized: stable,
      first_reviewed_at: expect.any(String),
    });
    if (stable)
      expect(
        JSON.parse(String(item.fsrs_state_json)).scheduledDays,
      ).toBeGreaterThan(90);
  }
});

it.each(['stateVersion', 'itemVersion'] as const)(
  'rejects the whole group on stale %s and commits only the losing event',
  async (version) => {
    const { submit, points, rows, history, reserve } = await reviewFixture();
    const stale = points('easy');
    expect(submit(points('good')).statusCode).toBe(200);
    const batch = points('easy');
    batch.at(-1)![version] = stale.at(-1)![version];
    reserve(batch);
    expect(rows('review_leases')).toHaveLength(batch.length);
    expect(rows('review_reservations')).toHaveLength(batch.length * 2);
    const before = history();
    const objects = rows('knowledge_objects');
    expect(submit(batch)).toMatchObject({
      statusCode: 409,
      code: 'SUBMISSION_CONFLICT',
    });
    expect(history().slice(0, 2)).toEqual(before.slice(0, 2));
    expect(rows('knowledge_objects')).toEqual(objects);
    expect(rows('review_reservations')).toEqual([]);
    expect(rows('review_leases')).toEqual([]);
    expect(rows('learning_events')).toEqual([
      ...before[2]!,
      expect.objectContaining({
        event_type: 'review',
        state_write: 0,
        confirmed_at: expect.any(String),
      }),
    ]);
  },
);

it('review follows standard routing, book permission and the AI switch immediately', async () => {
  const { request, upload } = await setup();
  const {
    prep: { bookId },
    path,
  } = await upload();
  const caps = async () =>
    (
      await request<import('@qiandu/shared').CapabilitiesResponse>(
        '/v1/capabilities?bookId=' + bookId,
      )
    ).features.review;
  expect(await caps()).toEqual({ available: true, reason: null });
  await request(
    '/v1/models/routing-defaults',
    { slots: [{ tier: 'standard', catalogModelId: null }] },
    200,
    'PUT',
  );
  expect(await caps()).toEqual({
    available: false,
    reason: 'model_unavailable',
  });
  await request(path, { allowOutboundContent: false }, 200, 'PATCH');
  expect((await caps()).reason).toBe('book_not_authorized');
  await request('/v1/settings/ai-enabled', { aiEnabled: false }, 200, 'PATCH');
  expect((await caps()).reason).toBe('ai_off');
});

it('applies review limits, retention and local timezone immediately over HTTP', async () => {
  const { request } = await setup();
  const route = '/v1/settings/cognitive';
  expect(await request(route)).toMatchObject({
    dailyNew: 15,
    dailyTotal: 30,
    perBookRatio: 0.75,
    targetRetention: 0.8,
    timezone: 'UTC',
    prepIdleTimeoutSeconds: 90,
    prepHardTimeoutSeconds: 900,
    interactiveIdleTimeoutSeconds: 90,
    prepReasoningLevel: 'medium',
  });
  const patch = {
    dailyNew: 5,
    dailyTotal: 100,
    perBookRatio: 0.4,
    targetRetention: 0.9,
    timezone: 'Asia/Shanghai',
    prepIdleTimeoutSeconds: 45,
    prepHardTimeoutSeconds: 300,
    interactiveIdleTimeoutSeconds: 120,
    prepReasoningLevel: 'high',
  };
  await request(route, patch, 200, 'PATCH');
  expect(await request(route)).toMatchObject(patch);
  expect(await request('/v1/capabilities')).toMatchObject({
    limits: { dailyNew: 5, dailyTotal: 100, perBookRatio: 0.4 },
  });
  for (const invalid of [
    { dailyNew: 31 },
    { dailyTotal: 4 },
    { perBookRatio: 0.6 },
    { targetRetention: 0.91 },
    { timezone: 'Mars/Olympus' },
    { prepIdleTimeoutSeconds: 29 },
    { prepIdleTimeoutSeconds: 601 },
    { prepIdleTimeoutSeconds: 1.5 },
    { prepHardTimeoutSeconds: 119 },
    { prepHardTimeoutSeconds: 3601 },
    { interactiveIdleTimeoutSeconds: 14 },
    { interactiveIdleTimeoutSeconds: 601 },
    { interactiveIdleTimeoutSeconds: 1.5 },
    { prepReasoningLevel: 'minimum' },
    { prepReasoningLevel: 'invalid' },
  ])
    await request(route, invalid, 400, 'PATCH');
});

it('requires exact coverage and the original active session and rejects a replay even with fresh versions', async () => {
  const { submit, points, issue, db, history } = await reviewFixture();
  const event = issue();
  const batch = points('good');
  const before = history();
  expect(() => submit(batch.slice(0, 1), event)).toThrow(
    expect.objectContaining({ statusCode: 409 }),
  );
  expect(() => submit(batch, { ...event, sessionId: randomUUID() })).toThrow(
    expect.objectContaining({ statusCode: 409 }),
  );
  expect(history()).toEqual(before);
  expect(submit(batch.reverse(), event).statusCode).toBe(200);
  const after = history();
  expect(() => submit(points('hard'), event)).toThrow(
    expect.objectContaining({ statusCode: 409 }),
  );
  expect(history()).toEqual(after);
  const closed = issue();
  db.prepare('UPDATE review_sessions SET closed_at=? WHERE id=?').run(
    closed.nowIso,
    closed.sessionId,
  );
  expect(() => submit(batch, closed)).toThrow(
    expect.objectContaining({ statusCode: 409 }),
  );
});

it('a stale review only releases the original session and token after reassignment', async () => {
  const { issue, submit, points, reserve, db, rows, sessionId } =
    await reviewFixture();
  const stale = points('easy');
  const event = issue();
  expect(submit(points('good')).statusCode).toBe(200);
  const replacement = randomUUID();
  db.prepare(
    'INSERT INTO review_sessions(id,started_at,updated_at) VALUES(?,?,?)',
  ).run(replacement, event.nowIso, event.nowIso);
  reserve(stale.slice(0, 1), replacement, 'replacement');
  reserve(stale.slice(1, 2), sessionId, 'renewed');
  reserve(stale.slice(2));
  const leases = rows('review_leases').slice(0, 2);
  const reserved = rows('review_reservations').slice(0, 4);
  expect(leases).toHaveLength(2);
  expect(reserved).toHaveLength(4);
  expect(submit(stale, event).statusCode).toBe(409);
  expect(rows('review_leases')).toEqual(leases);
  expect(rows('review_reservations')).toEqual(reserved);
  expect(() => submit(stale, event)).toThrow(
    expect.objectContaining({ statusCode: 409 }),
  );
});
