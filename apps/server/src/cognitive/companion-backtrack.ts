import { randomUUID } from 'node:crypto';
import type {
  CompanionBacktrackRequest,
  CompanionBacktrackResponse,
  CompanionCursor,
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

function restoredState(
  source: ThreadRow,
  snapshot: CompanionCursor | null,
): CursorState {
  const base = stateFromThread(source);
  if (!snapshot) return { ...base, pendingConfirmEventId: null };
  return {
    chapterId: snapshot.chapterId,
    clusterId: snapshot.clusterId,
    unitId: snapshot.unitId,
    phase: snapshot.phase,
    trackMode: snapshot.trackMode,
    tempTrackOverride: snapshot.tempTrackOverride,
    intensity: snapshot.intensity,
    activeHintLevel: snapshot.activeHintLevel,
    pendingConfirmEventId: null,
  };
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
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'[]',NULL,?,?)`,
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
        row.structured_payload_json,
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
