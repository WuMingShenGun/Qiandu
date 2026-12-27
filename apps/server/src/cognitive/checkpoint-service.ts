import { createHash, randomUUID } from 'node:crypto';
import {
  applyCheckpointAdjustment,
  assertAnswerMode,
  normalizeAnswerMode,
  type BacktrackCheckpointThreadRequest,
  type BacktrackCheckpointThreadResponse,
  type CheckpointDraftRequest,
  type CheckpointHint,
  type CheckpointHintRequest,
  type CheckpointMessageIntent,
  type CheckpointMessageRecord,
  type CheckpointModelMeta,
  type CheckpointStatus,
  type ConfirmCheckpointRequest,
  type ConfirmCheckpointResponse,
  type CreateCheckpointThreadRequest,
  type CreateCheckpointThreadResponse,
  type DeleteCheckpointThreadResponse,
  type FollowupCheckpointRequest,
  type FsrsCardState,
  type LearningEventRecord,
  type PendingCheckpointVerdict,
  type PointAdjustmentAction,
  type PointJudgment,
  type PreviewCheckpointAdjustRequest,
  type PreviewCheckpointAdjustResponse,
  type QuoteAnchor,
  type SubmitCheckpointRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import {
  checkpointModel,
  type CheckpointStreamOptions,
} from './checkpoint-model.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import {
  createCheckpointStore,
  type PreparedCheckpoint,
} from './checkpoint-store.ts';
import { createCognitiveSettingsService } from './cognitive-settings.ts';
import { createFsrsWriteService } from './fsrs-write-service.ts';
import { createLearningSessionService } from './learning-session-service.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

const levels = ['direction', 'keywords', 'half_answer', 'full_answer'] as const;

function configuredOffset(timeZone: string, now: number) {
  const zone = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'longOffset',
  })
    .formatToParts(now)
    .find((part) => part.type === 'timeZoneName')!.value;
  if (zone === 'GMT') return 0;
  const [hours, minutes] = zone.slice(4).split(':').map(Number);
  return (zone[3] === '-' ? -1 : 1) * (hours! * 60 + minutes!);
}

export function decisions(
  verdict: PendingCheckpointVerdict,
  input: Pick<PreviewCheckpointAdjustRequest, 'adjustments' | 'downgradeAll'>,
) {
  const { adjustments = {}, downgradeAll } = input;
  for (const id of Object.keys(adjustments)) {
    if (!verdict.pointJudgments.some((point) => point.objectId === id))
      sessionError(400, 'Unknown adjustment object.');
  }
  return verdict.pointJudgments.map((point) => {
    const adjustmentAction: PointAdjustmentAction = Object.hasOwn(
      adjustments,
      point.objectId,
    )
      ? adjustments[point.objectId]!
      : downgradeAll
        ? 'downgrade_one'
        : 'accept';
    return { ...point, adjustmentAction };
  });
}

export function fingerprint(
  bookId: string,
  questionId: string,
  input: ConfirmCheckpointRequest,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        bookId,
        questionId,
        input.eventId,
        input.sessionId,
        input.localDay,
        input.tzOffset,
        input.downgradeAll,
        !!input.updateConfirmed,
        input.adjustments &&
          Object.entries(input.adjustments).sort(([left], [right]) =>
            left < right ? -1 : left === right ? 0 : 1,
          ),
      ]),
    )
    .digest('hex');
}

interface EventOptions {
  sessionId?: string;
  tzOffset?: number;
  localDay?: string;
}

interface ThreadRow {
  id: string;
  book_id: string;
  chapter_id: string;
  question_id: string;
  seq: number;
  title: string;
  parent_thread_id: string | null;
  forked_before_message_id: string | null;
  active_event_id: string | null;
  is_confirmed: number;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  thread_id: string;
  book_id: string;
  role: 'user' | 'assistant';
  intent: CheckpointMessageIntent;
  content: string;
  thought: string | null;
  evidence_anchors_json: string;
  learning_event_id: string | null;
  model_meta_json: string | null;
  request_id: string | null;
  created_at: string;
}

interface EventRow {
  id: string;
  book_id: string;
  chapter_id: string | null;
  question_id: string | null;
  event_type: string;
  answer_mode: string;
  answer_text: string;
  thought: string | null;
  pending_draft_json: string | null;
  point_judgments_json: string;
  scheduler_before_json: string | null;
  question_version: number;
  object_ids_json: string;
  confirmed_at: string | null;
  supersedes: string | null;
  superseded_by: string | null;
}

interface ConversationTurn {
  readonly role: 'reader' | 'assistant';
  readonly intent?: CheckpointMessageIntent;
  readonly content: string;
}

function buildConversationHistory(
  messages: readonly MessageRow[],
): ConversationTurn[] {
  return messages
    .filter((message) => message.content.trim().length > 0)
    .map((message) => ({
      role:
        message.role === 'user' ? ('reader' as const) : ('assistant' as const),
      intent: message.intent,
      content: message.content,
    }));
}

function cumulativeAnswerText(
  messages: readonly MessageRow[],
  supplement: string,
) {
  const prior = messages
    .filter(
      (message) =>
        message.role === 'user' &&
        (message.intent === 'answer' ||
          message.intent === 'supplement_regrade') &&
        message.content.trim().length > 0,
    )
    .map((message) => message.content);
  return [...prior, supplement]
    .filter((entry) => entry.trim().length > 0)
    .join('\n\n');
}

function threadPendingVerdict(event: EventRow | undefined) {
  return event &&
    !event.confirmed_at &&
    !event.superseded_by &&
    normalizeAnswerMode(event.answer_mode) === 'free_text' &&
    event.pending_draft_json
    ? (JSON.parse(event.pending_draft_json) as PendingCheckpointVerdict)
    : null;
}

export function createJudgmentService(runtime: PrepRuntime) {
  const { db, clock } = runtime;
  const scheduler = createFsrsWriteService(db);
  const settings = createCognitiveSettingsService(db, clock);

  function timing(input: EventOptions) {
    const nowIso = clock.toIsoString();
    const { timezone, targetRetention } = settings.getCognitiveSettings();
    const now = Date.parse(nowIso);
    const tzOffset = input.tzOffset ?? configuredOffset(timezone, now);
    const localDay =
      input.localDay ??
      new Date(now + tzOffset * 60000).toISOString().slice(0, 10);
    return { nowIso, targetRetention, localDay, tzOffset };
  }
  return { timing, scheduler };
}

export function createCheckpointService(runtime: PrepRuntime) {
  const { db, clock } = runtime;
  const store = createCheckpointStore(runtime);
  const { timing, scheduler } = createJudgmentService(runtime);
  const sessions = createLearningSessionService(runtime);

  function open(
    bookId: string,
    questionId: string,
    original?: PreparedCheckpoint,
    allowPractice = false,
  ) {
    const current = store.get(bookId, questionId);
    const { view, event, snapshot, version } = current;
    if (
      view.stale ||
      ['rescued', 'skipped'].includes(view.status) ||
      (!allowPractice &&
        (view.confirmedSummary ||
          view.pendingVerdict ||
          view.status === 'answered'))
    )
      sessionError(409, 'Checkpoint unavailable or already submitted.');
    if (!view.coverageObjects.length)
      sessionError(409, 'Checkpoint has no active coverage.');
    if (
      event &&
      (version !== event.question_version ||
        JSON.stringify(snapshot.coverageObjectIds) !== event.object_ids_json)
    )
      sessionError(409, 'Checkpoint coverage changed.');
    if (
      original &&
      (original.event?.id !== event?.id ||
        original.version !== version ||
        original.view.hintLevel !== view.hintLevel ||
        original.view.draftAnswerText !== view.draftAnswerText ||
        JSON.stringify(original.snapshot) !== JSON.stringify(snapshot))
    )
      sessionError(409, 'Checkpoint changed during model invocation.');
    return current;
  }

  function persist(
    bookId: string,
    item: PreparedCheckpoint,
    input: EventOptions,
    change: {
      status: CheckpointStatus;
      answerText: string;
      hint?: CheckpointHint;
      rescueExplanation?: CheckpointHint;
      verdict?: PendingCheckpointVerdict;
      startedAt?: string;
    },
  ) {
    const { event, chapterId, snapshot, view, version } = item;
    const { status, answerText, hint, rescueExplanation, verdict } = change;
    const { nowIso, localDay, tzOffset } = timing(input);
    const startedAt = event?.started_at ?? change.startedAt ?? nowIso;
    const eventId = event?.id ?? verdict?.eventId ?? randomUUID();
    const closed = status === 'skipped' || status === 'rescued';
    const mode = assertAnswerMode(
      closed ? status : verdict ? 'free_text' : 'draft',
    );
    const trace = [...view.hintsReceived, ...(hint ? [hint] : [])].map(
      (entry) => ({ ...entry, at: entry.requestedAt }),
    );
    const payload: LearningEventRecord['pendingDraft'] = rescueExplanation
      ? { rescueExplanation }
      : closed
        ? null
        : (verdict ?? { answerText, status });
    if (input.sessionId)
      sessions.writeSessionInTx(
        input.sessionId,
        { chapterId, stage: 'reading' },
        bookId,
      );
    db.prepare(
      `INSERT INTO learning_events (id,book_id,chapter_id,cluster_id,session_id,event_type,trigger_reason,object_ids_json,
      question_id,question_snapshot_json,question_version,answer_text,answer_mode,thought,hint_level,hint_trace_json,pending_draft_json,
      confirmed_at,model_suggested_rating,started_at,submitted_at,elapsed_ms,created_at,local_day,tz_offset)
      VALUES (?,?,?,?,?,'checkpoint','cluster_end',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET session_id=coalesce(excluded.session_id,learning_events.session_id),answer_text=excluded.answer_text,
      answer_mode=excluded.answer_mode,thought=coalesce(excluded.thought,learning_events.thought),hint_level=excluded.hint_level,hint_trace_json=excluded.hint_trace_json,
      pending_draft_json=excluded.pending_draft_json,confirmed_at=excluded.confirmed_at,model_suggested_rating=excluded.model_suggested_rating,
      submitted_at=excluded.submitted_at,elapsed_ms=excluded.elapsed_ms,local_day=excluded.local_day,tz_offset=excluded.tz_offset
      WHERE learning_events.confirmed_at IS NULL`,
    ).run(
      eventId,
      bookId,
      chapterId,
      view.clusterId,
      input.sessionId ?? null,
      JSON.stringify(snapshot.coverageObjectIds),
      view.questionId,
      JSON.stringify(snapshot),
      version,
      answerText,
      mode,
      verdict?.thought ?? null,
      trace.at(-1)?.level ?? 'none',
      JSON.stringify(trace),
      payload && JSON.stringify(payload),
      closed ? nowIso : null,
      verdict?.wholeSuggestedRating ?? null,
      startedAt,
      closed || verdict ? nowIso : null,
      Math.max(0, Date.parse(nowIso) - Date.parse(startedAt)),
      startedAt,
      localDay,
      tzOffset,
    );
    store.markInTx(bookId, chapterId, view.questionId, status);
  }

  function threadRow(
    bookId: string,
    chapterId: string,
    questionId: string,
    threadId: string,
  ) {
    return db
      .prepare(
        `SELECT * FROM checkpoint_threads WHERE id=? AND book_id=? AND chapter_id=? AND question_id=?`,
      )
      .get(threadId, bookId, chapterId, questionId) as ThreadRow | undefined;
  }

  function messageRows(threadId: string, bookId: string) {
    return db
      .prepare(
        `SELECT * FROM checkpoint_messages WHERE thread_id=? AND book_id=? ORDER BY created_at ASC, rowid ASC`,
      )
      .all(threadId, bookId) as unknown as MessageRow[];
  }

  function eventRow(bookId: string, eventId: string) {
    return db
      .prepare(
        `SELECT * FROM learning_events WHERE id=? AND book_id=? AND event_type='checkpoint'`,
      )
      .get(eventId, bookId) as EventRow | undefined;
  }

  function requestIdUsed(requestId: string) {
    return !!db
      .prepare(
        `SELECT 1 FROM checkpoint_messages WHERE request_id=?
         UNION ALL
         SELECT 1 FROM learning_events WHERE request_id=?
         LIMIT 1`,
      )
      .get(requestId, requestId);
  }

  function insertMessage(message: {
    id: string;
    threadId: string;
    bookId: string;
    role: 'user' | 'assistant';
    intent: CheckpointMessageIntent;
    content: string;
    thought: string | null;
    evidenceAnchorsJson: string;
    learningEventId: string | null;
    modelMetaJson: string | null;
    requestId: string | null;
    createdAt: string;
  }) {
    db.prepare(
      `INSERT INTO checkpoint_messages (
         id, thread_id, book_id, role, intent, content, thought,
         evidence_anchors_json, learning_event_id, model_meta_json,
         request_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      message.id,
      message.threadId,
      message.bookId,
      message.role,
      message.intent,
      message.content,
      message.thought,
      message.evidenceAnchorsJson,
      message.learningEventId,
      message.modelMetaJson,
      message.requestId,
      message.createdAt,
    );
  }

  function threadHasVerdict(
    thread: ThreadRow,
    messages: readonly MessageRow[],
  ) {
    if (thread.is_confirmed === 1) return true;
    if (
      messages.some(
        (message) =>
          message.role === 'assistant' && message.intent === 'grade_feedback',
      )
    )
      return true;
    const active = thread.active_event_id
      ? eventRow(thread.book_id, thread.active_event_id)
      : undefined;
    return !!threadPendingVerdict(active);
  }

  function confirmedChain(
    bookId: string,
    chapterId: string,
    questionId: string,
  ) {
    // SQL 仅筛选 event_type='checkpoint'；stance_choice(读前) 与 mental_self_check(复习) 不会出现在此，故不改 SQL。
    const existing = db
      .prepare(
        `SELECT * FROM learning_events
         WHERE book_id=? AND chapter_id=? AND question_id=? AND event_type='checkpoint'
           AND confirmed_at IS NOT NULL AND answer_mode='free_text'
         ORDER BY confirmed_at DESC, created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(bookId, chapterId, questionId) as EventRow | undefined;
    if (!existing) return undefined;
    const chain: EventRow[] = [];
    const seen = new Set<string>();
    let cursor: EventRow | undefined = existing;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.push(cursor);
      if (!cursor.supersedes) break;
      cursor = db
        .prepare(
          `SELECT * FROM learning_events
           WHERE id=? AND book_id=? AND chapter_id=? AND question_id=?
             AND event_type='checkpoint' AND confirmed_at IS NOT NULL`,
        )
        .get(cursor.supersedes, bookId, chapterId, questionId) as
        EventRow | undefined;
    }
    const root = chain.at(-1)!;
    let baselines: Record<string, FsrsCardState> = {};
    if (root.scheduler_before_json) {
      try {
        const parsed = JSON.parse(root.scheduler_before_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
          baselines = parsed as Record<string, FsrsCardState>;
      } catch {
        baselines = {};
      }
    }
    return { existing, chain, root, baselines };
  }

  function draft(
    bookId: string,
    questionId: string,
    input: CheckpointDraftRequest,
  ) {
    return withImmediateTransaction(db, () => {
      const item = open(bookId, questionId);
      const { action } = input;
      const answerText =
        action === 'skip'
          ? ''
          : (input.answerText ?? item.view.draftAnswerText);
      const status =
        action === 'skip'
          ? 'skipped'
          : action === 'previewing' ||
              (action === 'later' &&
                !answerText &&
                item.view.status !== 'answering')
            ? 'previewing'
            : 'answering';
      persist(bookId, item, input, { status, answerText });
      return store.get(bookId, questionId).view;
    });
  }

  async function hint(
    bookId: string,
    questionId: string,
    input: CheckpointHintRequest,
    direct = false,
  ) {
    const original = open(bookId, questionId);
    const level = direct
      ? 'full_answer'
      : levels[original.view.hintTrace.length];
    if (!level || (input.level && level !== input.level))
      sessionError(409, 'Request the next hint level.');
    const startedAt = clock.toIsoString();
    const result = await checkpointModel(runtime, bookId, original, input).hint(
      level,
      direct,
      startedAt,
    );
    return withImmediateTransaction(db, () => {
      const item = open(bookId, questionId, original);
      persist(bookId, item, input, {
        startedAt,
        ...(direct ? { rescueExplanation: result } : { hint: result }),
        status: level === 'full_answer' ? 'rescued' : 'answering',
        answerText: item.view.draftAnswerText,
      });
      return store.get(bookId, questionId).view;
    });
  }

  function createThread(
    bookId: string,
    questionId: string,
    input: CreateCheckpointThreadRequest,
  ): CreateCheckpointThreadResponse {
    return withImmediateTransaction(db, () => {
      const item = open(bookId, questionId, undefined, true);
      if (input.sessionId)
        sessions.writeSessionInTx(
          input.sessionId,
          { chapterId: item.chapterId, stage: 'reading' },
          bookId,
        );
      const nowIso = clock.toIsoString();
      const next = db
        .prepare(
          `SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM checkpoint_threads
           WHERE book_id=? AND chapter_id=? AND question_id=?`,
        )
        .get(bookId, item.chapterId, questionId) as { seq: number };
      const seq = Number(next.seq);
      const id = randomUUID();
      const title = input.title?.trim() || `对话 ${seq}`;
      db.prepare(
        `INSERT INTO checkpoint_threads (
           id, book_id, chapter_id, question_id, seq, title,
           parent_thread_id, forked_before_message_id, active_event_id,
           is_confirmed, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)`,
      ).run(id, bookId, item.chapterId, questionId, seq, title, nowIso, nowIso);
      const checkpoint = store.get(bookId, questionId).view;
      return {
        checkpoint,
        threadId: id,
        thread: checkpoint.threads.find((thread) => thread.id === id)!,
      };
    });
  }

  function deleteThread(
    bookId: string,
    questionId: string,
    threadId: string,
  ): DeleteCheckpointThreadResponse {
    return withImmediateTransaction(db, () => {
      const item = open(bookId, questionId, undefined, true);
      const thread = threadRow(bookId, item.chapterId, questionId, threadId);
      if (!thread) sessionError(404, 'Checkpoint thread not found.');
      if (thread.is_confirmed)
        sessionError(409, 'Confirmed checkpoint thread cannot be deleted.');
      const candidates = new Set<string>();
      if (thread.active_event_id) candidates.add(thread.active_event_id);
      for (const row of db
        .prepare(
          `SELECT DISTINCT learning_event_id AS id FROM checkpoint_messages
           WHERE thread_id=? AND book_id=? AND learning_event_id IS NOT NULL`,
        )
        .all(thread.id, bookId) as Array<{ id: string }>)
        candidates.add(String(row.id));
      db.prepare(
        `UPDATE checkpoint_threads SET parent_thread_id=NULL
         WHERE parent_thread_id=? AND book_id=?`,
      ).run(thread.id, bookId);
      db.prepare(
        `DELETE FROM checkpoint_messages WHERE thread_id=? AND book_id=?`,
      ).run(thread.id, bookId);
      db.prepare(`DELETE FROM checkpoint_threads WHERE id=? AND book_id=?`).run(
        thread.id,
        bookId,
      );
      for (const eventId of candidates) {
        const stillReferenced = db
          .prepare(
            `SELECT 1 FROM checkpoint_threads WHERE active_event_id=? AND book_id=?
             UNION ALL
             SELECT 1 FROM checkpoint_messages WHERE learning_event_id=? AND book_id=?
             LIMIT 1`,
          )
          .get(eventId, bookId, eventId, bookId);
        if (stillReferenced) continue;
        db.prepare(
          `DELETE FROM learning_events
           WHERE id=? AND book_id=? AND event_type='checkpoint' AND confirmed_at IS NULL`,
        ).run(eventId, bookId);
      }
      const checkpoint = store.get(bookId, questionId).view;
      return { checkpoint, activeThreadId: checkpoint.activeThreadId };
    });
  }

  function backtrackThread(
    bookId: string,
    questionId: string,
    threadId: string,
    input: BacktrackCheckpointThreadRequest,
  ): BacktrackCheckpointThreadResponse {
    return withImmediateTransaction(db, () => {
      const item = open(bookId, questionId, undefined, true);
      const thread = threadRow(bookId, item.chapterId, questionId, threadId);
      if (!thread) sessionError(404, 'Checkpoint thread not found.');
      const messages = messageRows(thread.id, bookId);
      const targetIndex = messages.findIndex(
        (message) => message.id === input.messageId,
      );
      if (targetIndex < 0) sessionError(404, 'Checkpoint message not found.');
      const target = messages[targetIndex]!;
      if (target.role !== 'user')
        sessionError(400, 'Only reader messages can be backtracked.');
      const copied = messages.slice(0, targetIndex);
      const nowIso = clock.toIsoString();
      const next = db
        .prepare(
          `SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM checkpoint_threads
           WHERE book_id=? AND chapter_id=? AND question_id=?`,
        )
        .get(bookId, item.chapterId, questionId) as { seq: number };
      const seq = Number(next.seq);
      const id = randomUUID();
      const activeEventId =
        [...copied]
          .reverse()
          .find(
            (message) =>
              message.role === 'assistant' &&
              message.intent === 'grade_feedback',
          )?.learning_event_id ?? null;
      db.prepare(
        `INSERT INTO checkpoint_threads (
           id, book_id, chapter_id, question_id, seq, title,
           parent_thread_id, forked_before_message_id, active_event_id,
           is_confirmed, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        id,
        bookId,
        item.chapterId,
        questionId,
        seq,
        `对话 ${seq}`,
        thread.id,
        target.id,
        activeEventId,
        nowIso,
        nowIso,
      );
      for (const message of copied) {
        insertMessage({
          id: randomUUID(),
          threadId: id,
          bookId,
          role: message.role,
          intent: message.intent,
          content: message.content,
          thought: message.thought,
          evidenceAnchorsJson: message.evidence_anchors_json,
          learningEventId: message.learning_event_id,
          modelMetaJson: message.model_meta_json,
          requestId: null,
          createdAt: message.created_at,
        });
      }
      const checkpoint = store.get(bookId, questionId).view;
      return {
        checkpoint,
        thread: checkpoint.threads.find((entry) => entry.id === id)!,
        prefillAnswerText: target.content,
      };
    });
  }

  async function submit(
    bookId: string,
    questionId: string,
    input: SubmitCheckpointRequest,
    stream?: CheckpointStreamOptions,
  ) {
    const original = open(bookId, questionId, undefined, true);
    if (requestIdUsed(input.requestId))
      sessionError(409, 'Request ID already used.');
    const providedThread = input.threadId
      ? threadRow(bookId, original.chapterId, questionId, input.threadId)
      : undefined;
    if (input.threadId && !providedThread)
      sessionError(404, 'Checkpoint thread not found.');
    const priorMessages = providedThread
      ? messageRows(providedThread.id, bookId)
      : [];
    const regrade =
      input.mode === 'supplement_regrade' ||
      (!!providedThread && threadHasVerdict(providedThread, priorMessages));
    const startedAt = clock.toIsoString();
    // Pre-stream validation keeps 4xx/503 rejections as JSON responses
    // instead of starting an SSE stream that can only report an error event.
    createCognitiveAiGate(db).assertBookAiAllowed(bookId, input.requestId);
    runtime.gateway.validateModelSelection({
      requestId: input.requestId,
      taskType: 'learn',
      model: input.model,
      providerId: input.providerId,
      reasoningLevel: input.reasoningLevel,
    });
    stream?.signal?.throwIfAborted();
    const graded = await checkpointModel(
      runtime,
      bookId,
      original,
      input,
    ).grade(
      regrade
        ? cumulativeAnswerText(priorMessages, input.answerText)
        : input.answerText,
      regrade ? buildConversationHistory(priorMessages) : undefined,
      stream,
    );
    stream?.signal?.throwIfAborted();
    return withImmediateTransaction(db, () => {
      const item = open(bookId, questionId, original, true);
      if (requestIdUsed(input.requestId))
        sessionError(409, 'Request ID already used.');
      const existingThreads = db
        .prepare(
          `SELECT * FROM checkpoint_threads WHERE book_id=? AND chapter_id=? AND question_id=? ORDER BY seq ASC`,
        )
        .all(bookId, item.chapterId, questionId) as unknown as ThreadRow[];
      let thread: ThreadRow | undefined;
      if (input.threadId) {
        thread = existingThreads.find((entry) => entry.id === input.threadId);
        if (!thread) sessionError(404, 'Checkpoint thread not found.');
        if (
          thread.active_event_id !== providedThread!.active_event_id ||
          thread.is_confirmed !== providedThread!.is_confirmed ||
          thread.updated_at !== providedThread!.updated_at
        )
          sessionError(
            409,
            'Checkpoint thread changed during model invocation.',
          );
        const currentMessages = messageRows(thread.id, bookId);
        if (
          currentMessages.length !== priorMessages.length ||
          currentMessages.some(
            (message, index) =>
              message.id !== priorMessages[index]!.id ||
              message.content !== priorMessages[index]!.content,
          )
        )
          sessionError(
            409,
            'Checkpoint thread changed during model invocation.',
          );
      } else {
        const { nowIso } = timing(input);
        const seq =
          existingThreads.reduce(
            (highest, entry) => Math.max(highest, Number(entry.seq)),
            0,
          ) + 1;
        const id = randomUUID();
        db.prepare(
          `INSERT INTO checkpoint_threads (
             id, book_id, chapter_id, question_id, seq, title,
             parent_thread_id, forked_before_message_id, active_event_id,
             is_confirmed, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)`,
        ).run(
          id,
          bookId,
          item.chapterId,
          questionId,
          seq,
          `对话 ${seq}`,
          startedAt,
          nowIso,
        );
        thread = threadRow(bookId, item.chapterId, questionId, id)!;
      }
      const reuseDraft =
        !input.threadId &&
        existingThreads.length === 0 &&
        !!item.event &&
        !item.event.confirmed_at &&
        normalizeAnswerMode(item.event.answer_mode) === 'draft';
      const eventId = reuseDraft ? item.event!.id : randomUUID();
      if (thread!.active_event_id && thread!.active_event_id !== eventId)
        db.prepare(
          `UPDATE learning_events SET pending_draft_json=NULL, superseded_by=?
           WHERE id=? AND book_id=? AND event_type='checkpoint'
             AND confirmed_at IS NULL AND pending_draft_json IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM checkpoint_threads t
               WHERE t.book_id=? AND t.active_event_id=learning_events.id
                 AND t.id<>?
             )`,
        ).run(eventId, thread!.active_event_id, bookId, bookId, thread!.id);
      const baselines = confirmedChain(
        bookId,
        item.chapterId,
        questionId,
      )?.baselines;
      const { results, previewDueByObjectId } = scheduler.previewAdjustments({
        bookId,
        ...timing(input),
        points: graded.pointJudgments.map((point) => ({
          ...point,
          adjustmentAction: 'accept',
        })),
        ...(baselines ? { baselines } : {}),
      });
      const verdict: PendingCheckpointVerdict = {
        ...graded,
        eventId,
        previewDueByObjectId,
        previewResults: results,
      };
      const persistItem = reuseDraft ? item : { ...item, event: undefined };
      persist(bookId, persistItem, input, {
        status: 'answering',
        startedAt,
        answerText: input.answerText,
        verdict,
      });
      const messageTime = timing(input).nowIso;
      const userMessageId = randomUUID();
      const assistantMessageId = randomUUID();
      const userRecord: CheckpointMessageRecord = {
        id: userMessageId,
        threadId: thread!.id,
        role: 'user',
        intent: regrade ? 'supplement_regrade' : 'answer',
        content: input.answerText,
        thought: null,
        evidenceAnchors: [],
        learningEventId: null,
        modelMeta: null,
        createdAt: messageTime,
      };
      insertMessage({
        id: userMessageId,
        threadId: thread!.id,
        bookId,
        role: 'user',
        intent: userRecord.intent,
        content: userRecord.content,
        thought: null,
        evidenceAnchorsJson: '[]',
        learningEventId: null,
        modelMetaJson: null,
        requestId: null,
        createdAt: messageTime,
      });
      const anchors: QuoteAnchor[] = [];
      const seenAnchors = new Set<string>();
      for (const point of verdict.pointJudgments) {
        for (const anchor of point.evidenceAnchors ?? []) {
          const key = JSON.stringify([
            anchor.physicalPage,
            anchor.startOffset,
            anchor.endOffset,
            anchor.quote,
          ]);
          if (seenAnchors.has(key)) continue;
          seenAnchors.add(key);
          anchors.push(anchor);
        }
      }
      const modelMeta: CheckpointModelMeta = {
        modelUsed: verdict.modelUsed,
        providerName: verdict.providerName,
        reasoningLevel: verdict.reasoningLevel,
        ...(graded.jumpCards.length ? { jumpCards: graded.jumpCards } : {}),
      };
      const assistantRecord: CheckpointMessageRecord = {
        id: assistantMessageId,
        threadId: thread!.id,
        role: 'assistant',
        intent: 'grade_feedback',
        content: verdict.overallFeedback,
        thought: verdict.thought ?? null,
        evidenceAnchors: anchors,
        ...(graded.jumpCards.length ? { jumpCards: graded.jumpCards } : {}),
        learningEventId: eventId,
        modelMeta,
        createdAt: messageTime,
      };
      insertMessage({
        id: assistantMessageId,
        threadId: thread!.id,
        bookId,
        role: 'assistant',
        intent: 'grade_feedback',
        content: assistantRecord.content,
        thought: assistantRecord.thought,
        evidenceAnchorsJson: JSON.stringify(anchors),
        learningEventId: eventId,
        modelMetaJson: JSON.stringify(modelMeta),
        requestId: input.requestId,
        createdAt: messageTime,
      });
      db.prepare(
        `UPDATE checkpoint_threads SET active_event_id=?, updated_at=?
         WHERE id=? AND book_id=?`,
      ).run(eventId, messageTime, thread!.id, bookId);
      const checkpoint = store.get(bookId, questionId).view;
      const threadView = checkpoint.threads.find(
        (entry) => entry.id === thread!.id,
      )!;
      return {
        verdict,
        threadId: thread!.id,
        thread: threadView,
        messages: [userRecord, assistantRecord],
        userMessage: userRecord,
        assistantMessage: assistantRecord,
      };
    });
  }

  async function followup(
    bookId: string,
    questionId: string,
    input: FollowupCheckpointRequest,
    stream?: CheckpointStreamOptions,
  ) {
    const original = open(bookId, questionId, undefined, true);
    if (requestIdUsed(input.requestId))
      sessionError(409, 'Request ID already used.');
    const thread = threadRow(
      bookId,
      original.chapterId,
      questionId,
      input.threadId,
    );
    if (!thread) sessionError(404, 'Checkpoint thread not found.');
    const priorMessages = messageRows(thread.id, bookId);
    createCognitiveAiGate(db).assertBookAiAllowed(bookId, input.requestId);
    runtime.gateway.validateModelSelection({
      requestId: input.requestId,
      taskType: 'learn',
      model: input.model,
      providerId: input.providerId,
      reasoningLevel: input.reasoningLevel,
    });
    stream?.signal?.throwIfAborted();
    const history = buildConversationHistory(priorMessages);
    const threadView = original.view.threads.find(
      (entry) => entry.id === thread.id,
    );
    const verdict =
      threadView?.pendingVerdict ?? threadView?.confirmedSummary ?? null;
    const result = await checkpointModel(
      runtime,
      bookId,
      original,
      input,
    ).followup(
      {
        question: input.question,
        ...(history.length ? { conversationHistory: history } : {}),
        ...(verdict ? { verdict } : {}),
      },
      stream,
    );
    stream?.signal?.throwIfAborted();
    return withImmediateTransaction(db, () => {
      const item = open(bookId, questionId, original, true);
      if (requestIdUsed(input.requestId))
        sessionError(409, 'Request ID already used.');
      const currentThread = threadRow(
        bookId,
        item.chapterId,
        questionId,
        thread.id,
      );
      if (!currentThread) sessionError(404, 'Checkpoint thread not found.');
      const currentMessages = messageRows(currentThread.id, bookId);
      if (
        currentMessages.length !== priorMessages.length ||
        currentMessages.some(
          (message, index) =>
            message.id !== priorMessages[index]!.id ||
            message.content !== priorMessages[index]!.content,
        )
      )
        sessionError(409, 'Checkpoint thread changed during model invocation.');
      const nowIso = clock.toIsoString();
      const userMessageId = randomUUID();
      const assistantMessageId = randomUUID();
      const userMessage: CheckpointMessageRecord = {
        id: userMessageId,
        threadId: thread.id,
        role: 'user',
        intent: 'followup',
        content: input.question,
        thought: null,
        evidenceAnchors: [],
        learningEventId: null,
        modelMeta: null,
        createdAt: nowIso,
      };
      const modelMeta: CheckpointModelMeta = {
        modelUsed: result.execution.modelId,
        providerName: result.execution.providerName,
        reasoningLevel: result.execution.reasoningLevel ?? null,
      };
      const assistantMessage: CheckpointMessageRecord = {
        id: assistantMessageId,
        threadId: thread.id,
        role: 'assistant',
        intent: 'tutor_reply',
        content: result.text,
        thought: result.thought || null,
        evidenceAnchors: [],
        learningEventId: null,
        modelMeta,
        createdAt: nowIso,
      };
      insertMessage({
        id: userMessageId,
        threadId: thread.id,
        bookId,
        role: 'user',
        intent: 'followup',
        content: userMessage.content,
        thought: null,
        evidenceAnchorsJson: '[]',
        learningEventId: null,
        modelMetaJson: null,
        requestId: null,
        createdAt: nowIso,
      });
      insertMessage({
        id: assistantMessageId,
        threadId: thread.id,
        bookId,
        role: 'assistant',
        intent: 'tutor_reply',
        content: assistantMessage.content,
        thought: assistantMessage.thought,
        evidenceAnchorsJson: '[]',
        learningEventId: null,
        modelMetaJson: JSON.stringify(modelMeta),
        requestId: input.requestId,
        createdAt: nowIso,
      });
      db.prepare(
        `UPDATE checkpoint_threads SET updated_at=? WHERE id=? AND book_id=?`,
      ).run(nowIso, thread.id, bookId);
      const view = store.get(bookId, questionId).view;
      return {
        threadId: thread.id,
        thread: view.threads.find((entry) => entry.id === thread.id)!,
        userMessage,
        assistantMessage,
      };
    });
  }

  function pending(
    bookId: string,
    item: PreparedCheckpoint,
    input: PreviewCheckpointAdjustRequest,
  ) {
    const { view, version, snapshot } = item;
    const event = db
      .prepare(
        `SELECT * FROM learning_events
         WHERE id=? AND book_id=? AND chapter_id=? AND question_id=? AND event_type='checkpoint'`,
      )
      .get(input.eventId, bookId, item.chapterId, view.questionId) as
      EventRow | undefined;
    const activeThreadEvent = db
      .prepare(
        `SELECT 1 FROM checkpoint_threads
         WHERE book_id=? AND chapter_id=? AND question_id=? AND active_event_id=?
         LIMIT 1`,
      )
      .get(bookId, item.chapterId, view.questionId, input.eventId);
    const hasThreads = db
      .prepare(
        `SELECT 1 FROM checkpoint_threads
         WHERE book_id=? AND chapter_id=? AND question_id=? LIMIT 1`,
      )
      .get(bookId, item.chapterId, view.questionId);
    if (
      !event ||
      event.confirmed_at ||
      event.superseded_by ||
      normalizeAnswerMode(event.answer_mode) !== 'free_text' ||
      !event.pending_draft_json ||
      (!!hasThreads && !activeThreadEvent) ||
      view.stale ||
      version !== event.question_version ||
      event.object_ids_json !== JSON.stringify(snapshot.coverageObjectIds)
    )
      sessionError(409, 'No matching pending verdict.');
    const verdict = JSON.parse(
      event.pending_draft_json,
    ) as PendingCheckpointVerdict;
    return {
      verdict,
      schedule: {
        bookId,
        ...timing(input),
        eventId: input.eventId,
        points: decisions(verdict, input),
      },
    };
  }

  /**
   * Thread that owns the confirmed judgment for `eventId`. A caller-supplied
   * `threadId` wins when that thread currently references the event, so a
   * pending event shared by a backtracked thread is confirmed where the
   * reader confirmed it; otherwise the lowest matching `seq` keeps ownership.
   */
  function owningThread(
    bookId: string,
    chapterId: string,
    questionId: string,
    eventId: string,
    threadId?: string,
  ) {
    const matches = `book_id=? AND chapter_id=? AND question_id=?
             AND (
               active_event_id=?
               OR id IN (SELECT thread_id FROM checkpoint_messages WHERE book_id=? AND learning_event_id=?)
             )`;
    const row = (sql: string, ...params: string[]) =>
      db.prepare(sql).get(...params) as { id: string } | undefined;
    if (threadId) {
      const explicit = row(
        `SELECT id FROM checkpoint_threads WHERE id=? AND ${matches}`,
        threadId,
        bookId,
        chapterId,
        questionId,
        eventId,
        bookId,
        eventId,
      );
      if (explicit) return explicit;
    }
    return row(
      `SELECT id FROM checkpoint_threads
           WHERE ${matches}
           ORDER BY CASE WHEN active_event_id=? THEN 0 ELSE 1 END, seq ASC LIMIT 1`,
      bookId,
      chapterId,
      questionId,
      eventId,
      bookId,
      eventId,
      eventId,
    );
  }

  function preview(
    bookId: string,
    questionId: string,
    input: PreviewCheckpointAdjustRequest,
  ): PreviewCheckpointAdjustResponse {
    const item = store.get(bookId, questionId);
    const { schedule } = pending(bookId, item, input);
    const baselines = confirmedChain(
      bookId,
      item.chapterId,
      questionId,
    )?.baselines;
    const { results, previewDueByObjectId } = scheduler.previewAdjustments({
      ...schedule,
      ...(baselines ? { baselines } : {}),
    });
    return { results, previewDueByObjectId };
  }

  function confirm(
    bookId: string,
    questionId: string,
    input: ConfirmCheckpointRequest,
  ): ConfirmCheckpointResponse {
    return withImmediateTransaction(db, () => {
      const item = store.get(bookId, questionId);
      const hash = fingerprint(bookId, questionId, input);
      const replay = db
        .prepare(
          'SELECT id,payload_hash FROM learning_events WHERE request_id=?',
        )
        .get(input.requestId) as
        { id: string; payload_hash: string | null } | undefined;
      if (replay) {
        const summary = item.view.confirmedSummary;
        if (
          !summary ||
          summary.eventId !== replay.id ||
          hash !== replay.payload_hash
        )
          sessionError(409, 'Request ID already used.');
        const replayThread = db
          .prepare(
            `SELECT id FROM checkpoint_threads
             WHERE book_id=? AND chapter_id=? AND question_id=? AND is_confirmed=1
             ORDER BY seq ASC LIMIT 1`,
          )
          .get(bookId, item.chapterId, questionId) as
          { id: string } | undefined;
        return {
          eventId: summary.eventId,
          confirmedAt: summary.confirmedAt,
          results: summary.results,
          idempotentReplay: true,
          confirmedThreadId: replayThread?.id ?? null,
        };
      }
      const { verdict, schedule } = pending(bookId, item, input);
      const chainInfo = confirmedChain(bookId, item.chapterId, questionId);
      const existing = chainInfo?.existing;
      if (existing && input.updateConfirmed !== true)
        sessionError(
          409,
          'Checkpoint already has a confirmed judgment; resubmit with updateConfirmed: true to update.',
        );
      let effectiveSchedule = schedule as typeof schedule & {
        baselines?: Record<string, FsrsCardState>;
        supersedes?: string;
      };
      if (chainInfo) {
        const { chain, root } = chainInfo;
        const chainIds = chain.map((entry) => entry.id);
        const placeholders = chainIds.map(() => '?').join(',');
        const newerReview = db
          .prepare(
            `SELECT 1 FROM review_logs rl
             JOIN review_items ri ON ri.id=rl.review_item_id
             WHERE rl.book_id=? AND ri.book_id=? AND rl.reviewed_at >= ?
               AND ri.knowledge_object_id IN (SELECT value FROM json_each(?))
               AND (rl.learning_event_id IS NULL OR rl.learning_event_id NOT IN (${placeholders}))
             LIMIT 1`,
          )
          .get(
            bookId,
            bookId,
            root.confirmed_at ?? existing!.confirmed_at!,
            JSON.stringify(item.snapshot.coverageObjectIds),
            ...chainIds,
          );
        if (newerReview)
          sessionError(
            409,
            '确认后已有新的复习记录，无法用本次判定覆盖当前复习进度。',
          );
        effectiveSchedule = {
          ...schedule,
          baselines: chainInfo.baselines,
          supersedes: existing!.id,
        };
      }
      if (input.sessionId)
        sessions.writeSessionInTx(
          input.sessionId,
          { chapterId: item.chapterId, stage: 'reading' },
          bookId,
        );
      const response = finalizeInTx(
        runtime,
        verdict,
        effectiveSchedule,
        input,
        hash,
      );
      if (existing) {
        db.prepare(
          'UPDATE learning_events SET superseded_by=? WHERE id=? AND book_id=?',
        ).run(response.eventId, existing.id, bookId);
      }
      const targetThread = owningThread(
        bookId,
        item.chapterId,
        questionId,
        input.eventId,
        input.threadId,
      );
      if (targetThread) {
        db.prepare(
          `UPDATE checkpoint_threads
           SET is_confirmed=(CASE WHEN id=? THEN 1 ELSE 0 END),
               updated_at=(CASE WHEN id=? THEN ? ELSE updated_at END)
           WHERE book_id=? AND chapter_id=? AND question_id=?`,
        ).run(
          targetThread.id,
          targetThread.id,
          response.confirmedAt,
          bookId,
          item.chapterId,
          questionId,
        );
        db.prepare(
          `UPDATE checkpoint_threads SET active_event_id=? WHERE id=? AND book_id=?`,
        ).run(input.eventId, targetThread.id, bookId);
      }
      store.markInTx(bookId, item.chapterId, questionId, 'answered');
      if (!existing)
        db.prepare(
          'UPDATE questions SET used_count=used_count+1 WHERE id=? AND book_id=?',
        ).run(questionId, bookId);
      return { ...response, confirmedThreadId: targetThread?.id ?? null };
    });
  }
  return {
    list: store.list,
    draft,
    hint,
    submit,
    preview,
    confirm,
    createThread,
    deleteThread,
    backtrackThread,
    followup,
  };
}

export function finalizeInTx(
  { db }: PrepRuntime,
  verdict: PendingCheckpointVerdict,
  schedule: {
    bookId: string;
    eventId: string;
    nowIso: string;
    localDay: string;
    tzOffset: number;
    targetRetention: number;
    points: ReturnType<typeof decisions>;
    baselines?: Record<string, FsrsCardState>;
    supersedes?: string;
  },
  input: ConfirmCheckpointRequest,
  hash: string,
  extraExclusions?: readonly { objectId: string; reason: string }[],
): ConfirmCheckpointResponse {
  const scheduler = createFsrsWriteService(db);
  const { eventId, nowIso, localDay, tzOffset, targetRetention } = schedule;
  const { results, schedulerBefore, schedulerAfter } =
    scheduler.writeInTx(schedule);
  const judgments = schedule.points.map(
    ({ adjustmentAction, ...point }, index) => {
      const {
        masteryScore: _score,
        masteryColor: _color,
        ...result
      } = results[index]!;
      const judgment: PointJudgment = {
        objectId: point.objectId,
        explanation: point.feedback,
        verdict: point.verdict,
        modelSuggestedRating: point.suggestedRating,
        adjustment: result.stateWrite ? adjustmentAction : 'disable',
        finalRating: result.finalRating,
        ratingSource: result.ratingSource,
      };
      return { ...point, ...judgment, result, targetRetention };
    },
  );
  const exclusions = [
    ...results
      .filter((point) => !point.stateWrite)
      .map(({ objectId }) => ({ objectId, reason: 'disabled' })),
    ...(extraExclusions ?? []),
  ];
  const writes = results.some((point) => point.stateWrite);
  const lowered = judgments.some(
    ({ finalRating, suggestedRating }) =>
      finalRating !== null && finalRating !== suggestedRating,
  );
  const finalRating = writes
    ? applyCheckpointAdjustment(
        verdict.wholeSuggestedRating,
        lowered ? 'downgrade_one' : 'accept',
      ).finalRating
    : null;
  db.prepare(
    `UPDATE learning_events SET session_id=coalesce(?,session_id),point_judgments_json=?,explicit_exclusions_json=?,
        model_suggested_rating=?,final_rating=?,rating_source=?,scheduler_before_json=?,scheduler_after_json=?,state_write=?,
        pending_draft_json=NULL,confirmed_at=?,local_day=?,tz_offset=?,request_id=?,payload_hash=?,
        supersedes=coalesce(?,supersedes) WHERE id=? AND confirmed_at IS NULL`,
  ).run(
    input.sessionId ?? null,
    JSON.stringify(judgments),
    JSON.stringify(exclusions),
    verdict.wholeSuggestedRating,
    finalRating,
    writes ? (lowered ? 'user_downgraded' : 'user_confirmed') : null,
    JSON.stringify(schedulerBefore),
    JSON.stringify(schedulerAfter),
    Number(writes),
    nowIso,
    localDay,
    tzOffset,
    input.requestId,
    hash,
    schedule.supersedes ?? null,
    eventId,
  );
  return { eventId, idempotentReplay: false, confirmedAt: nowIso, results };
}
