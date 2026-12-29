import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  buildChapterCheckpointsRoute,
  buildCheckpointDraftRoute,
  buildCheckpointSubmitRoute,
  buildCheckpointConfirmRoute,
  buildCheckpointPreviewAdjustRoute,
  buildCheckpointHintRoute,
  buildCheckpointRescueRoute,
  buildCheckpointCreateThreadRoute,
  buildCheckpointDeleteThreadRoute,
  buildCheckpointBacktrackThreadRoute,
  buildCheckpointFollowupRoute,
  createManualClock,
  scheduleFsrsReview,
  VERDICT_FINALIZING_STATUS,
  VERDICT_RETRY_STATUS,
  type ChapterCheckpointsResponse,
  type ConfirmCheckpointResponse,
  type PendingCheckpointVerdict,
  type PreviewCheckpointAdjustResponse,
  type CheckpointItemView,
  type CheckpointFollowupStreamEvent,
  type CheckpointStreamEvent,
  type CreateCheckpointThreadResponse,
  type DeleteCheckpointThreadResponse,
  type BacktrackCheckpointThreadResponse,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from './server.ts';

const source = 'Memory becomes more durable through repeated retrieval.';
const anchor = {
  kind: 'quote',
  physicalPage: 1,
  printedPage: '1',
  layerType: 'native',
  quote: source,
  startOffset: 0,
  endOffset: source.length,
  contextBefore: '',
  contextAfter: '',
};
const chapter = buildChapterCheckpointsRoute('book', 'chapter');
const draft = buildCheckpointDraftRoute('book', 'group');
const preview = buildCheckpointPreviewAdjustRoute('book', 'group');
const confirm = buildCheckpointConfirmRoute('book', 'group');
const clock = createManualClock('2026-01-01T12:00:00Z');
let root: string,
  server: QianduServer,
  stub: Server,
  url: string,
  db: DatabaseSync;
let hits: { prompt: string; reasoningEffort?: string }[];
let omitPoints: number;
let missedObjectId: string | undefined;
let beforeResponse: (() => Promise<void>) | undefined;
let fenced: boolean;
let streamThought: string;
let chunkSize: number;
let afterThoughtChunk: (() => Promise<void>) | undefined;
let onUpstreamClose: (() => void) | undefined;
let followupText: string;
let followupThought: string;

interface SseFrame {
  readonly type: string;
  readonly data: CheckpointStreamEvent;
}
type FollowupDone = Extract<
  CheckpointFollowupStreamEvent,
  { readonly type: 'done' }
>;
function isFollowupDone(
  data: CheckpointStreamEvent | CheckpointFollowupStreamEvent,
): data is FollowupDone {
  return data.type === 'done' && 'userMessage' in data;
}
function parseSse(raw: string): SseFrame[] {
  return raw
    .split('\n\n')
    .filter((frame) => frame.includes('data: '))
    .map((frame) => ({
      type: /^event:\s*(.+)$/m.exec(frame)?.[1]?.trim() ?? '',
      data: JSON.parse(frame.slice(frame.indexOf('data: ') + 6).trim()),
    }));
}

async function request<Result = unknown>(
  path: string,
  body?: unknown,
  expected = 200,
) {
  const response = await fetch(url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(expected);
  if (expected >= 400)
    expect(result).toMatchObject({
      error: {
        code: (
          {
            400: 'VALIDATION_ERROR',
            403: 'FORBIDDEN',
            404: 'NOT_FOUND',
            409: 'SUBMISSION_CONFLICT',
            422: 'QUALITY_GATE_FAILED',
            503: 'MODEL_UNAVAILABLE',
          } as Record<number, string>
        )[expected],
      },
    });
  return result as Result;
}
async function submitStream(
  id = 'group',
  overrides: Record<string, unknown> = {},
  signal?: AbortSignal,
  answerText = 'Testing myself helps me recall later.',
) {
  const response = await fetch(url + buildCheckpointSubmitRoute('book', id), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify({ answerText, requestId: randomUUID(), ...overrides }),
    signal,
  });
  const contentType = response.headers.get('content-type') ?? '';
  const raw = await response.text();
  return {
    status: response.status,
    contentType,
    raw,
    frames: contentType.includes('text/event-stream') ? parseSse(raw) : [],
    headers: response.headers,
  };
}
const submit = async (
  id = 'group',
  expected = 200,
  answerText = 'Testing myself helps me recall later.',
  overrides: Record<string, unknown> = {},
) => {
  const result = await submitStream(id, overrides, undefined, answerText);
  if (expected >= 400 && result.status !== 200) {
    expect(result.status).toBe(expected);
    expect(result.contentType).toContain('application/json');
    expect(JSON.parse(result.raw)).toMatchObject({
      error: {
        code: (
          {
            400: 'VALIDATION_ERROR',
            403: 'FORBIDDEN',
            404: 'NOT_FOUND',
            409: 'SUBMISSION_CONFLICT',
            422: 'QUALITY_GATE_FAILED',
            503: 'MODEL_UNAVAILABLE',
          } as Record<number, string>
        )[expected],
      },
    });
    return undefined as unknown as PendingCheckpointVerdict;
  }
  expect(result.status, result.raw).toBe(200);
  expect(result.contentType).toContain('text/event-stream');
  const done = result.frames.find((frame) => frame.type === 'done');
  expect(done, result.raw).toBeDefined();
  return done!.data.type === 'done' ? done!.data.verdict : (undefined as never);
};
const count = (table: string) =>
  Number(db.prepare(`SELECT count(*) AS total FROM ${table}`).get()!.total);
const changes = () =>
  Number(db.prepare('SELECT total_changes() AS total').get()!.total);
const list = async () =>
  (await request<ChapterCheckpointsResponse>(chapter)).checkpoints;
async function judge(id: string, adjustments?: Record<string, string>) {
  const { eventId } = await submit(id);
  return request<ConfirmCheckpointResponse>(
    buildCheckpointConfirmRoute('book', id),
    { eventId, requestId: randomUUID(), adjustments },
  );
}

beforeEach(async () => {
  clock.set('2026-01-01T12:00:00Z');
  root = mkdtempSync(join(tmpdir(), 'qiandu-checkpoint-'));
  server = createQianduServer({
    clock,
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: root,
    gateway: { maxRetries: 0 },
  });
  url = (await server.start()).url;
  db = server.getDatabase()!.db;
  db.exec(`INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,allow_outbound_content,active_l2_denominator,created_at,updated_at)
    VALUES ('book','hash','Recall','book.pdf',1,'books/book.pdf',1,4,'now','now');
    INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
    VALUES ('chapter','book',0,'One',1,2,'1','2','outline',1,'now');
    INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,extracted_at)
    VALUES ('book',1,'native','1','${source}','[]',1,'now'),('book',2,'native','2','${source}','[]',1,'now');
    INSERT INTO argument_clusters(id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,created_at,updated_at)
    VALUES ('cluster','book','chapter',1,'Practice','[]','["unit1"]','["one","two","three"]','[]','now','now');`);
  for (const page of [1, 2]) {
    const text = JSON.stringify({ ...anchor, physicalPage: page });
    db.prepare(
      `INSERT INTO reading_units(id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,created_at)
      VALUES (?,'book','chapter',?,?,?,?,?,'now')`,
    ).run(`unit${page}`, page, text, text, page, page);
  }
  for (const id of ['one', 'two', 'three', 'four'])
    db.prepare(
      `INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,created_at,updated_at)
    VALUES (?,'book','chapter','claim',?,?,'now','now')`,
    ).run(id, `Statement ${id}`, JSON.stringify([anchor]));
  for (const id of ['single', 'group', 'repeat', 'next']) {
    const ids =
      id === 'group'
        ? ['one', 'two', 'three']
        : id === 'single'
          ? ['four']
          : ['one'];
    db.prepare(
      `INSERT INTO questions(id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
      VALUES (?,'book','chapter',?,?,'Why?',?,?,?,'now')`,
    ).run(
      id,
      id === 'group' ? 'cluster' : null,
      id === 'group' ? 'cluster_checkpoint' : 'single_checkpoint',
      JSON.stringify(ids.map((objectId) => ({ objectId, text: 'recall' }))),
      JSON.stringify(ids),
      JSON.stringify([{ ...anchor, physicalPage: 2 }]),
    );
  }
  hits = [];
  omitPoints = 0;
  missedObjectId = undefined;
  beforeResponse = undefined;
  fenced = false;
  streamThought = 'Weigh each coverage point against the answer.';
  followupText =
    '提取会迫使大脑重建路径，所以更牢固。（p. 1）你觉得哪一步最容易遗漏？';
  followupThought = 'Thinking through the follow-up question.';
  chunkSize = 24;
  afterThoughtChunk = undefined;
  onUpstreamClose = undefined;
  stub = createServer(async (req, res) => {
    res.on('close', () => {
      if (!res.writableEnded) onUpstreamClose?.();
    });
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages, reasoning_effort } = JSON.parse(body);
    const prompt: string = messages[0].content;
    hits.push({ prompt, reasoningEffort: reasoning_effort });
    await beforeResponse?.();
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!);
    const objects: { objectId: string }[] = input.coverageObjects;
    const evidenceAnchors = [
      { physicalPage: 1, quote: source },
      { physicalPage: 1, quote: 'Does not exist' },
    ];
    const grade = {
      overallFeedback: 'Well explained',
      pointJudgments: objects
        .slice(omitPoints-- > 0 ? 1 : 0)
        .reverse()
        .map(({ objectId }) => ({
          objectId,
          verdict: objectId === missedObjectId ? 'missed' : 'hit',
          feedback: 'Clear',
          verbatimCopyDetected: false,
          evidenceAnchors:
            objectId === 'two' ? [evidenceAnchors[1]] : evidenceAnchors,
        })),
    };
    if (res.destroyed || res.writableEnded) return;
    const isGrade = prompt.includes('Learn checkpoint grade');
    const isFollowup = prompt.includes('Learn checkpoint followup');
    const content = isGrade
      ? fenced
        ? `Nice work.\n\n\`\`\`qiandu-verdict\n${JSON.stringify(grade)}\n\`\`\``
        : JSON.stringify(grade)
      : isFollowup
        ? followupText
        : JSON.stringify({ text: `Help ${input.data.level}`, evidenceAnchors });
    const reasoning = isGrade
      ? streamThought
      : isFollowup
        ? followupThought
        : '';
    const pieces = (text: string) => {
      const chars = Array.from(text);
      const result: string[] = [];
      for (let index = 0; index < chars.length; index += chunkSize)
        result.push(chars.slice(index, index + chunkSize).join(''));
      return result;
    };
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
    });
    let wroteThought = false;
    for (const text of pieces(reasoning)) {
      if (wroteThought && afterThoughtChunk) await afterThoughtChunk();
      if (res.destroyed || res.writableEnded) return;
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: text } }] })}\n\n`,
      );
      wroteThought = true;
    }
    for (const text of pieces(content))
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
      );
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      })}\n\n`,
    );
    res.end('data: [DONE]\n\n');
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
  await request(
    '/v1/models',
    {
      providerId: 'loop',
      modelId: 'reader',
      tier: 'standard',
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

it('recovers a graded event after restart, previews without writes and permanently confirms once', async () => {
  const initial = changes();
  const items = await list();
  expect(changes()).toBe(initial);
  expect(items[0]).toMatchObject({
    questionId: 'group',
    status: 'not_reached',
    unitIds: ['unit1'],
    startAnchor: anchor,
    endAnchor: anchor,
  });
  expect(items[1]).toMatchObject({ questionId: 'single', unitIds: ['unit2'] });
  const { session } = await request<{ session: { id: string } }>(
    '/v1/books/book/sessions',
    { chapterId: 'chapter', stage: 'reading' },
  );
  await request(draft, {
    action: 'save_draft',
    answerText: 'notes',
    sessionId: session.id,
  });
  expect(await request(draft, { action: 'later' })).toMatchObject({
    draftAnswerText: 'notes',
    status: 'answering',
  });
  clock.advanceBy(3000);
  const verdict = await submit();
  expect(hits.length).toBeGreaterThan(0);
  expect(hits[0]?.prompt).toContain(source);
  expect(verdict).toMatchObject({
    modelUsed: 'reader',
    providerName: 'Local',
    wholeSuggestedRating: 'good',
    pointJudgments: [
      { objectId: 'one', evidenceSource: 'model', evidenceAnchors: [anchor] },
      { objectId: 'two', evidenceSource: 'prepared' },
      { objectId: 'three' },
    ],
  });
  const acceptedPreview = await request<PreviewCheckpointAdjustResponse>(
    preview,
    { eventId: verdict.eventId },
  );
  expect(verdict.previewResults).toEqual(acceptedPreview.results);
  expect(verdict.previewResults).toMatchObject([
    {
      objectId: 'one',
      finalRating: 'good',
      finalStatus: 'judged',
      stateWrite: true,
      masteryScore: 100,
      masteryColor: 'green',
    },
    { objectId: 'two', masteryScore: 100, masteryColor: 'green' },
    { objectId: 'three', masteryScore: 100, masteryColor: 'green' },
  ]);
  expect(count('review_items')).toBe(0);
  expect(
    db.prepare('SELECT confirmed_at,state_write FROM learning_events').get(),
  ).toEqual({ confirmed_at: null, state_write: 0 });
  await server.stop();
  url = (await server.start()).url;
  db = server.getDatabase()!.db;
  const before = changes();
  expect((await list())[0]!.pendingVerdict).toEqual(verdict);
  const input = {
    eventId: verdict.eventId,
    adjustments: { one: 'accept', two: 'downgrade_one', three: 'disable' },
  };
  const adjusted = await request<PreviewCheckpointAdjustResponse>(
    preview,
    input,
  );
  expect(adjusted.previewDueByObjectId.two).not.toBe(
    verdict.previewDueByObjectId.two,
  );
  expect(adjusted.previewDueByObjectId.three).toBeNull();
  expect(adjusted.results[0]).toMatchObject({
    objectId: 'one',
    masteryScore: verdict.previewResults![0]!.masteryScore,
    masteryColor: verdict.previewResults![0]!.masteryColor,
  });
  expect(adjusted.results[1]).toMatchObject({
    objectId: 'two',
    finalRating: 'hard',
    masteryScore: 100,
    masteryColor: 'green',
  });
  expect(adjusted.results[1]?.dueAt).not.toBe(
    verdict.previewResults![1]?.dueAt,
  );
  expect(adjusted.results[2]).toMatchObject({
    objectId: 'three',
    finalRating: null,
    finalStatus: 'disabled',
    stateWrite: false,
    dueAt: null,
    masteryScore: null,
    masteryColor: 'gray',
  });
  expect(changes() - before).toBe(0);
  const payload = { ...input, requestId: 'confirm' };
  const result = await request<ConfirmCheckpointResponse>(confirm, payload);
  expect(result.results).toEqual(adjusted.results);
  expect(result.results).toMatchObject([
    { finalRating: 'good', finalStatus: 'judged', masteryScore: 100 },
    { finalRating: 'hard', ratingSource: 'user_downgraded' },
    { finalStatus: 'disabled', stateWrite: false },
  ]);
  expect(count('review_items')).toBe(2);
  expect(count('review_logs')).toBe(2);
  const event = db.prepare('SELECT * FROM learning_events').get()!;
  expect(event).toMatchObject({
    session_id: session.id,
    confirmed_at: clock.toIsoString(),
    elapsed_ms: 3000,
    model_suggested_rating: 'good',
    final_rating: 'hard',
    rating_source: 'user_downgraded',
    state_write: 1,
    pending_draft_json: null,
  });
  expect(JSON.parse(String(event.explicit_exclusions_json))).toEqual([
    { objectId: 'three', reason: 'disabled' },
  ]);
  expect(JSON.parse(String(event.scheduler_before_json)).one.reps).toBe(0);
  expect(
    JSON.parse(String(event.scheduler_after_json)).two.scheduledDays,
  ).toBeGreaterThanOrEqual(1);
  expect((await list())[0]).toMatchObject({
    status: 'answered',
    confirmedSummary: {
      thought: streamThought,
      results: result.results,
      pointJudgments: [
        { objectId: 'one', verdict: 'hit' },
        { objectId: 'two', verdict: 'hit' },
        { objectId: 'three', statement: 'Statement three', verdict: 'hit' },
      ],
    },
    coverageObjects: [
      { lastVerdict: 'hit', lastRating: 'good' },
      { lastRating: 'hard' },
      { status: 'disabled' },
    ],
  });
  const confirmedEventBefore = db
    .prepare('SELECT * FROM learning_events WHERE id=?')
    .get(result.eventId);
  const reviewBefore = db
    .prepare('SELECT * FROM review_items ORDER BY knowledge_object_id')
    .all();
  expect(await request(confirm, payload)).toEqual({
    ...result,
    idempotentReplay: true,
  });
  await request(confirm, { ...payload, downgradeAll: true }, 409);
  await request(confirm, { ...payload, requestId: 'again' }, 409);
  const practice = await submit('group');
  expect(practice.eventId).not.toBe(result.eventId);
  expect(
    db.prepare('SELECT * FROM review_items ORDER BY knowledge_object_id').all(),
  ).toEqual(reviewBefore);
  expect(count('review_logs')).toBe(2);
  expect(
    db.prepare('SELECT * FROM learning_events WHERE id=?').get(result.eventId),
  ).toEqual(confirmedEventBefore);
  await request(
    confirm,
    { eventId: practice.eventId, requestId: 'practice-confirm' },
    409,
  );
  expect(
    db.prepare("SELECT used_count FROM questions WHERE id='group'").get()
      ?.used_count,
  ).toBe(1);
});

it('rejects upward adjustments, applies downgradeAll and allows excluding every point', async () => {
  const { eventId } = await submit();
  for (const action of ['easy', 'upgrade', 'good', 'upgrade_one']) {
    await request(
      confirm,
      { eventId, requestId: 'bad', adjustments: { one: action } },
      400,
    );
  }
  await request(preview, { eventId, adjustments: { foreign: 'accept' } }, 400);
  await request(confirm, { eventId, requestId: 'bad', rating: 'easy' }, 400);
  const response = await request<ConfirmCheckpointResponse>(confirm, {
    eventId,
    requestId: 'ok',
    downgradeAll: true,
  });
  expect(response.results.map((item) => item.finalRating)).toEqual([
    'hard',
    'hard',
    'hard',
  ]);
  await judge('single', { four: 'disable' });
  expect(count('review_items')).toBe(3);
  expect(
    db
      .prepare(
        "SELECT state_write,final_rating FROM learning_events WHERE question_id='single'",
      )
      .get(),
  ).toEqual({ state_write: 0, final_rating: null });
});

it('treats a downgrade of again as confirmation and keeps the whole rating', async () => {
  missedObjectId = 'one';
  const verdict = await submit();
  expect(verdict.wholeSuggestedRating).toBe('hard');
  expect(verdict.pointJudgments[0]?.suggestedRating).toBe('again');
  const input = {
    eventId: verdict.eventId,
    adjustments: { one: 'downgrade_one' },
  };
  const adjusted = await request<PreviewCheckpointAdjustResponse>(
    preview,
    input,
  );
  expect(adjusted.results[0]).toMatchObject({
    finalRating: 'again',
    ratingSource: 'user_confirmed',
  });
  const confirmed = await request<ConfirmCheckpointResponse>(confirm, {
    ...input,
    requestId: randomUUID(),
  });
  expect(confirmed.results).toEqual(adjusted.results);
  expect(
    db.prepare('SELECT final_rating,rating_source FROM learning_events').get(),
  ).toEqual({ final_rating: 'hard', rating_source: 'user_confirmed' });
});

it('caps scaffolded answers, closes full and direct explanations, and leaves skipped points gray', async () => {
  await request(
    buildCheckpointHintRoute('book', 'group'),
    { requestId: 'jump', level: 'keywords' },
    409,
  );
  for (const id of ['group', 'single']) {
    for (const level of ['direction', 'keywords', 'half_answer']) {
      const response = await request<CheckpointItemView>(
        buildCheckpointHintRoute('book', id),
        { level, requestId: randomUUID() },
      );
      expect(response.hintLevel).toBe(level);
      expect(response.hintsReceived.at(-1)).not.toHaveProperty('at');
      expect(response.hintTrace.at(-1)).toEqual({
        level,
        requestedAt: clock.toIsoString(),
      });
    }
  }
  const graded = await submit();
  expect(graded.wholeSuggestedRating).toBe('hard');
  expect(graded.pointJudgments.map((point) => point.suggestedRating)).toEqual([
    'hard',
    'hard',
    'hard',
  ]);
  for (const id of ['single', 'repeat']) {
    const path =
      id === 'single'
        ? buildCheckpointHintRoute('book', id)
        : buildCheckpointRescueRoute('book', id);
    const result = await request<CheckpointItemView>(path, {
      requestId: randomUUID(),
    });
    expect(result).toMatchObject({
      status: 'rescued',
      pendingVerdict: null,
      confirmedSummary: { stateWrite: false },
    });
    expect(result.rescueExplanation).toEqual({
      level: 'full_answer',
      text: 'Help full_answer',
      evidenceAnchors: [anchor],
      evidenceSource: 'model',
      requestedAt: clock.toIsoString(),
    });
    if (id === 'single') {
      expect(result.hintLevel).toBe('full_answer');
      expect(result.hintsReceived.at(-1)).toEqual(result.rescueExplanation);
    } else {
      expect(result).toMatchObject({
        hintLevel: 'none',
        hintTrace: [],
        hintsReceived: [],
      });
      expect(
        db
          .prepare(
            'SELECT hint_level,hint_trace_json FROM learning_events WHERE question_id=?',
          )
          .get(id),
      ).toEqual({ hint_level: 'none', hint_trace_json: '[]' });
    }
    expect((await list()).find((item) => item.questionId === id)).toEqual(
      result,
    );
    await submit(id, 409);
    await request(
      buildCheckpointHintRoute('book', id),
      { requestId: randomUUID() },
      409,
    );
    await request(
      buildCheckpointConfirmRoute('book', id),
      { requestId: randomUUID(), eventId: result.confirmedSummary!.eventId },
      409,
    );
  }
  expect(hits.length).toBe(9);
  expect(hits.at(-1)?.prompt).toContain('Learn checkpoint rescue');
  const path = buildCheckpointDraftRoute('book', 'next');
  await request(path, { action: 'answering', answerText: 'work' });
  expect(await request(path, { action: 'skip' })).toMatchObject({
    status: 'skipped',
    draftAnswerText: '',
    confirmedSummary: { stateWrite: false },
  });
  expect(count('review_items')).toBe(0);
  expect(count('review_logs')).toBe(0);
  expect(
    count(
      "learning_events WHERE hint_level='full_answer' AND confirmed_at IS NOT NULL AND state_write=0",
    ),
  ).toBe(1);
});

it('preserves progressive hints when a reader requests direct rescue', async () => {
  const path = buildCheckpointHintRoute('book', 'group');
  await request(path, { requestId: randomUUID() });
  const hints = await request<CheckpointItemView>(path, {
    requestId: randomUUID(),
  });
  clock.advanceBy(1000);
  const rescued = await request<CheckpointItemView>(
    buildCheckpointRescueRoute('book', 'group'),
    { requestId: randomUUID() },
  );
  expect(rescued).toMatchObject({
    status: 'rescued',
    hintLevel: 'keywords',
    hintTrace: hints.hintTrace,
    hintsReceived: hints.hintsReceived,
    rescueExplanation: {
      level: 'full_answer',
      requestedAt: clock.toIsoString(),
    },
  });
  expect((await list())[0]).toEqual(rescued);
});

it('enforces dynamic denominator regardless of legacy lock flag and preserves existing activations', async () => {
  db.exec('UPDATE books SET active_l2_denominator=1,prep_denominator_locked=0');
  const first = await judge('group');
  expect(first.results.map((point) => point.finalStatus)).toEqual([
    'judged',
    'paused_quota',
    'paused_quota',
  ]);
  db.exec('UPDATE books SET active_l2_denominator=1,prep_denominator_locked=1');
  const pending = await submit('single');
  const path = buildCheckpointPreviewAdjustRoute('book', 'single');
  expect(await request(path, { eventId: pending.eventId })).toMatchObject({
    results: [{ finalStatus: 'paused_quota' }],
  });
  expect(
    await request(buildCheckpointConfirmRoute('book', 'single'), {
      eventId: pending.eventId,
      requestId: 'fourth',
    }),
  ).toMatchObject({
    results: [{ finalStatus: 'paused_quota', stateWrite: true }],
  });
  db.exec('UPDATE books SET active_l2_denominator=1');
  expect((await judge('repeat')).results[0]!.finalStatus).toBe('judged');
  db.exec("UPDATE knowledge_objects SET status='scheduled' WHERE id='one'");
  expect((await judge('next')).results[0]!.finalStatus).toBe('scheduled');
  expect(count('review_items')).toBe(4);
  expect(hits.length).toBe(4);
});

it('applies the 500 hard cap in fixed coverage order and excludes orphans', async () => {
  db.exec(`UPDATE books SET active_l2_denominator=1000;
    WITH RECURSIVE seq(number) AS (VALUES(1) UNION ALL SELECT number+1 FROM seq WHERE number<500)
    INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,created_at,updated_at,status,is_orphaned)
    SELECT 'old'||number,'book','chapter','concept','old','[]','now','now','judged',number=500 FROM seq;
    UPDATE knowledge_objects SET is_orphaned=1 WHERE id='three'`);
  expect(
    (await judge('group')).results.map((point) => [
      point.objectId,
      point.finalStatus,
    ]),
  ).toEqual([
    ['one', 'judged'],
    ['two', 'paused_quota'],
  ]);
  expect(count('review_logs')).toBe(2);
});

it('reschedules from the same-day baseline and advances reps on a new day', async () => {
  const read = () =>
    db
      .prepare(
        `SELECT json_extract(fsrs_state_json,'$.reps') AS reps,fsrs_state_json AS state,baseline_before_today_json AS baseline,
    last_judged_local_day AS day,state_version,last_rating FROM review_items WHERE knowledge_object_id='one'`,
      )
      .get()!;
  await judge('group');
  const initial = read();
  clock.advanceBy(3600000);
  await judge('repeat', { one: 'downgrade_one' });
  const second = read();
  expect(second).toMatchObject({
    baseline: initial.baseline,
    reps: 1,
    state_version: 2,
    last_rating: 'hard',
    day: '2026-01-01',
  });
  expect(second.state).not.toEqual(initial.state);
  clock.advanceBy(86400000);
  await judge('next');
  expect(read()).toMatchObject({
    baseline: second.state,
    reps: 2,
    state_version: 3,
    day: '2026-01-02',
  });
  const history = db
    .prepare(
      `SELECT scheduler_before_json AS before,scheduler_after_json AS after FROM review_logs
    JOIN review_items ON review_items.id=review_item_id WHERE knowledge_object_id='one' ORDER BY reviewed_at`,
    )
    .all();
  expect(history).toEqual([
    { before: initial.baseline, after: initial.state },
    { before: initial.baseline, after: second.state },
    { before: second.state, after: read().state },
  ]);
});

it('uses session reasoning and the book language for hints and grading', async () => {
  db.exec("UPDATE books SET qa_language='book'");
  const { session } = await request<{ session: { id: string } }>(
    '/v1/books/book/sessions',
    { chapterId: 'chapter', stage: 'reading' },
  );
  const options = { sessionId: session.id, reasoningLevel: 'high' };
  await request(buildCheckpointHintRoute('book', 'group'), {
    ...options,
    requestId: randomUUID(),
  });
  const graded = await submit('group', 200, 'Retrieval helps.', options);
  expect(graded.reasoningLevel).toBe('high');
  expect(hits).toHaveLength(2);
  for (const { prompt, reasoningEffort } of hits) {
    expect(reasoningEffort).toBe('high');
    expect(prompt).toContain("in the book's original language");
    expect(prompt).toContain('"qaLanguage":"book"');
  }
  expect((await submit('single')).reasoningLevel).toBe('medium');
});

const nudge = '回答大段接近原文摘抄，试着用自己的话概括效果更好';

it('retries omitted coverage once, caps copied source text, and rejects repeated invalid output', async () => {
  omitPoints = 1;
  const result = await submit('group', 200, source);
  expect(hits).toHaveLength(2);
  expect(hits[1]?.prompt).toContain('Correct validation errors');
  expect(result.pointJudgments).toHaveLength(3);
  for (const point of result.pointJudgments)
    expect(point).toMatchObject({
      verbatimCopyDetected: true,
      verdict: 'partial',
      suggestedRating: 'hard',
      feedback: `Clear ${nudge}`,
    });
  omitPoints = 2;
  const failed = await submitStream('single');
  expect(failed.status).toBe(200);
  expect(failed.contentType).toContain('text/event-stream');
  const error = failed.frames.find((frame) => frame.type === 'error');
  expect(error?.data).toMatchObject({
    type: 'error',
    error: {
      error: { code: 'QUALITY_GATE_FAILED', retryable: true },
    },
  });
  expect(failed.raw).not.toContain('overallFeedback');
  expect(failed.raw).not.toContain('qiandu-verdict');
  expect(failed.frames.some((frame) => frame.type === 'text_delta')).toBe(
    false,
  );
  expect(hits.length).toBe(4);
  expect(count('learning_events')).toBe(1);
});

const extraPage =
  'retrieval strengthens memory. Spacing practice improves recall.';
function addExtraPage() {
  db.exec(`INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,extracted_at)
    VALUES ('book',3,'native','3','${extraPage}','[]',1,'now')`);
  db.prepare("UPDATE knowledge_objects SET anchors_json=? WHERE id='four'").run(
    JSON.stringify([
      {
        ...anchor,
        physicalPage: 3,
        printedPage: '3',
        quote: 'retrieval\nstrengthens memory.',
        endOffset: 'retrieval strengthens memory.'.length,
      },
    ]),
  );
}

it.each([
  ['a short quote', 'Spacing practice improves recall.'],
  [
    'a quote below the span threshold',
    'I remember that retrieval strengthens memory.',
  ],
  [
    'a long quote below half of the answer',
    `${extraPage} I think the spacing part matters most because it gives the brain time to forget a little and then rebuild.`,
  ],
])('keeps %s at hit', async (_name, answer) => {
  addExtraPage();
  const result = await submit('single', 200, answer);
  expect(result.pointJudgments[0], answer).toMatchObject({
    verbatimCopyDetected: false,
    verdict: 'hit',
    suggestedRating: 'good',
    feedback: 'Clear',
  });
});

it('caps a copied passage from an extra page with the gentle nudge', async () => {
  addExtraPage();
  const result = await submit('single', 200, extraPage);
  expect(result.pointJudgments[0]).toMatchObject({
    verbatimCopyDetected: true,
    verdict: 'partial',
    suggestedRating: 'hard',
    feedback: `Clear ${nudge}`,
  });
});

it('accepts Markdown with a trailing verdict fence and legacy pure JSON', async () => {
  fenced = true;
  const streamed = await submit('single');
  expect(streamed.overallFeedback).toBe('Nice work.');
  expect(streamed.pointJudgments).toMatchObject([
    { objectId: 'four', verdict: 'hit', feedback: 'Clear' },
  ]);
  fenced = false;
  const legacy = await submit('group');
  expect(legacy.overallFeedback).toBe('Well explained');
  expect(legacy.pointJudgments).toHaveLength(3);
  expect(hits).toHaveLength(2);
});

it('rejects stale, unauthorized, disabled and deleted books before calling the model', async () => {
  await judge('single');
  db.exec('UPDATE argument_clusters SET stale=1');
  await submit('group', 409);
  await request(
    buildCheckpointHintRoute('book', 'group'),
    { requestId: 'hint' },
    409,
  );
  await request(
    buildCheckpointRescueRoute('book', 'group'),
    { requestId: 'rescue' },
    409,
  );
  db.exec(
    'UPDATE argument_clusters SET stale=0;UPDATE books SET allow_outbound_content=0',
  );
  await submit('group', 403);
  db.exec(
    'UPDATE books SET allow_outbound_content=1;UPDATE runtime_settings SET ai_enabled=0',
  );
  await submit('group', 503);
  db.exec("UPDATE books SET deleted_at='2026-01-01'");
  await request(chapter, undefined, 404);
  await submit('group', 404);
  expect(hits).toHaveLength(1);
});

it('does not overwrite a concurrent skip when grading returns', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  beforeResponse = () => {
    started.resolve();
    return release.promise;
  };
  const grading = submitStream('group');
  await started.promise;
  try {
    await request(draft, { action: 'skip' });
  } finally {
    release.resolve();
  }
  const graded = await grading;
  expect(graded.status).toBe(200);
  expect(
    graded.frames.find((frame) => frame.type === 'error')?.data,
  ).toMatchObject({
    type: 'error',
    error: {
      error: { code: 'SUBMISSION_CONFLICT' },
    },
  });
  expect(graded.frames.find((frame) => frame.type === 'done')).toBeUndefined();
  expect(hits.length).toBe(1);
  expect((await list())[0]).toMatchObject({
    status: 'skipped',
    pendingVerdict: null,
  });
  expect(count('learning_events')).toBe(1);
});

it('uses the configured timezone and retention and replays the original result after another judgment', async () => {
  clock.set('2026-01-02T02:00:00Z');
  db.exec(
    "UPDATE runtime_settings SET timezone='America/Los_Angeles',target_retention=0.9",
  );
  const { eventId } = await submit();
  const input = { eventId, requestId: 'time-test' };
  const result = await request<ConfirmCheckpointResponse>(confirm, input);
  expect(
    db.prepare('SELECT local_day,tz_offset FROM learning_events').get(),
  ).toEqual({ local_day: '2026-01-01', tz_offset: -480 });
  db.exec("UPDATE runtime_settings SET timezone='UTC',target_retention=0.75");
  clock.advanceBy(86400000);
  const later = await judge('repeat', { one: 'downgrade_one' });
  expect(later.results[0]!.dueAt).not.toEqual(result.results[0]!.dueAt);
  db.exec('UPDATE argument_clusters SET stale=1');
  expect((await list())[0]).toMatchObject({
    stale: true,
    confirmedSummary: { results: result.results },
  });
  expect(await request(confirm, input)).toEqual({
    ...result,
    idempotentReplay: true,
  });
});

it('previews and confirms a legacy pending verdict that predates preview result scores', async () => {
  const { eventId } = await submit();
  const row = db
    .prepare(
      "SELECT pending_draft_json FROM learning_events WHERE question_id='group'",
    )
    .get()!;
  const legacy = JSON.parse(String(row.pending_draft_json));
  delete legacy.previewResults;
  db.prepare(
    "UPDATE learning_events SET pending_draft_json=? WHERE question_id='group'",
  ).run(JSON.stringify(legacy));
  expect((await list())[0]!.pendingVerdict).toEqual(legacy);
  const previewResult = await request<PreviewCheckpointAdjustResponse>(
    preview,
    { eventId, adjustments: { two: 'disable' } },
  );
  expect(
    previewResult.results.find((result) => result.objectId === 'two'),
  ).toMatchObject({
    finalRating: null,
    dueAt: null,
    masteryScore: null,
    masteryColor: 'gray',
  });
  const confirmed = await request<ConfirmCheckpointResponse>(confirm, {
    eventId,
    requestId: randomUUID(),
    adjustments: { two: 'disable' },
  });
  expect(confirmed.results).toEqual(previewResult.results);
});

it('streams thought and reader Markdown before done, then persists thought across reload and confirm', async () => {
  fenced = true;
  chunkSize = 1;
  streamThought = '先对照回答和三个知识点，再整理逐点判定。';
  const result = await submitStream('group');
  expect(result.status).toBe(200);
  expect(result.contentType).toContain('text/event-stream');
  expect(result.headers.get('cache-control')).toBe('no-store');
  const types = result.frames.map((frame) => frame.type);
  expect(types.at(-1)).toBe('done');
  expect(types.indexOf('thought_delta')).toBe(0);
  expect(types.indexOf('status')).toBeGreaterThan(types.indexOf('text_delta'));
  const thought = result.frames
    .filter((frame) => frame.type === 'thought_delta')
    .map((frame) =>
      frame.data.type === 'thought_delta' ? frame.data.text : '',
    )
    .join('');
  const feedback = result.frames
    .filter((frame) => frame.type === 'text_delta')
    .map((frame) => (frame.data.type === 'text_delta' ? frame.data.text : ''))
    .join('');
  expect(thought).toBe(streamThought);
  expect(feedback.trim()).toBe('Nice work.');
  expect(
    result.frames
      .filter((frame) => frame.type === 'status')
      .map((frame) => (frame.data.type === 'status' ? frame.data.message : '')),
  ).toEqual([VERDICT_FINALIZING_STATUS]);
  for (const frame of result.frames) {
    if (frame.type === 'done') continue;
    const serialized = JSON.stringify(frame.data);
    expect(serialized).not.toContain('qiandu-verdict');
    expect(serialized).not.toContain('overallFeedback');
    expect(serialized).not.toContain('pointJudgments');
  }
  const done = result.frames.at(-1)!.data;
  expect(done.type).toBe('done');
  if (done.type === 'done') {
    expect(done.verdict).toMatchObject({
      thought: streamThought,
      overallFeedback: 'Nice work.',
    });
    expect(done.verdict.pointJudgments).toHaveLength(3);
  }
  const row = db
    .prepare(
      "SELECT thought, pending_draft_json FROM learning_events WHERE question_id='group'",
    )
    .get() as { thought: string; pending_draft_json: string };
  expect(row.thought).toBe(streamThought);
  expect(JSON.parse(row.pending_draft_json).thought).toBe(streamThought);
  await server.stop();
  url = (await server.start()).url;
  db = server.getDatabase()!.db;
  const reloaded = (await list()).find((item) => item.questionId === 'group')!;
  expect(reloaded.pendingVerdict?.thought).toBe(streamThought);
  const confirmed = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: reloaded.pendingVerdict!.eventId,
    requestId: randomUUID(),
  });
  expect(confirmed.results).toHaveLength(3);
  const answered = (await list()).find((item) => item.questionId === 'group')!;
  expect(answered.confirmedSummary?.thought).toBe(streamThought);
});

it('streams thought while withholding pure JSON and emits finalizing status', async () => {
  chunkSize = 3;
  const result = await submitStream('single');
  expect(result.status).toBe(200);
  expect(result.contentType).toContain('text/event-stream');
  expect(result.frames.filter((frame) => frame.type === 'text_delta')).toEqual(
    [],
  );
  expect(
    result.frames
      .filter((frame) => frame.type === 'status')
      .map((frame) => (frame.data.type === 'status' ? frame.data.message : '')),
  ).toEqual([VERDICT_FINALIZING_STATUS]);
  for (const frame of result.frames) {
    if (frame.type === 'done' || frame.type === 'thought_delta') continue;
    const serialized = JSON.stringify(frame.data);
    expect(serialized).not.toContain('overallFeedback');
    expect(serialized).not.toContain('pointJudgments');
    if (frame.data.type === 'text_delta')
      expect(frame.data.text).not.toContain('{');
  }
  const done = result.frames.at(-1)!.data;
  expect(done.type === 'done' && done.verdict.thought).toBe(streamThought);
});

it('retries malformed fenced verdicts without leaking raw JSON and returns a retryable error event', async () => {
  fenced = true;
  omitPoints = 2;
  chunkSize = 1;
  const before = count('learning_events');
  const result = await submitStream('single');
  expect(result.status).toBe(200);
  expect(result.contentType).toContain('text/event-stream');
  expect(hits).toHaveLength(2);
  expect(result.frames.at(-1)?.type).toBe('error');
  expect(result.frames.at(-1)?.data).toMatchObject({
    type: 'error',
    error: {
      error: {
        code: 'QUALITY_GATE_FAILED',
        category: 'task_failed',
        retryable: true,
      },
    },
  });
  const statuses = result.frames
    .filter((frame) => frame.type === 'status')
    .map((frame) => (frame.data.type === 'status' ? frame.data.message : ''));
  expect(statuses).toContain(VERDICT_RETRY_STATUS);
  expect(
    statuses.filter((message) => message === VERDICT_FINALIZING_STATUS),
  ).toHaveLength(2);
  expect(result.frames.some((frame) => frame.type === 'done')).toBe(false);
  for (const frame of result.frames) {
    if (frame.type === 'error') continue;
    const serialized = JSON.stringify(frame.data);
    expect(serialized).not.toContain('qiandu-verdict');
    expect(serialized).not.toContain('overallFeedback');
    expect(serialized).not.toContain('pointJudgments');
  }
  expect(count('learning_events')).toBe(before);
  expect(count('review_items')).toBe(0);
  expect(
    (await list()).find((item) => item.questionId === 'single'),
  ).toMatchObject({
    status: 'not_reached',
    pendingVerdict: null,
    confirmedSummary: null,
  });
});

it('rejects invalid body and model selection with JSON before starting a stream', async () => {
  const before = hits.length;
  const invalidBody = await submitStream('group', { answerText: '   ' });
  expect(invalidBody.status).toBe(400);
  expect(invalidBody.contentType).toContain('application/json');
  expect(JSON.parse(invalidBody.raw)).toMatchObject({
    error: { code: 'VALIDATION_ERROR', category: 'network' },
  });
  const missingModel = await submitStream('group', { model: 'missing-model' });
  expect(missingModel.status).toBe(503);
  expect(missingModel.contentType).toContain('application/json');
  expect(JSON.parse(missingModel.raw)).toMatchObject({
    error: { code: 'MODEL_UNAVAILABLE', canSwitchModel: true },
  });
  const badReasoning = await submitStream('single', { reasoningLevel: 'max' });
  expect(badReasoning.status).toBe(400);
  expect(badReasoning.contentType).toContain('application/json');
  expect(JSON.parse(badReasoning.raw)).toMatchObject({
    error: { code: 'VALIDATION_ERROR', category: 'model_unavailable' },
  });
  expect(hits.length).toBe(before);
  expect(count('learning_events')).toBe(0);
});

it('aborts grading on mid-stream client disconnect without persisting state', async () => {
  chunkSize = 4;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const upstreamClosed = Promise.withResolvers<void>();
  afterThoughtChunk = () => {
    reached.resolve();
    return release.promise;
  };
  onUpstreamClose = () => upstreamClosed.resolve();
  const controller = new AbortController();
  const response = await fetch(
    url + buildCheckpointSubmitRoute('book', 'group'),
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        answerText: 'Testing myself helps me recall later.',
        requestId: randomUUID(),
      }),
      signal: controller.signal,
    },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const first = await reader.read();
  expect(decoder.decode(first.value)).toContain('event: thought_delta');
  await reached.promise;
  controller.abort();
  await reader.cancel().catch(() => undefined);
  await Promise.race([
    upstreamClosed.promise,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error('upstream was not aborted')), 3000),
    ),
  ]);
  release.resolve();
  await expect
    .poll(
      () =>
        Number(
          db
            .prepare(
              "SELECT count(*) AS total FROM learning_events WHERE question_id='group'",
            )
            .get()!.total,
        ),
      { timeout: 3000 },
    )
    .toBe(0);
  expect(hits).toHaveLength(1);
  expect(
    (await list()).find((item) => item.questionId === 'group'),
  ).toMatchObject({
    status: 'not_reached',
    pendingVerdict: null,
    confirmedSummary: null,
    draftAnswerText: '',
  });
});

it('grades over Mock ACP CLI with no tool calls', async () => {
  const log = join(root, 'learn.log');
  await request(
    '/v1/acp/providers',
    {
      id: 'local-acp',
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
  expect(await request('/v1/acp/providers/local-acp/test', {})).toMatchObject({
    ok: true,
    toolCallCount: 0,
  });
  await request(
    '/v1/models',
    {
      providerId: 'local-acp',
      modelId: 'gemini-2.5-pro',
      tier: 'standard',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
    },
    201,
  );
  expect(
    await submit('single', 200, 'test myself', {
      requestId: 'acp-learn',
      model: 'gemini-2.5-pro',
      providerId: 'local-acp',
    }),
  ).toMatchObject({
    modelUsed: 'gemini-2.5-pro',
    pointJudgments: [{ objectId: 'four', verdict: 'hit' }],
  });
  expect(readFileSync(log, 'utf8').trim().length).toBeGreaterThan(0);
  const acquired = await server
    .getAcpProcessManager()!
    .acquireProcess('local-acp');
  try {
    expect(acquired.process.client.getGuardrailStats().toolCallCount).toBe(0);
  } finally {
    acquired.release();
  }
});

async function methodRequest<Result = unknown>(
  path: string,
  method: string,
  body?: unknown,
  expected = 200,
  headers: Record<string, string> = {},
) {
  const response = await fetch(url + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await response.text();
  const parsed = raw ? (JSON.parse(raw) as Result) : (null as Result);
  expect(response.status, raw).toBe(expected);
  if (expected >= 400)
    expect(parsed).toMatchObject({
      error: {
        code: (
          {
            400: 'VALIDATION_ERROR',
            403: 'FORBIDDEN',
            404: 'NOT_FOUND',
            405: 'VALIDATION_ERROR',
            409: 'SUBMISSION_CONFLICT',
            415: 'VALIDATION_ERROR',
          } as Record<number, string>
        )[expected],
      },
    });
  return {
    result: parsed,
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    raw,
  };
}

async function followupStreamRequest(
  id: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const response = await fetch(url + buildCheckpointFollowupRoute('book', id), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify({ requestId: randomUUID(), ...body }),
    signal,
  });
  const contentType = response.headers.get('content-type') ?? '';
  const raw = await response.text();
  return {
    status: response.status,
    contentType,
    raw,
    frames: (contentType.includes('text/event-stream')
      ? parseSse(raw)
      : []) as unknown as Array<{
      type: string;
      data: CheckpointStreamEvent | CheckpointFollowupStreamEvent;
    }>,
  };
}

it('creates and deletes unconfirmed checkpoint threads while keeping confirmed threads and chat tables isolated', async () => {
  const createPath = buildCheckpointCreateThreadRoute('book', 'group');
  const rawFirst = await fetch(url + createPath, { method: 'POST' });
  expect(rawFirst.status).toBe(200);
  const first = (await rawFirst.json()) as CreateCheckpointThreadResponse;
  expect(first.thread).toMatchObject({
    seq: 1,
    title: '对话 1',
    parentThreadId: null,
    forkedBeforeMessageId: null,
    isConfirmed: false,
    pendingVerdict: null,
    confirmedSummary: null,
    messages: [],
  });
  expect(first.checkpoint.activeThreadId).toBe(first.threadId);
  expect(first.checkpoint.threads).toHaveLength(1);
  const second = await request<CreateCheckpointThreadResponse>(createPath, {});
  expect(second.thread).toMatchObject({ seq: 2, title: '对话 2' });
  expect(second.checkpoint.activeThreadId).toBe(second.threadId);
  const deletedSecond = await methodRequest<DeleteCheckpointThreadResponse>(
    buildCheckpointDeleteThreadRoute('book', 'group', second.threadId),
    'DELETE',
  );
  expect(deletedSecond.result.checkpoint.threads.map((t) => t.id)).toEqual([
    first.threadId,
  ]);
  expect(deletedSecond.result.activeThreadId).toBe(first.threadId);
  expect(count('checkpoint_threads')).toBe(1);

  const verdict = await submit('group', 200, undefined, {
    threadId: first.threadId,
  });
  const afterSubmit = (await list())[0]!;
  const firstThread = afterSubmit.threads.find((t) => t.id === first.threadId)!;
  expect(firstThread.messages).toHaveLength(2);
  expect(firstThread.messages[0]).toMatchObject({
    role: 'user',
    intent: 'answer',
    content: 'Testing myself helps me recall later.',
    thought: null,
    evidenceAnchors: [],
    learningEventId: null,
    modelMeta: null,
  });
  expect(firstThread.messages[1]).toMatchObject({
    role: 'assistant',
    intent: 'grade_feedback',
    content: 'Well explained',
    thought: streamThought,
    learningEventId: verdict.eventId,
  });
  expect(firstThread.messages[1]!.evidenceAnchors.length).toBeGreaterThan(0);
  expect(firstThread.pendingVerdict).toEqual(verdict);
  expect(afterSubmit.activeThreadId).toBe(first.threadId);
  const confirmed = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: verdict.eventId,
    requestId: 'thread-confirm',
  });
  expect(confirmed.results).toHaveLength(3);
  await methodRequest(
    buildCheckpointDeleteThreadRoute('book', 'group', first.threadId),
    'DELETE',
    undefined,
    409,
  );

  const third = await request<CreateCheckpointThreadResponse>(createPath, {});
  const practice = await submit('group', 200, 'Another practice answer', {
    threadId: third.threadId,
  });
  expect(count('learning_events')).toBe(2);
  expect(count('checkpoint_messages')).toBe(4);
  const itemWithPractice = (await list())[0]!;
  expect(
    itemWithPractice.threads.find((t) => t.id === first.threadId)!.isConfirmed,
  ).toBe(true);
  expect(
    itemWithPractice.threads.find((t) => t.id === third.threadId)!.isConfirmed,
  ).toBe(false);
  expect(
    itemWithPractice.threads.find((t) => t.id === third.threadId)!
      .pendingVerdict?.eventId,
  ).toBe(practice.eventId);
  const deletedThird = await methodRequest<DeleteCheckpointThreadResponse>(
    buildCheckpointDeleteThreadRoute('book', 'group', third.threadId),
    'DELETE',
  );
  expect(deletedThird.result.checkpoint.threads.map((t) => t.id)).toEqual([
    first.threadId,
  ]);
  expect(
    db
      .prepare('SELECT id FROM learning_events ORDER BY rowid')
      .all()
      .map((row) => row.id),
  ).toEqual([verdict.eventId]);
  expect(count('checkpoint_messages')).toBe(2);
  expect(count('chat_threads')).toBe(0);
  expect(count('chat_messages')).toBe(0);
});

it('streams tutor follow-ups over SSE and persists messages without changing verdict or FSRS state', async () => {
  const verdict = await submit('group');
  const thread = (await list())[0]!.threads[0]!;
  const beforeEvent = db
    .prepare(
      'SELECT pending_draft_json,thought,confirmed_at FROM learning_events WHERE id=?',
    )
    .get(verdict.eventId);
  expect(beforeEvent).toMatchObject({ confirmed_at: null });
  const response = await followupStreamRequest('group', {
    threadId: thread.id,
    question: '为什么提取有效？',
  });
  expect(response.status).toBe(200);
  expect(response.contentType).toContain('text/event-stream');
  const types = response.frames.map((frame) => frame.type);
  expect(types.at(-1)).toBe('done');
  const thought = response.frames
    .filter((frame) => frame.type === 'thought_delta')
    .map((frame) =>
      frame.data.type === 'thought_delta' ? frame.data.text : '',
    )
    .join('');
  const text = response.frames
    .filter((frame) => frame.type === 'text_delta')
    .map((frame) => (frame.data.type === 'text_delta' ? frame.data.text : ''))
    .join('');
  expect(thought).toBe(followupThought);
  expect(text).toBe(followupText);
  const done = response.frames.at(-1)!.data;
  expect(done.type).toBe('done');
  if (isFollowupDone(done)) {
    expect(done.threadId).toBe(thread.id);
    expect(done.thread.messages).toHaveLength(4);
    expect(done.userMessage).toMatchObject({
      role: 'user',
      intent: 'followup',
      content: '为什么提取有效？',
      learningEventId: null,
    });
    expect(done.assistantMessage).toMatchObject({
      role: 'assistant',
      intent: 'tutor_reply',
      content: followupText,
      thought: followupThought,
      learningEventId: null,
      modelMeta: {
        modelUsed: 'reader',
        providerName: 'Local',
        reasoningLevel: 'medium',
      },
    });
  }
  const item = (await list())[0]!;
  expect(item.pendingVerdict).toEqual(verdict);
  expect(item.confirmedSummary).toBeNull();
  expect(
    item.threads[0]!.messages.map((message) => [message.role, message.intent]),
  ).toEqual([
    ['user', 'answer'],
    ['assistant', 'grade_feedback'],
    ['user', 'followup'],
    ['assistant', 'tutor_reply'],
  ]);
  expect(
    db
      .prepare(
        'SELECT pending_draft_json,thought,confirmed_at FROM learning_events WHERE id=?',
      )
      .get(verdict.eventId),
  ).toEqual(beforeEvent);
  expect(count('learning_events')).toBe(1);
  expect(count('review_items')).toBe(0);
  expect(count('review_logs')).toBe(0);
  expect(
    db.prepare("SELECT used_count FROM questions WHERE id='group'").get()!
      .used_count,
  ).toBe(0);

  const missingThread = await followupStreamRequest('group', {
    threadId: 'missing',
    question: '为什么？',
  });
  expect(missingThread.status).toBe(404);
  expect(missingThread.contentType).toContain('application/json');
  expect(JSON.parse(missingThread.raw)).toMatchObject({
    error: { code: 'NOT_FOUND' },
  });
  const emptyQuestion = await followupStreamRequest('group', {
    threadId: thread.id,
    question: '  ',
  });
  expect(emptyQuestion.status).toBe(400);
  expect(emptyQuestion.contentType).toContain('application/json');
  const reusedRequestId = randomUUID();
  const accepted = await followupStreamRequest('group', {
    threadId: thread.id,
    question: '再追问一次',
    requestId: reusedRequestId,
  });
  expect(accepted.status).toBe(200);
  const duplicate = await followupStreamRequest('group', {
    threadId: thread.id,
    question: '重复请求',
    requestId: reusedRequestId,
  });
  expect(duplicate.status).toBe(409);
  expect(duplicate.contentType).toContain('application/json');
  expect(count('checkpoint_messages')).toBe(6);
  expect(count('learning_events')).toBe(1);
  expect(count('review_items')).toBe(0);
});

it('cancels a follow-up stream on disconnect without persisting messages', async () => {
  const verdict = await submit('group');
  const thread = (await list())[0]!.threads[0]!;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  beforeResponse = () => {
    started.resolve();
    return release.promise;
  };
  const controller = new AbortController();
  const pending = fetch(url + buildCheckpointFollowupRoute('book', 'group'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify({
      requestId: randomUUID(),
      threadId: thread.id,
      question: '取消的追问',
    }),
    signal: controller.signal,
  })
    .then((response) => response.text())
    .catch(() => undefined);
  await started.promise;
  controller.abort();
  release.resolve();
  await pending;
  await expect
    .poll(
      () =>
        Number(
          db
            .prepare(
              "SELECT count(*) AS total FROM checkpoint_messages WHERE intent IN ('followup','tutor_reply')",
            )
            .get()!.total,
        ),
      { timeout: 3000 },
    )
    .toBe(0);
  expect(count('learning_events')).toBe(1);
  expect(
    db
      .prepare('SELECT updated_at FROM checkpoint_threads WHERE id=?')
      .get(thread.id)!.updated_at,
  ).toBe(thread.updatedAt);
  expect(
    db
      .prepare(
        'SELECT pending_draft_json,confirmed_at FROM learning_events WHERE id=?',
      )
      .get(verdict.eventId),
  ).toMatchObject({ confirmed_at: null });
  expect(count('review_items')).toBe(0);
  expect(count('review_logs')).toBe(0);
});

it('supplement-regrades with cumulative answer and thread history, then updates FSRS from the original baseline', async () => {
  const first = await submitStream(
    'group',
    {},
    undefined,
    '提取会让记忆更牢固。',
  );
  expect(first.status).toBe(200);
  const firstDone = first.frames.find((frame) => frame.type === 'done')!.data;
  expect(firstDone.type).toBe('done');
  if (firstDone.type !== 'done') return;
  const firstThreadId = firstDone.threadId!;
  const firstEventId = firstDone.verdict.eventId;
  const initial = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: firstEventId,
    requestId: 'initial-confirm',
  });
  expect(initial.results).toHaveLength(3);
  expect(count('review_items')).toBe(3);
  expect(count('review_logs')).toBe(3);
  const rootBefore = db
    .prepare('SELECT * FROM learning_events WHERE id=?')
    .get(firstEventId) as Record<string, unknown>;
  const rootBaseline = JSON.parse(String(rootBefore.scheduler_before_json));

  const supplement = await submitStream(
    'group',
    { threadId: firstThreadId, mode: 'supplement_regrade' },
    undefined,
    '补充：主动提取还能暴露理解漏洞。',
  );
  expect(supplement.status).toBe(200);
  const supplementDone = supplement.frames.find(
    (frame) => frame.type === 'done',
  )!.data;
  expect(supplementDone.type).toBe('done');
  if (supplementDone.type !== 'done') return;
  const newVerdict = supplementDone.verdict;
  expect(newVerdict.eventId).not.toBe(firstEventId);
  const promptInput = JSON.parse(
    hits.at(-1)!.prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
  );
  expect(promptInput.data.answerText).toBe(
    '提取会让记忆更牢固。\n\n补充：主动提取还能暴露理解漏洞。',
  );
  expect(promptInput.data.conversationHistory).toEqual([
    { role: 'reader', intent: 'answer', content: '提取会让记忆更牢固。' },
    { role: 'assistant', intent: 'grade_feedback', content: 'Well explained' },
  ]);
  expect(Array.isArray(promptInput.canonicalTerms)).toBe(true);
  expect(promptInput.canonicalTerms.length).toBeGreaterThan(0);
  const beforeConfirm = (await list())[0]!;
  const threadBefore = beforeConfirm.threads.find(
    (entry) => entry.id === firstThreadId,
  )!;
  expect(threadBefore.isConfirmed).toBe(true);
  expect(threadBefore.confirmedSummary?.eventId).toBe(firstEventId);
  expect(threadBefore.pendingVerdict?.eventId).toBe(newVerdict.eventId);
  expect(
    threadBefore.messages.map((message) => [message.role, message.intent]),
  ).toEqual([
    ['user', 'answer'],
    ['assistant', 'grade_feedback'],
    ['user', 'supplement_regrade'],
    ['assistant', 'grade_feedback'],
  ]);
  const snapshotItems = db
    .prepare(
      'SELECT knowledge_object_id,state_version,fsrs_state_json FROM review_items ORDER BY knowledge_object_id',
    )
    .all();
  await request(
    confirm,
    { eventId: newVerdict.eventId, requestId: 'update-without-flag' },
    409,
  );
  expect(
    db
      .prepare(
        'SELECT knowledge_object_id,state_version,fsrs_state_json FROM review_items ORDER BY knowledge_object_id',
      )
      .all(),
  ).toEqual(snapshotItems);
  expect(count('review_logs')).toBe(3);

  clock.advanceBy(86400000);
  const updated = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: newVerdict.eventId,
    requestId: 'update-explicit',
    updateConfirmed: true,
    adjustments: { one: 'downgrade_one' },
  });
  expect(updated.eventId).toBe(newVerdict.eventId);
  const rootAfter = db
    .prepare('SELECT * FROM learning_events WHERE id=?')
    .get(firstEventId) as Record<string, unknown>;
  expect(rootAfter.superseded_by).toBe(newVerdict.eventId);
  expect(rootAfter.point_judgments_json).toBe(rootBefore.point_judgments_json);
  expect(rootAfter.scheduler_after_json).toBe(rootBefore.scheduler_after_json);
  const newEventRow = db
    .prepare('SELECT * FROM learning_events WHERE id=?')
    .get(newVerdict.eventId) as Record<string, unknown>;
  expect(newEventRow).toMatchObject({
    confirmed_at: clock.toIsoString(),
    supersedes: firstEventId,
    superseded_by: null,
  });
  expect(JSON.parse(String(newEventRow.scheduler_before_json))).toEqual(
    rootBaseline,
  );
  const reviewOne = db
    .prepare(
      "SELECT fsrs_state_json,baseline_before_today_json,last_judged_local_day,last_rating,state_version FROM review_items WHERE knowledge_object_id='one'",
    )
    .get()!;
  expect(JSON.parse(String(reviewOne.baseline_before_today_json))).toEqual(
    rootBaseline.one,
  );
  expect(JSON.parse(String(reviewOne.fsrs_state_json)).reps).toBe(1);
  expect(reviewOne.last_judged_local_day).toBe('2026-01-02');
  expect(reviewOne.last_rating).toBe('hard');
  const logsForOne = db
    .prepare(
      `SELECT scheduler_before_json,scheduler_after_json,reviewed_at,learning_event_id
       FROM review_logs JOIN review_items ON review_items.id=review_item_id
       WHERE knowledge_object_id='one' ORDER BY reviewed_at,review_logs.rowid`,
    )
    .all();
  expect(logsForOne).toHaveLength(2);
  expect(JSON.parse(String(logsForOne[1]!.scheduler_before_json))).toEqual(
    rootBaseline.one,
  );
  expect(JSON.parse(String(logsForOne[1]!.scheduler_after_json)).reps).toBe(1);
  expect(logsForOne[1]!.learning_event_id).toBe(newVerdict.eventId);
  expect(count('review_logs')).toBe(6);
  expect(
    db.prepare("SELECT used_count FROM questions WHERE id='group'").get()!
      .used_count,
  ).toBe(1);
  const afterUpdate = (await list())[0]!;
  expect(afterUpdate.pendingVerdict).toBeNull();
  expect(afterUpdate.confirmedSummary?.eventId).toBe(newVerdict.eventId);
  expect(
    afterUpdate.threads.find((entry) => entry.id === firstThreadId)!
      .confirmedSummary?.eventId,
  ).toBe(newVerdict.eventId);
  expect(
    afterUpdate.threads.find((entry) => entry.id === firstThreadId)!
      .pendingVerdict,
  ).toBeNull();
  const replay = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: newVerdict.eventId,
    requestId: 'update-explicit',
    updateConfirmed: true,
    adjustments: { one: 'downgrade_one' },
  });
  expect(replay.idempotentReplay).toBe(true);
  expect(replay.results).toEqual(updated.results);
  expect(count('review_logs')).toBe(6);
});

it('moves confirmation to a new practice thread explicitly and keeps disabled objects excluded', async () => {
  const initialStream = await submitStream('group');
  const initialDone = initialStream.frames.find(
    (frame) => frame.type === 'done',
  )!.data;
  if (initialDone.type !== 'done') return;
  const initialEventId = initialDone.verdict.eventId;
  const initialThreadId = initialDone.threadId!;
  const initial = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: initialEventId,
    requestId: 'disabled-initial',
    adjustments: { two: 'disable' },
  });
  expect(
    initial.results.find((result) => result.objectId === 'two'),
  ).toMatchObject({
    finalStatus: 'disabled',
    finalRating: null,
    stateWrite: false,
  });
  expect(count('review_items')).toBe(2);
  expect(count('review_logs')).toBe(2);

  const created = await request<CreateCheckpointThreadResponse>(
    buildCheckpointCreateThreadRoute('book', 'group'),
    {},
  );
  const practice = await submit('group', 200, 'Practice in a new thread', {
    threadId: created.threadId,
  });
  const beforeConfirm = (await list())[0]!;
  expect(beforeConfirm.confirmedThreadId).toBe(initialThreadId);
  expect(beforeConfirm.activeThreadId).toBe(created.threadId);
  expect(
    beforeConfirm.threads.find((thread) => thread.id === created.threadId)!
      .isConfirmed,
  ).toBe(false);
  await request(
    confirm,
    { eventId: practice.eventId, requestId: 'practice-no-flag' },
    409,
  );
  expect(count('review_items')).toBe(2);
  expect(count('review_logs')).toBe(2);
  const updated = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: practice.eventId,
    requestId: 'practice-explicit',
    updateConfirmed: true,
    adjustments: { two: 'accept' },
  });
  expect(
    updated.results.find((result) => result.objectId === 'two'),
  ).toMatchObject({
    finalStatus: 'disabled',
    finalRating: null,
    stateWrite: false,
    dueAt: null,
  });
  expect(count('review_items')).toBe(2);
  expect(count('review_logs')).toBe(4);
  expect(
    db
      .prepare('SELECT superseded_by FROM learning_events WHERE id=?')
      .get(initialEventId)!.superseded_by,
  ).toBe(practice.eventId);
  const afterUpdate = (await list())[0]!;
  expect(afterUpdate.confirmedSummary?.eventId).toBe(practice.eventId);
  expect(afterUpdate.confirmedThreadId).toBe(created.threadId);
  expect(
    afterUpdate.threads.find((thread) => thread.id === initialThreadId)!
      .isConfirmed,
  ).toBe(false);
  expect(
    afterUpdate.threads.find((thread) => thread.id === initialThreadId)!
      .confirmedSummary,
  ).toBeNull();
  expect(
    afterUpdate.threads.find((thread) => thread.id === created.threadId)!
      .isConfirmed,
  ).toBe(true);
  expect(
    db.prepare("SELECT used_count FROM questions WHERE id='group'").get()!
      .used_count,
  ).toBe(1);
});

it('rejects explicit updates when a later review log sits outside the checkpoint confirmation chain', async () => {
  const stream = await submitStream('group');
  const done = stream.frames.find((frame) => frame.type === 'done')!.data;
  if (done.type !== 'done') return;
  const threadId = done.threadId!;
  const initial = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: done.verdict.eventId,
    requestId: 'chain-root',
  });
  const supplement = await submitStream(
    'group',
    { threadId, mode: 'supplement_regrade' },
    undefined,
    'A supplement waiting for update.',
  );
  const supplementDone = supplement.frames.find(
    (frame) => frame.type === 'done',
  )!.data;
  if (supplementDone.type !== 'done') return;
  const reviewItem = db
    .prepare("SELECT id FROM review_items WHERE knowledge_object_id='one'")
    .get()!;
  db.prepare(
    `INSERT INTO review_logs (id,book_id,review_item_id,learning_event_id,rating,rating_source,
       scheduler_before_json,scheduler_after_json,local_day,reviewed_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    randomUUID(),
    'book',
    String(reviewItem.id),
    null,
    'good',
    'user_self_rated',
    '{}',
    '{}',
    '2026-01-01',
    '2026-01-01T13:00:00.000Z',
  );
  const itemSnapshot = db
    .prepare('SELECT * FROM review_items ORDER BY knowledge_object_id')
    .all();
  const rejected = await methodRequest(
    buildCheckpointConfirmRoute('book', 'group'),
    'POST',
    {
      eventId: supplementDone.verdict.eventId,
      requestId: 'chain-blocked',
      updateConfirmed: true,
    },
    409,
  );
  expect(rejected.raw).toContain('复习');
  expect(
    db.prepare('SELECT * FROM review_items ORDER BY knowledge_object_id').all(),
  ).toEqual(itemSnapshot);
  expect(count('review_logs')).toBe(4);
  expect((await list())[0]!.confirmedSummary?.eventId).toBe(initial.eventId);
});

it('backtracks to any reader message non-destructively and validates target messages', async () => {
  const firstStream = await submitStream(
    'group',
    {},
    undefined,
    'First answer for backtracking.',
  );
  const firstDone = firstStream.frames.find(
    (frame) => frame.type === 'done',
  )!.data;
  if (firstDone.type !== 'done') return;
  const threadId = firstDone.threadId!;
  const verdict = firstDone.verdict;
  const follow = await followupStreamRequest('group', {
    threadId,
    question: '追问问题',
  });
  expect(follow.status).toBe(200);
  const originalItem = (await list())[0]!;
  const original = originalItem.threads.find(
    (thread) => thread.id === threadId,
  )!;
  expect(original.messages).toHaveLength(4);
  const [userAnswer, gradeMsg, userFollowup] = original.messages;
  const originalThreadRow = db
    .prepare('SELECT * FROM checkpoint_threads WHERE id=?')
    .get(threadId);
  const originalMessageRows = db
    .prepare(
      'SELECT * FROM checkpoint_messages WHERE thread_id=? ORDER BY rowid',
    )
    .all(threadId);
  const backtrackPath = buildCheckpointBacktrackThreadRoute(
    'book',
    'group',
    threadId,
  );
  const derived = await request<BacktrackCheckpointThreadResponse>(
    backtrackPath,
    { messageId: userFollowup!.id },
  );
  expect(derived.prefillAnswerText).toBe('追问问题');
  expect(derived.thread).toMatchObject({
    seq: 2,
    title: '对话 2',
    parentThreadId: threadId,
    forkedBeforeMessageId: userFollowup!.id,
    isConfirmed: false,
  });
  expect(derived.thread.messages).toHaveLength(2);
  expect(
    derived.thread.messages.map((message) => [
      message.role,
      message.intent,
      message.content,
    ]),
  ).toEqual([
    ['user', 'answer', 'First answer for backtracking.'],
    ['assistant', 'grade_feedback', 'Well explained'],
  ]);
  expect(derived.thread.messages[0]!.id).not.toBe(userAnswer!.id);
  expect(derived.thread.messages[1]!.id).not.toBe(gradeMsg!.id);
  expect(derived.thread.messages[1]).toMatchObject({
    thought: gradeMsg!.thought,
    evidenceAnchors: gradeMsg!.evidenceAnchors,
    learningEventId: verdict.eventId,
    modelMeta: gradeMsg!.modelMeta,
  });
  expect(derived.thread.pendingVerdict).toEqual(verdict);
  const copiedRequestIds = db
    .prepare(
      'SELECT thread_id, request_id FROM checkpoint_messages WHERE request_id IS NOT NULL ORDER BY rowid',
    )
    .all();
  expect(copiedRequestIds.every((row) => row.thread_id === threadId)).toBe(
    true,
  );
  expect(
    db.prepare('SELECT * FROM checkpoint_threads WHERE id=?').get(threadId),
  ).toEqual(originalThreadRow);
  expect(
    db
      .prepare(
        'SELECT * FROM checkpoint_messages WHERE thread_id=? ORDER BY rowid',
      )
      .all(threadId),
  ).toEqual(originalMessageRows);
  expect(derived.checkpoint.threads).toHaveLength(2);

  const derivedFirst = await request<BacktrackCheckpointThreadResponse>(
    backtrackPath,
    { messageId: userAnswer!.id },
  );
  expect(derivedFirst.prefillAnswerText).toBe('First answer for backtracking.');
  expect(derivedFirst.thread.messages).toEqual([]);
  expect(derivedFirst.thread.pendingVerdict).toBeNull();
  expect(derivedFirst.checkpoint.threads).toHaveLength(3);

  await request(backtrackPath, { messageId: gradeMsg!.id }, 400);
  await request(
    buildCheckpointBacktrackThreadRoute('book', 'group', derived.thread.id),
    { messageId: userFollowup!.id },
    404,
  );
  await request(backtrackPath, { messageId: 'missing-message' }, 404);
  await request(backtrackPath, {}, 400);
  await request(
    buildCheckpointBacktrackThreadRoute('book', 'group', 'missing-thread'),
    { messageId: userAnswer!.id },
    404,
  );
  expect(
    db
      .prepare(
        'SELECT * FROM checkpoint_messages WHERE thread_id=? ORDER BY rowid',
      )
      .all(threadId),
  ).toEqual(originalMessageRows);
});

it('applies thread creation, follows and follow-ups to single checkpoints too', async () => {
  const created = await request<CreateCheckpointThreadResponse>(
    buildCheckpointCreateThreadRoute('book', 'single'),
    {},
  );
  expect(created.thread).toMatchObject({ seq: 1, title: '对话 1' });
  const verdict = await submit('single', 200, 'single thread answer', {
    threadId: created.threadId,
  });
  const item = (await list()).find((entry) => entry.questionId === 'single')!;
  expect(item.threads).toHaveLength(1);
  expect(item.threads[0]!.pendingVerdict).toEqual(verdict);
  expect(item.threads[0]!.messages).toHaveLength(2);
  const follow = await followupStreamRequest('single', {
    threadId: created.threadId,
    question: 'single followup',
  });
  expect(follow.status).toBe(200);
  const done = follow.frames.at(-1)!.data;
  expect(done.type).toBe('done');
  if (isFollowupDone(done)) expect(done.thread.messages).toHaveLength(4);
  expect(count('chat_threads')).toBe(0);
  expect(count('chat_messages')).toBe(0);
});

it('projects the confirmed summary and idempotent replay by confirmation recency across threads', async () => {
  const createPath = buildCheckpointCreateThreadRoute('book', 'group');
  const first = await request<CreateCheckpointThreadResponse>(createPath, {});
  const second = await request<CreateCheckpointThreadResponse>(createPath, {});
  const verdictA = await submit('group', 200, 'Thread A answer.', {
    threadId: first.threadId,
  });
  clock.advanceBy(1000);
  const verdictB = await submit('group', 200, 'Thread B answer.', {
    threadId: second.threadId,
  });
  clock.advanceBy(1000);
  await request<ConfirmCheckpointResponse>(confirm, {
    eventId: verdictB.eventId,
    requestId: 'confirm-thread-b',
  });
  clock.advanceBy(1000);
  const updateBody = {
    eventId: verdictA.eventId,
    requestId: 'update-thread-a',
    updateConfirmed: true,
  };
  const updatedA = await request<ConfirmCheckpointResponse>(
    confirm,
    updateBody,
  );
  expect(updatedA.eventId).toBe(verdictA.eventId);
  expect(updatedA.results).toHaveLength(3);
  expect(
    db
      .prepare('SELECT superseded_by FROM learning_events WHERE id=?')
      .get(verdictB.eventId),
  ).toEqual({ superseded_by: verdictA.eventId });

  const item = (await list())[0]!;
  expect(item.confirmedSummary?.eventId).toBe(verdictA.eventId);
  expect(item.confirmedSummary?.results).toEqual(updatedA.results);
  expect(item.confirmedThreadId).toBe(first.threadId);
  expect(item.pendingVerdict).toBeNull();
  const threadA = item.threads.find((thread) => thread.id === first.threadId)!;
  const threadB = item.threads.find((thread) => thread.id === second.threadId)!;
  expect(threadA.isConfirmed).toBe(true);
  expect(threadA.confirmedSummary?.eventId).toBe(verdictA.eventId);
  expect(threadA.confirmedSummary?.results).toEqual(updatedA.results);
  expect(threadB.isConfirmed).toBe(false);
  expect(threadB.confirmedSummary).toBeNull();

  const beforeReplay = changes();
  const replay = await request<ConfirmCheckpointResponse>(confirm, updateBody);
  expect(replay).toMatchObject({
    idempotentReplay: true,
    eventId: verdictA.eventId,
  });
  expect(replay.results).toEqual(updatedA.results);
  expect(changes() - beforeReplay).toBe(0);
});

it('previews later-day explicit updates from the root scheduler baseline', async () => {
  const initialStream = await submitStream(
    'group',
    {},
    undefined,
    'Day one answer.',
  );
  const initialDone = initialStream.frames.find(
    (frame) => frame.type === 'done',
  )!.data;
  if (initialDone.type !== 'done') return;
  const threadId = initialDone.threadId!;
  const initialEventId = initialDone.verdict.eventId;
  await request<ConfirmCheckpointResponse>(confirm, {
    eventId: initialEventId,
    requestId: 'baseline-root-confirm',
  });
  const rootRow = db
    .prepare('SELECT scheduler_before_json FROM learning_events WHERE id=?')
    .get(initialEventId) as { scheduler_before_json: string };
  const rootBaseline = JSON.parse(rootRow.scheduler_before_json) as Record<
    string,
    Parameters<typeof scheduleFsrsReview>[0]['state']
  >;
  const confirmState = JSON.parse(
    String(
      db
        .prepare(
          "SELECT fsrs_state_json FROM review_items WHERE knowledge_object_id='one'",
        )
        .get()!.fsrs_state_json,
    ),
  ) as Parameters<typeof scheduleFsrsReview>[0]['state'];

  clock.advanceBy(86400000);
  const regraded = await submit('group', 200, 'Day two supplement.', {
    threadId,
    mode: 'supplement_regrade',
  });
  expect(regraded.eventId).not.toBe(initialEventId);
  const nowIso = clock.toIsoString();
  const rootExpected = scheduleFsrsReview({
    rating: 'good',
    nowIso,
    targetRetention: 0.8,
    state: rootBaseline.one!,
  });
  const stacked = scheduleFsrsReview({
    rating: 'good',
    nowIso,
    targetRetention: 0.8,
    state: confirmState,
  });
  expect(stacked.after.due).not.toBe(rootExpected.after.due);
  expect(rootExpected.after.reps).toBe(1);

  const previewResult = await request<PreviewCheckpointAdjustResponse>(
    preview,
    { eventId: regraded.eventId },
  );
  expect(previewResult.results).toEqual(regraded.previewResults);
  expect(previewResult.previewDueByObjectId).toEqual(
    regraded.previewDueByObjectId,
  );
  expect(
    previewResult.results.find((result) => result.objectId === 'one')?.dueAt,
  ).toBe(rootExpected.after.due);
  expect(regraded.previewDueByObjectId.one).toBe(rootExpected.after.due);
  expect(regraded.previewDueByObjectId.one).not.toBe(stacked.after.due);

  const updated = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: regraded.eventId,
    requestId: 'baseline-explicit-update',
    updateConfirmed: true,
  });
  expect(updated.results).toEqual(previewResult.results);
  expect(
    db
      .prepare(
        "SELECT fsrs_state_json FROM review_items WHERE knowledge_object_id='one'",
      )
      .get()!.fsrs_state_json,
  ).toBe(JSON.stringify(rootExpected.after));
  expect(count('review_logs')).toBe(6);
});

it('retires superseded pending events and rejects stale event ids after regrading', async () => {
  const first = await submit('group', 200, 'First draft answer.');
  const threadId = (await list())[0]!.threads[0]!.id;
  const retiredDraft = String(
    (
      db
        .prepare('SELECT pending_draft_json FROM learning_events WHERE id=?')
        .get(first.eventId) as { pending_draft_json: string }
    ).pending_draft_json,
  );
  const regraded = await submit(
    'group',
    200,
    'First draft answer.\n\nSupplement.',
    {
      threadId,
      mode: 'supplement_regrade',
    },
  );
  expect(
    db
      .prepare(
        'SELECT pending_draft_json,superseded_by,confirmed_at FROM learning_events WHERE id=?',
      )
      .get(first.eventId),
  ).toEqual({
    pending_draft_json: null,
    superseded_by: regraded.eventId,
    confirmed_at: null,
  });
  const beforeConfirm = (await list())[0]!;
  expect(beforeConfirm.pendingVerdict?.eventId).toBe(regraded.eventId);
  expect(beforeConfirm.threads[0]!.pendingVerdict?.eventId).toBe(
    regraded.eventId,
  );
  await request(preview, { eventId: first.eventId }, 409);
  await request(
    confirm,
    { eventId: first.eventId, requestId: 'retired-before-confirm' },
    409,
  );
  expect(count('review_items')).toBe(0);

  const confirmed = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: regraded.eventId,
    requestId: 'latest-confirm',
  });
  expect(confirmed.eventId).toBe(regraded.eventId);
  const item = (await list())[0]!;
  expect(item.pendingVerdict).toBeNull();
  expect(item.confirmedSummary?.eventId).toBe(regraded.eventId);
  expect(item.threads[0]!.pendingVerdict).toBeNull();
  expect(item.threads[0]!.confirmedSummary?.eventId).toBe(regraded.eventId);
  expect(item.draftAnswerText).toBe('');
  await request(preview, { eventId: first.eventId }, 409);
  await request(
    confirm,
    { eventId: first.eventId, requestId: 'retired-after-confirm' },
    409,
  );

  // Simulate a pre-fix database row that still retains a retired pending draft.
  db.prepare('UPDATE learning_events SET pending_draft_json=? WHERE id=?').run(
    retiredDraft,
    first.eventId,
  );
  expect((await list())[0]!.pendingVerdict).toBeNull();
  await request(preview, { eventId: first.eventId }, 409);
  await request(
    confirm,
    { eventId: first.eventId, requestId: 'retired-restored-draft' },
    409,
  );
  expect(count('review_items')).toBe(3);
  expect(count('review_logs')).toBe(3);
});

it('keeps a shared pending event confirmable after regrading in a backtracked thread', async () => {
  const first = await submitStream(
    'group',
    {},
    undefined,
    'First answer for backtracking.',
  );
  const firstDone = first.frames.find((frame) => frame.type === 'done')!.data;
  expect(firstDone.type).toBe('done');
  if (firstDone.type !== 'done') return;
  const sourceThreadId = firstDone.threadId!;
  const sourceVerdict = firstDone.verdict;
  const sourceDraft = db
    .prepare('SELECT pending_draft_json FROM learning_events WHERE id=?')
    .get(sourceVerdict.eventId) as { pending_draft_json: string };

  const follow = await followupStreamRequest('group', {
    threadId: sourceThreadId,
    question: '追问问题',
  });
  expect(follow.status).toBe(200);
  const followDone = follow.frames.at(-1)!.data;
  expect(followDone.type).toBe('done');
  if (!isFollowupDone(followDone)) return;

  const derived = await request<BacktrackCheckpointThreadResponse>(
    buildCheckpointBacktrackThreadRoute('book', 'group', sourceThreadId),
    { messageId: followDone.userMessage.id },
  );
  const derivedThreadId = derived.thread.id;
  expect(derived.prefillAnswerText).toBe('追问问题');
  expect(derived.thread).toMatchObject({
    seq: 2,
    title: '对话 2',
    isConfirmed: false,
  });
  expect(derived.thread.pendingVerdict?.eventId).toBe(sourceVerdict.eventId);

  const regraded = await submit('group', 200, 'Modified followup answer.', {
    threadId: derivedThreadId,
    mode: 'supplement_regrade',
  });
  expect(regraded.eventId).not.toBe(sourceVerdict.eventId);

  const item = (await list())[0]!;
  expect(
    item.threads.find((thread) => thread.id === sourceThreadId)!.pendingVerdict
      ?.eventId,
  ).toBe(sourceVerdict.eventId);
  expect(
    item.threads.find((thread) => thread.id === derivedThreadId)!.pendingVerdict
      ?.eventId,
  ).toBe(regraded.eventId);
  expect(
    db
      .prepare(
        'SELECT pending_draft_json,superseded_by FROM learning_events WHERE id=?',
      )
      .get(sourceVerdict.eventId),
  ).toEqual({
    pending_draft_json: sourceDraft.pending_draft_json,
    superseded_by: null,
  });
  expect(count('review_items')).toBe(0);
  expect(count('review_logs')).toBe(0);

  const previewResult = await request<PreviewCheckpointAdjustResponse>(
    preview,
    { eventId: sourceVerdict.eventId },
  );
  expect(previewResult.results).toEqual(sourceVerdict.previewResults);
  expect(previewResult.results).toHaveLength(3);
  expect(count('review_items')).toBe(0);
  expect(count('review_logs')).toBe(0);

  const confirmed = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: sourceVerdict.eventId,
    requestId: 'confirm-shared-source',
  });
  expect(confirmed.eventId).toBe(sourceVerdict.eventId);
  expect(confirmed.results).toHaveLength(3);
  expect(count('review_items')).toBe(3);
  expect(count('review_logs')).toBe(3);
  expect(
    (
      db.prepare('SELECT fsrs_state_json FROM review_items').all() as Array<{
        fsrs_state_json: string;
      }>
    ).map((row) => (JSON.parse(row.fsrs_state_json) as { reps: number }).reps),
  ).toEqual([1, 1, 1]);

  const afterConfirm = (await list())[0]!;
  expect(afterConfirm.confirmedThreadId).toBe(sourceThreadId);
  expect(afterConfirm.confirmedSummary?.eventId).toBe(sourceVerdict.eventId);
  expect(
    afterConfirm.threads.find((thread) => thread.id === sourceThreadId),
  ).toMatchObject({
    isConfirmed: true,
    confirmedSummary: { eventId: sourceVerdict.eventId },
  });
  expect(
    afterConfirm.threads.find((thread) => thread.id === derivedThreadId)!
      .isConfirmed,
  ).toBe(false);
});

it('attributes a shared confirmed event to the original owning thread', async () => {
  const first = await submitStream(
    'group',
    {},
    undefined,
    'First answer for shared confirmation.',
  );
  const firstDone = first.frames.find((frame) => frame.type === 'done')!.data;
  expect(firstDone.type).toBe('done');
  if (firstDone.type !== 'done') return;
  const sourceThreadId = firstDone.threadId!;
  const eventId = firstDone.verdict.eventId;
  const follow = await followupStreamRequest('group', {
    threadId: sourceThreadId,
    question: '追问问题',
  });
  expect(follow.status).toBe(200);
  const followDone = follow.frames.at(-1)!.data;
  expect(followDone.type).toBe('done');
  if (!isFollowupDone(followDone)) return;
  const derived = await request<BacktrackCheckpointThreadResponse>(
    buildCheckpointBacktrackThreadRoute('book', 'group', sourceThreadId),
    { messageId: followDone.userMessage.id },
  );
  expect(derived.thread.pendingVerdict?.eventId).toBe(eventId);

  const confirmed = await request<ConfirmCheckpointResponse>(confirm, {
    eventId,
    requestId: 'confirm-shared-before-regrade',
  });
  expect(confirmed.eventId).toBe(eventId);
  expect(count('review_items')).toBe(3);
  expect(count('review_logs')).toBe(3);
  const item = (await list())[0]!;
  expect(item.confirmedThreadId).toBe(sourceThreadId);
  expect(item.confirmedSummary?.eventId).toBe(eventId);
  expect(
    item.threads.find((thread) => thread.id === sourceThreadId)!.isConfirmed,
  ).toBe(true);
  expect(
    item.threads.find((thread) => thread.id === derived.thread.id)!.isConfirmed,
  ).toBe(false);
});

it('derives top-level pending verdict and draft from the active thread without leaking other threads', async () => {
  const createPath = buildCheckpointCreateThreadRoute('book', 'group');
  const first = await request<CreateCheckpointThreadResponse>(createPath, {});
  const verdict = await submit('group', 200, 'Thread A answer.', {
    threadId: first.threadId,
  });
  clock.advanceBy(1000);
  const second = await request<CreateCheckpointThreadResponse>(createPath, {});
  const item = (await list())[0]!;
  expect(item.activeThreadId).toBe(second.threadId);
  expect(item.pendingVerdict).toBeNull();
  expect(item.draftAnswerText).toBe('');
  expect(
    item.threads.find((thread) => thread.id === first.threadId)!.pendingVerdict,
  ).toEqual(verdict);
  expect(
    item.threads.find((thread) => thread.id === second.threadId)!
      .pendingVerdict,
  ).toBeNull();
  expect(count('review_items')).toBe(0);
});

it('does not treat tutor replies as an existing verdict when grading a thread', async () => {
  const created = await request<CreateCheckpointThreadResponse>(
    buildCheckpointCreateThreadRoute('book', 'single'),
    {},
  );
  const follow = await followupStreamRequest('single', {
    threadId: created.threadId,
    question: '先问一个还没批改的问题',
  });
  expect(follow.status).toBe(200);
  const graded = await submitStream(
    'single',
    { threadId: created.threadId },
    undefined,
    '真正作答。',
  );
  expect(graded.status).toBe(200);
  const done = graded.frames.find((frame) => frame.type === 'done')!.data;
  expect(done.type).toBe('done');
  if (done.type !== 'done') return;
  const promptInput = JSON.parse(
    hits.at(-1)!.prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
  );
  expect(promptInput.data.answerText).toBe('真正作答。');
  expect(promptInput.data.conversationHistory).toBeUndefined();
  const item = (await list()).find((entry) => entry.questionId === 'single')!;
  const thread = item.threads.find((entry) => entry.id === created.threadId)!;
  expect(
    thread.messages.map((message) => [message.role, message.intent]),
  ).toEqual([
    ['user', 'followup'],
    ['assistant', 'tutor_reply'],
    ['user', 'answer'],
    ['assistant', 'grade_feedback'],
  ]);
  expect(thread.pendingVerdict?.eventId).toBe(done.verdict.eventId);
});

it('confirms a shared event on the requested thread and returns ownership on replay', async () => {
  const first = await submitStream(
    'group',
    {},
    undefined,
    'First answer for explicit ownership.',
  );
  const firstDone = first.frames.find((frame) => frame.type === 'done')!.data;
  expect(firstDone.type).toBe('done');
  if (firstDone.type !== 'done') return;
  const sourceThreadId = firstDone.threadId!;
  const eventId = firstDone.verdict.eventId;
  const follow = await followupStreamRequest('group', {
    threadId: sourceThreadId,
    question: '追问问题',
  });
  expect(follow.status).toBe(200);
  const followDone = follow.frames.at(-1)!.data;
  if (!isFollowupDone(followDone)) return;
  const derived = await request<BacktrackCheckpointThreadResponse>(
    buildCheckpointBacktrackThreadRoute('book', 'group', sourceThreadId),
    { messageId: followDone.userMessage.id },
  );
  const derivedThreadId = derived.thread.id;
  expect(derived.thread.pendingVerdict?.eventId).toBe(eventId);

  for (const threadId of ['bad/thread', 5]) {
    const invalid = await request(
      confirm,
      { eventId, requestId: randomUUID(), threadId },
      400,
    );
    expect(invalid).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  }
  const body = {
    eventId,
    requestId: 'confirm-explicit-derived',
    threadId: derivedThreadId,
  };
  const confirmed = await request<ConfirmCheckpointResponse>(confirm, body);
  expect(confirmed).toMatchObject({
    eventId,
    idempotentReplay: false,
    confirmedThreadId: derivedThreadId,
  });
  expect(confirmed.results).toHaveLength(3);
  const replay = await request<ConfirmCheckpointResponse>(confirm, body);
  expect(replay).toMatchObject({
    eventId,
    idempotentReplay: true,
    confirmedThreadId: derivedThreadId,
  });
  expect(replay.results).toEqual(confirmed.results);

  const item = (await list())[0]!;
  expect(item.confirmedThreadId).toBe(derivedThreadId);
  expect(
    item.threads.find((thread) => thread.id === derivedThreadId),
  ).toMatchObject({
    isConfirmed: true,
    confirmedSummary: { eventId },
    pendingVerdict: null,
  });
  const source = item.threads.find((thread) => thread.id === sourceThreadId)!;
  expect(source.isConfirmed).toBe(false);
  expect(source.pendingVerdict).toBeNull();
  expect(count('review_items')).toBe(3);
  expect(count('review_logs')).toBe(3);
});

it('falls back to the original owning thread when the requested thread is unknown', async () => {
  const first = await submitStream(
    'group',
    {},
    undefined,
    'First answer for unknown thread fallback.',
  );
  const firstDone = first.frames.find((frame) => frame.type === 'done')!.data;
  expect(firstDone.type).toBe('done');
  if (firstDone.type !== 'done') return;
  const sourceThreadId = firstDone.threadId!;
  const confirmed = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: firstDone.verdict.eventId,
    requestId: 'confirm-unknown-thread',
    threadId: randomUUID(),
  });
  expect(confirmed.confirmedThreadId).toBe(sourceThreadId);
  const item = (await list())[0]!;
  expect(item.confirmedThreadId).toBe(sourceThreadId);
  expect(
    item.threads.find((thread) => thread.id === sourceThreadId)!.isConfirmed,
  ).toBe(true);
});

it('persists a non-thinking follow-up with a null thought', async () => {
  followupThought = '';
  const verdict = await submit('group');
  const thread = (await list())[0]!.threads[0]!;
  const response = await followupStreamRequest('group', {
    threadId: thread.id,
    question: '为什么提取有效？',
  });
  expect(response.status).toBe(200);
  const done = response.frames.at(-1)!.data;
  expect(done.type).toBe('done');
  if (!isFollowupDone(done)) return;
  expect(done.assistantMessage.thought).toBeNull();
  expect(
    db
      .prepare(
        "SELECT thought FROM checkpoint_messages WHERE id=? AND intent='tutor_reply'",
      )
      .get(done.assistantMessage.id),
  ).toEqual({ thought: null });
  const reloaded = (await list())[0]!.threads[0]!;
  expect(reloaded.messages.at(-1)).toMatchObject({
    intent: 'tutor_reply',
    thought: null,
  });
  expect(reloaded.pendingVerdict?.eventId).toBe(verdict.eventId);
});

it('rejects explicit updates when an outside review shares the confirmation timestamp', async () => {
  const stream = await submitStream('group');
  const done = stream.frames.find((frame) => frame.type === 'done')!.data;
  if (done.type !== 'done') return;
  const threadId = done.threadId!;
  const initial = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: done.verdict.eventId,
    requestId: 'same-tick-root',
  });
  const supplement = await submitStream(
    'group',
    { threadId, mode: 'supplement_regrade' },
    undefined,
    'A supplement after a same-tick review.',
  );
  const supplementDone = supplement.frames.find(
    (frame) => frame.type === 'done',
  )!.data;
  if (supplementDone.type !== 'done') return;
  const reviewItem = db
    .prepare("SELECT id FROM review_items WHERE knowledge_object_id='one'")
    .get()!;
  db.prepare(
    `INSERT INTO review_logs (id,book_id,review_item_id,learning_event_id,rating,rating_source,
       scheduler_before_json,scheduler_after_json,local_day,reviewed_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    randomUUID(),
    'book',
    String(reviewItem.id),
    null,
    'good',
    'user_self_rated',
    '{}',
    '{}',
    '2026-01-01',
    initial.confirmedAt,
  );
  const rejected = await methodRequest(
    buildCheckpointConfirmRoute('book', 'group'),
    'POST',
    {
      eventId: supplementDone.verdict.eventId,
      requestId: 'same-tick-blocked',
      updateConfirmed: true,
    },
    409,
  );
  expect(rejected.raw).toContain('复习');
  expect(count('review_logs')).toBe(4);
  expect((await list())[0]!.confirmedSummary?.eventId).toBe(initial.eventId);
});

it('orders legacy checkpoints by startAnchor ascending even when cluster_seq is inverted and unit mappings are missing, while preserving answers and review state', async () => {
  const anchorAt = (page: number, startOffset = 0, endOffset = 10) =>
    JSON.stringify([
      {
        ...anchor,
        physicalPage: page,
        printedPage: String(page),
        startOffset,
        endOffset,
      },
    ]);
  // Remove reading_units so every cluster relies strictly on its own anchors (missing unit mapping).
  db.exec(
    `DELETE FROM reading_units WHERE book_id='book' AND chapter_id='chapter'`,
  );
  // Move existing 'cluster' (linked to 'group' checkpoint) to page 3 with cluster_seq = 0.
  db.prepare(
    `UPDATE argument_clusters SET cluster_seq=0, anchors_json=?, unit_ids_json='[]' WHERE id='cluster'`,
  ).run(anchorAt(3, 0, 10));
  db.prepare(
    `UPDATE questions SET evidence_anchors_json=? WHERE id='group'`,
  ).run(anchorAt(3, 0, 10));
  // Confirm an answer on 'group' (page 3) to verify learning history stays intact.
  const stream = await submitStream('group');
  const done = stream.frames.find((frame) => frame.type === 'done')!.data;
  if (done.type !== 'done') throw new Error('expected done event');
  const confirmed = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: done.verdict.eventId,
    requestId: 'hist-confirm',
  });
  // Insert a cluster on page 1 with higher cluster_seq = 2 and missing unit_ids_json (should NOT be pushed to the end).
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,created_at,updated_at)
     VALUES ('c_early','book','chapter',2,'Early claim',?,'[]','["one"]','[]',3,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
  ).run(anchorAt(1, 5, 15));
  db.prepare(
    `INSERT INTO questions (id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,qc_status,created_at)
     VALUES ('q_early','book','chapter','c_early','cluster_checkpoint','Early stem?','[{"objectId":"one","text":"p1"}]','["one"]',?,'passed','2026-01-01T00:00:00Z')`,
  ).run(anchorAt(1, 5, 15));
  // Insert a cluster on page 2 with cluster_seq = 1 and stale unit_ids_json='["unit1"]'.
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,created_at,updated_at)
     VALUES ('c_mid','book','chapter',1,'Mid claim',?,'["unit1"]','["one"]','[]',4,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
  ).run(anchorAt(2, 0, 10));
  db.prepare(
    `INSERT INTO questions (id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,qc_status,created_at)
     VALUES ('q_mid','book','chapter','c_mid','cluster_checkpoint','Mid stem?','[{"objectId":"one","text":"p2"}]','["one"]',?,'passed','2026-01-01T00:00:00Z')`,
  ).run(anchorAt(2, 0, 10));

  const items = await list();
  const clusterItems = items.filter((item) =>
    ['q_early', 'q_mid', 'group'].includes(item.questionId),
  );
  expect(
    clusterItems.map((item) => ({
      questionId: item.questionId,
      page: item.startAnchor?.physicalPage,
    })),
  ).toEqual([
    { questionId: 'q_early', page: 1 },
    { questionId: 'q_mid', page: 2 },
    { questionId: 'group', page: 3 },
  ]);
  expect(clusterItems[2]!.confirmedSummary?.eventId).toBe(confirmed.eventId);
  expect(count('review_items')).toBeGreaterThan(0);
});

it('isolates multi-round deepening-question replies over followup SSE from pending verdicts, confirmed summaries, learning_events and FSRS review_items', async () => {
  fenced = true;
  const verdict = await submit('group');
  expect(hits).toHaveLength(1);
  expect(hits[0]!.prompt).toMatch(/optional.*deepening question/i);
  const thread = (await list())[0]!.threads[0]!;
  const beforePendingEvent = db
    .prepare(
      'SELECT id,pending_draft_json,confirmed_at,state_write FROM learning_events ORDER BY rowid',
    )
    .all();
  expect(beforePendingEvent).toHaveLength(1);
  expect(count('review_items')).toBe(0);
  expect(count('review_logs')).toBe(0);

  // Round 1 reply to the optional deepening question (even if mistaken) must not mutate pending verdict or FSRS.
  followupText =
    '思路很接近，但这里被动重读不会触发提取效应。（PDF 第 1 页）如果把间隔拉长再测，你觉得会怎样？';
  const round1 = await followupStreamRequest('group', {
    threadId: thread.id,
    question: '我觉得多读几遍原文应该和主动回忆效果一样？',
  });
  expect(round1.status).toBe(200);
  expect(hits).toHaveLength(2);
  expect(hits[1]!.prompt).toMatch(/1[–-]2\s+rounds/i);
  const round1Input = JSON.parse(
    hits[1]!.prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
  );
  expect(round1Input.data.conversationHistory).toHaveLength(2);
  expect(round1Input.data.verdict.eventId).toBe(verdict.eventId);

  // Round 2 reply sees cumulative history and wraps up while still leaving verdict & FSRS untouched.
  followupText =
    '没错，间隔提取能进一步加固记忆。这两轮辨析已经很清楚了，可以直接确认完成继续往后读。';
  const round2 = await followupStreamRequest('group', {
    threadId: thread.id,
    question: '拉长间隔后提取更费力，但记住的时间会更久。',
  });
  expect(round2.status).toBe(200);
  expect(hits).toHaveLength(3);
  const round2Input = JSON.parse(
    hits[2]!.prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
  );
  expect(round2Input.data.conversationHistory).toHaveLength(4);

  const pendingItem = (await list())[0]!;
  expect(pendingItem.pendingVerdict).toEqual(verdict);
  expect(pendingItem.confirmedSummary).toBeNull();
  expect(
    pendingItem.threads[0]!.messages.map((message) => [
      message.role,
      message.intent,
    ]),
  ).toEqual([
    ['user', 'answer'],
    ['assistant', 'grade_feedback'],
    ['user', 'followup'],
    ['assistant', 'tutor_reply'],
    ['user', 'followup'],
    ['assistant', 'tutor_reply'],
  ]);
  expect(
    db
      .prepare(
        'SELECT id,pending_draft_json,confirmed_at,state_write FROM learning_events ORDER BY rowid',
      )
      .all(),
  ).toEqual(beforePendingEvent);
  expect(count('review_items')).toBe(0);
  expect(count('review_logs')).toBe(0);
  expect(
    db.prepare("SELECT used_count FROM questions WHERE id='group'").get()!
      .used_count,
  ).toBe(0);

  // Confirm verdict to establish FSRS review_items and review_logs, then send another deepening reply.
  await request<ConfirmCheckpointResponse>(confirm, {
    eventId: verdict.eventId,
    requestId: 'deepening-confirm',
  });
  const confirmedBefore = (await list())[0]!.confirmedSummary;
  expect(confirmedBefore).not.toBeNull();
  const reviewItemsBefore = db
    .prepare('SELECT * FROM review_items ORDER BY id')
    .all();
  const reviewLogsBefore = db
    .prepare('SELECT * FROM review_logs ORDER BY id')
    .all();
  const eventsBefore = db
    .prepare('SELECT * FROM learning_events ORDER BY rowid')
    .all();
  expect(reviewItemsBefore).toHaveLength(3);
  expect(reviewLogsBefore).toHaveLength(3);

  followupText = '这个反例点到了关键边界，可以继续阅读下一部分了。';
  const postConfirm = await followupStreamRequest('group', {
    threadId: thread.id,
    question: '那如果只是抄写笔记而不闭卷回忆呢？',
  });
  expect(postConfirm.status).toBe(200);
  const confirmedAfterItem = (await list())[0]!;
  expect(confirmedAfterItem.threads[0]!.messages).toHaveLength(8);
  expect(confirmedAfterItem.confirmedSummary).toEqual(confirmedBefore);
  expect(confirmedAfterItem.pendingVerdict).toBeNull();
  expect(db.prepare('SELECT * FROM review_items ORDER BY id').all()).toEqual(
    reviewItemsBefore,
  );
  expect(db.prepare('SELECT * FROM review_logs ORDER BY id').all()).toEqual(
    reviewLogsBefore,
  );
  expect(
    db.prepare('SELECT * FROM learning_events ORDER BY rowid').all(),
  ).toEqual(eventsBefore);
  expect(
    db.prepare("SELECT used_count FROM questions WHERE id='group'").get()!
      .used_count,
  ).toBe(1);
});

it('accepts coach_guided events for preview, confirmation and explicit supersedes-chain updates', async () => {
  const first = await submit('group');
  db.prepare(
    "UPDATE learning_events SET answer_mode='coach_guided' WHERE id=?",
  ).run(first.eventId);
  expect((await list())[0]!.threads[0]!.pendingVerdict?.eventId).toBe(
    first.eventId,
  );
  const previewed = await request<PreviewCheckpointAdjustResponse>(preview, {
    eventId: first.eventId,
    adjustments: { two: 'downgrade_one' },
  });
  expect(previewed.results.map((result) => result.finalRating)).toEqual([
    'good',
    'hard',
    'good',
  ]);
  const confirmed = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: first.eventId,
    requestId: 'coach-guided-confirm',
    adjustments: { two: 'downgrade_one' },
  });
  expect(confirmed.results.map((result) => result.finalRating)).toEqual([
    'good',
    'hard',
    'good',
  ]);
  expect(
    db
      .prepare(
        'SELECT answer_mode,state_write,confirmed_at FROM learning_events WHERE id=?',
      )
      .get(first.eventId),
  ).toEqual({
    answer_mode: 'coach_guided',
    state_write: 1,
    confirmed_at: clock.toIsoString(),
  });
  expect(count('review_items')).toBe(3);
  expect(count('review_logs')).toBe(3);

  const second = await submit('group');
  db.prepare(
    "UPDATE learning_events SET answer_mode='coach_guided' WHERE id=?",
  ).run(second.eventId);
  await request(
    confirm,
    { eventId: second.eventId, requestId: 'coach-guided-no-flag' },
    409,
  );
  const updated = await request<ConfirmCheckpointResponse>(confirm, {
    eventId: second.eventId,
    requestId: 'coach-guided-update',
    updateConfirmed: true,
  });
  expect(updated.eventId).toBe(second.eventId);
  expect(
    db
      .prepare('SELECT superseded_by FROM learning_events WHERE id=?')
      .get(first.eventId),
  ).toEqual({ superseded_by: second.eventId });
  expect(
    db
      .prepare('SELECT supersedes,answer_mode FROM learning_events WHERE id=?')
      .get(second.eventId),
  ).toEqual({ supersedes: first.eventId, answer_mode: 'coach_guided' });
  expect(count('review_items')).toBe(3);
  expect(count('review_logs')).toBe(6);
});
