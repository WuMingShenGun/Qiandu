import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createInitialFsrsCardState, createManualClock } from '@qiandu/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, withImmediateTransaction } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createFsrsWriteService, masteryAt } from './fsrs-write-service.ts';

const NOW = '2026-01-01T12:00:00.000Z';
const LOCAL_DAY = '2026-01-01';

let root: string;
let db: DatabaseSync;
let closeDb: () => void;

function seedBook() {
  db.prepare(
    `INSERT INTO books(id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,allow_outbound_content,active_l2_denominator,created_at,updated_at)
     VALUES ('book','hash','FSRS Book','book.pdf',1,'books/book.pdf',1,4,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
  ).run();
  db.prepare(
    `INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
     VALUES ('chapter','book',0,'Chapter 1',1,1,'1','1','outline',1,'2026-01-01T00:00:00Z')`,
  ).run();
  const insert = db.prepare(
    `INSERT INTO knowledge_objects(id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,created_at,updated_at)
     VALUES (?,'book','chapter',?,'claim',?,'[]','candidate',3,0,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
  );
  for (const [index, id] of ['one', 'two', 'three'].entries())
    insert.run(id, index, `Statement ${id}`);
}

const input = {
  bookId: 'book',
  localDay: LOCAL_DAY,
  nowIso: NOW,
  targetRetention: 0.8,
};

function expectStatus(fn: () => unknown, statusCode: number, message?: RegExp) {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ statusCode });
  if (message) expect(String((caught as Error).message)).toMatch(message);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qiandu-fsrs-write-'));
  const opened = openDatabase({
    dataDir: initializeDataDir(root),
    clock: createManualClock(NOW),
  });
  db = opened.db;
  closeDb = opened.close;
  seedBook();
});

afterEach(() => {
  closeDb();
  rmSync(root, { recursive: true, force: true });
});

describe('fsrs-write-service previewAdjustments', () => {
  it('applies D45 adjustments, disables excluded points and validates payloads without writing', () => {
    const service = createFsrsWriteService(db);
    const preview = service.previewAdjustments({
      ...input,
      points: [
        {
          objectId: 'one',
          verdict: 'hit',
          suggestedRating: 'good',
          adjustmentAction: 'accept',
        },
        {
          objectId: 'two',
          verdict: 'partial',
          suggestedRating: 'hard',
          adjustmentAction: 'downgrade_one',
        },
        {
          objectId: 'three',
          verdict: 'hit',
          suggestedRating: 'good',
          adjustmentAction: 'disable',
        },
      ],
    });
    expect(preview.results).toMatchObject([
      {
        objectId: 'one',
        finalRating: 'good',
        finalStatus: 'judged',
        stateWrite: true,
        ratingSource: 'user_confirmed',
        masteryScore: 100,
        masteryColor: 'green',
      },
      {
        objectId: 'two',
        finalRating: 'again',
        finalStatus: 'judged',
        stateWrite: true,
        ratingSource: 'user_downgraded',
      },
      {
        objectId: 'three',
        finalRating: null,
        finalStatus: 'disabled',
        stateWrite: false,
        dueAt: null,
        masteryScore: null,
        masteryColor: 'gray',
      },
    ]);
    expect(preview.schedulerBefore.one!.reps).toBe(0);
    expect(preview.schedulerBefore).not.toHaveProperty('three');
    expect(preview.schedulerAfter.one!.reps).toBe(1);
    expect(preview.previewDueByObjectId.three).toBeNull();
    expect(
      Number(
        db.prepare('SELECT count(*) AS total FROM review_items').get()!.total,
      ),
    ).toBe(0);
    expect(
      Number(
        db.prepare('SELECT count(*) AS total FROM review_logs').get()!.total,
      ),
    ).toBe(0);

    expectStatus(
      () =>
        service.previewAdjustments({
          ...input,
          points: [
            {
              objectId: 'one',
              verdict: 'hit',
              suggestedRating: 'easy' as never,
              adjustmentAction: 'accept',
            },
          ],
        }),
      400,
      /Invalid rating or adjustment/,
    );
    expectStatus(
      () =>
        service.previewAdjustments({
          ...input,
          points: [
            {
              objectId: 'one',
              verdict: 'hit',
              suggestedRating: 'good',
              adjustmentAction: 'upgrade_one' as never,
            },
          ],
        }),
      400,
      /Invalid rating or adjustment/,
    );
    expectStatus(
      () =>
        service.previewAdjustments({
          ...input,
          points: [
            {
              objectId: 'one',
              verdict: 'hit',
              suggestedRating: 'good',
              adjustmentAction: 'accept',
            },
            {
              objectId: 'one',
              verdict: 'hit',
              suggestedRating: 'good',
              adjustmentAction: 'accept',
            },
          ],
        }),
      400,
      /Duplicate judgment/,
    );
    expectStatus(
      () =>
        service.previewAdjustments({
          ...input,
          points: [
            {
              objectId: 'missing',
              verdict: 'hit',
              suggestedRating: 'good',
              adjustmentAction: 'accept',
            },
          ],
        }),
      409,
      /Coverage object unavailable/,
    );
  });

  it('respects kept avoided points and active quota status', () => {
    db.exec('UPDATE books SET active_l2_denominator=1');
    db.exec('UPDATE runtime_settings SET per_book_ratio=0.75');
    const service = createFsrsWriteService(db);
    const preview = service.previewAdjustments({
      ...input,
      points: [
        {
          objectId: 'one',
          verdict: 'hit',
          suggestedRating: 'good',
          adjustmentAction: 'accept',
        },
        {
          objectId: 'two',
          verdict: 'hit',
          suggestedRating: 'good',
          adjustmentAction: 'accept',
        },
      ],
    });
    expect(preview.results.map((result) => result.finalStatus)).toEqual([
      'judged',
      'paused_quota',
    ]);
  });
});

describe('fsrs-write-service writeInTx', () => {
  it('persists review items and logs without stacking same-day reps', () => {
    const service = createFsrsWriteService(db);
    const point = {
      objectId: 'one',
      verdict: 'hit' as const,
      suggestedRating: 'good' as const,
      adjustmentAction: 'accept' as const,
    };
    const first = withImmediateTransaction(db, () =>
      service.writeInTx({ ...input, eventId: 'event-1', points: [point] }),
    );
    expect(first.results[0]).toMatchObject({
      finalRating: 'good',
      stateWrite: true,
      ratingSource: 'user_confirmed',
    });
    const afterFirst = db
      .prepare(
        "SELECT state_version,last_judged_local_day,fsrs_state_json,baseline_before_today_json FROM review_items WHERE knowledge_object_id='one'",
      )
      .get() as {
      state_version: number;
      last_judged_local_day: string;
      fsrs_state_json: string;
      baseline_before_today_json: string;
    };
    expect(afterFirst.state_version).toBe(1);
    expect(afterFirst.last_judged_local_day).toBe(LOCAL_DAY);
    expect(JSON.parse(afterFirst.fsrs_state_json).reps).toBe(1);
    expect(JSON.parse(afterFirst.baseline_before_today_json).reps).toBe(0);
    expect(
      db
        .prepare(
          "SELECT state_version,status FROM knowledge_objects WHERE id='one'",
        )
        .get(),
    ).toEqual({ state_version: 2, status: 'judged' });
    expect(
      db
        .prepare(
          'SELECT rating,rating_source,local_day,learning_event_id FROM review_logs',
        )
        .get(),
    ).toEqual({
      rating: 'good',
      rating_source: 'user_confirmed',
      local_day: LOCAL_DAY,
      learning_event_id: 'event-1',
    });

    const second = withImmediateTransaction(db, () =>
      service.writeInTx({ ...input, eventId: 'event-2', points: [point] }),
    );
    expect(second.results[0]?.stateWrite).toBe(true);
    const logs = db
      .prepare(
        'SELECT scheduler_before_json,scheduler_after_json,learning_event_id FROM review_logs ORDER BY rowid',
      )
      .all() as Array<{
      scheduler_before_json: string;
      scheduler_after_json: string;
      learning_event_id: string;
    }>;
    expect(logs).toHaveLength(2);
    expect(JSON.parse(logs[1]!.scheduler_before_json).reps).toBe(0);
    expect(JSON.parse(logs[1]!.scheduler_after_json).reps).toBe(1);
    expect(logs[1]!.learning_event_id).toBe('event-2');
    expect(
      Number(
        db
          .prepare(
            "SELECT state_version FROM review_items WHERE knowledge_object_id='one'",
          )
          .get()!.state_version,
      ),
    ).toBe(2);
  });

  it('recomputes from explicit baselines and rejects missing baselines', () => {
    const service = createFsrsWriteService(db);
    const point = {
      objectId: 'one',
      verdict: 'hit' as const,
      suggestedRating: 'good' as const,
      adjustmentAction: 'accept' as const,
    };
    withImmediateTransaction(db, () =>
      service.writeInTx({ ...input, eventId: 'event-1', points: [point] }),
    );
    const baseline = createInitialFsrsCardState(NOW);
    const later = {
      ...input,
      nowIso: '2026-01-02T12:00:00.000Z',
      localDay: '2026-01-02',
    };
    const fromBaseline = service.previewAdjustments({
      ...later,
      points: [point],
      baselines: { one: baseline },
    });
    expect(fromBaseline.schedulerBefore.one?.reps).toBe(0);
    expect(fromBaseline.schedulerAfter.one?.reps).toBe(1);
    const fromCurrent = service.previewAdjustments({
      ...later,
      points: [point],
    });
    expect(fromCurrent.schedulerBefore.one?.reps).toBe(1);
    expect(fromCurrent.schedulerAfter.one?.reps).toBe(2);
    expectStatus(
      () =>
        service.previewAdjustments({
          ...later,
          points: [point],
          baselines: {},
        }),
      409,
      /Missing confirmed baseline/,
    );
  });
});

describe('masteryAt', () => {
  it('reports gray/null for unlearned cards and computed mastery for scheduled cards', () => {
    expect(masteryAt(null, NOW, 0.8)).toEqual({
      masteryScore: null,
      masteryColor: 'gray',
    });
    const service = createFsrsWriteService(db);
    const preview = service.previewAdjustments({
      ...input,
      points: [
        {
          objectId: 'one',
          verdict: 'hit',
          suggestedRating: 'good',
          adjustmentAction: 'accept',
        },
      ],
    });
    expect(masteryAt(preview.schedulerAfter.one!, NOW, 0.8)).toEqual({
      masteryScore: 100,
      masteryColor: 'green',
    });
  });
});
