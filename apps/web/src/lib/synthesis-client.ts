import {
  buildBookSynthesesRoute,
  buildBookSynthesisCompleteRoute,
  buildBookSynthesisGradeRoute,
  type BookSynthesesListResponse,
  type BookSynthesisResponse,
  type BookSynthesisStreamEvent,
  type CompleteBookSynthesisRequest,
  type CompleteBookSynthesisResponse,
  type CreateBookSynthesisRequest,
  type GradeBookSynthesisRequest,
} from '@qiandu/shared';
import { cognitiveRequest } from './cognitive-session-client.ts';
import { readSseStream } from './sse-stream.ts';

export function listBookSyntheses(
  bookId: string,
  signal?: AbortSignal,
): Promise<BookSynthesesListResponse> {
  return cognitiveRequest<BookSynthesesListResponse>(
    buildBookSynthesesRoute(bookId),
    signal,
    'GET',
  );
}

export function createBookSynthesis(
  bookId: string,
  input: CreateBookSynthesisRequest,
  signal?: AbortSignal,
): Promise<BookSynthesisResponse> {
  return cognitiveRequest<BookSynthesisResponse>(
    buildBookSynthesesRoute(bookId),
    signal,
    'POST',
    input,
  );
}

export async function gradeBookSynthesisStream(
  bookId: string,
  synthesisId: string,
  input: GradeBookSynthesisRequest,
  onEvent: (event: BookSynthesisStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(
    buildBookSynthesisGradeRoute(bookId, synthesisId),
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      credentials: 'same-origin',
      body: JSON.stringify(input),
      signal,
    },
  );
  await readSseStream<BookSynthesisStreamEvent>(
    response,
    onEvent,
    (event) =>
      event.type === 'done' ||
      event.type === 'canceled' ||
      event.type === 'error',
    { interruptedMessage: '统合点评流中断，请重试。' },
  );
}

export function completeBookSynthesis(
  bookId: string,
  synthesisId: string,
  input: CompleteBookSynthesisRequest,
  signal?: AbortSignal,
): Promise<CompleteBookSynthesisResponse> {
  return cognitiveRequest<CompleteBookSynthesisResponse>(
    buildBookSynthesisCompleteRoute(bookId, synthesisId),
    signal,
    'POST',
    input,
  );
}
