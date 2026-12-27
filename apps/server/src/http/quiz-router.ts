import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  QUIZ_API_ROUTES,
  QUIZ_LENSES,
  QUIZ_SCOPES,
  QUIZ_STANCES,
  QUIZ_SYNC_RATINGS,
  REASONING_LEVELS,
  type ApiErrorBody,
  type CreateQuizSessionRequest,
  type FollowupQuizItemRequest,
  type GradeQuizItemRequest,
  type QuizFollowupStreamEvent,
  type QuizGradeStreamEvent,
  type QuizLens,
  type QuizScope,
  type QuizStance,
  type QuizSyncRating,
  type ReasoningLevel,
  type SyncQuizItemFsrsRequest,
} from '@qiandu/shared';
import type { PrepRuntime } from '../cognitive/prep-pipeline.ts';
import { createQuizService } from '../cognitive/quiz-service.ts';
import { sessionError } from '../cognitive/reading-progress-service.ts';
import { LibraryServiceError } from '../library/book-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { NoteService } from '../notes/note-service.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { fields, validId } from './cognitive-session-input.ts';
import { matchRoute } from './cognitive-session-router.ts';
import { readJsonBody } from './json-body.ts';
import { createRequestAbortScope } from './models-router.ts';

function invalid(message = 'Invalid quiz request.'): never {
  return sessionError(400, message);
}

function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return REASONING_LEVELS.some((level) => level === value);
}

function isQuizScope(value: unknown): value is QuizScope {
  return QUIZ_SCOPES.some((scope) => scope === value);
}

function isQuizLens(value: unknown): value is QuizLens {
  return QUIZ_LENSES.some((lens) => lens === value);
}

function isQuizStance(value: unknown): value is QuizStance {
  return QUIZ_STANCES.some((stance) => stance === value);
}

function isQuizSyncRating(value: unknown): value is QuizSyncRating {
  return QUIZ_SYNC_RATINGS.some((rating) => rating === value);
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

function writeSseHeaders(res: ServerResponse): void {
  if (res.headersSent) return;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    connection: 'keep-alive',
  });
}

async function readOptionalJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const contentType = req.headers['content-type'];
  const contentLength = req.headers['content-length'];
  const transferEncoding = req.headers['transfer-encoding'];
  const hasBody =
    contentType !== undefined ||
    (contentLength !== undefined && contentLength !== '0') ||
    transferEncoding !== undefined;
  if (!hasBody) return {};
  return readJsonBody(req);
}

function parseCreateBody(
  body: Record<string, unknown>,
): CreateQuizSessionRequest {
  fields(body, [
    'scopeKind',
    'selectedChapterIds',
    'includeUnread',
    'lenses',
    'itemCount',
    'requestId',
    'providerId',
    'model',
    'reasoningLevel',
  ]);
  if (!isQuizScope(body.scopeKind)) invalid('Invalid scopeKind.');
  if (
    typeof body.itemCount !== 'number' ||
    !Number.isInteger(body.itemCount) ||
    body.itemCount < 1 ||
    body.itemCount > 15
  ) {
    invalid('itemCount must be an integer between 1 and 15.');
  }
  if (
    !Array.isArray(body.lenses) ||
    body.lenses.length === 0 ||
    !body.lenses.every(isQuizLens)
  ) {
    invalid('lenses must be a non-empty array of valid quiz lenses.');
  }
  let selectedChapterIds: string[] | undefined;
  if (body.selectedChapterIds !== undefined) {
    if (
      !Array.isArray(body.selectedChapterIds) ||
      !body.selectedChapterIds.every(validId)
    ) {
      invalid('Invalid selectedChapterIds.');
    }
    selectedChapterIds = body.selectedChapterIds;
  }
  if (
    body.includeUnread !== undefined &&
    typeof body.includeUnread !== 'boolean'
  ) {
    invalid('Invalid includeUnread.');
  }
  if (body.requestId !== undefined && !validId(body.requestId)) {
    invalid('Invalid requestId.');
  }
  if (body.providerId !== undefined && !validId(body.providerId)) {
    invalid('Invalid providerId.');
  }
  if (
    body.model !== undefined &&
    (typeof body.model !== 'string' || !body.model.trim())
  ) {
    invalid('Invalid model.');
  }
  if (
    body.reasoningLevel !== undefined &&
    !isReasoningLevel(body.reasoningLevel)
  ) {
    invalid('Invalid reasoningLevel.');
  }
  return {
    scopeKind: body.scopeKind,
    ...(selectedChapterIds !== undefined ? { selectedChapterIds } : {}),
    ...(typeof body.includeUnread === 'boolean'
      ? { includeUnread: body.includeUnread }
      : {}),
    lenses: body.lenses,
    itemCount: body.itemCount,
    ...(typeof body.requestId === 'string'
      ? { requestId: body.requestId }
      : {}),
    ...(typeof body.providerId === 'string'
      ? { providerId: body.providerId }
      : {}),
    ...(typeof body.model === 'string' ? { model: body.model.trim() } : {}),
    ...(body.reasoningLevel !== undefined
      ? { reasoningLevel: body.reasoningLevel }
      : {}),
  };
}

function parseGradeBody(body: Record<string, unknown>): GradeQuizItemRequest {
  fields(body, [
    'requestId',
    'userStance',
    'answerText',
    'providerId',
    'model',
    'reasoningLevel',
  ]);
  if (!validId(body.requestId)) invalid('Invalid requestId.');
  if (typeof body.answerText !== 'string' || !body.answerText.trim()) {
    invalid('answerText must be a non-empty string.');
  }
  if (
    body.userStance !== undefined &&
    body.userStance !== null &&
    !isQuizStance(body.userStance)
  ) {
    invalid('Invalid userStance.');
  }
  if (body.providerId !== undefined && !validId(body.providerId)) {
    invalid('Invalid providerId.');
  }
  if (
    body.model !== undefined &&
    (typeof body.model !== 'string' || !body.model.trim())
  ) {
    invalid('Invalid model.');
  }
  if (
    body.reasoningLevel !== undefined &&
    !isReasoningLevel(body.reasoningLevel)
  ) {
    invalid('Invalid reasoningLevel.');
  }
  return {
    requestId: body.requestId,
    answerText: body.answerText,
    ...(body.userStance !== undefined ? { userStance: body.userStance } : {}),
    ...(typeof body.providerId === 'string'
      ? { providerId: body.providerId }
      : {}),
    ...(typeof body.model === 'string' ? { model: body.model.trim() } : {}),
    ...(body.reasoningLevel !== undefined
      ? { reasoningLevel: body.reasoningLevel }
      : {}),
  };
}

function parseFollowupBody(
  body: Record<string, unknown>,
): FollowupQuizItemRequest {
  fields(body, [
    'requestId',
    'message',
    'providerId',
    'model',
    'reasoningLevel',
  ]);
  if (body.requestId !== undefined && !validId(body.requestId)) {
    invalid('Invalid requestId.');
  }
  if (typeof body.message !== 'string' || !body.message.trim()) {
    invalid('message must be a non-empty string.');
  }
  if (body.providerId !== undefined && !validId(body.providerId)) {
    invalid('Invalid providerId.');
  }
  if (
    body.model !== undefined &&
    (typeof body.model !== 'string' || !body.model.trim())
  ) {
    invalid('Invalid model.');
  }
  if (
    body.reasoningLevel !== undefined &&
    !isReasoningLevel(body.reasoningLevel)
  ) {
    invalid('Invalid reasoningLevel.');
  }
  return {
    message: body.message,
    ...(typeof body.requestId === 'string'
      ? { requestId: body.requestId }
      : {}),
    ...(typeof body.providerId === 'string'
      ? { providerId: body.providerId }
      : {}),
    ...(typeof body.model === 'string' ? { model: body.model.trim() } : {}),
    ...(body.reasoningLevel !== undefined
      ? { reasoningLevel: body.reasoningLevel }
      : {}),
  };
}

function parseSyncFsrsBody(
  body: Record<string, unknown>,
): SyncQuizItemFsrsRequest {
  if (Object.keys(body).length === 0) return {};
  fields(body, [
    'objectIds',
    'rating',
    'ratingsByObjectId',
    'localDay',
    'tzOffset',
  ]);
  let objectIds: string[] | undefined;
  if (body.objectIds !== undefined) {
    if (!Array.isArray(body.objectIds) || !body.objectIds.every(validId)) {
      invalid('Invalid objectIds.');
    }
    objectIds = body.objectIds;
  }
  if (body.rating !== undefined && !isQuizSyncRating(body.rating)) {
    invalid('Invalid rating.');
  }
  let ratingsByObjectId: Record<string, QuizSyncRating> | undefined;
  if (body.ratingsByObjectId !== undefined) {
    if (
      !body.ratingsByObjectId ||
      typeof body.ratingsByObjectId !== 'object' ||
      Array.isArray(body.ratingsByObjectId)
    ) {
      invalid('Invalid ratingsByObjectId.');
    }
    ratingsByObjectId = Object.create(null);
    for (const [id, rating] of Object.entries(body.ratingsByObjectId)) {
      if (!validId(id) || !isQuizSyncRating(rating)) {
        invalid('Invalid ratingsByObjectId entry.');
      }
      ratingsByObjectId![id] = rating;
    }
  }
  if (
    body.localDay !== undefined &&
    (typeof body.localDay !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(body.localDay))
  ) {
    invalid('Invalid localDay.');
  }
  if (
    body.tzOffset !== undefined &&
    (typeof body.tzOffset !== 'number' ||
      !Number.isInteger(body.tzOffset) ||
      body.tzOffset < -840 ||
      body.tzOffset > 840)
  ) {
    invalid('Invalid tzOffset.');
  }
  return {
    ...(objectIds !== undefined ? { objectIds } : {}),
    ...(body.rating !== undefined ? { rating: body.rating } : {}),
    ...(ratingsByObjectId !== undefined ? { ratingsByObjectId } : {}),
    ...(typeof body.localDay === 'string' ? { localDay: body.localDay } : {}),
    ...(typeof body.tzOffset === 'number' ? { tzOffset: body.tzOffset } : {}),
  };
}

export async function handleQuizRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  search: URLSearchParams,
  runtime: PrepRuntime,
  noteService: NoteService | null,
  respond: ApiResponseHelpers,
): Promise<boolean> {
  const listOrCreate = matchRoute(
    pathname,
    QUIZ_API_ROUTES.listOrCreateSessions,
  );
  const getSession = matchRoute(pathname, QUIZ_API_ROUTES.getSession);
  const grade = matchRoute(pathname, QUIZ_API_ROUTES.gradeItem);
  const followup = matchRoute(pathname, QUIZ_API_ROUTES.followupItem);
  const syncFsrs = matchRoute(pathname, QUIZ_API_ROUTES.syncItemFsrs);
  const saveNote = matchRoute(pathname, QUIZ_API_ROUTES.saveItemNote);

  if (
    !listOrCreate &&
    !getSession &&
    !grade &&
    !followup &&
    !syncFsrs &&
    !saveNote
  ) {
    return false;
  }
  if (search.size > 0) invalid('Unexpected query parameters.');

  const service = createQuizService(runtime, noteService);
  const isRead = method === 'GET' || method === 'HEAD';

  if (listOrCreate) {
    if (isRead) {
      respond.sendJson(res, 200, service.listSessions(listOrCreate[0]!), {
        headOnly: method === 'HEAD',
      });
      return true;
    }
    if (method === 'POST') {
      const body = parseCreateBody(await readJsonBody(req));
      const detail = await service.createSession(listOrCreate[0]!, body);
      respond.sendJson(res, 201, detail);
      return true;
    }
    sessionError(405, 'Unsupported quiz method.');
  }

  if (getSession) {
    if (!isRead) sessionError(405, 'Unsupported quiz method.');
    respond.sendJson(
      res,
      200,
      service.getSession(getSession[0]!, getSession[1]!),
      { headOnly: method === 'HEAD' },
    );
    return true;
  }

  if (method !== 'POST') {
    sessionError(405, 'Unsupported quiz method.');
  }

  if (grade) {
    const input = parseGradeBody(await readJsonBody(req));
    const scope = createRequestAbortScope(res);
    const writeEvent = (event: QuizGradeStreamEvent) => {
      if (res.destroyed) return;
      writeSseHeaders(res);
      const json = JSON.stringify(event);
      res.write(
        `event: ${event.type}\ndata: ${respond.redactSse ? respond.redactSse(json) : json}\n\n`,
      );
    };
    try {
      const result = await service.gradeItem(
        grade[0]!,
        grade[1]!,
        grade[2]!,
        input,
        {
          signal: scope.signal,
          onEvent: (event) => {
            if (!scope.signal.aborted && !res.destroyed) writeEvent(event);
          },
        },
      );
      if (scope.signal.aborted) {
        throw (
          scope.signal.reason ?? new DOMException('Canceled.', 'AbortError')
        );
      }
      if (!res.destroyed) {
        writeEvent({
          type: 'verdict',
          item: result.item,
          sessionStatus: result.sessionStatus,
        });
        res.end();
      }
    } catch (error) {
      if (res.destroyed) return true;
      const canceled =
        scope.signal.aborted ||
        (error instanceof ModelServiceError && error.statusCode === 499) ||
        (error instanceof Error && error.name === 'AbortError');
      if (!res.headersSent && !canceled) throw error;
      if (canceled) writeEvent({ type: 'canceled', reason: 'canceled' });
      else writeEvent({ type: 'error', error: streamErrorBody(error) });
      if (!res.destroyed) res.end();
    } finally {
      scope.cleanup();
    }
    return true;
  }

  if (followup) {
    const input = parseFollowupBody(await readJsonBody(req));
    const scope = createRequestAbortScope(res);
    const writeEvent = (event: QuizFollowupStreamEvent) => {
      if (res.destroyed) return;
      writeSseHeaders(res);
      const json = JSON.stringify(event);
      res.write(
        `event: ${event.type}\ndata: ${respond.redactSse ? respond.redactSse(json) : json}\n\n`,
      );
    };
    try {
      const result = await service.followupItem(
        followup[0]!,
        followup[1]!,
        followup[2]!,
        input,
        {
          signal: scope.signal,
          onEvent: (event) => {
            if (!scope.signal.aborted && !res.destroyed) writeEvent(event);
          },
        },
      );
      if (scope.signal.aborted) {
        throw (
          scope.signal.reason ?? new DOMException('Canceled.', 'AbortError')
        );
      }
      if (!res.destroyed) {
        writeEvent({
          type: 'done',
          item: result.item,
          message: result.message,
        });
        res.end();
      }
    } catch (error) {
      if (res.destroyed) return true;
      const canceled =
        scope.signal.aborted ||
        (error instanceof ModelServiceError && error.statusCode === 499) ||
        (error instanceof Error && error.name === 'AbortError');
      if (!res.headersSent && !canceled) throw error;
      if (canceled) writeEvent({ type: 'canceled', reason: 'canceled' });
      else writeEvent({ type: 'error', error: streamErrorBody(error) });
      if (!res.destroyed) res.end();
    } finally {
      scope.cleanup();
    }
    return true;
  }

  if (syncFsrs) {
    const input = parseSyncFsrsBody(await readOptionalJsonBody(req));
    const result = service.syncItemFsrs(
      syncFsrs[0]!,
      syncFsrs[1]!,
      syncFsrs[2]!,
      input,
    );
    respond.sendJson(res, 200, result);
    return true;
  }

  if (saveNote) {
    await readOptionalJsonBody(req);
    const result = service.saveItemNote(
      saveNote[0]!,
      saveNote[1]!,
      saveNote[2]!,
    );
    respond.sendJson(res, 200, result);
    return true;
  }

  return false;
}
