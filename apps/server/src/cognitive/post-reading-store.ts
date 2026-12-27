import {
  currentPostStep,
  normalizeAnswerMode,
  postReadingSteps,
  type ChapterConsolidationSummary,
  type ConsolidatedObject,
  type FreeRecallMode,
  type FreeRecallPlan,
  type PendingRecallVerdict,
  type PostReadingMode,
  type PostReadingStateResponse,
  type PostReadingStep,
  type PostStatuses,
  type QuoteAnchor,
} from '@qiandu/shared';
import { compareClustersByBookOrder } from './anchor-order.ts';
import {
  ACTIVE_CHAPTER_SQL,
  INACTIVE_CHAPTER_SQL,
} from './active-chapter-sql.ts';
import {
  readChapterReadCoverage,
  selectRemediationTargets,
  SKELETON_COVERAGE_THRESHOLD,
  type ChapterReadCoverage,
} from './checkpoint-coverage.ts';
import { getHiddenGraphIds } from './graph-corrections-service.ts';
import { visibleL1Sql, visibleL2Sql } from './graph-corrections-sql.ts';
import { chapterSources } from './checkpoint-model.ts';
import { createCognitiveSettingsService } from './cognitive-settings.ts';
import { masteryAt } from './fsrs-write-service.ts';
import {
  createPreReadingService,
  isReclaimExempt,
} from './pre-reading-service.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { activeBook, sessionError } from './reading-progress-service.ts';

interface PostSnapshot {
  mode: PostReadingMode;
  explain?: PostReadingStateResponse['explain'];
  apply?: PostReadingStateResponse['apply'];
}
interface EventRow extends Record<string, string | null> {
  id: string;
  step: PostReadingStep;
  started_at: string;
  confirmed_at: string | null;
  answer_mode: string;
  answer_text: string;
  pending_draft_json: string | null;
  object_ids_json: string;
  question_snapshot_json: string;
}

export function readPost(
  runtime: PrepRuntime,
  bookId: string,
  chapterId: string,
) {
  const { db, clock } = runtime;
  if (activeBook(db, bookId).reading_mode !== 'cognitive')
    sessionError(409, 'Cognitive mode required.');
  const pre = createPreReadingService(runtime).getChapterPreReading(
    bookId,
    chapterId,
  );
  const { exactQuote } = chapterSources(runtime, bookId, chapterId);
  const verify = (anchors: readonly QuoteAnchor[]) =>
    anchors.map(exactQuote).filter((anchor) => anchor !== null);
  const rows = db
    .prepare(
      `SELECT id,substr(event_type,6) AS step,started_at,confirmed_at,answer_mode,answer_text,pending_draft_json,object_ids_json,question_snapshot_json
    FROM learning_events WHERE book_id=? AND chapter_id=? AND event_type IN ('post_free_recall','post_explain','post_apply','post_reclaim') ORDER BY rowid`,
    )
    .all(bookId, chapterId) as EventRow[];
  const events = new Map(rows.map((row) => [row.step, row]));
  const snapshot = (step: PostReadingStep): PostSnapshot | null =>
    JSON.parse(events.get(step)?.question_snapshot_json ?? 'null');
  const mode = snapshot('free_recall')?.mode ?? null;
  const statuses: PostStatuses = {
    free_recall: 'not_started',
    explain: 'not_started',
    apply: 'not_started',
    reclaim: 'not_started',
  };
  const exempt = isReclaimExempt(db, bookId, chapterId);
  for (const step of postReadingSteps.full) {
    const event = events.get(step);
    if (mode === 'fast' && (step === 'apply' || step === 'explain'))
      statuses[step] = 'skipped';
    else if (step === 'reclaim' && exempt && !event) statuses[step] = 'skipped';
    else if (event)
      statuses[step] =
        normalizeAnswerMode(event.answer_mode) === 'skipped'
          ? 'skipped'
          : event.confirmed_at
            ? 'completed'
            : step === 'free_recall' && event.pending_draft_json
              ? 'pending_confirm'
              : 'in_progress';
  }
  const currentStep = currentPostStep(mode, statuses);
  const recall = events.get('free_recall');
  const { targetRetention } = createCognitiveSettingsService(
    db,
    clock,
  ).getCognitiveSettings();
  const now = clock.toIsoString();
  const counts = {
    hit: 0,
    partial: 0,
    missed: 0,
    skippedOrUnassessed: 0,
    disabled: 0,
  };
  const chapterSeqById = new Map<string, number>();
  const objects = db
    .prepare(
      `SELECT ko.id,ko.chapter_seq,ko.object_type,ko.statement,ko.status,ko.importance,ko.is_orphaned,ko.anchors_json,ri.last_verdict,ri.last_rating,ri.due_at,ri.fsrs_state_json
    FROM knowledge_objects ko JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id AND ${ACTIVE_CHAPTER_SQL}
    LEFT JOIN review_items ri ON ri.knowledge_object_id=ko.id AND ri.book_id=ko.book_id
    WHERE ko.book_id=? AND ko.chapter_id=? AND ${visibleL2Sql('ko')} ORDER BY ko.chapter_seq,ko.rowid`,
    )
    .all(bookId, chapterId)
    .map((row): ConsolidatedObject => {
      const objectId = String(row.id);
      chapterSeqById.set(objectId, Number(row.chapter_seq));
      const lastVerdict = row.last_verdict as ConsolidatedObject['lastVerdict'];
      if (!row.is_orphaned)
        counts[
          row.status === 'disabled'
            ? 'disabled'
            : (lastVerdict ?? 'skippedOrUnassessed')
        ]++;
      const fsrsState = row.fsrs_state_json
        ? JSON.parse(String(row.fsrs_state_json))
        : null;
      return {
        objectId,
        objectType: row.object_type as ConsolidatedObject['objectType'],
        statement: String(row.statement),
        status: row.status as ConsolidatedObject['status'],
        importance: Number(row.importance),
        isOrphaned: !!row.is_orphaned,
        lastVerdict,
        lastRating: row.last_rating as ConsolidatedObject['lastRating'],
        dueAt: row.due_at as string | null,
        ...masteryAt(fsrsState, now, targetRetention),
        anchors: verify(JSON.parse(String(row.anchors_json))),
      };
    });
  const active = objects
    .filter((object) => !object.isOrphaned && object.status !== 'disabled')
    .sort((left, right) => right.importance - left.importance);
  const readCoverage: ChapterReadCoverage = readChapterReadCoverage(
    db,
    bookId,
    chapterId,
    objects
      .filter((object) => !object.isOrphaned && object.status !== 'disabled')
      .map((object) => object.objectId),
  );
  const recallMode: FreeRecallMode =
    readCoverage.checkpointCoverage >= SKELETON_COVERAGE_THRESHOLD
      ? 'skeleton'
      : 'full';
  const remediationTargets =
    recallMode === 'skeleton'
      ? selectRemediationTargets(
          readCoverage,
          active.map((object) => ({
            objectId: object.objectId,
            statement: object.statement,
            importance: object.importance,
            chapterSeq: chapterSeqById.get(object.objectId) ?? 0,
          })),
        )
      : [];
  const hiddenGraph = getHiddenGraphIds(db, bookId);
  const hiddenChildIds = new Set([
    ...(
      db
        .prepare(
          `SELECT ko.id FROM knowledge_objects ko JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id
           WHERE ko.book_id=? AND ${INACTIVE_CHAPTER_SQL}`,
        )
        .all(bookId) as Array<{ id: string }>
    ).map((row) => String(row.id)),
    ...hiddenGraph.l2,
  ]);
  const clusterRows = db
    .prepare(
      `SELECT ac.id,ac.cluster_seq,ac.claim,ac.importance,ac.stale,ac.child_object_ids_json,ac.anchors_json FROM argument_clusters ac JOIN book_chapters ch ON ch.id=ac.chapter_id AND ch.book_id=ac.book_id AND ${ACTIVE_CHAPTER_SQL} WHERE ac.book_id=? AND ac.chapter_id=? AND ac.is_orphaned=0 AND ${visibleL1Sql('ac')} ORDER BY ac.cluster_seq,ac.rowid`,
    )
    .all(bookId, chapterId);
  const skeletonClaims = clusterRows.map((row) => ({
    clusterId: String(row.id),
    claim: String(row.claim),
    importance: Number(row.importance),
  }));
  const clusters = clusterRows
    .map((row) => {
      const ids: string[] = JSON.parse(String(row.child_object_ids_json));
      const visibleIds = ids.filter((id) => !hiddenChildIds.has(id));
      const members = db
        .prepare(
          `SELECT count(*) AS evaluated FROM knowledge_objects ko
           LEFT JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id
           JOIN review_items ri ON ri.knowledge_object_id=ko.id AND ri.book_id=ko.book_id
           WHERE ko.book_id=? AND ko.id IN (SELECT value FROM json_each(?))
             AND (ch.id IS NULL OR (${ACTIVE_CHAPTER_SQL}))
             AND ko.status!='disabled' AND ko.is_orphaned=0 AND ri.last_verdict IS NOT NULL`,
        )
        .get(bookId, JSON.stringify(visibleIds));
      const rawAnchors: QuoteAnchor[] = JSON.parse(String(row.anchors_json));
      return {
        seq: Number(row.cluster_seq),
        rawAnchors,
        cluster: {
          clusterId: String(row.id),
          claim: String(row.claim),
          importance: Number(row.importance),
          stale: !!row.stale,
          totalObjects: visibleIds.length,
          evaluatedObjects: Number(members?.evaluated),
          anchors: verify(rawAnchors),
        },
      };
    })
    .sort((left, right) =>
      compareClustersByBookOrder(
        {
          anchors: left.rawAnchors,
          importance: left.cluster.importance,
          seq: left.seq,
          id: left.cluster.clusterId,
        },
        {
          anchors: right.rawAnchors,
          importance: right.cluster.importance,
          seq: right.seq,
          id: right.cluster.clusterId,
        },
      ),
    )
    .map(({ cluster }) => cluster);
  const weak = active.filter((object) => object.lastVerdict !== 'hit');
  const targets = (weak.length ? weak : active)
    .slice(0, 3)
    .map(({ objectId, statement }) => ({ objectId, statement }));
  const goal =
    pre.chapterGoal?.trim() ||
    pre.bookGoal?.trim() ||
    [...clusters]
      .filter((cluster) => !cluster.stale)
      .sort((left, right) => right.importance - left.importance)[0]?.claim ||
    active[0]?.statement ||
    '';
  const apply = snapshot('apply')?.apply ?? {
    goal,
    scenario: null,
    feedback: null,
    implementationIntention: null,
    draftAnswerText: '',
  };
  const guesses = pre.questions.flatMap((question) => {
    if (!question.existingAnswer?.trim()) return [];
    const anchors = verify(question.evidenceAnchors);
    return [
      {
        questionId: question.questionId,
        stem: question.stem,
        answerText: question.existingAnswer,
        evidenceAnchors: anchors.length
          ? anchors
          : objects
              .filter((object) =>
                question.coverageObjectIds.includes(object.objectId),
              )
              .flatMap((object) => object.anchors),
      },
    ];
  });
  const consolidation: ChapterConsolidationSummary = {
    verdictCounts: counts,
    objects,
    clusters,
    orphanedObjects: objects.filter((object) => object.isOrphaned),
    implementationIntention:
      statuses.apply === 'completed' ? apply.implementationIntention : null,
    completedMode: currentStep === 'consolidation' ? mode : null,
  };
  const rawPending = JSON.parse(recall?.pending_draft_json ?? 'null') as
    | (Omit<PendingRecallVerdict, 'recallMode' | 'exemptObjectIds'> & {
        recallMode?: FreeRecallMode;
        exemptObjectIds?: readonly string[];
      })
    | null;
  const pendingVerdict: PendingRecallVerdict | null = rawPending
    ? {
        ...rawPending,
        recallMode: rawPending.recallMode ?? 'full',
        exemptObjectIds: rawPending.exemptObjectIds ?? [],
      }
    : null;
  const plan: FreeRecallPlan = {
    mode: recallMode,
    checkpointCoverage: readCoverage.checkpointCoverage,
    remediationTargets,
    skeletonClaims:
      recallMode === 'skeleton'
        ? skeletonClaims.map(({ clusterId, claim }) => ({ clusterId, claim }))
        : [],
  };
  const state: PostReadingStateResponse = {
    bookId,
    chapterId,
    mode,
    currentStep,
    statuses,
    consolidation,
    checkpointCoverage: readCoverage.checkpointCoverage,
    prepared: !!db
      .prepare(
        `SELECT 1 FROM chapter_prep_states s JOIN book_chapters ch ON ch.id=s.chapter_id AND ch.book_id=s.book_id AND ${ACTIVE_CHAPTER_SQL} WHERE s.book_id=? AND s.chapter_id=? AND s.status IN ('ready','partial_available')`,
      )
      .get(bookId, chapterId),
    freeRecall: {
      draftAnswerText: recall?.answer_text ?? '',
      pendingVerdict,
      plan,
    },
    explain: snapshot('explain')?.explain ?? {
      targets,
      prompt: null,
      turns: [],
      summary: null,
      draftAnswerText: '',
    },
    apply,
    reclaim: {
      required: !exempt,
      autoSkipped: exempt,
      stance: pre.stanceAnswer
        ? {
            stem: pre.map?.stance?.stem ?? '',
            options: pre.map?.stance?.options ?? [],
            stanceKey: pre.stanceAnswer.stanceKey,
            reason: pre.stanceAnswer.reason,
          }
        : null,
      questions: guesses.length ? guesses : (pre.map?.questions ?? []),
      hasPreReadingGuesses: !!guesses.length,
      guesses,
      draftAnswerText: events.get('reclaim')?.answer_text ?? '',
    },
  };
  const revision = JSON.stringify([
    rows,
    objects.map(
      ({ objectId, statement, status, isOrphaned, lastVerdict, anchors }) => [
        objectId,
        statement,
        status,
        isOrphaned,
        lastVerdict,
        anchors,
      ],
    ),
    goal,
    guesses,
    pre.stanceAnswer,
    exempt,
    pre.map?.questions ?? [],
    readCoverage.checkpointCoverage,
    recallMode,
    readCoverage.hitObjectIds,
  ]);
  return { state, events, revision, readCoverage, skeletonClaims };
}
