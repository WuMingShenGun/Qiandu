import { reviewKeywordSchema } from './checkpoint-schemas.ts';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import { visibleL1Sql, visibleL2Sql } from './graph-corrections-sql.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import { createReviewLedger } from './review-ledger.ts';
import {
  closedQuestion,
  issueQuestion,
  pendingReview,
} from './review-question.ts';
import { activeBook, sessionError } from './reading-progress-service.ts';
import {
  computeRetrievability,
  REVIEW_UPCOMING_DEFAULT_LIMIT,
  REVIEW_UPCOMING_LIMIT_CAP,
  type ReviewSession,
  type ReviewQuestion,
  type SubmitReviewRequest,
  type SaveReviewDraftRequest,
  type NextReviewQuestionResponse,
  type FsrsCardState,
  type ReviewQueueSummaryResponse,
  type ReviewDraft,
  type CoverageObjectView,
  type QuestionSnapshot,
  type CloseReviewResponse,
  type ReviewUpcomingBucket,
  type ReviewUpcomingItem,
  type ReviewUpcomingResponse,
  mapVerdictToBaseRating,
  getReviewRatingSource,
  assertAnswerMode,
} from '@qiandu/shared';
import type { CapabilitiesService } from '../capabilities/capabilities-service.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { withImmediateTransaction } from '../db/database.ts';
import { createJudgmentService } from './fsrs-judgment-kernel.ts';
import { masteryAt } from './fsrs-write-service.ts';
import { learningModel } from './checkpoint-model.ts';
import { generateReviewVariant } from './review-variant.ts';
import { admitPool, dueGroups, type Cluster } from './review-queue.ts';
import { resolveFreezeState } from './review-freeze-service.ts';

interface Candidate {
  id: string;
  bookId: string;
  status: string;
  authorized: number;
  judgedAt: string;
  judgedDay: string | null;
  dueAt: string;
  postponedUntilAt: string | null;
  state: string;
  lastRating: string;
  firstReviewedAt: string | null;
}
function emptyDraft(): ReviewDraft {
  return {
    answerText: '',
    interactionMode: 'typed',
    judgments: [],
    keywords: [],
    keywordAnswerText: '',
    keywordJudgments: [],
    evidence: [],
    variant: null,
    variantQuestionId: null,
    variantFallback: false,
    variantAnswerText: '',
    variantJudgments: [],
    ratings: [],
  };
}
export function createReviewService(
  runtime: PrepRuntime,
  capabilities: CapabilitiesService,
) {
  const { db } = runtime;
  const { scheduler, timing } = createJudgmentService(runtime);
  const ledger = createReviewLedger(db);
  function queue(sessionId?: string) {
    const { nowIso, localDay, targetRetention } = timing({});
    const settings = capabilities.getCognitiveSettings();
    const freezeState = resolveFreezeState(settings, localDay);
    const { dailyTotal } = settings;
    const effectiveDailyNew = freezeState.effectiveDailyNew;
    ledger.expire(nowIso);
    const summary: ReviewQueueSummaryResponse = {
      localDay,
      dueCount: 0,
      newCount: 0,
      groupCount: 0,
      backlogCount: 0,
      waitingCount: 0,
      unauthorizedCount: 0,
      ...ledger.balance(localDay, effectiveDailyNew, dailyTotal),
      freezeState,
    };
    if (settings.vacationPausedAt !== null) return { summary };
    if (
      !capabilities.getCapabilities({ authenticated: true }).features.review
        .available
    )
      return { summary };
    const candidates = db
      .prepare(
        `SELECT k.id,k.book_id AS bookId,k.status,b.allow_outbound_content AS authorized,
 i.updated_at AS judgedAt,i.last_judged_local_day AS judgedDay,i.due_at AS dueAt,i.postponed_until_at AS postponedUntilAt,i.fsrs_state_json AS state,
 i.last_rating AS lastRating,i.first_reviewed_at AS firstReviewedAt
 FROM knowledge_objects k JOIN books b ON b.id=k.book_id JOIN review_items i ON i.knowledge_object_id=k.id AND i.book_id=k.book_id
 JOIN book_chapters ch ON ch.id=k.chapter_id AND ch.book_id=k.book_id AND ${ACTIVE_CHAPTER_SQL}
 WHERE b.deleted_at IS NULL AND b.reading_mode='cognitive' AND k.is_orphaned=0 AND k.status IN ('judged','scheduled')
 AND ${visibleL2Sql('k')}
 AND NOT EXISTS(SELECT 1 FROM review_deferrals d WHERE d.object_id=k.id AND d.local_day=?)`,
      )
      .all(localDay) as unknown as Candidate[];
    const byId = new Map(candidates.map((point) => [point.id, point]));
    const clusters: Cluster[] = db
      .prepare(
        `SELECT ac.id,ac.book_id,ac.importance,ac.child_object_ids_json FROM argument_clusters ac JOIN book_chapters ch ON ch.id=ac.chapter_id AND ch.book_id=ac.book_id AND ${ACTIVE_CHAPTER_SQL} WHERE ac.stale=0 AND ac.is_orphaned=0 AND ${visibleL1Sql('ac')}`,
      )
      .all()
      .map((row) => ({
        id: String(row.id),
        importance: Number(row.importance),
        ids: (JSON.parse(String(row.child_object_ids_json)) as string[]).filter(
          (id) => byId.get(id)?.bookId === row.book_id,
        ),
      }));
    const pool = candidates.filter(
      (point) => point.authorized && point.status === 'judged',
    );
    const admittedToday = Number(
      db
        .prepare(
          'SELECT count(*) AS n FROM review_items WHERE admitted_local_day=?',
        )
        .get(localDay)!.n,
    );
    const admitted =
      effectiveDailyNew > 0
        ? admitPool(
            pool.filter(
              (point) =>
                (point.judgedDay ?? point.judgedAt.slice(0, 10)) < localDay,
            ),
            clusters,
            effectiveDailyNew,
            Math.max(0, effectiveDailyNew - admittedToday),
          )
        : [];
    for (const [bookId, ids] of Map.groupBy(
      admitted,
      (id) => byId.get(id)!.bookId,
    )) {
      scheduler.admitInTx(bookId, ids, nowIso, localDay);
      for (const id of ids) byId.get(id)!.status = 'scheduled';
    }
    summary.waitingCount = pool.length - admitted.length;
    const leases = new Map(
      db
        .prepare('SELECT object_id,session_id FROM review_leases')
        .all()
        .map((row) => [row.object_id, row.session_id]),
    );
    let busy = false;
    const due = candidates.flatMap((point) => {
      if (
        point.status !== 'scheduled' ||
        point.dueAt > nowIso ||
        (point.postponedUntilAt !== null && point.postponedUntilAt > nowIso)
      )
        return [];
      const state: FsrsCardState = JSON.parse(point.state);
      if ((computeRetrievability(state, nowIso) ?? 1) > targetRetention)
        return [];
      if (!point.authorized) {
        summary.unauthorizedCount++;
        return [];
      }
      if (leases.has(point.id)) {
        if (leases.get(point.id) !== sessionId) busy = true;
        return [];
      }
      return [{ ...point, stability: state.stability }];
    });
    const groups = dueGroups(due, clusters);
    let first: (typeof groups)[number] | undefined;
    for (const group of groups) {
      // Deferred points can rejoin a truncated cluster. Keep due priority
      // and leave the overflow in the backlog under the five-point exception.
      if (effectiveDailyNew === 5) {
        let slots = summary.remainingNew - summary.newCount;
        group.points = group.points
          .filter((point) => {
            if (point.firstReviewedAt) return true;
            if (!slots) return false;
            slots--;
            return true;
          })
          .slice(0, summary.remainingTotal - summary.dueCount);
        if (!group.points.length) continue;
      }
      const added = group.points.filter(
        (point) => !point.firstReviewedAt,
      ).length;
      if (
        summary.dueCount + group.points.length > summary.remainingTotal ||
        summary.newCount + added > summary.remainingNew
      )
        continue;
      first ??= group;
      summary.dueCount += group.points.length;
      summary.newCount += added;
      summary.groupCount++;
    }
    summary.backlogCount = due.length - summary.dueCount;
    return { summary, first, busy };
  }
  function upcoming(
    input: { tzOffset?: number; limit?: number } = {},
  ): ReviewUpcomingResponse {
    const { nowIso, localDay, targetRetention, tzOffset } = timing({
      tzOffset: input.tzOffset,
    });
    const localDate = (iso: string) =>
      new Date(Date.parse(iso) + tzOffset * 60000).toISOString().slice(0, 10);
    const dayDiff = (fromDay: string, toDay: string) =>
      Math.round(
        (Date.parse(`${toDay}T00:00:00.000Z`) -
          Date.parse(`${fromDay}T00:00:00.000Z`)) /
          86_400_000,
      );
    const rows = db
      .prepare(
        `SELECT k.id AS objectId,k.book_id AS bookId,b.title AS bookTitle,k.chapter_id AS chapterId,
 ch.title AS chapterTitle,ch.chapter_index AS chapterIndex,k.statement AS statement,k.status AS status,
 i.due_at AS dueAt,i.fsrs_state_json AS state,i.last_rating AS lastRating
 FROM knowledge_objects k JOIN books b ON b.id=k.book_id
 JOIN review_items i ON i.knowledge_object_id=k.id AND i.book_id=k.book_id
 JOIN book_chapters ch ON ch.id=k.chapter_id AND ch.book_id=k.book_id AND ${ACTIVE_CHAPTER_SQL}
 WHERE b.deleted_at IS NULL AND b.reading_mode='cognitive' AND b.allow_outbound_content=1
 AND k.is_orphaned=0 AND k.status IN ('judged','scheduled') AND ${visibleL2Sql('k')}`,
      )
      .all() as unknown as Array<{
      objectId: string;
      bookId: string;
      bookTitle: string;
      chapterId: string;
      chapterTitle: string;
      chapterIndex: number;
      statement: string;
      status: 'judged' | 'scheduled';
      dueAt: string;
      state: string | null;
      lastRating: string | null;
    }>;
    const entries = rows.flatMap((row) => {
      const diff = dayDiff(localDay, localDate(row.dueAt));
      if (row.status === 'scheduled' && diff <= 0) return [];
      const bucket: ReviewUpcomingBucket =
        diff <= 1 ? 'tomorrow' : diff <= 7 ? 'next_7_days' : 'later';
      const state = row.state ? (JSON.parse(row.state) as FsrsCardState) : null;
      const needsRelearn = row.lastRating === 'again';
      const mastery = needsRelearn
        ? {
            masteryScore: null,
            masteryColor: 'red' as const,
            needsRelearn: true,
          }
        : { ...masteryAt(state, nowIso, targetRetention), needsRelearn: false };
      const item: ReviewUpcomingItem = {
        objectId: row.objectId,
        bookId: row.bookId,
        bookTitle: row.bookTitle,
        chapterId: row.chapterId,
        chapterTitle: row.chapterTitle,
        statement: row.statement,
        status: row.status,
        dueAt: row.dueAt,
        bucket,
        waitingForNextDayAdmission: row.status === 'judged',
        ...mastery,
      };
      return [{ item, chapterIndex: row.chapterIndex }];
    });
    const bucketOrder: Record<ReviewUpcomingBucket, number> = {
      tomorrow: 0,
      next_7_days: 1,
      later: 2,
    };
    const compare = (left: string, right: string) =>
      left < right ? -1 : left > right ? 1 : 0;
    entries.sort(
      (
        { item: left, chapterIndex: leftChapter },
        { item: right, chapterIndex: rightChapter },
      ) =>
        bucketOrder[left.bucket] - bucketOrder[right.bucket] ||
        Date.parse(left.dueAt) - Date.parse(right.dueAt) ||
        compare(left.bookId, right.bookId) ||
        leftChapter - rightChapter ||
        compare(left.objectId, right.objectId),
    );
    const items = entries.map(({ item }) => item);
    const counts = { tomorrow: 0, next_7_days: 0, later: 0 };
    for (const item of items) counts[item.bucket]++;
    const limit = Math.min(
      REVIEW_UPCOMING_LIMIT_CAP,
      input.limit ?? REVIEW_UPCOMING_DEFAULT_LIMIT,
    );
    return {
      localDay,
      total: items.length,
      counts,
      items: items.slice(0, limit),
    };
  }
  function authorize(bookId: string) {
    createCognitiveAiGate(db).assertBookAiAllowed(bookId);
    if (
      db.prepare('SELECT reading_mode FROM books WHERE id=?').get(bookId)
        ?.reading_mode !== 'cognitive'
    )
      sessionError(409, '请切回认知理解模式。');
    runtime.gateway.validateModelSelection({
      taskType: 'review',
      requestId: bookId,
    });
  }
  function activeSession() {
    const row = db
      .prepare(
        `SELECT s.id FROM review_sessions s JOIN learning_events e ON s.id=e.review_session_id JOIN books b ON b.id=e.book_id WHERE s.closed_at IS NULL AND ((e.pending_draft_json IS NOT NULL AND e.confirmed_at IS NULL) OR (e.event_type='review' AND e.confirmed_at IS NOT NULL AND e.state_write=0)) AND b.deleted_at IS NULL AND b.allow_outbound_content=1 AND b.reading_mode='cognitive' ORDER BY s.updated_at DESC,e.rowid DESC LIMIT 1`,
      )
      .get();
    return row ? session(String(row.id)) : null;
  }
  function session(id: string, closing = false): ReviewSession {
    const row = db
      .prepare(
        'SELECT id,started_at AS startedAt,updated_at AS updatedAt,closed_at AS closedAt FROM review_sessions WHERE id=?',
      )
      .get(id);
    if (!row) sessionError(404, 'Review session not found.');
    const pending = pendingReview(db, id);
    if (pending && closing) activeBook(db, pending.question.bookId);
    if (pending && !closing) authorize(pending.question.bookId);
    return {
      id,
      startedAt: String(row.startedAt),
      updatedAt: String(row.updatedAt),
      closedAt: row.closedAt ? String(row.closedAt) : null,
      current: pending ? closedQuestion(pending.question) : null,
      stage: pending?.stage ?? null,
      draft:
        pending?.stage === 'variant' && pending.draft?.variant
          ? {
              ...pending.draft,
              variant: {
                ...pending.draft.variant,
                answerPoints: [],
                evidenceAnchors: [],
              },
            }
          : pending
            ? (pending.draft ?? emptyDraft())
            : null,
    };
  }
  function next(id: string): NextReviewQuestionResponse {
    return withImmediateTransaction(db, () => {
      const active = session(id);
      if (active.closedAt) sessionError(409, 'Review session is closed.');
      const { summary, first, busy } = queue(id);
      if (summary.freezeState.vacationPausedAt !== null) {
        return { question: null, summary };
      }
      const notice = busy ? '这个点正在另一台设备上复习' : undefined;
      if (active.current || !first)
        return { question: active.current, summary, notice };
      const { clusterId, points } = first;
      const question = issueQuestion(
        db,
        id,
        clusterId,
        points[0]!.bookId,
        points.map((point) => point.id),
        timing({}),
      );
      ledger.reserve(
        id,
        question,
        new Set(
          points
            .filter((point) => !point.firstReviewedAt)
            .map((point) => point.id),
        ),
      );
      return {
        question: closedQuestion(question),
        summary: queue(id).summary,
        notice,
      };
    });
  }
  function reviewPoints(question: ReviewQuestion, draft: ReviewDraft) {
    return question.coverage.map(({ objectId, stateVersion, itemVersion }) => {
      const rating = draft.ratings.find((item) => item.objectId === objectId);
      if (!rating) sessionError(409, 'Review ratings are incomplete.');
      const judgment = draft.variantJudgments.find(
        (item) => item.objectId === objectId,
      );
      return {
        ...rating,
        stateVersion,
        itemVersion,
        explanation: judgment?.feedback ?? '',
      };
    });
  }
  function finish(id: string, token: string): { localDay: string };
  function finish(id: string, token?: undefined): CloseReviewResponse;
  function finish(
    id: string,
    token?: string,
  ): { localDay: string } | CloseReviewResponse {
    return withImmediateTransaction(db, () => {
      const time = timing({});
      const { nowIso, localDay } = time;
      const active = session(id, !token);
      const pending = pendingReview(db, id);
      let written: ReturnType<typeof scheduler.writeReviewInTx> | null = null;
      if (!token && pending?.stage === 'complete' && pending.draft) {
        authorize(pending.question.bookId);
        written = scheduler.writeReviewInTx({
          ...time,
          eventId: pending.eventId,
          sessionId: id,
          leaseToken: pending.question.leaseToken,
          bookId: pending.question.bookId,
          points: reviewPoints(pending.question, pending.draft),
        });
        if (written.statusCode === 200)
          ledger.consume(id, pending.question, nowIso, localDay);
      }
      if (token) {
        if (
          !pending ||
          pending.question.leaseToken !== token ||
          active.closedAt
        )
          sessionError(409, 'Review is unavailable.');
        const defer =
          db.prepare(`INSERT INTO review_deferrals(book_id,object_id,local_day)
 SELECT k.book_id,k.id,? FROM knowledge_objects k JOIN review_items i ON i.knowledge_object_id=k.id
 WHERE k.id=? AND k.state_version=? AND i.state_version=? AND NOT EXISTS (SELECT 1 FROM review_leases WHERE object_id=k.id AND token<>? AND expires_at>?)
 ON CONFLICT DO NOTHING`);
        for (const point of pending.question.coverage) {
          if (
            !defer.run(
              localDay,
              point.objectId,
              point.stateVersion,
              point.itemVersion,
              token,
              nowIso,
            ).changes
          )
            sessionError(409, 'Review is unavailable.');
        }
      }
      if (pending && written?.statusCode !== 409) {
        if (written?.statusCode !== 200) {
          ledger.release(id, pending.question.leaseToken);
          db.prepare(
            'UPDATE learning_events SET confirmed_at=?,pending_draft_json=NULL WHERE id=? AND confirmed_at IS NULL',
          ).run(nowIso, pending.eventId);
        }
      }
      if (!active.closedAt && written?.statusCode !== 409)
        db.prepare(
          'UPDATE review_sessions SET updated_at=?,closed_at=? WHERE id=?',
        ).run(nowIso, token ? null : nowIso, id);
      return token
        ? { localDay }
        : {
            session: session(id),
            ...(written && {
              results: written.statusCode === 200 ? written.results : undefined,
              statusCode: written.statusCode,
              message: written.statusCode === 409 ? written.message : undefined,
            }),
          };
    });
  }
  function submit(id: string, { leaseToken, ratings }: SubmitReviewRequest) {
    return withImmediateTransaction(db, () => {
      const time = timing({});
      ledger.expire(time.nowIso);
      const pending = pendingReview(db, id);
      if (!pending || pending.question.leaseToken !== leaseToken)
        sessionError(409, 'Review is unavailable.');
      const { question, draft, eventId } = pending;
      const { bookId, coverage } = question;
      authorize(bookId);
      if (
        pending.stage !== 'rating' ||
        !draft ||
        draft.ratings.length !== coverage.length ||
        ratings.length !== coverage.length
      )
        sessionError(409, 'Review has not completed server grading.');
      for (const saved of draft.ratings) {
        const submitted = ratings.find(
          (item) => item.objectId === saved.objectId,
        );
        if (
          !submitted ||
          submitted.verdict !== saved.verdict ||
          submitted.suggestedRating !== saved.suggestedRating ||
          submitted.finalRating !== saved.finalRating ||
          submitted.ratingSource !== saved.ratingSource
        )
          sessionError(409, 'Review ratings do not match the saved result.');
      }
      const results = scheduler.previewReviewInTx({
        ...time,
        eventId,
        sessionId: id,
        leaseToken,
        bookId,
        points: reviewPoints(question, draft),
      });
      if (!Array.isArray(results)) return results;
      const nextDraft = { ...draft, results };
      const changed = db
        .prepare(
          'UPDATE learning_events SET pending_draft_json=? WHERE id=? AND confirmed_at IS NULL AND review_lease_token=?',
        )
        .run(
          JSON.stringify({ ...pending, stage: 'complete', draft: nextDraft }),
          eventId,
          leaseToken,
        );
      if (changed.changes !== 1) sessionError(409, 'Review is unavailable.');
      db.prepare('UPDATE review_sessions SET updated_at=? WHERE id=?').run(
        time.nowIso,
        id,
      );
      return { session: session(id), results };
    });
  }
  function saveDraft(
    id: string,
    input: Omit<SaveReviewDraftRequest, 'draft'> & {
      draft: Partial<
        Pick<
          ReviewDraft,
          'answerText' | 'keywordAnswerText' | 'variantAnswerText'
        >
      >;
    },
  ) {
    return withImmediateTransaction(db, () => {
      const active = session(id);
      const pending = pendingReview(db, id);
      if (
        !pending ||
        pending.question.leaseToken !== input.leaseToken ||
        active.closedAt ||
        input.stage !== pending.stage
      )
        sessionError(409, 'Review is unavailable.');
      const { nowIso } = timing({});
      const draft = {
        ...(pending.draft ?? emptyDraft()),
        answerText: input.draft.answerText ?? pending.draft?.answerText ?? '',
        keywordAnswerText:
          input.draft.keywordAnswerText ??
          pending.draft?.keywordAnswerText ??
          '',
        variantAnswerText:
          input.draft.variantAnswerText ??
          pending.draft?.variantAnswerText ??
          '',
      };
      const next = { ...pending, draft };
      const written = db
        .prepare(
          'UPDATE learning_events SET pending_draft_json=?,answer_text=? WHERE id=? AND confirmed_at IS NULL AND review_lease_token=?',
        )
        .run(
          JSON.stringify(next),
          draft.answerText,
          pending.eventId,
          input.leaseToken,
        );
      if (written.changes !== 1) sessionError(409, 'Review is unavailable.');
      db.prepare('UPDATE review_sessions SET updated_at=? WHERE id=?').run(
        nowIso,
        id,
      );
      return { session: session(id) };
    });
  }

  function readStage(
    id: string,
    leaseToken: string,
    stage: ReviewSession['stage'],
  ) {
    const pending = pendingReview(db, id);
    if (
      !pending ||
      pending.stage !== stage ||
      pending.question.leaseToken !== leaseToken
    )
      sessionError(409, 'Review is unavailable.');
    authorize(pending.question.bookId);
    return { ...pending, draft: pending.draft ?? emptyDraft() };
  }
  function coverage(bookId: string, ids: readonly string[]) {
    const rows = db
      .prepare(
        `SELECT ko.id AS objectId,statement,object_type AS objectType,status,anchors_json AS anchors,chapter_id AS chapterId
         FROM knowledge_objects ko JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id AND ${ACTIVE_CHAPTER_SQL}
         WHERE ko.book_id=? AND ko.id IN (SELECT value FROM json_each(?)) AND ko.is_orphaned=0`,
      )
      .all(bookId, JSON.stringify(ids)) as Array<{
      objectId: string;
      statement: string;
      objectType: CoverageObjectView['objectType'];
      status: CoverageObjectView['status'];
      anchors: string;
      chapterId: string;
    }>;
    if (rows.length !== ids.length)
      sessionError(409, 'Review coverage changed.');
    const objects: CoverageObjectView[] = rows.map((row) => ({
      objectId: row.objectId,
      statement: row.statement,
      objectType: row.objectType,
      status: row.status,
      anchors: JSON.parse(row.anchors),
      lastVerdict: null,
      lastRating: null,
      dueAt: null,
    }));

    return { objects, chapterId: rows[0]!.chapterId };
  }
  type Pending = ReturnType<typeof readStage>;
  type Answer = import('@qiandu/shared').GradeReviewRequest;
  function reviewModel(
    pending: Pending,
    input: Answer,
    snapshot: QuestionSnapshot,
  ) {
    const { bookId } = pending.question;
    const { objects, chapterId } = coverage(bookId, snapshot.coverageObjectIds);
    return learningModel(
      runtime,
      bookId,
      chapterId,
      objects,
      { requestId: input.requestId },
      undefined,
      'review',
      snapshot,
    );
  }
  function judge(pending: Pending, input: Answer, snapshot: QuestionSnapshot) {
    return reviewModel(pending, input, snapshot).grade(input.answerText);
  }
  function omittedQuestion(pending: Pending, ids: string[]) {
    const snapshot = pending.question.snapshot;
    return {
      ...snapshot,
      coverageObjectIds: ids,
      answerPoints: snapshot.answerPoints.filter((point) =>
        ids.includes(point.objectId),
      ),
    };
  }
  async function advance(
    id: string,
    pending: Pending,
    stage: ReviewSession['stage'],
    draft: ReviewDraft,
  ) {
    const { bookId, snapshot, leaseToken } = pending.question;
    const targetIds = [...draft.judgments]
      .sort(
        (a, b) =>
          ['missed', 'partial', 'hit'].indexOf(a.verdict) -
          ['missed', 'partial', 'hit'].indexOf(b.verdict),
      )
      .map((item) => item.objectId);
    const prepared =
      stage === 'variant'
        ? (db
            .prepare(
              `SELECT q.id,stem,answer_points_json AS answerPoints,coverage_object_ids_json AS coverage,evidence_anchors_json AS evidence FROM questions q JOIN json_each(?) target ON target.value=json_extract(q.coverage_object_ids_json,'$[0]') JOIN book_chapters ch ON ch.id=q.chapter_id AND ch.book_id=q.book_id AND ${ACTIVE_CHAPTER_SQL} WHERE q.book_id=? AND q.question_type='variant' AND q.qc_status='passed' AND q.used_count=0 AND json_array_length(q.coverage_object_ids_json)=1 ORDER BY target.key,q.id LIMIT 1`,
            )
            .get(JSON.stringify(targetIds), bookId) as
            | {
                id: string;
                stem: string;
                answerPoints: string;
                coverage: string;
                evidence: string;
              }
            | undefined)
        : undefined;
    let variantId = prepared?.id ?? null;
    let variant: QuestionSnapshot | null = prepared
      ? {
          questionType: 'variant',
          stem: prepared.stem,
          answerPoints: JSON.parse(prepared.answerPoints),
          coverageObjectIds: JSON.parse(prepared.coverage),
          evidenceAnchors: JSON.parse(prepared.evidence),
        }
      : null;
    let chapterId = '';
    if (stage === 'variant' && !prepared) {
      const target = coverage(bookId, [targetIds[0]!]);
      chapterId = target.chapterId;
      const generated = await generateReviewVariant(
        runtime,
        bookId,
        chapterId,
        target.objects,
      );
      if (generated) {
        variant = generated.snapshot;
        variantId = generated.id;
      }
    }
    return withImmediateTransaction(db, () => {
      const current = readStage(id, leaseToken, pending.stage);
      if (current.eventId !== pending.eventId)
        sessionError(409, 'Review changed.');
      if (stage === 'variant') {
        if (
          prepared &&
          !db
            .prepare(
              'UPDATE questions SET used_count=1 WHERE id=? AND used_count=0',
            )
            .run(prepared.id).changes
        )
          sessionError(409, 'Variant already used.');
        if (
          variant &&
          db
            .prepare(
              `SELECT 1 FROM questions WHERE book_id=? AND question_type='variant' AND used_count>0 AND stem=? AND id<>?`,
            )
            .get(bookId, variant.stem, variantId)
        ) {
          variant = null;
          variantId = null;
        }
        variant ??= snapshot;
        if (!prepared && variantId)
          db.prepare(
            "INSERT INTO questions(id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,question_version,qc_status,used_count,created_at) VALUES(?,?,?,?,'variant',?,?,?,?,1,'passed',1,?)",
          ).run(
            variantId,
            pending.question.bookId,
            chapterId,
            null,
            variant.stem,
            JSON.stringify(variant.answerPoints),
            JSON.stringify(variant.coverageObjectIds),
            JSON.stringify(variant.evidenceAnchors),
            runtime.clock.toIsoString(),
          );

        draft = {
          ...draft,
          variant,
          variantQuestionId: variantId,
          variantFallback: !variantId,
        };
      }
      db.prepare(
        'UPDATE learning_events SET pending_draft_json=?,answer_text=? WHERE id=? AND confirmed_at IS NULL',
      ).run(
        JSON.stringify({ ...current, stage, draft }),
        draft.answerText,
        current.eventId,
      );
      db.prepare('UPDATE review_sessions SET updated_at=? WHERE id=?').run(
        runtime.clock.toIsoString(),
        id,
      );
      return { session: session(id) };
    });
  }
  async function gradeRecall(id: string, input: Answer) {
    const pending = readStage(id, input.leaseToken, 'recall');
    const { pointJudgments: judgments } = await judge(
      pending,
      input,
      pending.question.snapshot,
    );
    const miss = judgments.filter((point) => point.verdict !== 'hit');
    let keywords: string[] = [];
    if (miss.length) {
      const omitted = omittedQuestion(
        pending,
        miss.map((point) => point.objectId),
      );
      const generated = await reviewModel(
        pending,
        { ...input, requestId: input.requestId + '_keywords' },
        omitted,
      ).invoke(
        'review-keywords',
        reviewKeywordSchema(
          omitted.answerPoints.map((point) => point.text.trim()),
          miss.flatMap((point) => [
            point.statement,
            ...point.evidenceAnchors.map((anchor) => anchor.quote),
          ]),
        ),
        {},
      );
      keywords = generated.value;
    }
    const allMature =
      pending.question.coverage.length > 0 &&
      pending.question.coverage.every((point) => point.reps >= 1);
    const ratings =
      miss.length === 0 && allMature
        ? judgments.map((point) => ({
            objectId: point.objectId,
            verdict: 'hit' as const,
            suggestedRating: mapVerdictToBaseRating('hit'),
            finalRating: 'good' as const,
            ratingSource: 'user_confirmed' as const,
          }))
        : [];
    const draft: ReviewDraft = {
      ...emptyDraft(),
      answerText: input.answerText,
      judgments,
      keywords,
      evidence: judgments.flatMap((point) => point.evidenceAnchors),
      ratings,
      ...(miss.length === 0 && allMature && { variantSkippedByMastery: true }),
    };
    return advance(
      id,
      pending,
      miss.length ? 'keywords' : allMature ? 'rating' : 'variant',
      draft,
    );
  }
  function mentalReveal(id: string, leaseToken: string) {
    return withImmediateTransaction(db, () => {
      const pending = readStage(id, leaseToken, 'recall');
      const anchors = [
        ...pending.question.snapshot.evidenceAnchors,
        ...pending.question.coverage.flatMap((point) => point.anchors),
      ];
      const evidence = [
        ...new Map(
          anchors.map((anchor) => [
            `${anchor.physicalPage}:${anchor.quote}`,
            anchor,
          ]),
        ).values(),
      ];
      const ratings = pending.question.coverage.map((point) => ({
        objectId: point.objectId,
        verdict: 'hit' as const,
        suggestedRating: 'good' as const,
        finalRating: 'good' as const,
        ratingSource: 'user_self_rated' as const,
      }));
      const draft: ReviewDraft = {
        ...emptyDraft(),
        interactionMode: 'mental_flash',
        evidence,
        ratings,
      };
      const updated = { ...pending, stage: 'rating' as const, draft };
      const written = db
        .prepare(
          'UPDATE learning_events SET answer_mode=?,answer_text=?,pending_draft_json=? WHERE id=? AND confirmed_at IS NULL AND review_lease_token=?',
        )
        .run(
          assertAnswerMode('mental_self_check'),
          '',
          JSON.stringify(updated),
          pending.eventId,
          leaseToken,
        );
      if (written.changes !== 1) sessionError(409, 'Review is unavailable.');
      db.prepare('UPDATE review_sessions SET updated_at=? WHERE id=?').run(
        runtime.clock.toIsoString(),
        id,
      );
      return { session: session(id) };
    });
  }
  async function keywordSubmit(id: string, input: Answer) {
    const pending = readStage(id, input.leaseToken, 'keywords');
    const missed = pending.draft.judgments
      .filter((point) => point.verdict !== 'hit')
      .map((point) => point.objectId);
    const { pointJudgments: keywordJudgments } = await judge(
      pending,
      input,
      omittedQuestion(pending, missed),
    );
    return advance(
      id,
      pending,
      keywordJudgments.some((point) => point.verdict !== 'hit')
        ? 'evidence'
        : 'variant',
      {
        ...pending.draft,
        keywordAnswerText: input.answerText,
        keywordJudgments,
      },
    );
  }
  function advanceEvidenceToVariant(id: string, leaseToken: string) {
    const pending = readStage(id, leaseToken, 'evidence');
    return advance(id, pending, 'variant', pending.draft);
  }
  async function variantSubmit(id: string, input: Answer) {
    const pending = readStage(id, input.leaseToken, 'variant');
    const { variant } = pending.draft;
    if (!variant) sessionError(409, 'Missing variant.');
    const judged = await judge(pending, input, variant);
    const ratings = pending.draft.judgments.map(
      ({ objectId, verdict: recall }) => {
        const transfer =
          judged.pointJudgments.find((point) => point.objectId === objectId)
            ?.verdict ?? recall;
        const verdict: import('@qiandu/shared').PointVerdict = [
          recall,
          transfer,
        ].includes('missed')
          ? 'missed'
          : [recall, transfer].includes('partial')
            ? 'partial'
            : 'hit';
        const suggestedRating = mapVerdictToBaseRating(verdict);
        return {
          objectId,
          verdict,
          suggestedRating,
          finalRating: suggestedRating,
          ratingSource: 'user_confirmed' as const,
        };
      },
    );
    return advance(id, pending, 'rating', {
      ...pending.draft,
      variantAnswerText: input.answerText,
      variantJudgments: judged.pointJudgments,
      ratings,
    });
  }
  function saveRatings(
    id: string,
    leaseToken: string,
    ratings: ReviewDraft['ratings'],
  ) {
    return withImmediateTransaction(db, () => {
      const pending = pendingReview(db, id);
      if (
        !pending ||
        !['rating', 'complete'].includes(pending.stage ?? '') ||
        pending.question.leaseToken !== leaseToken ||
        !pending.draft ||
        ratings.length !== pending.question.coverage.length
      )
        sessionError(409, 'Review unavailable.');
      authorize(pending.question.bookId);
      const ids = new Set(
        pending.question.coverage.map((point) => point.objectId),
      );
      const saved = ratings.map((value) => {
        if (!ids.delete(value.objectId)) sessionError(400, 'Invalid coverage.');
        const model = pending.draft!.ratings.find(
          (item) => item.objectId === value.objectId,
        );
        if (
          !model ||
          value.verdict !== model.verdict ||
          value.suggestedRating !== model.suggestedRating
        )
          sessionError(400, 'Invalid suggestion.');
        const verdict =
          pending.draft!.interactionMode === 'mental_flash'
            ? value.finalRating === 'again'
              ? ('missed' as const)
              : value.finalRating === 'hard'
                ? ('partial' as const)
                : ('hit' as const)
            : model.verdict;
        return {
          ...model,
          verdict,
          finalRating: value.finalRating,
          ratingSource:
            pending.draft!.interactionMode === 'mental_flash'
              ? ('user_self_rated' as const)
              : getReviewRatingSource(value.finalRating, model.suggestedRating),
        };
      });
      if (ids.size) sessionError(400, 'Incomplete coverage.');
      let draft = { ...pending.draft, ratings: saved };
      if (pending.stage === 'complete') {
        const time = timing({});
        const results = scheduler.previewReviewInTx({
          ...time,
          eventId: pending.eventId,
          sessionId: id,
          leaseToken,
          bookId: pending.question.bookId,
          points: reviewPoints(pending.question, draft),
        });
        if (!Array.isArray(results)) return results;
        draft = { ...draft, results };
      }
      const updated = { ...pending, draft };
      db.prepare(
        'UPDATE learning_events SET pending_draft_json=? WHERE id=? AND confirmed_at IS NULL',
      ).run(JSON.stringify(updated), pending.eventId);
      return { session: session(id) };
    });
  }
  return {
    activeSession,
    gradeRecall,
    mentalReveal,
    keywordSubmit,
    advanceEvidenceToVariant,
    variantSubmit,
    saveRatings,
    submit,
    finish,
    saveDraft,
    session: (id: string) => session(id),
    summary: () => withImmediateTransaction(db, queue).summary,
    upcoming,
    next,
    start: () =>
      withImmediateTransaction(db, () => ({
        session: session(
          scheduler.startReviewSessionInTx(runtime.clock.toIsoString()),
        ),
      })),
  };
}
