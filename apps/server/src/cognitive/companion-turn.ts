import { createHash } from 'node:crypto';
import {
  COMPANION_INTENSITIES,
  COMPANION_STANCE_KEYS,
  COMPANION_TRACK_MODES,
  COMPANION_TURN_ACTIONS,
  REASONING_LEVELS,
  type CompanionChallengeTarget,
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
  type CompanionSelectionQuote,
  type CompanionTurnAction,
  type CompanionTurnRequest,
  type HintLevel,
  type JumpCard,
  type PendingCheckpointVerdict,
  type QuoteAnchor,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import {
  buildVerifiedJumpCards,
  canonicalTermsForChallenge,
  chapterTakeawaySource,
  coverageForChallenge,
  createPendingConfirmDraftLoader,
  extractIfThenFallback,
  gradeCompanionAnswer,
  hasFullAnswerNullRating,
  insertTakeawayEventInTx,
  looksLikeHintRequest,
  newCompanionId,
  nextHintLevel,
  nextHintStep,
  rescueCandidates,
  scopeKeyForChallenge,
  sourceTextForChallenge,
  challengeFromEvent,
  type CompanionCoverageObject,
  type CompanionTakeawayDraft,
} from './companion-assessment.ts';
import { buildOpeningView } from './companion-opening.ts';
import {
  buildCoachExplainJumpCards,
  canStartTempCoachExplain,
  detectIntensityCommand,
  intensitySwitchNotice,
  isCoachExplainTrack as isCoachExplainState,
  looksLikeEscapeReveal,
  looksLikeIfThenSkip,
  shouldSkipBeatPrediction,
  shouldSkipClusterChallenge,
  shouldSkipRescue,
} from './companion-dual-track.ts';
import {
  invokeCompanionCoach,
  invokeCompanionGrade,
} from './companion-model.ts';
import {
  executeInterjectionTurn,
  looksLikeInterjection,
} from './companion-interjection.ts';
import type { HybridRetrievalService } from '../retrieval/hybrid-retrieval.ts';
import {
  detectJumpInIntent,
  jumpInTargetInfo,
  locateJumpTarget,
} from './companion-jump-in.ts';
import {
  appendMilestoneDigest,
  boundMilestoneDigests,
  buildDeterministicMilestoneDigest,
  buildSlidingWindow,
  normalizeMilestoneDigest,
  parseMilestoneDigestList,
  type CompanionMilestoneDigest,
  type CompanionWindowEntry,
  type CompanionWindowMessage,
} from './companion-milestone.ts';
import {
  attachPrerequisiteJumpCards,
  loadOneHopPrerequisites,
} from './companion-prerequisites.ts';
import {
  buildCompanionMilestonePrompt,
  parseCompanionMilestoneOutput,
} from './companion-prompts.ts';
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
  listMessageRows,
  loadChapterObjectIds,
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
import { createFsrsWriteService } from './fsrs-write-service.ts';
import {
  confirmedChain,
  createJudgmentService,
  type JudgmentTiming,
} from './fsrs-judgment-kernel.ts';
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
  readonly selectionQuote: CompanionSelectionQuote | null;
  readonly noteId: string | null;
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

function normalizeSelectionQuote(
  value: unknown,
): CompanionSelectionQuote | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value))
    sessionError(400, 'selectionQuote 无效。');
  const raw = value as Record<string, unknown>;
  if (typeof raw.content !== 'string' || !raw.content.trim())
    sessionError(400, 'selectionQuote.content 无效。');
  if (raw.content.length > 4000)
    sessionError(400, 'selectionQuote.content 过长。');
  if (
    typeof raw.physicalPage !== 'number' ||
    !Number.isSafeInteger(raw.physicalPage) ||
    raw.physicalPage < 1
  )
    sessionError(400, 'selectionQuote.physicalPage 无效。');
  let anchor: QuoteAnchor | undefined;
  if (raw.anchor !== undefined && raw.anchor !== null) {
    if (typeof raw.anchor !== 'object' || Array.isArray(raw.anchor))
      sessionError(400, 'selectionQuote.anchor 无效。');
    const anchorRaw = raw.anchor as Record<string, unknown>;
    if (
      anchorRaw.kind !== 'quote' ||
      typeof anchorRaw.physicalPage !== 'number' ||
      !Number.isSafeInteger(anchorRaw.physicalPage) ||
      anchorRaw.physicalPage < 1 ||
      typeof anchorRaw.printedPage !== 'string' ||
      (anchorRaw.layerType !== 'native' && anchorRaw.layerType !== 'ocr') ||
      typeof anchorRaw.startOffset !== 'number' ||
      !Number.isSafeInteger(anchorRaw.startOffset) ||
      anchorRaw.startOffset < 0 ||
      typeof anchorRaw.endOffset !== 'number' ||
      !Number.isSafeInteger(anchorRaw.endOffset) ||
      anchorRaw.endOffset < anchorRaw.startOffset ||
      typeof anchorRaw.quote !== 'string'
    )
      sessionError(400, 'selectionQuote.anchor 无效。');
    anchor = {
      kind: 'quote',
      physicalPage: anchorRaw.physicalPage,
      printedPage: anchorRaw.printedPage,
      layerType: anchorRaw.layerType,
      startOffset: anchorRaw.startOffset,
      endOffset: anchorRaw.endOffset,
      quote: anchorRaw.quote,
      contextBefore:
        typeof anchorRaw.contextBefore === 'string'
          ? anchorRaw.contextBefore
          : '',
      contextAfter:
        typeof anchorRaw.contextAfter === 'string'
          ? anchorRaw.contextAfter
          : '',
    };
  }
  return {
    content: raw.content.trim(),
    physicalPage: raw.physicalPage,
    ...(anchor ? { anchor } : {}),
  };
}

function normalizeNoteId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.includes('/') ||
    value.includes('\0')
  )
    sessionError(400, 'noteId 无效。');
  return value.trim();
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
  const selectionQuote = normalizeSelectionQuote(input.selectionQuote);
  const noteId = normalizeNoteId(input.noteId);
  if (action === 'interjection' && !text && !selectionQuote && !noteId)
    sessionError(400, '插话内容不能为空。');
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
    selectionQuote,
    noteId,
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
        input.selectionQuote,
        input.noteId,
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

export function readingTaskMessageContent(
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

interface PendingDraftEvent {
  readonly eventId: string;
  readonly verdict: PendingCheckpointVerdict;
  readonly answerMode: 'free_text' | 'coach_guided';
  readonly hintLevel: HintLevel;
  readonly hintTrace: readonly {
    readonly level: string;
    readonly text: string;
    readonly at: string;
  }[];
  readonly coverageObjectIds: readonly string[];
  readonly clusterId: string | null;
  readonly scopeKey: string;
  readonly questionSnapshot: Record<string, unknown>;
  readonly answerText: string;
}

interface CompanionFlowEngineOptions {
  readonly runtime: PrepRuntime;
  readonly book: BookRow;
  readonly thread: ThreadRow;
  readonly state: CursorState;
  readonly existingRows: readonly {
    readonly role: string;
    readonly kind: string;
    readonly content: string;
  }[];
  readonly existingMessages: readonly {
    readonly role: string;
    readonly kind: string;
    readonly content: string;
    readonly structuredPayload: CompanionMessageStructuredPayload | null;
    readonly cursorSnapshot: CompanionCursor | null;
  }[];
  readonly requestIdSeed: string;
  readonly modelId: string | undefined;
  readonly reasoningLevel: CompanionTurnRequest['reasoningLevel'];
  readonly signal?: AbortSignal;
  readonly onDelta?: (event: CompanionStreamEvent) => void;
  readonly onCursor?: (cursor: CompanionCursor) => void;
  readonly fingerprint?: string | null;
  readonly readerMessage?: string | null;
  readonly currentPhysicalPage?: number | null;
}

interface ActiveChallenge {
  readonly challenge: CompanionChallengeTarget;
  readonly coverage: readonly CompanionCoverageObject[];
  readonly clusterClaim: string | null;
}

export class CompanionFlowEngine {
  readonly runtime: PrepRuntime;
  readonly book: BookRow;
  readonly thread: ThreadRow;
  readonly timing: JudgmentTiming;
  readonly drafts: DraftMessage[] = [];
  readonly takeaways: CompanionTakeawayDraft[] = [];
  pendingDraftEvent: PendingDraftEvent | null = null;
  resolvedObjectIds: ReadonlySet<string> = new Set();
  supersededPendingEventId: string | null = null;
  discardedPendingEventId: string | null = null;
  state: CursorState;
  private readonly existingRows: readonly {
    readonly role: string;
    readonly kind: string;
    readonly content: string;
  }[];
  private readonly existingMessages: readonly {
    readonly role: string;
    readonly kind: string;
    readonly content: string;
    readonly structuredPayload: CompanionMessageStructuredPayload | null;
    readonly cursorSnapshot: CompanionCursor | null;
  }[];
  private readonly loadPlan: ReturnType<typeof createPlanLoader>;
  private callCounter = 0;
  private gradeCounter = 0;
  milestoneDigestsJson: string;
  private prerequisiteInjectedKey: string | null = null;

  constructor(options: CompanionFlowEngineOptions) {
    this.runtime = options.runtime;
    this.book = options.book;
    this.thread = options.thread;
    this.state = options.state;
    this.existingRows = options.existingRows;
    this.existingMessages = options.existingMessages;
    this.loadPlan = createPlanLoader(options.runtime.db, options.book.id);
    this.timing = createJudgmentService(options.runtime).timing({});
    this.options = options;
    this.milestoneDigestsJson = options.thread.milestone_digests_json;
  }

  private readonly options: CompanionFlowEngineOptions;

  private get db() {
    return this.runtime.db;
  }

  throwIfAborted(): void {
    const signal = this.options.signal;
    if (signal?.aborted)
      throw signal.reason ?? new DOMException('Canceled.', 'AbortError');
  }

  private emitEvent(event: CompanionStreamEvent) {
    if (this.options.signal?.aborted) return;
    this.options.onDelta?.(event);
  }

  publishCursor() {
    const cursor = computeCursor(this.state, this.loadedFor());
    this.options.onCursor?.(cursor);
  }

  loadedFor(): LoadedChapter | null {
    return this.loadPlan(this.state.chapterId);
  }

  cursorNow(): CompanionCursor {
    return computeCursor(this.state, this.loadedFor());
  }

  private withRequestFingerprint(
    payload: CompanionMessageStructuredPayload,
  ): CompanionMessageStructuredPayload {
    if (!this.options.fingerprint) return payload;
    return {
      ...payload,
      requestFingerprint: this.options.fingerprint,
    } as CompanionMessageStructuredPayload & {
      readonly requestFingerprint: string;
    };
  }

  pushUserMessage(content: string, payload: CompanionMessageStructuredPayload) {
    this.drafts.push({
      role: 'user',
      kind: 'coach_turn',
      content,
      thought: null,
      structuredPayload: this.withRequestFingerprint(payload),
      cursorSnapshot: this.cursorNow(),
      requestId: this.options.requestIdSeed,
      modelMeta: null,
    });
  }

  pushAssistantMessage(
    kind: CompanionMessageKind,
    content: string,
    payload: CompanionMessageStructuredPayload | null,
    thought: string | null,
    modelMeta: CompanionModelMeta | null,
    learningEventId: string | null = null,
  ) {
    this.drafts.push({
      role: 'assistant',
      kind,
      content,
      thought,
      structuredPayload: payload,
      cursorSnapshot: this.cursorNow(),
      requestId: null,
      modelMeta,
      learningEventId,
    });
  }

  private allMessages() {
    return [
      ...this.existingMessages.map((message) => ({
        role: message.role,
        kind: message.kind,
        content: message.content,
        payload: message.structuredPayload,
        snapshot: message.cursorSnapshot,
      })),
      ...this.drafts.map((draft) => ({
        role: draft.role,
        kind: draft.kind,
        content: draft.content,
        payload: draft.structuredPayload,
        snapshot: draft.cursorSnapshot,
      })),
    ];
  }

  recentMessagesPayload() {
    const rows: Array<{ role: string; kind: string; content: string }> = [
      ...this.existingRows.slice(-6).map((row) => ({
        role: row.role,
        kind: row.kind,
        content: row.content.slice(0, 600),
      })),
      ...this.drafts.slice(-6).map((draft) => ({
        role: draft.role,
        kind: draft.kind,
        content: draft.content.slice(0, 600),
      })),
    ];
    return rows.slice(-8);
  }

  private windowMessages(): CompanionWindowMessage[] {
    return [
      ...this.existingMessages.map((message) => ({
        role: message.role,
        kind: message.kind,
        content: message.content,
        chapterId: message.cursorSnapshot?.chapterId ?? null,
      })),
      ...this.drafts.map((draft) => ({
        role: draft.role,
        kind: draft.kind,
        content: draft.content,
        chapterId: draft.cursorSnapshot.chapterId,
      })),
    ];
  }

  private currentTargetRetention(): number {
    const row = this.db
      .prepare(
        'SELECT target_retention AS targetRetention FROM runtime_settings WHERE id=1',
      )
      .get() as { readonly targetRetention?: number } | undefined;
    const value = Number(row?.targetRetention ?? 0.8);
    return Number.isFinite(value) && value >= 0.75 && value <= 0.9
      ? value
      : 0.8;
  }

  private clusterEarliestPage(cluster: CompanionClusterPlan): number | null {
    const pages: number[] = cluster.beats.flatMap((beat) => [
      beat.startPhysicalPage,
      beat.endPhysicalPage,
    ]);
    for (const anchor of cluster.anchors) pages.push(anchor.physicalPage);
    if (pages.length === 0) return null;
    return Math.min(...pages);
  }

  private lastAssistantWasJumpInFor(clusterId: string): boolean {
    const combined: Array<{
      readonly role: string;
      readonly kind: string;
      readonly clusterId: string | null;
    }> = [
      ...this.existingMessages.map((message) => ({
        role: message.role,
        kind: message.kind,
        clusterId: message.cursorSnapshot?.clusterId ?? null,
      })),
      ...this.drafts.map((draft) => ({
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

  private prerequisiteBundle(
    loaded: LoadedChapter,
    cluster: CompanionClusterPlan | null,
    beat: CompanionBeatPlan | null,
  ): {
    readonly summaries: readonly CompanionPrerequisiteSummary[];
    readonly jumpCards: readonly JumpCard[];
  } {
    const objectIds = cluster
      ? cluster.objectIds
      : loadChapterObjectIds(this.db, this.book.id, loaded.chapter.id);
    if (objectIds.length === 0) return { summaries: [], jumpCards: [] };
    const raw = loadOneHopPrerequisites(this.db, {
      bookId: this.book.id,
      clusterId: cluster?.clusterId ?? null,
      chapterId: loaded.chapter.id,
      chapterIndex: loaded.chapter.chapter_index,
      clusterPage: cluster
        ? this.clusterEarliestPage(cluster)
        : (beat?.startPhysicalPage ?? null),
      objectIds,
      nowIso: this.runtime.clock.toIsoString(),
      targetRetention: this.currentTargetRetention(),
    });
    const attached = attachPrerequisiteJumpCards(this.db, this.book.id, raw);
    return {
      summaries: attached.summaries,
      jumpCards: attached.jumpCards,
    };
  }

  private lastPredictionText(): string | null {
    const all = this.allMessages();
    for (let index = all.length - 1; index >= 0; index--) {
      const item = all[index]!;
      if (
        item.role === 'user' &&
        item.payload?.action === 'message' &&
        item.snapshot?.phase === 'beat_predict' &&
        item.snapshot.clusterId === this.state.clusterId &&
        item.snapshot.unitId === this.state.unitId
      )
        return item.content;
    }
    return null;
  }

  async callCoach(
    promptPhase: CompanionCursorPhase,
    extra: Record<string, unknown> = {},
  ): Promise<{
    readonly text: string;
    readonly thought: string | null;
    readonly modelMeta: CompanionModelMeta;
    readonly prerequisites: readonly CompanionPrerequisiteSummary[];
    readonly jumpCards: readonly JumpCard[];
  }> {
    this.throwIfAborted();
    const loaded = this.loadedFor();
    const position = beatPosition(loaded, this.state);
    const cluster = position?.cluster ?? null;
    const beat = position?.beat ?? null;
    const scopeKey =
      cluster !== null
        ? `cluster:${cluster.clusterId}`
        : beat !== null
          ? `unit:${beat.unitId ?? `beat-${beat.beatIndex}`}`
          : null;
    const includePrerequisites =
      loaded !== null &&
      scopeKey !== null &&
      this.prerequisiteInjectedKey !== scopeKey &&
      (promptPhase === 'jump_in_intro' ||
        (beat !== null &&
          beat.beatIndex === 1 &&
          (promptPhase === 'beat_predict' ||
            promptPhase === 'beat_reading' ||
            (promptPhase === 'beat_debrief' &&
              shouldSkipBeatPrediction(this.state.intensity)))) ||
        (cluster !== null &&
          this.lastAssistantWasJumpInFor(cluster.clusterId)));
    const prereqBundle =
      includePrerequisites && loaded && scopeKey !== null
        ? this.prerequisiteBundle(loaded, cluster, beat)
        : {
            summaries: [] as CompanionPrerequisiteSummary[],
            jumpCards: [] as JumpCard[],
          };
    if (includePrerequisites && scopeKey !== null)
      this.prerequisiteInjectedKey = scopeKey;
    const modelRequestId = `${this.options.requestIdSeed}#c${this.callCounter++}`;
    const result = await invokeCompanionCoach({
      runtime: this.runtime,
      book: this.book,
      threadId: this.thread.id,
      milestoneDigests: boundMilestoneDigests(
        parseMilestoneDigestList(this.milestoneDigestsJson),
      ),
      state: this.state,
      loaded,
      modelId: this.options.modelId,
      reasoningLevel: this.options.reasoningLevel,
      requestId: modelRequestId,
      ...(this.options.signal ? { signal: this.options.signal } : {}),
      onDelta: (event) => {
        if (event.type === 'thought_delta')
          this.emitEvent({ type: 'thought_delta', text: event.text });
        else this.emitEvent({ type: 'text_delta', text: event.text });
      },
      readerMessage: this.options.readerMessage ?? null,
      readerPhysicalPage: this.options.currentPhysicalPage ?? null,
      previousPrediction: this.lastPredictionText(),
      recentMessages: buildSlidingWindow(
        this.windowMessages(),
        this.state.chapterId,
      ),
      prerequisites: prereqBundle.summaries,
      extra,
      promptPhase,
    });
    this.throwIfAborted();
    if (prereqBundle.jumpCards.length > 0)
      this.emitEvent({ type: 'jump_cards', jumpCards: prereqBundle.jumpCards });
    return {
      text: result.text,
      thought: result.thought,
      modelMeta: result.modelMeta,
      prerequisites: prereqBundle.summaries,
      jumpCards: prereqBundle.jumpCards,
    };
  }

  private readingTaskPayload(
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
        clusterId: this.state.clusterId,
        unitId: beat.unitId,
      },
    };
  }

  private readingTaskText(
    beat: CompanionBeatPlan,
    clusterPosition: ClusterPosition,
  ): string {
    return readingTaskMessageContent(beat, clusterPosition);
  }

  enterBeatReading(
    loaded: LoadedChapter,
    beat: CompanionBeatPlan,
    clusterPosition: ClusterPosition,
  ) {
    this.state = {
      ...this.state,
      chapterId: loaded.chapter.id,
      phase: 'beat_reading',
      unitId: beat.unitId,
    };
    this.publishCursor();
    this.pushAssistantMessage(
      'reading_task',
      this.readingTaskText(beat, clusterPosition),
      this.readingTaskPayload(beat, clusterPosition),
      null,
      null,
    );
  }

  async enterBeatPredict(
    loaded: LoadedChapter,
    beat: CompanionBeatPlan,
    clusterPosition: ClusterPosition,
  ) {
    this.state = {
      ...this.state,
      chapterId: loaded.chapter.id,
      phase: 'beat_predict',
      unitId: beat.unitId,
    };
    this.publishCursor();
    const result = await this.callCoach('beat_predict', {
      beatIndex: beat.beatIndex,
      beatTotal: beat.beatTotal,
      clusterIndex: clusterPosition.clusterIndex,
      clusterTotal: clusterPosition.clusterTotal,
      ...(isCoachExplainState(this.state) ? { coachExplain: true } : {}),
    });
    const payload: CompanionMessageStructuredPayload = {
      ...(result.prerequisites.length > 0
        ? { prerequisites: result.prerequisites }
        : {}),
      ...(result.jumpCards.length > 0 ? { jumpCards: result.jumpCards } : {}),
    };
    this.pushAssistantMessage(
      'prediction',
      result.text,
      Object.keys(payload).length > 0 ? payload : null,
      result.thought,
      result.modelMeta,
    );
  }

  isCoachExplainTrack(): boolean {
    return isCoachExplainState(this.state);
  }

  canTempCoachExplain(): boolean {
    const loaded = this.loadedFor();
    if (!loaded) return false;
    return canStartTempCoachExplain(
      this.state,
      beatPosition(loaded, this.state) !== null,
    );
  }

  canEscapeReveal(loaded: LoadedChapter | null): boolean {
    if (
      this.state.phase === 'cluster_challenge' ||
      this.state.phase === 'cluster_confirm'
    )
      return true;
    return (
      this.state.phase === 'chapter_closing' &&
      loaded !== null &&
      this.closingStageFor(loaded) === 'rescue'
    );
  }

  private emitJumpCards(cards: readonly JumpCard[]) {
    if (cards.length > 0)
      this.emitEvent({ type: 'jump_cards', jumpCards: cards });
  }

  async enterCoachExplainReveal(
    loaded: LoadedChapter,
    beat: CompanionBeatPlan,
    clusterPosition: ClusterPosition,
    continueAfterReveal: boolean,
  ): Promise<void> {
    this.state = {
      ...this.state,
      chapterId: loaded.chapter.id,
      unitId: beat.unitId,
      phase: 'beat_debrief',
    };
    this.publishCursor();
    const cluster =
      this.clusterById(loaded, this.state.clusterId)?.cluster ?? null;
    const result = await this.callCoach('beat_debrief', {
      coachExplain: true,
      coachExplainStage: 'reveal',
      beatIndex: beat.beatIndex,
      beatTotal: beat.beatTotal,
      clusterIndex: clusterPosition.clusterIndex,
      clusterTotal: clusterPosition.clusterTotal,
      ...(cluster ? { clusterClaim: cluster.claim } : {}),
    });
    const cards = buildCoachExplainJumpCards({
      db: this.db,
      bookId: this.book.id,
      bookTitle: this.book.title,
      loaded,
      cluster,
      beat,
    });
    this.emitJumpCards(cards);
    this.pushAssistantMessage(
      'debrief',
      result.text,
      cards.length > 0 ? { jumpCards: cards } : null,
      result.thought,
      result.modelMeta,
    );
    if (!continueAfterReveal) return;
    await this.afterCoachExplainReveal(loaded);
  }

  async tempCoachExplain(
    loaded: LoadedChapter,
    position: BeatPosition,
  ): Promise<void> {
    this.state = { ...this.state, tempTrackOverride: 'coach_explain' };
    await this.enterCoachExplainReveal(
      loaded,
      position.beat,
      position.clusterPosition,
      !shouldSkipBeatPrediction(this.state.intensity),
    );
  }

  async continueAfterCoachExplain(loaded: LoadedChapter): Promise<void> {
    await this.afterCoachExplainReveal(loaded);
  }

  private async afterCoachExplainReveal(loaded: LoadedChapter): Promise<void> {
    const position = beatPosition(loaded, this.state);
    if (!position) {
      await this.enterChapterClosing(loaded);
      return;
    }
    if (position.mode === 'cluster' && position.cluster) {
      if (!position.beat.isFinal) {
        const index = findBeatIndex(position.beats, position.beat.unitId);
        const nextBeat = index >= 0 ? position.beats[index + 1] : undefined;
        if (nextBeat) {
          await this.enterBeat(loaded, nextBeat, position.clusterPosition);
          return;
        }
      }
      const clusterIndex = (position.clusterPosition.clusterIndex ?? 1) - 1;
      if (
        shouldSkipClusterChallenge(
          this.state.intensity,
          position.cluster.importance,
          loaded.plan.clusters.map((cluster) => cluster.importance),
        )
      ) {
        await this.advanceAfterCluster(loaded, clusterIndex);
        return;
      }
      await this.enterClusterChallenge(
        loaded,
        position.cluster,
        position.clusterPosition,
        position.beat,
      );
      return;
    }
    await this.advanceToNextUnitBeatOrChallenge(
      loaded,
      position.beat,
      position,
    );
  }

  applyIntensityCommand(intensity: CompanionIntensity): void {
    this.state = { ...this.state, intensity };
    this.publishCursor();
    this.pushAssistantMessage(
      'coach_turn',
      intensitySwitchNotice(intensity),
      null,
      null,
      null,
    );
  }

  /**
   * Completes an oral/button switch to light mode: trims an existing standard
   * chapter opening to the compact 3-sentence map, and retracts an already
   * asked non-core cluster challenge by discarding its pending draft and
   * advancing to the next argument.
   */
  async applyLightModeEntry(loaded: LoadedChapter): Promise<void> {
    if (this.state.phase === 'chapter_opening') {
      const next = nextActiveChapter(this.db, this.book.id, loaded.chapter);
      const opening = buildOpeningView(this.book, loaded, 'light', next);
      this.pushAssistantMessage(
        'opening',
        opening.content,
        opening.structuredPayload,
        null,
        null,
      );
      return;
    }
    if (
      this.state.phase !== 'cluster_challenge' &&
      this.state.phase !== 'cluster_confirm'
    )
      return;
    const found = this.state.clusterId
      ? this.clusterById(loaded, this.state.clusterId)
      : null;
    if (!found) return;
    if (
      !shouldSkipClusterChallenge(
        'light',
        found.cluster.importance,
        loaded.plan.clusters.map((cluster) => cluster.importance),
      )
    )
      return;
    const pendingId =
      this.state.pendingConfirmEventId ?? this.thread.pending_confirm_event_id;
    if (pendingId) this.discardedPendingEventId = pendingId;
    this.state = {
      ...this.state,
      pendingConfirmEventId: null,
      activeHintLevel: 'none',
    };
    await this.advanceAfterCluster(loaded, found.index);
    this.publishCursor();
  }

  async enterBeat(
    loaded: LoadedChapter,
    beat: CompanionBeatPlan,
    clusterPosition: ClusterPosition,
  ) {
    if (this.isCoachExplainTrack()) {
      if (shouldSkipBeatPrediction(this.state.intensity)) {
        await this.enterCoachExplainReveal(
          loaded,
          beat,
          clusterPosition,
          false,
        );
        return;
      }
      await this.enterBeatPredict(loaded, beat, clusterPosition);
      return;
    }
    if (this.state.intensity === 'light') {
      this.enterBeatReading(loaded, beat, clusterPosition);
      return;
    }
    await this.enterBeatPredict(loaded, beat, clusterPosition);
  }

  private clusterById(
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

  private orphanChallengedCount(loaded: LoadedChapter): number {
    const challenged = new Set<string>();
    for (const message of this.allMessages()) {
      if (
        message.role === 'assistant' &&
        message.kind === 'challenge' &&
        message.payload?.challenge?.kind === 'orphan' &&
        message.payload.challenge.objectId &&
        message.snapshot?.chapterId === loaded.chapter.id
      )
        challenged.add(message.payload.challenge.objectId);
    }
    return challenged.size;
  }

  async enterOrphanChallenge(
    loaded: LoadedChapter,
    index: number,
  ): Promise<boolean> {
    const orphan = loaded.plan.orphanChallenges[index];
    if (!orphan) return false;
    this.state = {
      ...this.state,
      chapterId: loaded.chapter.id,
      clusterId: null,
      unitId: null,
      phase: 'cluster_challenge',
      tempTrackOverride: null,
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    this.publishCursor();
    const challenge: CompanionChallengeTarget = {
      kind: 'orphan',
      clusterId: null,
      objectId: orphan.objectId,
      label: orphan.statement,
    };
    const result = await this.callCoach('cluster_challenge', {
      challengeTarget: challenge,
      orphanIndex: index + 1,
      orphanTotal: loaded.plan.orphanChallenges.length,
    });
    this.pushAssistantMessage(
      'challenge',
      result.text,
      { challenge },
      result.thought,
      result.modelMeta,
    );
    return true;
  }

  async enterClusterChallenge(
    loaded: LoadedChapter,
    cluster: CompanionClusterPlan,
    clusterPosition: ClusterPosition,
    lastBeat: CompanionBeatPlan,
  ) {
    const beat = lastBeat ?? cluster.beats[0];
    this.state = {
      ...this.state,
      chapterId: loaded.chapter.id,
      clusterId: cluster.clusterId,
      unitId: beat?.unitId ?? null,
      phase: 'cluster_challenge',
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    this.publishCursor();
    const challenge: CompanionChallengeTarget = {
      kind: 'cluster',
      clusterId: cluster.clusterId,
      objectId: null,
      label: cluster.claim,
    };
    const result = await this.callCoach('cluster_challenge', {
      challengeTarget: challenge,
      clusterIndex: clusterPosition.clusterIndex ?? 1,
      clusterTotal: clusterPosition.clusterTotal,
      ...(this.state.intensity === 'light' ? { lightCoreChallenge: true } : {}),
    });
    this.pushAssistantMessage(
      'challenge',
      result.text,
      { challenge },
      result.thought,
      result.modelMeta,
    );
  }

  private rescueOfferedFor(chapterId: string): boolean {
    return this.allMessages().some(
      (message) =>
        message.role === 'assistant' &&
        message.kind === 'challenge' &&
        message.payload?.challenge?.kind === 'rescue' &&
        message.snapshot?.chapterId === chapterId,
    );
  }

  closingStageFor(loaded: LoadedChapter | null): 'rescue' | 'if_then' {
    if (!loaded) return 'if_then';
    const chapterId = loaded.chapter.id;
    const all = this.allMessages();
    for (let index = all.length - 1; index >= 0; index--) {
      const message = all[index]!;
      if (message.snapshot?.chapterId !== chapterId) continue;
      if (
        message.role === 'assistant' &&
        (message.kind === 'hint' ||
          message.kind === 'interjection_a' ||
          message.kind === 'coach_turn')
      )
        continue;
      if (message.role === 'user') continue;
      if (
        message.role === 'assistant' &&
        message.kind === 'challenge' &&
        message.payload?.challenge?.kind === 'rescue'
      )
        return 'rescue';
      if (
        message.role === 'assistant' &&
        message.kind === 'closing' &&
        message.payload?.closingStage === 'if_then'
      )
        return 'if_then';
      return 'if_then';
    }
    return 'if_then';
  }

  private async enterRescueChallenge(
    loaded: LoadedChapter,
    candidates: readonly CompanionCoverageObject[],
  ) {
    const first = candidates[0]!;
    this.state = {
      ...this.state,
      chapterId: loaded.chapter.id,
      clusterId: null,
      unitId: null,
      phase: 'chapter_closing',
      tempTrackOverride: null,
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    this.publishCursor();
    const challenge: CompanionChallengeTarget = {
      kind: 'rescue',
      clusterId: null,
      objectId: null,
      objectIds: candidates.map((candidate) => candidate.objectId),
      label: first.statement,
    };
    const result = await this.callCoach('chapter_closing', {
      closingStage: 'rescue_recall',
      challengeTarget: challenge,
      weakPoints: candidates.map((candidate) => ({
        objectId: candidate.objectId,
        statement: candidate.statement,
        importance: candidate.importance,
      })),
    });
    this.pushAssistantMessage(
      'challenge',
      result.text,
      { challenge, closingStage: 'rescue' },
      result.thought,
      result.modelMeta,
    );
  }

  async enterIfThenClosing(loaded: LoadedChapter) {
    const next = nextActiveChapter(this.db, this.book.id, loaded.chapter);
    const continuation = {
      nextChapterId: next?.id ?? null,
      nextChapterTitle: next?.title ?? null,
      isLastChapter: next === null,
    };
    this.state = {
      ...this.state,
      chapterId: loaded.chapter.id,
      clusterId: null,
      unitId: null,
      phase: 'chapter_closing',
      tempTrackOverride: null,
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    this.publishCursor();
    const result = await this.callCoach('chapter_closing', {
      closingStage: 'if_then',
      chapterContinuation: continuation,
      nextChapterTitle: next?.title ?? null,
      ...(this.state.intensity === 'light'
        ? { lightOptionalIfThen: true, skipCrossDomainStitch: true }
        : {}),
    });
    this.pushAssistantMessage(
      'closing',
      result.text,
      { chapterContinuation: continuation, closingStage: 'if_then' },
      result.thought,
      result.modelMeta,
    );
  }

  async enterChapterClosing(loaded: LoadedChapter) {
    this.state = {
      ...this.state,
      chapterId: loaded.chapter.id,
      clusterId: null,
      unitId: null,
      phase: 'chapter_closing',
      tempTrackOverride: null,
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    this.publishCursor();
    if (shouldSkipRescue(this.state.intensity)) {
      await this.enterIfThenClosing(loaded);
      return;
    }
    const offered = this.rescueOfferedFor(loaded.chapter.id);
    const candidates = offered
      ? []
      : rescueCandidates(
          this.db,
          this.book.id,
          loaded.chapter.id,
          this.resolvedObjectIds,
        );
    if (candidates.length > 0) {
      await this.enterRescueChallenge(loaded, candidates);
      return;
    }
    await this.enterIfThenClosing(loaded);
  }

  async startCluster(loaded: LoadedChapter, clusterIndex: number) {
    const cluster = loaded.plan.clusters[clusterIndex];
    if (!cluster) return false;
    const beat = cluster.beats[0];
    if (!beat) return false;
    this.state = {
      ...this.state,
      chapterId: loaded.chapter.id,
      clusterId: cluster.clusterId,
      unitId: beat.unitId,
      tempTrackOverride: null,
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    await this.enterBeat(loaded, beat, {
      clusterIndex: clusterIndex + 1,
      clusterTotal: loaded.plan.clusters.length,
    });
    return true;
  }

  async startFirstItem(loaded: LoadedChapter): Promise<boolean> {
    if (loaded.plan.clusters.length > 0) {
      return this.startCluster(loaded, 0);
    }
    if (loaded.plan.unitBeats.length > 0) {
      const beat = loaded.plan.unitBeats[0]!;
      this.state = {
        ...this.state,
        chapterId: loaded.chapter.id,
        clusterId: null,
        unitId: beat.unitId,
        tempTrackOverride: null,
        activeHintLevel: 'none',
        pendingConfirmEventId: null,
      };
      await this.enterBeat(loaded, beat, NO_CLUSTER_POSITION);
      return true;
    }
    if (loaded.plan.orphanChallenges.length > 0) {
      return this.enterOrphanChallenge(loaded, 0);
    }
    return false;
  }

  async advanceAfterCluster(
    loaded: LoadedChapter,
    clusterIndex: number,
  ): Promise<void> {
    const nextIndex = clusterIndex + 1;
    if (nextIndex < loaded.plan.clusters.length) {
      await this.startCluster(loaded, nextIndex);
      return;
    }
    await this.enterChapterClosing(loaded);
  }

  private async advanceToNextUnitBeatOrChallenge(
    loaded: LoadedChapter,
    currentBeat: CompanionBeatPlan,
    position: BeatPosition | null,
  ): Promise<void> {
    const beats = position?.beats ?? [];
    const index = findBeatIndex(beats, currentBeat.unitId);
    const nextBeat = index >= 0 ? beats[index + 1] : undefined;
    if (nextBeat) {
      this.state = { ...this.state, tempTrackOverride: null };
      await this.enterBeat(loaded, nextBeat, NO_CLUSTER_POSITION);
      return;
    }
    if (
      loaded.plan.mode === 'unit_reading_with_checks' &&
      loaded.plan.orphanChallenges.length > 0
    ) {
      const challenged = this.orphanChallengedCount(loaded);
      if (challenged < loaded.plan.orphanChallenges.length) {
        await this.enterOrphanChallenge(loaded, challenged);
        return;
      }
    }
    await this.enterChapterClosing(loaded);
  }

  async finishBeat(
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
            await this.enterBeat(loaded, nextBeat, position.clusterPosition);
            return;
          }
        }
        await this.advanceAfterCluster(loaded, clusterIndex);
        return;
      }
      await this.advanceToNextUnitBeatOrChallenge(
        loaded,
        position.beat,
        position,
      );
      return;
    }
    this.state = { ...this.state, phase: 'beat_debrief' };
    this.publishCursor();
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
    const coachExplain = this.isCoachExplainTrack();
    const result = await this.callCoach('beat_debrief', {
      beatIsFinal: position.beat.isFinal,
      nextBeat: nextBeatPayload,
      clusterIndex: position.clusterPosition.clusterIndex,
      clusterTotal: position.clusterPosition.clusterTotal,
      ...(nextCluster ? { nextClusterClaim: nextCluster.claim } : {}),
      ...(coachExplain
        ? { coachExplain: true, coachExplainStage: 'reveal' }
        : {}),
    });
    const cards = coachExplain
      ? buildCoachExplainJumpCards({
          db: this.db,
          bookId: this.book.id,
          bookTitle: this.book.title,
          loaded,
          cluster: position.cluster,
          beat: position.beat,
        })
      : [];
    this.emitJumpCards(cards);
    this.pushAssistantMessage(
      'debrief',
      result.text,
      cards.length > 0 ? { jumpCards: cards } : null,
      result.thought,
      result.modelMeta,
    );
    if (!position.beat.isFinal) {
      const beats = position.beats;
      const index = findBeatIndex(beats, position.beat.unitId);
      const nextBeat = beats[index + 1];
      if (!nextBeat) return;
      if (position.mode === 'cluster') {
        await this.enterBeat(loaded, nextBeat, position.clusterPosition);
      } else {
        this.state = { ...this.state, tempTrackOverride: null };
        await this.enterBeat(loaded, nextBeat, NO_CLUSTER_POSITION);
      }
      return;
    }
    if (position.mode === 'cluster' && position.cluster) {
      const clusterIndex = (position.clusterPosition.clusterIndex ?? 1) - 1;
      if (
        shouldSkipClusterChallenge(
          this.state.intensity,
          position.cluster.importance,
          loaded.plan.clusters.map((cluster) => cluster.importance),
        )
      ) {
        await this.advanceAfterCluster(loaded, clusterIndex);
        return;
      }
      await this.enterClusterChallenge(
        loaded,
        position.cluster,
        position.clusterPosition,
        position.beat,
      );
      return;
    }
    await this.advanceToNextUnitBeatOrChallenge(
      loaded,
      position.beat,
      position,
    );
  }

  async advanceAfterChallenge(loaded: LoadedChapter): Promise<void> {
    if (this.state.clusterId) {
      const found = this.clusterById(loaded, this.state.clusterId);
      if (!found) {
        await this.enterChapterClosing(loaded);
        return;
      }
      await this.advanceAfterCluster(loaded, found.index);
      return;
    }
    const challenged = this.orphanChallengedCount(loaded);
    if (
      challenged < loaded.plan.orphanChallenges.length &&
      loaded.plan.orphanChallenges.length > 0
    ) {
      const entered = await this.enterOrphanChallenge(loaded, challenged);
      if (entered) return;
    }
    await this.enterChapterClosing(loaded);
  }

  async switchChapterTo(
    chapter: ChapterRow,
    introPrefix: string,
  ): Promise<void> {
    const loaded = this.loadPlan(chapter.id);
    const next = nextActiveChapter(this.db, this.book.id, chapter);
    const opening = buildOpeningView(
      this.book,
      loaded,
      this.state.intensity,
      next,
    );
    this.state = {
      ...this.state,
      chapterId: chapter.id,
      clusterId: null,
      unitId: null,
      phase: opening.phase,
      tempTrackOverride: null,
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    this.publishCursor();
    this.pushAssistantMessage(
      'opening',
      introPrefix ? `${introPrefix}\n\n${opening.content}` : opening.content,
      opening.structuredPayload,
      null,
      null,
    );
  }

  private chapterMessageWindow(chapterId: string): CompanionWindowEntry[] {
    return buildSlidingWindow(this.windowMessages(), chapterId, {
      maxMessages: 24,
      charBudget: 5000,
      perMessageCap: 400,
    });
  }

  private chapterReaderMessages(chapterId: string): string[] {
    const texts: string[] = [];
    for (const message of this.existingMessages) {
      if (
        message.role === 'user' &&
        message.cursorSnapshot?.chapterId === chapterId
      )
        texts.push(message.content);
    }
    for (const draft of this.drafts) {
      if (draft.role === 'user' && draft.cursorSnapshot.chapterId === chapterId)
        texts.push(draft.content);
    }
    return texts;
  }

  async generateMilestoneDigestFor(loaded: LoadedChapter): Promise<void> {
    const { gateway, appRoot, promptsDir } = this.runtime;
    const chapterId = loaded.chapter.id;
    const completedAt = this.runtime.clock.toIsoString();
    const chapterMessages = this.chapterMessageWindow(chapterId);
    const promptInput = {
      bookTitle: this.book.title,
      qaLanguage: this.book.qa_language,
      readingGoal: this.book.reading_goal,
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
      this.throwIfAborted();
      const modelRequestId = `${this.options.requestIdSeed}#m${this.callCounter++}`;
      gateway.assertRequestAvailable(modelRequestId);
      const selection = {
        requestId: modelRequestId,
        taskType: 'chat' as const,
        model: this.options.modelId,
        reasoningLevel: this.options.reasoningLevel,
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
          bookId: this.book.id,
          taskType: 'chat',
          model: this.options.modelId,
          reasoningLevel: this.options.reasoningLevel,
          requestId: modelRequestId,
          messages: [{ role: 'user', content: prompt }],
        },
        {
          conversationId: this.thread.id,
          ephemeral: true,
          ...(this.options.signal ? { signal: this.options.signal } : {}),
          onEvent(event) {
            if (event.type === 'text_delta') streamed += event.text;
          },
        },
      );
      this.throwIfAborted();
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
        this.options.signal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      )
        throw this.options.signal?.reason ?? error;
    }
    if (!digest) {
      digest = buildDeterministicMilestoneDigest({
        chapterId,
        chapterTitle: loaded.chapter.title,
        completedAt,
        claims: loaded.plan.clusters.map((cluster) => cluster.claim),
        readingGoal: this.book.reading_goal,
        readerMessages: this.chapterReaderMessages(chapterId),
      });
    }
    this.milestoneDigestsJson = appendMilestoneDigest(
      this.milestoneDigestsJson,
      digest,
    );
  }

  async runJumpTurn(resolvedJumpPage: number | null): Promise<void> {
    const discardPendingConfirmIfAny = () => {
      const pendingId =
        this.state.pendingConfirmEventId ??
        this.thread.pending_confirm_event_id;
      if (pendingId) this.discardedPendingEventId = pendingId;
    };
    if (resolvedJumpPage === null) {
      this.pushAssistantMessage(
        'transition',
        '想从你正在看的这一页开始的话，请告诉我具体页码（比如「从第 12 页开始读」），或者翻到想开始的那一页再点「从当前页开始伴读」。',
        { honestNotice: '没有识别到要空降到的页码。' },
        null,
        null,
      );
      return;
    }
    const target = locateJumpTarget(
      this.db,
      this.book.id,
      this.book,
      resolvedJumpPage,
    );
    if (target.kind === 'unavailable') {
      this.pushAssistantMessage(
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
      discardPendingConfirmIfAny();
      await this.switchChapterTo(target.chapter, '');
      return;
    }
    const loaded = target.loaded;
    const selection = target.selection;
    discardPendingConfirmIfAny();
    this.state = {
      ...this.state,
      chapterId: target.chapter.id,
      clusterId: selection.cluster?.clusterId ?? null,
      unitId: selection.unitId,
      phase: 'jump_in_intro',
      tempTrackOverride: null,
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    this.publishCursor();
    const info: CompanionJumpInTarget = jumpInTargetInfo(target);
    const result = await this.callCoach('jump_in_intro', { jumpIn: info });
    this.pushAssistantMessage(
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
    await this.enterBeat(loaded, selection.beat, clusterPosition);
  }

  private activeChallenge(): ActiveChallenge | null {
    const loaded = this.loadedFor();
    if (!loaded) return null;
    if (this.state.phase === 'cluster_confirm') {
      const pendingId =
        this.state.pendingConfirmEventId ??
        this.thread.pending_confirm_event_id;
      if (pendingId) {
        const event = this.db
          .prepare(
            `SELECT id, question_id, cluster_id, object_ids_json
             FROM learning_events WHERE id=? AND book_id=?`,
          )
          .get(pendingId, this.book.id) as
          | {
              id: string;
              question_id: string | null;
              cluster_id: string | null;
              object_ids_json: string | null;
            }
          | undefined;
        if (event) {
          const challenge = challengeFromEvent(this.db, this.book.id, event);
          if (challenge.kind === 'cluster' && !challenge.label) {
            const cluster = this.clusterById(loaded, challenge.clusterId);
            if (cluster)
              return {
                challenge: { ...challenge, label: cluster.cluster.claim },
                coverage: coverageForChallenge(
                  this.db,
                  this.book.id,
                  loaded,
                  challenge,
                ),
                clusterClaim: cluster.cluster.claim,
              };
          }
          return {
            challenge,
            coverage: coverageForChallenge(
              this.db,
              this.book.id,
              loaded,
              challenge,
            ),
            clusterClaim:
              challenge.kind === 'cluster'
                ? (this.clusterById(loaded, challenge.clusterId)?.cluster
                    .claim ?? challenge.label)
                : null,
          };
        }
      }
    }
    if (this.state.phase === 'cluster_challenge') {
      if (this.state.clusterId) {
        const found = this.clusterById(loaded, this.state.clusterId);
        if (!found) return null;
        const challenge: CompanionChallengeTarget = {
          kind: 'cluster',
          clusterId: found.cluster.clusterId,
          objectId: null,
          label: found.cluster.claim,
        };
        return {
          challenge,
          coverage: coverageForChallenge(
            this.db,
            this.book.id,
            loaded,
            challenge,
          ),
          clusterClaim: found.cluster.claim,
        };
      }
      const all = this.allMessages();
      let orphanObjectId: string | null = null;
      let orphanLabel = '';
      for (let index = all.length - 1; index >= 0; index--) {
        const message = all[index]!;
        if (
          message.role === 'assistant' &&
          message.kind === 'challenge' &&
          message.payload?.challenge?.kind === 'orphan' &&
          message.snapshot?.chapterId === loaded.chapter.id &&
          message.payload.challenge.objectId
        ) {
          orphanObjectId = message.payload.challenge.objectId;
          orphanLabel = message.payload.challenge.label;
          break;
        }
      }
      if (!orphanObjectId) {
        const index = Math.max(0, this.orphanChallengedCount(loaded) - 1);
        const orphan = loaded.plan.orphanChallenges[index];
        if (!orphan) return null;
        orphanObjectId = orphan.objectId;
        orphanLabel = orphan.statement;
      }
      const challenge: CompanionChallengeTarget = {
        kind: 'orphan',
        clusterId: null,
        objectId: orphanObjectId,
        label: orphanLabel,
      };
      return {
        challenge,
        coverage: coverageForChallenge(
          this.db,
          this.book.id,
          loaded,
          challenge,
        ),
        clusterClaim: null,
      };
    }
    if (
      this.state.phase === 'chapter_closing' &&
      this.closingStageFor(loaded) === 'rescue'
    ) {
      const all = this.allMessages();
      for (let index = all.length - 1; index >= 0; index--) {
        const message = all[index]!;
        if (
          message.role === 'assistant' &&
          message.kind === 'challenge' &&
          message.payload?.challenge?.kind === 'rescue' &&
          message.snapshot?.chapterId === loaded.chapter.id
        ) {
          const challenge = message.payload.challenge;
          return {
            challenge,
            coverage: coverageForChallenge(
              this.db,
              this.book.id,
              loaded,
              challenge,
            ),
            clusterClaim: null,
          };
        }
      }
    }
    return null;
  }

  private hintTraceFor(challenge: CompanionChallengeTarget) {
    const scopeId =
      challenge.kind === 'cluster'
        ? challenge.clusterId
        : challenge.kind === 'orphan'
          ? challenge.objectId
          : null;
    const trace: Array<{ level: string; text: string; at: string }> = [];
    for (const message of this.allMessages()) {
      const hint = message.payload?.hint;
      if (
        message.role !== 'assistant' ||
        message.kind !== 'hint' ||
        !hint ||
        message.snapshot?.chapterId !== this.state.chapterId
      )
        continue;
      if (
        challenge.kind === 'rescue'
          ? message.snapshot?.phase !== 'chapter_closing'
          : message.snapshot?.clusterId !== scopeId
      )
        continue;
      trace.push({
        level: hint.level,
        text: message.content,
        at: this.timing.nowIso,
      });
    }
    return trace;
  }

  async requestHint(loaded: LoadedChapter): Promise<void> {
    const active = this.activeChallenge();
    if (!active || active.coverage.length === 0)
      sessionError(409, '当前不在可提示的过招阶段。');
    const currentLevel = this.state.activeHintLevel;
    const next = nextHintLevel(currentLevel);
    if (!next) sessionError(409, '当前没有更多提示了。');
    const step = nextHintStep(currentLevel);
    const phase = this.state.phase;
    const sourceText = sourceTextForChallenge(
      this.db,
      this.book.id,
      loaded,
      active.challenge,
      active.coverage,
    );
    this.state = { ...this.state, activeHintLevel: next };
    const result = await this.callCoach(phase, {
      challengeTarget: active.challenge,
      hintRequest: true,
      hintStep: step,
      hintTotal: 4,
      challengeSourceText: sourceText,
      canonicalTerms: canonicalTermsForChallenge(
        active.coverage,
        active.clusterClaim,
      ),
      coverageObjects: active.coverage.map((object) => ({
        objectId: object.objectId,
        statement: object.statement,
      })),
      ...(phase === 'chapter_closing' ? { closingStage: 'rescue' } : {}),
    });
    const payload: CompanionMessageStructuredPayload = {
      hint: { level: next, step, total: 4 },
    };
    if (next === 'full_answer') {
      const cluster = this.clusterById(
        loaded,
        active.challenge.kind === 'cluster' ? active.challenge.clusterId : null,
      );
      const anchors: QuoteAnchor[] = [
        ...(cluster?.cluster.anchors ?? []),
        ...active.coverage.flatMap((object) => object.anchors),
      ];
      const cards = buildVerifiedJumpCards(
        this.db,
        this.book.id,
        this.book.title,
        loaded,
        anchors,
      );
      this.pushAssistantMessage(
        'hint',
        result.text,
        cards.length > 0 ? { ...payload, jumpCards: cards } : payload,
        result.thought,
        result.modelMeta,
      );
      this.state = { ...this.state, activeHintLevel: 'none' };
      if (phase === 'cluster_challenge') {
        await this.advanceAfterChallenge(loaded);
      } else {
        await this.enterIfThenClosing(loaded);
      }
      this.publishCursor();
      return;
    }
    this.pushAssistantMessage(
      'hint',
      result.text,
      payload,
      result.thought,
      result.modelMeta,
    );
    this.publishCursor();
  }

  private chunkEmitText(text: string) {
    const chars = Array.from(text);
    const size = 24;
    for (let index = 0; index < chars.length; index += size) {
      this.emitEvent({
        type: 'text_delta',
        text: chars.slice(index, index + size).join(''),
      });
    }
  }

  async gradeChallengeAnswer(
    loaded: LoadedChapter,
    answerText: string,
  ): Promise<void> {
    const active = this.activeChallenge();
    if (!active || active.coverage.length === 0)
      sessionError(409, '当前论点没有可评判的知识点。');
    const sourceText = sourceTextForChallenge(
      this.db,
      this.book.id,
      loaded,
      active.challenge,
      active.coverage,
    );
    const hintLevel = this.state.activeHintLevel;
    const modelRequestId = `${this.options.requestIdSeed}#g${this.gradeCounter++}`;
    const gradeResult = await invokeCompanionGrade({
      runtime: this.runtime,
      book: this.book,
      modelId: this.options.modelId,
      reasoningLevel: this.options.reasoningLevel,
      requestId: modelRequestId,
      ...(this.options.signal ? { signal: this.options.signal } : {}),
      input: {
        qaLanguage: this.book.qa_language,
        scenario:
          active.challenge.kind === 'rescue'
            ? 'rescue_recall'
            : 'cluster_challenge',
        isChapterClosingIfThen: false,
        challengeTarget: active.challenge,
        clusterClaim: active.clusterClaim,
        coverageObjects: active.coverage.map((object) => ({
          objectId: object.objectId,
          statement: object.statement,
        })),
        canonicalTerms: canonicalTermsForChallenge(
          active.coverage,
          active.clusterClaim,
        ),
        unitSourceText: sourceText,
        answerText,
        hintLevel,
        recentMessages: this.recentMessagesPayload(),
      },
      coverageObjectIds: active.coverage.map((object) => object.objectId),
    });
    this.throwIfAborted();
    const graded = gradeCompanionAnswer({
      db: this.db,
      bookId: this.book.id,
      coverage: active.coverage,
      unitSourceText: sourceText,
      answerText,
      hintLevel,
      grade: gradeResult.value,
    });
    if (hasFullAnswerNullRating(graded, hintLevel)) {
      this.chunkEmitText(graded.overallFeedback);
      this.pushAssistantMessage(
        'coach_turn',
        graded.overallFeedback,
        null,
        gradeResult.thought,
        gradeResult.modelMeta,
      );
      this.state = { ...this.state, activeHintLevel: 'none' };
      if (active.challenge.kind === 'rescue') {
        await this.enterIfThenClosing(loaded);
      } else {
        await this.advanceAfterChallenge(loaded);
      }
      this.publishCursor();
      return;
    }
    const eventId = newCompanionId();
    const coverageIds = active.coverage.map((object) => object.objectId);
    const scopeKey = scopeKeyForChallenge(
      active.challenge,
      this.state.chapterId,
    );
    const questionSnapshot = {
      questionType:
        active.challenge.kind === 'cluster'
          ? 'cluster_checkpoint'
          : 'single_checkpoint',
      stem: active.challenge.label,
      answerPoints: active.coverage.map((object) => ({
        objectId: object.objectId,
        text: object.statement,
      })),
      coverageObjectIds: coverageIds,
      evidenceAnchors: active.coverage
        .flatMap((object) => object.anchors)
        .slice(0, 3),
    };
    const wholeSuggestedRating = graded.wholeSuggestedRating;
    if (wholeSuggestedRating === null)
      sessionError(409, '当前状态不可写入判定。');
    const baselines = confirmedChain(this.db, {
      bookId: this.book.id,
      eventType: 'checkpoint',
      chapterId: this.state.chapterId ?? undefined,
      questionId: scopeKey,
    })?.baselines;
    const scheduler = createFsrsWriteService(this.db);
    const { results, previewDueByObjectId } = scheduler.previewAdjustments({
      bookId: this.book.id,
      localDay: this.timing.localDay,
      nowIso: this.timing.nowIso,
      targetRetention: this.timing.targetRetention,
      points: graded.pointJudgments.map((point) => ({
        objectId: point.objectId,
        verdict: point.verdict,
        suggestedRating: point.suggestedRating,
        adjustmentAction: 'accept',
      })),
      ...(baselines ? { baselines } : {}),
    });
    const verdict: PendingCheckpointVerdict = {
      eventId,
      modelUsed: gradeResult.modelMeta.modelUsed,
      providerName: gradeResult.modelMeta.providerName,
      reasoningLevel: gradeResult.modelMeta.reasoningLevel,
      thought: gradeResult.thought,
      wholeSuggestedRating,
      overallFeedback: graded.overallFeedback,
      pointJudgments: graded.pointJudgments,
      previewDueByObjectId,
      previewResults: results,
    };
    const answerMode: 'free_text' | 'coach_guided' =
      effectiveTrackMode(this.state) === 'coach_explain'
        ? 'coach_guided'
        : 'free_text';
    if (this.state.phase === 'cluster_confirm') {
      const previousId =
        this.state.pendingConfirmEventId ??
        this.thread.pending_confirm_event_id;
      if (previousId) this.supersededPendingEventId = previousId;
    }
    this.pendingDraftEvent = {
      eventId,
      verdict,
      answerMode,
      hintLevel,
      hintTrace: this.hintTraceFor(active.challenge),
      coverageObjectIds: coverageIds,
      clusterId:
        active.challenge.kind === 'cluster' ? active.challenge.clusterId : null,
      scopeKey,
      questionSnapshot,
      answerText,
    };
    this.chunkEmitText(graded.overallFeedback);
    this.pushAssistantMessage(
      'coach_turn',
      graded.overallFeedback,
      null,
      gradeResult.thought,
      gradeResult.modelMeta,
    );
    this.pushAssistantMessage(
      'confirm_card',
      '这一论点的判定已经准备好，确认后会记入回顾。',
      {
        confirmCard: {
          eventId,
          challenge: active.challenge,
          points: graded.pointJudgments.map((point) => ({
            objectId: point.objectId,
            statement: point.statement,
            verdict: point.verdict,
            suggestedRating: point.suggestedRating,
          })),
          confirmed: null,
        },
      },
      null,
      null,
      eventId,
    );
    this.state = {
      ...this.state,
      phase: 'cluster_confirm',
      pendingConfirmEventId: eventId,
    };
    this.publishCursor();
  }

  private async advanceByChallenge(
    loaded: LoadedChapter,
    challenge: CompanionChallengeTarget,
  ): Promise<void> {
    this.state = {
      ...this.state,
      pendingConfirmEventId: null,
      activeHintLevel: 'none',
    };
    if (challenge.kind === 'cluster') {
      const found = this.clusterById(loaded, challenge.clusterId);
      if (!found) {
        await this.enterChapterClosing(loaded);
        return;
      }
      await this.advanceAfterCluster(loaded, found.index);
      return;
    }
    if (challenge.kind === 'orphan') {
      await this.advanceAfterChallenge(loaded);
      return;
    }
    await this.enterIfThenClosing(loaded);
  }

  async skipConfirm(loaded: LoadedChapter): Promise<void> {
    const active = this.activeChallenge();
    const pendingId =
      this.state.pendingConfirmEventId ?? this.thread.pending_confirm_event_id;
    if (pendingId) this.discardedPendingEventId = pendingId;
    if (!active) {
      this.state = {
        ...this.state,
        pendingConfirmEventId: null,
        activeHintLevel: 'none',
      };
      await this.advanceAfterChallenge(loaded);
      return;
    }
    await this.advanceByChallenge(loaded, active.challenge);
    this.publishCursor();
  }

  /**
   * Oral / quick escape hatch: briefly reveal the mechanism and move on with
   * zero confirm card, zero confirmed learning event, and zero FSRS writes.
   */
  async escapeChallengeReveal(loaded: LoadedChapter): Promise<void> {
    const active = this.activeChallenge();
    const pendingId =
      this.state.pendingConfirmEventId ?? this.thread.pending_confirm_event_id;
    if (pendingId) this.discardedPendingEventId = pendingId;
    if (!active || active.coverage.length === 0) {
      this.state = {
        ...this.state,
        pendingConfirmEventId: null,
        activeHintLevel: 'none',
      };
      if (active) await this.advanceByChallenge(loaded, active.challenge);
      else await this.advanceAfterChallenge(loaded);
      this.publishCursor();
      return;
    }
    if (active.challenge.kind === 'rescue') {
      await this.skipRescue(loaded);
      return;
    }
    const sourceText = sourceTextForChallenge(
      this.db,
      this.book.id,
      loaded,
      active.challenge,
      active.coverage,
    );
    const promptPhase =
      this.state.phase === 'cluster_confirm'
        ? 'cluster_challenge'
        : this.state.phase;
    const result = await this.callCoach(promptPhase, {
      escapeReveal: true,
      hintLevel: 'full_answer',
      challengeTarget: active.challenge,
      challengeSourceText: sourceText,
      canonicalTerms: canonicalTermsForChallenge(
        active.coverage,
        active.clusterClaim,
      ),
      coverageObjects: active.coverage.map((object) => ({
        objectId: object.objectId,
        statement: object.statement,
      })),
    });
    const cluster =
      active.challenge.kind === 'cluster'
        ? (this.clusterById(loaded, active.challenge.clusterId)?.cluster ??
          null)
        : null;
    const cards = buildCoachExplainJumpCards({
      db: this.db,
      bookId: this.book.id,
      bookTitle: this.book.title,
      loaded,
      cluster,
      beat: null,
      challenge: active.challenge,
    });
    this.emitJumpCards(cards);
    this.pushAssistantMessage(
      'coach_turn',
      result.text,
      cards.length > 0 ? { jumpCards: cards } : null,
      result.thought,
      result.modelMeta,
    );
    this.state = {
      ...this.state,
      pendingConfirmEventId: null,
      activeHintLevel: 'none',
    };
    await this.advanceByChallenge(loaded, active.challenge);
    this.publishCursor();
  }

  async skipRescue(loaded: LoadedChapter): Promise<void> {
    this.state = {
      ...this.state,
      pendingConfirmEventId: null,
      activeHintLevel: 'none',
    };
    await this.enterIfThenClosing(loaded);
  }

  async enterAfterConfirm(
    loaded: LoadedChapter,
    challenge: CompanionChallengeTarget,
  ): Promise<void> {
    await this.advanceByChallenge(loaded, challenge);
  }

  async finishChapterWithoutTakeaway(loaded: LoadedChapter): Promise<void> {
    const next = nextActiveChapter(this.db, this.book.id, loaded.chapter);
    this.state = {
      ...this.state,
      phase: 'chapter_done',
      clusterId: null,
      unitId: null,
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    this.publishCursor();
    this.pushAssistantMessage(
      'transition',
      '这一章已经收束了。你可以在这条对话里继续下一章，或新开一条对话读下一章。',
      {
        chapterContinuation: {
          nextChapterId: next?.id ?? null,
          nextChapterTitle: next?.title ?? null,
          isLastChapter: next === null,
        },
        closingStage: 'done',
      },
      null,
      null,
    );
    await this.generateMilestoneDigestFor(loaded);
  }

  async handleIfThenReply(loaded: LoadedChapter, text: string): Promise<void> {
    const next = nextActiveChapter(this.db, this.book.id, loaded.chapter);
    const continuation = {
      nextChapterId: next?.id ?? null,
      nextChapterTitle: next?.title ?? null,
      isLastChapter: next === null,
    };
    const source = chapterTakeawaySource(loaded);
    const requestId = `${this.options.requestIdSeed}#i${this.gradeCounter++}`;
    let feedback = '';
    let thought: string | null = null;
    let modelMeta: CompanionModelMeta | null = null;
    let extracted: { readonly title: string; readonly body: string } | null =
      null;
    try {
      const result = await invokeCompanionGrade({
        runtime: this.runtime,
        book: this.book,
        modelId: this.options.modelId,
        reasoningLevel: this.options.reasoningLevel,
        requestId,
        ...(this.options.signal ? { signal: this.options.signal } : {}),
        input: {
          qaLanguage: this.book.qa_language,
          scenario: 'chapter_closing_if_then',
          closingStage: 'if_then',
          isChapterClosingIfThen: true,
          coverageObjects: [],
          canonicalTerms: [],
          unitSourceText: '',
          answerText: text,
          hintLevel: 'none',
          recentMessages: this.recentMessagesPayload(),
        },
        coverageObjectIds: [],
      });
      feedback = result.value.feedback;
      extracted = result.value.extractedIfThen;
      thought = result.thought;
      modelMeta = result.modelMeta;
    } catch (error) {
      if (
        this.options.signal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      )
        throw error;
      // Fall back to the deterministic If-Then parser when the model output is
      // unavailable or malformed; the takeaway itself stays grounded in text.
    }
    this.throwIfAborted();
    const chosen = extracted ?? extractIfThenFallback(text);
    if (!chosen) {
      this.pushAssistantMessage(
        'coach_turn',
        feedback.trim() ||
          '可以用「如果……，我就……」这样的句式说说你准备把这章用到什么场景里，或者点「跳过这一步」继续。',
        { closingStage: 'if_then' },
        thought,
        modelMeta,
      );
      return;
    }
    const title = chosen.title.trim() || '个人行动触发器';
    const body = chosen.body.trim() || text.trim();
    this.takeaways.push({
      id: newCompanionId(),
      chapterId: loaded.chapter.id,
      clusterId: null,
      objectIds: source.objectIds,
      anchorPage: source.anchorPage,
      title,
      body,
      answerText: text,
      answerMode:
        effectiveTrackMode(this.state) === 'coach_explain'
          ? 'coach_guided'
          : 'free_text',
    });
    this.state = {
      ...this.state,
      phase: 'chapter_done',
      activeHintLevel: 'none',
      pendingConfirmEventId: null,
    };
    this.publishCursor();
    this.pushAssistantMessage(
      'closing',
      feedback.trim() || `记下了：${body}`,
      {
        chapterContinuation: continuation,
        closingStage: 'done',
        takeaway: {
          kind: 'if_then',
          title,
          body,
          anchorPage: source.anchorPage,
        },
      },
      thought,
      modelMeta,
    );
    await this.generateMilestoneDigestFor(loaded);
  }

  async handleChapterClosingReply(
    loaded: LoadedChapter,
    effectiveAction: CompanionTurnAction,
    text: string,
  ): Promise<void> {
    const stage = this.closingStageFor(loaded);
    if (effectiveAction === 'request_hint') {
      if (stage !== 'rescue') sessionError(409, '当前阶段不能请求提示。');
      await this.requestHint(loaded);
      return;
    }
    if (stage === 'rescue') {
      if (effectiveAction === 'skip' || effectiveAction === 'escape_reveal') {
        await this.skipRescue(loaded);
        return;
      }
      if (effectiveAction === 'message') {
        await this.gradeChallengeAnswer(loaded, text);
        return;
      }
      sessionError(409, '当前阶段不支持此操作。');
    }
    if (effectiveAction === 'skip' || effectiveAction === 'escape_reveal') {
      await this.finishChapterWithoutTakeaway(loaded);
      return;
    }
    if (effectiveAction === 'message') {
      if (looksLikeIfThenSkip(text)) {
        await this.finishChapterWithoutTakeaway(loaded);
        return;
      }
      await this.handleIfThenReply(loaded, text);
      return;
    }
    sessionError(409, '当前阶段不支持此操作。');
  }

  effectiveHintAction(
    action: CompanionTurnAction,
    text: string,
  ): CompanionTurnAction {
    if (action !== 'message') return action;
    const loaded = this.loadedFor();
    if (!loaded) return action;
    if (this.state.phase === 'cluster_challenge' && looksLikeHintRequest(text))
      return 'request_hint';
    if (
      this.state.phase === 'chapter_closing' &&
      this.closingStageFor(loaded) === 'rescue' &&
      looksLikeHintRequest(text)
    )
      return 'request_hint';
    return action;
  }
}

export function markConfirmCardsSupersededInTx(
  db: PrepRuntime['db'],
  threadId: string,
  eventId: string,
) {
  const rows = db
    .prepare(
      `SELECT id, structured_payload_json FROM companion_messages
       WHERE thread_id=? AND kind='confirm_card' AND learning_event_id=?`,
    )
    .all(threadId, eventId) as Array<{
    id: string;
    structured_payload_json: string | null;
  }>;
  for (const row of rows) {
    const payload = parseJson<Record<string, unknown> | null>(
      row.structured_payload_json,
      null,
    );
    if (!payload || typeof payload !== 'object') continue;
    const confirmCard = payload.confirmCard;
    if (!confirmCard || typeof confirmCard !== 'object') continue;
    db.prepare(
      'UPDATE companion_messages SET structured_payload_json=? WHERE id=?',
    ).run(
      JSON.stringify({
        ...payload,
        confirmCard: {
          ...(confirmCard as Record<string, unknown>),
          superseded: true,
        },
      }),
      row.id,
    );
  }
}

export async function executeTurn(
  runtime: PrepRuntime,
  book: BookRow,
  thread: ThreadRow,
  input: NormalizedTurnInput,
  fingerprint: string,
  signal: AbortSignal,
  onEvent: ((event: CompanionStreamEvent) => void) | undefined,
  emitCursor: (cursor: CompanionCursor) => void,
  deps: { readonly retrieval?: HybridRetrievalService } = {},
): Promise<TurnResult> {
  const { db, clock } = runtime;
  const bookId = book.id;
  const threadId = thread.id;
  const now = clock.toIsoString();
  const loadPlan = createPlanLoader(db, bookId);
  const existingRows = listMessageRows(db, threadId);
  const existingMessages = existingRows.map(toMessage);
  const emit = (event: CompanionStreamEvent) => {
    if (signal.aborted) return;
    onEvent?.(event);
  };
  const explicitInterjection =
    input.action === 'interjection' ||
    input.selectionQuote !== null ||
    input.noteId !== null;
  const oralMainlineCommand =
    input.action === 'message' &&
    (detectIntensityCommand(input.text) !== null ||
      looksLikeEscapeReveal(input.text) ||
      detectJumpInIntent(input.text).matched);
  const interjection =
    explicitInterjection ||
    (input.action === 'message' &&
      !oralMainlineCommand &&
      looksLikeInterjection(input.text, thread.cursor_phase));
  if (interjection) {
    return executeInterjectionTurn(
      runtime,
      book,
      thread,
      {
        requestId: input.requestId,
        action: input.action,
        text: input.text,
        selectionQuote: input.selectionQuote,
        noteId: input.noteId,
        modelId: input.modelId,
        reasoningLevel: input.reasoningLevel,
      },
      fingerprint,
      signal,
      emit,
      deps,
    );
  }
  const engine = new CompanionFlowEngine({
    runtime,
    book,
    thread,
    state: stateFromThread(thread),
    existingRows,
    existingMessages,
    requestIdSeed: input.requestId,
    modelId: input.modelId,
    reasoningLevel: input.reasoningLevel,
    signal,
    onDelta: (event) => {
      if (!signal.aborted) onEvent?.(event);
    },
    onCursor: (cursor) => {
      if (!signal.aborted) emitCursor(cursor);
    },
    fingerprint,
    readerMessage: input.text || null,
    currentPhysicalPage: input.currentPhysicalPage,
  });
  const throwIfAborted = () => {
    if (!signal.aborted) return;
    throw signal.reason ?? new DOMException('Canceled.', 'AbortError');
  };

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

  // Validate action availability before mutating anything.
  const currentLoaded = engine.loadedFor();
  const intensityCommand =
    !isJumpTurn && input.action === 'message'
      ? detectIntensityCommand(input.text)
      : null;
  const effectiveAction = (() => {
    if (isJumpTurn) return input.action;
    let action = engine.effectiveHintAction(input.action, input.text);
    if (
      !intensityCommand &&
      action === 'message' &&
      looksLikeEscapeReveal(input.text) &&
      engine.canEscapeReveal(currentLoaded)
    )
      action = 'escape_reveal';
    return action;
  })();
  if (
    effectiveAction === 'select_stance' &&
    engine.state.phase !== 'chapter_opening'
  )
    sessionError(409, '当前不在章节开场，不能选择立场。');
  if (effectiveAction === 'continue_next_chapter') {
    if (
      engine.state.phase !== 'chapter_done' &&
      engine.state.phase !== 'chapter_closing'
    )
      sessionError(409, '当前阶段不能继续下一章。');
  }
  if (effectiveAction === 'start_chapter' && !input.chapterId)
    sessionError(400, 'start_chapter 需要 chapterId。');
  if (effectiveAction === 'temp_coach_explain' && !engine.canTempCoachExplain())
    sessionError(409, '当前阶段不能切换为直接讲。');
  if (
    effectiveAction === 'escape_reveal' &&
    !engine.canEscapeReveal(currentLoaded)
  )
    sessionError(409, '当前阶段不能直接揭底。');
  if (
    effectiveAction === 'read_done' &&
    !['beat_predict', 'beat_reading', 'beat_debrief', 'jump_in_intro'].includes(
      engine.state.phase,
    )
  )
    sessionError(409, '当前阶段没有可提交的阅读完成。');

  const userContent = (() => {
    if (isJumpTurn) {
      if (input.text) return input.text;
      return resolvedJumpPage !== null
        ? `从当前这页开始伴读（第 ${resolvedJumpPage} 页）`
        : '从当前这页开始伴读';
    }
    switch (effectiveAction) {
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
      case 'temp_coach_explain':
        return '这段你直接讲';
      case 'escape_reveal':
        return input.text || '直接揭底，不用考我';
      case 'continue_next_chapter':
        return '在这条对话里继续下一章';
      case 'start_chapter':
        return input.text || '开始这一章';
      case 'request_hint':
        return input.text || '提示一下';
      case 'interjection':
        return input.text;
      case 'jump_to_page':
        return input.text || '从当前这页开始伴读';
      case 'message':
        return input.text;
    }
  })();
  const userPayload: CompanionMessageStructuredPayload = {
    action: effectiveAction,
    ...(input.stanceKey ? { stanceKey: input.stanceKey } : {}),
    ...(isJumpTurn && resolvedJumpPage !== null
      ? { physicalPage: resolvedJumpPage }
      : {}),
  };
  engine.pushUserMessage(userContent, userPayload);

  if (isJumpTurn) {
    await engine.runJumpTurn(resolvedJumpPage);
  } else if (intensityCommand) {
    engine.applyIntensityCommand(intensityCommand);
    if (intensityCommand === 'light' && currentLoaded)
      await engine.applyLightModeEntry(currentLoaded);
  } else if (effectiveAction === 'temp_coach_explain') {
    const loaded = currentLoaded;
    const position = beatPosition(loaded, engine.state);
    if (!loaded || !position) sessionError(409, '当前阅读拍已失效。');
    await engine.tempCoachExplain(loaded, position);
  } else if (effectiveAction === 'start_chapter') {
    const chapter = checkChapterExists(db, bookId, input.chapterId!);
    await engine.switchChapterTo(
      chapter,
      `（已把这条对话切到《${chapter.title}》。）`,
    );
  } else if (effectiveAction === 'continue_next_chapter') {
    const currentChapter = currentLoaded?.chapter ?? null;
    const next = nextActiveChapter(db, bookId, currentChapter);
    if (!next) {
      if (engine.state.phase === 'chapter_closing') {
        engine.state = { ...engine.state, phase: 'chapter_done' };
        engine.publishCursor();
        if (currentLoaded)
          await engine.generateMilestoneDigestFor(currentLoaded);
      }
      engine.pushAssistantMessage(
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
      if (engine.state.phase === 'chapter_closing' && currentLoaded)
        await engine.generateMilestoneDigestFor(currentLoaded);
      await engine.switchChapterTo(
        next,
        `（我们继续读下一章《${next.title}》。）`,
      );
    }
  } else if (engine.state.phase === 'jump_in_intro') {
    const loaded = currentLoaded;
    const position = beatPosition(loaded, engine.state);
    if (!loaded || !position) sessionError(409, '当前空降位置已失效。');
    if (effectiveAction === 'skip') {
      if (engine.isCoachExplainTrack()) {
        await engine.enterBeat(loaded, position.beat, position.clusterPosition);
      } else {
        engine.enterBeatReading(
          loaded,
          position.beat,
          position.clusterPosition,
        );
      }
    } else if (
      effectiveAction === 'message' ||
      effectiveAction === 'read_done'
    ) {
      await engine.enterBeat(loaded, position.beat, position.clusterPosition);
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }
  } else if (engine.state.phase === 'chapter_opening') {
    const loaded = currentLoaded;
    if (!loaded || !hasPlayableContent(loaded)) {
      engine.state = { ...engine.state, phase: 'chapter_done' };
      engine.publishCursor();
      const next = nextActiveChapter(db, bookId, loaded?.chapter ?? null);
      engine.pushAssistantMessage(
        'transition',
        '这一章暂时还没有可供伴读的备课内容或正文段落，你可以先完成本章备课，或切换到其他章节再开始。',
        {
          honestNotice: '当前章尚未备课，或正文暂时为空。',
          chapterContinuation: {
            nextChapterId: next?.id ?? null,
            nextChapterTitle: next?.title ?? null,
            isLastChapter: next === null,
          },
        },
        null,
        null,
      );
    } else {
      const started = await engine.startFirstItem(loaded);
      if (!started) await engine.enterChapterClosing(loaded);
    }
  } else if (engine.state.phase === 'beat_predict') {
    const loaded = currentLoaded;
    const position = beatPosition(loaded, engine.state);
    if (!loaded || !position) sessionError(409, '当前阅读拍已失效。');
    if (
      effectiveAction === 'skip' ||
      effectiveAction === 'read_done' ||
      effectiveAction === 'message'
    ) {
      if (engine.isCoachExplainTrack()) {
        await engine.enterCoachExplainReveal(
          loaded,
          position.beat,
          position.clusterPosition,
          !shouldSkipBeatPrediction(engine.state.intensity),
        );
      } else {
        engine.enterBeatReading(
          loaded,
          position.beat,
          position.clusterPosition,
        );
      }
    } else if (effectiveAction === 'select_stance') {
      sessionError(409, '当前不在章节开场，不能选择立场。');
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }
  } else if (engine.state.phase === 'beat_reading') {
    const loaded = currentLoaded;
    const position = beatPosition(loaded, engine.state);
    if (!loaded || !position) sessionError(409, '当前阅读拍已失效。');
    if (effectiveAction === 'read_done' || effectiveAction === 'message') {
      await engine.finishBeat(loaded, position, false);
    } else if (effectiveAction === 'skip') {
      await engine.finishBeat(loaded, position, true);
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }
  } else if (engine.state.phase === 'beat_debrief') {
    const loaded = currentLoaded;
    if (!loaded) sessionError(409, '当前章节已失效。');
    if (
      effectiveAction === 'read_done' ||
      effectiveAction === 'skip' ||
      effectiveAction === 'message'
    ) {
      await engine.continueAfterCoachExplain(loaded);
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }
  } else if (engine.state.phase === 'cluster_challenge') {
    const loaded = currentLoaded;
    if (!loaded) sessionError(409, '当前章节已失效。');
    if (effectiveAction === 'skip') {
      await engine.advanceAfterChallenge(loaded);
    } else if (effectiveAction === 'escape_reveal') {
      await engine.escapeChallengeReveal(loaded);
    } else if (effectiveAction === 'request_hint') {
      await engine.requestHint(loaded);
    } else if (effectiveAction === 'message') {
      await engine.gradeChallengeAnswer(loaded, input.text);
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }
  } else if (engine.state.phase === 'cluster_confirm') {
    const loaded = currentLoaded;
    if (!loaded) sessionError(409, '当前章节已失效。');
    if (effectiveAction === 'message') {
      await engine.gradeChallengeAnswer(loaded, input.text);
    } else if (effectiveAction === 'skip') {
      await engine.skipConfirm(loaded);
    } else if (effectiveAction === 'escape_reveal') {
      await engine.escapeChallengeReveal(loaded);
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }
  } else if (engine.state.phase === 'chapter_closing') {
    const loaded = currentLoaded;
    if (!loaded) sessionError(409, '当前章节已失效。');
    await engine.handleChapterClosingReply(loaded, effectiveAction, input.text);
  } else if (engine.state.phase === 'chapter_done') {
    const loaded = currentLoaded;
    const next = nextActiveChapter(db, bookId, loaded?.chapter ?? null);
    if (effectiveAction === 'message' || effectiveAction === 'skip') {
      engine.pushAssistantMessage(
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
    } else if (effectiveAction === 'read_done') {
      sessionError(409, '当前阶段没有可提交的阅读完成。');
    } else if (effectiveAction === 'request_hint') {
      sessionError(409, '当前阶段不能请求提示。');
    } else if (effectiveAction === 'select_stance') {
      sessionError(409, '当前不在章节开场，不能选择立场。');
    }
  } else {
    sessionError(409, '当前阶段不支持此操作。');
  }

  throwIfAborted();

  const pendingDraftEvent = engine.pendingDraftEvent;
  const supersededId = engine.supersededPendingEventId;
  const discardedId = engine.discardedPendingEventId;
  const takeaways = engine.takeaways;
  const stateToSave = engine.state;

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
      fresh.active_hint_level !== thread.active_hint_level ||
      fresh.pending_confirm_event_id !== thread.pending_confirm_event_id
    )
      sessionError(409, '伴读游标在生成过程中发生变化，请重试。');
    if (supersededId && pendingDraftEvent) {
      db.prepare(
        `UPDATE learning_events SET pending_draft_json=NULL, superseded_by=?
         WHERE id=? AND book_id=? AND event_type='checkpoint' AND confirmed_at IS NULL`,
      ).run(pendingDraftEvent.eventId, supersededId, bookId);
      markConfirmCardsSupersededInTx(db, threadId, supersededId);
    }
    if (discardedId) {
      db.prepare(
        `UPDATE learning_events SET pending_draft_json=NULL
         WHERE id=? AND book_id=? AND event_type='checkpoint' AND confirmed_at IS NULL`,
      ).run(discardedId, bookId);
      markConfirmCardsSupersededInTx(db, threadId, discardedId);
    }
    if (pendingDraftEvent) {
      db.prepare(
        `INSERT INTO learning_events (
           id, book_id, chapter_id, cluster_id, session_id, event_type,
           trigger_reason, object_ids_json, question_id, question_snapshot_json,
           question_version, answer_text, answer_mode, thought, hint_level,
           hint_trace_json, point_judgments_json, pending_draft_json,
           confirmed_at, model_suggested_rating, started_at, submitted_at,
           elapsed_ms, created_at, local_day, tz_offset
         ) VALUES (?,?,?,?,NULL,'checkpoint','cluster_end',?,?,?,1,?,?,?,?,?,'[]',?,NULL,?,?,?,0,?,?,?)`,
      ).run(
        pendingDraftEvent.eventId,
        bookId,
        stateToSave.chapterId,
        pendingDraftEvent.clusterId,
        JSON.stringify(pendingDraftEvent.coverageObjectIds),
        pendingDraftEvent.scopeKey,
        JSON.stringify(pendingDraftEvent.questionSnapshot),
        pendingDraftEvent.answerText,
        pendingDraftEvent.answerMode,
        pendingDraftEvent.verdict.thought ?? null,
        pendingDraftEvent.hintLevel,
        JSON.stringify(pendingDraftEvent.hintTrace),
        JSON.stringify(pendingDraftEvent.verdict),
        pendingDraftEvent.verdict.wholeSuggestedRating,
        engine.timing.nowIso,
        engine.timing.nowIso,
        engine.timing.nowIso,
        engine.timing.localDay,
        engine.timing.tzOffset,
      );
    }
    for (const draft of takeaways)
      insertTakeawayEventInTx(db, bookId, engine.timing, draft);
    const records: CompanionMessageRecord[] = [];
    let seq = maxMessageSeq(db, threadId);
    for (const draft of engine.drafts) {
      seq += 1;
      records.push(toMessage(insertMessageRow(db, threadId, seq, draft, now)));
    }
    saveThreadCursor(db, threadId, bookId, stateToSave, now);
    if (engine.milestoneDigestsJson !== thread.milestone_digests_json)
      saveThreadMilestones(
        db,
        threadId,
        bookId,
        engine.milestoneDigestsJson,
        now,
      );
    const finalRow = loadThreadRow(db, bookId, threadId);
    if (!finalRow) sessionError(404, 'Companion thread not found.');
    return { records, finalRow };
  });
  const pendingDraftLoader = createPendingConfirmDraftLoader(runtime);
  const finalState = stateFromThread(persisted.finalRow);
  const finalCursor = computeCursor(
    finalState,
    loadPlan(persisted.finalRow.cursor_chapter_id),
  );
  if (pendingDraftEvent) {
    const cardRecord = persisted.records.find(
      (record) =>
        record.kind === 'confirm_card' &&
        record.learningEventId === pendingDraftEvent.eventId,
    );
    if (cardRecord) {
      emit({
        type: 'confirm_card_ready',
        eventId: pendingDraftEvent.eventId,
        message: cardRecord,
        pendingConfirmDraft: pendingDraftLoader(persisted.finalRow),
      });
    }
  }
  emitCursor(finalCursor);
  return buildThreadResponse(
    db,
    bookId,
    threadId,
    persisted.records,
    loadPlan,
    pendingDraftLoader,
  );
}
