import {
  buildCompanionBacktrackRoute,
  buildCompanionCancelRoute,
  buildCompanionConfirmRoute,
  buildCompanionOverviewRoute,
  buildCompanionThreadRoute,
  buildCompanionThreadsRoute,
  buildCompanionTurnRoute,
  type CompanionBacktrackRequest,
  type CompanionBacktrackResponse,
  type CompanionCancelResponse,
  type CompanionConfirmRequest,
  type CompanionConfirmResponse,
  type CompanionCreateThreadRequest,
  type CompanionDeleteThreadResponse,
  type CompanionOverviewResponse,
  type CompanionStreamEvent,
  type CompanionThreadResponse,
  type CompanionThreadsResponse,
  type CompanionTurnRequest,
  type CompanionUpdateThreadRequest,
} from '@qiandu/shared';
import { readSseStream } from './sse-stream.ts';
import {
  createLibraryClient,
  type LibraryClientOptions,
} from './library-client.ts';

function createCompanionClient(options?: LibraryClientOptions) {
  const { requestJson } = createLibraryClient(options);
  const fetchImpl = options?.fetchImpl ?? ((input, init) => fetch(input, init));
  return {
    listThreads(bookId: string, signal?: AbortSignal) {
      return requestJson<CompanionThreadsResponse>(
        buildCompanionThreadsRoute(bookId),
        { signal },
      );
    },
    createThread(
      bookId: string,
      input: CompanionCreateThreadRequest = {},
      signal?: AbortSignal,
    ) {
      return requestJson<CompanionThreadResponse>(
        buildCompanionThreadsRoute(bookId),
        { method: 'POST', body: input, signal },
      );
    },
    getThread(bookId: string, threadId: string, signal?: AbortSignal) {
      return requestJson<CompanionThreadResponse>(
        buildCompanionThreadRoute(bookId, threadId),
        { signal },
      );
    },
    updateThread(
      bookId: string,
      threadId: string,
      input: CompanionUpdateThreadRequest,
      signal?: AbortSignal,
    ) {
      return requestJson<CompanionThreadResponse>(
        buildCompanionThreadRoute(bookId, threadId),
        { method: 'PATCH', body: input, signal },
      );
    },
    deleteThread(bookId: string, threadId: string, signal?: AbortSignal) {
      return requestJson<CompanionDeleteThreadResponse>(
        buildCompanionThreadRoute(bookId, threadId),
        { method: 'DELETE', signal },
      );
    },
    confirm(
      bookId: string,
      threadId: string,
      input: CompanionConfirmRequest,
      signal?: AbortSignal,
    ) {
      return requestJson<CompanionConfirmResponse>(
        buildCompanionConfirmRoute(bookId, threadId),
        { method: 'POST', body: input, signal },
      );
    },
    backtrack(
      bookId: string,
      threadId: string,
      input: CompanionBacktrackRequest,
      signal?: AbortSignal,
    ) {
      return requestJson<CompanionBacktrackResponse>(
        buildCompanionBacktrackRoute(bookId, threadId),
        { method: 'POST', body: input, signal },
      );
    },
    getOverview(bookId: string, chapterId: string, signal?: AbortSignal) {
      return requestJson<CompanionOverviewResponse>(
        buildCompanionOverviewRoute(bookId, chapterId),
        { signal },
      );
    },
    cancel(
      bookId: string,
      threadId: string,
      requestId?: string,
      signal?: AbortSignal,
    ) {
      return requestJson<CompanionCancelResponse>(
        buildCompanionCancelRoute(bookId, threadId),
        {
          method: 'POST',
          body: requestId ? { requestId } : {},
          signal,
        },
      );
    },
    async turn(
      bookId: string,
      threadId: string,
      input: CompanionTurnRequest,
      onEvent: (event: CompanionStreamEvent) => void,
      signal?: AbortSignal,
    ) {
      const response = await fetchImpl(
        buildCompanionTurnRoute(bookId, threadId),
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            accept: 'text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify(input),
          signal,
        },
      );
      await readSseStream<CompanionStreamEvent>(
        response,
        onEvent,
        (event) =>
          event.type === 'done' ||
          event.type === 'canceled' ||
          event.type === 'error',
      );
    },
  };
}

export const companionClient = createCompanionClient();
