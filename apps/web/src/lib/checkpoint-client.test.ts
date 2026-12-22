import { afterEach, expect, it, vi } from 'vitest';
import { ApiClientError } from './auth-client.ts';
import { checkpointClient } from './checkpoint-client.ts';
import { isGenuineNetworkError } from './network-error.ts';
import { postReadingClient } from './post-reading-client.ts';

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

const verdict = {
  eventId: 'event',
  modelUsed: 'reader',
  providerName: 'Local',
  reasoningLevel: 'medium',
  thought: '先核对要点，再给出判定。',
  wholeSuggestedRating: 'good',
  overallFeedback: '答得不错。',
  pointJudgments: [],
  previewDueByObjectId: {},
};

it('keeps only small draft writes alive and measures the encoded body once', async () => {
  const request = vi.fn(async (path: string, _init: RequestInit) =>
    path.endsWith('/submit')
      ? sse([{ type: 'done', verdict }])
      : Response.json({}),
  );
  vi.stubGlobal('fetch', request);
  const toJSON = vi.fn(() => ({ action: 'save_draft', answerText: '草稿' }));
  const draft = { action: 'save_draft' as const, toJSON };
  await checkpointClient.saveCheckpointDraft('book', 'question', draft);
  expect(toJSON).toHaveBeenCalledTimes(1);
  await checkpointClient.saveCheckpointDraft('book', 'question', {
    action: 'save_draft',
    answerText: '书'.repeat(22000),
  });
  const submitted = await checkpointClient.submitCheckpoint(
    'book',
    'question',
    {
      requestId: 'request',
      answerText: '提交',
    },
  );
  expect(submitted).toEqual(verdict);
  expect(request.mock.calls.map(([, init]) => init.keepalive)).toEqual([
    true,
    false,
    false,
  ]);
  const submitCall = request.mock.calls.at(-1)!;
  expect(submitCall[0]).toBe('/v1/books/book/checkpoints/question/submit');
  expect(submitCall[1]).toMatchObject({
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      accept: 'text/event-stream',
      'content-type': 'application/json',
    },
  });
});

it('sends the signal, encoded path and body and retains actionable model errors as HTTP failures', async () => {
  const problem = {
    code: 'MODEL_UNAVAILABLE',
    category: 'model_unavailable',
    reason: 'acp_auth_required',
    message: 'Login required',
    canSwitchModel: true,
    retryable: false,
  };
  const request = vi.fn(async () =>
    Response.json({ error: problem }, { status: 503 }),
  );
  vi.stubGlobal('fetch', request);
  const controller = new AbortController();
  const body = { answerText: 'test', requestId: 'request' };
  const error = await checkpointClient
    .submitCheckpoint('book one', 'q/1', body, controller.signal)
    .catch((cause: unknown) => cause);
  expect(request).toHaveBeenCalledWith(
    '/v1/books/book%20one/checkpoints/q%2F1/submit',
    expect.objectContaining({
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify(body),
    }),
  );
  expect(error).toBeInstanceOf(ApiClientError);
  expect(error).toMatchObject({ ...problem, status: 503 });
  expect(isGenuineNetworkError(error, false)).toBe(false);
});

it('keeps post-reading draft flushes alive without applying keepalive to transitions', async () => {
  const request = vi.fn(async (_path: string, _init: RequestInit) =>
    Response.json({}),
  );
  vi.stubGlobal('fetch', request);
  await postReadingClient.step(
    'book',
    'chapter',
    { step: 'free_recall', action: 'save_draft', answerText: '草稿' },
    { keepalive: true },
  );
  const { signal } = new AbortController();
  await postReadingClient.step(
    'book',
    'chapter',
    { step: 'free_recall', action: 'skip' },
    { signal },
  );
  expect(
    request.mock.calls.map(([, init]) => [init.keepalive, init.signal]),
  ).toEqual([
    [true, undefined],
    [false, signal],
  ]);
});

it('streams thought, feedback and status before resolving the done verdict', async () => {
  const events = [
    { type: 'thought_delta', text: '先核对答案。' },
    { type: 'thought_delta', text: '再整理判定。' },
    { type: 'text_delta', text: '自然语言反馈。' },
    { type: 'status', message: '正在整理逐点判定与复习排期…' },
    { type: 'done', verdict },
  ];
  const request = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) => sse(events),
  );
  vi.stubGlobal('fetch', request);
  const seen: unknown[] = [];
  const controller = new AbortController();
  const result = await checkpointClient.submitCheckpoint(
    'book',
    'question',
    { requestId: 'request', answerText: '回答' },
    controller.signal,
    (event) => seen.push(event),
  );
  expect(result).toEqual(verdict);
  expect(seen).toEqual(events);
  // Callers using the legacy (book, question, body, onEvent, signal) order work too.
  const seenLegacy: unknown[] = [];
  await checkpointClient.submitCheckpoint(
    'book',
    'question',
    { requestId: 'request', answerText: '回答' },
    (event) => seenLegacy.push(event),
    controller.signal,
  );
  expect(seenLegacy).toEqual(events);
  expect(request.mock.calls[0]?.[1]).toMatchObject({
    signal: controller.signal,
    keepalive: false,
  });
});

it('maps SSE error events to actionable ApiClientError and canceled to AbortError', async () => {
  const errorEvent = {
    type: 'error',
    error: {
      error: {
        code: 'QUALITY_GATE_FAILED',
        category: 'task_failed',
        message: 'Invalid or ungrounded learning output.',
        retryable: true,
        requestId: 'req-1',
      },
    },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => sse([errorEvent])),
  );
  const failed = await checkpointClient
    .submitCheckpoint('book', 'question', {
      requestId: 'req-1',
      answerText: '回答',
    })
    .catch((cause: unknown) => cause);
  expect(failed).toBeInstanceOf(ApiClientError);
  expect(failed).toMatchObject({
    status: 422,
    code: 'QUALITY_GATE_FAILED',
    category: 'task_failed',
    message: 'Invalid or ungrounded learning output.',
    retryable: true,
    requestId: 'req-1',
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => sse([{ type: 'canceled', reason: 'canceled' }])),
  );
  const canceled = await checkpointClient
    .submitCheckpoint('book', 'question', {
      requestId: 'req-2',
      answerText: '回答',
    })
    .catch((cause: unknown) => cause);
  expect(canceled).toMatchObject({ name: 'AbortError' });
});

it('reports an interrupted stream as a network error while preserving received thought', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      sse([
        { type: 'thought_delta', text: '还没有完成' },
        { type: 'text_delta', text: '正在回答' },
      ]),
    ),
  );
  const seen: unknown[] = [];
  const error = await checkpointClient
    .submitCheckpoint(
      'book',
      'question',
      { requestId: 'req-3', answerText: '回答' },
      (event) => seen.push(event),
    )
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(TypeError);
  expect((error as Error).message).toBe('网络连接中断，请重试');
  expect(seen).toHaveLength(2);
});

it('calls thread create, delete and backtrack routes with encoded ids and bodies', async () => {
  const request = vi.fn(async (_path: string, _init: RequestInit) =>
    Response.json({ ok: true }),
  );
  vi.stubGlobal('fetch', request);
  const controller = new AbortController();
  await checkpointClient.createCheckpointThread(
    'book one',
    'q/1',
    { title: '新对话' },
    controller.signal,
  );
  await checkpointClient.deleteCheckpointThread(
    'book one',
    'q/1',
    'thread/1',
    controller.signal,
  );
  await checkpointClient.backtrackCheckpointThread(
    'book one',
    'q/1',
    'thread/1',
    { messageId: 'm1' },
    controller.signal,
  );
  expect(request.mock.calls.map(([path, init]) => [path, init.method])).toEqual(
    [
      ['/v1/books/book%20one/checkpoints/q%2F1/threads', 'POST'],
      ['/v1/books/book%20one/checkpoints/q%2F1/threads/thread%2F1', 'DELETE'],
      [
        '/v1/books/book%20one/checkpoints/q%2F1/threads/thread%2F1/backtrack',
        'POST',
      ],
    ],
  );
  expect(request.mock.calls[0]?.[1]).toMatchObject({
    signal: controller.signal,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '新对话' }),
  });
  expect(request.mock.calls[1]?.[1]).toMatchObject({
    signal: controller.signal,
    credentials: 'same-origin',
    body: undefined,
  });
  expect(request.mock.calls[2]?.[1]).toMatchObject({
    signal: controller.signal,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId: 'm1' }),
  });
});

it('streams followup events and returns the done message payload in both argument orders', async () => {
  const done = {
    type: 'done',
    threadId: 'thread-1',
    thread: { id: 'thread-1', messages: [] },
    userMessage: { id: 'u1', role: 'user', intent: 'followup' },
    assistantMessage: { id: 'a1', role: 'assistant', intent: 'tutor_reply' },
  };
  const events = [
    { type: 'thought_delta', text: '先回忆判定。' },
    { type: 'text_delta', text: '这里是解释。' },
    { type: 'status', message: '正在回答追问…' },
    done,
  ];
  const request = vi.fn(
    async (_input: RequestInfo | URL, _init?: RequestInit) => sse(events),
  );
  vi.stubGlobal('fetch', request);
  const seen: unknown[] = [];
  const controller = new AbortController();
  const result = await checkpointClient.followupCheckpoint(
    'book',
    'question',
    { threadId: 'thread-1', question: '为什么？', requestId: 'req-1' },
    controller.signal,
    (event) => seen.push(event),
  );
  expect(result).toEqual(done);
  expect(seen).toEqual(events);
  expect(request.mock.calls[0]?.[0]).toBe(
    '/v1/books/book/checkpoints/question/followup',
  );
  expect(request.mock.calls[0]?.[1]).toMatchObject({
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      accept: 'text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      threadId: 'thread-1',
      question: '为什么？',
      requestId: 'req-1',
    }),
    signal: controller.signal,
    keepalive: false,
  });
  const seenLegacy: unknown[] = [];
  await checkpointClient.followupCheckpoint(
    'book',
    'question',
    { threadId: 'thread-1', question: '再说说？', requestId: 'req-2' },
    (event) => seenLegacy.push(event),
    controller.signal,
  );
  expect(seenLegacy).toEqual(events);
});

it('maps followup HTTP, SSE error, canceled and interrupted streams like submit', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        {
          error: {
            code: 'NOT_FOUND',
            category: 'validation',
            message: 'Checkpoint thread not found.',
            retryable: false,
          },
        },
        { status: 404 },
      ),
    ),
  );
  const notFound = await checkpointClient
    .followupCheckpoint('book', 'question', {
      threadId: 'missing',
      question: '追问',
      requestId: 'req-1',
    })
    .catch((cause: unknown) => cause);
  expect(notFound).toBeInstanceOf(ApiClientError);
  expect(notFound).toMatchObject({
    status: 404,
    code: 'NOT_FOUND',
    message: 'Checkpoint thread not found.',
  });

  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      sse([
        {
          type: 'error',
          error: {
            error: {
              code: 'QUALITY_GATE_FAILED',
              category: 'task_failed',
              message: '模型回答失败',
              retryable: true,
            },
          },
        },
      ]),
    ),
  );
  const failed = await checkpointClient
    .followupCheckpoint('book', 'question', {
      threadId: 'thread-1',
      question: '追问',
      requestId: 'req-2',
    })
    .catch((cause: unknown) => cause);
  expect(failed).toBeInstanceOf(ApiClientError);
  expect(failed).toMatchObject({
    status: 422,
    code: 'QUALITY_GATE_FAILED',
    message: '模型回答失败',
  });

  vi.stubGlobal(
    'fetch',
    vi.fn(async () => sse([{ type: 'canceled', reason: 'canceled' }])),
  );
  const canceled = await checkpointClient
    .followupCheckpoint('book', 'question', {
      threadId: 'thread-1',
      question: '追问',
      requestId: 'req-3',
    })
    .catch((cause: unknown) => cause);
  expect(canceled).toMatchObject({ name: 'AbortError' });

  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      sse([
        { type: 'thought_delta', text: '未完成' },
        { type: 'text_delta', text: '半截回答' },
      ]),
    ),
  );
  const seen: unknown[] = [];
  const interrupted = await checkpointClient
    .followupCheckpoint(
      'book',
      'question',
      { threadId: 'thread-1', question: '追问', requestId: 'req-4' },
      (event) => seen.push(event),
    )
    .catch((cause: unknown) => cause);
  expect(interrupted).toBeInstanceOf(TypeError);
  expect((interrupted as Error).message).toBe('网络连接中断，请重试');
  expect(seen).toHaveLength(2);
});
