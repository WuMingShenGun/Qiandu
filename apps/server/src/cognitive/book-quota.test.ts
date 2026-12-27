import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createManualClock } from '@qiandu/shared';
import { openDatabase } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  computeActiveL2Denominator,
  rebalanceBookQuota,
  refreshActiveDenominator,
} from './book-quota.ts';

const dirs: string[] = [];
const openDbs: Array<{ close(): void }> = [];

afterEach(() => {
  while (openDbs.length) openDbs.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setupDb() {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-book-quota-'));
  dirs.push(dir);
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-27T01:00:00.000Z');
  const database = openDatabase({ dataDir, clock });
  openDbs.push(database);
  const { db } = database;
  const now = clock.toIsoString();

  db.prepare(
    `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, import_status, prep_status, prep_denominator_locked, active_l2_denominator, created_at, updated_at)
     VALUES ('book-1', 'hash-1', 'Quota Book', 'quota.pdf', 100, 'books/book-1.pdf', 'cognitive', 'readable', 'completed', 0, 0, ?, ?)`,
  ).run(now, now);

  const insertChapter = db.prepare(
    `INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, prep_start_physical_page, prep_end_physical_page, start_printed_page, end_printed_page, source, confidence, section_kind, prep_enabled, created_at)
     VALUES (?, 'book-1', ?, ?, 1, 1, 1, 1, 1, '1', '1', 'outline', 1, ?, ?, ?)`,
  );
  const insertState = db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id, book_id, status, updated_at)
     VALUES (?, 'book-1', ?, ?)`,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, is_orphaned, state_version, created_at, updated_at)
     VALUES (?, 'book-1', ?, ?, 'claim', ?, '[]', ?, ?, ?, 1, ?, ?)`,
  );

  return { db, clock, now, insertChapter, insertState, insertObject };
}

describe('book-quota dynamic denominator and rebalancing', () => {
  it('counts only non-orphaned non-disabled L2 objects in enabled, content, prepared chapters regardless of lock flag', () => {
    const { db, now, insertChapter, insertState, insertObject } = setupDb();
    insertChapter.run('ch-ready', 0, 'Ch 1', 'content', 1, now);
    insertChapter.run('ch-partial', 1, 'Ch 2', 'content', 1, now);
    insertChapter.run('ch-running', 2, 'Ch 3', 'content', 1, now);
    insertChapter.run('ch-disabled', 3, 'Ch 4', 'content', 0, now);
    insertChapter.run('ch-front', 4, 'Preface', 'front_matter', 1, now);

    insertState.run('ch-ready', 'ready', now);
    insertState.run('ch-partial', 'partial_available', now);
    insertState.run('ch-running', 'extracting', now);
    insertState.run('ch-disabled', 'ready', now);
    insertState.run('ch-front', 'ready', now);

    insertObject.run('ko-1', 'ch-ready', 0, 'S1', 'candidate', 5, 0, now, now);
    insertObject.run('ko-2', 'ch-ready', 1, 'S2', 'judged', 4, 0, now, now);
    insertObject.run('ko-3', 'ch-ready', 2, 'S3', 'disabled', 3, 0, now, now);
    insertObject.run('ko-4', 'ch-ready', 3, 'S4', 'candidate', 3, 1, now, now);
    insertObject.run(
      'ko-5',
      'ch-partial',
      0,
      'S5',
      'scheduled',
      4,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-6',
      'ch-running',
      0,
      'S6',
      'candidate',
      5,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-7',
      'ch-disabled',
      0,
      'S7',
      'candidate',
      5,
      0,
      now,
      now,
    );
    insertObject.run('ko-8', 'ch-front', 0, 'S8', 'candidate', 5, 0, now, now);

    expect(computeActiveL2Denominator(db, 'book-1')).toBe(3);

    refreshActiveDenominator(db, 'book-1');
    const row = db
      .prepare(
        "SELECT active_l2_denominator, prep_denominator_locked FROM books WHERE id='book-1'",
      )
      .get() as {
      active_l2_denominator: number;
      prep_denominator_locked: number;
    };
    expect(row).toEqual({
      active_l2_denominator: 3,
      prep_denominator_locked: 0,
    });
  });

  it('releases paused_quota back to candidate ordered by importance, excluding objects with review items or learning events', () => {
    const { db, now, insertChapter, insertState, insertObject } = setupDb();
    db.prepare(
      'UPDATE runtime_settings SET per_book_ratio=0.75 WHERE id=1',
    ).run();
    insertChapter.run('ch-1', 0, 'Ch 1', 'content', 1, now);
    insertChapter.run('ch-2', 1, 'Ch 2', 'content', 1, now);
    insertState.run('ch-1', 'ready', now);
    insertState.run('ch-2', 'ready', now);

    // 8 active L2 -> bookQuota = ceil(8 * 0.75) = 6. 2 judged -> headroom = 4.
    insertObject.run('ko-j1', 'ch-1', 0, 'J1', 'judged', 5, 0, now, now);
    insertObject.run('ko-j2', 'ch-1', 1, 'J2', 'scheduled', 5, 0, now, now);
    insertObject.run(
      'ko-p-ri',
      'ch-1',
      2,
      'P-RI',
      'paused_quota',
      5,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-p-ev',
      'ch-1',
      3,
      'P-EV',
      'paused_quota',
      5,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-p-hi1',
      'ch-1',
      4,
      'P-HI1',
      'paused_quota',
      5,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-p-hi2',
      'ch-2',
      0,
      'P-HI2',
      'paused_quota',
      4,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-p-lo1',
      'ch-2',
      1,
      'P-LO1',
      'paused_quota',
      3,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-p-lo2',
      'ch-2',
      2,
      'P-LO2',
      'paused_quota',
      1,
      0,
      now,
      now,
    );

    // Attach review_item to ko-p-ri and learning_event to ko-p-ev
    db.prepare(
      `INSERT INTO review_items (id, book_id, knowledge_object_id, state_version, fsrs_state_json, due_at, created_at, updated_at)
       VALUES ('ri-1', 'book-1', 'ko-p-ri', 1, '{}', ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO learning_sessions (id, book_id, stage, status, started_at, updated_at)
       VALUES ('ls-1', 'book-1', 'checkpoint', 'active', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO learning_events (id, session_id, book_id, chapter_id, event_type, trigger_reason, object_ids_json, question_snapshot_json, answer_mode, started_at, local_day, created_at)
       VALUES ('ev-1', 'ls-1', 'book-1', 'ch-1', 'checkpoint', 'cluster_end', ?, '{}', 'free_text', ?, '2026-12-27', ?)`,
    ).run(JSON.stringify(['ko-p-ev']), now, now);

    const snapshot = rebalanceBookQuota(db, 'book-1', now);
    expect(snapshot).toEqual({
      denominator: 8,
      perBookRatio: 0.75,
      bookQuota: 6,
      activeCount: 2,
      pausedCount: 2,
      candidateCount: 4,
    });

    const statuses = Object.fromEntries(
      (
        db
          .prepare(
            "SELECT id, status FROM knowledge_objects WHERE book_id='book-1' ORDER BY id",
          )
          .all() as Array<{ id: string; status: string }>
      ).map((r) => [r.id, r.status]),
    );
    expect(statuses).toEqual({
      'ko-j1': 'judged',
      'ko-j2': 'scheduled',
      'ko-p-ri': 'paused_quota',
      'ko-p-ev': 'paused_quota',
      'ko-p-hi1': 'candidate',
      'ko-p-hi2': 'candidate',
      'ko-p-lo1': 'candidate',
      'ko-p-lo2': 'candidate',
    });
  });

  it('caps release count at exact headroom and prioritizes importance then chapter order', () => {
    const { db, now, insertChapter, insertState, insertObject } = setupDb();
    db.prepare(
      'UPDATE runtime_settings SET per_book_ratio=0.5 WHERE id=1',
    ).run();
    insertChapter.run('ch-1', 0, 'Ch 1', 'content', 1, now);
    insertChapter.run('ch-2', 1, 'Ch 2', 'content', 1, now);
    insertState.run('ch-1', 'ready', now);
    insertState.run('ch-2', 'ready', now);

    // 6 active L2 -> bookQuota = ceil(6 * 0.5) = 3. 1 judged -> headroom = 2.
    insertObject.run('ko-j', 'ch-1', 0, 'J', 'judged', 5, 0, now, now);
    insertObject.run(
      'ko-c2-imp4',
      'ch-2',
      0,
      'A',
      'paused_quota',
      4,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-c1-imp4-seq2',
      'ch-1',
      2,
      'B',
      'paused_quota',
      4,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-c1-imp4-seq1',
      'ch-1',
      1,
      'C',
      'paused_quota',
      4,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-c1-imp5',
      'ch-1',
      3,
      'D',
      'paused_quota',
      5,
      0,
      now,
      now,
    );
    insertObject.run(
      'ko-c2-imp2',
      'ch-2',
      1,
      'E',
      'paused_quota',
      2,
      0,
      now,
      now,
    );

    const snapshot = rebalanceBookQuota(db, 'book-1', now);
    expect(snapshot.bookQuota - snapshot.activeCount).toBe(2);
    expect(snapshot.candidateCount).toBe(2);
    expect(snapshot.pausedCount).toBe(3);

    const released = (
      db
        .prepare(
          "SELECT id FROM knowledge_objects WHERE book_id='book-1' AND status='candidate' ORDER BY id",
        )
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
    expect(released).toEqual(['ko-c1-imp4-seq1', 'ko-c1-imp5']);
  });

  it('never demotes judged or scheduled objects when denominator shrinks', () => {
    const { db, now, insertChapter, insertState, insertObject } = setupDb();
    db.prepare(
      'UPDATE runtime_settings SET per_book_ratio=0.75 WHERE id=1',
    ).run();
    insertChapter.run('ch-1', 0, 'Ch 1', 'content', 1, now);
    insertChapter.run('ch-2', 1, 'Ch 2', 'content', 0, now);
    insertState.run('ch-1', 'ready', now);
    insertState.run('ch-2', 'ready', now);

    insertObject.run('ko-1', 'ch-1', 0, 'S1', 'judged', 5, 0, now, now);
    insertObject.run('ko-2', 'ch-1', 1, 'S2', 'scheduled', 5, 0, now, now);
    insertObject.run('ko-3', 'ch-1', 2, 'S3', 'paused_quota', 5, 0, now, now);
    insertObject.run('ko-4', 'ch-2', 0, 'S4', 'judged', 5, 0, now, now);

    // Denominator is 3 (only ch-1), bookQuota = ceil(3 * 0.75) = 3.
    // Disable ch-1? Actually let's test when bookQuota < activeCount:
    db.prepare(
      'UPDATE runtime_settings SET per_book_ratio=0.25 WHERE id=1',
    ).run();
    // denominator = 3 -> bookQuota = ceil(0.75) = 1 < activeCount = 2.
    const snapshot = rebalanceBookQuota(db, 'book-1', now);
    expect(snapshot).toEqual({
      denominator: 3,
      perBookRatio: 0.25,
      bookQuota: 1,
      activeCount: 2,
      pausedCount: 1,
      candidateCount: 0,
    });
    const statuses = db
      .prepare(
        "SELECT id, status FROM knowledge_objects WHERE book_id='book-1' ORDER BY id",
      )
      .all();
    expect(statuses).toEqual([
      { id: 'ko-1', status: 'judged' },
      { id: 'ko-2', status: 'scheduled' },
      { id: 'ko-3', status: 'paused_quota' },
      { id: 'ko-4', status: 'judged' },
    ]);
  });

  it('caps bookQuota at 500 even when ceil(denominator * perBookRatio) exceeds 500', () => {
    const { db, now, insertChapter, insertState } = setupDb();
    db.prepare(
      'UPDATE runtime_settings SET per_book_ratio=0.9 WHERE id=1',
    ).run();
    insertChapter.run('ch-1', 0, 'Ch 1', 'content', 1, now);
    insertState.run('ch-1', 'ready', now);

    db.exec(`
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<600)
      INSERT INTO knowledge_objects (id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, is_orphaned, state_version, created_at, updated_at)
      SELECT 'ko-' || n, 'book-1', 'ch-1', n, 'claim', 'S' || n, '[]', 'candidate', 3, 0, 1, '${now}', '${now}' FROM seq;
    `);

    const snapshot = rebalanceBookQuota(db, 'book-1', now);
    expect(snapshot.denominator).toBe(600);
    expect(snapshot.bookQuota).toBe(500);
  });
});
