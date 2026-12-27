import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  SYNTHESIS_API_ROUTES,
  type ApiErrorBody,
  type BookSynthesisStreamEvent,
  type GradeBookSynthesisRequest,
  type SynthesisTensionAnswerInput,
} from '@qiandu/shared';
import { createBookSynthesisService } from '../cognitive/book-synthesis-service.ts';
import type { PrepRuntime } from '../cognitive/prep-pipeline.ts';
import { sessionError } from '../cognitive/reading-progress-service.ts';
import { LibraryServiceError } from '../library/book-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { reasoning } from './cognitive-checkpoint-router.ts';
import { fields, validId } from './cognitive-session-input.ts';
import { matchRoute } from './cognitive-session-router.ts';
import { readJsonBody } from './json-body.ts';

function invalid(): never {
  return sessionError(400, 'Invalid synthesis request.');
}

function streamErrorBody(error: unknown): ApiErrorBody {
  if (error instanceof ModelServiceError) {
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
  }
  if (error instanceof LibraryServiceError) {
    return {
      error: {
        code: error.code,
        category: error.category,
        message: error.message,
        retryable: error.retryable,
      },
    };
  }
  return {
    error: {
      code: 'INTERNAL_ERROR',
      category: 'network',
      message: 'Internal server error.',
      retryable: false,
    },
  };
}

function parseTensionAnswers(value: unknown): SynthesisTensionAnswerInput[] {
  if (!Array.isArray(value)) invalid();
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) invalid();
    const record = entry as Record<string, unknown>;
    if (
      typeof record.questionKey !== 'string' ||
      !record.questionKey.trim() ||
      typeof record.answerText !== 'string'
    ) {
      invalid();
    }
    return {
      questionKey: record.questionKey.trim(),
      answerText: record.answerText,
    };
  });
}

async function readOptionalJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const hasBody =
    req.headers['content-type'] !== undefined ||
    (req.headers['content-length'] !== undefined &&
      req.headers['content-length'] !== '0') ||
    req.headers['transfer-encoding'] !== undefined;
  return hasBody ? readJsonBody(req) : {};
}

async function gradeStream(
  res: ServerResponse,
  service: ReturnType<typeof createBookSynthesisService>,
  bookId: string,
  synthesisId: string,
  input: GradeBookSynthesisRequest,
  respond: ApiResponseHelpers,
): Promise<true> {
  const controller = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) {
      controller.abort(new DOMException('Client disconnected.', 'AbortError'));
    }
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
  const writeEvent = (event: BookSynthesisStreamEvent) => {
    if (res.destroyed) return;
    startStream();
    const json = JSON.stringify(event);
    res.write(
      `event: ${event.type}\ndata: ${respond.redactSse ? respond.redactSse(json) : json}\n\n`,
    );
  };
  try {
    const synthesis = await service.grade(bookId, synthesisId, input, {
      signal: controller.signal,
      onEvent: (event) => {
        if (!controller.signal.aborted && !res.destroyed) writeEvent(event);
      },
    });
    if (controller.signal.aborted) {
      throw (
        controller.signal.reason ?? new DOMException('Canceled.', 'AbortError')
      );
    }
    writeEvent({ type: 'done', synthesis });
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

export async function handleBookSynthesisRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  search: URLSearchParams,
  runtime: PrepRuntime,
  respond: ApiResponseHelpers,
): Promise<boolean> {
  const listOrCreate = matchRoute(pathname, SYNTHESIS_API_ROUTES.list);
  const grade = matchRoute(pathname, SYNTHESIS_API_ROUTES.grade);
  const complete = matchRoute(pathname, SYNTHESIS_API_ROUTES.complete);
  const route = listOrCreate ?? grade ?? complete;
  if (!route) return false;
  if (search.size) invalid();

  const service = createBookSynthesisService(runtime);
  const bookId = route[0]!;

  if (listOrCreate) {
    if (method === 'GET' || method === 'HEAD') {
      respond.sendJson(res, 200, service.list(bookId), {
        headOnly: method === 'HEAD',
      });
      return true;
    }
    if (method !== 'POST') {
      sessionError(405, 'Unsupported synthesis method.');
    }
    const body = await readJsonBody(req);
    fields(body, [
      'scopeKind',
      'partChapterId',
      'requestId',
      'model',
      'providerId',
      'reasoningLevel',
    ]);
    const {
      scopeKind,
      partChapterId,
      requestId,
      model,
      providerId,
      reasoningLevel,
    } = body;
    if (scopeKind !== 'book' && scopeKind !== 'part') invalid();
    if (
      partChapterId !== undefined &&
      partChapterId !== null &&
      !validId(partChapterId)
    )
      invalid();
    if (requestId !== undefined && !validId(requestId)) invalid();
    if (model !== undefined && (typeof model !== 'string' || !model.trim()))
      invalid();
    if (providerId !== undefined && !validId(providerId)) invalid();
    if (reasoningLevel !== undefined && !reasoning(reasoningLevel)) invalid();

    const synthesis = await service.create(bookId, {
      scopeKind,
      partChapterId: partChapterId ?? null,
      requestId,
      model,
      providerId,
      reasoningLevel,
    });
    respond.sendJson(res, 201, { synthesis });
    return true;
  }

  if (method !== 'POST') {
    sessionError(405, 'Unsupported synthesis method.');
  }

  if (grade) {
    const body = await readJsonBody(req);
    fields(body, [
      'bridgeAttemptText',
      'tensionAnswers',
      'requestId',
      'model',
      'providerId',
      'reasoningLevel',
    ]);
    const {
      bridgeAttemptText,
      tensionAnswers,
      requestId,
      model,
      providerId,
      reasoningLevel,
    } = body;
    if (
      typeof bridgeAttemptText !== 'string' ||
      !bridgeAttemptText.trim() ||
      !validId(requestId)
    )
      invalid();
    if (model !== undefined && (typeof model !== 'string' || !model.trim()))
      invalid();
    if (providerId !== undefined && !validId(providerId)) invalid();
    if (reasoningLevel !== undefined && !reasoning(reasoningLevel)) invalid();
    return gradeStream(
      res,
      service,
      bookId,
      grade[1]!,
      {
        bridgeAttemptText,
        tensionAnswers: parseTensionAnswers(tensionAnswers),
        requestId,
        model,
        providerId,
        reasoningLevel,
      },
      respond,
    );
  }

  if (complete) {
    const body = await readOptionalJsonBody(req);
    if (Object.keys(body).length > 0) {
      fields(body, ['title', 'body']);
    }
    const { title, body: bodyText } = body;
    if (title !== undefined && typeof title !== 'string') invalid();
    if (bodyText !== undefined && typeof bodyText !== 'string') invalid();
    const result = service.complete(bookId, complete[1]!, {
      title,
      body: bodyText,
    });
    respond.sendJson(res, 200, result);
    return true;
  }

  return false;
}
