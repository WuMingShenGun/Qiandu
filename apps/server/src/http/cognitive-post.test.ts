import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  createManualClock,
  FOREGROUND_TASK_TYPES,
  buildPostReadingRoute,
  buildPostReadingStepRoute,
  buildPostReadingModeRoute,
  buildFreeRecallSubmitRoute,
  buildFreeRecallConfirmRoute,
  buildFreeRecallPreviewAdjustRoute,
  type PendingRecallVerdict,
  type PostReadingStateResponse,
  type PreviewFreeRecallAdjustResponse,
  type ConfirmFreeRecallResponse,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from './server.ts';

const clock = createManualClock('2026-01-02T12:00:00Z');
const chapter = ['book', 'chapter'] as const;
const statePath = buildPostReadingRoute(...chapter);
const modePath = buildPostReadingModeRoute(...chapter);
const submitPath = buildFreeRecallSubmitRoute(...chapter);
const previewPath = buildFreeRecallPreviewAdjustRoute(...chapter);
const confirmPath = buildFreeRecallConfirmRoute(...chapter);
const stepPath = buildPostReadingStepRoute(...chapter);
const source = 'Testing memory strengthens later recall.';
const anchor = { physicalPage: 1, quote: source };
const pre = '/v1/books/book/chapters/chapter/pre-reading';
const checkpoint = '/v1/books/book/checkpoints';
let root: string,
  url: string,
  server: QianduServer,
  db: DatabaseSync,
  stub: Server;
let hits: string[];

async function request<Result = unknown>(
  path: string,
  body?: unknown,
  status = 200,
) {
  const response = await fetch(url + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const sse = response.headers
    .get('content-type')
    ?.includes('text/event-stream');
  const text = await response.text();
  const value = sse
    ? (() => {
        const events = text
          .split('\n\n')
          .filter((block) => block.includes('data: '))
          .map((block) =>
            JSON.parse(block.slice(block.indexOf('data: ') + 6)),
          ) as Array<{
          readonly type: string;
          readonly verdict?: Result;
          readonly error?: { readonly error?: { readonly message?: string } };
        }>;
        const done = events.find((event) => event.type === 'done');
        if (done) return done.verdict;
        throw new Error(
          events.find((event) => event.type === 'error')?.error?.error
            ?.message ?? `Unexpected SSE response for ${path}`,
        );
      })()
    : JSON.parse(text);
  expect(response.status, JSON.stringify(value)).toBe(status);
  if (status === 400)
    expect(value).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  if (status === 409)
    expect(value).toMatchObject({ error: { code: 'SUBMISSION_CONFLICT' } });
  expect(JSON.stringify(value)).not.toMatch(/分钟|预计用时/);
  return value as Result;
}
const state = () => request<PostReadingStateResponse>(statePath);
const mode = (mode: 'full' | 'fast') =>
  request<PostReadingStateResponse>(modePath, { mode });
const step = (
  step: string,
  action: string,
  extra: Record<string, unknown> = {},
  status = 200,
) =>
  request<PostReadingStateResponse>(
    stepPath,
    { step, action, requestId: randomUUID(), ...extra },
    status,
  );
const submit = (status = 200) =>
  request<PendingRecallVerdict>(
    submitPath,
    { answerText: 'I practice retrieving concepts.', requestId: randomUUID() },
    status,
  );
const changes = () =>
  db.prepare('SELECT total_changes() AS amount').get()!.amount;
const reps = () =>
  db
    .prepare(
      `SELECT json_extract(fsrs_state_json,'$.reps') AS reps FROM review_items WHERE knowledge_object_id='one'`,
    )
    .get()?.reps;
async function judgeCheckpoint() {
  const { eventId } = await request<PendingRecallVerdict>(
    `${checkpoint}/one/submit`,
    { requestId: randomUUID(), answerText: 'Question myself' },
  );
  await request(`${checkpoint}/one/confirm`, {
    eventId,
    requestId: randomUUID(),
  });
  expect(reps()).toBe(1);
}

beforeEach(async () => {
  hits = [];
  clock.set('2026-01-02T12:00:00Z');
  root = mkdtempSync(join(tmpdir(), 'qiandu-post-'));
  server = createQianduServer({
    host: '127.0.0.1',
    authMode: 'none',
    port: 0,
    clock,
    dataDir: root,
    webDistDir: root,
    gateway: { maxRetries: 0 },
  });
  url = (await server.start()).url;
  db = server.getDatabase()!.db;
  db.exec(`INSERT INTO books(id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,allow_outbound_content,reading_goal,created_at,updated_at)
    VALUES ('book','hash','Memory','book.pdf',1,'books/book.pdf',1,'Teach a class','now','now');
    INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
    VALUES ('chapter','book',0,'Retrieval',1,1,'1','1','outline',1,'now');
    INSERT INTO chapter_prep_states(chapter_id,book_id,status,updated_at) VALUES ('chapter','book','ready','now');
    INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,extracted_at)
    VALUES ('book',1,'native','1','${source}','[]',1,'now');
    INSERT INTO argument_clusters(id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,created_at,updated_at)
    VALUES ('cluster','book','chapter',1,'Practice retrieval','${JSON.stringify([anchor])}','[]','["one","two","three"]','[]','now','now');`);
  for (const id of ['one', 'two', 'three', 'four', 'orphan']) {
    db.prepare(
      `INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,status,is_orphaned,created_at,updated_at) VALUES (?,'book','chapter','claim',?,?,?,?,'now','now')`,
    ).run(
      id,
      `Point ${id}`,
      JSON.stringify([anchor]),
      id === 'four' ? 'disabled' : 'candidate',
      Number(id === 'orphan'),
    );
    db.prepare(
      `INSERT INTO questions(id,book_id,chapter_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at) VALUES (?,'book','chapter',?,'Why?',?,?,?,'now')`,
    ).run(
      id,
      id === 'four' ? 'pre_reading' : 'single_checkpoint',
      JSON.stringify([{ objectId: id, text: 'Recall' }]),
      JSON.stringify([id]),
      JSON.stringify([anchor]),
    );
  }
  stub = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const prompt: string = JSON.parse(body).messages[0].content;
    hits.push(prompt);
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!);
    const { data } = input;
    const closeEarly = data.round === 1 && data.answerText === 'Clear in one';
    const result = prompt.includes('Post explain followup')
      ? {
          feedback: data.round === 2 ? 'Clearer now' : 'Check the link',
          followUpQuestion: closeEarly ? null : 'What changes?',
          exposedWeakObjectIds: [data.targets[0].objectId],
          shouldClose: closeEarly,
        }
      : prompt.includes('Post apply scenario')
        ? data.action === 'start'
          ? { scenario: `How would you ${data.goal}?` }
          : { feedback: 'Try spacing the tests.' }
        : prompt.includes('Learn checkpoint rescue')
          ? { text: 'An explanation.', evidenceAnchors: [anchor] }
          : {
              overallFeedback: 'Recall',
              misconceptionObjectIds: ['three'],
              pointJudgments: input.coverageObjects.map(
                ({ objectId }: { objectId: string }) => ({
                  objectId,
                  verdict:
                    objectId === 'two'
                      ? 'partial'
                      : objectId === 'three'
                        ? 'missed'
                        : 'hit',
                  feedback: 'Evidence',
                  verbatimCopyDetected: false,
                  evidenceAnchors: [
                    anchor,
                    { physicalPage: 1, quote: 'fabricated' },
                  ],
                }),
              ),
            };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: { role: 'assistant', content: JSON.stringify(result) },
            finish_reason: 'stop',
          },
        ],
      }),
    );
  });
  await new Promise<void>((done) => stub.listen(0, '127.0.0.1', done));
  const address = stub.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  await request(
    '/v1/providers',
    {
      id: 'loop',
      displayName: 'Local',
      defaultProtocol: 'openai-chat',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: randomUUID(),
    },
    201,
  );
  for (const tier of ['standard', 'deep'])
    await request(
      '/v1/models',
      {
        providerId: 'loop',
        modelId: `reader-${tier}`,
        tier,
        reasoningLevels: ['medium', 'high'],
        contextWindow: 64000,
        maxOutput: 8192,
        enabled: true,
      },
      201,
    );
});
afterEach(async () => {
  await server.stop();
  stub?.closeAllConnections();
  stub?.close();
  rmSync(root, { recursive: true, force: true });
});

it('recovers full mode, confirms only recall and surfaces explanations, intentions and evidence', async () => {
  expect(FOREGROUND_TASK_TYPES).toContain('post');
  await request(pre, {
    requestId: 'pre',
    action: 'submit',
    chapterGoal: 'Review vocabulary',
    answers: [{ questionId: 'four', answerText: 'My guess' }],
  });
  await judgeCheckpoint();
  await request(`${checkpoint}/two/draft`, { action: 'skip' });
  await request(`${checkpoint}/three/rescue`, { requestId: 'rescue' });
  expect((await state()).consolidation.verdictCounts).toEqual({
    hit: 1,
    partial: 0,
    missed: 0,
    skippedOrUnassessed: 2,
    disabled: 1,
  });
  expect((await mode('full')).currentStep).toBe('free_recall');
  await step('free_recall', 'save_draft', { answerText: 'draft' });
  expect((await state()).freeRecall.draftAnswerText).toBe('draft');
  const verdict = await submit();
  expect(verdict.pointJudgments.map((point) => point.objectId)).toEqual([
    'one',
    'two',
    'three',
  ]);
  expect(verdict.pointJudgments[0]?.evidenceAnchors).toMatchObject([anchor]);
  const defaultPreview = await request<PreviewFreeRecallAdjustResponse>(
    previewPath,
    { eventId: verdict.eventId },
  );
  expect(verdict.previewResults).toEqual(defaultPreview.results);
  expect(verdict.previewResults).toMatchObject([
    {
      objectId: 'one',
      finalRating: 'good',
      masteryScore: 100,
      masteryColor: 'green',
    },
    {
      objectId: 'two',
      finalRating: 'hard',
      masteryScore: 100,
      masteryColor: 'green',
    },
    {
      objectId: 'three',
      finalRating: 'again',
      masteryScore: 100,
      masteryColor: 'green',
    },
  ]);
  const disabledPreview = await request<PreviewFreeRecallAdjustResponse>(
    previewPath,
    { eventId: verdict.eventId, adjustments: { three: 'disable' } },
  );
  expect(
    disabledPreview.results.find((result) => result.objectId === 'three'),
  ).toMatchObject({
    finalRating: null,
    dueAt: null,
    masteryScore: null,
    masteryColor: 'gray',
  });
  expect(
    db
      .prepare(
        "SELECT confirmed_at,state_write FROM learning_events WHERE event_type='post_free_recall'",
      )
      .get(),
  ).toEqual({ confirmed_at: null, state_write: 0 });
  const before = changes();
  expect((await state()).freeRecall.pendingVerdict).toEqual(verdict);
  const input = {
    eventId: verdict.eventId,
    adjustments: { one: 'downgrade_one' },
  };
  const preview = await request<ConfirmFreeRecallResponse>(previewPath, input);
  expect(preview.results[0]?.finalRating).toBe('hard');
  expect(changes()).toBe(before);
  for (const action of ['easy', 'upgrade_one'])
    await request(previewPath, { ...input, adjustments: { one: action } }, 400);
  const confirm = { ...input, requestId: 'confirm' };
  const result = await request<ConfirmFreeRecallResponse>(confirmPath, confirm);
  expect(result.results).toEqual(preview.results);
  expect(reps()).toBe(1);
  expect(await request(confirmPath, confirm)).toEqual({
    ...result,
    idempotentReplay: true,
  });
  await request(confirmPath, { ...confirm, downgradeAll: true }, 409);
  await request(confirmPath, { ...confirm, requestId: 'other' }, 409);
  await request(modePath, { mode: 'fast', reset: true }, 409);
  await submit(409);
  const explain = await step('explain', 'start');
  expect(explain.explain.targets.map((item) => item.objectId)).toEqual([
    'two',
    'three',
  ]);
  await step('explain', 'submit', { answerText: 'First', round: 1 });
  expect((await state()).explain.turns[0]?.followUpQuestion).toBe(
    'What changes?',
  );
  const closed = await step('explain', 'submit', {
    answerText: 'Second',
    round: 2,
  });
  expect(closed.explain.summary).toBe('Clearer now');
  expect(closed.explain.turns[1]).toMatchObject({
    shouldClose: true,
    followUpQuestion: null,
  });
  expect(closed.currentStep).toBe('apply');
  await step('apply', 'start');
  expect((await state()).apply.scenario).toContain('Review vocabulary');
  const implementationIntention = '如果上完课，我就练习。';
  await step('apply', 'save_draft', {
    answerText: 'Test',
    implementationIntention,
  });
  expect((await state()).apply.implementationIntention).toBe(
    implementationIntention,
  );
  const applied = await step('apply', 'submit', {
    answerText: 'Test',
    implementationIntention,
  });
  expect(applied.apply.feedback).toBe('Try spacing the tests.');
  expect(await request('/v1/books/book/learning-records')).toMatchObject({
    implementationIntentions: [{ intentionText: implementationIntention }],
    explanations: [{ summary: 'Clearer now', weakStatements: ['Point two'] }],
  });
  const applyRow = db
    .prepare(
      "SELECT takeaway_json FROM learning_events WHERE event_type = 'post_apply'",
    )
    .get() as { takeaway_json: string | null };
  expect(JSON.parse(applyRow.takeaway_json!)).toEqual({
    schemaVer: 1,
    kind: 'if_then',
    title: '行动意图',
    body: implementationIntention,
    source: {
      chapterId: 'chapter',
      objectIds: ['one', 'two', 'three'],
      noteId: null,
      anchorPage: null,
    },
  });
  expect(await request('/v1/books/book/takeaways')).toMatchObject({
    bookId: 'book',
    countsByKind: {
      if_then: 1,
      belief_reversal: 0,
      synthesis: 0,
      insight: 0,
    },
    items: [
      {
        kind: 'if_then',
        title: '行动意图',
        body: implementationIntention,
        chapterTitle: 'Retrieval',
        source: {
          chapterId: 'chapter',
          objectIds: ['one', 'two', 'three'],
          noteId: null,
          anchorPage: null,
        },
      },
    ],
  });
  expect(applied.reclaim.guesses).toMatchObject([
    { answerText: 'My guess', evidenceAnchors: [anchor] },
  ]);
  const done = await step('reclaim', 'submit', {
    answerText: 'Keep this, revise that, add retrieval.',
  });
  expect(done.currentStep).toBe('consolidation');
  expect(done.consolidation).toMatchObject({
    completedMode: 'full',
    implementationIntention,
    verdictCounts: {
      hit: 1,
      partial: 1,
      missed: 1,
      skippedOrUnassessed: 0,
      disabled: 1,
    },
    clusters: [{ totalObjects: 3, evaluatedObjects: 3 }],
    orphanedObjects: [{ objectId: 'orphan' }],
  });
  expect(
    done.consolidation.objects.find((object) => object.objectId === 'orphan'),
  ).toMatchObject({ masteryScore: null, masteryColor: 'gray' });
  expect(
    done.consolidation.objects.find((object) => object.objectId === 'four'),
  ).toMatchObject({
    status: 'disabled',
    masteryScore: null,
    masteryColor: 'gray',
  });
  expect(
    db
      .prepare(
        "SELECT state_write FROM learning_events WHERE event_type IN ('post_explain','post_apply','post_reclaim')",
      )
      .all(),
  ).toEqual(Array(3).fill({ state_write: 0 }));
  expect(
    db.prepare('SELECT count(*) AS total FROM review_logs').get()?.total,
  ).toBe(4);
  expect(hits.length).toBeGreaterThan(0);
  for (const heading of [
    '# Post free recall grade v2',
    '# Post explain followup v2',
    '# Post apply scenario v2',
  ]) {
    const match = hits.find((prompt) => prompt.includes(heading));
    expect(match, heading).toBeDefined();
    const payload = JSON.parse(
      match!.split('INPUT JSON\n')[1]!.split('\n')[0]!,
    ) as { canonicalTerms?: string[] };
    expect(Array.isArray(payload.canonicalTerms), heading).toBe(true);
    expect(payload.canonicalTerms, heading).toContain('Point one');
    expect(payload.canonicalTerms, heading).toContain('Point two');
    expect(payload.canonicalTerms, heading).toContain('Point three');
  }
});

it('advances cross-day reps, skips the middle steps in fast mode and handles skipped pre-reading', async () => {
  await request(pre, { requestId: 'skip', action: 'skip' });
  await judgeCheckpoint();
  clock.advanceBy(86400000);
  await mode('fast');
  const { eventId } = await submit();
  await request(confirmPath, { eventId, requestId: 'confirm' });
  expect(reps()).toBe(2);
  expect(await state()).toMatchObject({
    currentStep: 'consolidation',
    statuses: { apply: 'skipped', explain: 'skipped', reclaim: 'skipped' },
    reclaim: {
      required: false,
      autoSkipped: true,
      hasPreReadingGuesses: false,
    },
    consolidation: { completedMode: 'fast' },
  });
  await step('explain', 'start', {}, 409);
  await step('reclaim', 'skip', {}, 409);
  expect(hits.length).toBeGreaterThan(0);
});

it('skips recall without writes, closes after one round and uses the book goal', async () => {
  await mode('full');
  await step('free_recall', 'skip');
  await step('explain', 'start');
  await step('explain', 'submit', { answerText: 'One turn', round: 1 });
  expect((await step('explain', 'finish')).explain.summary).toBe(
    'Check the link',
  );
  expect((await step('apply', 'start')).apply.scenario).toContain(
    'Teach a class',
  );
  expect((await step('apply', 'skip')).currentStep).toBe('consolidation');
  await step('reclaim', 'submit', { answerText: 'Should be exempt' }, 409);
  expect(
    db.prepare('SELECT count(*) AS total FROM review_items').get()?.total,
  ).toBe(0);
  expect(hits.length).toBeGreaterThan(0);
});

it('rejects out-of-range rounds and accepts model closure on round one', async () => {
  await mode('full');
  await step('free_recall', 'skip');
  await step('explain', 'start');
  const openingHits = hits.length;
  expect(openingHits).toBeGreaterThan(0);
  for (const round of [0, 3])
    await step('explain', 'submit', { answerText: 'Invalid', round }, 400);
  expect(hits).toHaveLength(openingHits);
  expect((await state()).explain.turns).toEqual([]);
  const closed = await step('explain', 'submit', {
    answerText: 'Clear in one',
    round: 1,
  });
  expect(hits).toHaveLength(openingHits + 1);
  expect(closed).toMatchObject({
    currentStep: 'apply',
    explain: {
      summary: 'Check the link',
      turns: [{ round: 1, shouldClose: true, followUpQuestion: null }],
    },
  });
});

it('does not extract an intention from an apply answer with no explicit intention', async () => {
  await mode('full');
  await step('free_recall', 'skip');
  await step('explain', 'skip');
  await step('apply', 'start');
  const answerText = '如果遇到这个问题，我就先画图';
  const applied = await step('apply', 'submit', {
    answerText,
    implementationIntention: null,
  });
  expect(applied).toMatchObject({
    statuses: { apply: 'completed' },
    apply: { draftAnswerText: answerText, implementationIntention: null },
  });
  expect(await request('/v1/books/book/learning-records')).toMatchObject({
    implementationIntentions: [],
  });
  expect(
    db
      .prepare(
        "SELECT takeaway_json FROM learning_events WHERE event_type = 'post_apply'",
      )
      .get(),
  ).toEqual({ takeaway_json: null });
});

it('restores pending recall after a restart and applies the locked quota and point exclusions', async () => {
  db.exec('UPDATE books SET prep_denominator_locked=1,active_l2_denominator=1');
  await mode('full');
  await step('free_recall', 'save_draft', { answerText: 'old draft' });
  await request(modePath, { mode: 'fast', reset: true });
  expect((await state()).freeRecall.draftAnswerText).toBe('');
  const verdict = await submit();
  expect(verdict.modelUsed).toBe('reader-deep');
  expect(hits.length).toBeGreaterThan(0);
  await server.stop();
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
  expect((await state()).freeRecall.pendingVerdict).toEqual(verdict);
  const body = {
    eventId: verdict.eventId,
    requestId: 'quota',
    adjustments: { three: 'disable' },
  };
  db.exec("UPDATE knowledge_objects SET status='disabled' WHERE id='one'");
  await request(confirmPath, body, 409);
  expect(reps()).toBeUndefined();
  db.exec("UPDATE knowledge_objects SET status='candidate' WHERE id='one'");
  const result = await request<ConfirmFreeRecallResponse>(confirmPath, body);
  expect(result.results.map((point) => point.finalStatus)).toEqual([
    'judged',
    'paused_quota',
    'disabled',
  ]);
  expect(result.results[2]?.stateWrite).toBe(false);
  expect((await state()).consolidation.verdictCounts.disabled).toBe(2);
});

it('returns gray mastery for blank or missing review state during consolidation', async () => {
  await judgeCheckpoint();
  db.exec(
    "UPDATE review_items SET fsrs_state_json='' WHERE knowledge_object_id='one'",
  );
  const { consolidation } = await state();
  expect(
    consolidation.objects.find((object) => object.objectId === 'one'),
  ).toMatchObject({ masteryScore: null, masteryColor: 'gray' });
  expect(
    consolidation.objects.find((object) => object.objectId === 'two'),
  ).toMatchObject({ masteryScore: null, masteryColor: 'gray' });
  expect(
    consolidation.objects.find((object) => object.objectId === 'four'),
  ).toMatchObject({
    status: 'disabled',
    masteryScore: null,
    masteryColor: 'gray',
  });
});

it('gates all model use and hides deleted books', async () => {
  await mode('fast');
  db.exec('UPDATE books SET allow_outbound_content=0');
  await submit(403);
  expect((await step('free_recall', 'skip')).currentStep).toBe('consolidation');
  db.exec("UPDATE books SET deleted_at='now'");
  await request(statePath, undefined, 404);
  expect(hits).toHaveLength(0);
});

it('grades via the mock ACP CLI using a verified prepared quote', async () => {
  db.exec(
    "UPDATE knowledge_objects SET status=CASE WHEN id='four' THEN 'candidate' ELSE 'disabled' END",
  );
  const log = join(root, 'acp.log');
  await request(
    '/v1/acp/providers',
    {
      id: 'acp',
      driver: 'agy',
      displayName: 'Local ACP',
      command: process.execPath,
      args: [
        resolve(import.meta.dirname, '../../test/mock-acp-cli.mjs'),
        'acp',
      ],
      envRaw: `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_LEARN_LOG="${log}"`,
    },
    201,
  );
  expect(await request('/v1/acp/providers/acp/test', {})).toMatchObject({
    ok: true,
  });
  await request(
    '/v1/models',
    {
      providerId: 'acp',
      modelId: 'gemini-2.5-pro',
      tier: 'deep',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
    },
    201,
  );
  await mode('fast');
  expect(
    await request(submitPath, {
      requestId: 'acp-post',
      model: 'gemini-2.5-pro',
      providerId: 'acp',
      answerText: 'Test myself',
    }),
  ).toMatchObject({
    pointJudgments: [
      { objectId: 'four', verdict: 'hit', evidenceSource: 'prepared' },
    ],
  });
  expect(readFileSync(log, 'utf8').trim().length).toBeGreaterThan(0);
});

it('orders legacy post-reading consolidation clusters by earliest anchor ascending', async () => {
  db.exec(
    `INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,extracted_at)
     VALUES ('book',2,'native','2','${source}','[]',1,'now'),('book',3,'native','3','${source}','[]',1,'now');`,
  );
  const anchorAt = (
    physicalPage: number,
    startOffset = 0,
    endOffset = source.length,
  ) =>
    JSON.stringify([
      {
        kind: 'quote',
        physicalPage,
        printedPage: String(physicalPage),
        layerType: 'native',
        quote: source.slice(startOffset, endOffset),
        startOffset,
        endOffset,
        contextBefore: '',
        contextAfter: '',
      },
    ]);
  // Move existing 'cluster' to page 3 with cluster_seq = 0.
  db.prepare(
    `UPDATE argument_clusters SET cluster_seq=0, anchors_json=? WHERE id='cluster'`,
  ).run(anchorAt(3));
  db.prepare(
    `INSERT INTO argument_clusters(id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,created_at,updated_at)
     VALUES ('c_early','book','chapter',2,'Early',?,'[]','["one"]','[]',3,'now','now'),
            ('c_mid','book','chapter',1,'Mid',?,'[]','["one"]','[]',4,'now','now')`,
  ).run(anchorAt(1), anchorAt(2));
  const data = await state();
  expect(data.consolidation.clusters.map((item) => item.clusterId)).toEqual([
    'c_early',
    'c_mid',
    'cluster',
  ]);
});

it('reclaims only answered guesses and preserves guesses even after a prior skip', async () => {
  db.prepare(
    `INSERT INTO questions(id,book_id,chapter_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
     VALUES ('five','book','chapter','pre_reading','Second pre-reading?','[{"objectId":"one","text":"Recall"}]','["one"]',?,'now')`,
  ).run(JSON.stringify([anchor]));

  // Skip first, then backfill only one of the two questions.
  await request(pre, { requestId: 'skip-first', action: 'skip' });
  const backfilled = await request<{ preReadingStatus: string }>(pre, {
    requestId: 'backfill-four',
    action: 'submit',
    answers: [{ questionId: 'four', answerText: 'Backfilled guess' }],
  });
  expect(backfilled.preReadingStatus).toBe('completed');
  expect((await state()).reclaim).toMatchObject({
    hasPreReadingGuesses: true,
    guesses: [
      {
        questionId: 'four',
        answerText: 'Backfilled guess',
        evidenceAnchors: [anchor],
      },
    ],
  });

  // Skipping after at least one question has been answered must be rejected with 409.
  const skipAfter = await request<{ error: { code: string } }>(
    pre,
    { requestId: 'skip-after', action: 'skip' },
    409,
  );
  expect(skipAfter.error.code).toBe('SUBMISSION_CONFLICT');
  expect((await state()).reclaim).toMatchObject({
    hasPreReadingGuesses: true,
    guesses: [
      {
        questionId: 'four',
        answerText: 'Backfilled guess',
        evidenceAnchors: [anchor],
      },
    ],
  });

  // Even if legacy persisted chapter state is marked skipped, non-empty answers must still be reclaimed.
  const rawProgress = db
    .prepare(
      "SELECT chapter_states_json FROM reading_progress WHERE book_id='book'",
    )
    .get() as { chapter_states_json: string };
  const parsedStates = JSON.parse(rawProgress.chapter_states_json) as Record<
    string,
    { preReadingStatus?: string }
  >;
  parsedStates.chapter = {
    ...parsedStates.chapter,
    preReadingStatus: 'skipped',
  };
  db.prepare(
    "UPDATE reading_progress SET chapter_states_json=? WHERE book_id='book'",
  ).run(JSON.stringify(parsedStates));
  expect((await state()).reclaim).toMatchObject({
    hasPreReadingGuesses: true,
    guesses: [
      {
        questionId: 'four',
        answerText: 'Backfilled guess',
        evidenceAnchors: [anchor],
      },
    ],
  });
});

it('keeps reclaim open for stance A, surfaces map questions+stance, and writes belief_reversal takeaway_json', async () => {
  const map = {
    schemaVer: 1,
    promptVersion: 'prep-questions.v4',
    generatedAt: '2026-12-26T00:00:00.000Z',
    questions: [
      {
        questionKey: 'pr-1',
        stem: '为什么费力的回想反而记得牢？',
        whyItMatters: null,
        evidenceAnchors: [],
      },
    ],
    stance: {
      questionKey: 'stance-1',
      stem: '重读还是自测更有效？',
      options: [
        { key: 'A', label: '重读' },
        { key: 'B', label: '自测' },
        { key: 'C', label: '暂无直觉' },
      ],
    },
  };
  db.prepare(
    `INSERT OR REPLACE INTO chapter_prep_states (chapter_id,book_id,status,pre_reading_map_json,updated_at)
     VALUES ('chapter','book','ready',?,'2026-12-26T00:00:00.000Z')`,
  ).run(JSON.stringify(map));
  await request('/v1/books/book/chapters/chapter/pre-reading', {
    action: 'stance',
    requestId: 'stance-req-1',
    stance: { key: 'A', reason: '平时都这么学' },
  });
  await mode('fast');
  await step('free_recall', 'skip');
  const openReclaim = await state();
  expect(openReclaim.currentStep).toBe('reclaim');
  expect(openReclaim.reclaim).toMatchObject({
    required: true,
    autoSkipped: false,
    stance: {
      stem: '重读还是自测更有效？',
      stanceKey: 'A',
      reason: '平时都这么学',
    },
    questions: [
      {
        questionKey: 'pr-1',
        stem: '为什么费力的回想反而记得牢？',
      },
    ],
  });
  const done = await step('reclaim', 'submit', {
    answerText: '原来主动回想比反复重读更有效。',
  });
  expect(done.currentStep).toBe('consolidation');
  const row = db
    .prepare(
      "SELECT takeaway_json FROM learning_events WHERE event_type='post_reclaim'",
    )
    .get() as { takeaway_json: string };
  expect(JSON.parse(row.takeaway_json)).toEqual({
    schemaVer: 1,
    kind: 'belief_reversal',
    title: '读前直觉 → 读后结论',
    body: '原来主动回想比反复重读更有效。',
    source: {
      chapterId: 'chapter',
      objectIds: [],
      noteId: null,
      anchorPage: null,
    },
  });
});
