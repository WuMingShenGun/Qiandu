import {
  buildActiveSessionRoute,
  buildBookTakeawaysRoute,
  buildLearningSessionRoute,
  buildLearningSessionsRoute,
  buildPreReadingRoute,
  buildReadingProgressRoute,
  type ApiErrorBody,
  type BookTakeawaysResponse,
  type LearningSessionResponse,
  type PreReadingStateResponse,
  type ReadingProgressResponse,
  type StartLearningSessionRequest,
  type SubmitPreReadingRequest,
  type UpdateLearningSessionRequest,
  type UpdateReadingProgressRequest,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';

async function request<Result>(
  path: string,
  signal?: AbortSignal,
  method = 'GET',
  body?: unknown,
  keepalive = method === 'PUT',
): Promise<Result> {
  const serialized = JSON.stringify(body);
  const response = await fetch(path, {
    method,
    signal,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: serialized,
    keepalive: keepalive && new Blob([serialized]).size < 64000,
  });
  if (!response.ok) {
    const problem: ApiErrorBody | null = await response
      .json()
      .catch(() => null);
    throw new ApiClientError({
      ...problem?.error,
      status: response.status,
      message: problem?.error?.message ?? `HTTP ${response.status}`,
    });
  }
  return response.json();
}

export { request as cognitiveRequest };

export const cognitiveSessionClient = {
  getProgress: (bookId: string, signal?: AbortSignal) =>
    request<ReadingProgressResponse>(buildReadingProgressRoute(bookId), signal),
  updateProgress: (
    bookId: string,
    input: UpdateReadingProgressRequest,
    signal?: AbortSignal,
  ) =>
    request<ReadingProgressResponse>(
      buildReadingProgressRoute(bookId),
      signal,
      'PUT',
      input,
    ),
  getActive: (bookId: string, signal?: AbortSignal) =>
    request<LearningSessionResponse>(buildActiveSessionRoute(bookId), signal),
  start: (
    bookId: string,
    input: StartLearningSessionRequest,
    signal?: AbortSignal,
  ) =>
    request<LearningSessionResponse>(
      buildLearningSessionsRoute(bookId),
      signal,
      'POST',
      input,
    ),
  update: (
    sessionId: string,
    input: UpdateLearningSessionRequest,
    signal?: AbortSignal,
  ) =>
    request<LearningSessionResponse>(
      buildLearningSessionRoute(sessionId),
      signal,
      'PATCH',
      input,
    ),
  getPreReading: (bookId: string, chapterId: string, signal?: AbortSignal) =>
    request<PreReadingStateResponse>(
      buildPreReadingRoute(bookId, chapterId),
      signal,
    ),
  submit: (
    bookId: string,
    chapterId: string,
    input: SubmitPreReadingRequest,
    signal?: AbortSignal,
  ) =>
    request<PreReadingStateResponse>(
      buildPreReadingRoute(bookId, chapterId),
      signal,
      'POST',
      input,
    ),
  getBookTakeaways: (bookId: string, signal?: AbortSignal) =>
    request<BookTakeawaysResponse>(buildBookTakeawaysRoute(bookId), signal),
};
