import type { DatabaseSync } from 'node:sqlite';
import {
  buildFtsMatchQuery,
  fuseReciprocalRank,
  type QuoteAnchor,
} from '@qiandu/shared';
import { getDeletedEdgeKeys } from './graph-corrections-service.ts';
import { visibleL1Sql } from './graph-corrections-sql.ts';

export const MAX_PRIOR_CLUSTERS = 60;
const ADJACENT_PREPPED_CHAPTER_RADIUS = 2;
const FALLBACK_L2_QUERY_LIMIT = 8;
const MAX_FTS_QUERY_OBJECTS = 12;
const FTS_CHUNK_LIMIT = 100;

type CrossChapterRelationType =
  'problem_answer' | 'premise_conclusion' | 'parallel' | 'rebuttal';

interface PriorClusterIndexItem {
  readonly clusterId: string;
  readonly chapterId: string;
  readonly chapterIndex: number;
  readonly chapterTitle: string;
  readonly claim: string;
  readonly importance: number;
}

interface CrossChapterLinkInfo {
  readonly priorChapterId: string;
  readonly priorChapterTitle: string;
  readonly priorClusterId: string;
  readonly priorClusterClaim: string;
  readonly relationType: CrossChapterRelationType;
  readonly priorAnchor: {
    readonly physicalPage: number;
    readonly quote: string;
  };
}

interface CandidateClusterRow {
  readonly clusterId: string;
  readonly chapterId: string;
  readonly chapterIndex: number;
  readonly chapterTitle: string;
  readonly clusterSeq: number;
  readonly claim: string;
  readonly importance: number;
  readonly anchorsJson: string;
}

interface CandidateWithPages extends CandidateClusterRow {
  readonly anchorPages: readonly number[];
}

interface ChapterTreeRow {
  readonly id: string;
  readonly chapterIndex: number;
  readonly level: number;
}

interface CurrentL2QueryItem {
  readonly statement: string;
  readonly importance: number;
}

const RELATION_PRIORITY: Readonly<Record<CrossChapterRelationType, number>> = {
  rebuttal: 3,
  problem_answer: 2,
  premise_conclusion: 1,
  parallel: 0,
};

function parseAnchorPages(anchorsJson: string): number[] {
  try {
    const parsed = JSON.parse(anchorsJson) as unknown;
    if (!Array.isArray(parsed)) return [];
    const pages: number[] = [];
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as { physicalPage?: unknown }).physicalPage === 'number'
      ) {
        pages.push((entry as { physicalPage: number }).physicalPage);
      }
    }
    return pages;
  } catch {
    return [];
  }
}

function parseFirstAnchor(
  anchorsJson: string,
): { physicalPage: number; quote: string } | null {
  try {
    const parsed = JSON.parse(anchorsJson) as unknown;
    if (!Array.isArray(parsed)) return null;
    for (const entry of parsed) {
      const candidate = entry as Partial<QuoteAnchor> | null;
      if (
        candidate &&
        typeof candidate.physicalPage === 'number' &&
        Number.isSafeInteger(candidate.physicalPage) &&
        candidate.physicalPage >= 1 &&
        typeof candidate.quote === 'string' &&
        candidate.quote.trim().length > 0
      ) {
        return {
          physicalPage: candidate.physicalPage,
          quote: candidate.quote,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function toPublicItem(row: CandidateClusterRow): PriorClusterIndexItem {
  return {
    clusterId: row.clusterId,
    chapterId: row.chapterId,
    chapterIndex: row.chapterIndex,
    chapterTitle: row.chapterTitle,
    claim: row.claim,
    importance: row.importance,
  };
}

function sortByBookOrder(
  left: CandidateClusterRow,
  right: CandidateClusterRow,
): number {
  return (
    left.chapterIndex - right.chapterIndex ||
    left.clusterSeq - right.clusterSeq ||
    left.clusterId.localeCompare(right.clusterId)
  );
}

function sortByDistanceThenImportance(currentChapterIndex: number) {
  return (left: CandidateClusterRow, right: CandidateClusterRow): number => {
    const leftDist = Math.abs(left.chapterIndex - currentChapterIndex);
    const rightDist = Math.abs(right.chapterIndex - currentChapterIndex);
    return (
      leftDist - rightDist ||
      right.importance - left.importance ||
      sortByBookOrder(left, right)
    );
  };
}

function findSamePartChapterIds(
  db: DatabaseSync,
  bookId: string,
  currentChapterId: string,
): Set<string> {
  const chapters = db
    .prepare(
      `SELECT id, chapter_index AS chapterIndex, level
       FROM book_chapters
       WHERE book_id = ?
       ORDER BY chapter_index ASC`,
    )
    .all(bookId) as unknown as ChapterTreeRow[];

  const currentPos = chapters.findIndex((ch) => ch.id === currentChapterId);
  if (currentPos < 0) return new Set();
  const current = chapters[currentPos]!;
  if (current.level <= 1) return new Set();

  let partStartPos = -1;
  for (let i = currentPos - 1; i >= 0; i -= 1) {
    if (chapters[i]!.level === 1) {
      partStartPos = i;
      break;
    }
  }
  if (partStartPos < 0) return new Set();

  const partChapterIds = new Set<string>();
  for (let i = partStartPos + 1; i < chapters.length; i += 1) {
    const chapter = chapters[i]!;
    if (chapter.level === 1) break;
    if (chapter.id !== currentChapterId) {
      partChapterIds.add(chapter.id);
    }
  }
  return partChapterIds;
}

function findAdjacentPreppedChapterIds(
  candidates: readonly CandidateWithPages[],
  currentChapterIndex: number,
): Set<string> {
  const chapterByIndex = new Map<number, string>();
  for (const item of candidates) {
    if (!chapterByIndex.has(item.chapterIndex)) {
      chapterByIndex.set(item.chapterIndex, item.chapterId);
    }
  }
  const sortedIndices = [...chapterByIndex.keys()].sort((a, b) => a - b);
  const before = sortedIndices
    .filter((idx) => idx < currentChapterIndex)
    .slice(-ADJACENT_PREPPED_CHAPTER_RADIUS);
  const after = sortedIndices
    .filter((idx) => idx > currentChapterIndex)
    .slice(0, ADJACENT_PREPPED_CHAPTER_RADIUS);
  const adjacentIds = new Set<string>();
  for (const idx of [...before, ...after]) {
    const id = chapterByIndex.get(idx);
    if (id) adjacentIds.add(id);
  }
  return adjacentIds;
}

function loadQueryStatements(
  db: DatabaseSync,
  currentChapterId: string,
  supplied?: readonly CurrentL2QueryItem[],
): string[] {
  const raw: CurrentL2QueryItem[] = supplied
    ? [...supplied]
    : (db
        .prepare(
          `SELECT statement, importance
           FROM knowledge_objects
           WHERE chapter_id = ? AND is_orphaned = 0 AND status != 'disabled'
           ORDER BY importance DESC, chapter_seq ASC`,
        )
        .all(currentChapterId) as unknown as CurrentL2QueryItem[]);
  const nonEmpty = raw.filter((item) => item.statement.trim().length > 0);
  if (!nonEmpty.length) return [];

  const high = nonEmpty
    .filter((item) => item.importance >= 4)
    .sort((a, b) => b.importance - a.importance);
  const chosen =
    high.length > 0
      ? high.slice(0, MAX_FTS_QUERY_OBJECTS)
      : [...nonEmpty]
          .sort((a, b) => b.importance - a.importance)
          .slice(0, FALLBACK_L2_QUERY_LIMIT);
  return chosen.map((item) => item.statement);
}

function rankDistantByFts(
  db: DatabaseSync,
  bookId: string,
  distant: readonly CandidateWithPages[],
  currentChapterId: string,
  currentChapterIndex: number,
  currentL2Objects?: readonly CurrentL2QueryItem[],
): CandidateWithPages[] {
  if (!distant.length) return [];
  const statements = loadQueryStatements(
    db,
    currentChapterId,
    currentL2Objects,
  );
  const hasFtsTable = Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'book_chunks_fts'",
      )
      .get(),
  );
  if (!statements.length || !hasFtsTable) {
    return [...distant].sort(
      (a, b) =>
        b.importance - a.importance ||
        sortByDistanceThenImportance(currentChapterIndex)(a, b),
    );
  }

  const distantByChapter = new Map<string, CandidateWithPages[]>();
  for (const item of distant) {
    const list = distantByChapter.get(item.chapterId) ?? [];
    list.push(item);
    distantByChapter.set(item.chapterId, list);
  }
  const distantChapterIds = [...distantByChapter.keys()];
  const placeholders = distantChapterIds.map(() => '?').join(',');
  const ftsQuery = db.prepare(
    `SELECT bc.chapter_id AS chapterId, bc.physical_page AS physicalPage, rank
     FROM book_chunks_fts
     JOIN book_chunks bc ON bc.id = book_chunks_fts.chunk_id
     WHERE bc.book_id = ?
       AND bc.chapter_id IN (${placeholders})
       AND book_chunks_fts MATCH ?
     ORDER BY rank, bc.id
     LIMIT ?`,
  );

  const rankedLists: Array<Array<{ id: string; item: CandidateWithPages }>> =
    [];
  for (const statement of statements) {
    const { matchExpr } = buildFtsMatchQuery(statement);
    if (!matchExpr) continue;
    let rows: Array<{
      chapterId: string;
      physicalPage: number;
      rank: number;
    }>;
    try {
      rows = ftsQuery.all(
        bookId,
        ...distantChapterIds,
        matchExpr,
        FTS_CHUNK_LIMIT,
      ) as unknown as Array<{
        chapterId: string;
        physicalPage: number;
        rank: number;
      }>;
    } catch {
      continue;
    }
    if (!rows.length) continue;

    // Map chunk hits to distant chapter L1s: exact anchor page first, then ±1 page, then remaining L1s in the hit chapter.
    const seen = new Set<string>();
    const list: Array<{ id: string; item: CandidateWithPages }> = [];
    for (const row of rows) {
      const chapterClusters = distantByChapter.get(row.chapterId);
      if (!chapterClusters) continue;
      const exactPage = chapterClusters
        .filter((cluster) => cluster.anchorPages.includes(row.physicalPage))
        .sort((a, b) => b.importance - a.importance);
      const nearPage = chapterClusters
        .filter(
          (cluster) =>
            !cluster.anchorPages.includes(row.physicalPage) &&
            cluster.anchorPages.some(
              (page) => Math.abs(page - row.physicalPage) <= 1,
            ),
        )
        .sort((a, b) => b.importance - a.importance);
      const fallbackChapter = chapterClusters
        .filter(
          (cluster) =>
            !cluster.anchorPages.some(
              (page) => Math.abs(page - row.physicalPage) <= 1,
            ),
        )
        .sort((a, b) => b.importance - a.importance);
      for (const cluster of [...exactPage, ...nearPage, ...fallbackChapter]) {
        if (seen.has(cluster.clusterId)) continue;
        seen.add(cluster.clusterId);
        list.push({ id: cluster.clusterId, item: cluster });
      }
    }
    if (list.length) rankedLists.push(list);
  }

  const fused = rankedLists.length
    ? fuseReciprocalRank(rankedLists).map((entry) => entry.item.item)
    : [];
  const fusedIds = new Set(fused.map((item) => item.clusterId));
  const unmatched = distant
    .filter((item) => !fusedIds.has(item.clusterId))
    .sort(
      (a, b) =>
        b.importance - a.importance ||
        sortByDistanceThenImportance(currentChapterIndex)(a, b),
    );
  return [...fused, ...unmatched];
}

export function selectCrossChapterPriorClusters(
  db: DatabaseSync,
  bookId: string,
  currentChapterId: string,
  currentL2Objects?: readonly CurrentL2QueryItem[],
): PriorClusterIndexItem[] {
  const currentRow = db
    .prepare(
      `SELECT chapter_index AS chapterIndex FROM book_chapters WHERE book_id = ? AND id = ?`,
    )
    .get(bookId, currentChapterId) as { chapterIndex: number } | undefined;
  const currentChapterIndex = currentRow?.chapterIndex ?? 0;

  const rawCandidates = db
    .prepare(
      `SELECT
         ac.id AS clusterId,
         ac.chapter_id AS chapterId,
         ch.chapter_index AS chapterIndex,
         ch.title AS chapterTitle,
         ac.cluster_seq AS clusterSeq,
         ac.claim AS claim,
         ac.importance AS importance,
         ac.anchors_json AS anchorsJson
       FROM argument_clusters ac
       JOIN book_chapters ch ON ch.id = ac.chapter_id AND ch.book_id = ac.book_id
       WHERE ac.book_id = ?
         AND ac.chapter_id != ?
         AND ch.section_kind = 'content'
         AND ch.prep_enabled = 1
         AND ac.is_orphaned = 0
         AND ac.stale = 0
         AND ${visibleL1Sql('ac')}
       ORDER BY ch.chapter_index ASC, ac.cluster_seq ASC, ac.id ASC`,
    )
    .all(bookId, currentChapterId) as unknown as CandidateClusterRow[];

  if (rawCandidates.length <= MAX_PRIOR_CLUSTERS) {
    return rawCandidates.map(toPublicItem);
  }

  const candidates: CandidateWithPages[] = rawCandidates.map((row) => ({
    ...row,
    anchorPages: parseAnchorPages(row.anchorsJson),
  }));

  const selected = new Map<string, CandidateWithPages>();
  const byDistAndImp = sortByDistanceThenImportance(currentChapterIndex);

  // Tier 1: Same level=1 part.
  const samePartIds = findSamePartChapterIds(db, bookId, currentChapterId);
  const tier1 = candidates
    .filter((item) => samePartIds.has(item.chapterId))
    .sort(byDistAndImp);
  for (const item of tier1) {
    if (selected.size >= MAX_PRIOR_CLUSTERS) break;
    selected.set(item.clusterId, item);
  }

  // Tier 2: Adjacent ±2 prepped content chapters (deduped).
  if (selected.size < MAX_PRIOR_CLUSTERS) {
    const adjacentIds = findAdjacentPreppedChapterIds(
      candidates,
      currentChapterIndex,
    );
    const tier2 = candidates
      .filter(
        (item) =>
          adjacentIds.has(item.chapterId) && !selected.has(item.clusterId),
      )
      .sort(byDistAndImp);
    for (const item of tier2) {
      if (selected.size >= MAX_PRIOR_CLUSTERS) break;
      selected.set(item.clusterId, item);
    }
  }

  // Tier 3: Distant chapters ranked by book_chunks_fts + RRF (importance DESC fallback).
  const remainingSlots = MAX_PRIOR_CLUSTERS - selected.size;
  if (remainingSlots > 0) {
    const distant = candidates.filter((item) => !selected.has(item.clusterId));
    const rankedDistant = rankDistantByFts(
      db,
      bookId,
      distant,
      currentChapterId,
      currentChapterIndex,
      currentL2Objects,
    );
    for (const item of rankedDistant.slice(0, remainingSlots)) {
      selected.set(item.clusterId, item);
    }
  }

  return [...selected.values()].sort(sortByBookOrder).map(toPublicItem);
}

/**
 * Finds the highest-priority active cross-chapter l1 link from a current
 * cluster to an ALREADY-READ peer chapter (anti-spoiler).
 */
export function findCrossChapterLinkForCluster(
  db: DatabaseSync,
  bookId: string,
  currentChapterId: string,
  currentClusterId: string,
): CrossChapterLinkInfo | null {
  const deletedEdgeKeys = getDeletedEdgeKeys(db, bookId);

  const rows = db
    .prepare(
      `SELECT
         ke.id AS edgeId,
         ke.source_id AS sourceId,
         ke.target_id AS targetId,
         ke.edge_type AS edgeType,
         ac.id AS peerClusterId,
         ac.chapter_id AS peerChapterId,
         ac.claim AS peerClaim,
         ac.importance AS peerImportance,
         ac.anchors_json AS peerAnchorsJson,
         ch.title AS peerChapterTitle,
         ch.chapter_index AS peerChapterIndex
       FROM knowledge_edges ke
       JOIN argument_clusters ac
         ON ac.book_id = ke.book_id
         AND ac.id = CASE WHEN ke.source_id = ? THEN ke.target_id ELSE ke.source_id END
       JOIN book_chapters ch
         ON ch.id = ac.chapter_id AND ch.book_id = ac.book_id
       WHERE ke.book_id = ?
         AND ke.layer = 'l1'
         AND (ke.source_id = ? OR ke.target_id = ?)
         AND ac.chapter_id != ?
         AND ac.is_orphaned = 0
         AND ac.stale = 0
         AND ch.section_kind = 'content'
         AND ch.prep_enabled = 1
         AND ${visibleL1Sql('ac')}
         AND EXISTS (
           SELECT 1 FROM learning_events le
           WHERE le.book_id = ke.book_id
             AND le.chapter_id = ac.chapter_id
             AND le.confirmed_at IS NOT NULL
             AND le.answer_mode NOT IN ('draft', 'skipped')
         )`,
    )
    .all(
      currentClusterId,
      bookId,
      currentClusterId,
      currentClusterId,
      currentChapterId,
    ) as unknown as Array<{
    edgeId: string;
    sourceId: string;
    targetId: string;
    edgeType: CrossChapterRelationType;
    peerClusterId: string;
    peerChapterId: string;
    peerClaim: string;
    peerImportance: number;
    peerAnchorsJson: string;
    peerChapterTitle: string;
    peerChapterIndex: number;
  }>;

  const active = rows.filter((row) => {
    const key = `l1\0${row.sourceId}\0${row.targetId}\0${row.edgeType}`;
    if (deletedEdgeKeys.has(key)) return false;
    return parseFirstAnchor(row.peerAnchorsJson) !== null;
  });

  if (!active.length) return null;

  active.sort((left, right) => {
    const leftPriority = RELATION_PRIORITY[left.edgeType] ?? 0;
    const rightPriority = RELATION_PRIORITY[right.edgeType] ?? 0;
    return (
      rightPriority - leftPriority ||
      right.peerImportance - left.peerImportance ||
      left.peerChapterIndex - right.peerChapterIndex ||
      left.edgeId.localeCompare(right.edgeId)
    );
  });

  const best = active[0]!;
  const priorAnchor = parseFirstAnchor(best.peerAnchorsJson)!;
  return {
    priorChapterId: best.peerChapterId,
    priorChapterTitle: best.peerChapterTitle,
    priorClusterId: best.peerClusterId,
    priorClusterClaim: best.peerClaim,
    relationType: best.edgeType,
    priorAnchor,
  };
}
