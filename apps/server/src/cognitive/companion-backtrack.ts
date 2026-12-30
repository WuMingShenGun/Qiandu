import { randomUUID } from 'node:crypto';
import type {
  CompanionBacktrackRequest,
  CompanionBacktrackResponse,
  CompanionCursor,
  CompanionCursorPhase,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { createPendingConfirmDraftLoader } from './companion-assessment.ts';
import {
  createPlanLoader,
  detailFor,
  parseJson,
  requireBook,
  requireThread,
  stateFromThread,
  type CursorState,
  type MessageRow,
  type ThreadRow,
} from './companion-store.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

function parseCursorSnapshot(raw: string | null): CompanionCursor | null {
  const parsed = parseJson<CompanionCursor | null>(raw, null);
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof parsed.phase !== 'string' || typeof parsed.trackMode !== 'string')
    return null;
  if (typeof parsed.intensity !== 'string') return null;
  return parsed;
}

function restoredPhase(phase: CompanionCursorPhase): CompanionCursorPhase {
  // A fork clears pending_confirm_event_id (the pending draft belongs to the
  // source thread), so a cluster_confirm cursor would strand the reader on a
  // confirm card that can never resolve. Re-open the challenge instead.
  return phase === 'cluster_confirm' ? 'cluster_challenge' : phase;
}

function restoredState(
  source: ThreadRow,
  snapshot: CompanionCursor | null,
): CursorState {
  const base = stateFromThread(source);
  if (!snapshot)
    return {
      ...base,
      phase: restoredPhase(base.phase),
      pendingConfirmEventId: null,
    };
  return {
    chapterId: snapshot.chapterId,
    clusterId: snapshot.clusterId,
    unitId: snapshot.unitId,
    phase: restoredPhase(snapshot.phase),
    trackMode: snapshot.trackMode,
    tempTrackOverride: snapshot.tempTrackOverride,
    intensity: snapshot.intensity,
    activeHintLevel: snapshot.activeHintLevel,
    pendingConfirmEventId: null,
  };
}

function supersedeConfirmCardPayload(raw: string | null): string | null {
  if (!raw) return raw;
  const payload = parseJson<Record<string, unknown> | null>(raw, null);
  if (!payload || typeof payload !== 'object') return raw;
  const card = payload.confirmCard;
  if (!card || typeof card !== 'object') return raw;
  const cardRecord = card as Record<string, unknown>;
  // Confirmed cards keep their settled state; only unconfirmed pending cards
  // copied into a fork are superseded because the fork has no pending draft.
  if (cardRecord.confirmed || cardRecord.superseded) return raw;
  return JSON.stringify({
    ...payload,
    confirmCard: { ...cardRecord, superseded: true },
  });
}

function completedChapterIdsInHistory(
  history: readonly MessageRow[],
): ReadonlySet<string> {
  const completed = new Set<string>();
  for (const row of history) {
    if (row.kind !== 'closing' && row.kind !== 'transition') continue;
    const snapshot = parseJson<{
      readonly chapterId?: unknown;
      readonly phase?: unknown;
    } | null>(row.cursor_snapshot_json, null);
    if (!snapshot || typeof snapshot !== 'object') continue;
    const payload = parseJson<Record<string, unknown> | null>(
      row.structured_payload_json,
      null,
    );
    const chapterDone =
      snapshot.phase === 'chapter_done' || payload?.closingStage === 'done';
    if (!chapterDone) continue;
    const chapterId =
      typeof snapshot.chapterId === 'string'
        ? snapshot.chapterId
        : typeof payload?.chapterId === 'string'
          ? payload.chapterId
          : null;
    if (chapterId) completed.add(chapterId);
  }
  return completed;
}

function forkMilestoneDigests(
  runtime: PrepRuntime,
  bookId: string,
  source: ThreadRow,
  history: readonly MessageRow[],
  target: MessageRow,
  cursorChapterId: string | null,
): string {
  const entries = parseJson<unknown[]>(source.milestone_digests_json, []);
  if (!Array.isArray(entries) || entries.length === 0) return '[]';
  const completedChapterIds = completedChapterIdsInHistory(history);
  const chapterOrders = new Map<string, number>(
    (
      runtime.db
        .prepare('SELECT id, chapter_index FROM book_chapters WHERE book_id=?')
        .all(bookId) as Array<{ id: string; chapter_index: number }>
    ).map((row) => [row.id, row.chapter_index]),
  );
  const targetTime = Date.parse(target.created_at);
  const targetOrder = cursorChapterId
    ? chapterOrders.get(cursorChapterId)
    : undefined;
  const kept = entries.filter((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      return false;
    const record = entry as Record<string, unknown>;
    const chapterId =
      typeof record.chapterId === 'string' ? record.chapterId.trim() : '';
    if (!chapterId) return false;
    // A chapter with a completion record in the copied history was finished
    // before the fork point and is always safe to keep.
    if (completedChapterIds.has(chapterId)) return true;
    if (chapterId === cursorChapterId) return false;
    if (typeof record.completedAt !== 'string') return false;
    const completedTime = Date.parse(record.completedAt);
    if (!Number.isFinite(completedTime) || !Number.isFinite(targetTime))
      return false;
    if (completedTime > targetTime) return false;
    const order = chapterOrders.get(chapterId);
    if (
      order !== undefined &&
      targetOrder !== undefined &&
      order >= targetOrder
    )
      return false;
    return true;
  });
  return JSON.stringify(kept);
}

export function backtrackCompanionThread(
  runtime: PrepRuntime,
  bookId: string,
  threadId: string,
  input: CompanionBacktrackRequest,
): CompanionBacktrackResponse {
  const { db, clock } = runtime;
  const now = clock.toIsoString();
  const loadPlan = createPlanLoader(db, bookId);
  const pendingDraftLoader = createPendingConfirmDraftLoader(runtime);
  return withImmediateTransaction(db, () => {
    requireBook(db, bookId);
    const source = requireThread(db, bookId, threadId);
    const target = db
      .prepare('SELECT * FROM companion_messages WHERE id=? AND thread_id=?')
      .get(input.beforeMessageId, threadId) as MessageRow | undefined;
    if (!target) sessionError(404, '要分叉的消息不存在。');
    if (target.role !== 'user') sessionError(400, '只能从读者消息处发起分叉。');

    const previous = db
      .prepare(
        `SELECT * FROM companion_messages
         WHERE thread_id=? AND seq<? ORDER BY seq DESC LIMIT 1`,
      )
      .get(threadId, target.seq) as MessageRow | undefined;
    const snapshot =
      parseCursorSnapshot(target.cursor_snapshot_json) ??
      parseCursorSnapshot(previous?.cursor_snapshot_json ?? null);
    const state = restoredState(source, snapshot);

    const history = db
      .prepare(
        `SELECT * FROM companion_messages
         WHERE thread_id=? AND seq<? ORDER BY seq ASC`,
      )
      .all(threadId, target.seq) as unknown as MessageRow[];
    const milestoneDigestsJson = forkMilestoneDigests(
      runtime,
      bookId,
      source,
      history,
      target,
      state.chapterId,
    );

    const newThreadId = randomUUID();
    const suffix = '（分叉）';
    const title = `${Array.from(source.title)
      .slice(0, Math.max(1, 200 - suffix.length))
      .join('')}${suffix}`;
    db.prepare(
      `INSERT INTO companion_threads (
         id, book_id, title, parent_thread_id, forked_before_message_id,
         cursor_chapter_id, cursor_cluster_id, cursor_unit_id, cursor_phase,
         track_mode, temp_track_override, intensity, active_hint_level,
         milestone_digests_json, pending_confirm_event_id, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?)`,
    ).run(
      newThreadId,
      bookId,
      title,
      source.id,
      target.id,
      state.chapterId,
      state.clusterId,
      state.unitId,
      state.phase,
      state.trackMode,
      state.tempTrackOverride,
      state.intensity,
      state.activeHintLevel,
      milestoneDigestsJson,
      now,
      now,
    );
    const insertMessage = db.prepare(
      `INSERT INTO companion_messages (
         id, thread_id, seq, role, kind, content, thought,
         structured_payload_json, cursor_snapshot_json, learning_event_id,
         request_id, model_meta_json, created_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?)`,
    );
    for (const row of history) {
      insertMessage.run(
        randomUUID(),
        newThreadId,
        row.seq,
        row.role,
        row.kind,
        row.content,
        row.thought,
        row.kind === 'confirm_card'
          ? supersedeConfirmCardPayload(row.structured_payload_json)
          : row.structured_payload_json,
        row.cursor_snapshot_json,
        row.learning_event_id,
        row.model_meta_json,
        row.created_at,
      );
    }
    return {
      detail: detailFor(db, bookId, newThreadId, loadPlan, pendingDraftLoader),
    };
  });
}
