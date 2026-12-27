import {
  QUIZ_API_ROUTES,
  type ApiErrorBody,
  type CreateQuizSessionRequest,
  type FollowupQuizItemRequest,
  type QuizFollowupStreamEvent,
  type GradeQuizItemRequest,
  type QuizFollowupMessage,
  type QuizGradeStreamEvent,
  type QuizSessionDetailResponse,
  type QuizSessionListResponse,
  type SyncQuizItemFsrsRequest,
  type SyncQuizItemFsrsResponse,
  type SaveQuizItemNoteResponse,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';
import { cognitiveRequest } from './cognitive-session-client.ts';
import { readSseStream } from './sse-stream.ts';

const route = (template: string, bookId: string, sessionId = '', itemId = '') =>
  template
    .replace(':bookId', encodeURIComponent(bookId))
    .replace(':sessionId', encodeURIComponent(sessionId))
    .replace(':itemId', encodeURIComponent(itemId));
function status(code?: string): number {
  return code === 'VALIDATION_ERROR'
    ? 400
    : code === 'UNAUTHORIZED'
      ? 401
      : code === 'FORBIDDEN'
        ? 403
        : code === 'NOT_FOUND'
          ? 404
          : code === 'RATE_LIMITED'
            ? 429
            : code === 'MODEL_UNAVAILABLE'
              ? 503
              : code === 'UPSTREAM_ERROR'
                ? 502
                : 500;
}
async function stream<
  T extends QuizGradeStreamEvent | QuizFollowupStreamEvent,
  R,
>(
  url: string,
  body: unknown,
  signal?: AbortSignal,
  onEvent?: (event: T) => void,
): Promise<R> {
  const response = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      accept: 'text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  });
  let result: R | undefined;
  let failure: ApiClientError | undefined;
  let canceled = false;
  await readSseStream<T>(
    response,
    (event) => {
      onEvent?.(event);
      if (event.type === 'verdict' || event.type === 'done')
        result = (event.type === 'verdict' ? event : event) as unknown as R;
      if (event.type === 'canceled') canceled = true;
      if (event.type === 'error') {
        const detail = (event as { error: ApiErrorBody }).error.error;
        failure = new ApiClientError({
          status: status(detail.code),
          ...detail,
        });
      }
    },
    (event) =>
      event.type === 'verdict' ||
      event.type === 'done' ||
      event.type === 'canceled' ||
      event.type === 'error',
  );
  if (failure) throw failure;
  if (canceled) throw new DOMException('Canceled', 'AbortError');
  if (!result) throw new TypeError('网络连接中断，请重试');
  return result;
}
export const quizClient = {
  listQuizSessions: (bookId: string, signal?: AbortSignal) =>
    cognitiveRequest<QuizSessionListResponse>(
      route(QUIZ_API_ROUTES.listOrCreateSessions, bookId),
      signal,
    ),
  createQuizSession: (
    bookId: string,
    body: CreateQuizSessionRequest,
    signal?: AbortSignal,
  ) =>
    cognitiveRequest<QuizSessionDetailResponse>(
      route(QUIZ_API_ROUTES.listOrCreateSessions, bookId),
      signal,
      'POST',
      body,
    ),
  getQuizSession: (bookId: string, sessionId: string, signal?: AbortSignal) =>
    cognitiveRequest<QuizSessionDetailResponse>(
      route(QUIZ_API_ROUTES.getSession, bookId, sessionId),
      signal,
    ),
  streamGradeQuizItem: (
    bookId: string,
    sessionId: string,
    itemId: string,
    body: GradeQuizItemRequest,
    signal?: AbortSignal,
    onEvent?: (event: QuizGradeStreamEvent) => void,
  ) =>
    stream<
      QuizGradeStreamEvent,
      Extract<QuizGradeStreamEvent, { type: 'verdict' }>
    >(
      route(QUIZ_API_ROUTES.gradeItem, bookId, sessionId, itemId),
      body,
      signal,
      onEvent,
    ),
  streamFollowupQuizItem: (
    bookId: string,
    sessionId: string,
    itemId: string,
    body: FollowupQuizItemRequest,
    signal?: AbortSignal,
    onEvent?: (event: QuizFollowupStreamEvent) => void,
  ) =>
    stream<
      QuizFollowupStreamEvent,
      {
        item: Extract<QuizFollowupStreamEvent, { type: 'done' }>['item'];
        message: QuizFollowupMessage;
      }
    >(
      route(QUIZ_API_ROUTES.followupItem, bookId, sessionId, itemId),
      body,
      signal,
      onEvent,
    ),
  syncQuizItemToReview: (
    bookId: string,
    sessionId: string,
    itemId: string,
    body: SyncQuizItemFsrsRequest,
    signal?: AbortSignal,
  ) =>
    cognitiveRequest<SyncQuizItemFsrsResponse>(
      route(QUIZ_API_ROUTES.syncItemFsrs, bookId, sessionId, itemId),
      signal,
      'POST',
      body,
    ),
  saveQuizItemAsNote: (
    bookId: string,
    sessionId: string,
    itemId: string,
    signal?: AbortSignal,
  ) =>
    cognitiveRequest<SaveQuizItemNoteResponse>(
      route(QUIZ_API_ROUTES.saveItemNote, bookId, sessionId, itemId),
      signal,
      'POST',
      {},
    ),
};
