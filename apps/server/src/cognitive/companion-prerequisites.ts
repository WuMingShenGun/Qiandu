import type { DatabaseSync } from 'node:sqlite';
import {
  buildBookReadHashUrl,
  computeMasteryScore,
  computeRetrievability,
  type CompanionPrerequisiteState,
  type CompanionPrerequisiteSummary,
  type FsrsCardState,
  type JumpCard,
  type KnowledgeObjectStatus,
  type QuoteAnchor,
} from '@qiandu/shared';
import { getDeletedEdgeKeys } from './graph-corrections-service.ts';
import { visibleL1Sql, visibleL2Sql } from './graph-corrections-sql.ts';

export const MAX_PREREQUISITES = 5;

const L2_RELATION_TYPES = [
  'dependency',
  'support',
  'causal',
  'contrast',
] as const;
const L1_RELATION_TYPES = [
  'premise_conclusion',
  'problem_answer',
  'rebuttal',
  'parallel',
] as const;

export interface PrerequisiteCandidate {
  readonly kind: 'l2' | 'l1';
  readonly id: string;
  readonly label: string;
  readonly importance: number;
  readonly chapterId: string | null;
  readonly chapterTitle: string | null;
  readonly chapterIndex: number;
  readonly physicalPage: number | null;
  readonly relation: string;
}

interface PrerequisiteRankingContext {
  readonly currentChapterIndex: number;
  readonly currentPhysicalPage: number | null;
}

interface PrerequisiteLearningSignals {
  readonly status: KnowledgeObjectStatus | string;
  readonly hasLearningRecord: boolean;
  readonly everMissed: boolean;
  readonly retrievability: number | null;
  readonly targetRetention: number;
  readonly overdue: boolean;
}

interface PrerequisiteLookupInput {
  readonly bookId: string;
  readonly clusterId: string | null;
  readonly chapterId: string;
  readonly chapterIndex: number;
  readonly clusterPage: number | null;
  readonly objectIds: readonly string[];
  readonly nowIso: string;
  readonly targetRetention: number;
}

export function classifyPrerequisiteState(
  signals: PrerequisiteLearningSignals,
): CompanionPrerequisiteState {
  if (signals.status === 'candidate' || !signals.hasLearningRecord)
    return 'unlearned';
  if (signals.everMissed || signals.overdue) return 'weak_or_fading';
  if (signals.retrievability === null) return 'weak_or_fading';
  if (signals.retrievability + Number.EPSILON >= signals.targetRetention)
    return 'mastered';
  return 'weak_or_fading';
}

const RELATION_PRIORITY: Readonly<Record<string, number>> = {
  dependency: 6,
  premise_conclusion: 5,
  problem_answer: 4,
  causal: 4,
  support: 3,
  rebuttal: 3,
  contrast: 2,
  parallel: 1,
  shared_member: 1,
};

function relationPriority(relation: string): number {
  return RELATION_PRIORITY[relation] ?? 0;
}

function isPriorCandidate(
  candidate: PrerequisiteCandidate,
  context: PrerequisiteRankingContext,
): boolean {
  if (candidate.chapterIndex < context.currentChapterIndex) return true;
  return (
    candidate.chapterIndex === context.currentChapterIndex &&
    candidate.physicalPage !== null &&
    context.currentPhysicalPage !== null &&
    candidate.physicalPage < context.currentPhysicalPage
  );
}

export function rankPrerequisiteCandidates<T extends PrerequisiteCandidate>(
  candidates: readonly T[],
  context: PrerequisiteRankingContext,
  limit: number = MAX_PREREQUISITES,
): T[] {
  const sorted = [...candidates].sort((left, right) => {
    const priorDelta =
      Number(isPriorCandidate(right, context)) -
      Number(isPriorCandidate(left, context));
    if (priorDelta !== 0) return priorDelta;
    const importanceDelta = right.importance - left.importance;
    if (importanceDelta !== 0) return importanceDelta;
    const relationDelta =
      relationPriority(right.relation) - relationPriority(left.relation);
    if (relationDelta !== 0) return relationDelta;
    const distanceDelta =
      Math.abs(left.chapterIndex - context.currentChapterIndex) -
      Math.abs(right.chapterIndex - context.currentChapterIndex);
    if (distanceDelta !== 0) return distanceDelta;
    if (left.kind !== right.kind) return left.kind === 'l2' ? -1 : 1;
    return left.id.localeCompare(right.id);
  });
  const seen = new Set<string>();
  const result: T[] = [];
  for (const candidate of sorted) {
    const key = `${candidate.kind}:${candidate.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
    if (result.length >= limit) break;
  }
  return result;
}

function parseJsonValue<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseStringArray(raw: string | null | undefined): string[] {
  const parsed = parseJsonValue<unknown>(raw, []);
  return Array.isArray(parsed)
    ? parsed.filter((value): value is string => typeof value === 'string')
    : [];
}

function earliestAnchorPage(
  anchorsJson: string | null | undefined,
): number | null {
  const parsed = parseJsonValue<unknown>(anchorsJson, []);
  if (!Array.isArray(parsed)) return null;
  let earliest: number | null = null;
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const page = (entry as { physicalPage?: unknown }).physicalPage;
    if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1)
      continue;
    if (earliest === null || page < earliest) earliest = page;
  }
  return earliest;
}

interface LearningEventSignalsRow {
  readonly hit: number;
  readonly missed: number | null;
}

function loadLearningEventSignals(
  db: DatabaseSync,
  bookId: string,
  objectId: string,
): { readonly anyHit: boolean; readonly everMissed: boolean } {
  const row = db
    .prepare(
      `SELECT count(*) AS hit,
         max(CASE
           WHEN json_extract(pj.value, '$.verdict') = 'missed'
             OR json_extract(pj.value, '$.result.verdict') = 'missed'
           THEN 1 ELSE 0 END) AS missed
       FROM learning_events le
       JOIN json_each(le.point_judgments_json) pj
       WHERE le.book_id = ?
         AND le.confirmed_at IS NOT NULL
         AND le.superseded_by IS NULL
         AND json_extract(pj.value, '$.objectId') = ?`,
    )
    .get(bookId, objectId) as LearningEventSignalsRow | undefined;
  return {
    anyHit: Number(row?.hit ?? 0) > 0,
    everMissed:
      Number(row?.missed ?? 0) > 0 ||
      db
        .prepare(
          `SELECT 1 AS found FROM learning_events le
           WHERE le.book_id = ?
             AND le.confirmed_at IS NOT NULL
             AND le.superseded_by IS NULL
             AND le.final_rating = 'again'
             AND EXISTS (
               SELECT 1 FROM json_each(COALESCE(NULLIF(le.object_ids_json, ''), '[]')) oid
               WHERE oid.value = ?
             ) LIMIT 1`,
        )
        .get(bookId, objectId) !== undefined,
  };
}

interface ReviewItemRow {
  readonly fsrs_state_json: string;
  readonly due_at: string;
  readonly last_verdict: string | null;
  readonly last_rating: string | null;
}

function loadObjectSignals(
  db: DatabaseSync,
  bookId: string,
  objectId: string,
  nowIso: string,
  targetRetention: number,
): {
  readonly state: CompanionPrerequisiteState;
  readonly retrievability: number | null;
  readonly masteryScore: number | null;
  readonly everMissed: boolean;
} | null {
  const object = db
    .prepare(
      `SELECT status FROM knowledge_objects
       WHERE id = ? AND book_id = ? AND is_orphaned = 0 AND status != 'disabled'`,
    )
    .get(objectId, bookId) as { status?: string } | undefined;
  if (!object || typeof object.status !== 'string') return null;
  const reviewItem = db
    .prepare(
      `SELECT fsrs_state_json, due_at, last_verdict, last_rating
       FROM review_items WHERE book_id = ? AND knowledge_object_id = ?`,
    )
    .get(bookId, objectId) as ReviewItemRow | undefined;
  let retrievability: number | null = null;
  if (reviewItem) {
    const state = parseJsonValue<FsrsCardState | null>(
      reviewItem.fsrs_state_json,
      null,
    );
    retrievability = state ? computeRetrievability(state, nowIso) : null;
  }
  const events = loadLearningEventSignals(db, bookId, objectId);
  const dueMs = reviewItem ? Date.parse(reviewItem.due_at) : Number.NaN;
  const overdue = Number.isFinite(dueMs) && dueMs <= Date.parse(nowIso);
  const hasLearningRecord =
    !!reviewItem ||
    events.anyHit ||
    ['judged', 'scheduled', 'paused_quota'].includes(object.status) ||
    (object.status !== 'candidate' && retrievability !== null);
  const everMissed =
    events.everMissed ||
    reviewItem?.last_verdict === 'missed' ||
    reviewItem?.last_rating === 'again';
  const state = classifyPrerequisiteState({
    status: object.status,
    hasLearningRecord,
    everMissed,
    retrievability,
    targetRetention,
    overdue,
  });
  return {
    state,
    retrievability,
    masteryScore: computeMasteryScore(retrievability),
    everMissed,
  };
}

function aggregateClusterState(
  members: readonly CompanionPrerequisiteState[],
): CompanionPrerequisiteState {
  if (members.length === 0) return 'unlearned';
  if (members.every((state) => state === 'mastered')) return 'mastered';
  if (members.some((state) => state !== 'unlearned')) return 'weak_or_fading';
  return 'unlearned';
}

interface RawEdgeCandidateRow {
  readonly sourceId: string;
  readonly targetId: string;
  readonly edgeType: string;
  readonly id: string;
  readonly label: string;
  readonly importance: number;
  readonly anchorsJson: string | null;
  readonly chapterId: string | null;
  readonly chapterTitle: string | null;
  readonly chapterIndex: number | null;
}

interface RawSharedCandidateRow {
  readonly id: string;
  readonly label: string;
  readonly importance: number;
  readonly anchorsJson: string | null;
  readonly chapterId: string | null;
  readonly chapterTitle: string | null;
  readonly chapterIndex: number | null;
}

export function loadOneHopPrerequisites(
  db: DatabaseSync,
  input: PrerequisiteLookupInput,
): CompanionPrerequisiteSummary[] {
  const deletedEdges = getDeletedEdgeKeys(db, input.bookId);
  const candidates: PrerequisiteCandidate[] = [];
  const objectKeySet = new Set(input.objectIds);

  if (input.objectIds.length > 0) {
    const placeholders = input.objectIds.map(() => '?').join(',');
    const l2Rows = db
      .prepare(
        `SELECT ke.source_id AS sourceId, ke.target_id AS targetId,
           ke.edge_type AS edgeType, ko.id AS id, ko.statement AS label,
           ko.importance AS importance, ko.anchors_json AS anchorsJson,
           ch.id AS chapterId, ch.title AS chapterTitle,
           ch.chapter_index AS chapterIndex
         FROM knowledge_edges ke
         JOIN knowledge_objects ko
           ON ko.id = ke.source_id AND ko.book_id = ke.book_id
         JOIN book_chapters ch
           ON ch.id = ko.chapter_id AND ch.book_id = ko.book_id
         WHERE ke.book_id = ?
           AND ke.layer = 'l2'
           AND ke.target_id IN (${placeholders})
           AND ke.edge_type IN (${L2_RELATION_TYPES.map(() => '?').join(',')})
           AND ko.is_orphaned = 0
           AND ko.status != 'disabled'
           AND ch.section_kind = 'content'
           AND ch.prep_enabled = 1
           AND ${visibleL2Sql('ko')}`,
      )
      .all(
        input.bookId,
        ...input.objectIds,
        ...L2_RELATION_TYPES,
      ) as unknown as RawEdgeCandidateRow[];
    for (const row of l2Rows) {
      if (objectKeySet.has(row.sourceId)) continue;
      const key = `l2\0${row.sourceId}\0${row.targetId}\0${row.edgeType}`;
      if (deletedEdges.has(key)) continue;
      candidates.push({
        kind: 'l2',
        id: row.id,
        label: row.label,
        importance: Number(row.importance),
        chapterId: row.chapterId,
        chapterTitle: row.chapterTitle,
        chapterIndex:
          row.chapterIndex === null
            ? Number.MAX_SAFE_INTEGER
            : Number(row.chapterIndex),
        physicalPage: earliestAnchorPage(row.anchorsJson),
        relation: row.edgeType,
      });
    }
  }

  const l1Rows =
    input.clusterId === null
      ? []
      : (db
          .prepare(
            `SELECT ke.source_id AS sourceId, ke.target_id AS targetId,
               ke.edge_type AS edgeType, ac.id AS id, ac.claim AS label,
               ac.importance AS importance, ac.anchors_json AS anchorsJson,
               ch.id AS chapterId, ch.title AS chapterTitle,
               ch.chapter_index AS chapterIndex
             FROM knowledge_edges ke
             JOIN argument_clusters ac
               ON ac.id = ke.source_id AND ac.book_id = ke.book_id
             JOIN book_chapters ch
               ON ch.id = ac.chapter_id AND ch.book_id = ac.book_id
             WHERE ke.book_id = ?
               AND ke.layer = 'l1'
               AND ke.target_id = ?
               AND ke.edge_type IN (${L1_RELATION_TYPES.map(() => '?').join(',')})
               AND ac.is_orphaned = 0
               AND ac.stale = 0
               AND ch.section_kind = 'content'
               AND ch.prep_enabled = 1
               AND ${visibleL1Sql('ac')}`,
          )
          .all(
            input.bookId,
            input.clusterId,
            ...L1_RELATION_TYPES,
          ) as unknown as RawEdgeCandidateRow[]);
  for (const row of l1Rows) {
    if (row.sourceId === input.clusterId) continue;
    const key = `l1\0${row.sourceId}\0${row.targetId}\0${row.edgeType}`;
    if (deletedEdges.has(key)) continue;
    candidates.push({
      kind: 'l1',
      id: row.id,
      label: row.label,
      importance: Number(row.importance),
      chapterId: row.chapterId,
      chapterTitle: row.chapterTitle,
      chapterIndex: Number(row.chapterIndex),
      physicalPage: earliestAnchorPage(row.anchorsJson),
      relation: row.edgeType,
    });
  }

  if (input.objectIds.length > 0 && input.chapterIndex > 0) {
    const placeholders = input.objectIds.map(() => '?').join(',');
    const sharedRows = db
      .prepare(
        `SELECT ac.id AS id, ac.claim AS label, ac.importance AS importance,
           ac.anchors_json AS anchorsJson, ch.id AS chapterId,
           ch.title AS chapterTitle, ch.chapter_index AS chapterIndex
         FROM argument_clusters ac
         JOIN book_chapters ch
           ON ch.id = ac.chapter_id AND ch.book_id = ac.book_id
         WHERE ac.book_id = ?
           AND (? IS NULL OR ac.id != ?)
           AND ac.is_orphaned = 0
           AND ac.stale = 0
           AND ch.section_kind = 'content'
           AND ch.prep_enabled = 1
           AND ch.chapter_index < ?
           AND ${visibleL1Sql('ac')}
           AND EXISTS (
             SELECT 1 FROM json_each(ac.child_object_ids_json) cid
             WHERE cid.value IN (${placeholders})
           )`,
      )
      .all(
        input.bookId,
        input.clusterId,
        input.clusterId,
        input.chapterIndex,
        ...input.objectIds,
      ) as unknown as RawSharedCandidateRow[];
    for (const row of sharedRows) {
      candidates.push({
        kind: 'l1',
        id: row.id,
        label: row.label,
        importance: Number(row.importance),
        chapterId: row.chapterId,
        chapterTitle: row.chapterTitle,
        chapterIndex: Number(row.chapterIndex),
        physicalPage: earliestAnchorPage(row.anchorsJson),
        relation: 'shared_member',
      });
    }
  }

  const ranked = rankPrerequisiteCandidates(candidates, {
    currentChapterIndex: input.chapterIndex,
    currentPhysicalPage: input.clusterPage,
  });
  const summaries: CompanionPrerequisiteSummary[] = [];
  for (const candidate of ranked) {
    if (candidate.kind === 'l2') {
      const signals = loadObjectSignals(
        db,
        input.bookId,
        candidate.id,
        input.nowIso,
        input.targetRetention,
      );
      if (!signals) continue;
      summaries.push({
        kind: 'l2',
        id: candidate.id,
        label: candidate.label,
        state: signals.state,
        importance: candidate.importance,
        chapterId: candidate.chapterId,
        chapterTitle: candidate.chapterTitle,
        physicalPage: candidate.physicalPage,
        relation: candidate.relation,
        marker: null,
        masteryScore: signals.masteryScore,
        retrievability: signals.retrievability,
      });
      continue;
    }
    const clusterRow = db
      .prepare(
        `SELECT child_object_ids_json FROM argument_clusters
         WHERE id = ? AND book_id = ?`,
      )
      .get(candidate.id, input.bookId) as
      { child_object_ids_json: string | null } | undefined;
    const memberIds = parseStringArray(clusterRow?.child_object_ids_json);
    const memberSignals = memberIds
      .map((memberId) =>
        loadObjectSignals(
          db,
          input.bookId,
          memberId,
          input.nowIso,
          input.targetRetention,
        ),
      )
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const state = aggregateClusterState(
      memberSignals.map((item) => item.state),
    );
    const retrievabilityValues = memberSignals
      .map((item) => item.retrievability)
      .filter((value): value is number => typeof value === 'number');
    const retrievability =
      retrievabilityValues.length > 0
        ? Math.min(...retrievabilityValues)
        : null;
    summaries.push({
      kind: 'l1',
      id: candidate.id,
      label: candidate.label,
      state,
      importance: candidate.importance,
      chapterId: candidate.chapterId,
      chapterTitle: candidate.chapterTitle,
      physicalPage: candidate.physicalPage,
      relation: candidate.relation,
      marker: null,
      masteryScore: computeMasteryScore(retrievability),
      retrievability,
    });
  }
  return summaries;
}

interface BookOutboundRow {
  readonly title: string;
  readonly allow_outbound_content: number;
  readonly import_status: string;
}

interface AnchorBookPageRow {
  readonly physical_page: number;
  readonly printed_page: string;
  readonly layer_type: string;
  readonly canonical_text: string;
  readonly has_native_text: number;
}

function parseAnchorList(
  anchorsJson: string | null | undefined,
): QuoteAnchor[] {
  const parsed = parseJsonValue<unknown>(anchorsJson, []);
  if (!Array.isArray(parsed)) return [];
  const anchors: QuoteAnchor[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const value = entry as Partial<QuoteAnchor>;
    if (
      typeof value.physicalPage === 'number' &&
      Number.isSafeInteger(value.physicalPage) &&
      value.physicalPage >= 1 &&
      typeof value.startOffset === 'number' &&
      typeof value.endOffset === 'number' &&
      typeof value.quote === 'string' &&
      value.quote.trim().length > 0
    ) {
      anchors.push({
        kind: 'quote',
        physicalPage: value.physicalPage,
        printedPage:
          typeof value.printedPage === 'string'
            ? value.printedPage
            : String(value.physicalPage),
        layerType: value.layerType === 'ocr' ? 'ocr' : 'native',
        startOffset: value.startOffset,
        endOffset: value.endOffset,
        quote: value.quote,
        contextBefore:
          typeof value.contextBefore === 'string' ? value.contextBefore : '',
        contextAfter:
          typeof value.contextAfter === 'string' ? value.contextAfter : '',
      });
    }
  }
  return anchors;
}

function verifiedAnchorForPage(
  db: DatabaseSync,
  bookId: string,
  anchor: QuoteAnchor,
): {
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly layerType: 'native' | 'ocr';
  readonly startOffset: number;
  readonly endOffset: number;
  readonly excerpt: string;
} | null {
  const rows = db
    .prepare(
      `SELECT physical_page, printed_page, layer_type, canonical_text,
         has_native_text
       FROM book_pages WHERE book_id = ? AND physical_page = ?
       ORDER BY CASE WHEN layer_type = 'native' AND has_native_text = 1 THEN 0
                     WHEN layer_type = 'ocr' THEN 1 ELSE 2 END`,
    )
    .all(bookId, anchor.physicalPage) as unknown as AnchorBookPageRow[];
  for (const row of rows) {
    if (row.layer_type !== anchor.layerType) continue;
    if (!(row.layer_type === 'ocr' || row.has_native_text === 1)) continue;
    const text = String(row.canonical_text ?? '');
    if (!text) continue;
    const quote = anchor.quote;
    if (
      anchor.startOffset >= 0 &&
      anchor.endOffset > anchor.startOffset &&
      anchor.endOffset <= text.length &&
      text.slice(anchor.startOffset, anchor.endOffset) === quote
    ) {
      return {
        physicalPage: Number(row.physical_page),
        printedPage: String(row.printed_page ?? anchor.printedPage),
        layerType: row.layer_type === 'ocr' ? 'ocr' : 'native',
        startOffset: anchor.startOffset,
        endOffset: anchor.endOffset,
        excerpt: quote.slice(0, 160),
      };
    }
    const locatedAt = text.indexOf(quote);
    if (locatedAt >= 0) {
      return {
        physicalPage: Number(row.physical_page),
        printedPage: String(row.printed_page ?? anchor.printedPage),
        layerType: row.layer_type === 'ocr' ? 'ocr' : 'native',
        startOffset: locatedAt,
        endOffset: locatedAt + quote.length,
        excerpt: quote.slice(0, 160),
      };
    }
  }
  return null;
}

function anchorsForPrerequisite(
  db: DatabaseSync,
  bookId: string,
  prerequisite: CompanionPrerequisiteSummary,
): QuoteAnchor[] {
  if (prerequisite.kind === 'l2') {
    const row = db
      .prepare(
        'SELECT anchors_json FROM knowledge_objects WHERE id = ? AND book_id = ?',
      )
      .get(prerequisite.id, bookId) as { anchors_json: string } | undefined;
    return parseAnchorList(row?.anchors_json);
  }
  const row = db
    .prepare(
      'SELECT anchors_json FROM argument_clusters WHERE id = ? AND book_id = ?',
    )
    .get(prerequisite.id, bookId) as { anchors_json: string } | undefined;
  return parseAnchorList(row?.anchors_json);
}

/**
 * Verifies unlearned prerequisites against live book pages and turns them into
 * server-validated JumpCards. Returns summaries with assigned `[B#]` markers.
 */
export function attachPrerequisiteJumpCards(
  db: DatabaseSync,
  bookId: string,
  prerequisites: readonly CompanionPrerequisiteSummary[],
): {
  readonly summaries: readonly CompanionPrerequisiteSummary[];
  readonly jumpCards: readonly JumpCard[];
} {
  const book = db
    .prepare(
      `SELECT title, allow_outbound_content, import_status
       FROM books WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(bookId) as BookOutboundRow | undefined;
  if (
    !book ||
    Number(book.allow_outbound_content) !== 1 ||
    book.import_status !== 'readable'
  )
    return { summaries: prerequisites, jumpCards: [] };
  const jumpCards: JumpCard[] = [];
  const seen = new Set<string>();
  const summaries = prerequisites.map((prerequisite) => {
    if (prerequisite.state !== 'unlearned') return prerequisite;
    if (jumpCards.length >= MAX_PREREQUISITES) return prerequisite;
    if (seen.has(prerequisite.id)) return prerequisite;
    const anchors = anchorsForPrerequisite(db, bookId, prerequisite);
    let verified: ReturnType<typeof verifiedAnchorForPage> = null;
    let verifiedAnchor: QuoteAnchor | null = null;
    for (const anchor of anchors) {
      verified = verifiedAnchorForPage(db, bookId, anchor);
      if (verified) {
        verifiedAnchor = anchor;
        break;
      }
    }
    if (!verified || !verifiedAnchor) return prerequisite;
    const marker = `[B${jumpCards.length + 1}]`;
    const chapterId = prerequisite.chapterId;
    jumpCards.push({
      id: prerequisite.id,
      marker,
      kind: 'book_chunk',
      bookId,
      bookTitle: book.title,
      chapterId,
      chapterTitle: prerequisite.chapterTitle,
      physicalPage: verified.physicalPage,
      printedPage: verified.printedPage,
      noteId: null,
      excerpt: verified.excerpt,
      targetHashUrl: buildBookReadHashUrl(
        bookId,
        verified.physicalPage,
        undefined,
        {
          startOffset: verified.startOffset,
          endOffset: verified.endOffset,
          layerType: verified.layerType,
        },
      ),
    });
    seen.add(prerequisite.id);
    return { ...prerequisite, marker };
  });
  return { summaries, jumpCards };
}
