import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import { visibleL1Sql, visibleL2Sql } from './graph-corrections-sql.ts';
import {
  isRetrievalAnswerMode,
  normalizeAnswerMode,
  type CheckpointHint,
  type CheckpointItemView,
  type CheckpointJudgment,
  type CheckpointMessageIntent,
  type CheckpointMessageRecord,
  type CheckpointModelMeta,
  type CheckpointPointResult,
  type CheckpointRating,
  type CheckpointStatus,
  type CheckpointThreadView,
  type CoverageObjectView,
  type FsrsCardState,
  type PendingCheckpointVerdict,
  type QuestionSnapshot,
  type QuoteAnchor,
} from '@qiandu/shared';
import { compareAnchorStart } from './anchor-order.ts';
import { masteryAt } from './fsrs-write-service.ts';
import {
  activeBook,
  checkChapter,
  createReadingProgressService,
  sessionError,
  type SessionContext,
} from './reading-progress-service.ts';

type CheckpointRow = {
  id: string;
  chapter_id: string;
  cluster_id: string | null;
  question_type: CheckpointItemView['questionType'];
  stem: string;
  question_version: number;
  answer_points_json: string;
  evidence_anchors_json: string;
  coverage_object_ids_json: string;
  claim: string | null;
  stale: number | null;
  unit_ids_json: string | null;
  cluster_seq: number | null;
  cluster_anchors: string | null;
};

interface CheckpointEvent {
  id: string;
  started_at: string;
  answer_mode: string;
  answer_text: string;
  thought: string | null;
  hint_trace_json: string;
  pending_draft_json: string | null;
  confirmed_at: string | null;
  superseded_by: string | null;
  state_write: number;
  final_rating: CheckpointRating | null;
  point_judgments_json: string;
  scheduler_after_json: string | null;
  object_ids_json: string;
  question_version: number;
}

interface CheckpointThreadRow {
  id: string;
  seq: number;
  title: string;
  parent_thread_id: string | null;
  forked_before_message_id: string | null;
  active_event_id: string | null;
  is_confirmed: number;
  created_at: string;
  updated_at: string;
}

interface CheckpointMessageRow {
  id: string;
  thread_id: string;
  role: 'user' | 'assistant';
  intent: CheckpointMessageIntent;
  content: string;
  thought: string | null;
  evidence_anchors_json: string;
  learning_event_id: string | null;
  model_meta_json: string | null;
  created_at: string;
}

interface StoredOutcome extends Pick<
  CheckpointJudgment,
  'objectId' | 'statement' | 'verdict'
> {
  result: Omit<CheckpointPointResult, 'masteryColor' | 'masteryScore'>;
  targetRetention: number;
}

export function confirmedEventSummary(
  event:
    | Pick<
        CheckpointEvent,
        | 'id'
        | 'confirmed_at'
        | 'state_write'
        | 'point_judgments_json'
        | 'scheduler_after_json'
        | 'final_rating'
        | 'thought'
      >
    | undefined,
) {
  if (!event?.confirmed_at) return null;
  const confirmedAt = event.confirmed_at;
  const judgments: StoredOutcome[] = JSON.parse(event.point_judgments_json);
  const after: Record<string, FsrsCardState> = JSON.parse(
    event.scheduler_after_json ?? '{}',
  );
  return {
    eventId: event.id,
    confirmedAt,
    stateWrite: !!event.state_write,
    finalRating: event.final_rating,
    thought: event.thought ?? null,
    pointJudgments: judgments.map(({ objectId, statement, verdict }) => ({
      objectId,
      statement,
      verdict,
    })),
    results: judgments.map(({ result, targetRetention }) => ({
      ...result,
      ...masteryAt(
        after[result.objectId] ?? null,
        confirmedAt,
        targetRetention,
      ),
    })),
  };
}

function compareOrderNumber(left: number, right: number) {
  return left === right ? 0 : left - right;
}

export function createCheckpointStore(context: SessionContext) {
  const { db } = context;
  const progress = createReadingProgressService(context);
  function read(bookId: string, chapterId: string, questionId?: string) {
    checkChapter(db, bookId, chapterId, 404);
    const states =
      progress.getProgress(bookId).chapterStates[chapterId]?.checkpointStates;
    const units = db
      .prepare(
        `SELECT id,start_anchor_json,end_anchor_json,unit_index FROM reading_units
      WHERE book_id=? AND chapter_id=? ORDER BY unit_index`,
      )
      .all(bookId, chapterId)
      .map((row) => ({
        id: String(row.id),
        index: Number(row.unit_index),
        start: JSON.parse(String(row.start_anchor_json)) as QuoteAnchor,
        end: JSON.parse(String(row.end_anchor_json)) as QuoteAnchor,
      }));
    const questions = db
      .prepare(
        `SELECT q.*,c.claim,c.stale,c.unit_ids_json,c.cluster_seq,c.anchors_json AS cluster_anchors
      FROM questions q JOIN book_chapters ch ON ch.id=q.chapter_id AND ch.book_id=q.book_id AND ${ACTIVE_CHAPTER_SQL}
      LEFT JOIN argument_clusters c ON c.id=q.cluster_id AND c.book_id=q.book_id AND c.chapter_id=q.chapter_id
      WHERE q.book_id=? AND q.chapter_id=? AND q.qc_status='passed' AND q.question_type IN ('cluster_checkpoint','single_checkpoint')
      AND (q.cluster_id IS NULL OR (c.is_orphaned=0 AND ${visibleL1Sql('c')})) AND (? IS NULL OR q.id=?) ORDER BY q.rowid`,
      )
      .all(
        bookId,
        chapterId,
        questionId ?? null,
        questionId ?? null,
      ) as CheckpointRow[];
    const coverage =
      db.prepare(`SELECT ko.id AS objectId,statement,object_type AS objectType,status,anchors_json AS anchors,
      ri.last_verdict AS lastVerdict,ri.last_rating AS lastRating,ri.due_at AS dueAt
      FROM json_each(?) member JOIN knowledge_objects ko ON ko.id=member.value
      JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id AND ${ACTIVE_CHAPTER_SQL}
      LEFT JOIN review_items ri ON ri.knowledge_object_id=ko.id AND ri.book_id=ko.book_id
      WHERE ko.book_id=? AND ko.is_orphaned=0 AND ${visibleL2Sql('ko')} ORDER BY member.key`);
    const latest =
      db.prepare(`SELECT * FROM learning_events WHERE book_id=? AND chapter_id=? AND question_id=? AND event_type='checkpoint'
      ORDER BY confirmed_at IS NOT NULL DESC,superseded_by IS NULL DESC,confirmed_at DESC,created_at DESC,rowid DESC LIMIT 1`);
    // SQL 仅筛选 event_type='checkpoint'；stance_choice(读前) 与 mental_self_check(复习) 不会出现在此，故不改 SQL。
    const latestPending =
      db.prepare(`SELECT * FROM learning_events WHERE book_id=? AND chapter_id=? AND question_id=? AND event_type='checkpoint'
      AND confirmed_at IS NULL AND answer_mode IN ('free_text', 'coach_guided') AND pending_draft_json IS NOT NULL
      ORDER BY created_at DESC,rowid DESC LIMIT 1`);
    const threadsQuery = db.prepare(
      `SELECT id,seq,title,parent_thread_id,forked_before_message_id,active_event_id,is_confirmed,created_at,updated_at
       FROM checkpoint_threads WHERE book_id=? AND chapter_id=? AND question_id=?
       ORDER BY seq ASC, created_at ASC, rowid ASC`,
    );
    const messagesQuery = db.prepare(
      `SELECT id,thread_id,role,intent,content,thought,evidence_anchors_json,learning_event_id,model_meta_json,created_at
       FROM checkpoint_messages WHERE thread_id=? AND book_id=?
       ORDER BY created_at ASC, rowid ASC`,
    );
    const eventById = db.prepare(
      `SELECT * FROM learning_events WHERE id=? AND book_id=? AND event_type='checkpoint'`,
    );
    const threadConfirmedEvent = db.prepare(
      `SELECT * FROM learning_events
       WHERE book_id=? AND event_type='checkpoint' AND confirmed_at IS NOT NULL
         AND (
           id = (SELECT active_event_id FROM checkpoint_threads WHERE id=? AND book_id=?)
           OR id IN (
             SELECT learning_event_id FROM checkpoint_messages
             WHERE thread_id=? AND book_id=? AND learning_event_id IS NOT NULL
           )
         )
       ORDER BY superseded_by IS NULL DESC,confirmed_at DESC,created_at DESC,rowid DESC
       LIMIT 1`,
    );
    return questions
      .map((row) => {
        const objects = coverage.all(
          row.coverage_object_ids_json,
          bookId,
        ) as (Omit<CoverageObjectView, 'anchors'> & { anchors: string })[];
        const coverageObjects: CoverageObjectView[] = objects.map((object) => ({
          ...object,
          anchors: JSON.parse(object.anchors),
        }));
        const coverageObjectIds = objects.map((object) => object.objectId);
        const points: QuestionSnapshot['answerPoints'] = JSON.parse(
          row.answer_points_json,
        );
        const snapshot: QuestionSnapshot = {
          stem: row.stem,
          questionType: row.question_type,
          coverageObjectIds,
          answerPoints: points.filter((point) =>
            coverageObjectIds.includes(point.objectId),
          ),
          evidenceAnchors: JSON.parse(row.evidence_anchors_json),
        };
        const unitIds: string[] = JSON.parse(row.unit_ids_json ?? '[]');
        const anchors: QuoteAnchor[] = JSON.parse(row.cluster_anchors ?? '[]');
        if (!anchors.length) anchors.push(...snapshot.evidenceAnchors);
        if (!anchors.length)
          anchors.push(...coverageObjects.flatMap((object) => object.anchors));
        anchors.sort(compareAnchorStart);
        const span = units
          .filter((unit) =>
            unitIds.length
              ? unitIds.includes(unit.id)
              : anchors.some(
                  (anchor) =>
                    compareAnchorStart(unit.start, anchor) <= 0 &&
                    compareAnchorStart(anchor, {
                      ...unit.end,
                      startOffset: unit.end.endOffset,
                    }) <= 0,
                ),
          )
          .sort((left, right) => compareAnchorStart(left.start, right.start));
        const event = latest.get(bookId, chapterId, row.id) as
          CheckpointEvent | undefined;
        const trace: (CheckpointHint & { at: string })[] = JSON.parse(
          event?.hint_trace_json ?? '[]',
        );
        const hintsReceived = trace.map(({ at: _at, ...hint }) => hint);
        const last = hintsReceived.at(-1);
        const rescueExplanation: CheckpointHint | null =
          event?.pending_draft_json &&
          normalizeAnswerMode(event.answer_mode) === 'rescued'
            ? JSON.parse(event.pending_draft_json).rescueExplanation
            : last?.level === 'full_answer'
              ? last
              : null;
        const threadRows = threadsQuery.all(
          bookId,
          chapterId,
          row.id,
        ) as unknown as CheckpointThreadRow[];
        const activeEvents = new Map<string, CheckpointEvent | undefined>();
        const threads: CheckpointThreadView[] = threadRows.map((threadRow) => {
          const messages: CheckpointMessageRecord[] = (
            messagesQuery.all(
              threadRow.id,
              bookId,
            ) as unknown as CheckpointMessageRow[]
          ).map((message) => {
            const modelMeta = message.model_meta_json
              ? (JSON.parse(message.model_meta_json) as CheckpointModelMeta)
              : null;
            return {
              id: message.id,
              threadId: message.thread_id,
              role: message.role,
              intent: message.intent,
              content: message.content,
              thought: message.thought,
              evidenceAnchors: JSON.parse(message.evidence_anchors_json),
              ...(modelMeta?.jumpCards?.length
                ? { jumpCards: modelMeta.jumpCards }
                : {}),
              learningEventId: message.learning_event_id,
              modelMeta,
              createdAt: message.created_at,
            };
          });
          const activeEvent = threadRow.active_event_id
            ? (eventById.get(threadRow.active_event_id, bookId) as
                CheckpointEvent | undefined)
            : undefined;
          activeEvents.set(threadRow.id, activeEvent);
          const threadPending: PendingCheckpointVerdict | null =
            activeEvent?.pending_draft_json &&
            !activeEvent.confirmed_at &&
            !activeEvent.superseded_by &&
            isRetrievalAnswerMode(activeEvent.answer_mode)
              ? JSON.parse(activeEvent.pending_draft_json)
              : null;
          const threadConfirmed = threadRow.is_confirmed
            ? confirmedEventSummary(
                threadConfirmedEvent.get(
                  bookId,
                  threadRow.id,
                  bookId,
                  threadRow.id,
                  bookId,
                ) as CheckpointEvent | undefined,
              )
            : null;
          return {
            id: threadRow.id,
            seq: Number(threadRow.seq),
            title: threadRow.title,
            parentThreadId: threadRow.parent_thread_id,
            forkedBeforeMessageId: threadRow.forked_before_message_id,
            isConfirmed: !!threadRow.is_confirmed,
            pendingVerdict: threadPending,
            confirmedSummary: threadConfirmed,
            messages,
            createdAt: threadRow.created_at,
            updatedAt: threadRow.updated_at,
          };
        });
        const sortedThreads = [...threads].sort(
          (left, right) =>
            right.updatedAt.localeCompare(left.updatedAt) ||
            right.seq - left.seq,
        );
        const activeThreadId = sortedThreads[0]?.id ?? null;
        const confirmedThreadId =
          [...threads].reverse().find((thread) => thread.isConfirmed)?.id ??
          null;
        const activeThread =
          threads.find((thread) => thread.id === activeThreadId) ?? null;
        const pendingEvent = latestPending.get(bookId, chapterId, row.id) as
          CheckpointEvent | undefined;
        const confirmedSummary = confirmedEventSummary(event);
        const activePending = activeThread?.pendingVerdict ?? null;
        const legacyPending: PendingCheckpointVerdict | null =
          !confirmedSummary &&
          threads.length === 0 &&
          pendingEvent?.pending_draft_json
            ? JSON.parse(pendingEvent.pending_draft_json)
            : null;
        const pendingVerdict: PendingCheckpointVerdict | null = confirmedSummary
          ? null
          : threads.length > 0
            ? activePending
            : legacyPending;
        const activeThreadEvent = activeThreadId
          ? activeEvents.get(activeThreadId)
          : undefined;
        const draftAnswerText = confirmedSummary
          ? ''
          : threads.length > 0
            ? activePending
              ? (activeThreadEvent?.answer_text ?? '')
              : ''
            : (event?.answer_text ?? '');
        let status: CheckpointStatus = states?.[row.id] ?? 'not_reached';
        if (confirmedSummary) {
          const normalizedMode = event
            ? normalizeAnswerMode(event.answer_mode)
            : null;
          status =
            normalizedMode === 'rescued'
              ? 'rescued'
              : normalizedMode === 'skipped'
                ? 'skipped'
                : 'answered';
        } else if (pendingVerdict) status = 'answering';
        const view: CheckpointItemView = {
          questionId: row.id,
          questionType: row.question_type,
          clusterId: row.cluster_id,
          clusterClaim: row.claim,
          stale: !!row.stale,
          status,
          unitIds: span.map((unit) => unit.id),
          startAnchor: span[0]?.start ?? anchors[0] ?? null,
          endAnchor: span.at(-1)?.end ?? anchors.at(-1) ?? null,
          stem: row.stem,
          coverageObjects,
          hintLevel: last?.level ?? 'none',
          hintsReceived,
          hintTrace: hintsReceived.map(({ level, requestedAt }) => ({
            level,
            requestedAt,
          })),
          draftAnswerText,
          pendingVerdict,
          confirmedSummary,
          rescueExplanation,
          threads,
          activeThreadId,
          confirmedThreadId,
        };
        return {
          view,
          chapterId,
          event,
          snapshot,
          version: row.question_version,
          unit: span[0]?.index ?? Infinity,
          seq: row.cluster_seq ?? Infinity,
        };
      })
      .sort((left, right) => {
        const startDiff =
          left.view.startAnchor && right.view.startAnchor
            ? compareAnchorStart(left.view.startAnchor, right.view.startAnchor)
            : left.view.startAnchor
              ? -1
              : right.view.startAnchor
                ? 1
                : 0;
        return (
          startDiff ||
          compareOrderNumber(left.unit, right.unit) ||
          compareOrderNumber(left.seq, right.seq)
        );
      });
  }
  function get(bookId: string, questionId: string) {
    activeBook(db, bookId);
    const chapter = db
      .prepare('SELECT chapter_id FROM questions WHERE book_id=? AND id=?')
      .get(bookId, questionId);
    const item =
      chapter && read(bookId, String(chapter.chapter_id), questionId)[0];
    return item ?? sessionError(404, 'Checkpoint not found.');
  }
  function markInTx(
    bookId: string,
    chapterId: string,
    questionId: string,
    status: CheckpointStatus,
  ) {
    if (!db.isTransaction)
      throw new Error('Expected a learning event transaction.');
    progress.writeProgressInTx(bookId, {
      chapterId,
      chapterState: { checkpointStates: { [questionId]: status } },
    });
  }
  return {
    get,
    markInTx,
    list: (bookId: string, chapterId: string) => ({
      bookId,
      chapterId,
      checkpoints: read(bookId, chapterId).map((item) => item.view),
    }),
  };
}

export type PreparedCheckpoint = ReturnType<
  ReturnType<typeof createCheckpointStore>['get']
>;
