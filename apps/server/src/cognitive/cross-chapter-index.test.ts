import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createManualClock, tokenizeForFts } from '@qiandu/shared';
import { openDatabase } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  MAX_PRIOR_CLUSTERS,
  findCrossChapterLinkForCluster,
  selectCrossChapterPriorClusters,
} from './cross-chapter-index.ts';
import { readBookGraph } from './graph-service.ts';
import { beginReconciliation } from './prep-rerun.ts';

const BOOK_ID = 'book-cross-idx';
const NOW = '2026-12-27T08:00:00.000Z';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    cleanups.pop()!();
  }
});

function createTempDb(): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-cross-idx-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = initializeDataDir(dir);
  const database = openDatabase({
    dataDir,
    clock: createManualClock(NOW),
  });
  cleanups.push(() => database.close());
  return database.db;
}

function seedBook(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO books (
       id, file_hash, title, original_filename, file_size_bytes,
       original_pdf_path, allow_outbound_content, reading_mode, created_at, updated_at
     ) VALUES (?, 'hash-cross', 'Cross Chapter Book', 'cross.pdf', 100, 'books/cross.pdf', 1, 'cognitive', ?, ?)`,
  ).run(BOOK_ID, NOW, NOW);
}

function seedChapter(
  db: DatabaseSync,
  options: {
    id: string;
    index: number;
    title: string;
    level: number;
    startPage: number;
    endPage: number;
    sectionKind?: 'content' | 'front_matter' | 'back_matter' | 'toc';
    prepEnabled?: 0 | 1;
  },
): void {
  db.prepare(
    `INSERT INTO book_chapters (
       id, book_id, chapter_index, title, level,
       start_physical_page, end_physical_page,
       start_printed_page, end_printed_page,
       source, confidence, created_at, section_kind, prep_enabled,
       prep_start_physical_page, prep_end_physical_page
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'outline', 1, ?, ?, ?, ?, ?)`,
  ).run(
    options.id,
    BOOK_ID,
    options.index,
    options.title,
    options.level,
    options.startPage,
    options.endPage,
    String(options.startPage),
    String(options.endPage),
    NOW,
    options.sectionKind ?? 'content',
    options.prepEnabled ?? 1,
    options.startPage,
    options.endPage,
  );
}

function seedCluster(
  db: DatabaseSync,
  options: {
    id: string;
    chapterId: string;
    seq: number;
    claim: string;
    importance: number;
    page: number;
    quote: string;
    isOrphaned?: 0 | 1;
    stale?: 0 | 1;
  },
): void {
  const anchor = [
    {
      physicalPage: options.page,
      printedPage: String(options.page),
      layerType: 'native',
      startOffset: 0,
      endOffset: options.quote.length,
      quote: options.quote,
    },
  ];
  db.prepare(
    `INSERT INTO argument_clusters (
       id, book_id, chapter_id, cluster_seq, claim, anchors_json,
       unit_ids_json, child_object_ids_json, child_snapshots_json,
       importance, is_orphaned, stale, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', '[]', ?, ?, ?, ?, ?)`,
  ).run(
    options.id,
    BOOK_ID,
    options.chapterId,
    options.seq,
    options.claim,
    JSON.stringify(anchor),
    options.importance,
    options.isOrphaned ?? 0,
    options.stale ?? 0,
    NOW,
    NOW,
  );
}

function seedChunk(
  db: DatabaseSync,
  options: {
    id: string;
    chapterId: string;
    page: number;
    text: string;
  },
): void {
  db.prepare(
    `INSERT INTO book_chunks (
       id, book_id, chapter_id, physical_page, printed_page,
       layer_type, chunk_index, start_offset, end_offset,
       text, content_hash, created_at
     ) VALUES (?, ?, ?, ?, ?, 'native', 0, 0, ?, ?, ?, ?)`,
  ).run(
    options.id,
    BOOK_ID,
    options.chapterId,
    options.page,
    String(options.page),
    options.text.length,
    options.text,
    `hash-${options.id}`,
    NOW,
  );
  db.prepare(
    `INSERT INTO book_chunks_fts (chunk_id, book_id, tokens) VALUES (?, ?, ?)`,
  ).run(options.id, BOOK_ID, tokenizeForFts(options.text));
}

describe('selectCrossChapterPriorClusters', () => {
  it('returns all active candidates in chapter order when total <= 60 and excludes hidden/disabled/orphaned/current', () => {
    const db = createTempDb();
    seedBook(db);
    seedChapter(db, {
      id: 'ch-1',
      index: 0,
      title: 'Chapter 1',
      level: 1,
      startPage: 1,
      endPage: 2,
    });
    seedChapter(db, {
      id: 'ch-2',
      index: 1,
      title: 'Chapter 2',
      level: 1,
      startPage: 3,
      endPage: 4,
    });
    seedChapter(db, {
      id: 'ch-3',
      index: 2,
      title: 'Disabled Chapter',
      level: 1,
      startPage: 5,
      endPage: 6,
      prepEnabled: 0,
    });
    seedChapter(db, {
      id: 'ch-4',
      index: 3,
      title: 'Chapter 4',
      level: 1,
      startPage: 7,
      endPage: 8,
    });

    seedCluster(db, {
      id: 'c1-a',
      chapterId: 'ch-1',
      seq: 0,
      claim: 'Claim 1A',
      importance: 4,
      page: 1,
      quote: 'Quote 1A',
    });
    seedCluster(db, {
      id: 'c1-hidden',
      chapterId: 'ch-1',
      seq: 1,
      claim: 'Hidden claim',
      importance: 5,
      page: 1,
      quote: 'Quote hidden',
    });
    seedCluster(db, {
      id: 'c1-orphan',
      chapterId: 'ch-1',
      seq: 2,
      claim: 'Orphan claim',
      importance: 5,
      page: 1,
      quote: 'Quote orphan',
      isOrphaned: 1,
    });
    seedCluster(db, {
      id: 'c2-self',
      chapterId: 'ch-2',
      seq: 0,
      claim: 'Current chapter claim',
      importance: 5,
      page: 3,
      quote: 'Quote self',
    });
    seedCluster(db, {
      id: 'c3-disabled',
      chapterId: 'ch-3',
      seq: 0,
      claim: 'Disabled chapter claim',
      importance: 5,
      page: 5,
      quote: 'Quote disabled',
    });
    seedCluster(db, {
      id: 'c4-a',
      chapterId: 'ch-4',
      seq: 0,
      claim: 'Claim 4A',
      importance: 3,
      page: 7,
      quote: 'Quote 4A',
    });

    db.prepare(
      `INSERT INTO graph_corrections (
         id, book_id, action_type, target_layer, target_id,
         anchor_fingerprint_json, payload_json, review_status, created_at
       ) VALUES ('gc-hide', ?, 'hide_node', 'l1', 'c1-hidden', '[]', '{}', 'applied', ?)`,
    ).run(BOOK_ID, NOW);

    const result = selectCrossChapterPriorClusters(db, BOOK_ID, 'ch-2');
    expect(MAX_PRIOR_CLUSTERS).toBe(60);
    expect(result.map((item) => item.clusterId)).toEqual(['c1-a', 'c4-a']);
  });

  it('applies 3-tier relevance pruning (same part, adjacent ±2 prepped, distant FTS5+RRF) capped at 60 on a 20-chapter book', () => {
    const db = createTempDb();
    seedBook(db);

    // 3 level=1 parts covering 20 content chapters (index 0..19, numbered 1..20 for readability)
    // Part 1 (index 0): ch-1..ch-6 (index 1..6)
    // Part 2 (index 7): ch-8..ch-12 (index 8..12)
    // Part 3 (index 13): ch-14..ch-19 (index 14..19) — ch-15 is inside Part 3!
    // We create 20 chapters total (chapter_index 0..19), plus 3 part dividers as level=1 chapters
    // so chapter numbers map cleanly:
    // Part A (idx 0, level 1): ch-01..ch-06 (idx 1..6, level 2)
    // Part B (idx 7, level 1): ch-07..ch-12 (idx 8..13, level 2)
    // Part C (idx 14, level 1): ch-13..ch-19 (idx 15..21, level 2) — includes ch-13, ch-14, ch-15, ch-16, ch-17, ch-18, ch-19
    // Let's seed 5 clusters per prepped chapter (18 other chapters × 5 = 90 clusters > 60!)
    // Actually ch-13..ch-19 gives 6 sibling chapters × 5 = 30 clusters in Part C.
    // Adjacent ±2 of ch-15 are ch-13, ch-14, ch-16, ch-17 (all inside Part C).
    // Let's add ch-20 disabled (prep_enabled=0) with 5 clusters to confirm exclusion.
    // And in ch-02 (distant Part A), plant high-relevance FTS term '分布式共识算法' matching ch-15 L2!
    const layout: Array<{
      id: string;
      title: string;
      level: number;
      prepEnabled?: 0 | 1;
    }> = [
      { id: 'part-1', title: 'Part I', level: 1 },
      { id: 'ch-01', title: 'Chapter 1', level: 2 },
      { id: 'ch-02', title: 'Chapter 2', level: 2 },
      { id: 'ch-03', title: 'Chapter 3', level: 2 },
      { id: 'ch-04', title: 'Chapter 4', level: 2 },
      { id: 'ch-05', title: 'Chapter 5', level: 2 },
      { id: 'ch-06', title: 'Chapter 6', level: 2 },
      { id: 'part-2', title: 'Part II', level: 1 },
      { id: 'ch-07', title: 'Chapter 7', level: 2 },
      { id: 'ch-08', title: 'Chapter 8', level: 2 },
      { id: 'ch-09', title: 'Chapter 9', level: 2 },
      { id: 'ch-10', title: 'Chapter 10', level: 2 },
      { id: 'ch-11', title: 'Chapter 11', level: 2 },
      { id: 'ch-12', title: 'Chapter 12', level: 2 },
      { id: 'part-3', title: 'Part III', level: 1 },
      { id: 'ch-13', title: 'Chapter 13', level: 2 },
      { id: 'ch-14', title: 'Chapter 14', level: 2 },
      { id: 'ch-15', title: 'Chapter 15', level: 2 },
      { id: 'ch-16', title: 'Chapter 16', level: 2 },
      { id: 'ch-17', title: 'Chapter 17', level: 2 },
      { id: 'ch-18', title: 'Chapter 18', level: 2 },
      { id: 'ch-19', title: 'Chapter 19', level: 2 },
      { id: 'ch-20', title: 'Chapter 20 Disabled', level: 2, prepEnabled: 0 },
    ];

    layout.forEach((entry, index) => {
      seedChapter(db, {
        id: entry.id,
        index,
        title: entry.title,
        level: entry.level,
        startPage: index * 10 + 1,
        endPage: index * 10 + 5,
        prepEnabled: entry.prepEnabled ?? 1,
      });
    });

    // Seed 5 clusters per content chapter 1..20 (18 other prepped chapters = 90 active clusters!)
    for (let ch = 1; ch <= 20; ch += 1) {
      const chapterId = `ch-${String(ch).padStart(2, '0')}`;
      const idx = layout.findIndex((entry) => entry.id === chapterId);
      const basePage = idx * 10 + 1;
      for (let seq = 0; seq < 5; seq += 1) {
        const isDistantMatch = ch === 2 && seq === 0;
        const claim = isDistantMatch
          ? '分布式共识算法通过法定人数机制容忍节点失效'
          : `第${ch}章核心论点${seq}`;
        const importance = ch <= 5 && !isDistantMatch ? 3 : 4;
        seedCluster(db, {
          id: `${chapterId}-c${seq}`,
          chapterId,
          seq,
          claim,
          importance,
          page: basePage + seq,
          quote: isDistantMatch
            ? '分布式共识算法在网络分区下仍保持状态一致。'
            : `第${ch}章第${seq}条支撑引文内容`,
        });
        seedChunk(db, {
          id: `${chapterId}-k${seq}`,
          chapterId,
          page: basePage + seq,
          text: isDistantMatch
            ? '分布式共识算法与法定人数选举协议能够确保副本状态机在节点故障时安全收敛。'
            : `关于常规主题${ch}与案例${seq}的一般性描述文本，与目标术语完全无关。`,
        });
      }
    }

    // Hide one cluster in ch-16 via graph_corrections(hide_node)
    db.prepare(
      `INSERT INTO graph_corrections (
         id, book_id, action_type, target_layer, target_id,
         anchor_fingerprint_json, payload_json, review_status, created_at
       ) VALUES ('gc-hide-16', ?, 'hide_node', 'l1', 'ch-16-c4', '[]', '{}', 'applied', ?)`,
    ).run(BOOK_ID, NOW);

    const selected = selectCrossChapterPriorClusters(db, BOOK_ID, 'ch-15', [
      {
        statement: '分布式共识算法依赖于多数派法定人数选举来避免脑裂',
        importance: 5,
      },
    ]);
    const selectedIds = new Set(selected.map((item) => item.clusterId));

    // Must return exactly 60 items (90 candidates minus 1 hidden = 89 > 60)
    expect(selected).toHaveLength(60);

    // Tier 1: All active clusters in Part III (ch-13, ch-14, ch-16, ch-17, ch-18, ch-19) preserved
    for (const ch of [13, 14, 16, 17, 18, 19]) {
      for (let seq = 0; seq < 5; seq += 1) {
        const id = `ch-${String(ch).padStart(2, '0')}-c${seq}`;
        if (id === 'ch-16-c4') {
          expect(selectedIds.has(id)).toBe(false);
        } else {
          expect(selectedIds.has(id)).toBe(true);
        }
      }
    }

    // Tier 2: Adjacent ±2 (ch-13, ch-14, ch-16, ch-17) preserved (already covered above)
    // Tier 3: Distant ch-02-c0 with matching FTS5 term MUST beat non-matching ch-01..ch-05 clusters!
    expect(selectedIds.has('ch-02-c0')).toBe(true);
    // Excluded: disabled chapter and hidden node and self chapter
    for (let seq = 0; seq < 5; seq += 1) {
      expect(selectedIds.has(`ch-15-c${seq}`)).toBe(false);
      expect(selectedIds.has(`ch-20-c${seq}`)).toBe(false);
    }
    expect(selectedIds.has('ch-16-c4')).toBe(false);
  });

  it('preserves adjacent ±2 prepped chapters even across a part boundary', () => {
    const db = createTempDb();
    seedBook(db);

    // Put ch-15 right at the start of Part III so ch-13 & ch-14 are in Part II!
    const layout = [
      { id: 'part-1', level: 1 },
      { id: 'ch-01', level: 2 },
      { id: 'ch-02', level: 2 },
      { id: 'ch-03', level: 2 },
      { id: 'ch-04', level: 2 },
      { id: 'ch-05', level: 2 },
      { id: 'ch-06', level: 2 },
      { id: 'ch-07', level: 2 },
      { id: 'ch-08', level: 2 },
      { id: 'ch-09', level: 2 },
      { id: 'ch-10', level: 2 },
      { id: 'part-2', level: 1 },
      { id: 'ch-11', level: 2 },
      { id: 'ch-12', level: 2 },
      { id: 'ch-13', level: 2 },
      { id: 'ch-14', level: 2 },
      { id: 'part-3', level: 1 },
      { id: 'ch-15', level: 2 },
      { id: 'ch-16', level: 2 },
      { id: 'ch-17', level: 2 },
      { id: 'ch-18', level: 2 },
      { id: 'ch-19', level: 2 },
    ];
    layout.forEach((entry, index) => {
      seedChapter(db, {
        id: entry.id,
        index,
        title: entry.id,
        level: entry.level,
        startPage: index * 10 + 1,
        endPage: index * 10 + 5,
      });
    });
    for (let ch = 1; ch <= 19; ch += 1) {
      const chapterId = `ch-${String(ch).padStart(2, '0')}`;
      const idx = layout.findIndex((entry) => entry.id === chapterId);
      for (let seq = 0; seq < 5; seq += 1) {
        seedCluster(db, {
          id: `${chapterId}-c${seq}`,
          chapterId,
          seq,
          claim: `Claim ${ch}-${seq}`,
          importance: 4,
          page: idx * 10 + 1,
          quote: `Quote ${ch}-${seq}`,
        });
      }
    }

    const selected = selectCrossChapterPriorClusters(db, BOOK_ID, 'ch-15');
    const selectedIds = new Set(selected.map((item) => item.clusterId));
    expect(selected).toHaveLength(60);

    // Same part (Part III: ch-16..ch-19) AND cross-boundary adjacent ±2 (ch-13, ch-14)
    for (const ch of [13, 14, 16, 17, 18, 19]) {
      for (let seq = 0; seq < 5; seq += 1) {
        expect(
          selectedIds.has(`ch-${String(ch).padStart(2, '0')}-c${seq}`),
        ).toBe(true);
      }
    }
  });
});

describe('findCrossChapterLinkForCluster', () => {
  it('excludes unread chapters (anti-spoiler), deleted edges, and hidden clusters; picks highest priority relation then importance', () => {
    const db = createTempDb();
    seedBook(db);
    seedChapter(db, {
      id: 'ch-2',
      index: 0,
      title: 'Chapter 2 Prior Read',
      level: 1,
      startPage: 10,
      endPage: 15,
    });
    seedChapter(db, {
      id: 'ch-3',
      index: 1,
      title: 'Chapter 3 Prior Read Rebuttal',
      level: 1,
      startPage: 16,
      endPage: 20,
    });
    seedChapter(db, {
      id: 'ch-15',
      index: 2,
      title: 'Chapter 15 Current',
      level: 1,
      startPage: 50,
      endPage: 60,
    });
    seedChapter(db, {
      id: 'ch-18',
      index: 3,
      title: 'Chapter 18 Unread Future',
      level: 1,
      startPage: 80,
      endPage: 90,
    });

    seedCluster(db, {
      id: 'c-2',
      chapterId: 'ch-2',
      seq: 0,
      claim: 'Early claim in ch 2',
      importance: 5,
      page: 11,
      quote: 'Ch 2 verbatim anchor',
    });
    seedCluster(db, {
      id: 'c-3',
      chapterId: 'ch-3',
      seq: 0,
      claim: 'Early claim in ch 3',
      importance: 4,
      page: 17,
      quote: 'Ch 3 verbatim anchor',
    });
    seedCluster(db, {
      id: 'c-15',
      chapterId: 'ch-15',
      seq: 0,
      claim: 'Current claim in ch 15',
      importance: 5,
      page: 51,
      quote: 'Ch 15 verbatim anchor',
    });
    seedCluster(db, {
      id: 'c-18',
      chapterId: 'ch-18',
      seq: 0,
      claim: 'Future unread claim in ch 18',
      importance: 5,
      page: 81,
      quote: 'Ch 18 verbatim anchor',
    });

    // Edge to unread ch-18 (rebuttal, highest priority — MUST be ignored!)
    db.prepare(
      `INSERT INTO knowledge_edges (id, book_id, layer, source_id, target_id, edge_type, evidence_anchor_json, created_at)
       VALUES ('e-18', ?, 'l1', 'c-15', 'c-18', 'rebuttal', ?, ?)`,
    ).run(
      BOOK_ID,
      JSON.stringify({ physicalPage: 51, quote: 'Ch 15 verbatim anchor' }),
      NOW,
    );

    // No confirmed read events yet -> null (zero spoiler!)
    expect(
      findCrossChapterLinkForCluster(db, BOOK_ID, 'ch-15', 'c-15'),
    ).toBeNull();

    // Mark ch-2 and ch-3 as read via confirmed learning_events
    for (const chId of ['ch-2', 'ch-3']) {
      db.prepare(
        `INSERT INTO learning_events (
           id, book_id, chapter_id, event_type, trigger_reason,
           object_ids_json, question_snapshot_json, answer_text, answer_mode,
           confirmed_at, started_at, created_at, local_day, tz_offset
         ) VALUES (?, ?, ?, 'checkpoint', 'cluster_end', '[]', '{}', 'understood', 'free_text', ?, ?, ?, '2026-12-27', 480)`,
      ).run(`ev-${chId}`, BOOK_ID, chId, NOW, NOW, NOW);
    }

    // Add edges to read ch-2 (parallel) and ch-3 (rebuttal)
    db.prepare(
      `INSERT INTO knowledge_edges (id, book_id, layer, source_id, target_id, edge_type, evidence_anchor_json, created_at)
       VALUES ('e-2', ?, 'l1', 'c-2', 'c-15', 'parallel', ?, ?)`,
    ).run(
      BOOK_ID,
      JSON.stringify({ physicalPage: 51, quote: 'Ch 15 verbatim anchor' }),
      NOW,
    );
    db.prepare(
      `INSERT INTO knowledge_edges (id, book_id, layer, source_id, target_id, edge_type, evidence_anchor_json, created_at)
       VALUES ('e-3', ?, 'l1', 'c-15', 'c-3', 'rebuttal', ?, ?)`,
    ).run(
      BOOK_ID,
      JSON.stringify({ physicalPage: 51, quote: 'Ch 15 verbatim anchor' }),
      NOW,
    );

    const link = findCrossChapterLinkForCluster(db, BOOK_ID, 'ch-15', 'c-15');
    expect(link).toEqual({
      priorChapterId: 'ch-3',
      priorChapterTitle: 'Chapter 3 Prior Read Rebuttal',
      priorClusterId: 'c-3',
      priorClusterClaim: 'Early claim in ch 3',
      relationType: 'rebuttal',
      priorAnchor: {
        physicalPage: 17,
        quote: 'Ch 3 verbatim anchor',
      },
    });

    // Delete e-3 via graph_corrections -> falls back to ch-2!
    db.prepare(
      `INSERT INTO graph_corrections (
         id, book_id, action_type, target_layer, target_id, secondary_id,
         anchor_fingerprint_json, statement_snapshot, payload_json, review_status, created_at
       ) VALUES ('gc-del-e3', ?, 'delete_edge', 'l1', 'c-15', 'c-3', '[]', 'rebuttal', ?, 'applied', ?)`,
    ).run(BOOK_ID, JSON.stringify({ relationType: 'rebuttal' }), NOW);

    const fallback = findCrossChapterLinkForCluster(
      db,
      BOOK_ID,
      'ch-15',
      'c-15',
    );
    expect(fallback?.priorChapterId).toBe('ch-2');
    expect(fallback?.relationType).toBe('parallel');
  });
});

describe('cross-chapter l1 edges graph visibility and rerun reconciliation', () => {
  it('exposes cross-chapter l1 edges in readBookGraph and reconciles only rerun-chapter-owned edges without deleting unrelated or peer-owned edges', () => {
    const db = createTempDb();
    seedBook(db);
    seedChapter(db, {
      id: 'ch-2',
      index: 0,
      title: 'Chapter 2',
      level: 1,
      startPage: 10,
      endPage: 15,
    });
    seedChapter(db, {
      id: 'ch-15',
      index: 1,
      title: 'Chapter 15',
      level: 1,
      startPage: 50,
      endPage: 60,
    });
    seedChapter(db, {
      id: 'ch-18',
      index: 2,
      title: 'Chapter 18',
      level: 1,
      startPage: 80,
      endPage: 90,
    });

    seedCluster(db, {
      id: 'c-2',
      chapterId: 'ch-2',
      seq: 0,
      claim: 'Claim 2',
      importance: 4,
      page: 11,
      quote: 'Quote 2',
    });
    seedCluster(db, {
      id: 'c-15',
      chapterId: 'ch-15',
      seq: 0,
      claim: 'Claim 15',
      importance: 5,
      page: 52,
      quote: 'Quote 15',
    });
    seedCluster(db, {
      id: 'c-18',
      chapterId: 'ch-18',
      seq: 0,
      claim: 'Claim 18',
      importance: 4,
      page: 82,
      quote: 'Quote 18',
    });

    const insertEdge = db.prepare(
      `INSERT INTO knowledge_edges (id, book_id, layer, source_id, target_id, edge_type, evidence_anchor_json, created_at)
       VALUES (?, ?, 'l1', ?, ?, ?, ?, ?)`,
    );
    // Owned by ch-15 (page 52) pointing to downstream ch-18 -> MUST be cleaned on ch-15 rerun
    insertEdge.run(
      'e-15-to-18',
      BOOK_ID,
      'c-15',
      'c-18',
      'problem_answer',
      JSON.stringify({ physicalPage: 52, quote: 'Quote 15' }),
      NOW,
    );
    // Owned by ch-18 (page 82) pointing to ch-15 -> MUST survive ch-15 rerun when c-15 survives
    insertEdge.run(
      'e-18-to-15',
      BOOK_ID,
      'c-18',
      'c-15',
      'rebuttal',
      JSON.stringify({ physicalPage: 82, quote: 'Quote 18' }),
      NOW,
    );
    // Unrelated edge ch-2 -> ch-18 -> MUST survive ch-15 rerun
    insertEdge.run(
      'e-2-to-18',
      BOOK_ID,
      'c-2',
      'c-18',
      'parallel',
      JSON.stringify({ physicalPage: 82, quote: 'Quote 18' }),
      NOW,
    );

    const beforeGraph = readBookGraph(
      { db, clock: createManualClock(NOW) },
      BOOK_ID,
    );
    expect(beforeGraph.edges.map((e) => e.id).sort()).toEqual([
      'e-15-to-18',
      'e-18-to-15',
      'e-2-to-18',
    ]);

    const rec = beginReconciliation(
      db,
      {
        id: 'ch-15',
        bookId: BOOK_ID,
        chapterIndex: 1,
        title: 'Chapter 15',
        level: 1,
        startPhysicalPage: 50,
        endPhysicalPage: 60,
        startPrintedPage: '50',
        endPrintedPage: '60',
        prepStartPhysicalPage: 50,
        prepEndPhysicalPage: 60,
        source: 'outline',
        sectionKind: 'content',
        kindSource: 'rule',
        kindConfidence: 1,
        kindDisagreement: false,
        prepEnabled: true,
        confidence: 1,
        createdAt: NOW,
      },
      'l1',
      NOW,
    );
    const matches = rec.matchAll([
      {
        fingerprint: 'c-15',
        anchors: [
          {
            kind: 'quote',
            physicalPage: 52,
            printedPage: '52',
            layerType: 'native',
            startOffset: 0,
            endOffset: 8,
            quote: 'Quote 15',
            contextBefore: '',
            contextAfter: '',
          },
        ],
      },
    ]);
    expect(matches.get('c-15')).toBe('c-15');
    rec.finish();

    const remainingIds = (
      db
        .prepare(
          `SELECT id FROM knowledge_edges WHERE book_id = ? ORDER BY id ASC`,
        )
        .all(BOOK_ID) as Array<{ id: string }>
    ).map((row) => row.id);
    expect(remainingIds).toEqual(['e-18-to-15', 'e-2-to-18']);
  });
});
