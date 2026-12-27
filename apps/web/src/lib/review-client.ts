import {
  REVIEW_API_ROUTES,
  buildReviewCloseRoute,
  buildReviewDeferRoute,
  buildReviewDraftRoute,
  buildReviewEvidenceRoute,
  buildReviewGradeRoute,
  buildReviewKeywordsRoute,
  buildReviewMentalRevealRoute,
  buildReviewNextRoute,
  buildReviewRatingRoute,
  buildReviewSessionRoute,
  buildReviewSubmitRoute,
  buildReviewVariantRoute,
  type ClearSoftLandingResponse,
  type PauseVacationRequest,
  type PauseVacationResponse,
  type PostponeReviewDueRequest,
  type PostponeReviewDueResponse,
  type ResumeVacationRequest,
  type ResumeVacationResponse,
  type ReviewQueueSummaryResponse,
  type ReviewUpcomingResponse,
  type NextReviewQuestionResponse,
  type ReviewRating,
  type ReviewSession,
  type ReviewSessionResponse,
  type ReviewSubmissionResponse,
  type CloseReviewResponse,
} from '@qiandu/shared';
import { cognitiveRequest } from './cognitive-session-client.ts';

export const reviewClient = {
  summary: (signal?: AbortSignal) =>
    cognitiveRequest<ReviewQueueSummaryResponse>(
      REVIEW_API_ROUTES.summary,
      signal,
    ),
  upcoming: (
    params: { tzOffset?: number; limit?: number } = {},
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams();
    if (params.tzOffset !== undefined)
      query.set('tzOffset', String(params.tzOffset));
    if (params.limit !== undefined) query.set('limit', String(params.limit));
    const search = query.toString();
    return cognitiveRequest<ReviewUpcomingResponse>(
      `${REVIEW_API_ROUTES.upcoming}${search ? `?${search}` : ''}`,
      signal,
    );
  },
  active: () =>
    cognitiveRequest<{ session: ReviewSession | null }>(
      REVIEW_API_ROUTES.active,
    ),
  start: (requestId: string) =>
    cognitiveRequest<{ session: ReviewSession }>(
      REVIEW_API_ROUTES.sessions,
      undefined,
      'POST',
      { requestId },
    ),
  session: (id: string) =>
    cognitiveRequest<{ session: ReviewSession }>(buildReviewSessionRoute(id)),
  next: (id: string, requestId: string) =>
    cognitiveRequest<NextReviewQuestionResponse>(
      buildReviewNextRoute(id),
      undefined,
      'POST',
      { requestId },
    ),
  grade: (
    id: string,
    requestId: string,
    leaseToken: string,
    answerText: string,
  ) =>
    cognitiveRequest<ReviewSessionResponse>(
      buildReviewGradeRoute(id),
      undefined,
      'POST',
      { requestId, leaseToken, answerText },
    ),
  mentalReveal: (id: string, requestId: string, leaseToken: string) =>
    cognitiveRequest<ReviewSessionResponse>(
      buildReviewMentalRevealRoute(id),
      undefined,
      'POST',
      { requestId, leaseToken },
    ),
  keywords: (
    id: string,
    requestId: string,
    leaseToken: string,
    answerText: string,
  ) =>
    cognitiveRequest<ReviewSessionResponse>(
      buildReviewKeywordsRoute(id),
      undefined,
      'POST',
      { requestId, leaseToken, answerText },
    ),
  evidence: (id: string, requestId: string, leaseToken: string) =>
    cognitiveRequest<ReviewSessionResponse>(
      buildReviewEvidenceRoute(id),
      undefined,
      'POST',
      { requestId, leaseToken },
    ),
  variant: (
    id: string,
    requestId: string,
    leaseToken: string,
    answerText: string,
  ) =>
    cognitiveRequest<ReviewSessionResponse>(
      buildReviewVariantRoute(id),
      undefined,
      'POST',
      { requestId, leaseToken, answerText },
    ),
  ratings: (
    id: string,
    requestId: string,
    leaseToken: string,
    ratings: readonly ReviewRating[],
  ) =>
    cognitiveRequest<ReviewSessionResponse>(
      buildReviewRatingRoute(id),
      undefined,
      'POST',
      { requestId, leaseToken, ratings },
    ),
  submit: (
    id: string,
    requestId: string,
    leaseToken: string,
    ratings: NonNullable<ReviewSession['draft']>['ratings'],
  ) =>
    cognitiveRequest<ReviewSubmissionResponse>(
      buildReviewSubmitRoute(id),
      undefined,
      'POST',
      { requestId, leaseToken, ratings },
    ),
  defer: (id: string, requestId: string, leaseToken: string) =>
    cognitiveRequest(buildReviewDeferRoute(id), undefined, 'POST', {
      requestId,
      leaseToken,
    }),
  close: (id: string, requestId: string) =>
    cognitiveRequest<CloseReviewResponse>(
      buildReviewCloseRoute(id),
      undefined,
      'POST',
      { requestId },
    ),
  saveDraft: (
    id: string,
    requestId: string,
    leaseToken: string,
    stage: NonNullable<ReviewSession['stage']>,
    draft: NonNullable<ReviewSession['draft']>,
  ) =>
    cognitiveRequest<ReviewSessionResponse>(
      buildReviewDraftRoute(id),
      undefined,
      'PATCH',
      { requestId, leaseToken, stage, draft },
    ),
  pauseVacation: (body: PauseVacationRequest = {}) =>
    cognitiveRequest<PauseVacationResponse>(
      REVIEW_API_ROUTES.vacationPause,
      undefined,
      'POST',
      body,
    ),
  resumeVacation: (body: ResumeVacationRequest) =>
    cognitiveRequest<ResumeVacationResponse>(
      REVIEW_API_ROUTES.vacationResume,
      undefined,
      'POST',
      body,
    ),
  clearSoftLanding: () =>
    cognitiveRequest<ClearSoftLandingResponse>(
      REVIEW_API_ROUTES.vacationClearSoftLanding,
      undefined,
      'POST',
      {},
    ),
  postponeDue: (body: PostponeReviewDueRequest) =>
    cognitiveRequest<PostponeReviewDueResponse>(
      REVIEW_API_ROUTES.postponeDue,
      undefined,
      'POST',
      body,
    ),
};
