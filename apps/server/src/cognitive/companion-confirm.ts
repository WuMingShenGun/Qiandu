import type { DatabaseSync } from 'node:sqlite';
import type {
  CompanionConfirmRequest,
  CompanionConfirmResponse,
  CompanionChallengeTarget,
  PendingCheckpointVerdict,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import {
  challengeFromEvent,
  confirmCardConfirmedDetails,
  createPendingConfirmDraftLoader,
  parseObjectIds,
  type CompanionEventRow,
} from './companion-assessment.ts';
import {
  detailFor,
  insertMessageRow,
  listMessageRows,
  loadThreadRow,
  maxMessageSeq,
  parseJson,
  requireBook,
  requireThread,
  saveThreadCursor,
  stateFromThread,
  toMessage,
  createPlanLoader,
  type DraftMessage,
} from './companion-store.ts';
import { CompanionFlowEngine } from './companion-turn.ts';
import {
  confirmJudgment,
  createJudgmentService,
} from './fsrs-judgment-kernel.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

function loadEventRow(
  db: DatabaseSync,
  bookId: string,
  eventId: string,
): CompanionEventRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM learning_events
       WHERE id=? AND book_id=? AND event_type='checkpoint'`,
    )
    .get(eventId, bookId) as CompanionEventRow | undefined;
  return row;
}

function eventScopeKey(event: CompanionEventRow): string {
  return event.question_id ?? `companion-event:${event.id}`;
}

function parseVerdict(event: CompanionEventRow): PendingCheckpointVerdict {
  if (!event.pending_draft_json)
    sessionError(409, 'No matching pending verdict.');
  try {
    return JSON.parse(event.pending_draft_json) as PendingCheckpointVerdict;
  } catch {
    sessionError(409, 'No matching pending verdict.');
  }
}

function challengeForEvent(
  db: DatabaseSync,
  bookId: string,
  event: CompanionEventRow,
): CompanionChallengeTarget {
  const challenge = challengeFromEvent(db, bookId, event);
  if (challenge.kind === 'cluster' && !challenge.label) {
    const row = db
      .prepare('SELECT claim FROM argument_clusters WHERE id=? AND book_id=?')
      .get(challenge.clusterId, bookId) as { claim: string } | undefined;
    if (row) return { ...challenge, label: row.claim };
  }
  return challenge;
}

function updateConfirmedCardMessage(
  db: DatabaseSync,
  threadId: string,
  event: CompanionEventRow,
  verdict: PendingCheckpointVerdict,
  input: CompanionConfirmRequest,
  confirmed: {
    readonly confirmedAt: string;
    readonly results: CompanionConfirmResponse['confirmation']['results'];
  },
) {
  const row = db
    .prepare(
      `SELECT id, structured_payload_json FROM companion_messages
       WHERE thread_id=? AND kind='confirm_card' AND learning_event_id=?
       ORDER BY seq ASC LIMIT 1`,
    )
    .get(threadId, event.id) as
    { id: string; structured_payload_json: string | null } | undefined;
  if (!row) return;
  const payload = parseJson<Record<string, unknown> | null>(
    row.structured_payload_json,
    null,
  );
  if (!payload || typeof payload !== 'object') return;
  const card = payload.confirmCard;
  if (!card || typeof card !== 'object') return;
  db.prepare(
    'UPDATE companion_messages SET structured_payload_json=? WHERE id=?',
  ).run(
    JSON.stringify({
      ...payload,
      confirmCard: {
        ...(card as Record<string, unknown>),
        confirmed: {
          confirmedAt: confirmed.confirmedAt,
          results: confirmed.results,
          details: confirmCardConfirmedDetails(verdict, confirmed.results, {
            ...(input.adjustments ? { adjustments: input.adjustments } : {}),
            ...(input.downgradeAll !== undefined
              ? { downgradeAll: input.downgradeAll }
              : {}),
          }),
        },
      },
    }),
    row.id,
  );
}

export function createCompanionConfirmer(runtime: PrepRuntime) {
  const { db } = runtime;
  const judge = createJudgmentService(runtime);
  const pendingLoader = createPendingConfirmDraftLoader(runtime);

  async function confirm(
    bookId: string,
    threadId: string,
    input: CompanionConfirmRequest,
  ): Promise<CompanionConfirmResponse> {
    const book = requireBook(db, bookId);
    const thread = requireThread(db, bookId, threadId);
    const replayRow = db
      .prepare('SELECT id FROM learning_events WHERE request_id=?')
      .get(input.requestId) as { id: string } | undefined;
    if (replayRow) {
      return withImmediateTransaction(db, () => {
        const event = loadEventRow(db, bookId, input.eventId);
        if (!event) sessionError(409, 'Request ID already used.');
        const outcome = confirmJudgment({
          db,
          bookId,
          scope: {
            bookId,
            eventType: 'checkpoint',
            chapterId: event.chapter_id ?? undefined,
            questionId: eventScopeKey(event),
          },
          scopeKey: eventScopeKey(event),
          input: {
            eventId: input.eventId,
            requestId: input.requestId,
            ...(input.adjustments
              ? { adjustments: { ...input.adjustments } }
              : {}),
            ...(input.downgradeAll !== undefined
              ? { downgradeAll: input.downgradeAll }
              : {}),
            ...(input.updateConfirmed !== undefined
              ? { updateConfirmed: input.updateConfirmed }
              : {}),
          },
          timing: judge.timing({}),
          coverageObjectIds: parseObjectIds(event.object_ids_json),
          resolveVerdict: () => parseVerdict(event),
        });
        const loadPlan = createPlanLoader(db, bookId);
        return {
          detail: detailFor(db, bookId, threadId, loadPlan, pendingLoader),
          confirmation: {
            eventId: outcome.eventId,
            confirmedAt: outcome.confirmedAt,
            idempotentReplay: outcome.idempotentReplay,
            results: outcome.results,
          },
        };
      });
    }
    if (thread.pending_confirm_event_id !== input.eventId)
      sessionError(409, 'No matching pending verdict.');
    const event = loadEventRow(db, bookId, input.eventId);
    if (
      !event ||
      event.confirmed_at ||
      event.superseded_by ||
      !event.pending_draft_json
    )
      sessionError(409, 'No matching pending verdict.');
    const verdict = parseVerdict(event);
    const challenge = challengeForEvent(db, bookId, event);
    const loadPlan = createPlanLoader(db, bookId);
    const loaded = loadPlan(thread.cursor_chapter_id);
    if (!loaded) sessionError(409, '当前章节已失效。');
    const existingRows = listMessageRows(db, threadId);
    const engine = new CompanionFlowEngine({
      runtime,
      book,
      thread,
      state: {
        ...stateFromThread(thread),
        pendingConfirmEventId: null,
        activeHintLevel: 'none',
      },
      existingRows,
      existingMessages: existingRows.map(toMessage),
      requestIdSeed: `${input.requestId}#confirm`,
      modelId: undefined,
      reasoningLevel: undefined,
      fingerprint: null,
      readerMessage: null,
    });
    engine.resolvedObjectIds = new Set(parseObjectIds(event.object_ids_json));
    await engine.enterAfterConfirm(loaded, challenge);
    const timing = judge.timing({});
    return withImmediateTransaction(db, () => {
      const fresh = loadThreadRow(db, bookId, threadId);
      if (!fresh) sessionError(404, 'Companion thread not found.');
      if (
        fresh.pending_confirm_event_id !== input.eventId ||
        fresh.cursor_chapter_id !== thread.cursor_chapter_id ||
        fresh.cursor_cluster_id !== thread.cursor_cluster_id ||
        fresh.cursor_unit_id !== thread.cursor_unit_id ||
        fresh.cursor_phase !== thread.cursor_phase ||
        fresh.track_mode !== thread.track_mode ||
        fresh.temp_track_override !== thread.temp_track_override ||
        fresh.intensity !== thread.intensity ||
        fresh.active_hint_level !== thread.active_hint_level
      )
        sessionError(409, '伴读游标在生成过程中发生变化，请重试。');
      const freshEvent = loadEventRow(db, bookId, input.eventId);
      if (
        !freshEvent ||
        freshEvent.confirmed_at ||
        freshEvent.superseded_by ||
        !freshEvent.pending_draft_json
      )
        sessionError(409, 'No matching pending verdict.');
      const outcome = confirmJudgment({
        db,
        bookId,
        scope: {
          bookId,
          eventType: 'checkpoint',
          chapterId: freshEvent.chapter_id ?? undefined,
          questionId: eventScopeKey(freshEvent),
        },
        scopeKey: eventScopeKey(freshEvent),
        input: {
          eventId: input.eventId,
          requestId: input.requestId,
          ...(input.adjustments
            ? { adjustments: { ...input.adjustments } }
            : {}),
          ...(input.downgradeAll !== undefined
            ? { downgradeAll: input.downgradeAll }
            : {}),
          ...(input.updateConfirmed !== undefined
            ? { updateConfirmed: input.updateConfirmed }
            : {}),
        },
        timing,
        coverageObjectIds: parseObjectIds(freshEvent.object_ids_json),
        resolveVerdict: () =>
          JSON.parse(
            freshEvent.pending_draft_json ?? '{}',
          ) as PendingCheckpointVerdict,
      });
      if (outcome.idempotentReplay)
        return {
          detail: detailFor(db, bookId, threadId, loadPlan, pendingLoader),
          confirmation: {
            eventId: outcome.eventId,
            confirmedAt: outcome.confirmedAt,
            idempotentReplay: true,
            results: outcome.results,
          },
        };
      updateConfirmedCardMessage(db, threadId, freshEvent, verdict, input, {
        confirmedAt: outcome.confirmedAt,
        results: outcome.results,
      });
      let seq = maxMessageSeq(db, threadId);
      for (const draft of engine.drafts as DraftMessage[]) {
        seq += 1;
        insertMessageRow(db, threadId, seq, draft, timing.nowIso);
      }
      saveThreadCursor(db, threadId, bookId, engine.state, timing.nowIso);
      return {
        detail: detailFor(db, bookId, threadId, loadPlan, pendingLoader),
        confirmation: {
          eventId: outcome.eventId,
          confirmedAt: outcome.confirmedAt,
          idempotentReplay: false,
          results: outcome.results,
        },
      };
    });
  }

  return { confirm };
}
