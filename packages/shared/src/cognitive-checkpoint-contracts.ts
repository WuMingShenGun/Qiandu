import type {
  CheckpointStatus,
  FsrsRating,
  HintLevel,
  KnowledgeObjectRecord,
  KnowledgeObjectStatus,
  PointAdjustmentAction,
  PointVerdict,
  RatingSource,
} from './cognitive-contracts.ts';
import type { ApiErrorBody } from './contracts.ts';
import type { ModelInvokeRequest, ReasoningLevel } from './model-contracts.ts';
import type { QuoteAnchor } from './note-contracts.ts';
import type { JumpCard } from './reflective-contracts.ts';

export const COGNITIVE_CHECKPOINT_API_ROUTES = {
  checkpoints: '/v1/books/:bookId/chapters/:chapterId/checkpoints',
  draft: '/v1/books/:bookId/checkpoints/:questionId/draft',
  hint: '/v1/books/:bookId/checkpoints/:questionId/hint',
  rescue: '/v1/books/:bookId/checkpoints/:questionId/rescue',
  submit: '/v1/books/:bookId/checkpoints/:questionId/submit',
  previewAdjust: '/v1/books/:bookId/checkpoints/:questionId/preview-adjust',
  confirm: '/v1/books/:bookId/checkpoints/:questionId/confirm',
  createThread: '/v1/books/:bookId/checkpoints/:questionId/threads',
  deleteThread: '/v1/books/:bookId/checkpoints/:questionId/threads/:threadId',
  backtrackThread:
    '/v1/books/:bookId/checkpoints/:questionId/threads/:threadId/backtrack',
  followup: '/v1/books/:bookId/checkpoints/:questionId/followup',
} as const;

export const buildChapterCheckpointsRoute = (
  bookId: string,
  chapterId: string,
) =>
  COGNITIVE_CHECKPOINT_API_ROUTES.checkpoints
    .replace(':bookId', encodeURIComponent(bookId))
    .replace(':chapterId', encodeURIComponent(chapterId));

function checkpointRoute(
  action: Exclude<keyof typeof COGNITIVE_CHECKPOINT_API_ROUTES, 'checkpoints'>,
) {
  return (bookId: string, questionId: string) =>
    COGNITIVE_CHECKPOINT_API_ROUTES[action]
      .replace(':bookId', encodeURIComponent(bookId))
      .replace(':questionId', encodeURIComponent(questionId));
}
export const buildCheckpointDraftRoute = checkpointRoute('draft');
export const buildCheckpointHintRoute = checkpointRoute('hint');
export const buildCheckpointRescueRoute = checkpointRoute('rescue');
export const buildCheckpointSubmitRoute = checkpointRoute('submit');
export const buildCheckpointPreviewAdjustRoute =
  checkpointRoute('previewAdjust');
export const buildCheckpointConfirmRoute = checkpointRoute('confirm');
export const buildCheckpointCreateThreadRoute = checkpointRoute('createThread');
export const buildCheckpointFollowupRoute = checkpointRoute('followup');
function checkpointThreadRoute(action: 'deleteThread' | 'backtrackThread') {
  return (bookId: string, questionId: string, threadId: string) =>
    COGNITIVE_CHECKPOINT_API_ROUTES[action]
      .replace(':bookId', encodeURIComponent(bookId))
      .replace(':questionId', encodeURIComponent(questionId))
      .replace(':threadId', encodeURIComponent(threadId));
}
export const buildCheckpointDeleteThreadRoute =
  checkpointThreadRoute('deleteThread');
export const buildCheckpointBacktrackThreadRoute =
  checkpointThreadRoute('backtrackThread');

export type CheckpointRating = Exclude<FsrsRating, 'easy'>;
export interface CoverageObjectView extends Pick<
  KnowledgeObjectRecord,
  'statement' | 'objectType' | 'status' | 'anchors'
> {
  objectId: string;
  lastVerdict: PointVerdict | null;
  lastRating: FsrsRating | null;
  dueAt: string | null;
}
export interface CheckpointEvidence {
  evidenceAnchors: readonly QuoteAnchor[];
  evidenceSource: 'model' | 'prepared' | 'none';
}
export interface CheckpointHint extends CheckpointEvidence {
  level: Exclude<HintLevel, 'none'>;
  text: string;
  requestedAt: string;
}
export interface CheckpointJudgment extends CheckpointEvidence {
  objectId: string;
  statement: string;
  verdict: PointVerdict;
  suggestedRating: CheckpointRating;
  feedback: string;
  verbatimCopyDetected: boolean;
}
export interface PendingCheckpointVerdict {
  eventId: string;
  modelUsed: string;
  providerName: string;
  reasoningLevel: ReasoningLevel | null;
  thought?: string | null;
  wholeSuggestedRating: CheckpointRating;
  overallFeedback: string;
  pointJudgments: readonly CheckpointJudgment[];
  previewDueByObjectId: Record<string, string | null>;
  previewResults?: readonly CheckpointPointResult[];
}
export interface CheckpointPointResult {
  objectId: string;
  finalStatus: KnowledgeObjectStatus;
  finalRating: CheckpointRating | null;
  ratingSource: RatingSource | null;
  dueAt: string | null;
  masteryScore: number | null;
  masteryColor: 'gray' | 'green' | 'yellow' | 'red';
  stateWrite: boolean;
}
export type CheckpointMessageIntent =
  | 'answer'
  | 'followup'
  | 'supplement_regrade'
  | 'grade_feedback'
  | 'tutor_reply';
export interface CheckpointModelMeta {
  modelUsed: string;
  providerName: string;
  reasoningLevel: ReasoningLevel | null;
  jumpCards?: readonly JumpCard[];
}
export interface CheckpointMessageRecord {
  id: string;
  threadId: string;
  role: 'user' | 'assistant';
  intent: CheckpointMessageIntent;
  content: string;
  thought: string | null;
  evidenceAnchors: readonly QuoteAnchor[];
  jumpCards?: readonly JumpCard[];
  learningEventId: string | null;
  modelMeta: CheckpointModelMeta | null;
  createdAt: string;
}
export interface CheckpointThreadView {
  id: string;
  seq: number;
  title: string;
  parentThreadId: string | null;
  forkedBeforeMessageId: string | null;
  isConfirmed: boolean;
  pendingVerdict: PendingCheckpointVerdict | null;
  confirmedSummary: ConfirmedCheckpointSummary | null;
  messages: readonly CheckpointMessageRecord[];
  createdAt: string;
  updatedAt: string;
}
export type CheckpointStreamEvent =
  | { readonly type: 'thought_delta'; readonly text: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'status'; readonly message: string }
  | {
      readonly type: 'done';
      readonly verdict: PendingCheckpointVerdict;
      readonly threadId?: string;
      readonly thread?: CheckpointThreadView;
      readonly messages?: readonly CheckpointMessageRecord[];
    }
  | { readonly type: 'canceled'; readonly reason?: string }
  | { readonly type: 'error'; readonly error: ApiErrorBody };
export type CheckpointFollowupStreamEvent =
  | { readonly type: 'thought_delta'; readonly text: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'status'; readonly message: string }
  | {
      readonly type: 'done';
      readonly threadId: string;
      readonly thread: CheckpointThreadView;
      readonly userMessage: CheckpointMessageRecord;
      readonly assistantMessage: CheckpointMessageRecord;
    }
  | { readonly type: 'canceled'; readonly reason?: string }
  | { readonly type: 'error'; readonly error: ApiErrorBody };
export interface ConfirmedCheckpointSummary {
  eventId: string;
  confirmedAt: string;
  stateWrite: boolean;
  finalRating: CheckpointRating | null;
  thought?: string | null;
  pointJudgments: readonly Pick<
    CheckpointJudgment,
    'objectId' | 'statement' | 'verdict'
  >[];
  results: readonly CheckpointPointResult[];
}
export interface CheckpointItemView {
  questionId: string;
  questionType: 'cluster_checkpoint' | 'single_checkpoint';
  clusterId: string | null;
  clusterClaim: string | null;
  stale: boolean;
  status: CheckpointStatus;
  unitIds: readonly string[];
  startAnchor: QuoteAnchor | null;
  endAnchor: QuoteAnchor | null;
  stem: string;
  coverageObjects: readonly CoverageObjectView[];
  hintLevel: HintLevel;
  hintTrace: readonly Pick<CheckpointHint, 'level' | 'requestedAt'>[];
  hintsReceived: readonly CheckpointHint[];
  draftAnswerText: string;
  pendingVerdict: PendingCheckpointVerdict | null;
  confirmedSummary: ConfirmedCheckpointSummary | null;
  rescueExplanation: CheckpointHint | null;
  threads: readonly CheckpointThreadView[];
  activeThreadId: string | null;
  confirmedThreadId: string | null;
}
export interface ChapterCheckpointsResponse {
  bookId: string;
  chapterId: string;
  checkpoints: readonly CheckpointItemView[];
}
interface CheckpointTime {
  localDay?: string;
  tzOffset?: number;
}
export interface CheckpointDraftRequest extends CheckpointTime {
  action: 'save_draft' | 'answering' | 'previewing' | 'skip' | 'later';
  sessionId?: string;
  answerText?: string;
}
export interface CheckpointAiRequest
  extends
    CheckpointTime,
    Pick<
      ModelInvokeRequest,
      'model' | 'providerId' | 'reasoningLevel' | 'requestId'
    > {
  sessionId?: string;
}
export interface CheckpointHintRequest extends CheckpointAiRequest {
  level?: CheckpointHint['level'];
}
export type CheckpointRescueRequest = CheckpointAiRequest;
export interface SubmitCheckpointRequest extends CheckpointAiRequest {
  answerText: string;
  threadId?: string;
  mode?: 'answer' | 'supplement_regrade';
}
export interface CreateCheckpointThreadRequest extends CheckpointTime {
  sessionId?: string;
  title?: string;
}
export interface CreateCheckpointThreadResponse {
  checkpoint: CheckpointItemView;
  threadId: string;
  thread: CheckpointThreadView;
}
export interface DeleteCheckpointThreadResponse {
  checkpoint: CheckpointItemView;
  activeThreadId: string | null;
}
export interface BacktrackCheckpointThreadRequest extends CheckpointTime {
  messageId: string;
}
export interface BacktrackCheckpointThreadResponse {
  checkpoint: CheckpointItemView;
  thread: CheckpointThreadView;
  prefillAnswerText: string;
}
export type CheckpointDraftResponse = CheckpointItemView;
export type CheckpointHintResponse = CheckpointItemView;
export type CheckpointRescueResponse = CheckpointItemView;
export type SubmitCheckpointResponse = PendingCheckpointVerdict;
export interface PreviewCheckpointAdjustRequest extends CheckpointTime {
  eventId: string;
  adjustments?: Record<string, PointAdjustmentAction>;
  downgradeAll?: boolean;
}
export interface PreviewCheckpointAdjustResponse {
  results: readonly CheckpointPointResult[];
  previewDueByObjectId: Record<string, string | null>;
}
export interface ConfirmCheckpointRequest extends PreviewCheckpointAdjustRequest {
  requestId: string;
  sessionId?: string;
  updateConfirmed?: boolean;
  /** Thread the reader confirmed from; decides ownership of a shared event. */
  threadId?: string;
}
export interface FollowupCheckpointRequest extends CheckpointAiRequest {
  threadId: string;
  question: string;
}
export interface ConfirmCheckpointResponse {
  eventId: string;
  idempotentReplay: boolean;
  confirmedAt: string;
  results: readonly CheckpointPointResult[];
  /** Thread that now owns the confirmed judgment, or null when unthreaded. */
  confirmedThreadId?: string | null;
}
