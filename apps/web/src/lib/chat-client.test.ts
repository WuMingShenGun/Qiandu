import { afterEach, expect, it, vi } from 'vitest';
import { ApiClientError } from './auth-client.ts';
import { createChatClient } from './chat-client.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

const sse = (events: readonly object[]) =>
  new Response(
    events
      .map((event) => {
        const type = (event as { type: string }).type;
        return `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
      })
      .join(''),
    {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    },
  );

const message = {
  id: 'assistant',
  threadId: 'thread',
  role: 'assistant',
  content: '回答',
  thought: '思考内容',
  citations: [],
  jumpCards: [],
  webSources: [],
  createdAt: '2026-12-20T00:00:00.000Z',
};

it('keeps thought_delta non-terminal and delivers ordered thought then text events', async () => {
  const response = sse([
    { type: 'thought_delta', text: '先想' },
    { type: 'thought_delta', text: '再答' },
    { type: 'text_delta', text: '回答' },
    { type: 'done', message },
  ]);
  const fetchImpl = vi.fn(async () => response);
  const client = createChatClient({ fetchImpl });
  const events: unknown[] = [];
  await client.sendMessage(
    'thread',
    { requestId: 'r1', content: '问题' },
    (event) => events.push(event),
  );
  expect(events).toEqual([
    { type: 'thought_delta', text: '先想' },
    { type: 'thought_delta', text: '再答' },
    { type: 'text_delta', text: '回答' },
    { type: 'done', message },
  ]);
});

it('does not treat thought_delta as a terminal event on an interrupted stream', async () => {
  const client = createChatClient({
    fetchImpl: vi.fn(async () =>
      sse([{ type: 'thought_delta', text: '思考到一半' }]),
    ),
  });
  await expect(
    client.sendMessage(
      'thread',
      { requestId: 'r2', content: '问题' },
      () => undefined,
    ),
  ).rejects.toThrow('连接中断，请重试。');
});

it('maps pre-stream JSON errors with actionable fields to ApiClientError', async () => {
  const client = createChatClient({
    fetchImpl: vi.fn(async () =>
      Response.json(
        {
          error: {
            code: 'MODEL_UNAVAILABLE',
            category: 'model_unavailable',
            reason: 'acp_auth_required',
            message: 'Login required',
            canSwitchModel: true,
            retryable: false,
          },
        },
        { status: 503 },
      ),
    ),
  });
  const error = await client
    .selectionQuery(
      'book',
      { requestId: 'r3', content: '足够长的选区文字', physicalPage: 1 },
      () => undefined,
    )
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ApiClientError);
  expect(error).toMatchObject({
    status: 503,
    code: 'MODEL_UNAVAILABLE',
    reason: 'acp_auth_required',
    canSwitchModel: true,
    retryable: false,
    message: 'Login required',
  });
});
