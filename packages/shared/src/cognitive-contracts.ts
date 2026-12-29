import type { FsrsCardState } from './fsrs-domain.ts';
import type {
  CheckpointHint,
  PendingCheckpointVerdict,
} from './cognitive-checkpoint-contracts.ts';
import type { ChapterPrepDetails } from './cognitive-prep-contracts.ts';
import type {
  ParseJobSummary,
  PrepStrategy,
  ReadingMode,
} from './library-contracts.ts';
import type { ModelTier, ReasoningLevel } from './model-contracts.ts';
import type { QuoteAnchor } from './note-contracts.ts';
import type { PrepMode } from './reflective-contracts.ts';

export const COGNITIVE_API_ROUTES = {
  routingDefaults: '/v1/models/routing-defaults',
  settings: '/v1/settings/cognitive',
  bookPrep: '/v1/books/:bookId/prep',
} as const;

export interface BookPrepResponse {
  outline?: readonly StructureCluster[];
  bookId: string;
  prepStatus: BookPrepStatus;
  prepStrategy: PrepStrategy;
  /** v19 起无锁定语义，恒为 false；`books.prep_denominator_locked` 列保留供旧库兼容，不再读取。 */
  prepDenominatorLocked: boolean;
  activeL2Denominator: number;
  sourceLanguage: BookSourceLanguage;
  qaLanguage: BookQaLanguage;
  latestPrepJob: ParseJobSummary | null;
  latestPrepMode?: PrepMode | null;
  chapters: readonly (ChapterPrepDetails & {
    structureState?: 'available' | 'needs_ocr' | 'missing';
    chapterId: string;
    chapterIndex: number;
    title: string;
    chapterPrepState: {
      status: ChapterPrepStatus;
      totalClusters: number;
      usableClusters: number;
      errorCode: string | null;
    };
    unitCount: number;
    objectCount: number;
    clusterCount: number;
    questionCount: number;
  })[];
}

export const STRUCTURE_ANCHOR_INVALID = 'STRUCTURE_ANCHOR_INVALID' as const;
export const QC_REPAIR_FAILED = 'QC_REPAIR_FAILED' as const;

export interface StructureNode {
  id: string;
  text: string;
  physicalPage: number;
}

export interface StructureCluster extends StructureNode {
  kind?: 'chapter';
  children: readonly StructureNode[];
}

export interface TriggerBookPrepResponse {
  job: ParseJobSummary;
}

export type BookSourceLanguage = 'zh' | 'en' | 'other';
export type BookQaLanguage = 'zh' | 'book';
export type BookPrepStatus =
  'not_started' | 'queued' | 'running' | 'partial' | 'completed' | 'failed';
export type ChapterPrepStatus =
  | 'not_started'
  | 'queued'
  | 'extracting'
  | 'clustering'
  | 'qc'
  | 'ready'
  | 'partial_available'
  | 'needs_ocr'
  | 'failed';
type KnowledgeObjectType = 'claim' | 'concept' | 'relation';
export type KnowledgeObjectStatus =
  'candidate' | 'judged' | 'scheduled' | 'paused_quota' | 'disabled';
type L1EdgeType =
  'problem_answer' | 'premise_conclusion' | 'parallel' | 'rebuttal';
type L2EdgeType =
  'support' | 'causal' | 'example' | 'contrast' | 'dependency' | 'parallel';
export const ANSWER_MODES = [
  'free_text',
  'coach_guided',
  'skipped',
  'rescued',
  'draft',
  'goal',
  'stance_choice',
  'mental_self_check',
] as const;
export type AnswerMode = (typeof ANSWER_MODES)[number];

const ANSWER_MODE_SET: ReadonlySet<string> = new Set(ANSWER_MODES);
const RETRIEVAL_ANSWER_MODES: ReadonlySet<string> = new Set([
  'free_text',
  'coach_guided',
  'typed',
]);

/** 历史值 `'typed'` 与未知值统一归一为 `'free_text'`，供读取比较使用。 */
export function normalizeAnswerMode(value: string): AnswerMode {
  if (value === 'typed') return 'free_text';
  return ANSWER_MODE_SET.has(value) ? (value as AnswerMode) : 'free_text';
}

/** 写入前校验：允许八值集（`'typed'` 归一为 `'free_text'`），未知值抛错拒绝落库。 */
export function assertAnswerMode(value: string): AnswerMode {
  if (value === 'typed') return 'free_text';
  if (!ANSWER_MODE_SET.has(value)) {
    throw new Error(`Invalid learning_events.answer_mode: ${value}`);
  }
  return value as AnswerMode;
}

/**
 * 是否属于主动提取作答（自由输入或 AI 脚手架讲书后的真实提取）。
 * 用于覆盖率统计、待确认判定与 `supersedes` 链回溯；`skipped`/`rescued`/`draft` 不算。
 */
export function isRetrievalAnswerMode(value: string): boolean {
  return RETRIEVAL_ANSWER_MODES.has(value);
}

export type CheckpointStatus =
  | 'not_reached'
  | 'previewing'
  | 'answering'
  | 'answered'
  | 'skipped'
  | 'rescued';
export type HintLevel =
  'none' | 'direction' | 'keywords' | 'half_answer' | 'full_answer';
export type PointVerdict = 'hit' | 'partial' | 'missed';
export type FsrsRating = 'again' | 'hard' | 'good' | 'easy';
export type RatingSource =
  'model_default' | 'user_confirmed' | 'user_downgraded' | 'user_self_rated';
type QuestionType =
  | 'pre_reading'
  | 'cluster_checkpoint'
  | 'single_checkpoint'
  | 'causal'
  | 'relation'
  | 'application'
  | 'variant';
type LearningEventType =
  | 'pre_reading'
  | 'checkpoint'
  | 'post_free_recall'
  | 'post_explain'
  | 'post_apply'
  | 'post_reclaim'
  | 'review'
  | 'variant';
type LearningTriggerReason = 'cluster_end' | 'due' | 'manual';
export type LearningSessionStatus = 'active' | 'closed';
export type PointAdjustmentAction = 'accept' | 'downgrade_one' | 'disable';
export type PrepRerunStrategy =
  'keep_history' | 'clear_history' | 'questions_only' | 'stage2_only';

export interface TierModelDefaultSlot {
  readonly tier: ModelTier;
  readonly catalogModelId: string | null;
  readonly missingBoundModelId: string | null;
  readonly reasoningLevel: ReasoningLevel | null;
  readonly updatedAt: string;
}

export interface TierRoutingDefaultsResponse {
  readonly slots: readonly TierModelDefaultSlot[];
}

export interface UpdateTierRoutingDefaultsRequest {
  readonly slots: readonly Pick<
    TierModelDefaultSlot,
    'tier' | 'catalogModelId' | 'reasoningLevel'
  >[];
}

export const DEFAULT_PREP_IDLE_TIMEOUT_SECONDS = 90;
export const DEFAULT_PREP_HARD_TIMEOUT_SECONDS = 900;
export const DEFAULT_INTERACTIVE_IDLE_TIMEOUT_SECONDS = 90;
export const DEFAULT_PREP_REASONING_LEVEL: ReasoningLevel = 'medium';
export const PREP_IDLE_TIMEOUT_RANGE = { min: 30, max: 600 } as const;
export const PREP_HARD_TIMEOUT_RANGE = { min: 120, max: 3600 } as const;
export const INTERACTIVE_IDLE_TIMEOUT_RANGE = { min: 15, max: 600 } as const;

export interface CognitiveRuntimeSettings {
  readonly prepMaxParallel: number;
  readonly prepIdleTimeoutSeconds: number;
  readonly prepHardTimeoutSeconds: number;
  readonly interactiveIdleTimeoutSeconds: number;
  readonly prepReasoningLevel: ReasoningLevel;
  readonly allowAnswerPaste: boolean;
  readonly timezone: string;
  readonly dailyNew: number;
  readonly dailyTotal: number;
  readonly perBookRatio: number;
  readonly targetRetention: number;
  readonly vacationPausedAt: string | null;
  readonly backlogSoftLandingUntilDay: string | null;
  readonly updatedAt: string;
}

export type UpdateCognitiveSettingsRequest = Partial<
  Omit<
    CognitiveRuntimeSettings,
    'updatedAt' | 'vacationPausedAt' | 'backlogSoftLandingUntilDay'
  >
>;

interface BookRecordIdentity {
  readonly id: string;
  readonly bookId: string;
  readonly createdAt: string;
}

export interface KnowledgeObjectRecord extends BookRecordIdentity {
  readonly chapterId: string | null;
  readonly chapterSeq: number;
  readonly objectType: KnowledgeObjectType;
  readonly statement: string;
  readonly anchors: readonly QuoteAnchor[];
  readonly status: KnowledgeObjectStatus;
  readonly importance: number;
  readonly isOrphaned: boolean;
  readonly stateVersion: number;
  readonly updatedAt: string;
}

export type KnowledgeEdgeRecord = BookRecordIdentity & {
  readonly sourceId: string;
  readonly targetId: string;
  readonly evidenceAnchor: QuoteAnchor;
} & (
    | { readonly layer: 'l1'; readonly edgeType: L1EdgeType }
    | { readonly layer: 'l2'; readonly edgeType: L2EdgeType }
  );

export interface ArgumentClusterRecord extends BookRecordIdentity {
  readonly chapterId: string;
  readonly clusterSeq: number;
  readonly claim: string;
  readonly anchors: readonly QuoteAnchor[];
  readonly unitIds: readonly string[];
  readonly childObjectIds: readonly string[];
  readonly childSnapshots: readonly Pick<
    KnowledgeObjectRecord,
    'id' | 'statement' | 'objectType' | 'anchors' | 'stateVersion'
  >[];
  readonly importance: number;
  readonly stale: boolean;
  readonly isOrphaned: boolean;
  readonly updatedAt: string;
}

export interface QuestionSnapshot {
  readonly questionType: QuestionType;
  readonly stem: string;
  readonly answerPoints: readonly {
    readonly objectId: string;
    readonly text: string;
  }[];
  readonly coverageObjectIds: readonly string[];
  readonly evidenceAnchors: readonly QuoteAnchor[];
}

export interface ReviewItemRecord extends BookRecordIdentity {
  readonly knowledgeObjectId: string;
  readonly fsrsState: FsrsCardState;
  readonly baselineBeforeToday: FsrsCardState | null;
  readonly lastJudgedLocalDay: string | null;
  readonly dueAt: string;
  readonly lastVerdict: PointVerdict | null;
  readonly lastRating: FsrsRating | null;
  readonly consecutiveEasy: number;
  readonly isStabilized: boolean;
  readonly stateVersion: number;
  readonly updatedAt: string;
}

export interface ReviewLogRecord {
  readonly id: string;
  readonly bookId: string;
  readonly reviewItemId: string;
  readonly learningEventId: string | null;
  readonly rating: FsrsRating;
  readonly ratingSource: RatingSource;
  readonly schedulerBefore: FsrsCardState;
  readonly schedulerAfter: FsrsCardState;
  readonly localDay: string;
  readonly reviewedAt: string;
}

export interface LearningSessionRecord {
  readonly id: string;
  readonly bookId: string;
  readonly chapterId: string | null;
  readonly mode: ReadingMode;
  readonly stage: string;
  readonly status: LearningSessionStatus;
  readonly resumePayload: Readonly<Record<string, unknown>> | null;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export interface PointJudgment {
  readonly objectId: string;
  readonly verdict: PointVerdict;
  readonly explanation: string;
  readonly modelSuggestedRating: Exclude<FsrsRating, 'easy'> | null;
  readonly adjustment: PointAdjustmentAction | null;
  readonly finalRating: FsrsRating | null;
  readonly ratingSource: RatingSource | null;
}

export interface LearningEventRecord extends BookRecordIdentity {
  readonly sessionId: string | null;
  readonly chapterId: string | null;
  readonly clusterId: string | null;
  readonly objectIds: readonly string[];
  readonly eventType: LearningEventType;
  readonly triggerReason: LearningTriggerReason;
  readonly questionId: string | null;
  readonly questionSnapshot: QuestionSnapshot;
  readonly questionVersion: number;
  readonly answerText: string;
  /** 值集见 `ANSWER_MODES` / `AnswerMode`；保留 `string` 以兼容既有夹具，写入由 `assertAnswerMode` 校验。 */
  readonly answerMode: string;
  readonly hintLevel: HintLevel;
  readonly hintTrace: readonly {
    readonly level: HintLevel;
    readonly text: string;
    readonly at: string;
  }[];
  readonly pointJudgments: readonly PointJudgment[];
  readonly explicitExclusions: readonly {
    readonly objectId: string;
    readonly reason: string;
  }[];
  readonly modelSuggestedRating: FsrsRating | null;
  readonly finalRating: FsrsRating | null;
  readonly ratingSource: RatingSource | null;
  readonly schedulerBefore: Readonly<Record<string, FsrsCardState>> | null;
  readonly schedulerAfter: Readonly<Record<string, FsrsCardState>> | null;
  readonly stateWrite: boolean;
  readonly pendingDraft:
    | readonly PointJudgment[]
    | PendingCheckpointVerdict
    | { rescueExplanation: CheckpointHint }
    | { answerText: string; status: CheckpointStatus }
    | null;
  readonly confirmedAt: string | null;
  readonly requestId: string | null;
  readonly payloadHash: string | null;
  readonly startedAt: string;
  readonly submittedAt: string | null;
  readonly elapsedMs: number;
  readonly localDay: string;
  readonly tzOffset: number;
  readonly supersedes: string | null;
  readonly supersededBy: string | null;
  readonly mergeReason: string | null;
}

export type { ReadingProgressRecord } from './cognitive-session-contracts.ts';
