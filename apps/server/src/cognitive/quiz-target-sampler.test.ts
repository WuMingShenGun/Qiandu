import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  createInitialFsrsCardState,
  createManualClock,
  type QuoteAnchor,
} from '@qiandu/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  QUIZ_EVIDENCE_PACK_MAX_CHARS,
  computeQuizMemoryMultiplier,
  computeQuizTargetWeight,
  createSeededRng,
  sampleQuizTargets,
} from './quiz-target-sampler.ts';

const NOW_ISO = '2026-12-20T12:00:00.000Z';
const BOOK_ID = 'book-quiz-sampler';

function makeAnchor(page: number, quote: string): QuoteAnchor {
  return {
    kind: 'quote',
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native',
    startOffset: 0,
    endOffset: quote.length,
    quote,
    contextBefore: '',
    contextAfter: '',
  };
}

function encodeFloat32(values: readonly number[]): Uint8Array {
  const arr = Float32Array.from(values);
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}

describe('computeQuizMemoryMultiplier & computeQuizTargetWeight', () => {
  it('applies exact mutually exclusive priority with Q14A postpone/vacation exemption', () => {
    // 1. Vacation paused overrides even again/hard/overdue/unrated
    expect(
      computeQuizMemoryMultiplier({
        vacationPaused: true,
        hasReviewItem: true,
        lastRating: 'again',
        dueAt: '2026-12-01T00:00:00.000Z',
        postponedUntilAt: null,
        nowIso: NOW_ISO,
      }),
    ).toBe(1.0);

    // 2. Postpone exempt (postponedUntilAt > now && dueAt > now) overrides even historical again/hard
    expect(
      computeQuizMemoryMultiplier({
        vacationPaused: false,
        hasReviewItem: true,
        lastRating: 'again',
        dueAt: '2026-12-25T00:00:00.000Z',
        postponedUntilAt: '2026-12-24T00:00:00.000Z',
        nowIso: NOW_ISO,
      }),
    ).toBe(1.0);

    // Postpone expired (postponedUntilAt <= now) does NOT exempt
    expect(
      computeQuizMemoryMultiplier({
        vacationPaused: false,
        hasReviewItem: true,
        lastRating: 'again',
        dueAt: '2026-12-25T00:00:00.000Z',
        postponedUntilAt: '2026-12-19T00:00:00.000Z',
        nowIso: NOW_ISO,
      }),
    ).toBe(5.0);

    // 3. Unrated gray node -> 2.2
    expect(
      computeQuizMemoryMultiplier({
        vacationPaused: false,
        hasReviewItem: false,
        lastRating: null,
        dueAt: null,
        postponedUntilAt: null,
        nowIso: NOW_ISO,
      }),
    ).toBe(2.2);

    // 4. again -> 5.0 (takes priority over overdue 2.5)
    expect(
      computeQuizMemoryMultiplier({
        vacationPaused: false,
        hasReviewItem: true,
        lastRating: 'again',
        dueAt: '2026-12-10T00:00:00.000Z',
        postponedUntilAt: null,
        nowIso: NOW_ISO,
      }),
    ).toBe(5.0);

    // 5. hard -> 3.0 (takes priority over overdue 2.5)
    expect(
      computeQuizMemoryMultiplier({
        vacationPaused: false,
        hasReviewItem: true,
        lastRating: 'hard',
        dueAt: '2026-12-10T00:00:00.000Z',
        postponedUntilAt: null,
        nowIso: NOW_ISO,
      }),
    ).toBe(3.0);

    // 6. Non-exempt overdue -> 2.5
    expect(
      computeQuizMemoryMultiplier({
        vacationPaused: false,
        hasReviewItem: true,
        lastRating: 'good',
        dueAt: '2026-12-20T12:00:00.000Z',
        postponedUntilAt: null,
        nowIso: NOW_ISO,
      }),
    ).toBe(2.5);

    // 7. Regular mastered not due -> 1.0
    expect(
      computeQuizMemoryMultiplier({
        vacationPaused: false,
        hasReviewItem: true,
        lastRating: 'good',
        dueAt: '2026-12-28T00:00:00.000Z',
        postponedUntilAt: null,
        nowIso: NOW_ISO,
      }),
    ).toBe(1.0);
  });

  it('computes exact product W(o) = Importance * M_memory * M_note * M_cooldown', () => {
    const againWithNote = computeQuizTargetWeight({
      importance: 4,
      memoryMultiplier: 5.0,
      hasQuestionOrDisagreeNote: true,
      inRecentCooldown: false,
    });
    expect(againWithNote).toBeCloseTo(4 * 5.0 * 4.0 * 1.0, 6);

    const cooledDownHard = computeQuizTargetWeight({
      importance: 3,
      memoryMultiplier: 3.0,
      hasQuestionOrDisagreeNote: false,
      inRecentCooldown: true,
    });
    expect(cooledDownHard).toBeCloseTo(3 * 3.0 * 1.0 * 0.1, 6);

    const exemptPostponed = computeQuizTargetWeight({
      importance: 5,
      memoryMultiplier: 1.0,
      hasQuestionOrDisagreeNote: true,
      inRecentCooldown: true,
    });
    expect(exemptPostponed).toBeCloseTo(5 * 1.0 * 4.0 * 0.1, 6);
  });
});

describe('sampleQuizTargets (real SQLite)', () => {
  let tempDir: string;
  let db: DatabaseSync;
  let closeDb: () => void;

  function seedFiveChapterBook(options?: {
    readingMode?: 'cognitive' | 'reflective';
    allowAiReadNotes?: 0 | 1;
    currentPhysicalPage?: number;
    currentChapterId?: string | null;
    vacationPausedAt?: string | null;
  }) {
    const now = NOW_ISO;
    db.prepare(
      `UPDATE runtime_settings SET allow_ai_read_notes = ?, vacation_paused_at = ?, updated_at = ? WHERE id = 1`,
    ).run(
      options?.allowAiReadNotes ?? 1,
      options?.vacationPausedAt ?? null,
      now,
    );

    db.prepare(
      `INSERT INTO books (
        id, file_hash, title, original_filename, file_size_bytes, page_count,
        original_pdf_path, reading_mode, cognitive_archetype, import_status,
        allow_outbound_content, created_at, updated_at
      ) VALUES (?, ?, 'Five Chapter Book', 'book.pdf', 1024, 50, 'books/book.pdf', ?, 'system_tech', 'readable', 1, ?, ?)`,
    ).run(
      BOOK_ID,
      `hash-${BOOK_ID}`,
      options?.readingMode ?? 'cognitive',
      now,
      now,
    );

    const insertChapter = db.prepare(
      `INSERT INTO book_chapters (
        id, book_id, chapter_index, title, level,
        start_physical_page, end_physical_page, start_printed_page, end_printed_page,
        source, confidence, section_kind, prep_enabled, created_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 'outline', 1.0, 'content', 1, ?)`,
    );
    const insertPage = db.prepare(
      `INSERT INTO book_pages (
        book_id, physical_page, printed_page, layer_type,
        canonical_text, paragraphs_json, has_native_text, extracted_at
      ) VALUES (?, ?, ?, 'native', ?, '[]', 1, ?)`,
    );
    const insertObj = db.prepare(
      `INSERT INTO knowledge_objects (
        id, book_id, chapter_id, chapter_seq, object_type, statement,
        anchors_json, status, importance, is_orphaned, state_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'claim', ?, ?, ?, ?, 0, 1, ?, ?)`,
    );
    const insertCluster = db.prepare(
      `INSERT INTO argument_clusters (
        id, book_id, chapter_id, cluster_seq, claim, anchors_json,
        unit_ids_json, child_object_ids_json, child_snapshots_json,
        importance, stale, is_orphaned, created_at, updated_at
      ) VALUES (?, ?, ?, 0, ?, ?, '[]', ?, '[]', 4, 0, 0, ?, ?)`,
    );

    for (let i = 1; i <= 5; i++) {
      const chId = `ch-${i}`;
      const startPage = (i - 1) * 10 + 1;
      const endPage = i * 10;
      insertChapter.run(
        chId,
        BOOK_ID,
        i - 1,
        `Chapter ${i}`,
        startPage,
        endPage,
        String(startPage),
        String(endPage),
        now,
      );
      const pageText =
        i >= 3
          ? `SECRET_SPOILER_CHAPTER_${i} unique unread text for page ${startPage}.`
          : `Public readable content of chapter ${i} page ${startPage} explaining core mechanism ${i}.`;
      insertPage.run(BOOK_ID, startPage, String(startPage), pageText, now);
      const objId = `obj-${i}`;
      const statement =
        i >= 3
          ? `SECRET_CLAIM_CH_${i} advanced twist.`
          : `Core principle ${i} controls throughput.`;
      insertObj.run(
        objId,
        BOOK_ID,
        chId,
        0,
        statement,
        JSON.stringify([makeAnchor(startPage, pageText.slice(0, 30))]),
        'scheduled',
        i >= 3 ? 5 : 3,
        now,
        now,
      );
      insertCluster.run(
        `cl-${i}`,
        BOOK_ID,
        chId,
        `Cluster claim ${i}`,
        JSON.stringify([makeAnchor(startPage, pageText.slice(0, 30))]),
        JSON.stringify([objId]),
        now,
        now,
      );
    }

    if (options?.currentPhysicalPage !== undefined) {
      db.prepare(
        `INSERT INTO reading_progress (
          book_id, current_physical_page, current_chapter_id, last_stage,
          scroll_ratio, zoom, chapter_states_json, updated_at
        ) VALUES (?, ?, ?, 'reading', 0, 1, '{}', ?)`,
      ).run(
        BOOK_ID,
        options.currentPhysicalPage,
        options.currentChapterId ?? null,
        now,
      );
    }
  }

  function insertReviewItem(
    objectId: string,
    rating: 'again' | 'hard' | 'good' | 'easy',
    dueAt: string,
    postponedUntilAt: string | null = null,
  ) {
    const state = JSON.stringify({
      ...createInitialFsrsCardState(NOW_ISO),
      due: dueAt,
    });
    db.prepare(
      `INSERT INTO review_items (
        id, book_id, knowledge_object_id, fsrs_state_json, due_at,
        postponed_until_at, last_rating, last_verdict, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'partial', ?, ?)`,
    ).run(
      `ri-${objectId}`,
      BOOK_ID,
      objectId,
      state,
      dueAt,
      postponedUntilAt,
      rating,
      NOW_ISO,
      NOW_ISO,
    );
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'qiandu-quiz-sampler-'));
    const dataDir = initializeDataDir(tempDir);
    const opened = openDatabase({
      dataDir,
      clock: createManualClock(NOW_ISO),
    });
    db = opened.db;
    closeDb = () => opened.close();
  });

  afterEach(() => {
    closeDb?.();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('rejects reflective mode books with 409', () => {
    seedFiveChapterBook({ readingMode: 'reflective' });
    expect(() =>
      sampleQuizTargets(db, {
        bookId: BOOK_ID,
        scopeKind: 'read_chapters',
        lenses: ['core_skeleton'],
        itemCount: 1,
        nowIso: NOW_ISO,
        rng: createSeededRng(1),
      }),
    ).toThrow(/cognitive/i);
  });

  it('strictly fences read_chapters to ch-1 and ch-2 with zero spoiler leak from ch-3..5', () => {
    seedFiveChapterBook({
      currentPhysicalPage: 15,
      currentChapterId: 'ch-2',
      allowAiReadNotes: 1,
    });
    // Put high-importance 'again' review items and question notes in unread ch-3..5
    for (const id of ['obj-3', 'obj-4', 'obj-5']) {
      insertReviewItem(id, 'again', '2026-12-01T00:00:00.000Z');
    }
    db.prepare(
      `INSERT INTO notes (
        id, book_id, type, body, category, category_source,
        anchor_kind, physical_page, printed_page, layer_type,
        start_offset, end_offset, quote, chapter_id, anchor_status, created_at, updated_at
      ) VALUES ('note-spoiler', ?, 'margin', 'SPOILER_NOTE_CH_4', 'disagree', 'manual', 'quote', 31, '31', 'native', 0, 10, 'SECRET_SPOILER_CHAPTER_4', 'ch-4', 'anchored', ?, ?)`,
    ).run(BOOK_ID, NOW_ISO, NOW_ISO);

    const sampled = sampleQuizTargets(db, {
      bookId: BOOK_ID,
      scopeKind: 'read_chapters',
      lenses: ['core_skeleton', 'personal_clash', 'cross_chapter_bridge'],
      itemCount: 2,
      nowIso: NOW_ISO,
      rng: createSeededRng(42),
    });

    expect(sampled.allowedChapterIds).toEqual(['ch-1', 'ch-2']);
    for (const slot of sampled.items) {
      for (const oid of slot.targetObjectIds) {
        expect(['obj-1', 'obj-2']).toContain(oid);
      }
      expect(slot.sourceNoteId).toBeNull();
    }
    const serialized = JSON.stringify(sampled.evidencePack);
    expect(serialized).not.toContain('SECRET_SPOILER_CHAPTER_');
    expect(serialized).not.toContain('SECRET_CLAIM_CH_');
    expect(serialized).not.toContain('SPOILER_NOTE_CH_4');
  });

  it('respects allow_ai_read_notes=0 by forcing M_note=1, reading zero notes, and downgrading personal_clash', () => {
    seedFiveChapterBook({
      currentPhysicalPage: 15,
      currentChapterId: 'ch-2',
      allowAiReadNotes: 0,
    });
    db.prepare(
      `INSERT INTO notes (
        id, book_id, type, body, category, category_source,
        anchor_kind, physical_page, printed_page, layer_type,
        start_offset, end_offset, quote, chapter_id, anchor_status, created_at, updated_at
      ) VALUES ('note-private', ?, 'margin', 'PRIVATE_READER_THOUGHT_DO_NOT_LEAK', 'question', 'manual', 'quote', 1, '1', 'native', 0, 10, 'Public readable', 'ch-1', 'anchored', ?, ?)`,
    ).run(BOOK_ID, NOW_ISO, NOW_ISO);

    const sampled = sampleQuizTargets(db, {
      bookId: BOOK_ID,
      scopeKind: 'read_chapters',
      lenses: ['personal_clash'],
      itemCount: 1,
      nowIso: NOW_ISO,
      rng: createSeededRng(7),
    });

    expect(sampled.items[0]!.lens).toBe('boundary_failure');
    expect(sampled.items[0]!.sourceNoteId).toBeNull();
    expect(
      sampled.candidates.every((candidate) => candidate.noteMultiplier === 1.0),
    ).toBe(true);
    expect(JSON.stringify(sampled.evidencePack)).not.toContain(
      'PRIVATE_READER_THOUGHT_DO_NOT_LEAK',
    );
  });

  it('computes exact candidate weights including postpone exemption and recent 3 sessions cooldown', () => {
    seedFiveChapterBook({
      currentPhysicalPage: 50,
      currentChapterId: 'ch-5',
      allowAiReadNotes: 1,
    });
    // obj-1: again (5.0) + question note (4.0) + cooldown (0.1) => 3 * 5.0 * 4.0 * 0.1 = 6.0
    insertReviewItem('obj-1', 'again', '2026-12-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO notes (
        id, book_id, type, body, category, category_source,
        anchor_kind, physical_page, printed_page, layer_type,
        start_offset, end_offset, quote, chapter_id, anchor_status, created_at, updated_at
      ) VALUES ('note-1', ?, 'margin', 'Why does this scale?', 'question', 'manual', 'quote', 1, '1', 'native', 0, 10, 'Public readable', 'ch-1', 'anchored', ?, ?)`,
    ).run(BOOK_ID, NOW_ISO, NOW_ISO);
    // Insert 4 recent quiz sessions; obj-1 is in 3rd newest (cooldown), obj-2 is in 4th oldest (NOT cooldown)
    for (let s = 1; s <= 4; s++) {
      const createdAt = `2026-12-1${s}T00:00:00.000Z`;
      db.prepare(
        `INSERT INTO quiz_sessions (id, book_id, scope_kind, allowed_chapter_ids_json, lenses_json, item_count, status, created_at, updated_at)
         VALUES (?, ?, 'full_book', '["ch-1"]', '["core_skeleton"]', 1, 'completed', ?, ?)`,
      ).run(`qs-${s}`, BOOK_ID, createdAt, createdAt);
      const targetId = s === 1 ? 'obj-2' : s === 2 ? 'obj-1' : 'obj-5';
      db.prepare(
        `INSERT INTO quiz_items (
          id, quiz_session_id, book_id, item_index, lens, target_object_ids_json,
          target_cluster_ids_json, stem_json, evidence_anchors_json, created_at
        ) VALUES (?, ?, ?, 0, 'core_skeleton', ?, '[]', '{}', '[]', ?)`,
      ).run(
        `qi-${s}`,
        `qs-${s}`,
        BOOK_ID,
        JSON.stringify([targetId]),
        createdAt,
      );
    }

    // obj-2: hard (3.0), no note (1.0), NOT in recent 3 (1.0) => 3 * 3.0 = 9.0
    insertReviewItem('obj-2', 'hard', '2026-12-01T00:00:00.000Z');
    // obj-3: postpone exempt even though last_rating='again' (1.0) => 5 * 1.0 = 5.0
    insertReviewItem(
      'obj-3',
      'again',
      '2026-12-25T00:00:00.000Z',
      '2026-12-24T00:00:00.000Z',
    );
    // obj-4: non-exempt overdue with last_rating='good' (2.5) => 5 * 2.5 = 12.5
    insertReviewItem('obj-4', 'good', '2026-12-05T00:00:00.000Z');
    // obj-5: no review_item (unrated 2.2) + cooldown (0.1) => 5 * 2.2 * 0.1 = 1.1

    const sampled = sampleQuizTargets(db, {
      bookId: BOOK_ID,
      scopeKind: 'full_book',
      lenses: ['core_skeleton'],
      itemCount: 3,
      nowIso: NOW_ISO,
      rng: createSeededRng(100),
    });

    const byId = new Map(sampled.candidates.map((c) => [c.objectId, c]));
    expect(byId.get('obj-1')!.weight).toBeCloseTo(6.0, 6);
    expect(byId.get('obj-2')!.weight).toBeCloseTo(9.0, 6);
    expect(byId.get('obj-3')!.memoryMultiplier).toBe(1.0);
    expect(byId.get('obj-3')!.weight).toBeCloseTo(5.0, 6);
    expect(byId.get('obj-4')!.memoryMultiplier).toBe(2.5);
    expect(byId.get('obj-4')!.weight).toBeCloseTo(12.5, 6);
    expect(byId.get('obj-5')!.memoryMultiplier).toBe(2.2);
    expect(byId.get('obj-5')!.cooldownMultiplier).toBe(0.1);
    expect(byId.get('obj-5')!.weight).toBeCloseTo(1.1, 6);
  });

  it('excludes hidden nodes from graph_corrections and falls back to first chapter when nothing is read', () => {
    seedFiveChapterBook({ allowAiReadNotes: 1 });
    db.prepare(
      `INSERT INTO graph_corrections (
        id, book_id, action_type, target_layer, target_id,
        anchor_fingerprint_json, payload_json, review_status, created_at
      ) VALUES ('gc-hide-1', ?, 'hide_node', 'l2', 'obj-1', '[]', '{}', 'applied', ?)`,
    ).run(BOOK_ID, NOW_ISO);

    // Add second object in ch-1 so ch-1 still qualifies in base pool
    db.prepare(
      `INSERT INTO knowledge_objects (
        id, book_id, chapter_id, chapter_seq, object_type, statement,
        anchors_json, status, importance, is_orphaned, state_version, created_at, updated_at
      ) VALUES ('obj-1b', ?, 'ch-1', 1, 'claim', 'Visible ch-1 claim', ?, 'scheduled', 4, 0, 1, ?, ?)`,
    ).run(
      BOOK_ID,
      JSON.stringify([makeAnchor(1, 'Public readable content')]),
      NOW_ISO,
      NOW_ISO,
    );

    const sampled = sampleQuizTargets(db, {
      bookId: BOOK_ID,
      scopeKind: 'read_chapters',
      lenses: ['cross_chapter_bridge'],
      itemCount: 1,
      nowIso: NOW_ISO,
      rng: createSeededRng(3),
    });

    // Only ch-1 in fence -> cross_chapter_bridge downgrades to core_skeleton
    expect(sampled.allowedChapterIds).toEqual(['ch-1']);
    expect(sampled.items[0]!.lens).toBe('core_skeleton');
    expect(sampled.candidates.map((c) => c.objectId)).toEqual(['obj-1b']);
  });

  it('prefers cross-chapter l1 edge or embedding cosine [0.55, 0.88] for cross_chapter_bridge within fence', () => {
    seedFiveChapterBook({
      currentPhysicalPage: 25,
      currentChapterId: 'ch-3',
      allowAiReadNotes: 0,
    });
    // Add chunk embeddings for ch-1 and ch-2 with cosine ~0.7071 (in [0.55, 0.88])
    db.prepare(
      `INSERT INTO book_chunks (id, book_id, chapter_id, physical_page, printed_page, layer_type, chunk_index, start_offset, end_offset, text, content_hash, created_at)
       VALUES
         ('ck-1', ?, 'ch-1', 1, '1', 'native', 0, 0, 20, 'Chunk 1 text content', 'h1', ?),
         ('ck-2', ?, 'ch-2', 11, '11', 'native', 0, 0, 20, 'Chunk 2 text content', 'h2', ?)`,
    ).run(BOOK_ID, NOW_ISO, BOOK_ID, NOW_ISO);
    db.prepare(
      `INSERT INTO chunk_embeddings (chunk_id, book_id, config_fingerprint, dimensions, content_hash, vector, updated_at)
       VALUES
         ('ck-1', ?, 'fp1', 2, 'h1', ?, ?),
         ('ck-2', ?, 'fp1', 2, 'h2', ?, ?)`,
    ).run(
      BOOK_ID,
      encodeFloat32([1, 0]),
      NOW_ISO,
      BOOK_ID,
      encodeFloat32([0.7, 0.7141428]),
      NOW_ISO,
    );

    const sampled = sampleQuizTargets(db, {
      bookId: BOOK_ID,
      scopeKind: 'selected_chapters',
      selectedChapterIds: ['ch-1', 'ch-2'],
      lenses: ['cross_chapter_bridge'],
      itemCount: 1,
      nowIso: NOW_ISO,
      rng: createSeededRng(5),
    });

    expect(sampled.allowedChapterIds).toEqual(['ch-1', 'ch-2']);
    expect(sampled.items[0]!.lens).toBe('cross_chapter_bridge');
    expect(sampled.items[0]!.targetObjectIds).toContain('obj-1');
    expect(sampled.items[0]!.targetObjectIds).toContain('obj-2');
    expect(
      sampled.evidencePack.crossChapterLinks.length,
    ).toBeGreaterThanOrEqual(1);
    expect(sampled.evidencePack.totalChars).toBeLessThanOrEqual(
      QUIZ_EVIDENCE_PACK_MAX_CHARS,
    );
  });

  it('weak_and_questions defaults to read_chapters fence and prioritizes weak/question objects', () => {
    seedFiveChapterBook({
      currentPhysicalPage: 25,
      currentChapterId: 'ch-3',
      allowAiReadNotes: 1,
    });
    insertReviewItem('obj-2', 'again', '2026-12-01T00:00:00.000Z');
    insertReviewItem('obj-1', 'good', '2026-12-28T00:00:00.000Z');
    insertReviewItem('obj-3', 'good', '2026-12-28T00:00:00.000Z');

    const defaultScoped = sampleQuizTargets(db, {
      bookId: BOOK_ID,
      scopeKind: 'weak_and_questions',
      lenses: ['case_diagnosis'],
      itemCount: 1,
      nowIso: NOW_ISO,
      rng: createSeededRng(9),
    });
    expect(defaultScoped.allowedChapterIds).toEqual(['ch-1', 'ch-2', 'ch-3']);
    expect(defaultScoped.items[0]!.targetObjectIds).toEqual(['obj-2']);

    const includeUnread = sampleQuizTargets(db, {
      bookId: BOOK_ID,
      scopeKind: 'weak_and_questions',
      includeUnread: true,
      lenses: ['case_diagnosis'],
      itemCount: 2,
      nowIso: NOW_ISO,
      rng: createSeededRng(9),
    });
    expect(includeUnread.allowedChapterIds).toEqual([
      'ch-1',
      'ch-2',
      'ch-3',
      'ch-4',
      'ch-5',
    ]);
  });
});
