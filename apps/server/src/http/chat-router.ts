import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CHAT_API_ROUTES,
  REASONING_LEVELS,
  type ChatMessageRecord,
  type ChatStreamEvent,
  type SendChatMessageRequest,
} from '@qiandu/shared';
import {
  normalizeChatRequestId,
  type ChatService,
} from '../chat/chat-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import { NoteServiceError } from '../notes/note-service.ts';
import { readJsonBody } from './json-body.ts';
import type { ApiResponseHelpers } from './api-router.ts';

function invalid(message: string): never {
  throw new ModelServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: 'network',
    message,
  });
}

function decode(value: string, label: string) {
  try {
    return identifier(decodeURIComponent(value), label);
  } catch {
    return invalid(`Invalid ${label}.`);
  }
}

function bodyString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || !value.trim())
    return invalid(`字段 ${key} 必须是非空文本。`);
  return value;
}

function identifier(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.includes('/') ||
    value.includes('\0')
  )
    invalid(`Invalid ${label}.`);
  return value;
}

function validateQuery(search: URLSearchParams, allowed: readonly string[]) {
  for (const key of search.keys()) {
    if (!allowed.includes(key) || search.getAll(key).length !== 1)
      invalid('查询参数无效。');
    identifier(search.get(key), key);
  }
}

const readChatBody = (req: IncomingMessage) =>
  readJsonBody(req, undefined, {
    rejectDuplicateKeys: true,
    rejectEmptyBody: true,
  });

function writeEvent(
  res: ServerResponse,
  event: ChatStreamEvent,
  redact?: (text: string) => string,
) {
  const json = JSON.stringify(event);
  res.write(`event: ${event.type}\ndata: ${redact ? redact(json) : json}\n\n`);
}

export async function handleChatRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  search: URLSearchParams,
  service: ChatService,
  respond: ApiResponseHelpers,
): Promise<boolean> {
  const segments = pathname.split('/');
  const routeShape = segments
    .map((segment, index) => {
      if (segments[2] === 'books' && index === 3) return ':bookId';
      if (segments[2] === 'chat' && segments[3] === 'threads' && index === 4)
        return ':threadId';
      return segment;
    })
    .join('/');
  const reflective = routeShape === CHAT_API_ROUTES.reflectiveDialogue;
  const selection = routeShape === CHAT_API_ROUTES.selectionQuery;
  const fork = routeShape === CHAT_API_ROUTES.forkFreeChat;
  const threads = routeShape === CHAT_API_ROUTES.threads;
  const thread = routeShape === CHAT_API_ROUTES.thread;
  const messages = routeShape === CHAT_API_ROUTES.messages;
  const cancel = routeShape === CHAT_API_ROUTES.cancel;
  const saveInsight = routeShape === CHAT_API_ROUTES.saveInsight;
  if (
    !selection &&
    !fork &&
    !reflective &&
    !threads &&
    !thread &&
    !messages &&
    !cancel &&
    !saveInsight
  )
    return false;
  if (fork) {
    if (method !== 'POST')
      throw new ModelServiceError({
        statusCode: 405,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: '不支持此请求方法。',
      });
    if (search.size || Object.keys(await readChatBody(req)).length)
      invalid('另开自由对话仅接受空对象。');
    respond.sendJson(res, 201, {
      thread: service.forkFreeChat(decode(segments[4] ?? '', 'threadId')),
    });
    return true;
  }
  if (reflective) {
    if (method !== 'POST')
      throw new ModelServiceError({
        statusCode: 405,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: '不支持此请求方法。',
      });
    if (search.size) invalid('请通过 JSON 提供 chapterId。');
    const body = await readChatBody(req);
    if (Object.keys(body).some((key) => key !== 'chapterId'))
      invalid('请求字段无效。');
    const chapterId =
      body.chapterId === undefined
        ? undefined
        : identifier(body.chapterId, 'chapterId');
    const response = service.openReflectiveDialogue(
      decode(segments[3] ?? '', 'bookId'),
      chapterId,
    );
    respond.sendJson(res, 200, response);
    return true;
  }
  if (threads) {
    if (method === 'GET' || method === 'HEAD') {
      validateQuery(search, ['bookId']);
      respond.sendJson(
        res,
        200,
        { threads: service.listThreads(search.get('bookId') ?? undefined) },
        { headOnly: method === 'HEAD' },
      );
      return true;
    }
    if (method !== 'POST')
      throw new ModelServiceError({
        statusCode: 405,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: '不支持此请求方法。',
      });
    if (search.size) invalid('此接口不接受查询参数。');
    const body = await readChatBody(req);
    if (
      Object.keys(body).some(
        (key) =>
          !['kind', 'bookId', 'chapterId', 'title', 'scope'].includes(key),
      )
    )
      invalid('请求字段无效。');
    if (body.kind !== 'free_chat' && body.kind !== 'reflective_dialogue')
      invalid('会话类型无效。');
    for (const key of ['bookId', 'chapterId'])
      if (body[key] != null) identifier(body[key], key);
    if (body.title !== undefined && typeof body.title !== 'string')
      invalid('title 必须是文本。');
    if (
      body.scope !== undefined &&
      body.scope !== 'book' &&
      body.scope !== 'library'
    )
      invalid('scope 无效。');
    const created = service.createThread({
      kind: body.kind,
      bookId: typeof body.bookId === 'string' ? body.bookId : null,
      chapterId: typeof body.chapterId === 'string' ? body.chapterId : null,
      title: typeof body.title === 'string' ? body.title : undefined,
      scope:
        body.scope === 'book' || body.scope === 'library'
          ? body.scope
          : undefined,
    });
    respond.sendJson(res, 201, { thread: created });
    return true;
  }
  if (thread) {
    if (search.size) invalid('此接口不接受查询参数。');
    if (method === 'GET' || method === 'HEAD') {
      respond.sendJson(
        res,
        200,
        service.getThread(decode(segments[4] ?? '', 'threadId')),
        { headOnly: method === 'HEAD' },
      );
      return true;
    }
    if (method === 'DELETE') {
      const threadId = decode(segments[4] ?? '', 'threadId');
      service.deleteThread(threadId);
      respond.sendJson(res, 200, { deletedThreadId: threadId });
      return true;
    }
    throw new ModelServiceError({
      statusCode: 405,
      code: 'VALIDATION_ERROR',
      category: 'network',
      message: '不支持此请求方法。',
    });
  }
  if (cancel) {
    if (method !== 'POST')
      throw new ModelServiceError({
        statusCode: 405,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: '不支持此请求方法。',
      });
    if (search.size) invalid('此接口不接受查询参数。');
    const body = await readChatBody(req);
    if (Object.keys(body).some((key) => key !== 'requestId'))
      invalid('请求字段无效。');
    const requestId =
      body.requestId === undefined
        ? undefined
        : normalizeChatRequestId(bodyString(body, 'requestId'));
    const canceled = service.cancel(
      decode(segments[4] ?? '', 'threadId'),
      requestId,
    );
    respond.sendJson(res, 200, { canceled, requestId: requestId ?? null });
    return true;
  }
  if (saveInsight) {
    if (method !== 'POST')
      throw new ModelServiceError({
        statusCode: 405,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: '不支持此请求方法。',
      });
    if (search.size) invalid('此接口不接受查询参数。');
    const body = await readChatBody(req);
    if (Object.keys(body).some((key) => !['messageId', 'body'].includes(key)))
      invalid('请求字段无效。');
    let result;
    try {
      result = service.saveInsight(
        decode(segments[4] ?? '', 'threadId'),
        identifier(body.messageId, 'messageId'),
        body.body === undefined ? undefined : bodyString(body, 'body'),
      );
    } catch (error) {
      if (error instanceof NoteServiceError) {
        respond.sendError(res, error.statusCode, {
          error: {
            code: error.code,
            category: error.category,
            message: error.message,
            retryable: error.retryable,
          },
        });
        return true;
      }
      throw error;
    }
    respond.sendJson(res, 201, result);
    return true;
  }
  if (messages || selection) {
    if (method !== 'POST')
      throw new ModelServiceError({
        statusCode: 405,
        code: 'VALIDATION_ERROR',
        category: 'network',
        message: '不支持此请求方法。',
      });
    if (search.size) invalid('此接口不接受查询参数。');
    const body = await readChatBody(req);
    if (
      Object.keys(body).some(
        (key) =>
          ![
            'requestId',
            'content',
            'model',
            'providerId',
            'reasoningLevel',
            'physicalPage',
            ...(!selection ? ['scope', 'useNoteSearch', 'useWebSearch'] : []),
          ].includes(key),
      )
    )
      invalid('请求字段无效。');
    if (body.model !== undefined) bodyString(body, 'model');
    if (body.providerId !== undefined)
      identifier(body.providerId, 'providerId');
    const reasoningLevel = REASONING_LEVELS.find(
      (level) => level === body.reasoningLevel,
    );
    if (body.reasoningLevel !== undefined && reasoningLevel === undefined)
      invalid('思考档位无效。');
    const { physicalPage, scope, useNoteSearch, useWebSearch } = body;
    if (
      (selection || physicalPage !== undefined) &&
      (typeof physicalPage !== 'number' ||
        !Number.isSafeInteger(physicalPage) ||
        physicalPage < 1)
    )
      invalid('页码无效。');
    if (scope !== undefined && scope !== 'book' && scope !== 'library')
      invalid('检索范围无效。');
    if (useNoteSearch !== undefined && typeof useNoteSearch !== 'boolean')
      invalid('笔记检索开关无效。');
    if (useWebSearch !== undefined && typeof useWebSearch !== 'boolean')
      invalid('联网检索开关无效。');
    const input: SendChatMessageRequest = {
      physicalPage: typeof physicalPage === 'number' ? physicalPage : undefined,
      scope,
      useNoteSearch,
      useWebSearch,
      requestId: normalizeChatRequestId(bodyString(body, 'requestId')),
      content: bodyString(body, 'content'),
      ...(typeof body.model === 'string' ? { model: body.model } : {}),
      ...(typeof body.providerId === 'string'
        ? { providerId: body.providerId }
        : {}),
      reasoningLevel,
    };
    const id = selection
      ? decode(segments[3] ?? '', 'bookId')
      : decode(segments[4] ?? '', 'threadId');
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
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded)
        controller.abort(
          new DOMException('Client disconnected.', 'AbortError'),
        );
    });
    try {
      const onEvent = (event: ChatStreamEvent) => {
        if (!controller.signal.aborted && !res.destroyed) {
          startStream();
          writeEvent(res, event, respond.redactSse);
        }
      };
      const result: ChatMessageRecord = selection
        ? await service.selectionQuery(
            id,
            { ...input, physicalPage: input.physicalPage! },
            onEvent,
            controller.signal,
          )
        : await service.sendMessage(id, input, onEvent, controller.signal);
      if (!res.destroyed) {
        startStream();
        writeEvent(res, { type: 'done', message: result }, respond.redactSse);
      }
    } catch (error) {
      if (!res.destroyed) {
        const canceled =
          controller.signal.aborted ||
          (error instanceof ModelServiceError && error.statusCode === 499) ||
          (error instanceof Error && error.name === 'AbortError');
        if (!res.headersSent && !canceled) throw error;
        startStream();
        writeEvent(
          res,
          canceled
            ? { type: 'canceled', requestId: input.requestId }
            : {
                type: 'error',
                requestId: input.requestId,
                message:
                  error instanceof Error ? error.message : '对话请求失败。',
                retryable:
                  error instanceof ModelServiceError ? error.retryable : true,
              },
          respond.redactSse,
        );
      }
    }
    res.end();
    return true;
  }
  return false;
}
