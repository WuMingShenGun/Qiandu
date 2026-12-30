import { randomUUID } from 'node:crypto';
import type {
  CompanionBacktrackRequest,
  CompanionBacktrackResponse,
  CompanionConfirmRequest,
  CompanionConfirmResponse,
  CompanionCreateThreadRequest,
  CompanionDeleteThreadResponse,
  CompanionOverviewResponse,
  CompanionPrerequisiteSummary,
  CompanionStreamEvent,
  CompanionThreadResponse,
  CompanionThreadsResponse,
  CompanionTurnRequest,
  CompanionUpdateThreadRequest,
  JumpCard,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import {
  createHybridRetrievalService,
  type HybridRetrievalService,
} from '../retrieval/hybrid-retrieval.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import {
  buildCoachExplainJumpCards,
  shouldSkipClusterChallenge,
} from './companion-dual-track.ts';
import { createPendingConfirmDraftLoader } from './companion-assessment.ts';
import { backtrackCompanionThread } from './companion-backtrack.ts';
import { createCompanionConfirmer } from './companion-confirm.ts';
import { buildOpeningView } from './companion-opening.ts';
import { loadCompanionOverview } from './companion-overview.ts';
import {
  buildDeterministicJumpInView,
  locateJumpTarget,
  type JumpTargetReady,
} from './companion-jump-in.ts';
import {
  attachPrerequisiteJumpCards,
  loadOneHopPrerequisites,
} from './companion-prerequisites.ts';
import type {
  CompanionBeatPlan,
  CompanionClusterPlan,
} from './companion-beat-planner.ts';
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
  loadChapterObjectIds,
  loadReplayMessageRows,
  loadThreadRow,
  maxMessageSeq,
  nextActiveChapter,
  requireBook,
  requireThread,
  saveThreadCursor,
  stateFromThread,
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
  readingTaskMessageContent,
  turnFingerprint,
} from './companion-turn.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

function lightCoachExplainDebriefContent(
  cluster: CompanionClusterPlan,
  beat: CompanionBeatPlan,
  clusterPosition: {
    readonly clusterIndex: number | null;
    readonly clusterTotal: number;
  },
): string {
  const pages =
    beat.startPhysicalPage === beat.endPhysicalPage
      ? `第 ${beat.startPhysicalPage} 页`
      : `第 ${beat.startPhysicalPage}–${beat.endPhysicalPage} 页`;
  const progress =
    clusterPosition.clusterIndex !== null && clusterPosition.clusterTotal > 0
      ? `论点 ${clusterPosition.clusterIndex}/${clusterPosition.clusterTotal} · 第 ${beat.beatIndex}/${beat.beatTotal} 段`
      : `第 ${beat.beatIndex}/${beat.beatTotal} 段`;
  return `接下来看「${cluster.claim}」（${progress}）：${pages}。点「下一段」或直接回复，我们继续往下拆讲。`;
}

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

  function assertPhysicalPageValue(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
      sessionError(400, '页码无效。');
    return value;
  }

  function targetPrerequisiteBundle(
    bookId: string,
    target: JumpTargetReady,
  ): {
    readonly summaries: readonly CompanionPrerequisiteSummary[];
    readonly jumpCards: readonly JumpCard[];
  } {
    const cluster: CompanionClusterPlan | null = target.selection.cluster;
    const objectIds = cluster
      ? cluster.objectIds
      : loadChapterObjectIds(db, bookId, target.chapter.id);
    if (objectIds.length === 0) return { summaries: [], jumpCards: [] };
    const retentionRow = db
      .prepare(
        'SELECT target_retention AS targetRetention FROM runtime_settings WHERE id=1',
      )
      .get() as { readonly targetRetention?: number } | undefined;
    const retentionValue = Number(retentionRow?.targetRetention ?? 0.8);
    const targetRetention =
      Number.isFinite(retentionValue) &&
      retentionValue >= 0.75 &&
      retentionValue <= 0.9
        ? retentionValue
        : 0.8;
    const pages: number[] = cluster
      ? [
          ...cluster.beats.flatMap((beat) => [
            beat.startPhysicalPage,
            beat.endPhysicalPage,
          ]),
          ...cluster.anchors.map((anchor) => anchor.physicalPage),
        ]
      : target.selection.beat
        ? [target.selection.beat.startPhysicalPage]
        : [];
    const clusterPage = pages.length > 0 ? Math.min(...pages) : null;
    const raw = loadOneHopPrerequisites(db, {
      bookId,
      clusterId: cluster?.clusterId ?? null,
      chapterId: target.chapter.id,
      chapterIndex: target.chapter.chapter_index,
      clusterPage,
      objectIds,
      nowIso: clock.toIsoString(),
      targetRetention,
    });
    const attached = attachPrerequisiteJumpCards(db, bookId, raw);
    return { summaries: attached.summaries, jumpCards: attached.jumpCards };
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
    const trackMode =
      request.trackMode === undefined
        ? 'read_guided'
        : assertTrackMode(request.trackMode);
    const intensity =
      request.intensity === undefined
        ? 'standard'
        : assertIntensity(request.intensity);
    const loadPlan = createPlanLoader(db, bookId);
    const threadId = randomUUID();
    const persistThread = (
      title: string,
      state: CursorState,
      draft: DraftMessage,
    ): CompanionThreadResponse => ({
      detail: withImmediateTransaction(db, () => {
        insertThreadRow(db, {
          id: threadId,
          bookId,
          title,
          state,
          createdAt: now,
        });
        insertMessageRow(db, threadId, 1, draft, now);
        return detailFor(db, bookId, threadId, loadPlan, pendingDraftLoader);
      }),
    });
    if (request.physicalPage !== undefined) {
      if (request.chapterId !== undefined)
        sessionError(400, '不能同时指定 chapterId 与 physicalPage。');
      const physicalPage = assertPhysicalPageValue(request.physicalPage);
      checkPhysicalPage(book, physicalPage);
      const target = locateJumpTarget(db, bookId, book, physicalPage);
      if (target.kind === 'unavailable') {
        const loaded = loadPlan(target.chapter?.id ?? null);
        const state: CursorState = {
          chapterId: target.chapter?.id ?? null,
          clusterId: null,
          unitId: null,
          phase: 'chapter_done',
          trackMode,
          tempTrackOverride: null,
          intensity,
          activeHintLevel: 'none',
          pendingConfirmEventId: null,
        };
        const title =
          request.title === undefined
            ? target.chapter?.title?.trim() || '伴读对话'
            : assertTitle(request.title);
        return persistThread(title, state, {
          role: 'assistant',
          kind: 'jump_in',
          content: target.honestNotice,
          thought: null,
          structuredPayload: {
            honestNotice: target.honestNotice,
            ...(target.redirect ? { redirect: target.redirect } : {}),
          },
          cursorSnapshot: computeCursor(state, loaded),
          requestId: null,
          modelMeta: null,
        });
      }
      if (target.selection.isChapterStart) {
        const next = nextActiveChapter(db, bookId, target.chapter);
        const opening = buildOpeningView(book, target.loaded, intensity, next);
        const state: CursorState = {
          chapterId: target.chapter.id,
          clusterId: null,
          unitId: null,
          phase: opening.phase,
          trackMode,
          tempTrackOverride: null,
          intensity,
          activeHintLevel: 'none',
          pendingConfirmEventId: null,
        };
        const title =
          request.title === undefined
            ? target.chapter.title.trim() || '伴读对话'
            : assertTitle(request.title);
        return persistThread(title, state, {
          role: 'assistant',
          kind: 'opening',
          content: opening.content,
          thought: null,
          structuredPayload: opening.structuredPayload,
          cursorSnapshot: computeCursor(state, target.loaded),
          requestId: null,
          modelMeta: null,
        });
      }
      const prerequisites = targetPrerequisiteBundle(bookId, target);
      const view = buildDeterministicJumpInView({
        target,
        intensity,
        trackMode,
        prerequisites: prerequisites.summaries,
        jumpCards: prerequisites.jumpCards,
      });
      const state: CursorState = {
        chapterId: target.chapter.id,
        clusterId: view.clusterId,
        unitId: view.unitId,
        phase: view.phase,
        trackMode,
        tempTrackOverride: null,
        intensity,
        activeHintLevel: 'none',
        pendingConfirmEventId: null,
      };
      const title =
        request.title === undefined
          ? target.chapter.title.trim() || '伴读对话'
          : assertTitle(request.title);
      return persistThread(title, state, {
        role: 'assistant',
        kind: 'jump_in',
        content: view.content,
        thought: null,
        structuredPayload: view.structuredPayload,
        cursorSnapshot: computeCursor(state, target.loaded),
        requestId: null,
        modelMeta: null,
      });
    }
    const explicitChapterId =
      request.chapterId === undefined
        ? null
        : assertOptionalChapterId(request.chapterId);
    const chapter = explicitChapterId
      ? checkChapterExists(db, bookId, explicitChapterId)
      : defaultChapterForBook(db, bookId);
    const title =
      request.title === undefined
        ? chapter?.title?.trim() || '伴读对话'
        : assertTitle(request.title);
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
    const physicalPage =
      request.physicalPage === undefined
        ? undefined
        : assertPhysicalPageValue(request.physicalPage);
    if (physicalPage !== undefined) {
      checkPhysicalPage(book, physicalPage);
      if (chapterId !== undefined)
        sessionError(400, '不能同时指定 chapterId 与 physicalPage。');
    }
    const nextTrackMode = trackMode ?? current.track_mode;
    const nextIntensity = intensity ?? current.intensity;
    const clearPendingConfirm = (
      pendingId = current.pending_confirm_event_id,
    ) => {
      if (!pendingId) return;
      db.prepare(
        `UPDATE learning_events SET pending_draft_json=NULL
         WHERE id=? AND book_id=? AND event_type='checkpoint' AND confirmed_at IS NULL`,
      ).run(pendingId, bookId);
      markConfirmCardsSupersededInTx(db, threadId, pendingId);
    };
    withImmediateTransaction(db, () => {
      updateThreadRowSettings(db, {
        threadId,
        bookId,
        title: title ?? current.title,
        trackMode: nextTrackMode,
        tempTrackOverride:
          trackMode === undefined ? current.temp_track_override : null,
        intensity: nextIntensity,
        updatedAt: now,
      });
      if (physicalPage !== undefined) {
        const target = locateJumpTarget(db, bookId, book, physicalPage);
        const nextSeq = maxMessageSeq(db, threadId) + 1;
        const insertDraft = (
          kind: DraftMessage['kind'],
          content: string,
          structuredPayload: DraftMessage['structuredPayload'],
          cursorSnapshot: DraftMessage['cursorSnapshot'],
        ) =>
          insertMessageRow(
            db,
            threadId,
            nextSeq,
            {
              role: 'assistant',
              kind,
              content,
              thought: null,
              structuredPayload,
              cursorSnapshot,
              requestId: null,
              modelMeta: null,
            },
            now,
          );
        if (target.kind === 'unavailable') {
          const currentLoaded = loadPlan(current.cursor_chapter_id);
          const mergedRow = loadThreadRow(db, bookId, threadId) ?? {
            ...current,
            track_mode: nextTrackMode,
            temp_track_override:
              trackMode === undefined ? current.temp_track_override : null,
            intensity: nextIntensity,
          };
          insertDraft(
            'jump_in',
            target.honestNotice,
            {
              honestNotice: target.honestNotice,
              ...(target.redirect ? { redirect: target.redirect } : {}),
            },
            computeCursor(stateFromThread(mergedRow), currentLoaded),
          );
          return;
        }
        if (target.selection.isChapterStart) {
          const next = nextActiveChapter(db, bookId, target.chapter);
          const opening = buildOpeningView(
            book,
            target.loaded,
            nextIntensity,
            next,
          );
          const state: CursorState = {
            chapterId: target.chapter.id,
            clusterId: null,
            unitId: null,
            phase: opening.phase,
            trackMode: nextTrackMode,
            tempTrackOverride: null,
            intensity: nextIntensity,
            activeHintLevel: 'none',
            pendingConfirmEventId: null,
          };
          clearPendingConfirm();
          insertDraft(
            'opening',
            `（已把这条对话切到《${target.chapter.title}》。）\n\n${opening.content}`,
            opening.structuredPayload,
            computeCursor(state, target.loaded),
          );
          saveThreadCursor(db, threadId, bookId, state, now);
          return;
        }
        const prerequisites = targetPrerequisiteBundle(bookId, target);
        const view = buildDeterministicJumpInView({
          target,
          intensity: nextIntensity,
          trackMode: nextTrackMode,
          prerequisites: prerequisites.summaries,
          jumpCards: prerequisites.jumpCards,
          prefix: `（已把这条对话空降到《${target.chapter.title}》第 ${physicalPage} 页。）`,
        });
        const state: CursorState = {
          chapterId: target.chapter.id,
          clusterId: view.clusterId,
          unitId: view.unitId,
          phase: view.phase,
          trackMode: nextTrackMode,
          tempTrackOverride: null,
          intensity: nextIntensity,
          activeHintLevel: 'none',
          pendingConfirmEventId: null,
        };
        clearPendingConfirm();
        insertDraft(
          'jump_in',
          view.content,
          view.structuredPayload,
          computeCursor(state, target.loaded),
        );
        saveThreadCursor(db, threadId, bookId, state, now);
        return;
      }
      if (chapterId) {
        const chapter = checkChapterExists(db, bookId, chapterId);
        const loaded = loadPlan(chapter.id);
        const next = nextActiveChapter(db, bookId, chapter);
        const opening = buildOpeningView(book, loaded, nextIntensity, next);
        const state: CursorState = {
          chapterId: chapter.id,
          clusterId: null,
          unitId: null,
          phase: opening.phase,
          trackMode: nextTrackMode,
          tempTrackOverride: null,
          intensity: nextIntensity,
          activeHintLevel: 'none',
          pendingConfirmEventId: null,
        };
        clearPendingConfirm();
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
      if (
        physicalPage === undefined &&
        chapterId === undefined &&
        intensity === 'light'
      ) {
        const updated = loadThreadRow(db, bookId, threadId) ?? current;
        const updatedState = stateFromThread(updated);
        if (
          (updatedState.phase === 'cluster_challenge' ||
            updatedState.phase === 'cluster_confirm') &&
          updatedState.clusterId
        ) {
          const loaded = loadPlan(updated.cursor_chapter_id);
          const index =
            loaded?.plan.clusters.findIndex(
              (cluster) => cluster.clusterId === updatedState.clusterId,
            ) ?? -1;
          const cluster = index >= 0 ? loaded?.plan.clusters[index] : null;
          if (
            loaded &&
            cluster &&
            shouldSkipClusterChallenge(
              'light',
              cluster.importance,
              loaded.plan.clusters.map((item) => item.importance),
            )
          ) {
            const pendingId =
              updatedState.pendingConfirmEventId ??
              current.pending_confirm_event_id;
            clearPendingConfirm(pendingId);
            const nextSeq = maxMessageSeq(db, threadId) + 1;
            const nextCluster = loaded.plan.clusters[index + 1];
            const nextBeat = nextCluster?.beats[0];
            if (nextCluster && nextBeat) {
              const clusterPosition = {
                clusterIndex: index + 2,
                clusterTotal: loaded.plan.clusters.length,
              };
              if (updated.track_mode === 'coach_explain') {
                const jumpCards = buildCoachExplainJumpCards({
                  db,
                  bookId,
                  bookTitle: book.title,
                  loaded,
                  cluster: nextCluster,
                  beat: nextBeat,
                });
                const nextState: CursorState = {
                  chapterId: loaded.chapter.id,
                  clusterId: nextCluster.clusterId,
                  unitId: nextBeat.unitId,
                  phase: 'beat_debrief',
                  trackMode: updated.track_mode,
                  tempTrackOverride: null,
                  intensity: 'light',
                  activeHintLevel: 'none',
                  pendingConfirmEventId: null,
                };
                insertMessageRow(
                  db,
                  threadId,
                  nextSeq,
                  {
                    role: 'assistant',
                    kind: 'debrief',
                    content: lightCoachExplainDebriefContent(
                      nextCluster,
                      nextBeat,
                      clusterPosition,
                    ),
                    thought: null,
                    structuredPayload:
                      jumpCards.length > 0 ? { jumpCards } : null,
                    cursorSnapshot: computeCursor(nextState, loaded),
                    requestId: null,
                    modelMeta: null,
                  },
                  now,
                );
                saveThreadCursor(db, threadId, bookId, nextState, now);
              } else {
                const nextState: CursorState = {
                  chapterId: loaded.chapter.id,
                  clusterId: nextCluster.clusterId,
                  unitId: nextBeat.unitId,
                  phase: 'beat_reading',
                  trackMode: updated.track_mode,
                  tempTrackOverride: null,
                  intensity: 'light',
                  activeHintLevel: 'none',
                  pendingConfirmEventId: null,
                };
                insertMessageRow(
                  db,
                  threadId,
                  nextSeq,
                  {
                    role: 'assistant',
                    kind: 'reading_task',
                    content: readingTaskMessageContent(
                      nextBeat,
                      clusterPosition,
                    ),
                    thought: null,
                    structuredPayload: {
                      readingTask: {
                        startAnchor: nextBeat.startAnchor,
                        endAnchor: nextBeat.endAnchor,
                        startPhysicalPage: nextBeat.startPhysicalPage,
                        endPhysicalPage: nextBeat.endPhysicalPage,
                        clusterIndex: clusterPosition.clusterIndex,
                        clusterTotal: clusterPosition.clusterTotal,
                        beatIndex: nextBeat.beatIndex,
                        beatTotal: nextBeat.beatTotal,
                        clusterId: nextCluster.clusterId,
                        unitId: nextBeat.unitId,
                      },
                    },
                    cursorSnapshot: computeCursor(nextState, loaded),
                    requestId: null,
                    modelMeta: null,
                  },
                  now,
                );
                saveThreadCursor(db, threadId, bookId, nextState, now);
              }
            } else {
              const next = nextActiveChapter(db, bookId, loaded.chapter);
              const nextState: CursorState = {
                chapterId: loaded.chapter.id,
                clusterId: null,
                unitId: null,
                phase: 'chapter_closing',
                trackMode: updated.track_mode,
                tempTrackOverride: null,
                intensity: 'light',
                activeHintLevel: 'none',
                pendingConfirmEventId: null,
              };
              insertMessageRow(
                db,
                threadId,
                nextSeq,
                {
                  role: 'assistant',
                  kind: 'closing',
                  content:
                    '这一论点在轻度模式下不再考核。可以把这一章用到你的日常场景里（如果……我就……），或者点「跳过这一步」继续。',
                  thought: null,
                  structuredPayload: {
                    chapterContinuation: {
                      nextChapterId: next?.id ?? null,
                      nextChapterTitle: next?.title ?? null,
                      isLastChapter: next === null,
                    },
                    closingStage: 'if_then',
                  },
                  cursorSnapshot: computeCursor(nextState, loaded),
                  requestId: null,
                  modelMeta: null,
                },
                now,
              );
              saveThreadCursor(db, threadId, bookId, nextState, now);
            }
          }
        }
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
