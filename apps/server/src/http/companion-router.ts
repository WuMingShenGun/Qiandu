import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  COMPANION_API_ROUTES,
  COMPANION_INTENSITIES,
  COMPANION_STANCE_KEYS,
  COMPANION_TRACK_MODES,
  COMPANION_TURN_ACTIONS,
  REASONING_LEVELS,
  type ApiErrorBody,
  type CompanionCancelResponse,
  type CompanionConfirmRequest,
  type CompanionCreateThreadRequest,
  type CompanionSelectionQuote,
  type CompanionStreamEvent,
  type CompanionTurnRequest,
  type CompanionUpdateThreadRequest,
  type QuoteAnchor,
} from '@qiandu/shared';
import type { CompanionService } from '../cognitive/companion-service.ts';
import { sessionError } from '../cognitive/reading-progress-service.ts';
import { LibraryServiceError } from '../library/book-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { matchRoute } from './cognitive-session-router.ts';
import { readJsonBody } from './json-body.ts';

function invalid(message: string): never {
  return sessionError(400, message);
}

function methodNotAllowed(): never {
  throw new ModelServiceError({
    statusCode: 405,
    code: 'VALIDATION_ERROR',
    category: 'network',
    message: '不支持此请求方法。',
  });
}

function noQuery(search: URLSearchParams) {
  if (search.size > 0) invalid('此接口不接受查询参数。');
}

function only(body: Record<string, unknown>, allowed: readonly string[]) {
  for (const key of Object.keys(body))
    if (!allowed.includes(key)) invalid(`未知字段：${key}。`);
}

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    !value.includes('/') &&
    !value.includes('\0')
  );
}

function optionalId(body: Record<string, unknown>, key: string) {
  const value = body[key];
  if (value === undefined) return undefined;
  if (!validId(value)) invalid(`${key} 无效。`);
  return value;
}

function optionalString(body: Record<string, unknown>, key: string) {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${key} 必须是文本。`);
  return value;
}

function optionalPage(body: Record<string, unknown>, key: string) {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    invalid('页码无效。');
  return value;
}

function parseCreate(
  body: Record<string, unknown>,
): CompanionCreateThreadRequest {
  only(body, ['chapterId', 'physicalPage', 'title', 'trackMode', 'intensity']);
  const chapterId = optionalId(body, 'chapterId');
  const physicalPage = optionalPage(body, 'physicalPage');
  const title = optionalString(body, 'title');
  const trackMode = optionalString(body, 'trackMode');
  if (
    trackMode !== undefined &&
    !(COMPANION_TRACK_MODES as readonly string[]).includes(trackMode)
  )
    invalid('trackMode 无效。');
  const intensity = optionalString(body, 'intensity');
  if (
    intensity !== undefined &&
    !(COMPANION_INTENSITIES as readonly string[]).includes(intensity)
  )
    invalid('intensity 无效。');
  return {
    ...(chapterId !== undefined ? { chapterId } : {}),
    ...(physicalPage !== undefined ? { physicalPage } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(trackMode !== undefined
      ? { trackMode: trackMode as CompanionCreateThreadRequest['trackMode'] }
      : {}),
    ...(intensity !== undefined
      ? { intensity: intensity as CompanionCreateThreadRequest['intensity'] }
      : {}),
  };
}

function parseUpdate(
  body: Record<string, unknown>,
): CompanionUpdateThreadRequest {
  only(body, ['title', 'trackMode', 'intensity', 'chapterId', 'physicalPage']);
  if (Object.keys(body).length === 0) invalid('至少提供一个更新字段。');
  const chapterId = optionalId(body, 'chapterId');
  const physicalPage = optionalPage(body, 'physicalPage');
  const title = optionalString(body, 'title');
  if (title !== undefined && !title.trim()) invalid('title 不能为空。');
  const trackMode = optionalString(body, 'trackMode');
  if (
    trackMode !== undefined &&
    !(COMPANION_TRACK_MODES as readonly string[]).includes(trackMode)
  )
    invalid('trackMode 无效。');
  const intensity = optionalString(body, 'intensity');
  if (
    intensity !== undefined &&
    !(COMPANION_INTENSITIES as readonly string[]).includes(intensity)
  )
    invalid('intensity 无效。');
  return {
    ...(chapterId !== undefined ? { chapterId } : {}),
    ...(physicalPage !== undefined ? { physicalPage } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(trackMode !== undefined
      ? { trackMode: trackMode as CompanionUpdateThreadRequest['trackMode'] }
      : {}),
    ...(intensity !== undefined
      ? { intensity: intensity as CompanionUpdateThreadRequest['intensity'] }
      : {}),
  };
}

function parseSelectionQuote(value: unknown): CompanionSelectionQuote {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid('selectionQuote 无效。');
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.content !== 'string' ||
    !raw.content.trim() ||
    raw.content.length > 4000
  )
    invalid('selectionQuote.content 无效。');
  if (
    typeof raw.physicalPage !== 'number' ||
    !Number.isSafeInteger(raw.physicalPage) ||
    raw.physicalPage < 1
  )
    invalid('selectionQuote.physicalPage 无效。');
  let anchor: QuoteAnchor | undefined;
  if (raw.anchor !== undefined && raw.anchor !== null) {
    if (typeof raw.anchor !== 'object' || Array.isArray(raw.anchor))
      invalid('selectionQuote.anchor 无效。');
    const a = raw.anchor as Record<string, unknown>;
    if (
      a.kind !== 'quote' ||
      typeof a.physicalPage !== 'number' ||
      !Number.isSafeInteger(a.physicalPage) ||
      a.physicalPage < 1 ||
      typeof a.printedPage !== 'string' ||
      (a.layerType !== 'native' && a.layerType !== 'ocr') ||
      typeof a.startOffset !== 'number' ||
      !Number.isSafeInteger(a.startOffset) ||
      a.startOffset < 0 ||
      typeof a.endOffset !== 'number' ||
      !Number.isSafeInteger(a.endOffset) ||
      a.endOffset < a.startOffset ||
      typeof a.quote !== 'string'
    )
      invalid('selectionQuote.anchor 无效。');
    anchor = {
      kind: 'quote',
      physicalPage: a.physicalPage,
      printedPage: a.printedPage,
      layerType: a.layerType,
      startOffset: a.startOffset,
      endOffset: a.endOffset,
      quote: a.quote,
      contextBefore: typeof a.contextBefore === 'string' ? a.contextBefore : '',
      contextAfter: typeof a.contextAfter === 'string' ? a.contextAfter : '',
    };
  }
  return {
    content: raw.content.trim(),
    physicalPage: raw.physicalPage,
    ...(anchor ? { anchor } : {}),
  };
}

function parseTurn(body: Record<string, unknown>): CompanionTurnRequest {
  only(body, [
    'requestId',
    'action',
    'text',
    'stanceKey',
    'currentPhysicalPage',
    'modelId',
    'reasoningLevel',
    'chapterId',
    'selectionQuote',
    'noteId',
  ]);
  const requestId = body.requestId;
  if (
    typeof requestId !== 'string' ||
    !requestId.trim() ||
    requestId.trim().length > 200
  )
    invalid('requestId 必须是 1 至 200 字符的非空文本。');
  const action = body.action;
  if (action !== undefined) {
    if (
      typeof action !== 'string' ||
      !(COMPANION_TURN_ACTIONS as readonly string[]).includes(action)
    )
      invalid('action 无效。');
  }
  const text = body.text;
  if (text !== undefined && typeof text !== 'string')
    invalid('text 必须是文本。');
  const stanceKey = body.stanceKey;
  if (stanceKey !== undefined) {
    if (
      typeof stanceKey !== 'string' ||
      !(COMPANION_STANCE_KEYS as readonly string[]).includes(stanceKey)
    )
      invalid('stanceKey 无效。');
  }
  const currentPhysicalPage = body.currentPhysicalPage;
  if (
    currentPhysicalPage !== undefined &&
    (typeof currentPhysicalPage !== 'number' ||
      !Number.isSafeInteger(currentPhysicalPage) ||
      currentPhysicalPage < 1)
  )
    invalid('页码无效。');
  const modelId = body.modelId;
  if (modelId !== undefined && !validId(modelId)) invalid('modelId 无效。');
  const reasoningLevel = body.reasoningLevel;
  if (
    reasoningLevel !== undefined &&
    (typeof reasoningLevel !== 'string' ||
      !(REASONING_LEVELS as readonly string[]).includes(reasoningLevel))
  )
    invalid('思考档位无效。');
  const chapterId = optionalId(body, 'chapterId');
  const selectionQuote =
    body.selectionQuote === undefined
      ? undefined
      : parseSelectionQuote(body.selectionQuote);
  const noteId = optionalId(body, 'noteId');
  return {
    requestId: requestId.trim(),
    ...(action !== undefined
      ? { action: action as CompanionTurnRequest['action'] }
      : {}),
    ...(text !== undefined ? { text } : {}),
    ...(stanceKey !== undefined
      ? { stanceKey: stanceKey as CompanionTurnRequest['stanceKey'] }
      : {}),
    ...(currentPhysicalPage !== undefined
      ? { currentPhysicalPage: currentPhysicalPage as number }
      : {}),
    ...(modelId !== undefined ? { modelId: modelId as string } : {}),
    ...(reasoningLevel !== undefined
      ? {
          reasoningLevel:
            reasoningLevel as CompanionTurnRequest['reasoningLevel'],
        }
      : {}),
    ...(chapterId !== undefined ? { chapterId } : {}),
    ...(selectionQuote !== undefined ? { selectionQuote } : {}),
    ...(noteId !== undefined ? { noteId } : {}),
  };
}

function parseConfirm(body: Record<string, unknown>): CompanionConfirmRequest {
  only(body, [
    'eventId',
    'requestId',
    'adjustments',
    'downgradeAll',
    'updateConfirmed',
  ]);
  if (!validId(body.eventId)) invalid('eventId 无效。');
  const requestId = body.requestId;
  if (
    typeof requestId !== 'string' ||
    !requestId.trim() ||
    requestId.trim().length > 200
  )
    invalid('requestId 必须是 1 至 200 字符的非空文本。');
  let adjustments:
    Record<string, 'accept' | 'downgrade_one' | 'disable'> | undefined;
  if (body.adjustments !== undefined) {
    if (
      !body.adjustments ||
      typeof body.adjustments !== 'object' ||
      Array.isArray(body.adjustments)
    )
      invalid('adjustments 无效。');
    const parsed: Record<string, 'accept' | 'downgrade_one' | 'disable'> = {};
    for (const [objectId, action] of Object.entries(
      body.adjustments as Record<string, unknown>,
    )) {
      if (
        !validId(objectId) ||
        (action !== 'accept' &&
          action !== 'downgrade_one' &&
          action !== 'disable')
      )
        invalid('adjustments 无效。');
      parsed[objectId] = action;
    }
    adjustments = parsed;
  }
  if (body.downgradeAll !== undefined && typeof body.downgradeAll !== 'boolean')
    invalid('downgradeAll 必须是布尔值。');
  if (
    body.updateConfirmed !== undefined &&
    typeof body.updateConfirmed !== 'boolean'
  )
    invalid('updateConfirmed 必须是布尔值。');
  return {
    eventId: body.eventId,
    requestId: requestId.trim(),
    ...(adjustments ? { adjustments } : {}),
    ...(body.downgradeAll !== undefined
      ? { downgradeAll: body.downgradeAll }
      : {}),
    ...(body.updateConfirmed !== undefined
      ? { updateConfirmed: body.updateConfirmed }
      : {}),
  };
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

async function readBody(
  req: IncomingMessage,
  rejectEmptyBody: boolean,
): Promise<Record<string, unknown>> {
  return readJsonBody(req, undefined, {
    rejectDuplicateKeys: true,
    rejectEmptyBody,
  });
}

export async function handleCompanionRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  search: URLSearchParams,
  service: CompanionService,
  respond: ApiResponseHelpers,
): Promise<boolean> {
  const threads = matchRoute(pathname, COMPANION_API_ROUTES.threads);
  if (threads) {
    const [bookId] = threads;
    if (method === 'GET' || method === 'HEAD') {
      noQuery(search);
      respond.sendJson(res, 200, service.listThreads(bookId!), {
        headOnly: method === 'HEAD',
      });
      return true;
    }
    if (method === 'POST') {
      noQuery(search);
      const body = await readBody(req, true);
      respond.sendJson(
        res,
        201,
        service.createThread(bookId!, parseCreate(body)),
      );
      return true;
    }
    methodNotAllowed();
  }

  const thread = matchRoute(pathname, COMPANION_API_ROUTES.thread);
  if (thread) {
    const [bookId, threadId] = thread;
    if (method === 'GET' || method === 'HEAD') {
      noQuery(search);
      respond.sendJson(res, 200, service.getThread(bookId!, threadId!), {
        headOnly: method === 'HEAD',
      });
      return true;
    }
    if (method === 'PATCH') {
      noQuery(search);
      const body = await readBody(req, true);
      respond.sendJson(
        res,
        200,
        service.updateThread(bookId!, threadId!, parseUpdate(body)),
      );
      return true;
    }
    if (method === 'DELETE') {
      noQuery(search);
      respond.sendJson(res, 200, service.deleteThread(bookId!, threadId!));
      return true;
    }
    methodNotAllowed();
  }

  const backtrack = matchRoute(pathname, COMPANION_API_ROUTES.backtrack);
  if (backtrack) {
    if (method !== 'POST') methodNotAllowed();
    const [bookId, threadId] = backtrack;
    noQuery(search);
    const body = await readBody(req, true);
    only(body, ['beforeMessageId']);
    if (!validId(body.beforeMessageId)) invalid('beforeMessageId 无效。');
    respond.sendJson(
      res,
      201,
      service.backtrack(bookId!, threadId!, {
        beforeMessageId: body.beforeMessageId as string,
      }),
    );
    return true;
  }

  const overview = matchRoute(pathname, COMPANION_API_ROUTES.overview);
  if (overview) {
    if (method !== 'GET' && method !== 'HEAD') methodNotAllowed();
    const [bookId, chapterId] = overview;
    noQuery(search);
    respond.sendJson(res, 200, service.getOverview(bookId!, chapterId!), {
      headOnly: method === 'HEAD',
    });
    return true;
  }

  const turn = matchRoute(pathname, COMPANION_API_ROUTES.turn);
  if (turn) {
    if (method !== 'POST') methodNotAllowed();
    const [bookId, threadId] = turn;
    noQuery(search);
    const body = await readBody(req, true);
    const input = parseTurn(body);
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded)
        controller.abort(
          new DOMException('Client disconnected.', 'AbortError'),
        );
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
    const writeEvent = (event: CompanionStreamEvent) => {
      if (res.destroyed) return;
      startStream();
      const json = JSON.stringify(event);
      res.write(
        `event: ${event.type}\ndata: ${
          respond.redactSse ? respond.redactSse(json) : json
        }\n\n`,
      );
    };
    try {
      const result = await service.turn(bookId!, threadId!, input, {
        signal: controller.signal,
        onEvent(event) {
          if (!controller.signal.aborted && !res.destroyed) writeEvent(event);
        },
      });
      if (controller.signal.aborted)
        throw (
          controller.signal.reason ??
          new DOMException('Canceled.', 'AbortError')
        );
      writeEvent({ type: 'done', ...result });
    } catch (error) {
      if (res.destroyed) return true;
      const canceled =
        controller.signal.aborted ||
        (error instanceof ModelServiceError && error.statusCode === 499) ||
        (error instanceof Error && error.name === 'AbortError');
      if (!res.headersSent && !canceled) throw error;
      writeEvent(
        canceled
          ? { type: 'canceled', reason: 'canceled' }
          : { type: 'error', error: streamErrorBody(error) },
      );
    }
    if (!res.destroyed) res.end();
    return true;
  }

  const confirm = matchRoute(pathname, COMPANION_API_ROUTES.confirm);
  if (confirm) {
    if (method !== 'POST') methodNotAllowed();
    const [bookId, threadId] = confirm;
    noQuery(search);
    const body = await readBody(req, true);
    respond.sendJson(
      res,
      200,
      await service.confirm(bookId!, threadId!, parseConfirm(body)),
    );
    return true;
  }

  const cancel = matchRoute(pathname, COMPANION_API_ROUTES.cancel);
  if (cancel) {
    if (method !== 'POST') methodNotAllowed();
    const [bookId, threadId] = cancel;
    noQuery(search);
    const body = await readBody(req, false);
    only(body, ['requestId']);
    const requestId = optionalString(body, 'requestId');
    const canceled = service.cancelThread(bookId!, threadId!, requestId);
    const response: CompanionCancelResponse = {
      canceled,
      requestId: requestId ?? null,
    };
    respond.sendJson(res, 200, response);
    return true;
  }

  return false;
}
