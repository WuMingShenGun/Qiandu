import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  type BookQaLanguage,
  type BookSynthesesListResponse,
  type BookSynthesisRecord,
  type BookSynthesisStreamEvent,
  type CompleteBookSynthesisRequest,
  type CompleteBookSynthesisResponse,
  type CreateBookSynthesisRequest,
  type GatewayStreamEvent,
  type GradeBookSynthesisRequest,
  type SynthesisAnchor,
  type SynthesisScopeKind,
  type SynthesisScopeSummary,
  type SynthesisSkeletonNode,
  type SynthesisStatus,
  type SynthesisTensionQuestion,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ModelServiceError } from '../models/errors.ts';
import { serializeTakeawayJson } from './book-takeaways-service.ts';
import { extractCanonicalTerms } from './canonical-terms.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import { createCognitiveSettingsService } from './cognitive-settings.ts';
import { getDeletedEdgeKeys } from './graph-corrections-service.ts';
import { visibleL1Sql } from './graph-corrections-sql.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { activeBook, sessionError } from './reading-progress-service.ts';
import {
  buildBookSynthesisGradePrompt,
  buildBookSynthesisInitPrompt,
  parseBookSynthesisGradeOutput,
  parseBookSynthesisInitOutput,
  SYNTHESIS_VERDICT_FENCE,
} from './wave3-prompts.ts';

const MANUAL_UNLOCK_READ_RATIO = 0.8;
const VERDICT_FENCE_MARKER = `\`\`\`${SYNTHESIS_VERDICT_FENCE}`;
const SYNTHESIS_FINALIZING_STATUS = '正在整理统合点评与收获卡片…';

interface ChapterRow {
  readonly id: string;
  readonly chapterIndex: number;
  readonly title: string;
  readonly level: number;
  readonly sectionKind: string;
  readonly prepEnabled: number;
  readonly preparedAt: string | null;
  readonly hasActiveCluster: number;
  readonly hasConfirmedPost: number;
  readonly totalCheckpoints: number;
  readonly doneCheckpoints: number;
}

interface ScopeDef {
  readonly scopeKind: SynthesisScopeKind;
  readonly partChapterId: string | null;
  readonly title: string;
  readonly chapters: readonly ChapterRow[];
}

interface SynthesisSkeletonEnvelope {
  readonly overviewPremise: string;
  readonly skeletonNodes: readonly SynthesisSkeletonNode[];
  readonly bridgePass: boolean | null;
  readonly distilledTakeawayTitle: string | null;
  readonly distilledTakeawayBody: string | null;
  readonly evidenceAnchors: readonly SynthesisAnchor[];
}

interface SynthesisDbRow {
  readonly id: string;
  readonly book_id: string;
  readonly scope_kind: SynthesisScopeKind;
  readonly part_chapter_id: string | null;
  readonly skeleton_json: string;
  readonly bridge_attempt_text: string | null;
  readonly bridge_feedback_md: string | null;
  readonly bridge_thought: string | null;
  readonly tension_items_json: string;
  readonly saved_note_id: string | null;
  readonly status: SynthesisStatus;
  readonly created_at: string;
  readonly updated_at: string;
  readonly part_title: string | null;
}

interface ClusterScopeRow {
  readonly clusterId: string;
  readonly chapterId: string;
  readonly chapterTitle: string;
  readonly claim: string;
  readonly importance: number;
  readonly anchorsJson: string;
}

function parseAnchors(raw: string): SynthesisAnchor[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const result: SynthesisAnchor[] = [];
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as { physicalPage?: unknown }).physicalPage ===
          'number' &&
        typeof (entry as { quote?: unknown }).quote === 'string'
      ) {
        const physicalPage = (entry as { physicalPage: number }).physicalPage;
        const quote = (entry as { quote: string }).quote;
        if (
          Number.isSafeInteger(physicalPage) &&
          physicalPage >= 1 &&
          quote.trim().length > 0
        ) {
          result.push({ physicalPage, quote });
        }
      }
    }
    return result;
  } catch {
    return [];
  }
}

function parseEnvelope(raw: string): SynthesisSkeletonEnvelope {
  try {
    const parsed = JSON.parse(raw) as Partial<SynthesisSkeletonEnvelope>;
    return {
      overviewPremise:
        typeof parsed.overviewPremise === 'string'
          ? parsed.overviewPremise
          : '',
      skeletonNodes: Array.isArray(parsed.skeletonNodes)
        ? parsed.skeletonNodes
        : [],
      bridgePass:
        typeof parsed.bridgePass === 'boolean' ? parsed.bridgePass : null,
      distilledTakeawayTitle:
        typeof parsed.distilledTakeawayTitle === 'string'
          ? parsed.distilledTakeawayTitle
          : null,
      distilledTakeawayBody:
        typeof parsed.distilledTakeawayBody === 'string'
          ? parsed.distilledTakeawayBody
          : null,
      evidenceAnchors: Array.isArray(parsed.evidenceAnchors)
        ? parsed.evidenceAnchors
        : [],
    };
  } catch {
    return {
      overviewPremise: '',
      skeletonNodes: [],
      bridgePass: null,
      distilledTakeawayTitle: null,
      distilledTakeawayBody: null,
      evidenceAnchors: [],
    };
  }
}

function parseTensionItems(raw: string): SynthesisTensionQuestion[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SynthesisTensionQuestion[]) : [];
  } catch {
    return [];
  }
}

function toRecord(row: SynthesisDbRow): BookSynthesisRecord {
  const env = parseEnvelope(row.skeleton_json);
  return {
    id: row.id,
    bookId: row.book_id,
    scopeKind: row.scope_kind,
    partChapterId: row.part_chapter_id,
    title:
      row.scope_kind === 'book'
        ? '全书收官统合'
        : (row.part_title ?? '分部统合'),
    overviewPremise: env.overviewPremise,
    skeletonNodes: env.skeletonNodes,
    bridgeAttemptText: row.bridge_attempt_text,
    bridgePass: env.bridgePass,
    bridgeFeedbackMd: row.bridge_feedback_md,
    bridgeThought: row.bridge_thought,
    tensionQuestions: parseTensionItems(row.tension_items_json),
    distilledTakeawayTitle: env.distilledTakeawayTitle,
    distilledTakeawayBody: env.distilledTakeawayBody,
    evidenceAnchors: env.evidenceAnchors,
    savedNoteId: row.saved_note_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function loadBookScopeData(db: DatabaseSync, bookId: string) {
  activeBook(db, bookId);
  const book = db
    .prepare(
      `SELECT id, title, reading_mode, qa_language
       FROM books WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(bookId) as
    | {
        id: string;
        title: string;
        reading_mode: string;
        qa_language: BookQaLanguage;
      }
    | undefined;
  if (!book) sessionError(404, 'Book not found.');
  const chapters = db
    .prepare(
      `SELECT
         ch.id,
         ch.chapter_index AS chapterIndex,
         ch.title,
         ch.level,
         ch.section_kind AS sectionKind,
         ch.prep_enabled AS prepEnabled,
         cps.prepared_at AS preparedAt,
         EXISTS (
           SELECT 1 FROM argument_clusters ac
           WHERE ac.book_id = ch.book_id
             AND ac.chapter_id = ch.id
             AND ac.is_orphaned = 0
             AND ac.stale = 0
             AND ${visibleL1Sql('ac')}
         ) AS hasActiveCluster,
         EXISTS (
           SELECT 1 FROM learning_events le
           WHERE le.book_id = ch.book_id
             AND le.chapter_id = ch.id
             AND le.event_type IN ('post_free_recall', 'post_explain', 'post_apply', 'post_reclaim')
             AND le.confirmed_at IS NOT NULL
         ) AS hasConfirmedPost,
         (
           SELECT COUNT(*) FROM questions q
           WHERE q.book_id = ch.book_id
             AND q.chapter_id = ch.id
             AND q.question_type IN ('cluster_checkpoint', 'single_checkpoint')
             AND q.qc_status = 'passed'
         ) AS totalCheckpoints,
         (
           SELECT COUNT(DISTINCT le.question_id) FROM learning_events le
           WHERE le.book_id = ch.book_id
             AND le.chapter_id = ch.id
             AND le.event_type = 'checkpoint'
             AND le.confirmed_at IS NOT NULL
             AND le.answer_mode NOT IN ('draft', 'skipped')
             AND le.question_id IS NOT NULL
         ) AS doneCheckpoints
       FROM book_chapters ch
       LEFT JOIN chapter_prep_states cps
         ON cps.book_id = ch.book_id AND cps.chapter_id = ch.id
       WHERE ch.book_id = ?
       ORDER BY ch.chapter_index ASC`,
    )
    .all(bookId) as unknown as ChapterRow[];

  const scopes: ScopeDef[] = [];
  const partScopes: ScopeDef[] = [];
  const partDividerIds = new Set<string>();

  // Detect level=1 parts that enclose at least one level>=2 enabled content chapter.
  for (let i = 0; i < chapters.length; i += 1) {
    const ch = chapters[i]!;
    if (ch.level !== 1) continue;
    const partChildren: ChapterRow[] = [];
    for (let j = i + 1; j < chapters.length; j += 1) {
      const next = chapters[j]!;
      if (next.level === 1) break;
      if (next.sectionKind === 'content' && next.prepEnabled === 1) {
        partChildren.push(next);
      }
    }
    if (partChildren.length > 0) {
      partDividerIds.add(ch.id);
      partScopes.push({
        scopeKind: 'part',
        partChapterId: ch.id,
        title: ch.title,
        chapters: partChildren,
      });
    }
  }

  const enabledContent = chapters.filter(
    (ch) =>
      ch.sectionKind === 'content' &&
      ch.prepEnabled === 1 &&
      !partDividerIds.has(ch.id),
  );
  scopes.push({
    scopeKind: 'book',
    partChapterId: null,
    title: '全书收官统合',
    chapters: enabledContent,
  });
  scopes.push(...partScopes);

  return { book, scopes };
}

function summarizeScope(
  scope: ScopeDef,
  syntheses: readonly BookSynthesisRecord[],
): SynthesisScopeSummary {
  const totalChapterCount = scope.chapters.length;
  const preparedChapterCount = scope.chapters.filter(
    (ch) => Boolean(ch.preparedAt) || ch.hasActiveCluster === 1,
  ).length;
  const completedChapterCount = scope.chapters.filter(
    (ch) =>
      ch.hasConfirmedPost === 1 ||
      (ch.totalCheckpoints > 0 && ch.doneCheckpoints >= ch.totalCheckpoints),
  ).length;
  const readRatio =
    totalChapterCount > 0 ? completedChapterCount / totalChapterCount : 0;
  const allPrepared =
    totalChapterCount > 0 && preparedChapterCount === totalChapterCount;
  const allCompleted =
    totalChapterCount > 0 && completedChapterCount === totalChapterCount;
  const canStartManually =
    allPrepared && readRatio >= MANUAL_UNLOCK_READ_RATIO && !allCompleted;
  const unlocked = allCompleted;

  const matching = syntheses.filter(
    (syn) =>
      syn.scopeKind === scope.scopeKind &&
      syn.partChapterId === scope.partChapterId,
  );
  const active = matching.find((syn) => syn.status === 'active') ?? null;
  const completed = matching.find((syn) => syn.status === 'completed') ?? null;

  return {
    scopeKind: scope.scopeKind,
    partChapterId: scope.partChapterId,
    title: scope.title,
    unlocked,
    allCompleted,
    canStartManually,
    completedChapterCount,
    preparedChapterCount,
    totalChapterCount,
    readRatio,
    activeSynthesisId: active?.id ?? null,
    completedSynthesisId: completed?.id ?? null,
  };
}

function createFenceFilter(marker: string) {
  let buffer = '';
  let insideFence = false;
  return {
    push(chunk: string): { text: string; enteredFinalizing: boolean } {
      if (insideFence) return { text: '', enteredFinalizing: false };
      buffer += chunk;
      const lowerBuffer = buffer.toLowerCase();
      const lowerMarker = marker.toLowerCase();
      const idx = lowerBuffer.indexOf(lowerMarker);
      if (idx >= 0) {
        const text = buffer.slice(0, idx);
        buffer = '';
        insideFence = true;
        return { text, enteredFinalizing: true };
      }
      // Keep a trailing tail long enough to catch split fence markers.
      const keep = Math.min(buffer.length, marker.length - 1);
      const emitLen = buffer.length - keep;
      if (emitLen <= 0) return { text: '', enteredFinalizing: false };
      const text = buffer.slice(0, emitLen);
      buffer = buffer.slice(emitLen);
      return { text, enteredFinalizing: false };
    },
    flush(): { text: string; enteredFinalizing: boolean } {
      if (insideFence) return { text: '', enteredFinalizing: false };
      const lowerBuffer = buffer.toLowerCase();
      const idx = lowerBuffer.indexOf(marker.toLowerCase());
      if (idx >= 0) {
        const text = buffer.slice(0, idx);
        buffer = '';
        insideFence = true;
        return { text, enteredFinalizing: true };
      }
      const text = buffer;
      buffer = '';
      return { text, enteredFinalizing: false };
    },
  };
}

function loadSynthesisRow(
  db: DatabaseSync,
  bookId: string,
  synthesisId: string,
): SynthesisDbRow | undefined {
  return db
    .prepare(
      `SELECT bs.*, ch.title AS part_title
       FROM book_syntheses bs
       LEFT JOIN book_chapters ch ON ch.id = bs.part_chapter_id AND ch.book_id = bs.book_id
       WHERE bs.book_id = ? AND bs.id = ?`,
    )
    .get(bookId, synthesisId) as unknown as SynthesisDbRow | undefined;
}

function loadScopeClustersAndEdges(
  db: DatabaseSync,
  bookId: string,
  chapterIds: readonly string[],
) {
  if (!chapterIds.length) {
    return {
      clusters: [] as ClusterScopeRow[],
      crossChapterEdges: [] as Array<{
        sourceClusterId: string;
        targetClusterId: string;
        edgeType: string;
        evidenceAnchor: SynthesisAnchor;
      }>,
    };
  }
  const placeholders = chapterIds.map(() => '?').join(',');
  const clusters = db
    .prepare(
      `SELECT
         ac.id AS clusterId,
         ac.chapter_id AS chapterId,
         ch.title AS chapterTitle,
         ac.claim AS claim,
         ac.importance AS importance,
         ac.anchors_json AS anchorsJson
       FROM argument_clusters ac
       JOIN book_chapters ch ON ch.id = ac.chapter_id AND ch.book_id = ac.book_id
       WHERE ac.book_id = ?
         AND ac.chapter_id IN (${placeholders})
         AND ac.is_orphaned = 0
         AND ac.stale = 0
         AND ${visibleL1Sql('ac')}
       ORDER BY ch.chapter_index ASC, ac.cluster_seq ASC`,
    )
    .all(bookId, ...chapterIds) as unknown as ClusterScopeRow[];

  const clusterChapterMap = new Map(
    clusters.map((c) => [c.clusterId, c.chapterId]),
  );
  const deletedKeys = getDeletedEdgeKeys(db, bookId);
  const edgeRows = db
    .prepare(
      `SELECT source_id AS sourceId, target_id AS targetId, edge_type AS edgeType, evidence_anchor_json AS anchorJson
       FROM knowledge_edges
       WHERE book_id = ? AND layer = 'l1'
       ORDER BY id ASC`,
    )
    .all(bookId) as unknown as Array<{
    sourceId: string;
    targetId: string;
    edgeType: string;
    anchorJson: string;
  }>;

  const crossChapterEdges = edgeRows.flatMap((edge) => {
    const srcChapter = clusterChapterMap.get(edge.sourceId);
    const dstChapter = clusterChapterMap.get(edge.targetId);
    if (!srcChapter || !dstChapter || srcChapter === dstChapter) return [];
    const key = `l1\0${edge.sourceId}\0${edge.targetId}\0${edge.edgeType}`;
    if (deletedKeys.has(key)) return [];
    try {
      const anchor = JSON.parse(edge.anchorJson) as Partial<SynthesisAnchor>;
      if (
        typeof anchor.physicalPage !== 'number' ||
        typeof anchor.quote !== 'string'
      )
        return [];
      return [
        {
          sourceClusterId: edge.sourceId,
          targetClusterId: edge.targetId,
          edgeType: edge.edgeType,
          evidenceAnchor: {
            physicalPage: anchor.physicalPage,
            quote: anchor.quote,
          },
        },
      ];
    } catch {
      return [];
    }
  });

  return { clusters, crossChapterEdges };
}

function invalidSynthesisOutput(): never {
  throw new ModelServiceError({
    statusCode: 422,
    code: 'QUALITY_GATE_FAILED',
    category: 'task_failed',
    retryable: true,
    message: 'Invalid synthesis model output.',
  });
}

function configuredTzOffset(timeZone: string, nowMs: number): number {
  const zone = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'longOffset',
  })
    .formatToParts(nowMs)
    .find((part) => part.type === 'timeZoneName')?.value;
  if (!zone || zone === 'GMT') return 0;
  const [hours, minutes] = zone.slice(4).split(':').map(Number);
  return (zone[3] === '-' ? -1 : 1) * ((hours ?? 0) * 60 + (minutes ?? 0));
}

export function createBookSynthesisService(runtime: PrepRuntime) {
  const { db, clock, gateway, appRoot, promptsDir } = runtime;
  const settings = createCognitiveSettingsService(db, clock);

  function assertCognitiveBook(book: { reading_mode: string }) {
    if (book.reading_mode !== 'cognitive') {
      sessionError(
        409,
        'Book synthesis is only available in cognitive reading mode.',
      );
    }
  }

  function list(bookId: string): BookSynthesesListResponse {
    const { book, scopes } = loadBookScopeData(db, bookId);
    assertCognitiveBook(book);
    const rows = db
      .prepare(
        `SELECT bs.*, ch.title AS part_title
         FROM book_syntheses bs
         LEFT JOIN book_chapters ch ON ch.id = bs.part_chapter_id AND ch.book_id = bs.book_id
         WHERE bs.book_id = ?
         ORDER BY bs.updated_at DESC, bs.rowid DESC`,
      )
      .all(bookId) as unknown as SynthesisDbRow[];
    const syntheses = rows.map(toRecord);
    return {
      bookId,
      scopes: scopes.map((scope) => summarizeScope(scope, syntheses)),
      syntheses,
    };
  }

  async function create(
    bookId: string,
    input: CreateBookSynthesisRequest,
  ): Promise<BookSynthesisRecord> {
    const { book, scopes } = loadBookScopeData(db, bookId);
    assertCognitiveBook(book);
    const targetPartId =
      input.scopeKind === 'part' ? (input.partChapterId ?? null) : null;
    if (input.scopeKind === 'part' && !targetPartId) {
      sessionError(400, 'partChapterId is required for part synthesis.');
    }
    const scope = scopes.find(
      (entry) =>
        entry.scopeKind === input.scopeKind &&
        entry.partChapterId === targetPartId,
    );
    if (!scope) {
      sessionError(404, 'Synthesis scope not found.');
    }
    const summary = summarizeScope(scope, []);
    if (!summary.unlocked && !summary.canStartManually) {
      sessionError(
        409,
        'Synthesis scope is not unlocked yet. Complete reading or prepare all chapters with >=80% progress.',
      );
    }

    const chapterIds = scope.chapters.map((ch) => ch.id);
    const chapterTitleMap = new Map(
      scope.chapters.map((ch) => [ch.id, ch.title]),
    );
    const { clusters, crossChapterEdges } = loadScopeClustersAndEdges(
      db,
      bookId,
      chapterIds,
    );
    if (!clusters.length) {
      sessionError(409, 'No prepared argument claims available in this scope.');
    }

    const requestId = input.requestId ?? `synth-init-${randomUUID()}`;
    createCognitiveAiGate(db).assertBookAiAllowed(bookId, requestId);

    const promptInput = {
      bookTitle: book.title,
      scopeKind: scope.scopeKind,
      ...(scope.scopeKind === 'part' ? { partTitle: scope.title } : {}),
      qaLanguage: book.qa_language,
      clusters: clusters.map((cluster) => ({
        clusterId: cluster.clusterId,
        chapterId: cluster.chapterId,
        chapterTitle: cluster.chapterTitle,
        claim: cluster.claim,
        importance: cluster.importance,
        evidenceAnchors: parseAnchors(cluster.anchorsJson),
      })),
      crossChapterEdges,
    };
    const basePrompt = buildBookSynthesisInitPrompt(
      appRoot,
      promptInput,
      promptsDir,
    );

    let correction = '';
    let parsedInit: ReturnType<typeof parseBookSynthesisInitOutput> | null =
      null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await gateway.invoke({
        bookId,
        taskType: 'post',
        model: input.model,
        providerId: input.providerId,
        reasoningLevel: input.reasoningLevel,
        requestId: attempt === 0 ? requestId : `${requestId}_retry`,
        messages: [{ role: 'user', content: `${basePrompt}${correction}` }],
      });
      const parsed = parseBookSynthesisInitOutput(response.text);
      if (parsed.ok) {
        parsedInit = parsed;
        break;
      }
      correction = `\nCorrect validation errors: ${JSON.stringify(parsed.validationErrors)}`;
    }
    if (!parsedInit || !parsedInit.ok) {
      invalidSynthesisOutput();
    }

    const skeletonNodes: SynthesisSkeletonNode[] =
      parsedInit.value.skeletonNodes.map((node) => ({
        ...node,
        chapterTitle: chapterTitleMap.get(node.chapterId) ?? '',
      }));
    const tensionQuestions: SynthesisTensionQuestion[] =
      parsedInit.value.tensionQuestions.map((q) => ({
        ...q,
        answerText: null,
        verdict: null,
      }));
    const envelope: SynthesisSkeletonEnvelope = {
      overviewPremise: parsedInit.value.overviewPremise,
      skeletonNodes,
      bridgePass: null,
      distilledTakeawayTitle: null,
      distilledTakeawayBody: null,
      evidenceAnchors: [],
    };

    const id = randomUUID();
    const nowIso = clock.toIsoString();
    withImmediateTransaction(db, () => {
      activeBook(db, bookId);
      db.prepare(
        `INSERT INTO book_syntheses (
           id, book_id, scope_kind, part_chapter_id, skeleton_json,
           tension_items_json, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      ).run(
        id,
        bookId,
        scope.scopeKind,
        scope.partChapterId,
        JSON.stringify(envelope),
        JSON.stringify(tensionQuestions),
        nowIso,
        nowIso,
      );
    });
    const inserted = loadSynthesisRow(db, bookId, id)!;
    return toRecord(inserted);
  }

  async function grade(
    bookId: string,
    synthesisId: string,
    input: GradeBookSynthesisRequest,
    stream?: {
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: BookSynthesisStreamEvent) => void;
    },
  ): Promise<BookSynthesisRecord> {
    const { book, scopes } = loadBookScopeData(db, bookId);
    assertCognitiveBook(book);
    const existingRow = loadSynthesisRow(db, bookId, synthesisId);
    if (!existingRow) {
      sessionError(404, 'Synthesis session not found.');
    }
    const existing = toRecord(existingRow);
    if (existing.status === 'completed') {
      sessionError(409, 'Completed synthesis cannot be re-graded.');
    }
    const scope = scopes.find(
      (entry) =>
        entry.scopeKind === existing.scopeKind &&
        entry.partChapterId === existing.partChapterId,
    );
    const chapterIds = scope ? scope.chapters.map((ch) => ch.id) : [];
    const { clusters } = loadScopeClustersAndEdges(db, bookId, chapterIds);
    const canonicalTerms = extractCanonicalTerms({
      objectStatements: clusters.map((cluster) => cluster.claim),
      clusterClaims: clusters.map((cluster) => cluster.claim),
    });

    createCognitiveAiGate(db).assertBookAiAllowed(bookId, input.requestId);
    gateway.validateModelSelection({
      requestId: input.requestId,
      taskType: 'post',
      model: input.model,
      providerId: input.providerId,
      reasoningLevel: input.reasoningLevel,
    });
    stream?.signal?.throwIfAborted();

    const promptInput = {
      bookTitle: book.title,
      scopeKind: existing.scopeKind,
      ...(existing.scopeKind === 'part' ? { partTitle: existing.title } : {}),
      qaLanguage: book.qa_language,
      canonicalTerms,
      skeletonNodes: existing.skeletonNodes,
      tensionQuestions: existing.tensionQuestions,
      submission: {
        bridgeAttemptText: input.bridgeAttemptText,
        tensionAnswers: input.tensionAnswers,
      },
    };
    const basePrompt = buildBookSynthesisGradePrompt(
      appRoot,
      promptInput,
      promptsDir,
    );

    const emit = (event: BookSynthesisStreamEvent) => {
      if (stream?.signal?.aborted) return;
      stream?.onEvent?.(event);
    };

    let correction = '';
    let parsedResult: ReturnType<typeof parseBookSynthesisGradeOutput> | null =
      null;
    let finalThought: string | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      stream?.signal?.throwIfAborted();
      const filter = createFenceFilter(VERDICT_FENCE_MARKER);
      let sawTextDelta = false;
      let streamedThought = '';
      let finalizingSent = false;
      const emitFiltered = (chunk: string) => {
        const pushed = filter.push(chunk);
        if (pushed.text) emit({ type: 'text_delta', text: pushed.text });
        if (pushed.enteredFinalizing && !finalizingSent) {
          finalizingSent = true;
          emit({ type: 'status', message: SYNTHESIS_FINALIZING_STATUS });
        }
      };

      const response = await gateway.invoke(
        {
          bookId,
          taskType: 'post',
          model: input.model,
          providerId: input.providerId,
          reasoningLevel: input.reasoningLevel,
          requestId:
            attempt === 0 ? input.requestId : `${input.requestId}_retry`,
          messages: [{ role: 'user', content: `${basePrompt}${correction}` }],
        },
        {
          ...(stream?.signal ? { signal: stream.signal } : {}),
          ...(stream?.onEvent
            ? {
                onEvent: (event: GatewayStreamEvent) => {
                  if (event.type === 'thought_delta') {
                    streamedThought += event.text;
                    emit({ type: 'thought_delta', text: event.text });
                  } else if (event.type === 'text_delta') {
                    sawTextDelta = true;
                    emitFiltered(event.text);
                  }
                },
              }
            : {}),
        },
      );
      stream?.signal?.throwIfAborted();
      if (!sawTextDelta) emitFiltered(response.text);
      const flushed = filter.flush();
      if (flushed.text) emit({ type: 'text_delta', text: flushed.text });
      if (flushed.enteredFinalizing && !finalizingSent) {
        finalizingSent = true;
        emit({ type: 'status', message: SYNTHESIS_FINALIZING_STATUS });
      }
      finalThought = response.thought || streamedThought || null;
      const parsed = parseBookSynthesisGradeOutput(response.text);
      if (parsed.ok) {
        parsedResult = parsed;
        break;
      }
      correction = `\nCorrect validation errors: ${JSON.stringify(parsed.validationErrors)}`;
    }
    if (!parsedResult || !parsedResult.ok) {
      invalidSynthesisOutput();
    }

    const answerMap = new Map(
      input.tensionAnswers.map((entry) => [
        entry.questionKey,
        entry.answerText,
      ]),
    );
    const verdictMap = new Map(
      parsedResult.verdict.tensionVerdicts.map((entry) => [
        entry.questionKey,
        entry.verdict,
      ]),
    );

    const updatedTensionQuestions: SynthesisTensionQuestion[] =
      existing.tensionQuestions.map((question) => ({
        ...question,
        answerText: answerMap.get(question.questionKey) ?? question.answerText,
        verdict: verdictMap.get(question.questionKey) ?? question.verdict,
      }));
    const updatedEnvelope: SynthesisSkeletonEnvelope = {
      overviewPremise: existing.overviewPremise,
      skeletonNodes: existing.skeletonNodes,
      bridgePass: parsedResult.verdict.bridgePass,
      distilledTakeawayTitle: parsedResult.verdict.distilledTakeawayTitle,
      distilledTakeawayBody: parsedResult.verdict.distilledTakeawayBody,
      evidenceAnchors: parsedResult.verdict.evidenceAnchors,
    };
    const nowIso = clock.toIsoString();

    return withImmediateTransaction(db, () => {
      activeBook(db, bookId);
      const fresh = loadSynthesisRow(db, bookId, synthesisId);
      if (!fresh) sessionError(404, 'Synthesis session not found.');
      if (fresh.status === 'completed') {
        sessionError(409, 'Completed synthesis cannot be re-graded.');
      }
      db.prepare(
        `UPDATE book_syntheses
         SET skeleton_json = ?,
             bridge_attempt_text = ?,
             bridge_feedback_md = ?,
             bridge_thought = ?,
             tension_items_json = ?,
             updated_at = ?
         WHERE book_id = ? AND id = ?`,
      ).run(
        JSON.stringify(updatedEnvelope),
        input.bridgeAttemptText,
        parsedResult!.feedbackMd,
        finalThought,
        JSON.stringify(updatedTensionQuestions),
        nowIso,
        bookId,
        synthesisId,
      );
      return toRecord(loadSynthesisRow(db, bookId, synthesisId)!);
    });
  }

  function complete(
    bookId: string,
    synthesisId: string,
    input: CompleteBookSynthesisRequest,
  ): CompleteBookSynthesisResponse {
    const { book } = loadBookScopeData(db, bookId);
    assertCognitiveBook(book);
    return withImmediateTransaction(db, () => {
      activeBook(db, bookId);
      const row = loadSynthesisRow(db, bookId, synthesisId);
      if (!row) {
        sessionError(404, 'Synthesis session not found.');
      }
      const current = toRecord(row);
      if (current.status === 'completed' && current.savedNoteId) {
        const existingEvent = db
          .prepare(
            `SELECT id FROM learning_events
             WHERE book_id = ? AND takeaway_json IS NOT NULL
               AND json_extract(takeaway_json, '$.kind') = 'synthesis'
               AND json_extract(takeaway_json, '$.source.noteId') = ?
             LIMIT 1`,
          )
          .get(bookId, current.savedNoteId) as { id?: string } | undefined;
        return {
          synthesis: current,
          noteId: current.savedNoteId,
          takeawayEventId: existingEvent?.id ?? '',
        };
      }

      const title =
        input.title?.trim() || current.distilledTakeawayTitle || current.title;
      const body =
        input.body?.trim() ||
        current.distilledTakeawayBody ||
        current.bridgeFeedbackMd ||
        current.bridgeAttemptText ||
        current.overviewPremise;
      if (!body.trim()) {
        sessionError(400, 'Synthesis body is required to complete.');
      }

      const nowIso = clock.toIsoString();
      const noteId = randomUUID();
      const noteBody = `${title}\n\n${body}`;
      // Use type='margin' + anchor_kind='book' so book_takeaways-service does NOT
      // emit a duplicate kind='insight' projection alongside kind='synthesis'.
      db.prepare(
        `INSERT INTO notes (
           id, book_id, type, body, category, category_source,
           anchor_kind, chapter_id, anchor_status, created_at, updated_at
         ) VALUES (?, ?, 'margin', ?, 'thought', 'manual', 'book', NULL, 'anchored', ?, ?)`,
      ).run(noteId, bookId, noteBody, nowIso, nowIso);

      db.prepare(
        `UPDATE book_syntheses
         SET saved_note_id = ?, status = 'completed', updated_at = ?
         WHERE book_id = ? AND id = ?`,
      ).run(noteId, nowIso, bookId, synthesisId);

      const firstAnchorPage =
        current.evidenceAnchors[0]?.physicalPage ??
        current.skeletonNodes.find((n) => n.evidenceAnchors.length > 0)
          ?.evidenceAnchors[0]?.physicalPage ??
        null;

      const takeawayEventId = randomUUID();
      const { timezone } = settings.getCognitiveSettings();
      const nowMs = Date.parse(nowIso);
      const tzOffset = configuredTzOffset(timezone, nowMs);
      const localDay = new Date(nowMs + tzOffset * 60_000)
        .toISOString()
        .slice(0, 10);

      const takeawayJson = serializeTakeawayJson({
        schemaVer: 1,
        kind: 'synthesis',
        title,
        body,
        source: {
          chapterId: current.partChapterId,
          objectIds: [],
          noteId,
          anchorPage: firstAnchorPage,
        },
      });

      db.prepare(
        `INSERT INTO learning_events (
           id, book_id, chapter_id, event_type, trigger_reason,
           object_ids_json, question_snapshot_json, answer_text,
           answer_mode, confirmed_at, takeaway_json, started_at,
           created_at, local_day, tz_offset
         ) VALUES (?, ?, ?, 'post_reclaim', 'manual', '[]', '{}', ?, 'synthesis', ?, ?, ?, ?, ?, ?)`,
      ).run(
        takeawayEventId,
        bookId,
        current.partChapterId,
        body,
        nowIso,
        takeawayJson,
        nowIso,
        nowIso,
        localDay,
        tzOffset,
      );

      const updated = toRecord(loadSynthesisRow(db, bookId, synthesisId)!);
      return {
        synthesis: updated,
        noteId,
        takeawayEventId,
      };
    });
  }

  return { list, create, grade, complete };
}
