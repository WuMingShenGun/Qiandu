import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildBookReadHashUrl,
  canonicalizeAnchorText,
  computeWholeQuestionSuggestedRating,
  detectVerbatimCopy,
  mapVerdictToBaseRating,
  normalizeAnswerMode,
  type AnswerMode,
  type CheckpointJudgment,
  type CheckpointPointResult,
  type CheckpointRating,
  type CompanionChallengeTarget,
  type CompanionConfirmCardConfirmedDetail,
  type CompanionConfirmPointView,
  type CompanionPendingConfirmDraft,
  type HintLevel,
  type JumpCard,
  type PendingCheckpointVerdict,
  type PointAdjustmentAction,
  type PointVerdict,
  type QuoteAnchor,
} from '@qiandu/shared';
import { loadChapterPages } from '../library/chapter-pages.ts';
import { serializeTakeawayJson } from './book-takeaways-service.ts';
import { extractCanonicalTerms } from './canonical-terms.ts';
import {
  loadPageRangeSourceText,
  parseAnchorsFromJson,
} from './companion-store.ts';
import type { LoadedChapter, ThreadRow } from './companion-store.ts';
import { readChapterReadCoverage } from './checkpoint-coverage.ts';
import { createFsrsWriteService } from './fsrs-write-service.ts';
import {
  confirmedChain,
  createJudgmentService,
  priorConfirmedState,
  suggestPointRating,
  type JudgmentTiming,
} from './fsrs-judgment-kernel.ts';
import { createAnchorResolver } from './prep-anchor-resolver.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { visibleL2Sql } from './graph-corrections-sql.ts';

const COPY_NUDGE = '回答大段贴近原文摘抄，试着合上原文用自己的话复述核心逻辑。';
const RESCUE_MIN_IMPORTANCE = 4;

export interface CompanionCoverageObject {
  readonly objectId: string;
  readonly statement: string;
  readonly importance: number;
  readonly anchors: readonly QuoteAnchor[];
}

export interface CompanionEventRow {
  readonly id: string;
  readonly book_id: string;
  readonly chapter_id: string | null;
  readonly cluster_id: string | null;
  readonly question_id: string | null;
  readonly event_type: string;
  readonly answer_mode: string;
  readonly object_ids_json: string | null;
  readonly hint_level: HintLevel;
  readonly pending_draft_json: string | null;
  readonly confirmed_at: string | null;
  readonly superseded_by: string | null;
  readonly created_at: string;
}

export interface CompanionTakeawayDraft {
  readonly id: string;
  readonly chapterId: string | null;
  readonly clusterId: string | null;
  readonly objectIds: readonly string[];
  readonly anchorPage: number | null;
  readonly title: string;
  readonly body: string;
  readonly answerText: string;
  readonly answerMode: AnswerMode;
}

const HINT_REQUEST_PATTERN =
  /^(?:(?:请|麻烦|能不能|可以)?\s*(?:给我|来|再给|给点|给个)?\s*(?:一点|点|一个|个)?\s*(?:提示|思路|线索|方向)(?:一下|一点|点|我)?(?:吧|呗|呀|啊)?[。！!？?]*$|(?:我)?没思路[。！!]?$|想不出来[。！!]?$|不会做[。！!]?$|不知道从哪开始[。！!]?$|hint[。！!]?$)/i;

export function looksLikeHintRequest(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 40) return false;
  return HINT_REQUEST_PATTERN.test(trimmed);
}

export function nextHintLevel(
  level: HintLevel,
): Exclude<HintLevel, 'none'> | null {
  switch (level) {
    case 'none':
      return 'direction';
    case 'direction':
      return 'keywords';
    case 'keywords':
      return 'half_answer';
    case 'half_answer':
      return 'full_answer';
    case 'full_answer':
      return null;
  }
}

export function nextHintStep(level: HintLevel): 1 | 2 | 3 | 4 {
  switch (level) {
    case 'none':
      return 1;
    case 'direction':
      return 2;
    case 'keywords':
      return 3;
    case 'half_answer':
    case 'full_answer':
      return 4;
  }
}

export function scopeKeyForChallenge(
  challenge: CompanionChallengeTarget,
  chapterId: string | null,
): string {
  if (challenge.kind === 'cluster')
    return `companion-cluster:${challenge.clusterId ?? ''}`;
  if (challenge.kind === 'orphan')
    return `companion-orphan:${challenge.objectId ?? ''}`;
  return `companion-rescue:${chapterId ?? ''}`;
}

export function parseObjectIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string')
      : [];
  } catch {
    return [];
  }
}

function loadCoverageObjects(
  db: DatabaseSync,
  bookId: string,
  objectIds: readonly string[],
): CompanionCoverageObject[] {
  const read = db.prepare(
    `SELECT id, statement, importance, anchors_json
     FROM knowledge_objects
     WHERE id=? AND book_id=? AND is_orphaned=0 AND status!='disabled'`,
  );
  const seen = new Set<string>();
  const objects: CompanionCoverageObject[] = [];
  for (const objectId of objectIds) {
    if (seen.has(objectId)) continue;
    seen.add(objectId);
    const row = read.get(objectId, bookId) as
      | {
          id: string;
          statement: string;
          importance: number;
          anchors_json: string | null;
        }
      | undefined;
    if (!row) continue;
    objects.push({
      objectId: row.id,
      statement: row.statement,
      importance: Number(row.importance),
      anchors: parseAnchorsFromJson(row.anchors_json),
    });
  }
  return objects;
}

export function challengeFromEvent(
  db: DatabaseSync,
  bookId: string,
  event: Pick<
    CompanionEventRow,
    'question_id' | 'cluster_id' | 'object_ids_json'
  >,
): CompanionChallengeTarget {
  const scopeKey = event.question_id ?? '';
  if (scopeKey.startsWith('companion-cluster:') || event.cluster_id) {
    const clusterId =
      event.cluster_id ?? scopeKey.slice('companion-cluster:'.length);
    const row = db
      .prepare('SELECT claim FROM argument_clusters WHERE id=? AND book_id=?')
      .get(clusterId, bookId) as { claim: string } | undefined;
    return {
      kind: 'cluster',
      clusterId,
      objectId: null,
      label: row?.claim ?? '',
    };
  }
  if (scopeKey.startsWith('companion-orphan:')) {
    const objectId = scopeKey.slice('companion-orphan:'.length);
    const row = db
      .prepare(
        'SELECT statement FROM knowledge_objects WHERE id=? AND book_id=?',
      )
      .get(objectId, bookId) as { statement: string } | undefined;
    return {
      kind: 'orphan',
      clusterId: null,
      objectId,
      label: row?.statement ?? '',
    };
  }
  const objectIds = parseObjectIds(event.object_ids_json);
  const row = objectIds[0]
    ? (db
        .prepare(
          'SELECT statement FROM knowledge_objects WHERE id=? AND book_id=?',
        )
        .get(objectIds[0], bookId) as { statement: string } | undefined)
    : undefined;
  return {
    kind: 'rescue',
    clusterId: null,
    objectId: null,
    objectIds,
    label: row?.statement ?? '章末核心漏点',
  };
}

export function coverageForChallenge(
  db: DatabaseSync,
  bookId: string,
  loaded: LoadedChapter | null,
  challenge: CompanionChallengeTarget,
): CompanionCoverageObject[] {
  if (challenge.kind === 'cluster') {
    const cluster = loaded?.plan.clusters.find(
      (entry) => entry.clusterId === challenge.clusterId,
    );
    return loadCoverageObjects(db, bookId, cluster?.objectIds ?? []);
  }
  if (challenge.kind === 'orphan')
    return loadCoverageObjects(
      db,
      bookId,
      challenge.objectId ? [challenge.objectId] : [],
    );
  return loadCoverageObjects(db, bookId, challenge.objectIds ?? []);
}

function pagesFromAnchors(anchors: readonly QuoteAnchor[]): number[] {
  return anchors.map((anchor) => anchor.physicalPage);
}

export function sourceTextForChallenge(
  db: DatabaseSync,
  bookId: string,
  loaded: LoadedChapter | null,
  challenge: CompanionChallengeTarget,
  coverage: readonly CompanionCoverageObject[],
): string {
  if (challenge.kind === 'cluster' && loaded) {
    const cluster = loaded.plan.clusters.find(
      (entry) => entry.clusterId === challenge.clusterId,
    );
    const beats = cluster?.beats ?? [];
    if (beats.length > 0) {
      const first = beats[0]!;
      const last = beats[beats.length - 1]!;
      const text = loadPageRangeSourceText(
        db,
        bookId,
        first.startPhysicalPage,
        last.endPhysicalPage,
      );
      if (text) return text;
    }
    const anchorPages = [
      ...(cluster?.anchors ?? []),
      ...coverage.flatMap((object) => object.anchors),
    ]
      .map((anchor) => anchor.physicalPage)
      .filter((page) => Number.isSafeInteger(page) && page > 0);
    if (anchorPages.length > 0) {
      const text = loadPageRangeSourceText(
        db,
        bookId,
        Math.min(...anchorPages),
        Math.max(...anchorPages),
      );
      if (text) return text;
    }
  }
  const pages = coverage.flatMap((object) => pagesFromAnchors(object.anchors));
  if (pages.length > 0) {
    const text = loadPageRangeSourceText(
      db,
      bookId,
      Math.min(...pages),
      Math.max(...pages),
    );
    if (text) return text;
  }
  if (loaded) {
    const start =
      loaded.chapter.prep_start_physical_page ??
      loaded.chapter.start_physical_page;
    const end =
      loaded.chapter.prep_end_physical_page ?? loaded.chapter.end_physical_page;
    return loadPageRangeSourceText(db, bookId, start, end);
  }
  return '';
}

export function canonicalTermsForChallenge(
  coverage: readonly CompanionCoverageObject[],
  clusterClaim: string | null,
): string[] {
  return extractCanonicalTerms({
    objectStatements: coverage.map((object) => object.statement),
    ...(clusterClaim ? { clusterClaims: [clusterClaim] } : {}),
  });
}

function createEvidenceVerifier(
  db: DatabaseSync,
  bookId: string,
  pages: readonly number[],
) {
  const uniquePages = [...new Set(pages)].filter(
    (page) => Number.isSafeInteger(page) && page > 0,
  );
  const loaded = uniquePages.flatMap((page) =>
    loadChapterPages(db, bookId, page, page),
  );
  const canonicalByPage = new Map(
    loaded.map((page) => [
      page.physicalPage,
      canonicalizeAnchorText(page.canonicalText),
    ]),
  );
  const resolve = createAnchorResolver(loaded);
  function verify(input: {
    readonly physicalPage: number;
    readonly quote: string;
  }): QuoteAnchor | null {
    const source = canonicalByPage.get(input.physicalPage);
    const quote = canonicalizeAnchorText(input.quote);
    if (!source || !quote || !source.includes(quote)) return null;
    return resolve({ physicalPage: input.physicalPage, quote });
  }
  function verifyMany(anchors: readonly QuoteAnchor[]): QuoteAnchor[] {
    const verified: QuoteAnchor[] = [];
    const seen = new Set<string>();
    for (const anchor of anchors) {
      const checked = verify({
        physicalPage: anchor.physicalPage,
        quote: anchor.quote,
      });
      if (!checked) continue;
      const key = `${checked.physicalPage}:${checked.startOffset}:${checked.endOffset}`;
      if (seen.has(key)) continue;
      seen.add(key);
      verified.push(checked);
    }
    return verified;
  }
  return { verify, verifyMany };
}

export function buildVerifiedJumpCards(
  db: DatabaseSync,
  bookId: string,
  bookTitle: string,
  loaded: LoadedChapter | null,
  anchors: readonly QuoteAnchor[],
): JumpCard[] {
  const chapterId = loaded?.chapter.id ?? null;
  const chapterTitle = loaded?.chapter.title ?? '';
  const verifier = createEvidenceVerifier(
    db,
    bookId,
    anchors.map((anchor) => anchor.physicalPage),
  );
  const printedStmt = db.prepare(
    'SELECT printed_page AS printedPage FROM book_pages WHERE book_id=? AND physical_page=? LIMIT 1',
  );
  const cards: JumpCard[] = [];
  const seen = new Set<string>();
  for (const anchor of anchors) {
    const verified = verifier.verify({
      physicalPage: anchor.physicalPage,
      quote: anchor.quote,
    });
    if (!verified) continue;
    const key = `${verified.physicalPage}:${verified.startOffset}:${verified.endOffset}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const printed = printedStmt.get(bookId, verified.physicalPage) as
      { printedPage?: string | null } | undefined;
    cards.push({
      id: `companion-source-${verified.physicalPage}-${verified.startOffset}`,
      marker: '↗',
      kind: 'book_chunk',
      bookId,
      bookTitle,
      chapterId,
      chapterTitle,
      physicalPage: verified.physicalPage,
      printedPage: printed?.printedPage ?? null,
      excerpt: verified.quote.slice(0, 200),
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
    if (cards.length >= 3) break;
  }
  return cards;
}

interface GradedCompanionAnswer {
  readonly overallFeedback: string;
  readonly pointJudgments: readonly CheckpointJudgment[];
  readonly wholeSuggestedRating: CheckpointRating | null;
  readonly copyDetected: boolean;
}

export function gradeCompanionAnswer(input: {
  readonly db: DatabaseSync;
  readonly bookId: string;
  readonly coverage: readonly CompanionCoverageObject[];
  readonly unitSourceText: string;
  readonly answerText: string;
  readonly hintLevel: HintLevel;
  readonly grade: {
    readonly feedback: string;
    readonly copyDetected: boolean;
    readonly pointJudgments: readonly {
      readonly objectId: string;
      readonly verdict: PointVerdict;
      readonly evidence: string;
      readonly gap: string;
      readonly evidenceAnchors: readonly {
        readonly physicalPage: number;
        readonly quote: string;
      }[];
    }[];
  };
}): GradedCompanionAnswer {
  const { db, bookId, coverage, unitSourceText, answerText, hintLevel, grade } =
    input;
  const codeCopy = detectVerbatimCopy(answerText, [
    unitSourceText,
    ...coverage.flatMap((object) => object.anchors.map((a) => a.quote)),
  ]).detected;
  const copyFlag = grade.copyDetected || codeCopy;
  const allPages = coverage.flatMap((object) =>
    object.anchors.map((anchor) => anchor.physicalPage),
  );
  const verifier = createEvidenceVerifier(db, bookId, allPages);
  const pointJudgments: CheckpointJudgment[] = coverage.flatMap((object) => {
    const verdictEntry = grade.pointJudgments.find(
      (entry) => entry.objectId === object.objectId,
    );
    if (!verdictEntry) return [];
    const verdict: PointVerdict =
      copyFlag && verdictEntry.verdict === 'hit'
        ? 'partial'
        : verdictEntry.verdict;
    const modelAnchors = verdictEntry.evidenceAnchors
      .map((anchor) =>
        verifier.verify({
          physicalPage: anchor.physicalPage,
          quote: anchor.quote,
        }),
      )
      .filter((anchor): anchor is QuoteAnchor => anchor !== null);
    const fallbackAnchors = verifier.verifyMany(object.anchors);
    const evidenceAnchors =
      modelAnchors.length > 0 ? modelAnchors : fallbackAnchors;
    const evidenceSource: 'model' | 'prepared' | 'none' =
      modelAnchors.length > 0
        ? 'model'
        : fallbackAnchors.length > 0
          ? 'prepared'
          : 'none';
    const baseFeedback =
      verdictEntry.gap.trim() ||
      verdictEntry.evidence.trim() ||
      (verdict === 'hit' ? '抓住了这一要点的核心逻辑。' : '');
    const feedback =
      copyFlag && !baseFeedback.includes(COPY_NUDGE)
        ? [baseFeedback, COPY_NUDGE].filter(Boolean).join(' ')
        : baseFeedback;
    // `full_answer` yields null: keep a display-only base rating here while
    // callers check `hasFullAnswerNullRating` and skip FSRS writes explicitly.
    const suggestedRating =
      suggestPointRating(verdict, hintLevel) ?? mapVerdictToBaseRating(verdict);
    return [
      {
        objectId: object.objectId,
        statement: object.statement,
        verdict,
        suggestedRating,
        feedback,
        verbatimCopyDetected: copyFlag,
        evidenceAnchors,
        evidenceSource,
      },
    ];
  });
  const overallFeedback =
    copyFlag && !grade.feedback.includes(COPY_NUDGE)
      ? `${grade.feedback} ${COPY_NUDGE}`
      : grade.feedback;
  const wholeSuggestedRating = computeWholeQuestionSuggestedRating(
    pointJudgments.map((point) => point.verdict),
    hintLevel,
  );
  return {
    overallFeedback,
    pointJudgments,
    wholeSuggestedRating,
    copyDetected: copyFlag,
  };
}

export function hasFullAnswerNullRating(
  grade: GradedCompanionAnswer,
  hintLevel: HintLevel,
): boolean {
  if (hintLevel === 'full_answer') return true;
  if (grade.wholeSuggestedRating === null) return true;
  return grade.pointJudgments.some(
    (point) => suggestPointRating(point.verdict, hintLevel) === null,
  );
}

function previewPoints(
  db: DatabaseSync,
  bookId: string,
  verdict: PendingCheckpointVerdict,
  event: CompanionEventRow,
  timing: JudgmentTiming,
) {
  const scheduler = createFsrsWriteService(db);
  const scopeKey = event.question_id ?? `companion-event:${event.id}`;
  const baselines = confirmedChain(db, {
    bookId,
    eventType: 'checkpoint',
    chapterId: event.chapter_id ?? undefined,
    questionId: scopeKey,
  })?.baselines;
  const run = (action: PointAdjustmentAction) =>
    scheduler.previewAdjustments({
      bookId,
      localDay: timing.localDay,
      nowIso: timing.nowIso,
      targetRetention: timing.targetRetention,
      points: verdict.pointJudgments.map((point) => ({
        objectId: point.objectId,
        verdict: point.verdict,
        suggestedRating: point.suggestedRating,
        adjustmentAction: action,
      })),
      ...(baselines ? { baselines } : {}),
    }).results;
  return {
    accept: run('accept'),
    downgrade_one: run('downgrade_one'),
    disable: run('disable'),
  };
}

function buildPendingConfirmDraft(
  db: DatabaseSync,
  thread: ThreadRow,
  timing: JudgmentTiming,
): CompanionPendingConfirmDraft | null {
  if (!thread.pending_confirm_event_id) return null;
  const event = db
    .prepare(
      `SELECT * FROM learning_events
       WHERE id=? AND book_id=? AND event_type='checkpoint'
         AND confirmed_at IS NULL AND superseded_by IS NULL
         AND pending_draft_json IS NOT NULL`,
    )
    .get(thread.pending_confirm_event_id, thread.book_id) as
    CompanionEventRow | undefined;
  if (!event?.pending_draft_json) return null;
  let verdict: PendingCheckpointVerdict;
  try {
    verdict = JSON.parse(event.pending_draft_json) as PendingCheckpointVerdict;
  } catch {
    return null;
  }
  const previews = previewPoints(db, thread.book_id, verdict, event, timing);
  const byAction = {
    accept: new Map(previews.accept.map((result) => [result.objectId, result])),
    downgrade_one: new Map(
      previews.downgrade_one.map((result) => [result.objectId, result]),
    ),
    disable: new Map(
      previews.disable.map((result) => [result.objectId, result]),
    ),
  };
  const points: CompanionConfirmPointView[] = verdict.pointJudgments.flatMap(
    (point) => {
      const accept = byAction.accept.get(point.objectId);
      const downgrade = byAction.downgrade_one.get(point.objectId);
      const disable = byAction.disable.get(point.objectId);
      if (!accept || !downgrade || !disable) return [];
      return [
        {
          objectId: point.objectId,
          statement: point.statement,
          verdict: point.verdict,
          feedback: point.feedback,
          suggestedRating: point.suggestedRating,
          evidenceAnchors: point.evidenceAnchors,
          verbatimCopyDetected: point.verbatimCopyDetected,
          previews: {
            accept,
            downgrade_one: downgrade,
            disable,
          },
        },
      ];
    },
  );
  const scopeKey = event.question_id ?? `companion-event:${event.id}`;
  const prior = priorConfirmedState(
    db,
    {
      bookId: thread.book_id,
      eventType: 'checkpoint',
      chapterId: event.chapter_id ?? undefined,
      questionId: scopeKey,
    },
    verdict.pointJudgments.map((point) => point.objectId),
  );
  return {
    eventId: event.id,
    challenge: challengeFromEvent(db, thread.book_id, event),
    overallFeedback: verdict.overallFeedback,
    hintLevel: event.hint_level,
    answerMode: normalizeAnswerMode(event.answer_mode),
    wholeSuggestedRating: verdict.wholeSuggestedRating,
    points,
    createdAt: event.created_at,
    hasPriorConfirmed: prior.hasPriorConfirmed,
    updateBlockedReason: prior.updateBlockedReason,
  };
}

export function createPendingConfirmDraftLoader(
  runtime: PrepRuntime,
): (thread: ThreadRow) => CompanionPendingConfirmDraft | null {
  const { db } = runtime;
  const judge = createJudgmentService(runtime);
  return (thread) => {
    if (!thread.pending_confirm_event_id) return null;
    try {
      return buildPendingConfirmDraft(db, thread, judge.timing({}));
    } catch {
      return null;
    }
  };
}

export function rescueCandidates(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
  resolvedObjectIds?: ReadonlySet<string>,
): CompanionCoverageObject[] {
  const coverage = readChapterReadCoverage(db, bookId, chapterId);
  const unjudged = new Set(
    coverage.unjudgedObjectIds.filter(
      (objectId) => !resolvedObjectIds?.has(objectId),
    ),
  );
  if (unjudged.size === 0) return [];
  const rows = db
    .prepare(
      `SELECT ko.id, ko.statement, ko.importance, ko.anchors_json
       FROM knowledge_objects ko
       WHERE ko.book_id=? AND ko.chapter_id=? AND ko.is_orphaned=0
         AND ko.status!='disabled' AND ${visibleL2Sql('ko')}
       ORDER BY ko.importance DESC, ko.chapter_seq ASC, ko.rowid ASC`,
    )
    .all(bookId, chapterId) as Array<{
    id: string;
    statement: string;
    importance: number;
    anchors_json: string | null;
  }>;
  return rows
    .filter(
      (row) =>
        unjudged.has(row.id) && Number(row.importance) >= RESCUE_MIN_IMPORTANCE,
    )
    .slice(0, 2)
    .map((row) => ({
      objectId: row.id,
      statement: row.statement,
      importance: Number(row.importance),
      anchors: parseAnchorsFromJson(row.anchors_json),
    }));
}

export function extractIfThenFallback(
  text: string,
): { readonly title: string; readonly body: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const pattern =
    /(?:如果|要是|每当|一旦|当)[^。！？\n]{1,80}?(?:就|便|会|我)[^。！？\n]{0,80}[。！？]?/;
  const match = pattern.exec(trimmed);
  if (!match) return null;
  const body = match[0].trim();
  if (Array.from(body).length < 6) return null;
  return { title: '个人行动触发器', body };
}

export function chapterTakeawaySource(loaded: LoadedChapter | null): {
  readonly objectIds: string[];
  readonly anchorPage: number | null;
} {
  if (!loaded) return { objectIds: [], anchorPage: null };
  const objectIds = [
    ...new Set([
      ...loaded.plan.clusters.flatMap((cluster) => cluster.objectIds),
      ...loaded.plan.orphanChallenges.map((orphan) => orphan.objectId),
    ]),
  ].slice(0, 5);
  const anchorPage =
    loaded.chapter.prep_start_physical_page ??
    loaded.chapter.start_physical_page ??
    null;
  return { objectIds, anchorPage };
}

export function insertTakeawayEventInTx(
  db: DatabaseSync,
  bookId: string,
  timing: JudgmentTiming,
  draft: CompanionTakeawayDraft,
): void {
  const payload = {
    schemaVer: 1 as const,
    kind: 'if_then' as const,
    title: draft.title,
    body: draft.body,
    source: {
      chapterId: draft.chapterId,
      objectIds: draft.objectIds,
      noteId: null,
      anchorPage: draft.anchorPage,
    },
  };
  db.prepare(
    `INSERT INTO learning_events (
       id, book_id, chapter_id, cluster_id, object_ids_json, event_type,
       trigger_reason, question_snapshot_json, answer_text, answer_mode,
       hint_level, hint_trace_json, point_judgments_json, explicit_exclusions_json,
       state_write, confirmed_at, started_at, submitted_at, elapsed_ms,
       local_day, tz_offset, created_at, takeaway_json
     ) VALUES (?,?,?,?,?,'post_apply','cluster_end',?,?,?,'none','[]','[]','[]',0,?,?,?,0,?,?,?,?)`,
  ).run(
    draft.id,
    bookId,
    draft.chapterId,
    draft.clusterId,
    JSON.stringify(draft.objectIds),
    JSON.stringify({
      questionType: 'application',
      stem: '章末个人行动触发器',
      answerPoints: [],
      coverageObjectIds: [],
      evidenceAnchors: [],
    }),
    draft.answerText,
    draft.answerMode,
    timing.nowIso,
    timing.nowIso,
    timing.nowIso,
    timing.localDay,
    timing.tzOffset,
    timing.nowIso,
    serializeTakeawayJson(payload),
  );
}

export function confirmCardConfirmedDetails(
  verdict: PendingCheckpointVerdict,
  results: readonly CheckpointPointResult[],
  input: {
    readonly adjustments?: Readonly<Record<string, PointAdjustmentAction>>;
    readonly downgradeAll?: boolean;
  },
): CompanionConfirmCardConfirmedDetail[] {
  const adjustments = input.adjustments ?? {};
  return verdict.pointJudgments.map((point) => {
    const result = results.find((entry) => entry.objectId === point.objectId);
    const explicit = Object.hasOwn(adjustments, point.objectId)
      ? adjustments[point.objectId]
      : undefined;
    const action: PointAdjustmentAction =
      explicit ?? (input.downgradeAll ? 'downgrade_one' : 'accept');
    return {
      objectId: point.objectId,
      statement: point.statement,
      verdict: point.verdict,
      finalRating: result?.finalRating ?? null,
      adjustment: result?.stateWrite ? action : 'disable',
    };
  });
}

export function newCompanionId(): string {
  return randomUUID();
}
