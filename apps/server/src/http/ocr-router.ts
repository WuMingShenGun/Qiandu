import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  LIBRARY_API_ROUTES,
  OCR_API_ROUTES,
  type OcrSettingsResponse,
  type TestOcrConnectionRequest,
  type TriggerBookOcrRequest,
  type UpdateOcrSettingsRequest,
} from '@qiandu/shared';
import type { ParseJobQueue } from '../jobs/parse-job-queue.ts';
import {
  OcrServiceError,
  type OcrConfigService,
} from '../ocr/ocr-config-service.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { readJsonBody } from './json-body.ts';

interface OcrRouterDeps {
  readonly getOcrConfigService: () => OcrConfigService | null;
  readonly getParseJobQueue: () => ParseJobQueue | null;
  readonly respond: ApiResponseHelpers;
}

function hasRequestBody(req: IncomingMessage): boolean {
  const contentType = req.headers['content-type'];
  if (typeof contentType === 'string' && contentType.trim().length > 0) {
    return true;
  }
  const contentLength = req.headers['content-length'];
  if (typeof contentLength === 'string' && Number(contentLength) > 0) {
    return true;
  }
  const transferEncoding = req.headers['transfer-encoding'];
  if (
    typeof transferEncoding === 'string' &&
    transferEncoding.trim().length > 0
  ) {
    return true;
  }
  return false;
}

async function readOptionalJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  if (!hasRequestBody(req)) {
    return {};
  }
  return readJsonBody(req);
}

function matchBookOcrRoute(pathname: string): string | null {
  const prefix = `${LIBRARY_API_ROUTES.books}/`;
  if (!pathname.startsWith(prefix)) {
    return null;
  }
  const rest = pathname.slice(prefix.length);
  const segments = rest.split('/');
  if (segments.length !== 2 || segments[1] !== 'ocr') {
    return null;
  }
  const rawBookId = segments[0] ?? '';
  if (rawBookId.length === 0) {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid book ID.',
    });
  }
  try {
    return decodeURIComponent(rawBookId);
  } catch {
    throw new OcrServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid book ID encoding.',
    });
  }
}

export function createOcrRouter(deps: OcrRouterDeps) {
  const { respond } = deps;

  function sendMethodNotAllowed(
    res: ServerResponse,
    method: string,
    pathname: string,
    headOnly: boolean,
  ): void {
    respond.sendError(
      res,
      405,
      {
        error: {
          code: 'VALIDATION_ERROR',
          category: 'network',
          message: `Method ${method} is not allowed on ${pathname}.`,
          retryable: false,
        },
      },
      { headOnly },
    );
  }

  /**
   * Handles `/v1/ocr/settings`, `/v1/ocr/test`, and `/v1/books/:bookId/ocr`.
   * Returns `true` if the route belongs to OCR, `false` otherwise.
   */
  return async function handleOcrRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    headOnly: boolean,
  ): Promise<boolean> {
    if (pathname === OCR_API_ROUTES.settings) {
      const ocrConfig = deps.getOcrConfigService();
      if (ocrConfig === null) {
        respond.sendError(
          res,
          503,
          {
            error: {
              code: 'INTERNAL_ERROR',
              category: 'network',
              message: 'OCR service is not initialized.',
              retryable: true,
            },
          },
          { headOnly },
        );
        return true;
      }

      if (method === 'GET' || method === 'HEAD') {
        const payload: OcrSettingsResponse = {
          settings: ocrConfig.getSettingsView(),
        };
        respond.sendJson(res, 200, payload, { headOnly });
        return true;
      }

      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = ocrConfig.updateSettings(
          body as UpdateOcrSettingsRequest,
        );
        const payload: OcrSettingsResponse = { settings: updated };
        respond.sendJson(res, 200, payload);
        return true;
      }

      sendMethodNotAllowed(res, method, pathname, headOnly);
      return true;
    }

    if (pathname === OCR_API_ROUTES.test) {
      const ocrConfig = deps.getOcrConfigService();
      if (ocrConfig === null) {
        respond.sendError(
          res,
          503,
          {
            error: {
              code: 'INTERNAL_ERROR',
              category: 'network',
              message: 'OCR service is not initialized.',
              retryable: true,
            },
          },
          { headOnly },
        );
        return true;
      }

      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return true;
      }

      const body = await readOptionalJsonBody(req);
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) {
          controller.abort(
            new DOMException('Client disconnected', 'AbortError'),
          );
        }
      };
      req.once('close', onClose);
      try {
        const result = await ocrConfig.testConnection(
          body as TestOcrConnectionRequest,
          controller.signal,
        );
        respond.sendJson(res, 200, result);
      } finally {
        req.off('close', onClose);
      }
      return true;
    }

    const bookId = matchBookOcrRoute(pathname);
    if (bookId !== null) {
      if (method !== 'POST') {
        sendMethodNotAllowed(res, method, pathname, headOnly);
        return true;
      }
      const queue = deps.getParseJobQueue();
      if (queue === null) {
        respond.sendError(
          res,
          503,
          {
            error: {
              code: 'INTERNAL_ERROR',
              category: 'network',
              message: 'Parse job queue is not initialized.',
              retryable: true,
            },
          },
          { headOnly },
        );
        return true;
      }
      const body = await readOptionalJsonBody(req);
      const request = body as TriggerBookOcrRequest;
      if (request.pages !== undefined && !Array.isArray(request.pages)) {
        throw new OcrServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Field "pages" must be an array of 1-based page numbers.',
        });
      }
      const result = queue.enqueueOcrJob(bookId, request.pages);
      respond.sendJson(res, 202, result);
      return true;
    }

    return false;
  };
}
