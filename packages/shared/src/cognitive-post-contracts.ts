import type { PointVerdict } from './cognitive-contracts.ts';
import type {
  CheckpointAiRequest,
  CheckpointPointResult,
  ConfirmCheckpointRequest,
  ConfirmCheckpointResponse,
  CoverageObjectView,
  PendingCheckpointVerdict,
  PreviewCheckpointAdjustRequest,
  PreviewCheckpointAdjustResponse,
  SubmitCheckpointRequest,
} from './cognitive-checkpoint-contracts.ts';
import type {
  PreReadingMapQuestionView,
  PreReadingStanceKey,
  PreReadingStanceView,
} from './cognitive-session-contracts.ts';
import type { QuoteAnchor } from './note-contracts.ts';

const base = '/v1/books/:bookId/chapters/:chapterId/post-reading';
export const COGNITIVE_POST_API_ROUTES = {
  state: base,
  mode: `${base}/mode`,
  submit: `${base}/free-recall/submit`,
  previewAdjust: `${base}/free-recall/preview-adjust`,
  confirm: `${base}/free-recall/confirm`,
  step: `${base}/step`,
} as const;
function route(action: keyof typeof COGNITIVE_POST_API_ROUTES) {
  return (bookId: string, chapterId: string) =>
    COGNITIVE_POST_API_ROUTES[action]
      .replace(':bookId', encodeURIComponent(bookId))
      .replace(':chapterId', encodeURIComponent(chapterId));
}
export const buildPostReadingRoute = route('state');
export const buildPostReadingModeRoute = route('mode');
export const buildFreeRecallSubmitRoute = route('submit');
export const buildFreeRecallPreviewAdjustRoute = route('previewAdjust');
export const buildFreeRecallConfirmRoute = route('confirm');
export const buildPostReadingStepRoute = route('step');

export const postReadingSteps = {
  full: ['free_recall', 'explain', 'apply', 'reclaim'],
  fast: ['free_recall', 'reclaim'],
} as const;
export type PostReadingMode = keyof typeof postReadingSteps;
export type PostReadingStep = (typeof postReadingSteps.full)[number];
type PostStepStatus =
  'not_started' | 'in_progress' | 'pending_confirm' | 'completed' | 'skipped';
export type PostStatuses = Record<PostReadingStep, PostStepStatus>;
export function currentPostStep(
  mode: PostReadingMode | null,
  statuses: PostStatuses,
) {
  if (!mode) return 'select_mode';
  return (
    postReadingSteps[mode].find(
      (step) => !['completed', 'skipped'].includes(statuses[step]),
    ) ?? 'consolidation'
  );
}

export interface ConsolidatedObject
  extends
    CoverageObjectView,
    Pick<CheckpointPointResult, 'masteryScore' | 'masteryColor'> {
  isOrphaned: boolean;
  importance: number;
}
export interface ChapterConsolidationSummary {
  verdictCounts: {
    hit: number;
    partial: number;
    missed: number;
    skippedOrUnassessed: number;
    disabled: number;
  };
  clusters: readonly {
    clusterId: string;
    claim: string;
    importance: number;
    stale: boolean;
    totalObjects: number;
    evaluatedObjects: number;
    anchors: readonly QuoteAnchor[];
  }[];
  objects: readonly ConsolidatedObject[];
  orphanedObjects: readonly Pick<
    ConsolidatedObject,
    'objectId' | 'statement' | 'status' | 'lastVerdict' | 'dueAt' | 'anchors'
  >[];
  implementationIntention: string | null;
  completedMode: PostReadingMode | null;
}
interface ExplainTurn {
  round: 1 | 2;
  answerText: string;
  feedback: string;
  followUpQuestion: string | null;
  exposedWeakObjectIds: readonly string[];
  shouldClose: boolean;
}
export type FreeRecallMode = 'full' | 'skeleton';
interface FreeRecallRemediationTarget {
  objectId: string;
  statement: string;
  readInVerdict: PointVerdict | null;
}
interface FreeRecallSkeletonClaim {
  clusterId: string;
  claim: string;
}
export interface FreeRecallPlan {
  mode: FreeRecallMode;
  checkpointCoverage: number;
  remediationTargets: readonly FreeRecallRemediationTarget[];
  skeletonClaims: readonly FreeRecallSkeletonClaim[];
}
export interface PendingRecallVerdict extends PendingCheckpointVerdict {
  misconceptionObjectIds: readonly string[];
  recallMode: FreeRecallMode;
  exemptObjectIds: readonly string[];
}
interface PreReadingGuessView {
  questionId: string;
  stem: string;
  answerText: string;
  evidenceAnchors: readonly QuoteAnchor[];
}
interface PreReadingReclaimStanceView extends Pick<
  PreReadingStanceView,
  'stem' | 'options'
> {
  stanceKey: PreReadingStanceKey;
  reason: string;
}
export interface PostReadingStateResponse {
  bookId: string;
  chapterId: string;
  prepared: boolean;
  checkpointCoverage: number;
  mode: PostReadingMode | null;
  currentStep: ReturnType<typeof currentPostStep>;
  statuses: PostStatuses;
  freeRecall: {
    draftAnswerText: string;
    pendingVerdict: PendingRecallVerdict | null;
    plan: FreeRecallPlan;
  };
  explain: {
    targets: readonly Pick<CoverageObjectView, 'objectId' | 'statement'>[];
    prompt: string | null;
    turns: readonly ExplainTurn[];
    summary: string | null;
    draftAnswerText: string;
  };
  apply: {
    goal: string;
    scenario: string | null;
    feedback: string | null;
    implementationIntention: string | null;
    draftAnswerText: string;
  };
  reclaim: {
    required: boolean;
    autoSkipped: boolean;
    stance: PreReadingReclaimStanceView | null;
    questions: readonly (PreReadingMapQuestionView | PreReadingGuessView)[];
    hasPreReadingGuesses: boolean;
    guesses: readonly PreReadingGuessView[];
    draftAnswerText: string;
  };
  consolidation: ChapterConsolidationSummary;
}
export interface PostReadingModeRequest {
  mode: PostReadingMode;
  sessionId?: string;
  reset?: boolean;
}
export type SubmitFreeRecallRequest = SubmitCheckpointRequest;
export type PreviewFreeRecallAdjustRequest = PreviewCheckpointAdjustRequest;
export type PreviewFreeRecallAdjustResponse = PreviewCheckpointAdjustResponse;
export type ConfirmFreeRecallRequest = ConfirmCheckpointRequest;
export type ConfirmFreeRecallResponse = ConfirmCheckpointResponse;
export type PostStepAction =
  | { step: PostReadingStep; action: 'skip' }
  | {
      step: PostReadingStep;
      action: 'save_draft';
      answerText: string;
      implementationIntention?: string | null;
    }
  | { step: 'explain' | 'apply'; action: 'start' }
  | { step: 'explain'; action: 'submit'; answerText: string; round: 1 | 2 }
  | { step: 'explain'; action: 'finish' }
  | {
      step: 'apply';
      action: 'submit';
      answerText: string;
      implementationIntention?: string | null;
    }
  | { step: 'reclaim'; action: 'submit'; answerText: string };
export type PostReadingStepRequest = PostStepAction &
  Partial<CheckpointAiRequest>;
