import type {
  BookQaLanguage,
  HintLevel,
  KnowledgeObjectStatus,
  PointAdjustmentAction,
  PointVerdict,
} from './cognitive-contracts.ts';
import type {
  CheckpointPointResult,
  CheckpointRating,
} from './cognitive-checkpoint-contracts.ts';
import type { PreReadingStanceKey } from './cognitive-session-contracts.ts';
import type { ApiErrorBody } from './contracts.ts';
import type { CognitiveArchetype } from './library-contracts.ts';
import type { ReasoningLevel } from './model-contracts.ts';
import type { QuoteAnchor } from './note-contracts.ts';
import type { JumpCard } from './reflective-contracts.ts';
import type { SynthesisScopeSummary } from './synthesis-contracts.ts';

export const COMPANION_API_ROUTES = {
  threads: '/v1/books/:bookId/companion/threads',
  thread: '/v1/books/:bookId/companion/threads/:threadId',
  turn: '/v1/books/:bookId/companion/threads/:threadId/turn',
  cancel: '/v1/books/:bookId/companion/threads/:threadId/cancel',
  confirm: '/v1/books/:bookId/companion/threads/:threadId/confirm',
  backtrack: '/v1/books/:bookId/companion/threads/:threadId/backtrack',
  overview: '/v1/books/:bookId/chapters/:chapterId/companion/overview',
} as const;

export const buildCompanionThreadsRoute = (bookId: string) =>
  COMPANION_API_ROUTES.threads.replace(':bookId', encodeURIComponent(bookId));

const companionThreadRoute =
  (action: 'thread' | 'turn' | 'cancel' | 'confirm' | 'backtrack') =>
  (bookId: string, threadId: string) =>
    COMPANION_API_ROUTES[action]
      .replace(':bookId', encodeURIComponent(bookId))
      .replace(':threadId', encodeURIComponent(threadId));

export const buildCompanionThreadRoute = companionThreadRoute('thread');
export const buildCompanionTurnRoute = companionThreadRoute('turn');
export const buildCompanionCancelRoute = companionThreadRoute('cancel');
export const buildCompanionConfirmRoute = companionThreadRoute('confirm');
export const buildCompanionBacktrackRoute = companionThreadRoute('backtrack');
export const buildCompanionOverviewRoute = (
  bookId: string,
  chapterId: string,
) =>
  COMPANION_API_ROUTES.overview
    .replace(':bookId', encodeURIComponent(bookId))
    .replace(':chapterId', encodeURIComponent(chapterId));

export type CompanionCursorPhase =
  | 'chapter_opening'
  | 'jump_in_intro'
  | 'beat_predict'
  | 'beat_reading'
  | 'beat_debrief'
  | 'cluster_challenge'
  | 'cluster_confirm'
  | 'chapter_closing'
  | 'chapter_done';

export const COMPANION_TRACK_MODES = ['read_guided', 'coach_explain'] as const;
export type CompanionTrackMode = (typeof COMPANION_TRACK_MODES)[number];

export const COMPANION_INTENSITIES = ['standard', 'light'] as const;
export type CompanionIntensity = (typeof COMPANION_INTENSITIES)[number];

export type CompanionMessageKind =
  | 'opening'
  | 'jump_in'
  | 'reading_task'
  | 'prediction'
  | 'debrief'
  | 'challenge'
  | 'hint'
  | 'interjection_q'
  | 'interjection_a'
  | 'confirm_card'
  | 'closing'
  | 'transition'
  | 'coach_turn';

export const COMPANION_TURN_ACTIONS = [
  'select_stance',
  'read_done',
  'skip',
  'temp_coach_explain',
  'escape_reveal',
  'continue_next_chapter',
  'start_chapter',
  'jump_to_page',
  'request_hint',
  'interjection',
  'message',
] as const;
export type CompanionTurnAction = (typeof COMPANION_TURN_ACTIONS)[number];

export type CompanionPrerequisiteState =
  'unlearned' | 'weak_or_fading' | 'mastered';

export interface CompanionPrerequisiteSummary {
  readonly kind: 'l2' | 'l1';
  readonly id: string;
  readonly label: string;
  readonly state: CompanionPrerequisiteState;
  readonly importance: number;
  readonly chapterId: string | null;
  readonly chapterTitle: string | null;
  readonly physicalPage: number | null;
  readonly relation: string;
  readonly marker: string | null;
  readonly masteryScore: number | null;
  readonly retrievability: number | null;
}

export interface CompanionJumpInTarget {
  readonly physicalPage: number;
  readonly chapterId: string;
  readonly chapterTitle: string;
  readonly clusterId: string | null;
  readonly clusterClaim: string | null;
  readonly clusterIndex: number | null;
  readonly clusterTotal: number;
  readonly unitId: string | null;
  readonly beatIndex: number | null;
  readonly beatTotal: number | null;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
}

export interface CompanionHonestRedirect {
  readonly chapterId: string | null;
  readonly chapterTitle: string | null;
  readonly physicalPage: number | null;
  readonly action: 'jump' | 'prepare';
}

export const COMPANION_STANCE_KEYS = ['A', 'B', 'C'] as const;
export type CompanionStanceKey = PreReadingStanceKey;

export interface CompanionCursor {
  readonly chapterId: string | null;
  readonly chapterTitle: string | null;
  readonly clusterId: string | null;
  readonly clusterIndex: number | null;
  readonly clusterTotal: number;
  readonly unitId: string | null;
  readonly beatIndex: number | null;
  readonly beatTotal: number | null;
  readonly phase: CompanionCursorPhase;
  readonly trackMode: CompanionTrackMode;
  readonly tempTrackOverride: 'coach_explain' | null;
  readonly intensity: CompanionIntensity;
  readonly activeHintLevel: HintLevel;
  readonly physicalPage: number | null;
}

export interface CompanionActiveBeatSpan {
  readonly startAnchor: QuoteAnchor;
  readonly endAnchor: QuoteAnchor;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly beatIndex: number;
  readonly beatTotal: number;
  readonly clusterIndex: number | null;
  readonly clusterTotal: number;
  readonly clusterId: string | null;
  readonly unitId: string | null;
}

export interface CompanionLessonContradictionMap {
  readonly coreQuestion: string;
  readonly targetMisconception: string;
}

export interface CompanionLessonPriorHook {
  readonly question: string;
  readonly options: readonly {
    readonly key: 'A' | 'B' | 'C';
    readonly label: string;
  }[];
}

export interface CompanionLessonDilemmaCase {
  readonly prompt: string;
  readonly anchor: QuoteAnchor;
}

export interface CompanionLessonUnitBeatGuide {
  readonly unitId: string;
  readonly focusHint: string;
  readonly anchor: QuoteAnchor;
}

export interface CompanionLessonCluster {
  readonly clusterId: string;
  readonly teaser: string;
  readonly dilemmaCase: CompanionLessonDilemmaCase | null;
  readonly commonMisconceptions: readonly string[];
  readonly boundaryStressTests: readonly string[];
  readonly unitBeatGuides: readonly CompanionLessonUnitBeatGuide[];
}

export interface CompanionLessonAsset {
  readonly lessonVersion: 1;
  readonly cognitiveArchetype: CognitiveArchetype;
  readonly qaLanguage: BookQaLanguage;
  readonly contradictionMap: CompanionLessonContradictionMap | null;
  readonly priorHook: CompanionLessonPriorHook | null;
  readonly orderedClusterIds: readonly string[];
  readonly clusters: Readonly<Record<string, CompanionLessonCluster>>;
}

interface CompanionContradictionMap {
  readonly coreQuestion: string;
  readonly targetMisconception: string;
}

interface CompanionArgumentTeaser {
  readonly clusterId: string;
  readonly claim: string;
  readonly physicalPage: number | null;
}

interface CompanionStanceOption {
  readonly key: CompanionStanceKey;
  readonly label: string;
}

interface CompanionStancePrompt {
  readonly question: string;
  readonly options: readonly CompanionStanceOption[];
  readonly skipLabel: string;
}

interface CompanionReadingTask {
  readonly startAnchor: QuoteAnchor;
  readonly endAnchor: QuoteAnchor;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly clusterIndex: number | null;
  readonly clusterTotal: number;
  readonly beatIndex: number;
  readonly beatTotal: number;
  readonly clusterId: string | null;
  readonly unitId: string | null;
}

interface CompanionChapterContinuation {
  readonly nextChapterId: string | null;
  readonly nextChapterTitle: string | null;
  readonly isLastChapter: boolean;
}

export interface CompanionChallengeTarget {
  readonly kind: 'cluster' | 'orphan' | 'rescue';
  readonly clusterId: string | null;
  readonly objectId: string | null;
  readonly objectIds?: readonly string[];
  readonly label: string;
}

export interface CompanionConfirmPointView {
  readonly objectId: string;
  readonly statement: string;
  readonly verdict: PointVerdict;
  readonly feedback: string;
  readonly suggestedRating: CheckpointRating;
  readonly evidenceAnchors: readonly QuoteAnchor[];
  readonly verbatimCopyDetected: boolean;
  readonly previews: Readonly<
    Record<PointAdjustmentAction, CheckpointPointResult>
  >;
}

export interface CompanionSelectionQuote {
  readonly content: string;
  readonly physicalPage: number;
  readonly anchor?: QuoteAnchor;
}

export interface CompanionPendingConfirmDraft {
  readonly eventId: string;
  readonly challenge: CompanionChallengeTarget;
  readonly overallFeedback: string;
  readonly hintLevel: HintLevel;
  readonly answerMode: string;
  readonly wholeSuggestedRating: CheckpointRating;
  readonly points: readonly CompanionConfirmPointView[];
  readonly createdAt: string;
  /** True when this argument already has a confirmed verdict in the shared chain. */
  readonly hasPriorConfirmed: boolean;
  /** Chinese explanation when an explicit update is blocked by newer reviews. */
  readonly updateBlockedReason: string | null;
}

interface CompanionConfirmCardPoint {
  readonly objectId: string;
  readonly statement: string;
  readonly verdict: PointVerdict;
  readonly suggestedRating: CheckpointRating;
}

export interface CompanionConfirmCardConfirmedDetail {
  readonly objectId: string;
  readonly statement: string;
  readonly verdict: PointVerdict;
  readonly finalRating: CheckpointRating | null;
  readonly adjustment: PointAdjustmentAction;
}

interface CompanionConfirmCardConfirmed {
  readonly confirmedAt: string;
  readonly results: readonly CheckpointPointResult[];
  readonly details: readonly CompanionConfirmCardConfirmedDetail[];
}

export interface CompanionConfirmCardPayload {
  readonly eventId: string;
  readonly challenge: CompanionChallengeTarget;
  readonly points: readonly CompanionConfirmCardPoint[];
  readonly confirmed?: CompanionConfirmCardConfirmed | null;
  readonly superseded?: boolean;
}

interface CompanionHintPayload {
  readonly level: Exclude<HintLevel, 'none'>;
  readonly step: 1 | 2 | 3 | 4;
  readonly total: 4;
}

interface CompanionTakeawayPayload {
  readonly kind: 'if_then';
  readonly title: string;
  readonly body: string;
  readonly anchorPage: number | null;
}

type CompanionClosingStage = 'rescue' | 'if_then' | 'done';

export interface CompanionMessageStructuredPayload {
  readonly contradictionMap?: CompanionContradictionMap;
  readonly argumentTeasers?: readonly CompanionArgumentTeaser[];
  readonly stancePrompt?: CompanionStancePrompt;
  readonly readingTask?: CompanionReadingTask;
  readonly chapterContinuation?: CompanionChapterContinuation;
  readonly challenge?: CompanionChallengeTarget;
  readonly jumpCards?: readonly JumpCard[];
  readonly action?: CompanionTurnAction;
  readonly stanceKey?: CompanionStanceKey;
  readonly honestNotice?: string;
  readonly physicalPage?: number;
  readonly jumpIn?: CompanionJumpInTarget;
  readonly prerequisites?: readonly CompanionPrerequisiteSummary[];
  readonly redirect?: CompanionHonestRedirect;
  readonly confirmCard?: CompanionConfirmCardPayload;
  readonly hint?: CompanionHintPayload;
  readonly closingStage?: CompanionClosingStage;
  readonly takeaway?: CompanionTakeawayPayload;
  readonly selectionQuote?: CompanionSelectionQuote;
  readonly noteId?: string;
}

export interface CompanionModelMeta {
  readonly modelUsed: string;
  readonly providerName: string;
  readonly reasoningLevel: ReasoningLevel | null;
}

export interface CompanionMessageRecord {
  readonly id: string;
  readonly threadId: string;
  readonly seq: number;
  readonly role: 'user' | 'assistant';
  readonly kind: CompanionMessageKind;
  readonly content: string;
  readonly thought: string | null;
  readonly structuredPayload: CompanionMessageStructuredPayload | null;
  readonly cursorSnapshot: CompanionCursor | null;
  readonly learningEventId: string | null;
  readonly requestId: string | null;
  readonly modelMeta: CompanionModelMeta | null;
  readonly createdAt: string;
}

export interface CompanionThreadSummary {
  readonly id: string;
  readonly bookId: string;
  readonly title: string;
  readonly parentThreadId: string | null;
  readonly forkedBeforeMessageId: string | null;
  readonly cursor: CompanionCursor;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CompanionThreadDetail {
  readonly thread: CompanionThreadSummary;
  readonly messages: readonly CompanionMessageRecord[];
  readonly cursor: CompanionCursor;
  readonly activeBeatSpan: CompanionActiveBeatSpan | null;
  readonly needsLessonUpgrade: boolean;
  readonly pendingConfirmDraft: CompanionPendingConfirmDraft | null;
}

export interface CompanionThreadResponse {
  readonly detail: CompanionThreadDetail;
}

export interface CompanionThreadsResponse {
  readonly threads: readonly CompanionThreadSummary[];
}

export interface CompanionCreateThreadRequest {
  readonly chapterId?: string;
  readonly physicalPage?: number;
  readonly title?: string;
  readonly trackMode?: CompanionTrackMode;
  readonly intensity?: CompanionIntensity;
}

export interface CompanionUpdateThreadRequest {
  readonly title?: string;
  readonly trackMode?: CompanionTrackMode;
  readonly intensity?: CompanionIntensity;
  readonly chapterId?: string;
  readonly physicalPage?: number;
}

export interface CompanionDeleteThreadResponse {
  readonly deletedThreadId: string;
}

export interface CompanionTurnRequest {
  readonly requestId: string;
  readonly action?: CompanionTurnAction;
  readonly text?: string;
  readonly stanceKey?: CompanionStanceKey;
  readonly currentPhysicalPage?: number;
  readonly modelId?: string;
  readonly reasoningLevel?: ReasoningLevel;
  readonly chapterId?: string;
  readonly selectionQuote?: CompanionSelectionQuote;
  readonly noteId?: string;
}

export interface CompanionBacktrackRequest {
  readonly beforeMessageId: string;
}

export interface CompanionBacktrackResponse {
  readonly detail: CompanionThreadDetail;
}

export type CompanionOverviewClusterStatus =
  'not_started' | 'in_progress' | 'completed';

export interface CompanionOverviewPoint {
  readonly objectId: string;
  readonly statement: string;
  readonly importance: number;
  readonly status: KnowledgeObjectStatus;
  readonly masteryScore: number | null;
  readonly masteryColor: 'gray' | 'green' | 'yellow' | 'red';
  readonly dueAt: string | null;
  readonly lastVerdict: PointVerdict | null;
}

export interface CompanionOverviewCluster {
  readonly clusterId: string;
  readonly claim: string;
  readonly importance: number;
  readonly orderIndex: number;
  readonly status: CompanionOverviewClusterStatus;
  readonly coveredPointCount: number;
  readonly evaluatedPointCount: number;
  readonly anchors: readonly QuoteAnchor[];
  readonly points: readonly CompanionOverviewPoint[];
}

export interface CompanionOverviewNote {
  readonly noteId: string;
  readonly category: 'question' | 'disagree';
  readonly body: string;
  readonly quote: string | null;
  readonly physicalPage: number | null;
  readonly printedPage: string | null;
  readonly anchorKind: 'quote' | 'chapter';
  readonly createdAt: string;
}

interface CompanionOverviewSynthesis {
  readonly bookScope: SynthesisScopeSummary | null;
  readonly scopes: readonly SynthesisScopeSummary[];
}

export interface CompanionOverviewResponse {
  readonly bookId: string;
  readonly chapterId: string;
  readonly chapterTitle: string;
  readonly clusters: readonly CompanionOverviewCluster[];
  readonly isolatedObjects: readonly CompanionOverviewPoint[];
  readonly questionNotes: readonly CompanionOverviewNote[];
  readonly synthesis: CompanionOverviewSynthesis;
}

export interface CompanionCancelRequest {
  readonly requestId?: string;
}

export interface CompanionCancelResponse {
  readonly canceled: boolean;
  readonly requestId: string | null;
}

export interface CompanionConfirmRequest {
  readonly eventId: string;
  readonly requestId: string;
  readonly adjustments?: Readonly<Record<string, PointAdjustmentAction>>;
  readonly downgradeAll?: boolean;
  readonly updateConfirmed?: boolean;
}

interface CompanionConfirmSummary {
  readonly eventId: string;
  readonly confirmedAt: string;
  readonly idempotentReplay: boolean;
  readonly results: readonly CheckpointPointResult[];
}

export interface CompanionConfirmResponse {
  readonly detail: CompanionThreadDetail;
  readonly confirmation: CompanionConfirmSummary;
}

export type CompanionStreamEvent =
  | { readonly type: 'thought_delta'; readonly text: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'cursor_updated'; readonly cursor: CompanionCursor }
  | {
      readonly type: 'jump_cards';
      readonly jumpCards: readonly JumpCard[];
    }
  | {
      readonly type: 'confirm_card_ready';
      readonly eventId: string;
      readonly message: CompanionMessageRecord;
      readonly pendingConfirmDraft: CompanionPendingConfirmDraft | null;
    }
  | {
      readonly type: 'done';
      readonly threadId: string;
      readonly thread: CompanionThreadSummary;
      readonly cursor: CompanionCursor;
      readonly activeBeatSpan: CompanionActiveBeatSpan | null;
      readonly needsLessonUpgrade: boolean;
      readonly pendingConfirmDraft: CompanionPendingConfirmDraft | null;
      readonly messages: readonly CompanionMessageRecord[];
    }
  | { readonly type: 'canceled'; readonly reason?: string }
  | { readonly type: 'error'; readonly error: ApiErrorBody };
