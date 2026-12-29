import { randomUUID } from 'node:crypto';
import type {
  CompanionBacktrackRequest,
  CompanionBacktrackResponse,
  CompanionConfirmRequest,
  CompanionConfirmResponse,
  CompanionCreateThreadRequest,
  CompanionDeleteThreadResponse,
  CompanionOverviewResponse,
  CompanionStreamEvent,
  CompanionThreadResponse,
  CompanionThreadsResponse,
  CompanionTurnRequest,
  CompanionUpdateThreadRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import {
  createHybridRetrievalService,
  type HybridRetrievalService,
} from '../retrieval/hybrid-retrieval.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import { createPendingConfirmDraftLoader } from './companion-assessment.ts';
import { backtrackCompanionThread } from './companion-backtrack.ts';
import { createCompanionConfirmer } from './companion-confirm.ts';
import { buildOpeningView } from './companion-opening.ts';
import { loadCompanionOverview } from './companion-overview.ts';
import {
  buildThreadResponse,
  checkChapterExists,
  computeCursor,
  createPlanLoader,
  defaultChapterForBook,
  deleteThreadRow,
  detailFor,
  findMessageByRequestId,
  insertMessageRow,
  insertThreadRow,
  listThreadRows,
  loadReplayMessageRows,
  maxMessageSeq,
  nextActiveChapter,
  requireBook,
  requireThread,
  saveThreadCursor,
  threadSummary,
  toMessage,
  updateThreadRowSettings,
  type BookRow,
  type CursorState,
  type DraftMessage,
  type MessageRow,
  type TurnResult,
} from './companion-store.ts';
import {
  markConfirmCardsSupersededInTx,
  assertIntensity,
  assertOptionalChapterId,
  assertTitle,
  assertTrackMode,
  executeTurn,
  normalizeRequestId,
  normalizedTurnInput,
  readRequestFingerprint,
  turnFingerprint,
} from './companion-turn.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

export function createCompanionService(
  runtime: PrepRuntime,
  options: { readonly retrieval?: HybridRetrievalService } = {},
) {
  const { db, clock } = runtime;
  const retrieval =
    options.retrieval ?? createHybridRetrievalService(db, clock);
  const gate = createCognitiveAiGate(db);
  const pendingDraftLoader = createPendingConfirmDraftLoader(runtime);
  const confirmer = createCompanionConfirmer(runtime);
  const active = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly requestId: string;
      readonly fingerprint: string;
    }
  >();
  const inflight = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly promise: Promise<TurnResult>;
    }
  >();

  function checkPhysicalPage(book: BookRow, page: number) {
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > Number(book.page_count ?? 0)
    )
      sessionError(400, '页码超出当前书范围。');
  }

  function listThreads(bookId: string): CompanionThreadsResponse {
    requireBook(db, bookId);
    const loadPlan = createPlanLoader(db, bookId);
    return {
      threads: listThreadRows(db, bookId).map((row) =>
        threadSummary(row, loadPlan),
      ),
    };
  }

  function getThread(
    bookId: string,
    threadId: string,
  ): CompanionThreadResponse {
    return {
      detail: detailFor(db, bookId, threadId, undefined, pendingDraftLoader),
    };
  }

  function createThread(
    bookId: string,
    request: CompanionCreateThreadRequest = {},
  ): CompanionThreadResponse {
    const book = requireBook(db, bookId);
    const now = clock.toIsoString();
    const explicitChapterId =
      request.chapterId === undefined
        ? null
        : assertOptionalChapterId(request.chapterId);
    const chapter = explicitChapterId
      ? checkChapterExists(db, bookId, explicitChapterId)
      : defaultChapterForBook(db, bookId);
    const trackMode =
      request.trackMode === undefined
        ? 'read_guided'
        : assertTrackMode(request.trackMode);
    const intensity =
      request.intensity === undefined
        ? 'standard'
        : assertIntensity(request.intensity);
    const title =
      request.title === undefined
        ? chapter?.title?.trim() || '伴读对话'
        : assertTitle(request.title);
    const loadPlan = createPlanLoader(db, bookId);
    const loaded = loadPlan(chapter?.id ?? null);
    const next = nextActiveChapter(db, bookId, chapter);
    const opening = buildOpeningView(book, loaded, intensity, next);
    const state: CursorState = {
      chapterId: chapter?.id ?? null,
      clusterId: null,
      unitId: null,
      phase: opening.phase,
      trackMode,
      tempTrackOverride: null,
      intensity,
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    const cursor = computeCursor(state, loaded);
    const threadId = randomUUID();
    const openingDraft: DraftMessage = {
      role: 'assistant',
      kind: 'opening',
      content: opening.content,
      thought: null,
      structuredPayload: opening.structuredPayload,
      cursorSnapshot: cursor,
      requestId: null,
      modelMeta: null,
    };
    const detail = withImmediateTransaction(db, () => {
      insertThreadRow(db, {
        id: threadId,
        bookId,
        title,
        state,
        createdAt: now,
      });
      insertMessageRow(db, threadId, 1, openingDraft, now);
      return detailFor(db, bookId, threadId, loadPlan, pendingDraftLoader);
    });
    return { detail };
  }

  function updateThread(
    bookId: string,
    threadId: string,
    request: CompanionUpdateThreadRequest,
  ): CompanionThreadResponse {
    const book = requireBook(db, bookId);
    const current = requireThread(db, bookId, threadId);
    if (active.has(threadId))
      sessionError(409, '这条伴读对话正在生成回复，暂时不能修改。');
    const now = clock.toIsoString();
    const loadPlan = createPlanLoader(db, bookId);
    const title =
      request.title === undefined ? undefined : assertTitle(request.title);
    const trackMode =
      request.trackMode === undefined
        ? undefined
        : assertTrackMode(request.trackMode);
    const intensity =
      request.intensity === undefined
        ? undefined
        : assertIntensity(request.intensity);
    const chapterId =
      request.chapterId === undefined
        ? undefined
        : assertOptionalChapterId(request.chapterId);
    if (chapterId !== undefined && !chapterId)
      sessionError(400, 'chapterId 无效。');
    withImmediateTransaction(db, () => {
      updateThreadRowSettings(db, {
        threadId,
        bookId,
        title: title ?? current.title,
        trackMode: trackMode ?? current.track_mode,
        intensity: intensity ?? current.intensity,
        updatedAt: now,
      });
      if (chapterId) {
        const chapter = checkChapterExists(db, bookId, chapterId);
        const loaded = loadPlan(chapter.id);
        const next = nextActiveChapter(db, bookId, chapter);
        const opening = buildOpeningView(
          book,
          loaded,
          intensity ?? current.intensity,
          next,
        );
        const state: CursorState = {
          chapterId: chapter.id,
          clusterId: null,
          unitId: null,
          phase: opening.phase,
          trackMode: trackMode ?? current.track_mode,
          tempTrackOverride: null,
          intensity: intensity ?? current.intensity,
          activeHintLevel: 'none',
          pendingConfirmEventId: null,
        };
        if (current.pending_confirm_event_id) {
          db.prepare(
            `UPDATE learning_events SET pending_draft_json=NULL
             WHERE id=? AND book_id=? AND event_type='checkpoint' AND confirmed_at IS NULL`,
          ).run(current.pending_confirm_event_id, bookId);
          markConfirmCardsSupersededInTx(
            db,
            threadId,
            current.pending_confirm_event_id,
          );
        }
        const cursor = computeCursor(state, loaded);
        const content = `（已把这条对话切到《${chapter.title}》。）\n\n${opening.content}`;
        const nextSeq = maxMessageSeq(db, threadId) + 1;
        insertMessageRow(
          db,
          threadId,
          nextSeq,
          {
            role: 'assistant',
            kind: 'opening',
            content,
            thought: null,
            structuredPayload: opening.structuredPayload,
            cursorSnapshot: cursor,
            requestId: null,
            modelMeta: null,
          },
          now,
        );
        saveThreadCursor(db, threadId, bookId, state, now);
      }
    });
    return {
      detail: detailFor(db, bookId, threadId, loadPlan, pendingDraftLoader),
    };
  }

  function deleteThread(
    bookId: string,
    threadId: string,
  ): CompanionDeleteThreadResponse {
    requireThread(db, bookId, threadId);
    const running = active.get(threadId);
    if (running)
      running.controller.abort(
        new DOMException('Thread deleted.', 'AbortError'),
      );
    withImmediateTransaction(db, () => {
      deleteThreadRow(db, bookId, threadId);
    });
    return { deletedThreadId: threadId };
  }

  function cancelThread(
    bookId: string,
    threadId: string,
    requestId?: string,
  ): boolean {
    requireThread(db, bookId, threadId);
    const normalized =
      requestId === undefined ? undefined : normalizeRequestId(requestId);
    const running = active.get(threadId);
    if (!running || (normalized && running.requestId !== normalized))
      return false;
    running.controller.abort(
      new DOMException('Canceled by reader.', 'AbortError'),
    );
    return true;
  }

  function replayTurn(
    bookId: string,
    threadId: string,
    duplicate: MessageRow,
  ): TurnResult {
    const loadPlan = createPlanLoader(db, bookId);
    const rows = loadReplayMessageRows(db, threadId, duplicate.seq);
    return buildThreadResponse(
      db,
      bookId,
      threadId,
      rows.map(toMessage),
      loadPlan,
      pendingDraftLoader,
    );
  }

  function turn(
    bookId: string,
    threadId: string,
    rawInput: CompanionTurnRequest,
    options: {
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: CompanionStreamEvent) => void;
    } = {},
  ): Promise<TurnResult> {
    const book = requireBook(db, bookId);
    const thread = requireThread(db, bookId, threadId);
    const input = normalizedTurnInput(rawInput);
    const fingerprint = turnFingerprint(bookId, threadId, input);

    const running = inflight.get(input.requestId);
    if (running) {
      if (running.fingerprint !== fingerprint)
        sessionError(409, 'requestId 已用于不同的伴读操作。');
      return running.promise;
    }
    const duplicate = findMessageByRequestId(db, input.requestId);
    if (duplicate) {
      if (duplicate.thread_id !== threadId || duplicate.role !== 'user')
        sessionError(409, 'requestId 已用于不同的伴读操作。');
      if (
        readRequestFingerprint(duplicate.structured_payload_json) !==
        fingerprint
      )
        sessionError(409, 'requestId 已用于不同的伴读操作。');
      return Promise.resolve(replayTurn(bookId, threadId, duplicate));
    }
    if (active.has(threadId))
      sessionError(409, '这条伴读对话正在生成回复，请稍候。');
    gate.assertBookAiAllowed(bookId, input.requestId);
    if (input.currentPhysicalPage !== null)
      checkPhysicalPage(book, input.currentPhysicalPage);

    const controller = new AbortController();
    const external = options.signal;
    const abortFromExternal = () =>
      controller.abort(
        external?.reason ?? new DOMException('Canceled.', 'AbortError'),
      );
    if (external?.aborted) abortFromExternal();
    else external?.addEventListener('abort', abortFromExternal, { once: true });

    const record = { controller, requestId: input.requestId, fingerprint };
    active.set(threadId, record);
    const promise = (async () => {
      try {
        return await executeTurn(
          runtime,
          book,
          thread,
          input,
          fingerprint,
          controller.signal,
          options.onEvent,
          (cursor) => {
            if (!controller.signal.aborted)
              options.onEvent?.({ type: 'cursor_updated', cursor });
          },
          { retrieval },
        );
      } finally {
        if (active.get(threadId) === record) active.delete(threadId);
        external?.removeEventListener('abort', abortFromExternal);
        inflight.delete(input.requestId);
      }
    })();
    inflight.set(input.requestId, { fingerprint, promise });
    return promise;
  }

  async function confirm(
    bookId: string,
    threadId: string,
    input: CompanionConfirmRequest,
  ): Promise<CompanionConfirmResponse> {
    return confirmer.confirm(bookId, threadId, input);
  }

  function backtrack(
    bookId: string,
    threadId: string,
    input: CompanionBacktrackRequest,
  ): CompanionBacktrackResponse {
    return backtrackCompanionThread(runtime, bookId, threadId, input);
  }

  function getOverview(
    bookId: string,
    chapterId: string,
  ): CompanionOverviewResponse {
    return loadCompanionOverview(runtime, bookId, chapterId);
  }

  return {
    listThreads,
    createThread,
    getThread,
    updateThread,
    deleteThread,
    turn,
    confirm,
    backtrack,
    getOverview,
    cancelThread,
    shutdown() {
      for (const item of active.values())
        item.controller.abort(
          new DOMException('Companion service stopped.', 'AbortError'),
        );
    },
  };
}

export type CompanionService = ReturnType<typeof createCompanionService>;
