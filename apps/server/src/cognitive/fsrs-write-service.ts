import { createReviewLedger } from './review-ledger.ts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  applyCheckpointAdjustment,
  computeMasteryColor,
  computeMasteryScore,
  computeRetrievability,
  createInitialFsrsCardState,
  resolvePostJudgmentStatus,
  scheduleFsrsReview,
  scheduleSameDayOverwrite,
  type CheckpointPointResult,
  type CheckpointRating,
  type FsrsCardState,
  type FsrsRating,
  type ReviewPointResult,
  type RatingSource,
  type KnowledgeObjectStatus,
  type PointAdjustmentAction,
  type PointVerdict,
  getReviewRatingSource,
} from '@qiandu/shared';
import { sessionError } from './reading-progress-service.ts';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import { visibleL2Sql } from './graph-corrections-sql.ts';

interface Judgment {
  objectId: string;
  verdict: PointVerdict;
  suggestedRating: CheckpointRating;
  adjustmentAction: PointAdjustmentAction;
}

interface ScheduleInput {
  bookId: string;
  localDay: string;
  nowIso: string;
  targetRetention: number;
  points: readonly Judgment[];
  baselines?: Record<string, FsrsCardState>;
}

interface ReviewJudgment extends Omit<Judgment, 'adjustmentAction'> {
  ratingSource?: RatingSource;
  stateVersion: number;
  itemVersion: number;
  explanation: string;
  finalRating: FsrsRating;
}

type ReviewInput = Omit<ScheduleInput, 'points'> & {
  eventId: string;
  sessionId: string;
  leaseToken: string;
  points: readonly ReviewJudgment[];
};

function schedulePoint(
  row: Record<string, unknown>,
  finalRating: FsrsRating,
  {
    localDay,
    nowIso,
    targetRetention,
  }: Pick<ScheduleInput, 'localDay' | 'nowIso' | 'targetRetention'>,
) {
  const sameDay = row.last_judged_local_day === localDay;
  const raw = sameDay ? row.baseline_before_today_json : row.fsrs_state_json;
  if (sameDay && !raw) sessionError(409, 'Missing same-day baseline.');
  const baseline: FsrsCardState = raw
    ? JSON.parse(String(raw))
    : createInitialFsrsCardState(nowIso);
  const review = { rating: finalRating, nowIso, targetRetention };
  const scheduled = sameDay
    ? scheduleSameDayOverwrite({
        ...review,
        baselineBeforeToday: baseline,
      })
    : scheduleFsrsReview({ ...review, state: baseline });
  return scheduled;
}

export function masteryAt(
  state: FsrsCardState | null,
  nowIso: string,
  targetRetention: number,
) {
  const value = state && computeRetrievability(state, nowIso);
  return {
    masteryScore: computeMasteryScore(value),
    masteryColor: computeMasteryColor(value, targetRetention),
  };
}

export function createFsrsWriteService(db: DatabaseSync) {
  function previewAdjustments({
    bookId,
    localDay,
    nowIso,
    targetRetention,
    points,
    baselines,
  }: ScheduleInput) {
    const book = db
      .prepare(
        `SELECT active_l2_denominator,per_book_ratio,
      (SELECT count(*) FROM knowledge_objects ko JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id AND ${ACTIVE_CHAPTER_SQL} WHERE ko.book_id=books.id AND ko.status IN ('judged','scheduled') AND ko.is_orphaned=0 AND ${visibleL2Sql('ko')}) AS active
      FROM books JOIN runtime_settings ON runtime_settings.id=1 WHERE books.id=? AND deleted_at IS NULL`,
      )
      .get(bookId);
    if (!book) sessionError(404, 'Book not found.');
    const read =
      db.prepare(`SELECT ko.state_version AS object_version, ri.state_version AS item_version,status,fsrs_state_json,baseline_before_today_json,last_judged_local_day
      FROM knowledge_objects ko LEFT JOIN review_items ri ON ri.knowledge_object_id=ko.id AND ri.book_id=ko.book_id
      WHERE ko.book_id=? AND ko.id=? AND ko.is_orphaned=0`);
    if (new Set(points.map((point) => point.objectId)).size !== points.length)
      sessionError(400, 'Duplicate judgment.');
    let active = Number(book.active);
    const entries = points.map((point) => {
      const { objectId, suggestedRating, adjustmentAction } = point;
      if (
        !['again', 'hard', 'good'].includes(suggestedRating) ||
        !['accept', 'downgrade_one', 'disable'].includes(adjustmentAction)
      )
        sessionError(400, 'Invalid rating or adjustment.');
      const row = read.get(bookId, objectId);
      if (!row) sessionError(409, 'Coverage object unavailable.');
      const status = row.status as KnowledgeObjectStatus;
      const action = status === 'disabled' ? 'disable' : adjustmentAction;
      if (
        action === 'disable' &&
        (status === 'scheduled' || status === 'judged')
      )
        active--;
      return { point, row, status, action };
    });
    const schedulerBefore: Record<string, FsrsCardState> = {};
    const schedulerAfter: Record<string, FsrsCardState> = {};
    const results = entries.map(
      ({ point, row, status, action }): CheckpointPointResult => {
        const { objectId, suggestedRating } = point;
        const { finalRating } = applyCheckpointAdjustment(
          suggestedRating,
          action,
        );
        let finalStatus = status;
        if (!finalRating) finalStatus = 'disabled';
        else {
          if (status === 'candidate') {
            finalStatus = resolvePostJudgmentStatus({
              currentActiveCount: active,
              bookDenominator: Number(book.active_l2_denominator),
              perBookRatio: Number(book.per_book_ratio),
            });
            if (finalStatus === 'judged') active++;
          }
          const scheduled = baselines
            ? (() => {
                const baseline = baselines[objectId];
                if (!baseline) sessionError(409, 'Missing confirmed baseline.');
                return scheduleFsrsReview({
                  rating: finalRating,
                  nowIso,
                  targetRetention,
                  state: baseline,
                });
              })()
            : schedulePoint(row, finalRating, {
                localDay,
                nowIso,
                targetRetention,
              });
          schedulerBefore[objectId] = scheduled.before;
          schedulerAfter[objectId] = scheduled.after;
        }
        const after = schedulerAfter[objectId] ?? null;
        return {
          objectId,
          finalRating,
          finalStatus,
          stateWrite: !!after,
          dueAt: after?.due ?? null,
          ratingSource: !after
            ? null
            : action === 'downgrade_one' && finalRating !== suggestedRating
              ? 'user_downgraded'
              : 'user_confirmed',
          ...masteryAt(after, nowIso, targetRetention),
        };
      },
    );
    return {
      results,
      schedulerBefore,
      schedulerAfter,
      versions: entries.map(({ row }) => ({
        stateVersion: Number(row.object_version),
        itemVersion: Number(row.item_version),
      })),
      previewDueByObjectId: Object.fromEntries(
        results.map((result) => [result.objectId, result.dueAt]),
      ),
    };
  }

  function writeInTx(input: ScheduleInput & { eventId: string }) {
    if (!db.isTransaction)
      throw new Error('Expected a learning event transaction.');
    const scheduled = previewAdjustments(input);
    persist(input, scheduled);
    return scheduled;
  }

  function persist(
    input: (ScheduleInput & { eventId: string }) | ReviewInput,
    scheduled: {
      versions: readonly { stateVersion: number; itemVersion: number }[];
      results: readonly (Omit<CheckpointPointResult, 'finalRating'> & {
        finalRating: FsrsRating | null;
      })[];
      schedulerBefore: Record<string, FsrsCardState>;
      schedulerAfter: Record<string, FsrsCardState>;
    },
  ) {
    const { bookId, nowIso, localDay, eventId } = input;
    const update = db.prepare(
      'UPDATE knowledge_objects SET status=?,state_version=state_version+1,updated_at=? WHERE book_id=? AND id=? AND is_orphaned=0 AND state_version=?',
    );
    const upsert =
      db.prepare(`INSERT INTO review_items (id,book_id,knowledge_object_id,fsrs_state_json,baseline_before_today_json,
      last_judged_local_day,due_at,last_verdict,last_rating,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(knowledge_object_id) DO UPDATE SET fsrs_state_json=excluded.fsrs_state_json,
      baseline_before_today_json=excluded.baseline_before_today_json,last_judged_local_day=excluded.last_judged_local_day,
      due_at=excluded.due_at,last_verdict=excluded.last_verdict,last_rating=excluded.last_rating,
      baseline_easy=CASE WHEN last_judged_local_day=excluded.last_judged_local_day THEN baseline_easy ELSE consecutive_easy END,
      consecutive_easy=?,is_stabilized=?,first_reviewed_at=coalesce(first_reviewed_at,?),state_version=review_items.state_version+1,updated_at=excluded.updated_at WHERE review_items.state_version=? AND review_items.book_id=excluded.book_id RETURNING id`);
    const log =
      db.prepare(`INSERT INTO review_logs (id,book_id,review_item_id,learning_event_id,rating,rating_source,
      scheduler_before_json,scheduler_after_json,local_day,reviewed_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
    scheduled.results.forEach((result, index) => {
      const { objectId, finalRating, finalStatus, ratingSource, dueAt } =
        result;
      const { stateVersion, itemVersion } = scheduled.versions[index]!;
      if (
        update.run(finalStatus, nowIso, bookId, objectId, stateVersion)
          .changes !== 1
      )
        sessionError(409, 'Object version changed.');
      if (!result.stateWrite) return;
      const before = JSON.stringify(scheduled.schedulerBefore[objectId]);
      const after = JSON.stringify(scheduled.schedulerAfter[objectId]);
      const item = upsert.get(
        randomUUID(),
        bookId,
        objectId,
        after,
        before,
        localDay,
        dueAt,
        input.points[index]!.verdict,
        finalRating,
        nowIso,
        nowIso,
        'consecutiveEasy' in result ? Number(result.consecutiveEasy) : 0,
        Number('isStabilized' in result && result.isStabilized),
        'consecutiveEasy' in result ? nowIso : null,
        itemVersion,
      );
      if (!item) sessionError(409, 'Review item version changed.');
      log.run(
        randomUUID(),
        bookId,
        String(item.id),
        eventId,
        finalRating,
        ratingSource,
        before,
        after,
        localDay,
        nowIso,
      );
    });
  }

  function reviewEntries(input: ReviewInput) {
    const { bookId, points, eventId, nowIso } = input;
    const read =
      db.prepare(`SELECT ri.*,ko.state_version AS object_version,ko.statement AS statement FROM knowledge_objects ko
      JOIN review_items ri ON ri.knowledge_object_id=ko.id AND ri.book_id=ko.book_id
      JOIN books b ON b.id=ko.book_id WHERE ko.book_id=? AND ko.id=? AND ko.status='scheduled'
      AND ko.is_orphaned=0 AND b.deleted_at IS NULL`);
    // Check all members under BEGIN IMMEDIATE before writing any part of a group.
    const entries = points.map((point) => ({
      point,
      row: read.get(bookId, point.objectId),
    }));
    if (
      entries.some(
        ({ point, row }) =>
          row?.object_version !== point.stateVersion ||
          row.state_version !== point.itemVersion,
      )
    ) {
      const rejected = db
        .prepare(
          `UPDATE learning_events SET state_write=0,confirmed_at=?,pending_draft_json=NULL
        WHERE id=? AND book_id=? AND event_type='review' AND confirmed_at IS NULL AND state_write=0`,
        )
        .run(nowIso, eventId, bookId);
      if (rejected.changes !== 1)
        sessionError(409, 'Review is already closed.');
      createReviewLedger(db).release(input.sessionId, input.leaseToken);
      // Commit the rejected event and releases before sending HTTP 409.
      return {
        statusCode: 409 as const,
        code: 'SUBMISSION_CONFLICT' as const,
        message: '这个点已在另一台设备上完成',
      };
    }
    return entries;
  }
  function writeReviewInTx(input: ReviewInput) {
    if (!db.isTransaction) throw new Error('Expected a review transaction.');
    const { eventId, bookId, nowIso, localDay, points, targetRetention } =
      input;
    const ratings: FsrsRating[] = ['again', 'hard', 'good', 'easy'];
    if (
      !points.length ||
      new Set(points.map((point) => point.objectId)).size !== points.length
    )
      sessionError(400, 'Invalid review coverage.');
    const event = db
      .prepare(
        `SELECT e.object_ids_json FROM learning_events e
      JOIN review_sessions s ON s.id=e.review_session_id
      JOIN books b ON b.id=e.book_id
      WHERE e.id=? AND e.book_id=? AND e.review_session_id=? AND e.review_lease_token=? AND e.event_type='review'
      AND e.confirmed_at IS NULL AND e.state_write=0 AND s.closed_at IS NULL AND b.deleted_at IS NULL`,
      )
      .get(eventId, bookId, input.sessionId, input.leaseToken);
    if (!event) sessionError(409, 'Review is unavailable or already closed.');
    const coverage: unknown = JSON.parse(String(event.object_ids_json));
    const ids = new Set(points.map((point) => point.objectId));
    if (
      !Array.isArray(coverage) ||
      coverage.length !== ids.size ||
      !coverage.every((id) => ids.delete(id))
    )
      sessionError(409, 'Review coverage changed.');
    const schedulerBefore: Record<string, FsrsCardState> = {};
    const schedulerAfter: Record<string, FsrsCardState> = {};
    const entries = reviewEntries(input);
    if (!Array.isArray(entries)) return entries;
    const results = entries.map(
      ({
        point: { objectId, verdict, suggestedRating, finalRating },
        row,
      }): ReviewPointResult => {
        if (
          !ratings.includes(finalRating) ||
          !ratings.slice(0, 3).includes(suggestedRating)
        )
          sessionError(400, 'Invalid review rating.');
        if (!row) sessionError(409, 'Coverage object unavailable.');
        const { before, after } = schedulePoint(row, finalRating, input);
        schedulerBefore[objectId] = before;
        schedulerAfter[objectId] = after;
        const prior =
          row.last_judged_local_day === localDay
            ? row.baseline_easy
            : row.consecutive_easy;
        const consecutiveEasy = finalRating === 'easy' ? Number(prior) + 1 : 0;
        const ratingSource: RatingSource =
          points.find((point) => point.objectId === objectId)!.ratingSource ===
          'user_self_rated'
            ? 'user_self_rated'
            : getReviewRatingSource(finalRating, suggestedRating);
        return {
          objectId,
          statement: String(row.statement),
          verdict,
          suggestedRating,
          finalRating,
          ratingSource,
          consecutiveEasy,
          isStabilized: consecutiveEasy >= 3 && after.scheduledDays > 90,
          stateWrite: true,
          finalStatus: 'scheduled' as const,
          dueAt: after.due,
          ...masteryAt(after, nowIso, targetRetention),
        };
      },
    );
    persist(input, {
      results,
      schedulerBefore,
      schedulerAfter,
      versions: points,
    });
    const judgments = points.map((point, index) => ({
      ...point,
      modelSuggestedRating: point.suggestedRating,
      adjustment: null,
      ...results[index],
    }));
    const updated = db
      .prepare(
        `UPDATE learning_events SET point_judgments_json=?,state_write=1,scheduler_before_json=?,scheduler_after_json=?,
      confirmed_at=?,pending_draft_json=NULL,final_rating=?,rating_source=? WHERE id=? AND book_id=? AND event_type='review' AND confirmed_at IS NULL
      AND review_session_id IN (SELECT id FROM review_sessions WHERE closed_at IS NULL)`,
      )
      .run(
        JSON.stringify(judgments),
        JSON.stringify(schedulerBefore),
        JSON.stringify(schedulerAfter),
        nowIso,
        results.length === 1 ? results[0]!.finalRating : null,
        results.length === 1 ? results[0]!.ratingSource : null,
        eventId,
        bookId,
      );
    if (updated.changes !== 1) sessionError(409, 'Review is already closed.');
    return { statusCode: 200 as const, eventId, results };
  }

  function previewReviewInTx(input: ReviewInput) {
    if (!db.isTransaction) throw new Error('Expected a review transaction.');
    const entries = reviewEntries(input);
    if (!Array.isArray(entries)) return entries;
    return entries.map(({ point, row }) => {
      if (!row) sessionError(409, 'Coverage object unavailable.');
      const { before, after } = schedulePoint(row, point.finalRating, input);
      const prior =
        row.last_judged_local_day === input.localDay
          ? Number(row.baseline_easy)
          : Number(row.consecutive_easy);
      const consecutiveEasy = point.finalRating === 'easy' ? prior + 1 : 0;
      return {
        objectId: point.objectId,
        statement: String(row.statement),
        verdict: point.verdict,
        suggestedRating: point.suggestedRating,
        finalRating: point.finalRating,
        ratingSource:
          point.ratingSource === 'user_self_rated'
            ? 'user_self_rated'
            : getReviewRatingSource(point.finalRating, point.suggestedRating),
        consecutiveEasy,
        isStabilized: consecutiveEasy >= 3 && after.scheduledDays > 90,
        stateWrite: false as const,
        finalStatus: 'scheduled' as const,
        dueAt: after.due,
        ...masteryAt(after, input.nowIso, input.targetRetention),
        schedulerBefore: before,
        schedulerAfter: after,
      };
    });
  }
  function startReviewSessionInTx(nowIso: string) {
    if (!db.isTransaction) throw new Error('Expected a review transaction.');
    const id = randomUUID();
    db.prepare(
      'INSERT INTO review_sessions(id,started_at,updated_at) VALUES (?,?,?)',
    ).run(id, nowIso, nowIso);
    return id;
  }

  function admitInTx(
    bookId: string,
    objectIds: readonly string[],
    nowIso: string,
    localDay: string,
  ) {
    if (!db.isTransaction) throw new Error('Expected a review transaction.');
    const admit =
      db.prepare(`UPDATE knowledge_objects SET status='scheduled',updated_at=?,state_version=state_version+1
      WHERE book_id=? AND id=? AND status='judged' AND is_orphaned=0
      AND EXISTS (SELECT 1 FROM books WHERE id=knowledge_objects.book_id AND deleted_at IS NULL)
      AND EXISTS (SELECT 1 FROM review_items WHERE knowledge_object_id=knowledge_objects.id)`);
    const mark = db.prepare(
      'UPDATE review_items SET admitted_local_day=? WHERE book_id=? AND knowledge_object_id=?',
    );
    for (const id of objectIds) {
      if (admit.run(nowIso, bookId, id).changes !== 1)
        sessionError(409, 'Coverage object unavailable.');
      mark.run(localDay, bookId, id);
    }
  }

  function writeOfflineMentalReviewInTx(input: {
    readonly bookId: string;
    readonly objectId: string;
    readonly eventId: string;
    readonly rating: FsrsRating;
    readonly offlineReviewedAt: string;
    readonly localDay: string;
    readonly targetRetention: number;
    readonly expectedObjectVersion: number;
    readonly expectedItemVersion: number;
  }) {
    if (!db.isTransaction) throw new Error('Expected a review transaction.');
    const row = db
      .prepare(
        `SELECT ko.status, ko.statement,
                ri.fsrs_state_json, ri.baseline_before_today_json,
                ri.last_judged_local_day, ri.consecutive_easy, ri.baseline_easy
         FROM knowledge_objects ko
         JOIN review_items ri ON ri.knowledge_object_id = ko.id AND ri.book_id = ko.book_id
         WHERE ko.book_id = ? AND ko.id = ? AND ko.is_orphaned = 0`,
      )
      .get(input.bookId, input.objectId) as Record<string, unknown> | undefined;
    if (!row) sessionError(409, 'Coverage object unavailable.');

    const sameDay = row.last_judged_local_day === input.localDay;
    const rawState =
      sameDay && row.baseline_before_today_json
        ? row.baseline_before_today_json
        : row.fsrs_state_json;
    const baseline: FsrsCardState = rawState
      ? (JSON.parse(String(rawState)) as FsrsCardState)
      : createInitialFsrsCardState(input.offlineReviewedAt);
    const review = {
      rating: input.rating,
      nowIso: input.offlineReviewedAt,
      targetRetention: input.targetRetention,
    };
    const { before, after } =
      sameDay && row.baseline_before_today_json
        ? scheduleSameDayOverwrite({ ...review, baselineBeforeToday: baseline })
        : scheduleFsrsReview({ ...review, state: baseline });

    const verdict: PointVerdict =
      input.rating === 'again'
        ? 'missed'
        : input.rating === 'hard'
          ? 'partial'
          : 'hit';
    const prior = sameDay
      ? Number(row.baseline_easy ?? 0)
      : Number(row.consecutive_easy ?? 0);
    const consecutiveEasy = input.rating === 'easy' ? prior + 1 : 0;
    const isStabilized = consecutiveEasy >= 3 && after.scheduledDays > 90;
    const finalStatus = String(row.status) as KnowledgeObjectStatus;
    const result = {
      objectId: input.objectId,
      statement: String(row.statement),
      verdict,
      suggestedRating: (input.rating === 'easy'
        ? 'good'
        : input.rating) as Exclude<FsrsRating, 'easy'>,
      finalRating: input.rating,
      ratingSource: 'user_self_rated' as const,
      consecutiveEasy,
      isStabilized,
      stateWrite: true,
      finalStatus,
      dueAt: after.due,
      ...masteryAt(after, input.offlineReviewedAt, input.targetRetention),
    };

    persist(
      {
        bookId: input.bookId,
        eventId: input.eventId,
        localDay: input.localDay,
        nowIso: input.offlineReviewedAt,
        targetRetention: input.targetRetention,
        points: [
          {
            objectId: input.objectId,
            verdict,
            suggestedRating: result.suggestedRating,
            adjustmentAction: 'accept',
          },
        ],
      },
      {
        results: [result],
        schedulerBefore: { [input.objectId]: before },
        schedulerAfter: { [input.objectId]: after },
        versions: [
          {
            stateVersion: input.expectedObjectVersion,
            itemVersion: input.expectedItemVersion,
          },
        ],
      },
    );

    return {
      before,
      after,
      dueAt: after.due,
      verdict,
      ratingSource: 'user_self_rated' as const,
      consecutiveEasy,
      isStabilized,
    };
  }

  return {
    previewAdjustments,
    writeInTx,
    writeReviewInTx,
    previewReviewInTx,
    startReviewSessionInTx,
    admitInTx,
    writeOfflineMentalReviewInTx,
  };
}
