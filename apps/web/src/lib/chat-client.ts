import {
  CHAT_API_ROUTES,
  buildChatCancelRoute,
  buildChatMessagesRoute,
  buildChatThreadRoute,
  buildSelectionQueryRoute,
  buildForkFreeChatRoute,
  type SelectionQueryRequest,
  buildReflectiveDialogueRoute,
  buildSaveInsightRoute,
  type ChatMessageRecord,
  type ChatStreamEvent,
  type ChatThreadRecord,
  type CreateChatThreadRequest,
  type ReflectiveDialogueRequest,
  type ReflectiveDialogueResponse,
  type SaveInsightRequest,
  type SaveInsightResponse,
  type SendChatMessageRequest,
} from '@qiandu/shared';
import { readSseStream } from './sse-stream.ts';
import {
  createLibraryClient,
  type LibraryClientOptions,
} from './library-client.ts';

export function createChatClient(options?: LibraryClientOptions) {
  const { requestJson } = createLibraryClient(options);
  const fetchImpl = options?.fetchImpl ?? ((input, init) => fetch(input, init));
  async function stream(
    url: string,
    input: SendChatMessageRequest,
    onEvent: (event: ChatStreamEvent) => void,
    signal?: AbortSignal,
  ) {
    const response = await fetchImpl(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify(input),
      signal,
    });
    return readSseStream<ChatStreamEvent>(
      response,
      onEvent,
      (event) =>
        event.type !== 'web_search' &&
        event.type !== 'text_delta' &&
        event.type !== 'thought_delta',
    );
  }
  return {
    selectionQuery(
      bookId: string,
      input: SelectionQueryRequest,
      onEvent: (event: ChatStreamEvent) => void,
      signal?: AbortSignal,
    ) {
      return stream(buildSelectionQueryRoute(bookId), input, onEvent, signal);
    },
    forkFreeChat(threadId: string, signal?: AbortSignal) {
      return requestJson<{ thread: ChatThreadRecord }>(
        buildForkFreeChatRoute(threadId),
        { method: 'POST', body: {}, signal },
      );
    },
    listThreads(bookId?: string, signal?: AbortSignal) {
      const url = bookId
        ? `${CHAT_API_ROUTES.threads}?bookId=${encodeURIComponent(bookId)}`
        : CHAT_API_ROUTES.threads;
      return requestJson<{ threads: ChatThreadRecord[] }>(url, { signal });
    },
    createThread(input: CreateChatThreadRequest, signal?: AbortSignal) {
      return requestJson<{ thread: ChatThreadRecord }>(
        CHAT_API_ROUTES.threads,
        {
          method: 'POST',
          body: input,
          signal,
        },
      );
    },
    getThread(threadId: string, signal?: AbortSignal) {
      return requestJson<{
        thread: ChatThreadRecord;
        messages: ChatMessageRecord[];
      }>(buildChatThreadRoute(threadId), { signal });
    },
    deleteThread(threadId: string, signal?: AbortSignal) {
      return requestJson<{ deletedThreadId: string }>(
        buildChatThreadRoute(threadId),
        { method: 'DELETE', signal },
      );
    },
    openReflectiveDialogue(
      bookId: string,
      input: ReflectiveDialogueRequest = {},
      signal?: AbortSignal,
    ) {
      return requestJson<ReflectiveDialogueResponse>(
        buildReflectiveDialogueRoute(bookId),
        { method: 'POST', body: input, signal },
      );
    },
    cancel(threadId: string, requestId?: string, signal?: AbortSignal) {
      return requestJson<{ canceled: boolean; requestId: string | null }>(
        buildChatCancelRoute(threadId),
        { method: 'POST', body: requestId ? { requestId } : {}, signal },
      );
    },
    saveInsight(
      threadId: string,
      input: SaveInsightRequest,
      signal?: AbortSignal,
    ) {
      return requestJson<SaveInsightResponse>(buildSaveInsightRoute(threadId), {
        method: 'POST',
        body: input,
        signal,
      });
    },
    async sendMessage(
      threadId: string,
      input: SendChatMessageRequest,
      onEvent: (event: ChatStreamEvent) => void,
      signal?: AbortSignal,
    ) {
      return stream(buildChatMessagesRoute(threadId), input, onEvent, signal);
    },
  };
}

export const chatClient = createChatClient();
