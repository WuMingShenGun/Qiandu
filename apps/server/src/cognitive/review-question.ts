import { randomUUID } from 'node:crypto';
import { assertAnswerMode } from '@qiandu/shared';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ReviewCoverage,
  ReviewQuestion,
  QuestionSnapshot,
  ReviewSession,
} from '@qiandu/shared';

interface PendingReview {
  question: ReviewQuestion;
  stage: ReviewSession['stage'];
  draft: ReviewSession['draft'];
}
function readReps(value: unknown): number {
  if (typeof value !== 'string' || value.length === 0) return 0;
  try {
    const reps = (JSON.parse(value) as { reps?: unknown }).reps;
    return typeof reps === 'number' && Number.isSafeInteger(reps)
      ? Math.max(0, reps)
      : 0;
  } catch {
    return 0;
  }
}
export function pendingReview(db: DatabaseSync, sessionId: string) {
  const row = db
    .prepare(
      `SELECT id,pending_draft_json FROM learning_events WHERE review_session_id=? AND event_type='review' AND confirmed_at IS NULL AND pending_draft_json IS NOT NULL`,
    )
    .get(sessionId);
  if (!row) return null;
  const pending: PendingReview = JSON.parse(String(row.pending_draft_json));
  return { ...pending, eventId: String(row.id) };
}
export function issueQuestion(
  db: DatabaseSync,
  sessionId: string,
  clusterId: string | null,
  bookId: string,
  ids: string[],
  time: { nowIso: string; localDay: string; tzOffset: number },
) {
  const { nowIso, localDay, tzOffset } = time;
  const read = db.prepare(
    `SELECT k.statement,k.anchors_json,k.chapter_id,k.state_version,i.state_version AS item_version,i.first_reviewed_at,i.fsrs_state_json FROM knowledge_objects k JOIN review_items i ON i.knowledge_object_id=k.id WHERE k.id=? AND k.book_id=?`,
  );
  const coverage: ReviewCoverage[] = ids.map((objectId) => {
    const row = read.get(objectId, bookId)!;
    return {
      objectId,
      isNew: row.first_reviewed_at === null,
      statement: String(row.statement),
      anchors: JSON.parse(String(row.anchors_json)),
      stateVersion: Number(row.state_version),
      itemVersion: Number(row.item_version),
      reps: readReps(row.fsrs_state_json),
    };
  });
  const original = db
    .prepare(
      `SELECT * FROM questions q WHERE book_id=? AND qc_status='passed' AND cluster_id IS ? AND question_type=?
 AND NOT EXISTS(SELECT 1 FROM json_each(?) p WHERE p.value NOT IN (SELECT value FROM json_each(q.coverage_object_ids_json))) ORDER BY question_version DESC,id LIMIT 1`,
    )
    .get(
      bookId,
      clusterId,
      clusterId ? 'cluster_checkpoint' : 'single_checkpoint',
      JSON.stringify(ids),
    );
  const points: QuestionSnapshot['answerPoints'] = original
    ? JSON.parse(String(original.answer_points_json))
    : coverage.map((point) => ({
        objectId: point.objectId,
        text: point.statement,
      }));
  const snapshot: QuestionSnapshot = {
    questionType: clusterId ? 'cluster_checkpoint' : 'single_checkpoint',
    stem: String(original?.stem ?? '请回忆这一部分的核心观点和依据。'),
    answerPoints: points.filter((point) => ids.includes(point.objectId)),
    coverageObjectIds: ids,
    evidenceAnchors: coverage.flatMap((point) => point.anchors),
  };
  const question: ReviewQuestion = {
    bookId,
    clusterId,
    questionId: String(original?.id ?? randomUUID()),
    snapshot,
    coverage,
    leaseToken: randomUUID(),
    leaseExpiresAt: new Date(Date.parse(nowIso) + 600000).toISOString(),
    localDay,
  };
  const pending: PendingReview = { question, stage: 'recall', draft: null };
  db.prepare(
    `INSERT INTO learning_events(id,review_session_id,review_lease_token,book_id,chapter_id,cluster_id,object_ids_json,event_type,trigger_reason,question_id,question_snapshot_json,question_version,pending_draft_json,answer_mode,answer_text,started_at,local_day,tz_offset,created_at)
 VALUES (?,?,?,?,?,?,?,'review','due',?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    randomUUID(),
    sessionId,
    question.leaseToken,
    bookId,
    original?.chapter_id ?? null,
    clusterId,
    JSON.stringify(ids),
    question.questionId,
    JSON.stringify(snapshot),
    original?.question_version ?? 1,
    JSON.stringify(pending),
    assertAnswerMode('free_text'),
    '',
    nowIso,
    localDay,
    tzOffset,
    nowIso,
  );
  db.prepare('UPDATE review_sessions SET updated_at=? WHERE id=?').run(
    nowIso,
    sessionId,
  );
  return question;
}

export function closedQuestion(question: ReviewQuestion): ReviewQuestion {
  return {
    ...question,
    snapshot: { ...question.snapshot, answerPoints: [], evidenceAnchors: [] },
    coverage: question.coverage.map((point) => ({
      ...point,
      statement: '',
      anchors: [],
    })),
  };
}
