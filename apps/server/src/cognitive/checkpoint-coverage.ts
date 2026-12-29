import type { DatabaseSync } from 'node:sqlite';
import { isRetrievalAnswerMode, type PointVerdict } from '@qiandu/shared';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import { visibleL2Sql } from './graph-corrections-sql.ts';

export const SKELETON_COVERAGE_THRESHOLD = 0.6;
const MAX_REMEDIATION_TARGETS = 3;

export interface ChapterReadCoverage {
  activeObjectIds: string[];
  hitObjectIds: string[];
  partialObjectIds: string[];
  missedObjectIds: string[];
  unjudgedObjectIds: string[];
  checkpointCoverage: number;
}

interface RemediationCandidate {
  objectId: string;
  statement: string;
  importance: number;
  chapterSeq: number;
}

export function readChapterReadCoverage(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
  providedActiveObjectIds?: readonly string[],
): ChapterReadCoverage {
  const activeObjectIds = providedActiveObjectIds
    ? [...providedActiveObjectIds]
    : (
        db
          .prepare(
            `SELECT ko.id
             FROM knowledge_objects ko
             JOIN book_chapters ch ON ch.id = ko.chapter_id AND ch.book_id = ko.book_id AND ${ACTIVE_CHAPTER_SQL}
             WHERE ko.book_id = ? AND ko.chapter_id = ?
               AND ko.is_orphaned = 0 AND ko.status != 'disabled'
               AND ${visibleL2Sql('ko')}
             ORDER BY ko.chapter_seq ASC, ko.rowid ASC`,
          )
          .all(bookId, chapterId) as Array<{ id: string }>
      ).map((row) => String(row.id));

  const activeSet = new Set(activeObjectIds);
  const latestByObjectId = new Map<string, PointVerdict>();

  if (activeSet.size > 0) {
    const rows = db
      .prepare(
        `SELECT e.point_judgments_json, e.answer_mode
         FROM learning_events e
         WHERE e.book_id = ? AND e.chapter_id = ? AND e.event_type = 'checkpoint'
           AND e.confirmed_at IS NOT NULL AND e.answer_mode IN ('free_text', 'typed', 'coach_guided') AND e.superseded_by IS NULL
         ORDER BY e.confirmed_at ASC, e.rowid ASC`,
      )
      .all(bookId, chapterId) as Array<{
      point_judgments_json: string | null;
      answer_mode: string;
    }>;

    for (const row of rows) {
      if (!isRetrievalAnswerMode(row.answer_mode)) continue;
      if (!row.point_judgments_json) continue;
      let judgments: unknown;
      try {
        judgments = JSON.parse(row.point_judgments_json);
      } catch {
        continue;
      }
      if (!Array.isArray(judgments)) continue;
      for (const entry of judgments) {
        if (!entry || typeof entry !== 'object') continue;
        const { objectId, verdict } = entry as {
          objectId?: unknown;
          verdict?: unknown;
        };
        if (typeof objectId !== 'string' || !activeSet.has(objectId)) continue;
        if (
          verdict === 'hit' ||
          verdict === 'partial' ||
          verdict === 'missed'
        ) {
          latestByObjectId.set(objectId, verdict);
        }
      }
    }
  }

  const hitObjectIds: string[] = [];
  const partialObjectIds: string[] = [];
  const missedObjectIds: string[] = [];
  const unjudgedObjectIds: string[] = [];

  for (const objectId of activeObjectIds) {
    const verdict = latestByObjectId.get(objectId);
    if (verdict === 'hit') hitObjectIds.push(objectId);
    else if (verdict === 'partial') partialObjectIds.push(objectId);
    else if (verdict === 'missed') missedObjectIds.push(objectId);
    else unjudgedObjectIds.push(objectId);
  }

  const checkpointCoverage = activeObjectIds.length
    ? hitObjectIds.length / activeObjectIds.length
    : 0;

  return {
    activeObjectIds,
    hitObjectIds,
    partialObjectIds,
    missedObjectIds,
    unjudgedObjectIds,
    checkpointCoverage,
  };
}

export function selectRemediationTargets(
  coverage: ChapterReadCoverage,
  candidates: readonly RemediationCandidate[],
): Array<{
  objectId: string;
  statement: string;
  readInVerdict: 'missed' | 'partial' | null;
}> {
  const missedSet = new Set(coverage.missedObjectIds);
  const partialSet = new Set(coverage.partialObjectIds);
  const unjudgedSet = new Set(coverage.unjudgedObjectIds);

  const eligible = candidates.filter(
    (candidate) =>
      missedSet.has(candidate.objectId) ||
      partialSet.has(candidate.objectId) ||
      unjudgedSet.has(candidate.objectId),
  );

  eligible.sort((left, right) => {
    if (right.importance !== left.importance) {
      return right.importance - left.importance;
    }
    if (left.chapterSeq !== right.chapterSeq) {
      return left.chapterSeq - right.chapterSeq;
    }
    return left.objectId < right.objectId
      ? -1
      : left.objectId > right.objectId
        ? 1
        : 0;
  });

  return eligible.slice(0, MAX_REMEDIATION_TARGETS).map((candidate) => ({
    objectId: candidate.objectId,
    statement: candidate.statement,
    readInVerdict: missedSet.has(candidate.objectId)
      ? 'missed'
      : partialSet.has(candidate.objectId)
        ? 'partial'
        : null,
  }));
}
