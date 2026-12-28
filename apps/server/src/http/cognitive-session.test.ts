import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  buildActiveSessionRoute,
  buildLearningSessionRoute,
  buildLearningSessionsRoute,
  buildPreReadingRoute,
  buildReadingProgressRoute,
  type LearningSessionRecord,
  type QuestionSnapshot,
  type ReadingProgressResponse,
  type PreReadingStateResponse,
} from '@qiandu/shared';
import { isReclaimExempt } from '../cognitive/pre-reading-service.ts';
import { parseProgress } from './cognitive-session-input.ts';
import { createQianduServer, type QianduServer } from './server.ts';

let server: QianduServer;
let workDir: string;
let url: string;
let db: DatabaseSync;
const progress = buildReadingProgressRoute('book');
const sessions = buildLearningSessionsRoute('book');
const active = buildActiveSessionRoute('book');
const chapter = buildPreReadingRoute('book', 'chapter');

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'qiandu-session-'));
  server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(workDir, 'data'),
    webDistDir: join(workDir, 'web'),
    authMode: 'none',
  });
  url = (await server.start()).url;
  db = server.getDatabase()!.db;
  db.exec(`INSERT INTO books(id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_goal,created_at,updated_at)
    VALUES ('book','hash','Book','book.pdf',100,'books/book.pdf','学会提问','now','now'),('other','hash2','Other','other.pdf',100,'books/other.pdf',NULL,'now','now');
    INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
    VALUES ('chapter','book',0,'One',1,6,'i','vi','outline',1,'now'),('next','book',1,'Two',7,9,'7','9','outline',1,'now'),('foreign','other',0,'Other',1,1,'1','1','outline',1,'now');
    INSERT INTO reading_units(id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,created_at)
    VALUES ('unit','book','chapter',0,'{}','{}',1,5,'now'),('outside','other','foreign',0,'{}','{}',1,1,'now');`);
  for (const id of ['first', 'second', 'rejected'])
    db.prepare(
      `INSERT INTO questions(id,book_id,chapter_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,qc_status,created_at)
    VALUES (?,'book','chapter','pre_reading',?,'[{"objectId":"idea","text":"key"}]','["idea"]','[]',?,'now')`,
    ).run(id, `${id}?`, id === 'rejected' ? 'rejected' : 'passed');
});
afterEach(async () => {
  await server.stop();
  rmSync(workDir, { recursive: true, force: true });
});

async function request<Result = { session: LearningSessionRecord }>(
  path: string,
  method = 'GET',
  body?: unknown,
  expected = 200,
) {
  const response = await fetch(url + path, {
    method,
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(expected);
  if (expected >= 400)
    expect(result).toMatchObject({
      error: {
        code:
          expected === 409
            ? 'SUBMISSION_CONFLICT'
            : expected === 404
              ? 'NOT_FOUND'
              : 'VALIDATION_ERROR',
      },
    });
  return result as Result;
}

it('reads defaults and passed questions without creating or touching any rows', async () => {
  const changes = () => db.prepare('SELECT total_changes() AS count').get();
  const before = changes();
  expect(
    (await request<ReadingProgressResponse>(progress)).progress
      .currentPhysicalPage,
  ).toBe(1);
  expect(await request(active)).toEqual({ session: null });
  const state = await request<PreReadingStateResponse>(chapter);
  expect(state).toMatchObject({
    bookGoal: '学会提问',
    chapterGoal: null,
    preReadingStatus: 'not_started',
    questions: [{ questionId: 'first' }, { questionId: 'second' }],
  });
  expect(state.questions[0]).not.toHaveProperty('answerPoints');
  expect(changes()).toEqual(before);
});

it('merges chapter state and checkpoint keys across independent progress writes', async () => {
  const position = {
    currentPhysicalPage: 4,
    currentChapterId: 'chapter',
    currentUnitId: 'unit',
    scrollRatio: 0.4,
    zoom: 1.2,
    lastStage: 'reading',
  };
  await request(progress, 'PUT', {
    ...position,
    chapterId: 'chapter',
    chapterState: {
      chapterGoal: '实践',
      checkpointStates: { first: 'answered' },
    },
  });
  await request(progress, 'PUT', {
    chapterId: 'next',
    chapterState: { postReadingMode: 'fast' },
  });
  await request(progress, 'PUT', {
    chapterId: 'chapter',
    chapterState: { checkpointStates: { second: 'skipped' } },
  });
  for (const invalid of [
    { currentPhysicalPage: 0 },
    { currentChapterId: 'foreign' },
    { currentUnitId: 'outside' },
    { chapterId: 'foreign', chapterState: { chapterGoal: 'wrong' } },
  ])
    await request(progress, 'PUT', invalid, 422);
  expect(
    (await request<ReadingProgressResponse>(progress)).progress,
  ).toMatchObject({
    ...position,
    chapterStates: {
      chapter: {
        chapterGoal: '实践',
        checkpointStates: { first: 'answered', second: 'skipped' },
      },
      next: { postReadingMode: 'fast' },
    },
  });
});

it('resumes one active session and permanently closes it', async () => {
  await request(
    sessions,
    'POST',
    { chapterId: 'foreign', stage: 'reading' },
    422,
  );
  const { session } = await request(sessions, 'POST', { stage: 'reading' });
  expect(session.id).toMatch(/^ls_[a-f0-9]+$/);
  const input = {
    stage: 'pre_reading',
    chapterId: 'chapter',
    resumePayload: { step: 1 },
  };
  expect((await request(sessions, 'POST', input)).session).toMatchObject({
    id: session.id,
    ...input,
  });
  expect((await request(active)).session).toMatchObject({
    id: session.id,
    status: 'active',
    ...input,
  });
  const path = buildLearningSessionRoute(session.id);
  await request(path, 'PATCH', { chapterId: 'foreign' }, 422);
  expect(
    (await request(path, 'PATCH', { stage: 'reading', resumePayload: null }))
      .session.resumePayload,
  ).toBeNull();
  expect((await request(path, 'PATCH', { close: true })).session).toMatchObject(
    { status: 'closed', closedAt: expect.any(String) },
  );
  await request(path, 'PATCH', { stage: 'reading' }, 409);
  await request(
    chapter,
    'POST',
    { requestId: 'closed', action: 'skip', sessionId: session.id },
    409,
  );
  expect(await request(chapter)).toMatchObject({
    preReadingStatus: 'not_started',
  });
  expect((await request(active)).session).toBeNull();
  expect((await request(sessions, 'POST', input)).session.id).not.toBe(
    session.id,
  );
});

it('persists a goal independently without completing the questions or advancing the session', async () => {
  const { session } = await request(sessions, 'POST', {
    stage: 'pre_reading',
    chapterId: 'chapter',
  });
  const body = {
    sessionId: session.id,
    action: 'submit',
    requestId: 'goal',
    chapterGoal: '找出论据',
  };
  const receipt = await request(chapter, 'POST', body);
  expect(receipt).toMatchObject({
    chapterGoal: '找出论据',
    preReadingStatus: 'not_started',
  });
  expect(await request(chapter, 'POST', body)).toEqual(receipt);
  expect(await request(chapter)).toEqual(receipt);
  expect((await request(active)).session.stage).toBe('pre_reading');
  expect(
    db.prepare('SELECT answer_mode,state_write FROM learning_events').all(),
  ).toEqual([{ answer_mode: 'goal', state_write: 0 }]);
});

it('stores pure question snapshots and replays committed state without scheduling', async () => {
  const { session } = await request(sessions, 'POST', {
    stage: 'pre_reading',
    chapterId: 'chapter',
  });
  const answers = [
    { questionId: 'first', answerText: '猜测一' },
    { questionId: 'second', answerText: '猜测二' },
  ];
  const body = {
    sessionId: session.id,
    action: 'submit',
    requestId: 'guess',
    chapterGoal: '练习',
    answers,
    tzOffset: 480,
    localDay: '2026-01-01',
  };
  await request(
    chapter,
    'POST',
    {
      ...body,
      answers: [answers[0], { questionId: 'rejected', answerText: 'bad' }],
    },
    422,
  );
  const receipt = await request<PreReadingStateResponse>(chapter, 'POST', body);
  expect(receipt).toMatchObject({
    chapterGoal: '练习',
    preReadingStatus: 'completed',
    questions: [{ existingAnswer: '猜测一' }, { existingAnswer: '猜测二' }],
  });
  expect(await request(chapter)).toEqual(receipt);
  expect(await request(chapter, 'POST', body)).toStrictEqual(receipt);
  expect((await request(active)).session.stage).toBe('reading');
  await request(chapter, 'POST', { ...body, chapterGoal: 'changed' }, 409);
  const skip = { requestId: 'skip', action: 'skip', useBookGoal: true };
  const skipError = await request<{ error: { code: string } }>(
    chapter,
    'POST',
    skip,
    409,
  );
  expect(skipError.error.code).toBe('SUBMISSION_CONFLICT');
  expect(await request(chapter, 'POST', body)).toStrictEqual(receipt);
  expect(await request(chapter)).toStrictEqual(receipt);
  const events = db
    .prepare('SELECT * FROM learning_events ORDER BY rowid')
    .all();
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({
    session_id: session.id,
    answer_text: '猜测一',
    local_day: '2026-01-01',
    tz_offset: 480,
  });
  for (const [index, event] of events.entries()) {
    const answer = answers[index];
    const snapshot: QuestionSnapshot = {
      questionType: 'pre_reading',
      stem: answer ? `${answer.questionId}?` : '',
      answerPoints: answer ? [{ objectId: 'idea', text: 'key' }] : [],
      coverageObjectIds: answer ? ['idea'] : [],
      evidenceAnchors: [],
    };
    expect(JSON.parse(String(event.question_snapshot_json))).toStrictEqual(
      snapshot,
    );
    expect(event).toMatchObject({
      event_type: 'pre_reading',
      trigger_reason: 'manual',
      state_write: 0,
      model_suggested_rating: null,
      final_rating: null,
    });
  }
  for (const table of ['review_items', 'review_logs'])
    expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
});

it('allows skipping pre-reading when no question has been answered', async () => {
  const { session } = await request(sessions, 'POST', {
    stage: 'pre_reading',
    chapterId: 'chapter',
  });
  const skipped = await request<PreReadingStateResponse>(chapter, 'POST', {
    sessionId: session.id,
    requestId: 'skip-unanswered',
    action: 'skip',
    useBookGoal: true,
  });
  expect(skipped).toMatchObject({
    chapterGoal: null,
    preReadingStatus: 'skipped',
  });
  expect((await request(active)).session.stage).toBe('reading');
  const events = db
    .prepare('SELECT answer_mode,state_write FROM learning_events')
    .all();
  expect(events).toEqual([{ answer_mode: 'skipped', state_write: 0 }]);
});

it('supports independent single-question submission, rejects overwrites, and allows submitting remaining questions', async () => {
  const { session } = await request(sessions, 'POST', {
    stage: 'pre_reading',
    chapterId: 'chapter',
  });
  const firstBody = {
    sessionId: session.id,
    action: 'submit',
    requestId: 'single-1',
    chapterGoal: '只先猜一题',
    answers: [{ questionId: 'first', answerText: '第一题猜测' }],
  };
  const partial = await request<PreReadingStateResponse>(
    chapter,
    'POST',
    firstBody,
  );
  expect(partial).toMatchObject({
    chapterGoal: '只先猜一题',
    preReadingStatus: 'completed',
    questions: [
      { questionId: 'first', existingAnswer: '第一题猜测' },
      { questionId: 'second' },
    ],
  });
  expect(partial.questions[1]?.existingAnswer).toBeUndefined();
  expect((await request(active)).session.stage).toBe('reading');

  // Idempotent replay of the committed single-question request must still succeed.
  expect(await request(chapter, 'POST', firstBody)).toStrictEqual(partial);

  // Re-submitting an already answered question (alone or mixed with an unanswered one) must fail with 409.
  await request(
    chapter,
    'POST',
    {
      sessionId: session.id,
      action: 'submit',
      requestId: 'overwrite-1',
      answers: [{ questionId: 'first', answerText: '想覆盖第一题' }],
    },
    409,
  );
  await request(
    chapter,
    'POST',
    {
      sessionId: session.id,
      action: 'submit',
      requestId: 'overwrite-mixed',
      answers: [
        { questionId: 'first', answerText: '想覆盖第一题' },
        { questionId: 'second', answerText: '第二题不应落库' },
      ],
    },
    409,
  );
  // Confirm transaction rolled back completely.
  expect(await request(chapter)).toStrictEqual(partial);

  // Submitting the remaining unanswered question succeeds and preserves the first guess.
  const completed = await request<PreReadingStateResponse>(chapter, 'POST', {
    sessionId: session.id,
    action: 'submit',
    requestId: 'single-2',
    answers: [{ questionId: 'second', answerText: '第二题猜测' }],
  });
  expect(completed).toMatchObject({
    chapterGoal: '只先猜一题',
    preReadingStatus: 'completed',
    questions: [
      { questionId: 'first', existingAnswer: '第一题猜测' },
      { questionId: 'second', existingAnswer: '第二题猜测' },
    ],
  });

  // Duplicate questionId in the same request and blank answer remain rejected.
  await request(
    chapter,
    'POST',
    {
      action: 'submit',
      requestId: 'dup-in-req',
      answers: [
        { questionId: 'second', answerText: 'a' },
        { questionId: 'second', answerText: 'b' },
      ],
    },
    422,
  );

  const events = db
    .prepare(
      'SELECT question_id,answer_text,answer_mode,state_write FROM learning_events ORDER BY rowid',
    )
    .all();
  expect(events).toEqual([
    {
      question_id: 'first',
      answer_text: '第一题猜测',
      answer_mode: 'free_text',
      state_write: 0,
    },
    {
      question_id: 'second',
      answer_text: '第二题猜测',
      answer_mode: 'free_text',
      state_write: 0,
    },
  ]);
  for (const table of ['review_items', 'review_logs'])
    expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
});

it('rejects non-finite scroll ratios at the input boundary', () => {
  for (const scrollRatio of [NaN, Infinity, -Infinity])
    expect(() => parseProgress({ scrollRatio })).toThrow(
      'Invalid field: scrollRatio',
    );
});

it('validates consecutive visible page ranges on progress writes', () => {
  const valid = parseProgress({
    currentPhysicalPage: 3,
    scrollRatio: 0.6,
    visiblePageRanges: [
      { physicalPage: 3, topRatio: 0.6, bottomRatio: 1 },
      { physicalPage: 4, topRatio: 0, bottomRatio: 0.4 },
    ],
  });
  expect(valid.visiblePageRanges).toHaveLength(2);
  for (const visiblePageRanges of [
    [{ physicalPage: 3, topRatio: 0.6, bottomRatio: 0.5 }],
    [{ physicalPage: 3, topRatio: '0.6', bottomRatio: 1 }],
    [],
    [
      { physicalPage: 3, topRatio: 0.6, bottomRatio: 1 },
      { physicalPage: 5, topRatio: 0, bottomRatio: 0.4 },
    ],
    [
      { physicalPage: 3, topRatio: 0.6, bottomRatio: 1 },
      { physicalPage: 4, topRatio: 0, bottomRatio: 0.4, text: 'forged' },
    ],
  ])
    expect(() =>
      parseProgress({
        currentPhysicalPage: 3,
        scrollRatio: 0.6,
        visiblePageRanges,
      }),
    ).toThrow('Invalid field:');
});

it('rejects malformed bodies and hides soft-deleted books from direct and nested routes', async () => {
  await request(progress, 'PUT', { zoom: 'high' }, 400);
  await request(
    progress,
    'PUT',
    {
      chapterId: 'chapter',
      chapterState: { checkpointStates: { bad: 'unknown' } },
    },
    400,
  );
  await request(sessions, 'POST', { stage: 'reading', resumePayload: [] }, 400);
  await request(chapter, 'POST', { requestId: ' ', action: 'skip' }, 400);
  await request(
    chapter,
    'POST',
    { requestId: 'day', action: 'skip', localDay: '2026-02-30' },
    400,
  );
  const { session } = await request(sessions, 'POST', { stage: 'reading' });
  db.exec("UPDATE books SET deleted_at='now' WHERE id='book'");
  for (const route of [progress, active, chapter])
    await request(route, 'GET', undefined, 404);
  await request(progress, 'PUT', { currentPhysicalPage: 2 }, 404);
  await request(
    buildLearningSessionRoute(session.id),
    'PATCH',
    { close: true },
    404,
  );
});

it('serves pre_reading_map_json, validates stance submissions, keeps stance append-only, and computes reclaimExempt', async () => {
  // Unprepared chapter ('next') without chapter_prep_states row returns 200 with map: null.
  const unprepped = await request<PreReadingStateResponse>(
    buildPreReadingRoute('book', 'next'),
  );
  expect(unprepped.map).toBeNull();
  expect(unprepped.stanceAnswer).toBeNull();
  expect(unprepped.reclaimExempt).toBe(true);

  const map = {
    schemaVer: 1,
    promptVersion: 'prep-questions.v5',
    generatedAt: '2026-12-26T00:00:00.000Z',
    questions: [
      {
        questionKey: 'pr-1',
        stem: '为什么费力提取更牢固？',
        whyItMatters: null,
        evidenceAnchors: [],
      },
      {
        questionKey: 'pr-2',
        stem: '什么时候间隔最合适？',
        whyItMatters: null,
        evidenceAnchors: [],
      },
    ],
    stance: {
      questionKey: 'stance-1',
      stem: '反复重读和主动回想哪个更有效？',
      options: [
        { key: 'A', label: '反复重读' },
        { key: 'B', label: '主动回想' },
        { key: 'C', label: '暂无直觉' },
      ],
    },
  };
  db.prepare(
    `INSERT OR REPLACE INTO chapter_prep_states (chapter_id,book_id,status,pre_reading_map_json,updated_at)
     VALUES ('chapter','book','ready',?,'2026-12-26T00:00:00.000Z')`,
  ).run(JSON.stringify(map));

  const initial = await request<PreReadingStateResponse>(chapter);
  expect(initial.map).toEqual(map);
  expect(initial.reclaimExempt).toBe(true);

  // Validation errors
  await request(
    chapter,
    'POST',
    {
      action: 'stance',
      requestId: 'bad-key',
      stance: { key: 'D' },
    },
    400,
  );
  await request(
    chapter,
    'POST',
    {
      action: 'stance',
      requestId: 'too-long',
      stance: { key: 'A', reason: 'x'.repeat(501) },
    },
    400,
  );
  await request(
    chapter,
    'POST',
    {
      action: 'stance',
      requestId: 'with-answers',
      stance: { key: 'A' },
      answers: [{ questionId: 'first', answerText: 'nope' }],
    },
    422,
  );

  // Stance A with reason -> state_write=0, no review_items, reclaimExempt=false
  const choseA = await request<PreReadingStateResponse>(chapter, 'POST', {
    action: 'stance',
    requestId: 'st-1',
    stance: { key: 'A', reason: '直觉如此' },
  });
  expect(choseA.preReadingStatus).toBe('completed');
  expect(choseA.reclaimExempt).toBe(false);
  expect(choseA.stanceAnswer).toMatchObject({
    stanceKey: 'A',
    reason: '直觉如此',
  });
  expect(db.prepare('SELECT count(*) AS n FROM review_items').get()?.n).toBe(0);

  // Same requestId with different stance -> 409
  await request(
    chapter,
    'POST',
    {
      action: 'stance',
      requestId: 'st-1',
      stance: { key: 'B', reason: '改主意' },
    },
    409,
  );

  // Stance C with no reason -> latest wins, reclaimExempt=true (append-only)
  const choseC = await request<PreReadingStateResponse>(chapter, 'POST', {
    action: 'stance',
    requestId: 'st-2',
    stance: { key: 'C' },
  });
  expect(choseC.stanceAnswer).toMatchObject({ stanceKey: 'C', reason: '' });
  expect(choseC.reclaimExempt).toBe(true);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM learning_events WHERE answer_mode='stance_choice' AND state_write=0",
      )
      .get()?.n,
  ).toBe(2);

  // Stance C with reason -> reclaimExempt=false
  const choseCReason = await request<PreReadingStateResponse>(chapter, 'POST', {
    action: 'stance',
    requestId: 'st-3',
    stance: { key: 'C', reason: '想看证据' },
  });
  expect(choseCReason.reclaimExempt).toBe(false);

  // Skip is still allowed after stance_choice (no free_text event yet)
  const skipped = await request<PreReadingStateResponse>(chapter, 'POST', {
    action: 'skip',
    requestId: 'st-skip',
  });
  expect(skipped.preReadingStatus).toBe('skipped');
  expect(skipped.reclaimExempt).toBe(false);

  // Malformed pre_reading_map_json degrades to null without 500
  db.prepare(
    `UPDATE chapter_prep_states SET pre_reading_map_json='{broken' WHERE chapter_id='chapter'`,
  ).run();
  const broken = await request<PreReadingStateResponse>(chapter);
  expect(broken.map).toBeNull();
});

it('evaluates isReclaimExempt across goal, skipped, draft, free_text, and multiple stance events', () => {
  const ins = db.prepare(
    `INSERT INTO learning_events (id,book_id,chapter_id,event_type,trigger_reason,object_ids_json,question_snapshot_json,answer_text,answer_mode,state_write,started_at,created_at,local_day,tz_offset)
     VALUES (?,?,?,'pre_reading','manual','[]','{}',?,?,0,?,?,'2026-12-26',0)`,
  );
  // goal / skipped / draft do not require reclaim
  expect(isReclaimExempt(db, 'book', 'chapter')).toBe(true);
  ins.run(
    'e1',
    'book',
    'chapter',
    'goal',
    'goal',
    '2026-12-26T00:00:01Z',
    '2026-12-26T00:00:01Z',
  );
  ins.run(
    'e2',
    'book',
    'chapter',
    '',
    'skipped',
    '2026-12-26T00:00:02Z',
    '2026-12-26T00:00:02Z',
  );
  ins.run(
    'e3',
    'book',
    'chapter',
    'partial',
    'draft',
    '2026-12-26T00:00:03Z',
    '2026-12-26T00:00:03Z',
  );
  expect(isReclaimExempt(db, 'book', 'chapter')).toBe(true);
  // Latest stance wins: A -> C (empty reason) => exempt; then B => not exempt
  ins.run(
    'e4',
    'book',
    'chapter',
    JSON.stringify({ stanceKey: 'A', reason: '' }),
    'stance_choice',
    '2026-12-26T00:00:04Z',
    '2026-12-26T00:00:04Z',
  );
  expect(isReclaimExempt(db, 'book', 'chapter')).toBe(false);
  ins.run(
    'e5',
    'book',
    'chapter',
    JSON.stringify({ stanceKey: 'C', reason: '  ' }),
    'stance_choice',
    '2026-12-26T00:00:05Z',
    '2026-12-26T00:00:05Z',
  );
  expect(isReclaimExempt(db, 'book', 'chapter')).toBe(true);
  // free_text always requires reclaim even after stance C
  ins.run(
    'e6',
    'book',
    'chapter',
    'legacy answer',
    'free_text',
    '2026-12-26T00:00:06Z',
    '2026-12-26T00:00:06Z',
  );
  expect(isReclaimExempt(db, 'book', 'chapter')).toBe(false);
});
