import {
  buildChapterCheckpointsRoute,
  buildCheckpointConfirmRoute,
  buildCheckpointDraftRoute,
  buildCheckpointHintRoute,
  buildCheckpointPreviewAdjustRoute,
  buildCheckpointRescueRoute,
  buildCheckpointSubmitRoute,
  buildCheckpointCreateThreadRoute,
  buildCheckpointDeleteThreadRoute,
  buildCheckpointBacktrackThreadRoute,
  buildCheckpointFollowupRoute,
  type ApiErrorCode,
  type BacktrackCheckpointThreadRequest,
  type BacktrackCheckpointThreadResponse,
  type ChapterCheckpointsResponse,
  type CheckpointDraftRequest,
  type CheckpointDraftResponse,
  type CheckpointFollowupStreamEvent,
  type CheckpointHintRequest,
  type CheckpointHintResponse,
  type CheckpointRescueRequest,
  type CheckpointRescueResponse,
  type CheckpointStreamEvent,
  type ConfirmCheckpointRequest,
  type ConfirmCheckpointResponse,
  type CreateCheckpointThreadRequest,
  type CreateCheckpointThreadResponse,
  type DeleteCheckpointThreadResponse,
  type FollowupCheckpointRequest,
  type PreviewCheckpointAdjustRequest,
  type PreviewCheckpointAdjustResponse,
  type SubmitCheckpointRequest,
  type SubmitCheckpointResponse,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';
import { cognitiveRequest } from './cognitive-session-client.ts';
import { readSseStream } from './sse-stream.ts';

export function post<Input, Result>(
  route: (bookId: string, questionId: string) => string,
  { keepalive = false }: { keepalive?: boolean } = {},
) {
  return (
    bookId: string,
    questionId: string,
    body: Input,
    signal?: AbortSignal,
  ) =>
    cognitiveRequest<Result>(
      route(bookId, questionId),
      signal,
      'POST',
      body,
      keepalive,
    );
}

function statusForCode(code: ApiErrorCode | undefined): number {
  switch (code) {
    case 'VALIDATION_ERROR':
      return 400;
    case 'UNAUTHORIZED':
      return 401;
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'SUBMISSION_CONFLICT':
      return 409;
    case 'QUALITY_GATE_FAILED':
    case 'TASK_FAILED':
    case 'ANCHOR_RELOCATE_FAILED':
      return 422;
    case 'RATE_LIMITED':
      return 429;
    case 'UPSTREAM_ERROR':
      return 502;
    case 'MODEL_UNAVAILABLE':
      return 503;
    default:
      return 500;
  }
}

async function submitCheckpointStream(
  bookId: string,
  questionId: string,
  body: SubmitCheckpointRequest,
  signal?: AbortSignal,
  onEvent?: (event: CheckpointStreamEvent) => void,
): Promise<SubmitCheckpointResponse> {
  const response = await fetch(buildCheckpointSubmitRoute(bookId, questionId), {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      accept: 'text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    keepalive: false,
    signal,
  });
  let verdict: SubmitCheckpointResponse | undefined;
  let failure: ApiClientError | undefined;
  let canceled = false;
  try {
    await readSseStream<CheckpointStreamEvent>(
      response,
      (event) => {
        onEvent?.(event);
        if (event.type === 'done') verdict = event.verdict;
        else if (event.type === 'error') {
          const detail = event.error.error;
          failure = new ApiClientError({
            status: statusForCode(detail.code),
            ...detail,
          });
        } else if (event.type === 'canceled') canceled = true;
      },
      (event) =>
        event.type === 'done' ||
        event.type === 'error' ||
        event.type === 'canceled',
    );
  } catch (error) {
    if (error instanceof ApiClientError) throw error;
    if (
      signal?.aborted ||
      (error instanceof DOMException && error.name === 'AbortError') ||
      error instanceof TypeError
    )
      throw error;
    throw new TypeError('网络连接中断，请重试', { cause: error });
  }
  if (failure) throw failure;
  if (canceled || signal?.aborted)
    throw new DOMException('Canceled.', 'AbortError');
  if (!verdict) throw new TypeError('网络连接中断，请重试');
  return verdict;
}

type FollowupDone = Extract<CheckpointFollowupStreamEvent, { type: 'done' }>;

async function followupCheckpointStream(
  bookId: string,
  questionId: string,
  body: FollowupCheckpointRequest,
  signal?: AbortSignal,
  onEvent?: (event: CheckpointFollowupStreamEvent) => void,
): Promise<FollowupDone> {
  const response = await fetch(
    buildCheckpointFollowupRoute(bookId, questionId),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      keepalive: false,
      signal,
    },
  );
  let done: FollowupDone | undefined;
  let failure: ApiClientError | undefined;
  let canceled = false;
  try {
    await readSseStream<CheckpointFollowupStreamEvent>(
      response,
      (event) => {
        onEvent?.(event);
        if (event.type === 'done') done = event;
        else if (event.type === 'error') {
          const detail = event.error.error;
          failure = new ApiClientError({
            status: statusForCode(detail.code),
            ...detail,
          });
        } else if (event.type === 'canceled') canceled = true;
      },
      (event) =>
        event.type === 'done' ||
        event.type === 'error' ||
        event.type === 'canceled',
    );
  } catch (error) {
    if (error instanceof ApiClientError) throw error;
    if (
      signal?.aborted ||
      (error instanceof DOMException && error.name === 'AbortError') ||
      error instanceof TypeError
    )
      throw error;
    throw new TypeError('网络连接中断，请重试', { cause: error });
  }
  if (failure) throw failure;
  if (canceled || signal?.aborted)
    throw new DOMException('Canceled.', 'AbortError');
  if (!done) throw new TypeError('网络连接中断，请重试');
  return done;
}

export const checkpointClient = {
  listChapterCheckpoints: (
    bookId: string,
    chapterId: string,
    signal?: AbortSignal,
  ) =>
    cognitiveRequest<ChapterCheckpointsResponse>(
      buildChapterCheckpointsRoute(bookId, chapterId),
      signal,
    ),
  saveCheckpointDraft: post<CheckpointDraftRequest, CheckpointDraftResponse>(
    buildCheckpointDraftRoute,
    { keepalive: true },
  ),
  requestCheckpointHint: post<CheckpointHintRequest, CheckpointHintResponse>(
    buildCheckpointHintRoute,
  ),
  rescueCheckpoint: post<CheckpointRescueRequest, CheckpointRescueResponse>(
    buildCheckpointRescueRoute,
  ),
  submitCheckpoint: (
    bookId: string,
    questionId: string,
    body: SubmitCheckpointRequest,
    first?: AbortSignal | ((event: CheckpointStreamEvent) => void),
    second?: AbortSignal | ((event: CheckpointStreamEvent) => void),
  ) => {
    const signal =
      typeof first !== 'function' && first
        ? first
        : typeof second !== 'function'
          ? second
          : undefined;
    const onEvent =
      typeof first === 'function'
        ? first
        : typeof second === 'function'
          ? second
          : undefined;
    return submitCheckpointStream(bookId, questionId, body, signal, onEvent);
  },
  previewCheckpointAdjustments: post<
    PreviewCheckpointAdjustRequest,
    PreviewCheckpointAdjustResponse
  >(buildCheckpointPreviewAdjustRoute),
  confirmCheckpoint: post<ConfirmCheckpointRequest, ConfirmCheckpointResponse>(
    buildCheckpointConfirmRoute,
  ),
  createCheckpointThread: post<
    CreateCheckpointThreadRequest,
    CreateCheckpointThreadResponse
  >(buildCheckpointCreateThreadRoute),
  deleteCheckpointThread: (
    bookId: string,
    questionId: string,
    threadId: string,
    signal?: AbortSignal,
  ) =>
    cognitiveRequest<DeleteCheckpointThreadResponse>(
      buildCheckpointDeleteThreadRoute(bookId, questionId, threadId),
      signal,
      'DELETE',
    ),
  backtrackCheckpointThread: (
    bookId: string,
    questionId: string,
    threadId: string,
    body: BacktrackCheckpointThreadRequest,
    signal?: AbortSignal,
  ) =>
    cognitiveRequest<BacktrackCheckpointThreadResponse>(
      buildCheckpointBacktrackThreadRoute(bookId, questionId, threadId),
      signal,
      'POST',
      body,
    ),
  followupCheckpoint: (
    bookId: string,
    questionId: string,
    body: FollowupCheckpointRequest,
    first?: AbortSignal | ((event: CheckpointFollowupStreamEvent) => void),
    second?: AbortSignal | ((event: CheckpointFollowupStreamEvent) => void),
  ) => {
    const signal =
      typeof first !== 'function' && first
        ? first
        : typeof second !== 'function'
          ? second
          : undefined;
    const onEvent =
      typeof first === 'function'
        ? first
        : typeof second === 'function'
          ? second
          : undefined;
    return followupCheckpointStream(bookId, questionId, body, signal, onEvent);
  },
};
