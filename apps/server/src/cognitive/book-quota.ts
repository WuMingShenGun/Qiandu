import type { DatabaseSync } from 'node:sqlite';
import type { BookQuotaSnapshot } from '@qiandu/shared';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import { visibleL2Sql } from './graph-corrections-sql.ts';

const BOOK_QUOTA_HARD_CAP = 500;

/**
 * 动态激活分母（Q13A）：
 * 仅计入「启用 + 正文 + 已备完（ready / partial_available）」章里的非孤儿、未禁用 L2 知识对象。
 */
export function computeActiveL2Denominator(
  db: DatabaseSync,
  bookId: string,
): number {
  const row = db
    .prepare(
      `SELECT count(*) AS n
       FROM knowledge_objects ko
       JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id
       JOIN chapter_prep_states s ON s.chapter_id=ch.id AND s.book_id=ko.book_id
       WHERE ko.book_id=? AND ko.is_orphaned=0 AND ko.status!='disabled'
         AND ${ACTIVE_CHAPTER_SQL}
         AND ${visibleL2Sql('ko')}
         AND s.status IN ('ready','partial_available')`,
    )
    .get(bookId) as { readonly n: number } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * 无条件刷新 books.active_l2_denominator（v19 起不再检查 prep_denominator_locked）。
 */
export function refreshActiveDenominator(
  db: DatabaseSync,
  bookId: string,
): number {
  const denominator = computeActiveL2Denominator(db, bookId);
  db.prepare(
    'UPDATE books SET active_l2_denominator=? WHERE id=? AND deleted_at IS NULL',
  ).run(denominator, bookId);
  return denominator;
}

function readQuotaCounts(db: DatabaseSync, bookId: string) {
  const row = db
    .prepare(
      `SELECT
         count(*) FILTER (WHERE ko.status IN ('judged','scheduled')) AS active_count,
         count(*) FILTER (WHERE ko.status='paused_quota') AS paused_count,
         count(*) FILTER (WHERE ko.status='candidate') AS candidate_count
       FROM knowledge_objects ko
       JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id
       WHERE ko.book_id=? AND ko.is_orphaned=0 AND ${ACTIVE_CHAPTER_SQL} AND ${visibleL2Sql('ko')}`,
    )
    .get(bookId) as
    | {
        readonly active_count: number;
        readonly paused_count: number;
        readonly candidate_count: number;
      }
    | undefined;
  return {
    activeCount: Number(row?.active_count ?? 0),
    pausedCount: Number(row?.paused_count ?? 0),
    candidateCount: Number(row?.candidate_count ?? 0),
  };
}

/**
 * 刷新动态分母并执行配额平衡（Q13A）：
 * - 分母扩大且 headroom > 0 时，按重要度 DESC、章序 ASC、章内序号 ASC、id ASC
 *   把无复习项/无学习事件引用的 paused_quota 释放回 candidate；
 * - 分母缩小时绝不把已判定/已排程对象改回 paused_quota。
 */
export function rebalanceBookQuota(
  db: DatabaseSync,
  bookId: string,
  nowIso: string,
): BookQuotaSnapshot {
  const denominator = refreshActiveDenominator(db, bookId);
  const settings = db
    .prepare('SELECT per_book_ratio FROM runtime_settings WHERE id=1')
    .get() as { readonly per_book_ratio?: number } | undefined;
  const perBookRatio = Number(settings?.per_book_ratio ?? 0.75);
  const bookQuota = Math.min(
    BOOK_QUOTA_HARD_CAP,
    Math.ceil(denominator * perBookRatio),
  );
  const initialCounts = readQuotaCounts(db, bookId);
  const headroom = bookQuota - initialCounts.activeCount;

  if (headroom > 0) {
    const toRelease = db
      .prepare(
        `SELECT ko.id
         FROM knowledge_objects ko
         JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id
         WHERE ko.book_id=? AND ko.is_orphaned=0 AND ko.status='paused_quota'
           AND ${ACTIVE_CHAPTER_SQL}
           AND ${visibleL2Sql('ko')}
           AND NOT EXISTS (SELECT 1 FROM review_items ri WHERE ri.book_id=? AND ri.knowledge_object_id=ko.id)
           AND NOT EXISTS (SELECT 1 FROM learning_events ev, json_each(ev.object_ids_json) member WHERE ev.book_id=? AND member.value=ko.id)
         ORDER BY ko.importance DESC, ch.chapter_index ASC, ko.chapter_seq ASC, ko.id ASC
         LIMIT ?`,
      )
      .all(bookId, bookId, bookId, headroom) as Array<{ readonly id: string }>;

    if (toRelease.length > 0) {
      const updateStmt = db.prepare(
        "UPDATE knowledge_objects SET status='candidate', updated_at=? WHERE id=?",
      );
      for (const row of toRelease) {
        updateStmt.run(nowIso, row.id);
      }
    }
  }

  const finalCounts = readQuotaCounts(db, bookId);
  return {
    denominator,
    perBookRatio,
    bookQuota,
    activeCount: finalCounts.activeCount,
    pausedCount: finalCounts.pausedCount,
    candidateCount: finalCounts.candidateCount,
  };
}
