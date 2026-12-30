import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  createManualClock,
  type PendingCheckpointVerdict,
  type PointVerdict,
} from '@qiandu/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, withImmediateTransaction } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { readChapterReadCoverage } from './checkpoint-coverage.ts';
import {
  confirmJudgment,
  confirmedChain,
  decisions,
  finalizeJudgmentInTx,
  fingerprint,
  suggestPointRating,
  type JudgmentConfirmInput,
  type JudgmentTiming,
} from './fsrs-judgment-kernel.ts';

const TIMING: JudgmentTiming = {
  nowIso: '2026-01-01T12:00:00.000Z',
  localDay: '2026-01-01',
  tzOffset: 0,
  targetRetention: 0.8,
};

let root: string;
let db: DatabaseSync;
let closeDb: () => void;

function seedBook() {
  db.prepare(
    `INSERT INTO books(id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,allow_outbound_content,active_l2_denominator,created_at,updated_at)
     VALUES ('book','hash','Kernel Book','book.pdf',1,'books/book.pdf',1,4,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
  ).run();
  db.prepare(
    `INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
     VALUES ('chapter','book',0,'Chapter 1',1,1,'1','1','outline',1,'2026-01-01T00:00:00Z')`,
  ).run();
  db.prepare(
    `INSERT INTO argument_clusters(id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,created_at,updated_at)
     VALUES ('cluster','book','chapter',1,'Claim','[]','[]','["one","two","three"]','[]','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
  ).run();
  const insert = db.prepare(
    `INSERT INTO knowledge_objects(id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,created_at,updated_at)
     VALUES (?,'book','chapter',?,'claim',?,'[]','candidate',3,0,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
  );
  for (const [index, id] of ['one', 'two', 'three'].entries())
    insert.run(id, index, `Statement ${id}`);
}

function insertPendingEvent(params: {
  id: string;
  answerMode?: string;
  questionId?: string | null;
  clusterId?: string | null;
  eventType?: string;
  objectIds?: readonly string[];
}) {
  db.prepare(
    `INSERT INTO learning_events(
       id,book_id,chapter_id,cluster_id,event_type,trigger_reason,object_ids_json,question_id,
       question_snapshot_json,question_version,answer_text,answer_mode,hint_level,hint_trace_json,
       point_judgments_json,pending_draft_json,started_at,submitted_at,created_at,local_day,tz_offset
     ) VALUES (?, 'book', 'chapter', ?, ?, 'cluster_end', ?, ?, '{}', 1, 'answer', ?, 'none', '[]',
       '[]', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01', 0)`,
  ).run(
    params.id,
    params.clusterId ?? null,
    params.eventType ?? 'checkpoint',
    JSON.stringify(params.objectIds ?? ['one', 'two', 'three']),
    params.questionId ?? null,
    params.answerMode ?? 'free_text',
  );
}

const baseRating = (verdict: PointVerdict) =>
  verdict === 'hit' ? 'good' : verdict === 'partial' ? 'hard' : 'again';

function verdictFor(
  eventId: string,
  points: readonly { objectId: string; verdict: PointVerdict }[],
): PendingCheckpointVerdict {
  return {
    eventId,
    modelUsed: 'test-model',
    providerName: 'test-provider',
    reasoningLevel: null,
    thought: null,
    wholeSuggestedRating: 'good',
    overallFeedback: 'ok',
    pointJudgments: points.map((point) => ({
      objectId: point.objectId,
      statement: `Statement ${point.objectId}`,
      verdict: point.verdict,
      suggestedRating: baseRating(point.verdict),
      feedback: 'feedback',
      verbatimCopyDetected: false,
      evidenceAnchors: [],
      evidenceSource: 'model' as const,
    })),
    previewDueByObjectId: {},
  };
}

function confirm(params: {
  eventId: string;
  scope?: Parameters<typeof confirmJudgment>[0]['scope'];
  scopeKey?: string;
  verdict?: PendingCheckpointVerdict;
  input?: Partial<JudgmentConfirmInput>;
  coverageObjectIds?: readonly string[];
  timing?: JudgmentTiming;
  extraExclusions?: readonly { objectId: string; reason: string }[];
}) {
  const scope = params.scope ?? {
    bookId: 'book',
    chapterId: 'chapter',
    questionId: 'question',
  };
  const verdict =
    params.verdict ??
    verdictFor(params.eventId, [
      { objectId: 'one', verdict: 'hit' },
      { objectId: 'two', verdict: 'partial' },
      { objectId: 'three', verdict: 'missed' },
    ]);
  return withImmediateTransaction(db, () =>
    confirmJudgment({
      db,
      bookId: 'book',
      scope,
      scopeKey: params.scopeKey ?? 'question',
      input: {
        eventId: params.eventId,
        requestId: `request-${params.eventId}`,
        ...params.input,
      },
      timing: params.timing ?? TIMING,
      coverageObjectIds: params.coverageObjectIds ?? ['one', 'two', 'three'],
      resolveVerdict: () => verdict,
      extraExclusions: params.extraExclusions,
    }),
  );
}

function count(table: string) {
  return Number(
    db.prepare(`SELECT count(*) AS total FROM ${table}`).get()!.total,
  );
}

function expectConflict(fn: () => unknown, message?: RegExp) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ statusCode: 409 });
  if (message) expect(String((caught as Error).message)).toMatch(message);
}

function expectValidationError(fn: () => unknown, message?: RegExp) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ statusCode: 400 });
  if (message) expect(String((caught as Error).message)).toMatch(message);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qiandu-kernel-'));
  const opened = openDatabase({
    dataDir: initializeDataDir(root),
    clock: createManualClock('2026-01-01T12:00:00Z'),
  });
  db = opened.db;
  closeDb = opened.close;
  seedBook();
});

afterEach(() => {
  closeDb();
  rmSync(root, { recursive: true, force: true });
});

describe('suggestPointRating', () => {
  it('maps verdicts to base ratings and applies hint caps', () => {
    expect(suggestPointRating('hit', 'none')).toBe('good');
    expect(suggestPointRating('partial', 'none')).toBe('hard');
    expect(suggestPointRating('missed', 'none')).toBe('again');
    expect(suggestPointRating('hit', 'direction')).toBe('good');
    expect(suggestPointRating('hit', 'keywords')).toBe('good');
    expect(suggestPointRating('hit', 'half_answer')).toBe('hard');
    expect(suggestPointRating('partial', 'half_answer')).toBe('hard');
    expect(suggestPointRating('missed', 'half_answer')).toBe('again');
    expect(suggestPointRating('hit', 'full_answer')).toBeNull();
    expect(suggestPointRating('partial', 'full_answer')).toBeNull();
    expect(suggestPointRating('missed', 'full_answer')).toBeNull();
  });
});

describe('decisions and fingerprint', () => {
  it('applies D45 per-point actions with downgradeAll defaults and explicit overrides', () => {
    const verdict = verdictFor('event', [
      { objectId: 'one', verdict: 'hit' },
      { objectId: 'two', verdict: 'hit' },
      { objectId: 'three', verdict: 'hit' },
    ]);
    expect(
      decisions(verdict, {
        downgradeAll: true,
        adjustments: { one: 'accept', three: 'disable' },
      }).map((point) => point.adjustmentAction),
    ).toEqual(['accept', 'downgrade_one', 'disable']);
    expect(
      decisions(verdict, {
        adjustments: { two: 'downgrade_one' },
      }).map((point) => point.adjustmentAction),
    ).toEqual(['accept', 'downgrade_one', 'accept']);
    expectValidationError(() =>
      decisions(verdict, { adjustments: { foreign: 'accept' } }),
    );
  });

  it('fingerprints scope keys, update flags and sorted adjustments deterministically', () => {
    const input = {
      eventId: 'event',
      requestId: 'request',
      adjustments: { two: 'disable' as const, one: 'downgrade_one' as const },
    };
    const base = fingerprint('book', 'cluster-1', input);
    expect(
      fingerprint('book', 'cluster-1', {
        ...input,
        adjustments: { one: 'downgrade_one', two: 'disable' },
      }),
    ).toBe(base);
    expect(fingerprint('book', 'cluster-2', input)).not.toBe(base);
    expect(
      fingerprint('book', 'cluster-1', { ...input, eventId: 'other' }),
    ).not.toBe(base);
    expect(
      fingerprint('book', 'cluster-1', { ...input, updateConfirmed: true }),
    ).not.toBe(base);
    expect(
      fingerprint('book', 'cluster-1', { ...input, downgradeAll: true }),
    ).not.toBe(base);
  });
});

describe('confirmJudgment', () => {
  it('rejects upward actions, disables mapped points and skips state when every point is excluded', () => {
    insertPendingEvent({ id: 'e1', questionId: 'question' });
    expectValidationError(
      () =>
        confirm({
          eventId: 'e1',
          input: {
            requestId: 'bad',
            adjustments: { one: 'easy' as never },
          },
        }),
      /Invalid rating or adjustment/,
    );
    expectValidationError(
      () =>
        confirm({
          eventId: 'e1',
          input: {
            requestId: 'bad2',
            adjustments: { one: 'upgrade_one' as never },
          },
        }),
      /Invalid rating or adjustment/,
    );
    expect(count('review_items')).toBe(0);

    const downgraded = confirm({
      eventId: 'e1',
      input: { requestId: 'downgrade-all', downgradeAll: true },
    });
    expect(downgraded.results.map((result) => result.finalRating)).toEqual([
      'hard',
      'again',
      'again',
    ]);
    expect(downgraded.results.map((result) => result.finalStatus)).toEqual([
      'judged',
      'judged',
      'judged',
    ]);
    expect(count('review_items')).toBe(3);
    expect(count('review_logs')).toBe(3);

    insertPendingEvent({ id: 'e2', questionId: 'question' });
    const disabled = confirm({
      eventId: 'e2',
      input: {
        requestId: 'all-disabled',
        updateConfirmed: true,
        adjustments: {
          one: 'disable',
          two: 'disable',
          three: 'disable',
        },
      },
    });
    expect(disabled.results.every((result) => !result.stateWrite)).toBe(true);
    const row = db
      .prepare(
        'SELECT state_write,final_rating,rating_source,explicit_exclusions_json FROM learning_events WHERE id=?',
      )
      .get('e2') as {
      state_write: number;
      final_rating: string | null;
      rating_source: string | null;
      explicit_exclusions_json: string;
    };
    expect(row).toEqual({
      state_write: 0,
      final_rating: null,
      rating_source: null,
      explicit_exclusions_json: JSON.stringify(
        ['one', 'two', 'three'].map((objectId) => ({
          objectId,
          reason: 'disabled',
        })),
      ),
    });
  });

  it('keeps explicitly disabled points out of FSRS state writes (full-answer hint cap is unit-tested via suggestPointRating === null and skipped upstream)', () => {
    // A full_answer hint yields suggestPointRating(...) === null and is
    // intercepted by hasFullAnswerNullRating before a pending verdict exists;
    // this test covers the explicit-disable exclusion path that shares the
    // zero-state-write guarantee.
    expect(suggestPointRating('hit', 'full_answer')).toBeNull();
    insertPendingEvent({ id: 'hint', questionId: 'question' });
    const verdict = verdictFor('hint', [
      { objectId: 'one', verdict: 'hit' },
      { objectId: 'two', verdict: 'hit' },
    ]);
    const response = withImmediateTransaction(db, () =>
      finalizeJudgmentInTx(
        { db },
        verdict,
        {
          bookId: 'book',
          eventId: 'hint',
          ...TIMING,
          points: decisions(verdict, {
            adjustments: { one: 'disable', two: 'disable' },
          }),
        },
        { requestId: 'hint-request' },
        'hint-hash',
      ),
    );
    expect(response.results.every((result) => !result.stateWrite)).toBe(true);
    expect(count('review_items')).toBe(0);
    expect(count('review_logs')).toBe(0);
    expect(
      db
        .prepare(
          'SELECT confirmed_at,state_write,final_rating FROM learning_events WHERE id=?',
        )
        .get('hint'),
    ).toEqual({
      confirmed_at: TIMING.nowIso,
      state_write: 0,
      final_rating: null,
    });
  });

  it('writes coach_guided events, replays idempotently and enforces request payload identity', () => {
    insertPendingEvent({
      id: 'coach-1',
      answerMode: 'coach_guided',
      clusterId: 'cluster',
    });
    const first = confirm({
      eventId: 'coach-1',
      scope: { bookId: 'book', chapterId: 'chapter', clusterId: 'cluster' },
      scopeKey: 'cluster',
      input: { requestId: 'coach-confirm' },
    });
    expect(first.idempotentReplay).toBe(false);
    expect(first.supersededEventId).toBeNull();
    expect(first.results).toMatchObject([
      { objectId: 'one', finalRating: 'good', stateWrite: true },
      { objectId: 'two', finalRating: 'hard', stateWrite: true },
      { objectId: 'three', finalRating: 'again', stateWrite: true },
    ]);
    expect(
      db
        .prepare(
          'SELECT answer_mode,state_write,confirmed_at,request_id FROM learning_events WHERE id=?',
        )
        .get('coach-1'),
    ).toEqual({
      answer_mode: 'coach_guided',
      state_write: 1,
      confirmed_at: TIMING.nowIso,
      request_id: 'coach-confirm',
    });
    expect(count('review_items')).toBe(3);
    expect(count('review_logs')).toBe(3);

    const replay = confirm({
      eventId: 'coach-1',
      scope: { bookId: 'book', chapterId: 'chapter', clusterId: 'cluster' },
      scopeKey: 'cluster',
      input: { requestId: 'coach-confirm' },
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.eventId).toBe('coach-1');
    expect(replay.results).toEqual(first.results);
    expect(count('review_logs')).toBe(3);

    expectConflict(
      () =>
        confirm({
          eventId: 'coach-1',
          scope: { bookId: 'book', chapterId: 'chapter', clusterId: 'cluster' },
          scopeKey: 'cluster',
          input: {
            requestId: 'coach-confirm',
            adjustments: { one: 'downgrade_one' },
          },
        }),
      /Request ID already used/,
    );
  });

  it('enforces the D60 confirmation lock and recomputes updates from the root baseline across coach_guided events', () => {
    insertPendingEvent({
      id: 'root',
      answerMode: 'coach_guided',
      clusterId: 'cluster',
    });
    const scope = {
      bookId: 'book',
      chapterId: 'chapter',
      clusterId: 'cluster',
    };
    confirm({
      eventId: 'root',
      scope,
      scopeKey: 'cluster',
      input: { requestId: 'root-confirm' },
    });
    const rootBefore = db
      .prepare('SELECT scheduler_before_json FROM learning_events WHERE id=?')
      .get('root') as { scheduler_before_json: string };
    const baseline = JSON.parse(rootBefore.scheduler_before_json);
    expect(baseline.one.reps).toBe(0);

    const chain = confirmedChain(db, scope);
    expect(chain?.existing.id).toBe('root');
    expect(chain?.root.id).toBe('root');

    insertPendingEvent({
      id: 'update',
      answerMode: 'free_text',
      clusterId: 'cluster',
    });
    expectConflict(
      () =>
        confirm({
          eventId: 'update',
          scope,
          scopeKey: 'cluster',
          input: { requestId: 'update-no-flag' },
        }),
      /already has a confirmed judgment/,
    );

    const laterTiming: JudgmentTiming = {
      ...TIMING,
      nowIso: '2026-01-02T12:00:00.000Z',
      localDay: '2026-01-02',
    };
    const updated = confirm({
      eventId: 'update',
      scope,
      scopeKey: 'cluster',
      timing: laterTiming,
      input: {
        requestId: 'update-explicit',
        updateConfirmed: true,
        adjustments: { one: 'downgrade_one' },
      },
    });
    expect(updated.eventId).toBe('update');
    expect(updated.supersededEventId).toBe('root');
    expect(
      db
        .prepare(
          'SELECT supersedes,superseded_by,answer_mode FROM learning_events WHERE id=?',
        )
        .get('root'),
    ).toEqual({
      supersedes: null,
      superseded_by: 'update',
      answer_mode: 'coach_guided',
    });
    const updatedRow = db
      .prepare(
        'SELECT supersedes,scheduler_before_json,point_judgments_json FROM learning_events WHERE id=?',
      )
      .get('update') as {
      supersedes: string;
      scheduler_before_json: string;
      point_judgments_json: string;
    };
    expect(updatedRow.supersedes).toBe('root');
    expect(JSON.parse(updatedRow.scheduler_before_json)).toEqual(baseline);
    expect(
      JSON.parse(updatedRow.point_judgments_json).map(
        (entry: { adjustment: string; finalRating: string }) => [
          entry.adjustment,
          entry.finalRating,
        ],
      ),
    ).toEqual([
      ['downgrade_one', 'hard'],
      ['accept', 'hard'],
      ['accept', 'again'],
    ]);
    const reviewOne = db
      .prepare(
        "SELECT fsrs_state_json,baseline_before_today_json FROM review_items WHERE knowledge_object_id='one'",
      )
      .get() as { fsrs_state_json: string; baseline_before_today_json: string };
    expect(JSON.parse(reviewOne.baseline_before_today_json)).toEqual(
      baseline.one,
    );
    expect(JSON.parse(reviewOne.fsrs_state_json).reps).toBe(1);
    expect(count('review_items')).toBe(3);
    expect(count('review_logs')).toBe(6);
  });

  it('rejects explicit updates when a newer review log exists outside the confirmation chain', () => {
    insertPendingEvent({ id: 'root', questionId: 'question' });
    confirm({ eventId: 'root', input: { requestId: 'root-confirm' } });
    const item = db
      .prepare("SELECT id FROM review_items WHERE knowledge_object_id='one'")
      .get() as { id: string };
    db.prepare(
      `INSERT INTO review_logs(id,book_id,review_item_id,learning_event_id,rating,rating_source,
         scheduler_before_json,scheduler_after_json,local_day,reviewed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      randomUUID(),
      'book',
      item.id,
      null,
      'good',
      'user_self_rated',
      '{}',
      '{}',
      '2026-01-01',
      '2026-01-01T13:00:00.000Z',
    );
    const beforeItems = db
      .prepare('SELECT * FROM review_items ORDER BY knowledge_object_id')
      .all();
    insertPendingEvent({ id: 'update', questionId: 'question' });
    expectConflict(
      () =>
        confirm({
          eventId: 'update',
          input: { requestId: 'blocked', updateConfirmed: true },
        }),
      /复习/,
    );
    expect(
      db
        .prepare('SELECT * FROM review_items ORDER BY knowledge_object_id')
        .all(),
    ).toEqual(beforeItems);
    expect(count('review_logs')).toBe(4);
    expect(
      db
        .prepare(
          'SELECT confirmed_at,request_id FROM learning_events WHERE id=?',
        )
        .get('update'),
    ).toEqual({ confirmed_at: null, request_id: null });
  });

  it('counts confirmed coach_guided events in chapter read coverage and ignores superseded ones', () => {
    insertPendingEvent({
      id: 'coach-coverage',
      answerMode: 'coach_guided',
      questionId: 'question',
    });
    confirm({
      eventId: 'coach-coverage',
      input: { requestId: 'coverage-confirm' },
      verdict: verdictFor('coach-coverage', [
        { objectId: 'one', verdict: 'hit' },
        { objectId: 'two', verdict: 'partial' },
        { objectId: 'three', verdict: 'missed' },
      ]),
    });
    expect(readChapterReadCoverage(db, 'book', 'chapter')).toEqual({
      activeObjectIds: ['one', 'two', 'three'],
      hitObjectIds: ['one'],
      partialObjectIds: ['two'],
      missedObjectIds: ['three'],
      unjudgedObjectIds: [],
      checkpointCoverage: 1 / 3,
    });

    db.prepare(
      `INSERT INTO learning_events(
         id,book_id,chapter_id,event_type,trigger_reason,object_ids_json,question_id,
         question_snapshot_json,answer_text,answer_mode,point_judgments_json,confirmed_at,superseded_by,started_at,created_at,local_day,tz_offset
       ) VALUES ('superseded-coach','book','chapter','checkpoint','cluster_end','["one"]','question',
         '{}','ans','coach_guided',?,'2026-01-01T10:00:00Z','replacement','2026-01-01T10:00:00Z','2026-01-01T10:00:00Z','2026-01-01',0)`,
    ).run(JSON.stringify([{ objectId: 'one', verdict: 'missed' }]));
    expect(readChapterReadCoverage(db, 'book', 'chapter').hitObjectIds).toEqual(
      ['one'],
    );
  });
});
