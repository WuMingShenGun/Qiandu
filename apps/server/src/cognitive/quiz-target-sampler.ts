import type { DatabaseSync } from 'node:sqlite';
import {
  cosineSimilarity,
  decodeFloat32Vector,
  type BookQaLanguage,
  type CognitiveArchetype,
  type FsrsRating,
  type QuoteAnchor,
  type QuizLens,
  type QuizScope,
} from '@qiandu/shared';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import { getDeletedEdgeKeys } from './graph-corrections-service.ts';
import { visibleL1Sql, visibleL2Sql } from './graph-corrections-sql.ts';
import { sessionError } from './reading-progress-service.ts';

export const QUIZ_EVIDENCE_PACK_MAX_CHARS = 28_000;
const QUIZ_EXCERPT_RADIUS_CHARS = 320;
const QUIZ_RECENT_COOLDOWN_SESSIONS = 3;
const QUIZ_CROSS_CHAPTER_COSINE_MIN = 0.55;
const QUIZ_CROSS_CHAPTER_COSINE_MAX = 0.88;
const QUIZ_MAX_CROSS_CHAPTER_PAIRS = 20;

interface MemoryMultiplierInput {
  readonly vacationPaused: boolean;
  readonly hasReviewItem: boolean;
  readonly lastRating: FsrsRating | null;
  readonly dueAt: string | null;
  readonly postponedUntilAt: string | null;
  readonly nowIso: string;
}

interface TargetWeightInput {
  readonly importance: number;
  readonly memoryMultiplier: number;
  readonly hasQuestionOrDisagreeNote: boolean;
  readonly inRecentCooldown: boolean;
}

interface AllowedChapterSummary {
  readonly chapterId: string;
  readonly chapterIndex: number;
  readonly title: string;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
}

interface QuizCandidateObject {
  readonly objectId: string;
  readonly chapterId: string;
  readonly statement: string;
  readonly importance: number;
  readonly anchors: readonly QuoteAnchor[];
  readonly memoryMultiplier: number;
  readonly noteMultiplier: number;
  readonly cooldownMultiplier: number;
  readonly weight: number;
  readonly isWeakOrQuestion: boolean;
}

interface QuizSourceNoteSummary {
  readonly noteId: string;
  readonly chapterId: string | null;
  readonly physicalPage: number | null;
  readonly category: 'question' | 'disagree';
  readonly quote: string | null;
  readonly body: string;
}

interface QuizCrossChapterLink {
  readonly sourceChapterId: string;
  readonly targetChapterId: string;
  readonly sourceClusterId: string | null;
  readonly targetClusterId: string | null;
  readonly sourceObjectId: string;
  readonly targetObjectId: string;
  readonly sourceStatement: string;
  readonly targetStatement: string;
  readonly edgeType: string;
  readonly cosineScore: number | null;
}

interface QuizEvidenceExcerpt {
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly chapterId: string;
  readonly text: string;
}

interface QuizEvidencePack {
  readonly objects: readonly {
    readonly objectId: string;
    readonly chapterId: string;
    readonly statement: string;
    readonly anchors: readonly QuoteAnchor[];
  }[];
  readonly clusters: readonly {
    readonly clusterId: string;
    readonly chapterId: string;
    readonly claim: string;
    readonly childObjectIds: readonly string[];
  }[];
  readonly crossChapterLinks: readonly QuizCrossChapterLink[];
  readonly sourceNotes: readonly QuizSourceNoteSummary[];
  readonly excerpts: readonly QuizEvidenceExcerpt[];
  readonly totalChars: number;
}

interface QuizSampleSlot {
  readonly itemIndex: number;
  readonly lens: QuizLens;
  readonly targetObjectIds: readonly string[];
  readonly targetClusterIds: readonly string[];
  readonly sourceNoteId: string | null;
  readonly sourceNote: QuizSourceNoteSummary | null;
}

interface SampleQuizTargetsOptions {
  readonly bookId: string;
  readonly scopeKind: QuizScope;
  readonly selectedChapterIds?: readonly string[];
  readonly includeUnread?: boolean;
  readonly lenses: readonly QuizLens[];
  readonly itemCount: number;
  readonly nowIso: string;
  readonly rng?: () => number;
}

interface SampleQuizTargetsResult {
  readonly bookTitle: string;
  readonly qaLanguage: BookQaLanguage;
  readonly cognitiveArchetype: CognitiveArchetype;
  readonly allowAiReadNotes: boolean;
  readonly allowedChapterIds: readonly string[];
  readonly allowedChapters: readonly AllowedChapterSummary[];
  readonly candidates: readonly QuizCandidateObject[];
  readonly items: readonly QuizSampleSlot[];
  readonly evidencePack: QuizEvidencePack;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Mutually exclusive priority (Wave 3 spec §3.3 & §9 #1):
 * postpone/vacation exempt (1.0) > unrated gray node (2.2) > again (5.0)
 * > hard (3.0) > non-exempt overdue (2.5) > regular (1.0).
 */
export function computeQuizMemoryMultiplier(
  input: MemoryMultiplierInput,
): number {
  if (input.vacationPaused) return 1.0;
  const isPostponeExempt =
    input.postponedUntilAt !== null &&
    input.dueAt !== null &&
    input.postponedUntilAt > input.nowIso &&
    input.dueAt > input.nowIso;
  if (isPostponeExempt) return 1.0;
  if (!input.hasReviewItem) return 2.2;
  if (input.lastRating === 'again') return 5.0;
  if (input.lastRating === 'hard') return 3.0;
  if (input.dueAt !== null && input.dueAt <= input.nowIso) return 2.5;
  return 1.0;
}

export function computeQuizTargetWeight(input: TargetWeightInput): number {
  const noteMultiplier = input.hasQuestionOrDisagreeNote ? 4.0 : 1.0;
  const cooldownMultiplier = input.inRecentCooldown ? 0.1 : 1.0;
  return (
    input.importance *
    input.memoryMultiplier *
    noteMultiplier *
    cooldownMultiplier
  );
}

function edgeKey(
  layer: string,
  sourceId: string,
  targetId: string,
  edgeType: string,
): string {
  return `${layer}\0${sourceId}\0${targetId}\0${edgeType}`;
}

function weightedPickWithoutReplacement<T>(
  pool: readonly T[],
  getWeight: (item: T) => number,
  rng: () => number,
): T | null {
  if (pool.length === 0) return null;
  let total = 0;
  for (const item of pool) total += Math.max(0.0001, getWeight(item));
  let threshold = rng() * total;
  for (const item of pool) {
    threshold -= Math.max(0.0001, getWeight(item));
    if (threshold <= 0) return item;
  }
  return pool[pool.length - 1]!;
}

function assertCognitiveBook(db: DatabaseSync, bookId: string) {
  const book = db
    .prepare(
      `SELECT id, title, reading_mode AS readingMode, qa_language AS qaLanguage,
              cognitive_archetype AS cognitiveArchetype
       FROM books WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(bookId) as
    | {
        id: string;
        title: string;
        readingMode: 'cognitive' | 'reflective';
        qaLanguage: BookQaLanguage;
        cognitiveArchetype: CognitiveArchetype | null;
      }
    | undefined;
  if (!book) sessionError(404, 'Book not found.');
  if (book.readingMode !== 'cognitive') {
    sessionError(409, 'Quiz workshop is only available in cognitive mode.');
  }
  return {
    bookId: book.id,
    bookTitle: book.title,
    qaLanguage: book.qaLanguage,
    cognitiveArchetype: book.cognitiveArchetype ?? 'general',
  };
}

function loadPreparedBaseChapters(
  db: DatabaseSync,
  bookId: string,
): AllowedChapterSummary[] {
  const rows = db
    .prepare(
      `SELECT ch.id AS chapterId, ch.chapter_index AS chapterIndex, ch.title,
              ch.start_physical_page AS startPhysicalPage,
              ch.end_physical_page AS endPhysicalPage
       FROM book_chapters ch
       WHERE ch.book_id = ?
         AND ${ACTIVE_CHAPTER_SQL}
         AND EXISTS (
           SELECT 1 FROM knowledge_objects ko
           WHERE ko.book_id = ch.book_id
             AND ko.chapter_id = ch.id
             AND ko.is_orphaned = 0
             AND ko.status != 'disabled'
             AND ${visibleL2Sql('ko')}
         )
       ORDER BY ch.chapter_index ASC`,
    )
    .all(bookId) as unknown as AllowedChapterSummary[];
  return rows.map((row) => ({
    chapterId: String(row.chapterId),
    chapterIndex: Number(row.chapterIndex),
    title: String(row.title),
    startPhysicalPage: Number(row.startPhysicalPage),
    endPhysicalPage: Number(row.endPhysicalPage),
  }));
}

function resolveAllowedChapters(
  db: DatabaseSync,
  bookId: string,
  baseChapters: readonly AllowedChapterSummary[],
  options: Pick<
    SampleQuizTargetsOptions,
    'scopeKind' | 'selectedChapterIds' | 'includeUnread'
  >,
): AllowedChapterSummary[] {
  if (baseChapters.length === 0) {
    sessionError(
      409,
      'Please prepare at least one content chapter before starting a quiz.',
    );
  }
  if (options.scopeKind === 'full_book') {
    return [...baseChapters];
  }
  if (options.scopeKind === 'selected_chapters') {
    const selected = new Set(options.selectedChapterIds ?? []);
    if (selected.size === 0) {
      sessionError(
        422,
        'selected_chapters scope requires at least one chapter ID.',
      );
    }
    const filtered = baseChapters.filter((ch) => selected.has(ch.chapterId));
    if (filtered.length === 0) {
      sessionError(
        422,
        'None of the selected chapters are prepared content chapters.',
      );
    }
    return filtered;
  }
  if (options.scopeKind === 'weak_and_questions' && options.includeUnread) {
    return [...baseChapters];
  }

  // read_chapters (and weak_and_questions with includeUnread=false): strict anti-spoiler fence
  const progress = db
    .prepare(
      `SELECT current_physical_page AS currentPhysicalPage,
              current_chapter_id AS currentChapterId
       FROM reading_progress WHERE book_id = ?`,
    )
    .get(bookId) as
    | { currentPhysicalPage: number; currentChapterId: string | null }
    | undefined;

  const eventChapters = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT chapter_id AS chapterId
           FROM learning_events
           WHERE book_id = ?
             AND chapter_id IS NOT NULL
             AND event_type IN (
               'checkpoint','post_free_recall','post_explain',
               'post_apply','post_reclaim','review','variant'
             )`,
        )
        .all(bookId) as Array<{ chapterId: string }>
    ).map((row) => String(row.chapterId)),
  );

  const currentPage = progress ? Number(progress.currentPhysicalPage) : 0;
  const currentChapterId = progress?.currentChapterId ?? null;

  const read = baseChapters.filter((ch) => {
    if (eventChapters.has(ch.chapterId)) return true;
    if (currentChapterId && ch.chapterId === currentChapterId) return true;
    if (currentPage > 0) {
      if (ch.endPhysicalPage <= currentPage) return true;
      if (
        ch.startPhysicalPage <= currentPage &&
        currentPage <= ch.endPhysicalPage
      ) {
        return true;
      }
    }
    return false;
  });

  if (read.length === 0) {
    return [baseChapters[0]!];
  }
  return read;
}

function loadRecentCooldownObjectIds(
  db: DatabaseSync,
  bookId: string,
): Set<string> {
  const recentSessions = db
    .prepare(
      `SELECT id FROM quiz_sessions
       WHERE book_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(bookId, QUIZ_RECENT_COOLDOWN_SESSIONS) as Array<{ id: string }>;
  const ids = new Set<string>();
  if (recentSessions.length === 0) return ids;
  const placeholders = recentSessions.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT target_object_ids_json AS targetObjectIdsJson
       FROM quiz_items
       WHERE book_id = ? AND quiz_session_id IN (${placeholders})`,
    )
    .all(bookId, ...recentSessions.map((s) => s.id)) as Array<{
    targetObjectIdsJson: string;
  }>;
  for (const row of rows) {
    for (const id of parseJson<string[]>(row.targetObjectIdsJson, [])) {
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return ids;
}

function loadAllowedNotes(
  db: DatabaseSync,
  bookId: string,
  allowedChapters: readonly AllowedChapterSummary[],
): QuizSourceNoteSummary[] {
  const chapterIds = allowedChapters.map((c) => c.chapterId);
  if (chapterIds.length === 0) return [];
  const placeholders = chapterIds.map(() => '?').join(',');
  const allowedChapterSet = new Set(chapterIds);
  const rows = db
    .prepare(
      `SELECT id, chapter_id AS chapterId, physical_page AS physicalPage,
              category, quote, body
       FROM notes
       WHERE book_id = ?
         AND deleted_at IS NULL
         AND category IN ('question', 'disagree')
         AND (
           chapter_id IN (${placeholders})
           OR physical_page IS NOT NULL
         )
       ORDER BY updated_at DESC, rowid DESC`,
    )
    .all(bookId, ...chapterIds) as unknown as Array<{
    id: string;
    chapterId: string | null;
    physicalPage: number | null;
    category: 'question' | 'disagree';
    quote: string | null;
    body: string;
  }>;
  const result: QuizSourceNoteSummary[] = [];
  for (const row of rows) {
    let resolvedChapterId = row.chapterId;
    if (resolvedChapterId && !allowedChapterSet.has(resolvedChapterId)) {
      continue;
    }
    if (row.physicalPage !== null) {
      const matchedChapter = allowedChapters.find(
        (ch) =>
          row.physicalPage! >= ch.startPhysicalPage &&
          row.physicalPage! <= ch.endPhysicalPage,
      );
      if (!matchedChapter) continue;
      resolvedChapterId = matchedChapter.chapterId;
    } else if (!resolvedChapterId) {
      continue;
    }
    result.push({
      noteId: row.id,
      chapterId: resolvedChapterId,
      physicalPage: row.physicalPage,
      category: row.category,
      quote: row.quote,
      body: row.body,
    });
  }
  return result;
}

function findCrossChapterLinks(
  db: DatabaseSync,
  bookId: string,
  allowedChapterIds: readonly string[],
  candidates: readonly QuizCandidateObject[],
  clustersById: ReadonlyMap<
    string,
    {
      readonly clusterId: string;
      readonly chapterId: string;
      readonly childObjectIds: readonly string[];
    }
  >,
): QuizCrossChapterLink[] {
  if (allowedChapterIds.length < 2) return [];
  const allowedSet = new Set(allowedChapterIds);
  const candidateById = new Map(candidates.map((c) => [c.objectId, c]));
  const candidatesByChapter = new Map<string, QuizCandidateObject[]>();
  for (const c of candidates) {
    const list = candidatesByChapter.get(c.chapterId) ?? [];
    list.push(c);
    candidatesByChapter.set(c.chapterId, list);
  }
  for (const list of candidatesByChapter.values()) {
    list.sort((a, b) => b.weight - a.weight);
  }

  const deletedEdges = getDeletedEdgeKeys(db, bookId);
  const links: QuizCrossChapterLink[] = [];
  const seenPairs = new Set<string>();

  const l1Edges = db
    .prepare(
      `SELECT source_id AS sourceId, target_id AS targetId, edge_type AS edgeType
       FROM knowledge_edges
       WHERE book_id = ? AND layer = 'l1'`,
    )
    .all(bookId) as Array<{
    sourceId: string;
    targetId: string;
    edgeType: string;
  }>;

  for (const edge of l1Edges) {
    if (
      deletedEdges.has(
        edgeKey('l1', edge.sourceId, edge.targetId, edge.edgeType),
      )
    ) {
      continue;
    }
    const sourceCluster = clustersById.get(edge.sourceId);
    const targetCluster = clustersById.get(edge.targetId);
    if (!sourceCluster || !targetCluster) continue;
    if (
      !allowedSet.has(sourceCluster.chapterId) ||
      !allowedSet.has(targetCluster.chapterId) ||
      sourceCluster.chapterId === targetCluster.chapterId
    ) {
      continue;
    }
    const sourceObj =
      sourceCluster.childObjectIds
        .map((id) => candidateById.get(id))
        .find((obj): obj is QuizCandidateObject => obj !== undefined) ??
      candidatesByChapter.get(sourceCluster.chapterId)?.[0];
    const targetObj =
      targetCluster.childObjectIds
        .map((id) => candidateById.get(id))
        .find((obj): obj is QuizCandidateObject => obj !== undefined) ??
      candidatesByChapter.get(targetCluster.chapterId)?.[0];
    if (!sourceObj || !targetObj) continue;
    const pairKey = [sourceObj.objectId, targetObj.objectId].sort().join('\0');
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    links.push({
      sourceChapterId: sourceCluster.chapterId,
      targetChapterId: targetCluster.chapterId,
      sourceClusterId: sourceCluster.clusterId,
      targetClusterId: targetCluster.clusterId,
      sourceObjectId: sourceObj.objectId,
      targetObjectId: targetObj.objectId,
      sourceStatement: sourceObj.statement,
      targetStatement: targetObj.statement,
      edgeType: edge.edgeType,
      cosineScore: null,
    });
    if (links.length >= QUIZ_MAX_CROSS_CHAPTER_PAIRS) return links;
  }

  // Fallback: chunk embedding cosine similarity in [0.55, 0.88] within allowedChapterIds
  const placeholders = allowedChapterIds.map(() => '?').join(',');
  const embedRows = db
    .prepare(
      `SELECT c.id AS chunkId, c.chapter_id AS chapterId,
              e.config_fingerprint AS fingerprint, e.dimensions, e.vector
       FROM chunk_embeddings e
       JOIN book_chunks c ON c.id = e.chunk_id AND c.book_id = e.book_id
       WHERE e.book_id = ?
         AND c.chapter_id IN (${placeholders})
       ORDER BY e.chunk_id ASC
       LIMIT 160`,
    )
    .all(bookId, ...allowedChapterIds) as unknown as Array<{
    chunkId: string;
    chapterId: string;
    fingerprint: string;
    dimensions: number;
    vector: Uint8Array;
  }>;

  const decoded = embedRows
    .map((row) => ({
      chapterId: row.chapterId,
      fingerprint: row.fingerprint,
      dimensions: row.dimensions,
      vector: decodeFloat32Vector(row.vector),
    }))
    .filter(
      (entry) =>
        entry.vector.length === entry.dimensions &&
        entry.vector.every(Number.isFinite),
    );

  const scoredPairs: QuizCrossChapterLink[] = [];
  for (let i = 0; i < decoded.length; i++) {
    const a = decoded[i]!;
    for (let j = i + 1; j < decoded.length; j++) {
      const b = decoded[j]!;
      if (a.chapterId === b.chapterId) continue;
      if (a.fingerprint !== b.fingerprint || a.dimensions !== b.dimensions) {
        continue;
      }
      const score = cosineSimilarity(a.vector, b.vector);
      if (
        score < QUIZ_CROSS_CHAPTER_COSINE_MIN ||
        score > QUIZ_CROSS_CHAPTER_COSINE_MAX
      ) {
        continue;
      }
      const sourceObj = candidatesByChapter.get(a.chapterId)?.[0];
      const targetObj = candidatesByChapter.get(b.chapterId)?.[0];
      if (!sourceObj || !targetObj) continue;
      const pairKey = [sourceObj.objectId, targetObj.objectId]
        .sort()
        .join('\0');
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      scoredPairs.push({
        sourceChapterId: a.chapterId,
        targetChapterId: b.chapterId,
        sourceClusterId: null,
        targetClusterId: null,
        sourceObjectId: sourceObj.objectId,
        targetObjectId: targetObj.objectId,
        sourceStatement: sourceObj.statement,
        targetStatement: targetObj.statement,
        edgeType: 'embedding_similarity',
        cosineScore: score,
      });
    }
  }
  scoredPairs.sort((a, b) => (b.cosineScore ?? 0) - (a.cosineScore ?? 0));
  for (const pair of scoredPairs) {
    links.push(pair);
    if (links.length >= QUIZ_MAX_CROSS_CHAPTER_PAIRS) break;
  }
  return links;
}

function buildMinimalEvidencePack(
  db: DatabaseSync,
  bookId: string,
  allowedChapters: readonly AllowedChapterSummary[],
  selectedObjects: readonly QuizCandidateObject[],
  selectedClusters: readonly {
    readonly clusterId: string;
    readonly chapterId: string;
    readonly claim: string;
    readonly childObjectIds: readonly string[];
  }[],
  selectedLinks: readonly QuizCrossChapterLink[],
  selectedNotes: readonly QuizSourceNoteSummary[],
): QuizEvidencePack {
  const allowedChapterSet = new Set(allowedChapters.map((c) => c.chapterId));
  const chapterByPage = (physicalPage: number) =>
    allowedChapters.find(
      (ch) =>
        physicalPage >= ch.startPhysicalPage &&
        physicalPage <= ch.endPhysicalPage,
    );

  const objectEntries = selectedObjects.map((obj) => ({
    objectId: obj.objectId,
    chapterId: obj.chapterId,
    statement: obj.statement,
    anchors: obj.anchors.filter((anchor) => {
      const ch = chapterByPage(anchor.physicalPage);
      return ch !== undefined && allowedChapterSet.has(ch.chapterId);
    }),
  }));

  const clusterEntries = selectedClusters.filter((cl) =>
    allowedChapterSet.has(cl.chapterId),
  );

  // Gather anchor-neighborhood excerpts strictly within allowedChapters
  const pageRanges = new Map<
    number,
    { start: number; end: number; chapterId: string }
  >();
  for (const obj of objectEntries) {
    for (const anchor of obj.anchors) {
      const ch = chapterByPage(anchor.physicalPage);
      if (!ch) continue;
      const start = Math.max(0, anchor.startOffset - QUIZ_EXCERPT_RADIUS_CHARS);
      const end = anchor.endOffset + QUIZ_EXCERPT_RADIUS_CHARS;
      const existing = pageRanges.get(anchor.physicalPage);
      if (!existing) {
        pageRanges.set(anchor.physicalPage, {
          start,
          end,
          chapterId: ch.chapterId,
        });
      } else {
        existing.start = Math.min(existing.start, start);
        existing.end = Math.max(existing.end, end);
      }
    }
  }

  let totalChars =
    JSON.stringify(objectEntries).length +
    JSON.stringify(clusterEntries).length +
    JSON.stringify(selectedLinks).length +
    JSON.stringify(selectedNotes).length;

  const excerpts: QuizEvidenceExcerpt[] = [];
  const loadPage = db.prepare(
    `SELECT printed_page AS printedPage, canonical_text AS canonicalText
     FROM book_pages
     WHERE book_id = ? AND physical_page = ?
     ORDER BY CASE WHEN layer_type = 'native' AND has_native_text = 1 THEN 0 ELSE 1 END
     LIMIT 1`,
  );

  const sortedPages = [...pageRanges.entries()].sort(([a], [b]) => a - b);
  for (const [physicalPage, range] of sortedPages) {
    if (totalChars >= QUIZ_EVIDENCE_PACK_MAX_CHARS) break;
    const pageRow = loadPage.get(bookId, physicalPage) as
      { printedPage: string; canonicalText: string } | undefined;
    if (!pageRow || !pageRow.canonicalText) continue;
    const maxExcerpt = Math.max(
      0,
      Math.min(
        pageRow.canonicalText.length,
        QUIZ_EVIDENCE_PACK_MAX_CHARS - totalChars,
      ),
    );
    if (maxExcerpt < 40) break;
    const sliceStart = Math.max(
      0,
      Math.min(range.start, pageRow.canonicalText.length),
    );
    const sliceEnd = Math.min(
      pageRow.canonicalText.length,
      Math.max(range.end, sliceStart + 200),
      sliceStart + maxExcerpt,
    );
    const text = pageRow.canonicalText.slice(sliceStart, sliceEnd).trim();
    if (!text) continue;
    excerpts.push({
      physicalPage,
      printedPage: pageRow.printedPage,
      chapterId: range.chapterId,
      text,
    });
    totalChars += text.length;
  }

  return {
    objects: objectEntries,
    clusters: clusterEntries,
    crossChapterLinks: selectedLinks,
    sourceNotes: selectedNotes,
    excerpts,
    totalChars,
  };
}

export function sampleQuizTargets(
  db: DatabaseSync,
  options: SampleQuizTargetsOptions,
): SampleQuizTargetsResult {
  if (
    !Number.isInteger(options.itemCount) ||
    options.itemCount < 1 ||
    options.itemCount > 15
  ) {
    sessionError(400, 'itemCount must be an integer between 1 and 15.');
  }
  if (options.lenses.length === 0) {
    sessionError(400, 'At least one quiz lens must be selected.');
  }
  const rng = options.rng ?? Math.random;
  const book = assertCognitiveBook(db, options.bookId);

  const settingsRow = db
    .prepare(
      `SELECT allow_ai_read_notes AS allowAiReadNotes,
              vacation_paused_at AS vacationPausedAt
       FROM runtime_settings WHERE id = 1`,
    )
    .get() as
    { allowAiReadNotes: number; vacationPausedAt: string | null } | undefined;
  const allowAiReadNotes = settingsRow?.allowAiReadNotes === 1;
  const vacationPaused =
    settingsRow?.vacationPausedAt !== null &&
    settingsRow?.vacationPausedAt !== undefined;

  const baseChapters = loadPreparedBaseChapters(db, options.bookId);
  const allowedChapters = resolveAllowedChapters(
    db,
    options.bookId,
    baseChapters,
    options,
  );
  const allowedChapterIds = allowedChapters.map((c) => c.chapterId);
  const placeholders = allowedChapterIds.map(() => '?').join(',');

  // Privacy gate: when allow_ai_read_notes = 0, NEVER query notes table.
  const allowedNotes = allowAiReadNotes
    ? loadAllowedNotes(db, options.bookId, allowedChapters)
    : [];
  const notePages = new Set<number>();
  for (const note of allowedNotes) {
    if (note.physicalPage !== null) notePages.add(note.physicalPage);
  }

  const cooldownIds = loadRecentCooldownObjectIds(db, options.bookId);

  const rawObjects = db
    .prepare(
      `SELECT ko.id AS objectId, ko.chapter_id AS chapterId, ko.statement,
              ko.importance, ko.anchors_json AS anchorsJson,
              ri.id AS reviewItemId, ri.last_rating AS lastRating,
              ri.due_at AS dueAt, ri.postponed_until_at AS postponedUntilAt
       FROM knowledge_objects ko
       LEFT JOIN review_items ri
         ON ri.book_id = ko.book_id AND ri.knowledge_object_id = ko.id
       WHERE ko.book_id = ?
         AND ko.chapter_id IN (${placeholders})
         AND ko.is_orphaned = 0
         AND ko.status != 'disabled'
         AND ${visibleL2Sql('ko')}
       ORDER BY ko.chapter_id ASC, ko.chapter_seq ASC, ko.id ASC`,
    )
    .all(options.bookId, ...allowedChapterIds) as unknown as Array<{
    objectId: string;
    chapterId: string;
    statement: string;
    importance: number;
    anchorsJson: string;
    reviewItemId: string | null;
    lastRating: FsrsRating | null;
    dueAt: string | null;
    postponedUntilAt: string | null;
  }>;

  const candidates: QuizCandidateObject[] = rawObjects.map((row) => {
    const anchors = parseJson<QuoteAnchor[]>(row.anchorsJson, []);
    const hasQuestionOrDisagreeNote =
      allowAiReadNotes &&
      anchors.some((anchor) => notePages.has(anchor.physicalPage));
    const memoryMultiplier = computeQuizMemoryMultiplier({
      vacationPaused,
      hasReviewItem: row.reviewItemId !== null,
      lastRating: row.lastRating,
      dueAt: row.dueAt,
      postponedUntilAt: row.postponedUntilAt,
      nowIso: options.nowIso,
    });
    const inRecentCooldown = cooldownIds.has(row.objectId);
    const noteMultiplier = hasQuestionOrDisagreeNote ? 4.0 : 1.0;
    const cooldownMultiplier = inRecentCooldown ? 0.1 : 1.0;
    const weight = computeQuizTargetWeight({
      importance: Number(row.importance),
      memoryMultiplier,
      hasQuestionOrDisagreeNote,
      inRecentCooldown,
    });
    const isExempt =
      vacationPaused ||
      (row.postponedUntilAt !== null &&
        row.dueAt !== null &&
        row.postponedUntilAt > options.nowIso &&
        row.dueAt > options.nowIso);
    const isWeakOrQuestion =
      hasQuestionOrDisagreeNote ||
      (!isExempt &&
        (row.lastRating === 'again' ||
          row.lastRating === 'hard' ||
          (row.dueAt !== null && row.dueAt <= options.nowIso)));

    return {
      objectId: row.objectId,
      chapterId: row.chapterId,
      statement: row.statement,
      importance: Number(row.importance),
      anchors,
      memoryMultiplier,
      noteMultiplier,
      cooldownMultiplier,
      weight,
      isWeakOrQuestion,
    };
  });

  if (candidates.length === 0) {
    sessionError(409, 'No eligible knowledge objects found in allowed scope.');
  }

  // Load visible clusters strictly within allowedChapterIds
  const rawClusters = db
    .prepare(
      `SELECT ac.id AS clusterId, ac.chapter_id AS chapterId, ac.claim,
              ac.child_object_ids_json AS childObjectIdsJson
       FROM argument_clusters ac
       WHERE ac.book_id = ?
         AND ac.chapter_id IN (${placeholders})
         AND ac.is_orphaned = 0
         AND ${visibleL1Sql('ac')}`,
    )
    .all(options.bookId, ...allowedChapterIds) as unknown as Array<{
    clusterId: string;
    chapterId: string;
    claim: string;
    childObjectIdsJson: string;
  }>;

  const clusters = rawClusters.map((row) => ({
    clusterId: row.clusterId,
    chapterId: row.chapterId,
    claim: row.claim,
    childObjectIds: parseJson<string[]>(row.childObjectIdsJson, []),
  }));
  const clustersById = new Map(clusters.map((c) => [c.clusterId, c]));
  const clustersByObjectId = new Map<string, string[]>();
  for (const cl of clusters) {
    for (const childId of cl.childObjectIds) {
      const list = clustersByObjectId.get(childId) ?? [];
      list.push(cl.clusterId);
      clustersByObjectId.set(childId, list);
    }
  }

  const crossChapterLinks = findCrossChapterLinks(
    db,
    options.bookId,
    allowedChapterIds,
    candidates,
    clustersById,
  );

  // Sample without replacement; weak_and_questions prioritizes weak/question objects first.
  const remainingPrimary = [...candidates];
  const remainingWeak = candidates.filter((c) => c.isWeakOrQuestion);
  const usedNoteIds = new Set<string>();
  const usedLinkKeys = new Set<string>();
  const chosenClusterIds = new Set<string>();
  const chosenObjectsById = new Map<string, QuizCandidateObject>();
  const chosenNotes: QuizSourceNoteSummary[] = [];
  const chosenLinks: QuizCrossChapterLink[] = [];
  const items: QuizSampleSlot[] = [];

  const candidateById = new Map(candidates.map((c) => [c.objectId, c]));

  const markPicked = (objectId: string) => {
    const obj = candidateById.get(objectId);
    if (obj) chosenObjectsById.set(objectId, obj);
    const pIdx = remainingPrimary.findIndex((c) => c.objectId === objectId);
    if (pIdx >= 0) remainingPrimary.splice(pIdx, 1);
    const wIdx = remainingWeak.findIndex((c) => c.objectId === objectId);
    if (wIdx >= 0) remainingWeak.splice(wIdx, 1);
  };

  const pickSingleObject = (): QuizCandidateObject => {
    if (
      options.scopeKind === 'weak_and_questions' &&
      remainingWeak.length > 0
    ) {
      const picked = weightedPickWithoutReplacement(
        remainingWeak,
        (item) => item.weight,
        rng,
      );
      if (picked) {
        markPicked(picked.objectId);
        return picked;
      }
    }
    if (remainingPrimary.length > 0) {
      const picked = weightedPickWithoutReplacement(
        remainingPrimary,
        (item) => item.weight,
        rng,
      )!;
      markPicked(picked.objectId);
      return picked;
    }
    // If itemCount exceeds total distinct objects, recycle deterministically
    return weightedPickWithoutReplacement(
      candidates,
      (item) => item.weight,
      rng,
    )!;
  };

  for (let itemIndex = 0; itemIndex < options.itemCount; itemIndex++) {
    let lens = options.lenses[itemIndex % options.lenses.length]!;
    let targetObjectIds: string[] = [];
    let targetClusterIds: string[] = [];
    let sourceNote: QuizSourceNoteSummary | null = null;

    if (lens === 'personal_clash') {
      const note = allowedNotes.find((n) => !usedNoteIds.has(n.noteId)) ?? null;
      if (!allowAiReadNotes || !note) {
        lens = 'boundary_failure';
      } else {
        sourceNote = note;
        usedNoteIds.add(note.noteId);
        chosenNotes.push(note);
        const matchingObj = candidates.find(
          (c) =>
            (note.physicalPage !== null &&
              c.anchors.some((a) => a.physicalPage === note.physicalPage)) ||
            (note.chapterId !== null && c.chapterId === note.chapterId),
        );
        const chosen = matchingObj ?? pickSingleObject();
        targetObjectIds = [chosen.objectId];
        markPicked(chosen.objectId);
      }
    }

    if (lens === 'cross_chapter_bridge') {
      if (allowedChapterIds.length < 2) {
        lens = 'core_skeleton';
      } else {
        const availableLink = crossChapterLinks.find((link) => {
          const key = `${link.sourceObjectId}\0${link.targetObjectId}`;
          return !usedLinkKeys.has(key);
        });
        if (availableLink) {
          usedLinkKeys.add(
            `${availableLink.sourceObjectId}\0${availableLink.targetObjectId}`,
          );
          chosenLinks.push(availableLink);
          targetObjectIds = [
            availableLink.sourceObjectId,
            availableLink.targetObjectId,
          ];
          if (availableLink.sourceClusterId) {
            targetClusterIds.push(availableLink.sourceClusterId);
            chosenClusterIds.add(availableLink.sourceClusterId);
          }
          if (availableLink.targetClusterId) {
            targetClusterIds.push(availableLink.targetClusterId);
            chosenClusterIds.add(availableLink.targetClusterId);
          }
          for (const oid of targetObjectIds) markPicked(oid);
        } else {
          // Pair two candidates from different chapters inside allowedChapterIds
          const first = pickSingleObject();
          const second =
            candidates.find((c) => c.chapterId !== first.chapterId) ?? null;
          if (!second) {
            lens = 'core_skeleton';
            targetObjectIds = [first.objectId];
            markPicked(first.objectId);
          } else {
            targetObjectIds = [first.objectId, second.objectId];
            markPicked(first.objectId);
            markPicked(second.objectId);
          }
        }
      }
    }

    if (targetObjectIds.length === 0) {
      const picked = pickSingleObject();
      targetObjectIds = [picked.objectId];
      markPicked(picked.objectId);
    }

    if (targetClusterIds.length === 0) {
      const linked = new Set<string>();
      for (const oid of targetObjectIds) {
        for (const clId of clustersByObjectId.get(oid) ?? []) {
          linked.add(clId);
          chosenClusterIds.add(clId);
        }
      }
      targetClusterIds = [...linked];
    }

    items.push({
      itemIndex,
      lens,
      targetObjectIds,
      targetClusterIds,
      sourceNoteId: sourceNote?.noteId ?? null,
      sourceNote,
    });
  }

  const evidencePack = buildMinimalEvidencePack(
    db,
    options.bookId,
    allowedChapters,
    [...chosenObjectsById.values()],
    [...chosenClusterIds]
      .map((id) => clustersById.get(id))
      .filter((cl): cl is NonNullable<typeof cl> => cl !== undefined),
    chosenLinks,
    chosenNotes,
  );

  return {
    bookTitle: book.bookTitle,
    qaLanguage: book.qaLanguage,
    cognitiveArchetype: book.cognitiveArchetype,
    allowAiReadNotes,
    allowedChapterIds,
    allowedChapters,
    candidates,
    items,
    evidencePack,
  };
}
