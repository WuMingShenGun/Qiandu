import type { DatabaseSync } from 'node:sqlite';
import {
  computeAnchorSpanOverlapRatio,
  isAnchorOverlapMatch,
  type BookChapterSummary,
  type PrepRerunStrategy,
  type PrepMode,
  type QuoteAnchor,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import { rebalanceBookQuota } from './book-quota.ts';
import { clearGraphCorrectionsForScope } from './graph-corrections-service.ts';

export interface PrepJobSpec {
  prepMode: PrepMode;
  autoResume?: boolean;
  chapterId: string | null;
  chapterIds?: readonly string[] | null;
  strategy: PrepRerunStrategy | null;
  previousStatuses?: Record<string, 'ready' | 'partial_available'>;
}

export function readPrepSpec(
  db: DatabaseSync,
  jobId: string,
): PrepJobSpec | undefined {
  const row = db
    .prepare(
      `SELECT payload_json FROM parse_checkpoints WHERE job_id=? AND stage='prep' AND item_key=?`,
    )
    .get(jobId, `job:${jobId}:spec`);
  return row ? JSON.parse(String(row.payload_json)) : undefined;
}

function invalidateDependents(
  db: DatabaseSync,
  chapter: BookChapterSummary,
  removed: string[],
) {
  if (!removed.length) return;
  db.prepare(
    `UPDATE argument_clusters SET stale=1 WHERE book_id=?
    AND chapter_id IN (SELECT id FROM book_chapters WHERE book_id=? AND chapter_index>?)
    AND EXISTS (SELECT 1 FROM json_each(child_object_ids_json) WHERE value IN (SELECT value FROM json_each(?)))`,
  ).run(
    chapter.bookId,
    chapter.bookId,
    chapter.chapterIndex,
    JSON.stringify(removed),
  );
}

function removeEdges(db: DatabaseSync, bookId: string, ids: string[]) {
  if (!ids.length) return;
  db.prepare(
    `WITH removed AS (SELECT value FROM json_each(?)) DELETE FROM knowledge_edges
    WHERE book_id=? AND (source_id IN removed OR target_id IN removed)`,
  ).run(JSON.stringify(ids), bookId);
}

export function clearPrepHistory(
  db: DatabaseSync,
  bookId: string,
  chapter?: BookChapterSummary,
  now?: string,
  options?: { readonly isolateDependents?: boolean },
) {
  if (chapter) {
    const objects = db
      .prepare('SELECT id FROM knowledge_objects WHERE chapter_id=?')
      .all(chapter.id)
      .map((row) => String(row.id));
    const clusters = db
      .prepare('SELECT id FROM argument_clusters WHERE chapter_id=?')
      .all(chapter.id)
      .map((row) => String(row.id));
    if (!options?.isolateDependents) {
      invalidateDependents(db, chapter, objects);
    }
    if (objects.length) {
      if (options?.isolateDependents) {
        db.prepare(
          `DELETE FROM questions WHERE book_id=? AND chapter_id=? AND EXISTS (SELECT 1 FROM json_each(coverage_object_ids_json)
          WHERE value IN (SELECT value FROM json_each(?)))`,
        ).run(bookId, chapter.id, JSON.stringify(objects));
      } else {
        db.prepare(
          `DELETE FROM questions WHERE book_id=? AND EXISTS (SELECT 1 FROM json_each(coverage_object_ids_json)
          WHERE value IN (SELECT value FROM json_each(?)))`,
        ).run(bookId, JSON.stringify(objects));
      }
    }
    removeEdges(db, bookId, [...objects, ...clusters]);
    clearGraphCorrectionsForScope(
      db,
      bookId,
      chapter,
      [...objects, ...clusters],
      { isolateById: options?.isolateDependents },
    );
    db.prepare(
      `DELETE FROM review_items WHERE book_id=? AND knowledge_object_id IN (SELECT id FROM knowledge_objects WHERE chapter_id=?)`,
    ).run(bookId, chapter.id);
    const prefix = `chapter:${chapter.id}:`;
    const escapedPrefix = prefix.replace(/[\\%_]/g, '\\$&');
    db.prepare(
      `DELETE FROM parse_checkpoints WHERE book_id=? AND stage IN ('prep','qc') AND (item_key IN (?,?,?) OR item_key LIKE ? ESCAPE '\\')`,
    ).run(
      bookId,
      ...['stage1', 'stage2', 'qc'].map((step) => `${prefix}${step}`),
      `${escapedPrefix}%`,
    );
  } else {
    clearGraphCorrectionsForScope(db, bookId);
    for (const table of ['review_logs', 'review_items', 'knowledge_edges'])
      db.prepare(`DELETE FROM ${table} WHERE book_id=?`).run(bookId);
    db.prepare(
      `DELETE FROM parse_checkpoints WHERE book_id=? AND stage IN ('prep','qc')`,
    ).run(bookId);
    db.prepare(
      'UPDATE books SET prep_denominator_locked=0,active_l2_denominator=0 WHERE id=? AND deleted_at IS NULL',
    ).run(bookId);
  }
  db.prepare(
    `DELETE FROM checkpoint_messages WHERE book_id=? AND (? IS NULL OR thread_id IN (SELECT id FROM checkpoint_threads WHERE book_id=? AND chapter_id=?))`,
  ).run(bookId, chapter?.id ?? null, bookId, chapter?.id ?? null);
  for (const table of [
    'learning_sessions',
    'checkpoint_threads',
    'learning_events',
    'questions',
    'argument_clusters',
    'knowledge_objects',
    'reading_units',
    'chapter_prep_states',
  ])
    db.prepare(
      `DELETE FROM ${table} WHERE book_id=? AND (? IS NULL OR chapter_id=?)`,
    ).run(bookId, chapter?.id ?? null, chapter?.id ?? null);
  if (chapter) rebalanceBookQuota(db, bookId, now ?? new Date().toISOString());
}

/** Most L2 objects a book keeps; the least important ones beyond it are dropped. */
const L2_BUDGET = 800;

/**
 * SQL predicate matching L2 objects that carry learning history and must be
 * preserved when dropped: not a fresh candidate, tracked by review items, or
 * referenced by learning events. Binds the book ID twice.
 */
function l2HistoryPreserveSql(alias = '') {
  const column = (name: string) => (alias ? `${alias}.${name}` : name);
  return `${column('status')}!='candidate'
      OR ${column('id')} IN (SELECT knowledge_object_id FROM review_items WHERE book_id=?)
      OR ${column('id')} IN (SELECT member.value FROM learning_events event,json_each(event.object_ids_json) member WHERE event.book_id=?)`;
}

export function countChapterClusters(db: DatabaseSync, chapterId: string) {
  const total = Number(
    db
      .prepare(
        'SELECT count(*) AS n FROM argument_clusters WHERE chapter_id=? AND is_orphaned=0',
      )
      .get(chapterId)?.n ?? 0,
  );
  const usable = Number(
    db
      .prepare(
        `SELECT count(DISTINCT ac.id) AS n
         FROM argument_clusters ac
         JOIN questions q ON q.cluster_id=ac.id AND q.chapter_id=ac.chapter_id
         WHERE ac.chapter_id=? AND ac.is_orphaned=0 AND q.question_type='cluster_checkpoint'`,
      )
      .get(chapterId)?.n ?? 0,
  );
  return { total, usable };
}

/**
 * Trims a book to the L2 budget, keeping the most important objects. Objects
 * carrying learning history are orphaned, the rest are deleted, questions
 * that covered a dropped object go with it, and affected chapter states are
 * resynced within the same BEGIN IMMEDIATE transaction.
 */
export function enforceL2Budget(db: DatabaseSync, bookId: string, now: string) {
  const apply = () => {
    const trimmed = db
      .prepare(
        `SELECT ko.id,ko.chapter_id,(${l2HistoryPreserveSql('ko')}) AS preserve
      FROM knowledge_objects ko JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id
      WHERE ko.book_id=? AND ko.is_orphaned=0 AND ko.status!='disabled' AND ${ACTIVE_CHAPTER_SQL}
      ORDER BY ko.importance DESC,ch.chapter_index ASC,ko.chapter_seq ASC,ko.id ASC
      LIMIT -1 OFFSET ?`,
      )
      .all(bookId, bookId, bookId, L2_BUDGET) as Array<{
      id: string;
      chapter_id: string | null;
      preserve: number;
    }>;
    if (!trimmed.length) return;
    const ids = trimmed.map((row) => String(row.id));
    const serializedIds = JSON.stringify(ids);
    const affectedQuestionChapters = db
      .prepare(
        `SELECT DISTINCT chapter_id FROM questions WHERE book_id=? AND chapter_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(coverage_object_ids_json)
        WHERE value IN (SELECT value FROM json_each(?)))`,
      )
      .all(bookId, serializedIds) as Array<{ chapter_id: string }>;
    const deletedQuestionChapters = new Set(
      affectedQuestionChapters.map((row) => String(row.chapter_id)),
    );
    const trimmedIdSet = new Set(ids);
    const affectedClusters = db
      .prepare(
        `SELECT id, chapter_id, child_object_ids_json
         FROM argument_clusters
         WHERE book_id=? AND is_orphaned=0
           AND EXISTS (
             SELECT 1 FROM json_each(child_object_ids_json)
             WHERE value IN (SELECT value FROM json_each(?))
           )`,
      )
      .all(bookId, serializedIds) as Array<{
      id: string;
      chapter_id: string;
      child_object_ids_json: string;
    }>;
    const affectedChapterIds = new Set<string>([
      ...trimmed
        .map((row) => (row.chapter_id === null ? '' : String(row.chapter_id)))
        .filter(Boolean),
      ...deletedQuestionChapters,
      ...affectedClusters.map((row) => String(row.chapter_id)),
    ]);
    const updateCluster = db.prepare(
      'UPDATE argument_clusters SET child_object_ids_json=?, stale=1, updated_at=? WHERE id=?',
    );
    for (const cluster of affectedClusters) {
      const parsed = JSON.parse(String(cluster.child_object_ids_json));
      const remaining = Array.isArray(parsed)
        ? parsed.filter(
            (childId): childId is string =>
              typeof childId === 'string' && !trimmedIdSet.has(childId),
          )
        : [];
      updateCluster.run(JSON.stringify(remaining), now, cluster.id);
    }
    removeEdges(db, bookId, ids);
    db.prepare(
      `DELETE FROM questions WHERE book_id=? AND EXISTS (SELECT 1 FROM json_each(coverage_object_ids_json)
      WHERE value IN (SELECT value FROM json_each(?)))`,
    ).run(bookId, serializedIds);
    for (const row of trimmed) {
      if (row.preserve)
        db.prepare(
          'UPDATE knowledge_objects SET is_orphaned=1,updated_at=? WHERE id=?',
        ).run(now, row.id);
      else db.prepare('DELETE FROM knowledge_objects WHERE id=?').run(row.id);
    }
    rebalanceBookQuota(db, bookId, now);
    const readState = db.prepare(
      'SELECT status FROM chapter_prep_states WHERE chapter_id=?',
    );
    const updateState = db.prepare(
      'UPDATE chapter_prep_states SET total_clusters=?,usable_clusters=?,status=?,updated_at=? WHERE chapter_id=?',
    );
    for (const chapterId of affectedChapterIds) {
      const state = readState.get(chapterId) as { status?: string } | undefined;
      if (!state?.status) continue;
      const { total, usable } = countChapterClusters(db, chapterId);
      const nextStatus =
        state.status === 'ready' || state.status === 'partial_available'
          ? usable < total
            ? 'partial_available'
            : state.status
          : state.status;
      updateState.run(total, usable, nextStatus, now, chapterId);
    }
  };
  if (db.isTransaction) apply();
  else withImmediateTransaction(db, apply);
}

export function beginReconciliation(
  db: DatabaseSync,
  chapter: BookChapterSummary,
  layer: 'l1' | 'l2',
  now: string,
) {
  const { bookId, id } = chapter;
  const table = layer === 'l2' ? 'knowledge_objects' : 'argument_clusters';
  const references =
    layer === 'l2'
      ? l2HistoryPreserveSql()
      : `id IN (SELECT cluster_id FROM learning_events WHERE book_id=? AND cluster_id IS NOT NULL)`;
  const rows = db
    .prepare(
      `SELECT id,anchors_json,is_orphaned,(${references}) AS preserve FROM ${table}
    WHERE chapter_id=? ORDER BY ${layer === 'l2' ? 'chapter_seq' : 'cluster_seq'},rowid`,
    )
    .all(...(layer === 'l2' ? [bookId, bookId] : [bookId]), id);
  const reserved = new Set(rows.map((row) => String(row.id)));
  const remaining = new Map(
    rows
      .filter((row) => !row.is_orphaned)
      .map((row) => [
        String(row.id),
        {
          anchors: JSON.parse(String(row.anchors_json)) as QuoteAnchor[],
          preserve: !!row.preserve,
        },
      ]),
  );
  if (layer === 'l2') {
    db.prepare(
      'UPDATE argument_clusters SET stale=1 WHERE chapter_id=? AND is_orphaned=0',
    ).run(id);
    db.prepare('DELETE FROM questions WHERE chapter_id=?').run(id);
    removeEdges(db, bookId, [...remaining.keys()]);
  } else {
    const startPage =
      chapter.prepStartPhysicalPage ?? chapter.startPhysicalPage;
    const endPage = chapter.prepEndPhysicalPage ?? chapter.endPhysicalPage;
    db.prepare(
      `WITH current AS (SELECT id FROM argument_clusters WHERE chapter_id=?),
      other AS (SELECT id FROM argument_clusters WHERE book_id=? AND chapter_id!=?)
      DELETE FROM knowledge_edges
      WHERE book_id=? AND layer='l1'
        AND (source_id IN current OR target_id IN current)
        AND (
          (source_id NOT IN other AND target_id NOT IN other)
          OR (
            CAST(json_extract(evidence_anchor_json, '$.physicalPage') AS INTEGER) BETWEEN ? AND ?
          )
        )`,
    ).run(id, bookId, id, bookId, startPage, endPage);
  }
  function matchAll(
    candidates: readonly {
      fingerprint: string;
      anchors: readonly QuoteAnchor[];
    }[],
  ) {
    const assignments = new Map<string, string>();
    const pairs = [];
    for (const { fingerprint, anchors } of candidates) {
      for (const [priorId, prior] of remaining) {
        if (!isAnchorOverlapMatch(anchors, prior.anchors, 0.5)) continue;
        pairs.push({
          fingerprint,
          priorId,
          ratio: computeAnchorSpanOverlapRatio(anchors, prior.anchors),
          exact: Number(priorId === fingerprint),
        });
      }
    }
    pairs.sort(
      (left, right) => right.ratio - left.ratio || right.exact - left.exact,
    );
    for (const { fingerprint, priorId } of pairs) {
      if (assignments.has(fingerprint) || !remaining.delete(priorId)) continue;
      assignments.set(fingerprint, priorId);
    }
    for (const { fingerprint } of candidates) {
      if (assignments.has(fingerprint)) continue;
      if (remaining.delete(fingerprint)) {
        assignments.set(fingerprint, fingerprint);
        continue;
      }
      let fresh = fingerprint;
      for (let suffix = 1; reserved.has(fresh); suffix++)
        fresh = `${fingerprint}_${suffix}`;
      reserved.add(fresh);
      assignments.set(fingerprint, fresh);
    }
    return assignments;
  }
  function finish() {
    const removed = [...remaining.keys()];
    if (layer === 'l2') invalidateDependents(db, chapter, removed);
    else removeEdges(db, bookId, removed);
    for (const [priorId, prior] of remaining) {
      if (prior.preserve)
        db.prepare(
          `UPDATE ${table} SET is_orphaned=1,updated_at=? WHERE id=?`,
        ).run(now, priorId);
      else db.prepare(`DELETE FROM ${table} WHERE id=?`).run(priorId);
    }
    if (layer === 'l2') rebalanceBookQuota(db, bookId, now);
  }
  return { matchAll, finish };
}
