import type {
  CheckpointJudgment,
  CheckpointRating,
} from './cognitive-checkpoint-contracts.ts';
import type {
  FsrsRating,
  PointVerdict,
  QuestionSnapshot,
  RatingSource,
} from './cognitive-contracts.ts';
import type { QuoteAnchor } from './note-contracts.ts';

export const REVIEW_API_ROUTES = {
  summary: '/v1/review/summary',
  upcoming: '/v1/review/upcoming',
  sessions: '/v1/review/sessions',
  active: '/v1/review/sessions/active',
  session: '/v1/review/sessions/:sessionId',
  next: '/v1/review/sessions/:sessionId/next',
  draft: '/v1/review/sessions/:sessionId/draft',
  submit: '/v1/review/sessions/:sessionId/submit',
  grade: '/v1/review/sessions/:sessionId/grade',
  keywords: '/v1/review/sessions/:sessionId/keywords',
  evidence: '/v1/review/sessions/:sessionId/evidence',
  variant: '/v1/review/sessions/:sessionId/variant',
  rating: '/v1/review/sessions/:sessionId/rating',
  defer: '/v1/review/sessions/:sessionId/defer',
  close: '/v1/review/sessions/:sessionId/close',
} as const;
const sessionRoute = (id: string) =>
  `/v1/review/sessions/${encodeURIComponent(id)}`;
export const buildReviewSessionRoute = sessionRoute;
export const buildReviewNextRoute = (id: string) => `${sessionRoute(id)}/next`;
export const buildReviewDraftRoute = (id: string) =>
  `${sessionRoute(id)}/draft`;
export const buildReviewSubmitRoute = (id: string) =>
  `${sessionRoute(id)}/submit`;
export const buildReviewGradeRoute = (id: string) =>
  `${sessionRoute(id)}/grade`;
export const buildReviewKeywordsRoute = (id: string) =>
  `${sessionRoute(id)}/keywords`;
export const buildReviewEvidenceRoute = (id: string) =>
  `${sessionRoute(id)}/evidence`;
export const buildReviewVariantRoute = (id: string) =>
  `${sessionRoute(id)}/variant`;
export const buildReviewRatingRoute = (id: string) =>
  `${sessionRoute(id)}/rating`;
export const buildReviewDeferRoute = (id: string) =>
  `${sessionRoute(id)}/defer`;
export const buildReviewCloseRoute = (id: string) =>
  `${sessionRoute(id)}/close`;

export interface ReviewQueueSummaryResponse {
  localDay: string;
  dueCount: number;
  newCount: number;
  groupCount: number;
  backlogCount: number;
  waitingCount: number;
  unauthorizedCount: number;
  remainingNew: number;
  remainingTotal: number;
}
export const REVIEW_UPCOMING_DEFAULT_LIMIT = 50;
export const REVIEW_UPCOMING_LIMIT_CAP = 200;
export type ReviewUpcomingBucket = 'tomorrow' | 'next_7_days' | 'later';
export interface ReviewUpcomingItem {
  objectId: string;
  bookId: string;
  bookTitle: string;
  chapterId: string;
  chapterTitle: string;
  statement: string;
  status: 'judged' | 'scheduled';
  dueAt: string;
  bucket: ReviewUpcomingBucket;
  waitingForNextDayAdmission: boolean;
  masteryScore: number | null;
  masteryColor: 'gray' | 'red' | 'yellow' | 'green';
  needsRelearn: boolean;
}
export interface ReviewUpcomingResponse {
  localDay: string;
  total: number;
  counts: { tomorrow: number; next_7_days: number; later: number };
  items: readonly ReviewUpcomingItem[];
}
export type ReviewStage =
  'recall' | 'keywords' | 'evidence' | 'variant' | 'rating' | 'complete';
export interface ReviewCoverage {
  objectId: string;
  isNew: boolean;
  stateVersion: number;
  itemVersion: number;
  statement: string;
  anchors: readonly QuoteAnchor[];
}
export interface ReviewQuestion {
  bookId: string;
  clusterId: string | null;
  questionId: string;
  snapshot: QuestionSnapshot;
  coverage: readonly ReviewCoverage[];
  leaseToken: string;
  leaseExpiresAt: string;
  localDay: string;
}
export interface ReviewSession {
  id: string;
  startedAt: string;
  updatedAt: string;
  closedAt: string | null;
  current: ReviewQuestion | null;
  stage: ReviewStage | null;
  draft: ReviewDraft | null;
}
export interface ReviewDraft {
  answerText: string;
  judgments: readonly CheckpointJudgment[];
  keywords: readonly string[];
  keywordAnswerText: string;
  keywordJudgments: readonly CheckpointJudgment[];
  evidence: readonly QuoteAnchor[];
  variant: QuestionSnapshot | null;
  variantQuestionId: string | null;
  variantFallback: boolean;
  variantAnswerText: string;
  variantJudgments: readonly CheckpointJudgment[];
  ratings: readonly ReviewRating[];
  results?: readonly ReviewPointResult[];
}
export interface ReviewRating {
  objectId: string;
  verdict: PointVerdict;
  suggestedRating: CheckpointRating;
  finalRating: FsrsRating;
  ratingSource: RatingSource;
}
const REVIEW_RATING_ORDER = ['again', 'hard', 'good', 'easy'] as const;
export function getReviewRatingSource(
  finalRating: ReviewRating['finalRating'],
  suggestedRating: ReviewRating['suggestedRating'],
): ReviewRating['ratingSource'] {
  if (finalRating === suggestedRating) return 'user_confirmed';
  return REVIEW_RATING_ORDER.indexOf(finalRating) <
    REVIEW_RATING_ORDER.indexOf(suggestedRating)
    ? 'user_downgraded'
    : 'user_self_rated';
}
export interface StartReviewSessionRequest {
  requestId: string;
}
export interface ReviewSessionResponse {
  session: ReviewSession;
}
export interface ActiveReviewSessionResponse {
  session: ReviewSession | null;
}
export interface NextReviewQuestionRequest {
  requestId: string;
}
export interface NextReviewQuestionResponse {
  notice?: string;
  question: ReviewQuestion | null;
  summary: ReviewQueueSummaryResponse;
}
export interface SaveReviewDraftRequest {
  requestId: string;
  leaseToken: string;
  stage: ReviewStage;
  draft: ReviewDraft;
}
export interface SubmitReviewRequest {
  requestId: string;
  leaseToken: string;
  ratings: readonly ReviewRating[];
}
export interface GradeReviewRequest {
  requestId: string;
  leaseToken: string;
  answerText: string;
}
export type SaveReviewRatingRequest = Pick<
  GradeReviewRequest,
  'requestId' | 'leaseToken'
> & { ratings: readonly ReviewRating[] };
export interface ReviewStageRequest {
  requestId: string;
  leaseToken: string;
}
export interface ReviewPointResult extends ReviewRating {
  statement?: string;
  finalStatus: 'scheduled';
  stateWrite: boolean;
  consecutiveEasy: number;
  isStabilized: boolean;
  dueAt: string;
  masteryScore: number | null;
  masteryColor: 'gray' | 'red' | 'yellow' | 'green';
}
export interface ReviewCommitResult {
  eventId: string;
  results: readonly ReviewPointResult[];
}
export interface ReviewSubmissionResponse {
  session: ReviewSession;
  results: readonly ReviewPointResult[];
}
export interface CloseReviewResponse {
  session: ReviewSession;
  results?: readonly ReviewPointResult[];
  statusCode?: 200 | 409;
  message?: string;
}
export interface DeferReviewRequest {
  requestId: string;
  leaseToken: string;
}
export interface DeferReviewResponse {
  localDay: string;
}
export interface CloseReviewSessionRequest {
  requestId: string;
}
