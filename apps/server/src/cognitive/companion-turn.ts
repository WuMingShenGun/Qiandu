import { createHash } from 'node:crypto';
import {
  COMPANION_INTENSITIES,
  COMPANION_STANCE_KEYS,
  COMPANION_TRACK_MODES,
  COMPANION_TURN_ACTIONS,
  REASONING_LEVELS,
  type CompanionCursor,
  type CompanionCursorPhase,
  type CompanionIntensity,
  type CompanionJumpInTarget,
  type CompanionMessageKind,
  type CompanionMessageRecord,
  type CompanionMessageStructuredPayload,
  type CompanionModelMeta,
  type CompanionPrerequisiteSummary,
  type CompanionStanceKey,
  type CompanionStreamEvent,
  type CompanionTrackMode,
  type CompanionTurnAction,
  type CompanionTurnRequest,
  type JumpCard,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ModelServiceError } from '../models/errors.ts';
import { buildOpeningView } from './companion-opening.ts';
import {
  buildCompanionCoachPrompt,
  buildCompanionMilestonePrompt,
  parseCompanionMilestoneOutput,
} from './companion-prompts.ts';
import {
  detectJumpInIntent,
  jumpInTargetInfo,
  locateJumpTarget,
} from './companion-jump-in.ts';
import {
  buildDeterministicMilestoneDigest,
  boundMilestoneDigests,
  boundUnitSourceText,
  buildSlidingWindow,
  parseMilestoneDigestList,
  appendMilestoneDigest,
  normalizeMilestoneDigest,
  type CompanionMilestoneDigest,
  type CompanionWindowEntry,
  type CompanionWindowMessage,
} from './companion-milestone.ts';
import {
  attachPrerequisiteJumpCards,
  loadOneHopPrerequisites,
} from './companion-prerequisites.ts';
import {
  beatPosition,
  buildThreadResponse,
  checkChapterExists,
  computeCursor,
  createPlanLoader,
  effectiveTrackMode,
  findBeatIndex,
  hasPlayableContent,
  insertMessageRow,
  loadBeatSourceText,
  listMessageRows,
  loadThreadRow,
  maxMessageSeq,
  nextActiveChapter,
  parseJson,
  saveThreadCursor,
  saveThreadMilestones,
  stateFromThread,
  toMessage,
  type BeatPosition,
  type BookRow,
  type ChapterRow,
  type ClusterPosition,
  type CursorState,
  type DraftMessage,
  type LoadedChapter,
  type ThreadRow,
  type TurnResult,
} from './companion-store.ts';
import type {
  CompanionBeatPlan,
  CompanionClusterPlan,
} from './companion-beat-planner.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

interface NormalizedTurnInput {
  readonly requestId: string;
  readonly action: CompanionTurnAction;
  readonly text: string;
  readonly stanceKey: CompanionStanceKey | null;
  readonly currentPhysicalPage: number | null;
  readonly modelId: string | undefined;
  readonly reasoningLevel: CompanionTurnRequest['reasoningLevel'];
  readonly chapterId: string | null;
}

export function normalizeRequestId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200)
    sessionError(400, 'requestId 必须是 1 至 200 字符的非空文本。');
  return value.trim();
}

function normalizeAction(value: unknown): CompanionTurnAction {
  if (value === undefined) return 'message';
  if (
    typeof value !== 'string' ||
    !(COMPANION_TURN_ACTIONS as readonly string[]).includes(value)
  )
    sessionError(400, '不支持的伴读操作。');
  return value as CompanionTurnAction;
}

export function assertTrackMode(value: unknown): CompanionTrackMode {
  if (
    typeof value !== 'string' ||
    !(COMPANION_TRACK_MODES as readonly string[]).includes(value)
  )
    sessionError(400, '伴读方式无效。');
  return value as CompanionTrackMode;
}

export function assertIntensity(value: unknown): CompanionIntensity {
  if (
    typeof value !== 'string' ||
    !(COMPANION_INTENSITIES as readonly string[]).includes(value)
  )
    sessionError(400, '专注强度无效。');
  return value as CompanionIntensity;
}

export function assertTitle(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200)
    sessionError(400, '伴读对话标题必须是 1 至 200 字符的非空文本。');
  return value.trim();
}

export function assertOptionalChapterId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.includes('/') ||
    value.includes('\0')
  )
    sessionError(400, 'chapterId 无效。');
  return value;
}

function assertStanceKey(value: unknown): CompanionStanceKey | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    !(COMPANION_STANCE_KEYS as readonly string[]).includes(value)
  )
    sessionError(400, 'stanceKey 无效。');
  return value as CompanionStanceKey;
}

export function normalizedTurnInput(
  input: CompanionTurnRequest,
): NormalizedTurnInput {
  const requestId = normalizeRequestId(input.requestId);
  const action = normalizeAction(input.action);
  if (input.text !== undefined && typeof input.text !== 'string')
    sessionError(400, 'text 必须是文本。');
  const text = (input.text ?? '').trim();
  if (action === 'message' && !text) sessionError(400, '消息内容不能为空。');
  if (text.length > 8000) sessionError(400, '消息内容过长。');
  const stanceKey = assertStanceKey(input.stanceKey);
  if (action === 'select_stance' && !stanceKey)
    sessionError(400, 'select_stance 需要 stanceKey。');
  const currentPhysicalPage =
    input.currentPhysicalPage === undefined ? null : input.currentPhysicalPage;
  if (
    currentPhysicalPage !== null &&
    (typeof currentPhysicalPage !== 'number' ||
      !Number.isSafeInteger(currentPhysicalPage) ||
      currentPhysicalPage < 1)
  )
    sessionError(400, '页码无效。');
  if (input.modelId !== undefined) {
    if (typeof input.modelId !== 'string' || !input.modelId.trim())
      sessionError(400, 'modelId 无效。');
  }
  const reasoningLevel = input.reasoningLevel;
  if (
    reasoningLevel !== undefined &&
    !(REASONING_LEVELS as readonly string[]).includes(reasoningLevel)
  )
    sessionError(400, '思考档位无效。');
  const chapterId =
    input.chapterId === undefined
      ? null
      : assertOptionalChapterId(input.chapterId);
  return {
    requestId,
    action,
    text,
    stanceKey,
    currentPhysicalPage,
    modelId: input.modelId?.trim(),
    reasoningLevel,
    chapterId,
  };
}

export function turnFingerprint(
  bookId: string,
  threadId: string,
  input: NormalizedTurnInput,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        bookId,
        threadId,
        input.action,
        input.text,
        input.stanceKey,
        input.chapterId,
        input.currentPhysicalPage,
        input.modelId ?? null,
        input.reasoningLevel ?? null,
      ]),
    )
    .digest('hex');
}

export function readRequestFingerprint(raw: string | null): string | null {
  const parsed = parseJson<Record<string, unknown> | null>(raw, null);
  return parsed && typeof parsed.requestFingerprint === 'string'
    ? parsed.requestFingerprint
    : null;
}

const NO_CLUSTER_POSITION: ClusterPosition = {
  clusterIndex: null,
  clusterTotal: 0,
};

export async function executeTurn(
  runtime: PrepRuntime,
  book: BookRow,
  thread: ThreadRow,
  input: NormalizedTurnInput,
  fingerprint: string,
  signal: AbortSignal,
  onEvent: ((event: CompanionStreamEvent) => void) | undefined,
  emitCursor: (cursor: CompanionCursor) => void,
): Promise<TurnResult> {
  const { db, clock, gateway, appRoot, promptsDir } = runtime;
  const bookId = book.id;
  const threadId = thread.id;
  const now = clock.toIsoString();
  const loadPlan = createPlanLoader(db, bookId);
  const existingMessages = listMessageRows(db, threadId).map(toMessage);
  const drafts: DraftMessage[] = [];
  let state: CursorState = stateFromThread(thread);
  let callCounter = 0;
  let milestoneDigestsJson = thread.milestone_digests_json;
  let jumpIntroInjectedClusterId: string | null = null;

  const throwIfAborted = () => {
    if (!signal.aborted) return;
    throw signal.reason ?? new DOMException('Canceled.', 'AbortError');
  };
  const emit = (event: CompanionStreamEvent) => {
    if (signal.aborted) return;
    onEvent?.(event);
  };
  const loadedFor = (): LoadedChapter | null => loadPlan(state.chapterId);
  const cursorNow = () => computeCursor(state, loadedFor());
  const publishCursor = () => {
    emitCursor(cursorNow());
  };
  const withRequestFingerprint = (
    payload: CompanionMessageStructuredPayload,
  ): CompanionMessageStructuredPayload & {
    readonly requestFingerprint: string;
  } => ({
    ...payload,
    requestFingerprint: fingerprint,
  });

  function pushUserMessage(
    content: string,
    payload: CompanionMessageStructuredPayload,
  ) {
    drafts.push({
      role: 'user',
      kind: 'coach_turn',
      content,
      thought: null,
      structuredPayload: withRequestFingerprint(payload),
      cursorSnapshot: computeCursor(state, loadedFor()),
      requestId: input.requestId,
      modelMeta: null,
    });
  }

  function pushAssistantMessage(
    kind: CompanionMessageKind,
    content: string,
    payload: CompanionMessageStructuredPayload | null,
    thought: string | null,
    modelMeta: CompanionModelMeta | null,
  ) {
    drafts.push({
      role: 'assistant',
      kind,
      content,
      thought,
      structuredPayload: payload,
      cursorSnapshot: cursorNow(),
      requestId: null,
      modelMeta,
    });
  }

  function windowMessages(): CompanionWindowMessage[] {
    return [
      ...existingMessages.map((message) => ({
        role: message.role,
        kind: message.kind,
        content: message.content,
        chapterId: message.cursorSnapshot?.chapterId ?? null,
      })),
      ...drafts.map((draft) => ({
        role: draft.role,
        kind: draft.kind,
        content: draft.content,
        chapterId: draft.cursorSnapshot.chapterId,
      })),
    ];
  }

  function currentTargetRetention(): number {
    const row = db
      .prepare(
        'SELECT target_retention AS targetRetention FROM runtime_settings WHERE id=1',
      )
      .get() as { readonly targetRetention?: number } | undefined;
    const value = Number(row?.targetRetention ?? 0.8);
    return Number.isFinite(value) && value >= 0.75 && value <= 0.9
      ? value
      : 0.8;
  }

  function clusterEarliestPage(cluster: CompanionClusterPlan): number | null {
    const pages: number[] = cluster.beats.flatMap((beat) => [
      beat.startPhysicalPage,
      beat.endPhysicalPage,
    ]);
    for (const anchor of cluster.anchors) pages.push(anchor.physicalPage);
    if (pages.length === 0) return null;
    return Math.min(...pages);
  }

  function lastAssistantWasJumpInFor(clusterId: string): boolean {
    const combined: Array<{
      readonly role: string;
      readonly kind: string;
      readonly clusterId: string | null;
    }> = [
      ...existingMessages.map((message) => ({
        role: message.role,
        kind: message.kind,
        clusterId: message.cursorSnapshot?.clusterId ?? null,
      })),
      ...drafts.map((draft) => ({
        role: draft.role,
        kind: draft.kind,
        clusterId: draft.cursorSnapshot.clusterId,
      })),
    ];
    for (let index = combined.length - 1; index >= 0; index--) {
      const item = combined[index]!;
      if (item.role !== 'assistant') continue;
      return item.kind === 'jump_in' && item.clusterId === clusterId;
    }
    return false;
  }

  function prerequisiteBundleForCluster(
    loaded: LoadedChapter,
    cluster: CompanionClusterPlan,
  ): {
    readonly summaries: readonly CompanionPrerequisiteSummary[];
    readonly jumpCards: readonly JumpCard[];
  } {
    const raw = loadOneHopPrerequisites(db, {
      bookId,
      clusterId: cluster.clusterId,
      chapterId: loaded.chapter.id,
      chapterIndex: loaded.chapter.chapter_index,
      clusterPage: clusterEarliestPage(cluster),
      objectIds: cluster.objectIds,
      nowIso: clock.toIsoString(),
      targetRetention: currentTargetRetention(),
    });
    const attached = attachPrerequisiteJumpCards(db, bookId, raw);
    return {
      summaries: attached.summaries,
      jumpCards: attached.jumpCards,
    };
  }

  function lastPredictionText(): string | null {
    const all: Array<{
      role: string;
      content: string;
      payload: CompanionMessageStructuredPayload | null;
      snapshot: CompanionCursor | null;
    }> = [
      ...existingMessages.map((message) => ({
        role: message.role,
        content: message.content,
        payload: message.structuredPayload,
        snapshot: message.cursorSnapshot,
      })),
      ...drafts.map((draft) => ({
        role: draft.role,
        content: draft.content,
        payload: draft.structuredPayload,
        snapshot: draft.cursorSnapshot,
      })),
    ];
    for (let index = all.length - 1; index >= 0; index--) {
      const item = all[index]!;
      if (
        item.role === 'user' &&
        item.payload?.action === 'message' &&
        item.snapshot?.phase === 'beat_predict' &&
        item.snapshot.clusterId === state.clusterId &&
        item.snapshot.unitId === state.unitId
      )
        return item.content;
    }
    return null;
  }

  async function callCoach(
    promptPhase: CompanionCursorPhase,
    extra: Record<string, unknown> = {},
  ): Promise<{
    readonly text: string;
    readonly thought: string | null;
    readonly modelMeta: CompanionModelMeta;
    readonly prerequisites: readonly CompanionPrerequisiteSummary[];
    readonly jumpCards: readonly JumpCard[];
  }> {
    throwIfAborted();
    const loaded = loadedFor();
    const position = beatPosition(loaded, state);
    const cluster = position?.cluster ?? null;
    const beat = position?.beat ?? null;
    const includePrerequisites =
      cluster !== null &&
      jumpIntroInjectedClusterId !== cluster.clusterId &&
      (promptPhase === 'jump_in_intro' ||
        ((promptPhase === 'beat_predict' || promptPhase === 'beat_reading') &&
          beat !== null &&
          beat.beatIndex === 1) ||
        lastAssistantWasJumpInFor(cluster.clusterId));
    const prereqBundle =
      includePrerequisites && loaded && cluster
        ? prerequisiteBundleForCluster(loaded, cluster)
        : {
            summaries: [] as CompanionPrerequisiteSummary[],
            jumpCards: [] as JumpCard[],
          };
    const modelRequestId = `${input.requestId}#c${callCounter++}`;
    gateway.assertRequestAvailable(modelRequestId);
    const selection = {
      requestId: modelRequestId,
      taskType: 'chat' as const,
      model: input.modelId,
      reasoningLevel: input.reasoningLevel,
    };
    gateway.validateModelSelection(selection);
    const nextChapter = loaded
      ? nextActiveChapter(db, bookId, loaded.chapter)
      : nextActiveChapter(db, bookId, null);
    const promptInput: Record<string, unknown> = {
      bookTitle: book.title,
      qaLanguage: book.qa_language,
      cognitiveArchetype: book.cognitive_archetype,
      readingGoal: book.reading_goal,
      trackMode: effectiveTrackMode(state),
      intensity: state.intensity,
      cursorPhase: promptPhase,
      hintLevel: state.activeHintLevel,
      chapter: loaded
        ? {
            chapterId: loaded.chapter.id,
            title: loaded.chapter.title,
            chapterIndex: loaded.chapter.chapter_index,
            isLastChapter: nextChapter === null,
          }
        : null,
      cluster: cluster
        ? {
            clusterId: cluster.clusterId,
            claim: cluster.claim,
            clusterIndex: position?.clusterPosition.clusterIndex ?? null,
            clusterTotal: position?.clusterPosition.clusterTotal ?? 0,
            importance: cluster.importance,
            beatTotal: cluster.beats.length,
          }
        : null,
      beat: beat
        ? {
            beatIndex: beat.beatIndex,
            beatTotal: beat.beatTotal,
            startPhysicalPage: beat.startPhysicalPage,
            endPhysicalPage: beat.endPhysicalPage,
            startAnchor: beat.startAnchor,
            endAnchor: beat.endAnchor,
            isFinal: beat.isFinal,
            unitIds: beat.unitIds,
          }
        : null,
      unitSourceText:
        loaded && beat
          ? boundUnitSourceText(loadBeatSourceText(db, bookId, beat))
          : null,
      readerMessage: input.text || null,
      readerPhysicalPage: input.currentPhysicalPage,
      previousPrediction: lastPredictionText(),
      recentMessages: buildSlidingWindow(windowMessages(), state.chapterId),
      milestoneDigests: boundMilestoneDigests(
        parseMilestoneDigestList(milestoneDigestsJson),
      ),
      prerequisites: prereqBundle.summaries,
      ...extra,
    };
    const prompt = buildCompanionCoachPrompt(appRoot, promptInput, promptsDir);
    let streamedText = '';
    let streamedThought = '';
    let sawText = false;
    let sawThought = false;
    const response = await gateway.invoke(
      {
        bookId,
        taskType: 'chat',
        model: input.modelId,
        reasoningLevel: input.reasoningLevel,
        requestId: modelRequestId,
        messages: [{ role: 'user', content: prompt }],
      },
      {
        conversationId: threadId,
        ephemeral: true,
        signal,
        onEvent(event) {
          if (event.type === 'thought_delta') {
            sawThought = true;
            streamedThought += event.text;
            emit({ type: 'thought_delta', text: event.text });
          } else if (event.type === 'text_delta') {
            sawText = true;
            streamedText += event.text;
            emit({ type: 'text_delta', text: event.text });
          }
        },
      },
    );
    throwIfAborted();
    if (!sawThought && response.thought)
      emit({ type: 'thought_delta', text: response.thought });
    if (!sawText && response.text)
      emit({ type: 'text_delta', text: response.text });
    const content = (response.text || streamedText).trim();
    if (!content)
      throw new ModelServiceError({
        statusCode: 422,
        code: 'QUALITY_GATE_FAILED',
        category: 'task_failed',
        message: '伴读模型返回了空回复，请重试。',
        retryable: true,
        requestId: modelRequestId,
      });
    if (prereqBundle.jumpCards.length > 0)
      emit({ type: 'jump_cards', jumpCards: prereqBundle.jumpCards });
    return {
      text: content,
      thought: response.thought || streamedThought || null,
      modelMeta: {
        modelUsed: response.execution.modelId,
        providerName: response.execution.providerName,
        reasoningLevel: response.execution.reasoningLevel ?? null,
      },
      prerequisites: prereqBundle.summaries,
      jumpCards: prereqBundle.jumpCards,
    };
  }

  function readingTaskPayload(
    beat: CompanionBeatPlan,
    clusterPosition: ClusterPosition,
  ): CompanionMessageStructuredPayload {
    return {
      readingTask: {
        startAnchor: beat.startAnchor,
        endAnchor: beat.endAnchor,
        startPhysicalPage: beat.startPhysicalPage,
        endPhysicalPage: beat.endPhysicalPage,
        clusterIndex: clusterPosition.clusterIndex,
        clusterTotal: clusterPosition.clusterTotal,
        beatIndex: beat.beatIndex,
        beatTotal: beat.beatTotal,
        clusterId: state.clusterId,
        unitId: beat.unitId,
      },
    };
  }

  function readingTaskText(
    beat: CompanionBeatPlan,
    clusterPosition: ClusterPosition,
  ): string {
    const pages =
      beat.startPhysicalPage === beat.endPhysicalPage
        ? `PDF 第 ${beat.startPhysicalPage} 页`
        : `PDF 第 ${beat.startPhysicalPage}–${beat.endPhysicalPage} 页`;
    const progress =
      clusterPosition.clusterIndex !== null && clusterPosition.clusterTotal > 0
        ? `论点 ${clusterPosition.clusterIndex}/${clusterPosition.clusterTotal} · 第 ${beat.beatIndex}/${beat.beatTotal} 段`
        : `第 ${beat.beatIndex}/${beat.beatTotal} 段`;
    return `现在读这一小段（${progress}）：${pages}。读完后点「我读完了」；如果暂时读不下去，也可以点「跳过」。`;
  }

  function enterBeatReading(
    loaded: LoadedChapter,
    beat: CompanionBeatPlan,
    clusterPosition: ClusterPosition,
  ) {
    state = {
      ...state,
      chapterId: loaded.chapter.id,
      phase: 'beat_reading',
      unitId: beat.unitId,
    };
    publishCursor();
    pushAssistantMessage(
      'reading_task',
      readingTaskText(beat, clusterPosition),
      readingTaskPayload(beat, clusterPosition),
      null,
      null,
    );
  }

  async function enterBeatPredict(
    loaded: LoadedChapter,
    beat: CompanionBeatPlan,
    clusterPosition: ClusterPosition,
  ) {
    state = {
      ...state,
      chapterId: loaded.chapter.id,
      phase: 'beat_predict',
      unitId: beat.unitId,
    };
    publishCursor();
    const result = await callCoach('beat_predict', {
      beatIndex: beat.beatIndex,
      beatTotal: beat.beatTotal,
      clusterIndex: clusterPosition.clusterIndex,
      clusterTotal: clusterPosition.clusterTotal,
    });
    const payload: CompanionMessageStructuredPayload = {
      ...(result.prerequisites.length > 0
        ? { prerequisites: result.prerequisites }
        : {}),
      ...(result.jumpCards.length > 0 ? { jumpCards: result.jumpCards } : {}),
    };
    pushAssistantMessage(
      'prediction',
      result.text,
      Object.keys(payload).length > 0 ? payload : null,
      result.thought,
      result.modelMeta,
    );
  }

  async function enterBeat(
    loaded: LoadedChapter,
    beat: CompanionBeatPlan,
    clusterPosition: ClusterPosition,
  ) {
    if (state.intensity === 'light') {
      enterBeatReading(loaded, beat, clusterPosition);
      return;
    }
    await enterBeatPredict(loaded, beat, clusterPosition);
  }

  function clusterById(
    loaded: LoadedChapter,
    clusterId: string | null,
  ): { cluster: CompanionClusterPlan; index: number } | null {
    if (!clusterId) return null;
    const index = loaded.plan.clusters.findIndex(
      (cluster) => cluster.clusterId === clusterId,
    );
    if (index < 0) return null;
    return { cluster: loaded.plan.clusters[index]!, index };
  }

  function orphanChallengedCount(loaded: LoadedChapter): number {
    const challenged = new Set<string>();
    const scan = (
      kind: string,
      payload: CompanionMessageStructuredPayload | null,
      role: string,
      snapshot: CompanionCursor | null,
    ) => {
      if (
        role === 'assistant' &&
        kind === 'challenge' &&
        payload?.challenge?.kind === 'orphan' &&
        payload.challenge.objectId &&
        snapshot?.chapterId === loaded.chapter.id
      )
        challenged.add(payload.challenge.objectId);
    };
    for (const message of existingMessages)
      scan(
        message.kind,
        message.structuredPayload,
        message.role,
        message.cursorSnapshot,
      );
    for (const draft of drafts)
      scan(
        draft.kind,
        draft.structuredPayload,
        draft.role,
        draft.cursorSnapshot,
      );
    return challenged.size;
  }

  async function enterOrphanChallenge(
    loaded: LoadedChapter,
    index: number,
  ): Promise<boolean> {
    const orphan = loaded.plan.orphanChallenges[index];
    if (!orphan) return false;
    state = {
      ...state,
      chapterId: loaded.chapter.id,
      clusterId: null,
      unitId: null,
      phase: 'cluster_challenge',
    };
    publishCursor();
    const challenge = {
      kind: 'orphan' as const,
      clusterId: null,
      objectId: orphan.objectId,
      label: orphan.statement,
    };
    const result = await callCoach('cluster_challenge', {
      challengeTarget: challenge,
      orphanIndex: index + 1,
      orphanTotal: loaded.plan.orphanChallenges.length,
    });
    pushAssistantMessage(
      'challenge',
      result.text,
      { challenge },
      result.thought,
      result.modelMeta,
    );
    return true;
  }

  async function enterClusterChallenge(
    loaded: LoadedChapter,
    cluster: CompanionClusterPlan,
    clusterPosition: ClusterPosition,
    lastBeat: CompanionBeatPlan,
  ) {
    state = {
      ...state,
      chapterId: loaded.chapter.id,
      clusterId: cluster.clusterId,
      unitId: lastBeat.unitId,
      phase: 'cluster_challenge',
    };
    publishCursor();
    const challenge = {
      kind: 'cluster' as const,
      clusterId: cluster.clusterId,
      objectId: null,
      label: cluster.claim,
    };
    const result = await callCoach('cluster_challenge', {
      challengeTarget: challenge,
      clusterIndex: clusterPosition.clusterIndex ?? 1,
      clusterTotal: clusterPosition.clusterTotal,
    });
    pushAssistantMessage(
      'challenge',
      result.text,
      { challenge },
      result.thought,
      result.modelMeta,
    );
  }

  function chapterMessageWindow(chapterId: string): CompanionWindowEntry[] {
    const messages: CompanionWindowMessage[] = [
      ...existingMessages.map((message) => ({
        role: message.role,
        kind: message.kind,
        content: message.content,
        chapterId: message.cursorSnapshot?.chapterId ?? null,
      })),
      ...drafts.map((draft) => ({
        role: draft.role,
        kind: draft.kind,
        content: draft.content,
        chapterId: draft.cursorSnapshot.chapterId,
      })),
    ];
    return buildSlidingWindow(messages, chapterId, {
      maxMessages: 24,
      charBudget: 5000,
      perMessageCap: 400,
    });
  }

  function chapterReaderMessages(chapterId: string): string[] {
    const texts: string[] = [];
    for (const message of existingMessages) {
      if (
        message.role === 'user' &&
        message.cursorSnapshot?.chapterId === chapterId
      )
        texts.push(message.content);
    }
    for (const draft of drafts) {
      if (draft.role === 'user' && draft.cursorSnapshot.chapterId === chapterId)
        texts.push(draft.content);
    }
    return texts;
  }

  async function generateMilestoneDigestFor(
    loaded: LoadedChapter,
  ): Promise<void> {
    const chapterId = loaded.chapter.id;
    const completedAt = clock.toIsoString();
    const chapterMessages = chapterMessageWindow(chapterId);
    const promptInput = {
      bookTitle: book.title,
      qaLanguage: book.qa_language,
      readingGoal: book.reading_goal,
      chapter: {
        chapterId,
        title: loaded.chapter.title,
        chapterIndex: loaded.chapter.chapter_index,
      },
      chapterClaims: loaded.plan.clusters.map((cluster) => cluster.claim),
      chapterMessages,
      completedAt,
    };
    let digest: CompanionMilestoneDigest | null = null;
    try {
      throwIfAborted();
      const modelRequestId = `${input.requestId}#m${callCounter++}`;
      gateway.assertRequestAvailable(modelRequestId);
      const selection = {
        requestId: modelRequestId,
        taskType: 'chat' as const,
        model: input.modelId,
        reasoningLevel: input.reasoningLevel,
      };
      gateway.validateModelSelection(selection);
      const prompt = buildCompanionMilestonePrompt(
        appRoot,
        promptInput,
        promptsDir,
      );
      let streamed = '';
      const response = await gateway.invoke(
        {
          bookId,
          taskType: 'chat',
          model: input.modelId,
          reasoningLevel: input.reasoningLevel,
          requestId: modelRequestId,
          messages: [{ role: 'user', content: prompt }],
        },
        {
          conversationId: threadId,
          ephemeral: true,
          signal,
          onEvent(event) {
            if (event.type === 'text_delta') streamed += event.text;
          },
        },
      );
      throwIfAborted();
      const parsed = parseCompanionMilestoneOutput(response.text || streamed);
      if (parsed.ok) {
        digest = normalizeMilestoneDigest({
          chapterId,
          chapterTitle: loaded.chapter.title,
          completedAt,
          chapterSummary: parsed.value.chapterSummary,
          readerGoals: parsed.value.readerGoals,
          masteredTakeaways: parsed.value.masteredTakeaways,
          openConfusions: parsed.value.openConfusions,
          ifThenTriggers: parsed.value.ifThenTriggers,
        });
      }
    } catch (error) {
      if (
        signal.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      )
        throw signal.reason ?? error;
    }
    if (!digest) {
      digest = buildDeterministicMilestoneDigest({
        chapterId,
        chapterTitle: loaded.chapter.title,
        completedAt,
        claims: loaded.plan.clusters.map((cluster) => cluster.claim),
        readingGoal: book.reading_goal,
        readerMessages: chapterReaderMessages(chapterId),
      });
    }
    milestoneDigestsJson = appendMilestoneDigest(milestoneDigestsJson, digest);
  }

  async function enterChapterClosing(loaded: LoadedChapter) {
    const next = nextActiveChapter(db, bookId, loaded.chapter);
    const continuation = {
      nextChapterId: next?.id ?? null,
      nextChapterTitle: next?.title ?? null,
      isLastChapter: next === null,
    };
    state = {
      ...state,
      chapterId: loaded.chapter.id,
      clusterId: null,
      unitId: null,
      phase: 'chapter_closing',
      tempTrackOverride: null,
      activeHintLevel: 'none',
    };
    publishCursor();
    const result = await callCoach('chapter_closing', {
      chapterContinuation: continuation,
      nextChapterTitle: next?.title ?? null,
    });
    pushAssistantMessage(
      'closing',
      result.text,
      { chapterContinuation: continuation },
      result.thought,
      result.modelMeta,
    );
    state = { ...state, phase: 'chapter_done' };
    publishCursor();
    await generateMilestoneDigestFor(loaded);
  }

  async function startCluster(loaded: LoadedChapter, clusterIndex: number) {
    const cluster = loaded.plan.clusters[clusterIndex];
    if (!cluster) return false;
    const beat = cluster.beats[0];
    if (!beat) return false;
    state = {
      ...state,
      chapterId: loaded.chapter.id,
      clusterId: cluster.clusterId,
      unitId: beat.unitId,
      tempTrackOverride: null,
      activeHintLevel: 'none',
    };
    await enterBeat(loaded, beat, {
      clusterIndex: clusterIndex + 1,
      clusterTotal: loaded.plan.clusters.length,
    });
    return true;
  }

  async function startFirstItem(loaded: LoadedChapter): Promise<boolean> {
    if (loaded.plan.clusters.length > 0) {
      return startCluster(loaded, 0);
    }
    if (loaded.plan.unitBeats.length > 0) {
      const beat = loaded.plan.unitBeats[0]!;
      state = {
        ...state,
        chapterId: loaded.chapter.id,
        clusterId: null,
        unitId: beat.unitId,
        tempTrackOverride: null,
        activeHintLevel: 'none',
      };
      await enterBeat(loaded, beat, NO_CLUSTER_POSITION);
      return true;
    }
    if (loaded.plan.orphanChallenges.length > 0) {
      return enterOrphanChallenge(loaded, 0);
    }
    return false;
  }

  async function advanceAfterCluster(
    loaded: LoadedChapter,
    clusterIndex: number,
  ): Promise<void> {
    const nextIndex = clusterIndex + 1;
    if (nextIndex < loaded.plan.clusters.length) {
      await startCluster(loaded, nextIndex);
      return;
    }
    await enterChapterClosing(loaded);
  }

  async function advanceToNextUnitBeatOrChallenge(
    loaded: LoadedChapter,
    currentBeat: CompanionBeatPlan,
    position: BeatPosition | null,
  ): Promise<void> {
    const beats = position?.beats ?? [];
    const index = findBeatIndex(beats, currentBeat.unitId);
    const nextBeat = index >= 0 ? beats[index + 1] : undefined;
    if (nextBeat) {
      await enterBeat(loaded, nextBeat, NO_CLUSTER_POSITION);
      return;
    }
    if (
      loaded.plan.mode === 'unit_reading_with_checks' &&
      loaded.plan.orphanChallenges.length > 0
    ) {
      const challenged = orphanChallengedCount(loaded);
      if (challenged < loaded.plan.orphanChallenges.length) {
        await enterOrphanChallenge(loaded, challenged);
        return;
      }
    }
    await enterChapterClosing(loaded);
  }

  async function finishBeat(
    loaded: LoadedChapter,
    position: BeatPosition,
    skipped: boolean,
  ): Promise<void> {
    if (skipped) {
      if (position.mode === 'cluster' && position.cluster) {
        const clusterIndex = (position.clusterPosition.clusterIndex ?? 1) - 1;
        if (!position.beat.isFinal) {
          const beats = position.beats;
          const index = findBeatIndex(beats, position.beat.unitId);
          const nextBeat = beats[index + 1];
          if (nextBeat) {
            await enterBeat(loaded, nextBeat, position.clusterPosition);
            return;
          }
        }
        await advanceAfterCluster(loaded, clusterIndex);
        return;
      }
      await advanceToNextUnitBeatOrChallenge(loaded, position.beat, position);
      return;
    }
    state = { ...state, phase: 'beat_debrief' };
    publishCursor();
    const nextBeatInList = (() => {
      const beats = position.beats;
      const index = findBeatIndex(beats, position.beat.unitId);
      return index >= 0 ? beats[index + 1] : undefined;
    })();
    const currentClusterZero =
      position.mode === 'cluster'
        ? (position.clusterPosition.clusterIndex ?? 1) - 1
        : null;
    const nextCluster =
      currentClusterZero !== null
        ? loaded.plan.clusters[currentClusterZero + 1]
        : undefined;
    const nextBeatPayload = nextBeatInList
      ? {
          beatIndex: nextBeatInList.beatIndex,
          beatTotal: nextBeatInList.beatTotal,
          startPhysicalPage: nextBeatInList.startPhysicalPage,
          endPhysicalPage: nextBeatInList.endPhysicalPage,
        }
      : null;
    const result = await callCoach('beat_debrief', {
      beatIsFinal: position.beat.isFinal,
      nextBeat: nextBeatPayload,
      clusterIndex: position.clusterPosition.clusterIndex,
      clusterTotal: position.clusterPosition.clusterTotal,
      ...(nextCluster ? { nextClusterClaim: nextCluster.claim } : {}),
    });
    pushAssistantMessage(
      'debrief',
      result.text,
      null,
      result.thought,
      result.modelMeta,
    );
    if (!position.beat.isFinal) {
      const beats = position.beats;
      const index = findBeatIndex(beats, position.beat.unitId);
      const nextBeat = beats[index + 1];
      if (!nextBeat) return;
      if (position.mode === 'cluster') {
        await enterBeat(loaded, nextBeat, position.clusterPosition);
      } else {
        await enterBeat(loaded, nextBeat, NO_CLUSTER_POSITION);
      }
      return;
    }
    if (position.mode === 'cluster' && position.cluster) {
      const clusterIndex = (position.clusterPosition.clusterIndex ?? 1) - 1;
      const isLightCore =
        state.intensity === 'light' && position.cluster.importance < 4;
      if (isLightCore) {
        await advanceAfterCluster(loaded, clusterIndex);
        return;
      }
      await enterClusterChallenge(
        loaded,
        position.cluster,
        position.clusterPosition,
        position.beat,
      );
      return;
    }
    await advanceToNextUnitBeatOrChallenge(loaded, position.beat, position);
  }

  async function advanceAfterChallenge(loaded: LoadedChapter): Promise<void> {
    if (state.clusterId) {
      const found = clusterById(loaded, state.clusterId);
      if (!found) {
        await enterChapterClosing(loaded);
        return;
      }
      await advanceAfterCluster(loaded, found.index);
      return;
    }
    const challenged = orphanChallengedCount(loaded);
    if (
      challenged < loaded.plan.orphanChallenges.length &&
      loaded.plan.orphanChallenges.length > 0
    ) {
      const entered = await enterOrphanChallenge(loaded, challenged);
      if (entered) return;
    }
    await enterChapterClosing(loaded);
  }

  async function switchChapterTo(
    chapter: ChapterRow,
    introPrefix: string,
  ): Promise<void> {
    const loaded = loadPlan(chapter.id);
    const next = nextActiveChapter(db, bookId, chapter);
    const opening = buildOpeningView(book, loaded, state.intensity, next);
    state = {
      ...state,
      chapterId: chapter.id,
      clusterId: null,
      unitId: null,
      phase: opening.phase,
      tempTrackOverride: null,
      activeHintLevel: 'none',
    };
    publishCursor();
    pushAssistantMessage(
      'opening',
      introPrefix ? `${introPrefix}\n\n${opening.content}` : opening.content,
      opening.structuredPayload,
      null,
      null,
    );
  }

  const jumpIntent =
    input.action === 'jump_to_page' || input.action === 'message'
      ? detectJumpInIntent(input.text)
      : { matched: false, explicitPhysicalPage: null };
  const isJumpTurn =
    input.action === 'jump_to_page' ||
    (input.action === 'message' && jumpIntent.matched);
  let resolvedJumpPage = input.currentPhysicalPage;
  if (jumpIntent.explicitPhysicalPage !== null)
    resolvedJumpPage = jumpIntent.explicitPhysicalPage;
  if (isJumpTurn) {
    if (resolvedJumpPage === null && input.action === 'jump_to_page')
      sessionError(400, 'jump_to_page 需要当前页码或明确的页码。');
    if (
      resolvedJumpPage !== null &&
      (resolvedJumpPage < 1 || resolvedJumpPage > Number(book.page_count ?? 0))
    )
      sessionError(400, '页码超出当前书范围。');
  }

  async function runJumpTurn(): Promise<void> {
    if (resolvedJumpPage === null) {
      pushAssistantMessage(
        'transition',
        '想从你正在看的这一页开始的话，请告诉我具体页码（比如「从第 12 页开始读」），或者翻到想开始的那一页再点「从当前页开始伴读」。',
        { honestNotice: '没有识别到要空降到的页码。' },
        null,
        null,
      );
      return;
    }
    const target = locateJumpTarget(db, bookId, book, resolvedJumpPage);
    if (target.kind === 'unavailable') {
      pushAssistantMessage(
        'jump_in',
        target.honestNotice,
        {
          honestNotice: target.honestNotice,
          ...(target.redirect ? { redirect: target.redirect } : {}),
        },
        null,
        null,
      );
      return;
    }
    if (target.selection.isChapterStart) {
      await switchChapterTo(target.chapter, '');
      return;
    }
    const loaded = target.loaded;
    const selection = target.selection;
    state = {
      ...state,
      chapterId: target.chapter.id,
      clusterId: selection.cluster?.clusterId ?? null,
      unitId: selection.unitId,
      phase: 'jump_in_intro',
      tempTrackOverride: null,
      activeHintLevel: 'none',
    };
    publishCursor();
    const info: CompanionJumpInTarget = jumpInTargetInfo(target);
    const result = await callCoach('jump_in_intro', { jumpIn: info });
    jumpIntroInjectedClusterId = selection.cluster?.clusterId ?? null;
    pushAssistantMessage(
      'jump_in',
      result.text,
      {
        jumpIn: info,
        ...(result.prerequisites.length > 0
          ? { prerequisites: result.prerequisites }
          : {}),
        ...(result.jumpCards.length > 0 ? { jumpCards: result.jumpCards } : {}),
      },
      result.thought,
      result.modelMeta,
    );
    const clusterPosition: ClusterPosition = selection.cluster
      ? {
          clusterIndex: selection.clusterIndex,
          clusterTotal: selection.clusterTotal,
        }
      : NO_CLUSTER_POSITION;
    await enterBeat(loaded, selection.beat, clusterPosition);
  }

  // Validate action availability before mutating anything.
  const currentLoaded = loadedFor();
  if (input.action === 'select_stance' && state.phase !== 'chapter_opening')
    sessionError(409, '当前不在章节开场，不能选择立场。');
  if (input.action === 'continue_next_chapter') {
    if (state.phase !== 'chapter_done' && state.phase !== 'chapter_closing')
      sessionError(409, '当前阶段不能继续下一章。');
  }
  if (input.action === 'start_chapter' && !input.chapterId)
    sessionError(400, 'start_chapter 需要 chapterId。');
  if (
    input.action === 'read_done' &&
    !['beat_predict', 'beat_reading', 'jump_in_intro'].includes(state.phase)
  )
    sessionError(409, '当前阶段没有可提交的阅读完成。');

  const userContent = (() => {
    if (isJumpTurn) {
      if (input.text) return input.text;
      return resolvedJumpPage !== null
        ? `从当前这页开始伴读（第 ${resolvedJumpPage} 页）`
        : '从当前这页开始伴读';
    }
    switch (input.action) {
      case 'select_stance': {
        const key = input.stanceKey!;
        if (key === 'C')
          return input.text ? `暂无直觉：${input.text}` : '暂无直觉 · 跳过';
        return input.text ? `我选 ${key}：${input.text}` : `我选 ${key}`;
      }
      case 'read_done':
        return input.text || '我读完了';
      case 'skip':
        return input.text || '跳过';
      case 'continue_next_chapter':
        return '在这条对话里继续下一章';
      case 'start_chapter':
        return input.text || '开始这一章';
      case 'message':
        return input.text;
    }
  })();
  const userPayload: CompanionMessageStructuredPayload = {
    action: input.action,
    ...(input.stanceKey ? { stanceKey: input.stanceKey } : {}),
    ...(isJumpTurn && resolvedJumpPage !== null
      ? { physicalPage: resolvedJumpPage }
      : {}),
  };
  pushUserMessage(userContent, userPayload);

  if (isJumpTurn) {
    await runJumpTurn();
  } else if (input.action === 'start_chapter') {
    const chapter = checkChapterExists(db, bookId, input.chapterId!);
    await switchChapterTo(
      chapter,
      `（已把这条对话切到《${chapter.title}》。）`,
    );
  } else if (input.action === 'continue_next_chapter') {
    const currentChapter = currentLoaded?.chapter ?? null;
    const next = nextActiveChapter(db, bookId, currentChapter);
    if (!next) {
      pushAssistantMessage(
        'transition',
        '已经是最后一章了，没有下一章可以继续。你可以重新浏览这本文库里的其他书，或回到前面的章节复读。',
        {
          chapterContinuation: {
            nextChapterId: null,
            nextChapterTitle: null,
            isLastChapter: true,
          },
        },
        null,
        null,
      );
    } else {
      await switchChapterTo(next, `（我们继续读下一章《${next.title}》。）`);
    }
  } else if (state.phase === 'jump_in_intro') {
    const loaded = currentLoaded;
    const position = beatPosition(loaded, state);
    if (!loaded || !position) sessionError(409, '当前空降位置已失效。');
    if (input.action === 'skip') {
      enterBeatReading(loaded, position.beat, position.clusterPosition);
    } else if (input.action === 'message' || input.action === 'read_done') {
      await enterBeat(loaded, position.beat, position.clusterPosition);
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }
  } else if (state.phase === 'chapter_opening') {
    const loaded = currentLoaded;
    if (!loaded || !hasPlayableContent(loaded)) {
      state = { ...state, phase: 'chapter_done' };
      publishCursor();
      pushAssistantMessage(
        'transition',
        '这一章暂时还没有可供伴读的备课内容或正文段落，你可以先完成本章备课，或切换到其他章节再开始。',
        {
          honestNotice: '当前章尚未备课，或正文暂时为空。',
          chapterContinuation: {
            nextChapterId:
              nextActiveChapter(db, bookId, loaded?.chapter ?? null)?.id ??
              null,
            nextChapterTitle:
              nextActiveChapter(db, bookId, loaded?.chapter ?? null)?.title ??
              null,
            isLastChapter:
              nextActiveChapter(db, bookId, loaded?.chapter ?? null) === null,
          },
        },
        null,
        null,
      );
    } else {
      const started = await startFirstItem(loaded);
      if (!started) await enterChapterClosing(loaded);
    }
  } else if (state.phase === 'beat_predict') {
    const loaded = currentLoaded;
    const position = beatPosition(loaded, state);
    if (!loaded || !position) sessionError(409, '当前阅读拍已失效。');
    if (
      input.action === 'skip' ||
      input.action === 'read_done' ||
      input.action === 'message'
    ) {
      enterBeatReading(loaded, position.beat, position.clusterPosition);
    } else if (input.action === 'select_stance') {
      sessionError(409, '当前不在章节开场，不能选择立场。');
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }
  } else if (state.phase === 'beat_reading') {
    const loaded = currentLoaded;
    const position = beatPosition(loaded, state);
    if (!loaded || !position) sessionError(409, '当前阅读拍已失效。');
    if (input.action === 'read_done' || input.action === 'message') {
      await finishBeat(loaded, position, false);
    } else if (input.action === 'skip') {
      await finishBeat(loaded, position, true);
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }
  } else if (state.phase === 'cluster_challenge') {
    const loaded = currentLoaded;
    if (!loaded) sessionError(409, '当前章节已失效。');
    if (input.action === 'skip') {
      await advanceAfterChallenge(loaded);
    } else if (input.action === 'message') {
      const target = state.clusterId
        ? clusterById(loaded, state.clusterId)
        : null;
      if (target) {
        const result = await callCoach('cluster_challenge', {
          challengeTarget: {
            kind: 'cluster',
            clusterId: target.cluster.clusterId,
            objectId: null,
            label: target.cluster.claim,
          },
          clusterIndex: target.index + 1,
          clusterTotal: loaded.plan.clusters.length,
        });
        pushAssistantMessage(
          'coach_turn',
          result.text,
          null,
          result.thought,
          result.modelMeta,
        );
      } else {
        const orphanIndex = Math.max(0, orphanChallengedCount(loaded) - 1);
        const orphan = loaded.plan.orphanChallenges[orphanIndex];
        const challenge = orphan
          ? {
              kind: 'orphan' as const,
              clusterId: null,
              objectId: orphan.objectId,
              label: orphan.statement,
            }
          : null;
        const result = await callCoach('cluster_challenge', {
          challengeTarget: challenge,
          clusterIndex: null,
          clusterTotal: loaded.plan.clusters.length,
        });
        pushAssistantMessage(
          'coach_turn',
          result.text,
          null,
          result.thought,
          result.modelMeta,
        );
      }
      await advanceAfterChallenge(loaded);
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }
  } else if (
    state.phase === 'chapter_done' ||
    state.phase === 'chapter_closing'
  ) {
    const loaded = currentLoaded;
    const next = nextActiveChapter(db, bookId, loaded?.chapter ?? null);
    if (input.action === 'message' || input.action === 'skip') {
      pushAssistantMessage(
        'transition',
        '这一章已经收束了。你可以在这条对话里继续下一章，或新开一条对话读下一章。',
        {
          chapterContinuation: {
            nextChapterId: next?.id ?? null,
            nextChapterTitle: next?.title ?? null,
            isLastChapter: next === null,
          },
        },
        null,
        null,
      );
      if (state.phase === 'chapter_closing')
        state = { ...state, phase: 'chapter_done' };
      publishCursor();
    } else if (input.action === 'read_done') {
      sessionError(409, '当前阶段没有可提交的阅读完成。');
    }
  } else {
    sessionError(409, '当前阶段不支持此操作。');
  }

  throwIfAborted();

  // Persist user message + assistant messages + cursor atomically.
  const persisted = withImmediateTransaction(db, () => {
    throwIfAborted();
    const fresh = loadThreadRow(db, bookId, threadId);
    if (!fresh) sessionError(404, 'Companion thread not found.');
    if (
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
    const records: CompanionMessageRecord[] = [];
    let seq = maxMessageSeq(db, threadId);
    for (const draft of drafts) {
      seq += 1;
      records.push(toMessage(insertMessageRow(db, threadId, seq, draft, now)));
    }
    saveThreadCursor(db, threadId, bookId, state, now);
    if (milestoneDigestsJson !== thread.milestone_digests_json)
      saveThreadMilestones(db, threadId, bookId, milestoneDigestsJson, now);
    const finalRow = loadThreadRow(db, bookId, threadId);
    if (!finalRow) sessionError(404, 'Companion thread not found.');
    return { records, finalRow };
  });
  const finalLoaded = loadPlan(persisted.finalRow.cursor_chapter_id);
  const finalState = stateFromThread(persisted.finalRow);
  const finalCursor = computeCursor(finalState, finalLoaded);
  emitCursor(finalCursor);
  return buildThreadResponse(db, bookId, threadId, persisted.records, loadPlan);
}
