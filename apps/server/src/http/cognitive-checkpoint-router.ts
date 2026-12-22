import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  COGNITIVE_CHECKPOINT_API_ROUTES,
  REASONING_LEVELS,
  type ApiErrorBody,
  type CheckpointFollowupStreamEvent,
  type CheckpointStreamEvent,
  type PointAdjustmentAction,
  type ReasoningLevel,
  type SubmitCheckpointRequest,
} from '@qiandu/shared';
import { createCheckpointService } from '../cognitive/checkpoint-service.ts';
import type { PrepRuntime } from '../cognitive/prep-pipeline.ts';
import { sessionError } from '../cognitive/reading-progress-service.ts';
import { LibraryServiceError } from '../library/book-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { fields, parseLocalTime, validId } from './cognitive-session-input.ts';
import { matchRoute } from './cognitive-session-router.ts';
import { readJsonBody } from './json-body.ts';

type CheckpointService = ReturnType<typeof createCheckpointService>;

function invalid(): never {
  return sessionError(400, 'Invalid checkpoint request.');
}

function streamErrorBody(error: unknown): ApiErrorBody {
  if (error instanceof ModelServiceError)
    return {
      error: {
        code: error.code,
        category: error.category,
        message: error.message,
        retryable: error.retryable,
        ...(error.requestId !== undefined
          ? { requestId: error.requestId }
          : {}),
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
        ...(error.canSwitchModel !== undefined
          ? { canSwitchModel: error.canSwitchModel }
          : {}),
        ...(error.reason ? { reason: error.reason } : {}),
      },
    };
  if (error instanceof LibraryServiceError)
    return {
      error: {
        code: error.code,
        category: error.category,
        message: error.message,
        retryable: error.retryable,
      },
    };
  return {
    error: {
      code: 'INTERNAL_ERROR',
      category: 'network',
      message: 'Internal server error.',
      retryable: false,
    },
  };
}

async function submitStream(
  res: ServerResponse,
  service: CheckpointService,
  bookId: string,
  questionId: string,
  input: SubmitCheckpointRequest,
  respond: ApiResponseHelpers,
): Promise<true> {
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded)
      controller.abort(new DOMException('Client disconnected.', 'AbortError'));
  });
  const startStream = () => {
    if (res.headersSent) return;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      connection: 'keep-alive',
    });
  };
  const writeEvent = (event: CheckpointStreamEvent) => {
    if (res.destroyed) return;
    startStream();
    const json = JSON.stringify(event);
    res.write(
      `event: ${event.type}\ndata: ${respond.redactSse ? respond.redactSse(json) : json}\n\n`,
    );
  };
  try {
    const result = await service.submit(bookId, questionId, input, {
      signal: controller.signal,
      onEvent: (event) => {
        if (!controller.signal.aborted && !res.destroyed) writeEvent(event);
      },
    });
    if (controller.signal.aborted)
      throw (
        controller.signal.reason ?? new DOMException('Canceled.', 'AbortError')
      );
    writeEvent({
      type: 'done',
      verdict: result.verdict,
      threadId: result.threadId,
      thread: result.thread,
      messages: result.messages,
    });
    if (!res.destroyed) res.end();
  } catch (error) {
    if (res.destroyed) return true;
    const canceled =
      controller.signal.aborted ||
      (error instanceof ModelServiceError && error.statusCode === 499) ||
      (error instanceof Error && error.name === 'AbortError');
    if (!res.headersSent && !canceled) throw error;
    if (canceled) writeEvent({ type: 'canceled', reason: 'canceled' });
    else writeEvent({ type: 'error', error: streamErrorBody(error) });
    if (!res.destroyed) res.end();
  }
  return true;
}
async function followupStream(
  res: ServerResponse,
  service: CheckpointService,
  bookId: string,
  questionId: string,
  input: Parameters<CheckpointService['followup']>[2],
  respond: ApiResponseHelpers,
): Promise<true> {
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded)
      controller.abort(new DOMException('Client disconnected.', 'AbortError'));
  });
  const startStream = () => {
    if (res.headersSent) return;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      connection: 'keep-alive',
    });
  };
  const writeEvent = (
    event: CheckpointFollowupStreamEvent | CheckpointStreamEvent,
  ) => {
    if (res.destroyed) return;
    startStream();
    const json = JSON.stringify(event);
    res.write(
      `event: ${event.type}\ndata: ${respond.redactSse ? respond.redactSse(json) : json}\n\n`,
    );
  };
  try {
    const result = await service.followup(bookId, questionId, input, {
      signal: controller.signal,
      onEvent: (event) => {
        if (!controller.signal.aborted && !res.destroyed) writeEvent(event);
      },
    });
    if (controller.signal.aborted)
      throw (
        controller.signal.reason ?? new DOMException('Canceled.', 'AbortError')
      );
    writeEvent({
      type: 'done',
      threadId: result.threadId,
      thread: result.thread,
      userMessage: result.userMessage,
      assistantMessage: result.assistantMessage,
    });
    if (!res.destroyed) res.end();
  } catch (error) {
    if (res.destroyed) return true;
    const canceled =
      controller.signal.aborted ||
      (error instanceof ModelServiceError && error.statusCode === 499) ||
      (error instanceof Error && error.name === 'AbortError');
    if (!res.headersSent && !canceled) throw error;
    if (canceled) writeEvent({ type: 'canceled', reason: 'canceled' });
    else writeEvent({ type: 'error', error: streamErrorBody(error) });
    if (!res.destroyed) res.end();
  }
  return true;
}

async function readMaybeJsonBody(
  req: IncomingMessage,
  optional: boolean,
): Promise<Record<string, unknown>> {
  if (!optional) return readJsonBody(req);
  const contentType = req.headers['content-type'];
  const contentLength = req.headers['content-length'];
  const transferEncoding = req.headers['transfer-encoding'];
  const hasBody =
    contentType !== undefined ||
    (contentLength !== undefined && contentLength !== '0') ||
    transferEncoding !== undefined;
  return hasBody ? readJsonBody(req) : {};
}

export function reasoning(value: unknown): value is ReasoningLevel {
  return REASONING_LEVELS.some((level) => value === level);
}
export function parseAdjustments(value: unknown) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const actions: Record<string, PointAdjustmentAction> = Object.create(null);
  for (const [id, action] of Object.entries(value)) {
    if (
      !validId(id) ||
      (action !== 'accept' &&
        action !== 'disable' &&
        action !== 'downgrade_one')
    )
      invalid();
    actions[id] = action;
  }
  return actions;
}
export async function handleCheckpointRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  search: URLSearchParams,
  runtime: PrepRuntime,
  respond: ApiResponseHelpers,
) {
  const list = matchRoute(
    pathname,
    COGNITIVE_CHECKPOINT_API_ROUTES.checkpoints,
  );
  const draft = matchRoute(pathname, COGNITIVE_CHECKPOINT_API_ROUTES.draft);
  const hint = matchRoute(pathname, COGNITIVE_CHECKPOINT_API_ROUTES.hint);
  const rescue = matchRoute(pathname, COGNITIVE_CHECKPOINT_API_ROUTES.rescue);
  const submit = matchRoute(pathname, COGNITIVE_CHECKPOINT_API_ROUTES.submit);
  const preview = matchRoute(
    pathname,
    COGNITIVE_CHECKPOINT_API_ROUTES.previewAdjust,
  );
  const confirm = matchRoute(pathname, COGNITIVE_CHECKPOINT_API_ROUTES.confirm);
  const createThread = matchRoute(
    pathname,
    COGNITIVE_CHECKPOINT_API_ROUTES.createThread,
  );
  const deleteThread = matchRoute(
    pathname,
    COGNITIVE_CHECKPOINT_API_ROUTES.deleteThread,
  );
  const backtrackThread = matchRoute(
    pathname,
    COGNITIVE_CHECKPOINT_API_ROUTES.backtrackThread,
  );
  const followup = matchRoute(
    pathname,
    COGNITIVE_CHECKPOINT_API_ROUTES.followup,
  );
  const route =
    list ??
    draft ??
    hint ??
    rescue ??
    submit ??
    preview ??
    confirm ??
    createThread ??
    deleteThread ??
    backtrackThread ??
    followup;
  if (!route) return false;
  if (search.size) invalid();
  const allowedMethod = list
    ? method === 'GET' || method === 'HEAD'
    : deleteThread
      ? method === 'DELETE'
      : method === 'POST';
  if (!allowedMethod) sessionError(405, 'Unsupported checkpoint method.');
  const service = createCheckpointService(runtime);
  const bookId = route[0]!;
  const questionId = route[1]!;
  const send = (payload: unknown) => {
    respond.sendJson(res, 200, payload, { headOnly: method === 'HEAD' });
    return true;
  };
  if (list) return send(service.list(bookId, list[1]!));
  if (deleteThread)
    return send(service.deleteThread(bookId, questionId, deleteThread[2]!));
  const body = await readMaybeJsonBody(req, !!createThread);
  const fieldsOrEmpty = (value: Record<string, unknown>, allowed: string[]) => {
    if (Object.keys(value).length === 0) return;
    fields(value, allowed);
  };
  const {
    action,
    sessionId,
    answerText,
    requestId,
    model,
    providerId,
    reasoningLevel,
    level,
    eventId,
    downgradeAll,
    updateConfirmed,
    threadId,
    mode,
    messageId,
    title,
    question,
  } = body;
  const time = parseLocalTime(body);
  const common = ['localDay', 'tzOffset'];
  if (sessionId !== undefined && !validId(sessionId)) invalid();
  if (draft) {
    fields(body, [...common, 'sessionId', 'action', 'answerText']);
    if (
      action !== 'save_draft' &&
      action !== 'skip' &&
      action !== 'later' &&
      action !== 'previewing' &&
      action !== 'answering'
    )
      invalid();
    if (answerText !== undefined && typeof answerText !== 'string') invalid();
    if (action === 'save_draft' && answerText === undefined) invalid();
    return send(
      service.draft(bookId, questionId, {
        ...time,
        sessionId,
        action,
        answerText,
      }),
    );
  }
  if (createThread) {
    fieldsOrEmpty(body, [...common, 'sessionId', 'title']);
    if (sessionId !== undefined && !validId(sessionId)) invalid();
    if (
      title !== undefined &&
      (typeof title !== 'string' || !title.trim() || title.length > 80)
    )
      invalid();
    return send(
      service.createThread(bookId, questionId, {
        ...time,
        sessionId,
        title,
      }),
    );
  }
  if (backtrackThread) {
    fields(body, [...common, 'messageId']);
    if (!validId(messageId)) invalid();
    return send(
      service.backtrackThread(bookId, questionId, backtrackThread[2]!, {
        ...time,
        messageId,
      }),
    );
  }
  if (preview || confirm) {
    fields(body, [
      ...common,
      'eventId',
      'adjustments',
      'downgradeAll',
      ...(confirm
        ? ['requestId', 'sessionId', 'updateConfirmed', 'threadId']
        : []),
    ]);
    if (
      !validId(eventId) ||
      (downgradeAll !== undefined && typeof downgradeAll !== 'boolean') ||
      (updateConfirmed !== undefined && typeof updateConfirmed !== 'boolean')
    )
      invalid();
    const input = {
      ...time,
      eventId,
      downgradeAll,
      adjustments: parseAdjustments(body.adjustments),
    };
    if (preview) return send(service.preview(bookId, questionId, input));
    if (!validId(requestId)) invalid();
    const confirmedThreadId = threadId === undefined ? undefined : threadId;
    if (confirmedThreadId !== undefined && !validId(confirmedThreadId))
      invalid();
    return send(
      service.confirm(bookId, questionId, {
        ...input,
        requestId,
        sessionId,
        updateConfirmed,
        ...(confirmedThreadId === undefined
          ? {}
          : { threadId: confirmedThreadId }),
      }),
    );
  }
  if (followup) {
    fields(body, [
      ...common,
      'sessionId',
      'requestId',
      'model',
      'providerId',
      'reasoningLevel',
      'threadId',
      'question',
    ]);
    if (
      !validId(requestId) ||
      !validId(threadId) ||
      typeof question !== 'string' ||
      !question.trim() ||
      (model !== undefined && (typeof model !== 'string' || !model.trim())) ||
      (providerId !== undefined && !validId(providerId)) ||
      (reasoningLevel !== undefined && !reasoning(reasoningLevel))
    )
      invalid();
    return followupStream(
      res,
      service,
      bookId,
      questionId,
      {
        ...time,
        sessionId,
        requestId,
        model,
        providerId,
        reasoningLevel,
        threadId,
        question,
      },
      respond,
    );
  }
  fields(body, [
    ...common,
    'sessionId',
    'requestId',
    'model',
    'providerId',
    'reasoningLevel',
    ...(submit ? ['answerText', 'threadId', 'mode'] : hint ? ['level'] : []),
  ]);
  if (
    !validId(requestId) ||
    (model !== undefined && (typeof model !== 'string' || !model.trim())) ||
    (providerId !== undefined && !validId(providerId)) ||
    (reasoningLevel !== undefined && !reasoning(reasoningLevel)) ||
    (threadId !== undefined && !validId(threadId)) ||
    (mode !== undefined && mode !== 'answer' && mode !== 'supplement_regrade')
  )
    invalid();
  const input = {
    ...time,
    sessionId,
    requestId,
    model,
    providerId,
    reasoningLevel,
  };
  if (submit) {
    if (typeof answerText !== 'string' || !answerText.trim()) invalid();
    return submitStream(
      res,
      service,
      bookId,
      questionId,
      {
        ...input,
        answerText,
        ...(threadId !== undefined ? { threadId } : {}),
        ...(mode !== undefined ? { mode } : {}),
      },
      respond,
    );
  }
  if (
    level !== undefined &&
    level !== 'direction' &&
    level !== 'keywords' &&
    level !== 'half_answer' &&
    level !== 'full_answer'
  )
    invalid();
  return send(
    await service.hint(bookId, questionId, { ...input, level }, !!rescue),
  );
}
