import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createManualClock } from '@qiandu/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  readChapterReadCoverage,
  selectRemediationTargets,
  SKELETON_COVERAGE_THRESHOLD,
} from './checkpoint-coverage.ts';

let root: string;
let db: DatabaseSync;
let closeDb: () => void;

function seedChapter(
  objects: readonly {
    id: string;
    importance?: number;
    chapterSeq?: number;
    status?: string;
    isOrphaned?: number;
  }[],
  chapterSectionKind = 'content',
) {
  db.prepare(
    `INSERT INTO books(id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,allow_outbound_content,created_at,updated_at)
     VALUES ('book','hash','Test Book','book.pdf',1,'books/book.pdf',1,'now','now')`,
  ).run();
  db.prepare(
    `INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,section_kind,source,confidence,created_at)
     VALUES ('chapter','book',0,'Chapter 1',1,1,'1','1',?,'outline',1,'now')`,
  ).run(chapterSectionKind);
  const insertObj = db.prepare(
    `INSERT INTO knowledge_objects(id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,created_at,updated_at)
     VALUES (?,'book','chapter',?,'claim',?,'[]',?,?,?,'now','now')`,
  );
  for (const obj of objects) {
    insertObj.run(
      obj.id,
      obj.chapterSeq ?? 0,
      `Statement ${obj.id}`,
      obj.status ?? 'candidate',
      obj.importance ?? 3,
      obj.isOrphaned ?? 0,
    );
  }
}

function insertCheckpointEvent(params: {
  id: string;
  answerMode?: string;
  confirmedAt?: string | null;
  supersededBy?: string | null;
  judgments: readonly { objectId: string; verdict: string }[];
  eventType?: string;
}) {
  db.prepare(
    `INSERT INTO learning_events(
       id,book_id,chapter_id,event_type,trigger_reason,object_ids_json,question_snapshot_json,
       answer_text,answer_mode,point_judgments_json,confirmed_at,superseded_by,started_at,created_at,local_day,tz_offset
     ) VALUES (?,'book','chapter',?,'manual','[]','{}','ans',?,?,?,?, '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z','2026-01-01',0)`,
  ).run(
    params.id,
    params.eventType ?? 'checkpoint',
    params.answerMode ?? 'free_text',
    JSON.stringify(params.judgments),
    params.confirmedAt === undefined
      ? '2026-01-01T01:00:00Z'
      : params.confirmedAt,
    params.supersededBy ?? null,
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'qiandu-cov-'));
  const opened = openDatabase({
    dataDir: initializeDataDir(root),
    clock: createManualClock('2026-01-01T00:00:00Z'),
  });
  db = opened.db;
  closeDb = opened.close;
});

afterEach(() => {
  closeDb();
  rmSync(root, { recursive: true, force: true });
});

describe('readChapterReadCoverage', () => {
  it('partitions mixed hit/partial/missed/unjudged active objects and excludes disabled/orphaned from denominator', () => {
    expect(SKELETON_COVERAGE_THRESHOLD).toBe(0.6);
    seedChapter([
      { id: 'o1', chapterSeq: 1 },
      { id: 'o2', chapterSeq: 2 },
      { id: 'o3', chapterSeq: 3 },
      { id: 'o4', chapterSeq: 4 },
      { id: 'o5', chapterSeq: 5 },
      { id: 'disabled', chapterSeq: 6, status: 'disabled' },
      { id: 'orphan', chapterSeq: 7, isOrphaned: 1 },
    ]);
    insertCheckpointEvent({
      id: 'e1',
      confirmedAt: '2026-01-01T01:00:00Z',
      judgments: [
        { objectId: 'o1', verdict: 'hit' },
        { objectId: 'o2', verdict: 'partial' },
        { objectId: 'o3', verdict: 'missed' },
        { objectId: 'disabled', verdict: 'hit' },
        { objectId: 'orphan', verdict: 'hit' },
      ],
    });
    // o4, o5 unjudged; 1/5 = 0.2
    expect(readChapterReadCoverage(db, 'book', 'chapter')).toEqual({
      activeObjectIds: ['o1', 'o2', 'o3', 'o4', 'o5'],
      hitObjectIds: ['o1'],
      partialObjectIds: ['o2'],
      missedObjectIds: ['o3'],
      unjudgedObjectIds: ['o4', 'o5'],
      checkpointCoverage: 0.2,
    });
    // Explicit active list overrides DB denominator query
    expect(
      readChapterReadCoverage(db, 'book', 'chapter', ['o1', 'o2']),
    ).toEqual({
      activeObjectIds: ['o1', 'o2'],
      hitObjectIds: ['o1'],
      partialObjectIds: ['o2'],
      missedObjectIds: [],
      unjudgedObjectIds: [],
      checkpointCoverage: 0.5,
    });
  });

  it('overwrites verdict for the same object by later confirmed_at ASC, rowid ASC', () => {
    seedChapter([
      { id: 'o1', chapterSeq: 1 },
      { id: 'o2', chapterSeq: 2 },
    ]);
    insertCheckpointEvent({
      id: 'e1',
      confirmedAt: '2026-01-01T01:00:00Z',
      judgments: [
        { objectId: 'o1', verdict: 'missed' },
        { objectId: 'o2', verdict: 'hit' },
      ],
    });
    insertCheckpointEvent({
      id: 'e2',
      confirmedAt: '2026-01-01T02:00:00Z',
      judgments: [
        { objectId: 'o1', verdict: 'hit' },
        { objectId: 'o2', verdict: 'partial' },
      ],
    });
    // Same confirmed_at timestamp: later rowid wins
    insertCheckpointEvent({
      id: 'e3',
      confirmedAt: '2026-01-01T02:00:00Z',
      judgments: [{ objectId: 'o2', verdict: 'missed' }],
    });
    expect(readChapterReadCoverage(db, 'book', 'chapter')).toEqual({
      activeObjectIds: ['o1', 'o2'],
      hitObjectIds: ['o1'],
      partialObjectIds: [],
      missedObjectIds: ['o2'],
      unjudgedObjectIds: [],
      checkpointCoverage: 0.5,
    });
  });

  it('ignores superseded, unconfirmed, non-checkpoint, and non-free_text events (normalizing legacy typed)', () => {
    seedChapter([
      { id: 'o1', chapterSeq: 1 },
      { id: 'o2', chapterSeq: 2 },
      { id: 'o3', chapterSeq: 3 },
      { id: 'o4', chapterSeq: 4 },
      { id: 'o5', chapterSeq: 5 },
    ]);
    insertCheckpointEvent({
      id: 'superseded',
      confirmedAt: '2026-01-01T01:00:00Z',
      supersededBy: 'replacement',
      judgments: [{ objectId: 'o1', verdict: 'hit' }],
    });
    insertCheckpointEvent({
      id: 'rescued',
      answerMode: 'rescued',
      judgments: [{ objectId: 'o2', verdict: 'hit' }],
    });
    insertCheckpointEvent({
      id: 'skipped',
      answerMode: 'skipped',
      judgments: [{ objectId: 'o3', verdict: 'hit' }],
    });
    insertCheckpointEvent({
      id: 'unconfirmed',
      confirmedAt: null,
      judgments: [{ objectId: 'o4', verdict: 'hit' }],
    });
    insertCheckpointEvent({
      id: 'post-event',
      eventType: 'post_free_recall',
      judgments: [{ objectId: 'o4', verdict: 'hit' }],
    });
    insertCheckpointEvent({
      id: 'legacy-typed',
      answerMode: 'typed',
      judgments: [{ objectId: 'o5', verdict: 'hit' }],
    });
    insertCheckpointEvent({
      id: 'bad-mode',
      answerMode: 'bogus_mode',
      judgments: [{ objectId: 'o1', verdict: 'hit' }],
    });

    expect(readChapterReadCoverage(db, 'book', 'chapter')).toEqual({
      activeObjectIds: ['o1', 'o2', 'o3', 'o4', 'o5'],
      hitObjectIds: ['o5'],
      partialObjectIds: [],
      missedObjectIds: [],
      unjudgedObjectIds: ['o1', 'o2', 'o3', 'o4'],
      checkpointCoverage: 0.2,
    });
  });

  it('counts confirmed coach_guided active retrieval events in coverage', () => {
    seedChapter([
      { id: 'o1', chapterSeq: 1 },
      { id: 'o2', chapterSeq: 2 },
    ]);
    insertCheckpointEvent({
      id: 'coach-guided',
      answerMode: 'coach_guided',
      judgments: [
        { objectId: 'o1', verdict: 'hit' },
        { objectId: 'o2', verdict: 'partial' },
      ],
    });
    expect(readChapterReadCoverage(db, 'book', 'chapter')).toEqual({
      activeObjectIds: ['o1', 'o2'],
      hitObjectIds: ['o1'],
      partialObjectIds: ['o2'],
      missedObjectIds: [],
      unjudgedObjectIds: [],
      checkpointCoverage: 0.5,
    });
  });

  it('returns 0 coverage for an empty chapter or non-content chapter', () => {
    seedChapter([]);
    expect(readChapterReadCoverage(db, 'book', 'chapter')).toEqual({
      activeObjectIds: [],
      hitObjectIds: [],
      partialObjectIds: [],
      missedObjectIds: [],
      unjudgedObjectIds: [],
      checkpointCoverage: 0,
    });
  });
});

describe('selectRemediationTargets', () => {
  it('excludes hit objects, sorts by importance DESC, chapterSeq ASC, id ASC, and caps at 3', () => {
    const coverage = {
      activeObjectIds: ['h1', 'm1', 'p1', 'u1', 'u2'],
      hitObjectIds: ['h1'],
      partialObjectIds: ['p1'],
      missedObjectIds: ['m1'],
      unjudgedObjectIds: ['u1', 'u2'],
      checkpointCoverage: 0.2,
    };
    const targets = selectRemediationTargets(coverage, [
      { objectId: 'h1', statement: 'Hit', importance: 5, chapterSeq: 0 },
      { objectId: 'u2', statement: 'Unjudged B', importance: 4, chapterSeq: 2 },
      { objectId: 'u1', statement: 'Unjudged A', importance: 4, chapterSeq: 2 },
      { objectId: 'p1', statement: 'Partial', importance: 5, chapterSeq: 3 },
      { objectId: 'm1', statement: 'Missed', importance: 4, chapterSeq: 1 },
    ]);
    expect(targets).toEqual([
      { objectId: 'p1', statement: 'Partial', readInVerdict: 'partial' },
      { objectId: 'm1', statement: 'Missed', readInVerdict: 'missed' },
      { objectId: 'u1', statement: 'Unjudged A', readInVerdict: null },
    ]);
  });

  it('returns empty list when all active objects are hit', () => {
    expect(
      selectRemediationTargets(
        {
          activeObjectIds: ['h1', 'h2'],
          hitObjectIds: ['h1', 'h2'],
          partialObjectIds: [],
          missedObjectIds: [],
          unjudgedObjectIds: [],
          checkpointCoverage: 1,
        },
        [
          { objectId: 'h1', statement: 'Hit 1', importance: 5, chapterSeq: 1 },
          { objectId: 'h2', statement: 'Hit 2', importance: 4, chapterSeq: 2 },
        ],
      ),
    ).toEqual([]);
  });
});
