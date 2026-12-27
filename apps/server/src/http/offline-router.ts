import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  OFFLINE_API_ROUTES,
  OFFLINE_REPLAY_MAX_ITEMS,
  OFFLINE_SNAPSHOT_DEFAULT_LIMIT,
  OFFLINE_SNAPSHOT_MAX_LIMIT,
} from '@qiandu/shared';
import type { OfflineSyncService } from '../offline/offline-sync-service.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { matchRoute } from './cognitive-session-router.ts';
import { readJsonBody } from './json-body.ts';

interface OfflineRouterDeps {
  readonly getOfflineSyncService: () => OfflineSyncService | null;
  readonly respond: ApiResponseHelpers;
}

function sendValidationError(
  respond: ApiResponseHelpers,
  res: ServerResponse,
  message: string,
  headOnly: boolean,
  statusCode = 400,
): true {
  respond.sendError(
    res,
    statusCode,
    {
      error: {
        code: 'VALIDATION_ERROR',
        category: 'network',
        message,
        retryable: false,
      },
    },
    { headOnly },
  );
  return true;
}

export function createOfflineRouter(deps: OfflineRouterDeps) {
  const { respond } = deps;

  return async function handleOfflineRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    searchParams: URLSearchParams,
    headOnly: boolean,
  ): Promise<boolean> {
    const packMatch = matchRoute(pathname, OFFLINE_API_ROUTES.bookOfflinePack);
    const snapshotMatch = matchRoute(
      pathname,
      OFFLINE_API_ROUTES.reviewOfflineSnapshot,
    );
    const replayMatch = matchRoute(
      pathname,
      OFFLINE_API_ROUTES.replayOfflineQueue,
    );

    if (!packMatch && !snapshotMatch && !replayMatch) {
      return false;
    }

    const service = deps.getOfflineSyncService();
    if (service === null) {
      respond.sendError(
        res,
        503,
        {
          error: {
            code: 'INTERNAL_ERROR',
            category: 'network',
            message: 'Offline sync service is not initialized.',
            retryable: true,
          },
        },
        { headOnly },
      );
      return true;
    }

    if (packMatch) {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendValidationError(
          respond,
          res,
          `Method ${method} is not allowed on ${pathname}.`,
          headOnly,
          405,
        );
      }
      if (searchParams.size > 0) {
        return sendValidationError(
          respond,
          res,
          'Unexpected query parameters.',
          headOnly,
        );
      }
      const result = service.getBookOfflinePack(packMatch[0]!);
      respond.sendJson(res, 200, result, { headOnly });
      return true;
    }

    if (snapshotMatch) {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendValidationError(
          respond,
          res,
          `Method ${method} is not allowed on ${pathname}.`,
          headOnly,
          405,
        );
      }
      for (const key of searchParams.keys()) {
        if (key !== 'limit' || searchParams.getAll(key).length !== 1) {
          return sendValidationError(
            respond,
            res,
            'Unexpected query parameters.',
            headOnly,
          );
        }
      }
      let limit: number = OFFLINE_SNAPSHOT_DEFAULT_LIMIT;
      const rawLimit = searchParams.get('limit');
      if (rawLimit !== null) {
        if (!/^[1-9]\d*$/.test(rawLimit)) {
          return sendValidationError(
            respond,
            res,
            `Query param "limit" must be an integer between 1 and ${OFFLINE_SNAPSHOT_MAX_LIMIT}.`,
            headOnly,
          );
        }
        const parsed = Number(rawLimit);
        if (
          !Number.isSafeInteger(parsed) ||
          parsed < 1 ||
          parsed > OFFLINE_SNAPSHOT_MAX_LIMIT
        ) {
          return sendValidationError(
            respond,
            res,
            `Query param "limit" must be an integer between 1 and ${OFFLINE_SNAPSHOT_MAX_LIMIT}.`,
            headOnly,
          );
        }
        limit = parsed;
      }
      const result = service.getReviewOfflineSnapshot(limit);
      respond.sendJson(res, 200, result, { headOnly });
      return true;
    }

    // POST /v1/offline/replay
    if (method !== 'POST') {
      return sendValidationError(
        respond,
        res,
        `Method ${method} is not allowed on ${pathname}.`,
        headOnly,
        405,
      );
    }
    if (searchParams.size > 0) {
      return sendValidationError(
        respond,
        res,
        'Unexpected query parameters.',
        headOnly,
      );
    }
    const body = await readJsonBody(req);
    if (!Array.isArray(body.items)) {
      return sendValidationError(
        respond,
        res,
        'Field "items" must be an array.',
        headOnly,
      );
    }
    if (body.items.length > OFFLINE_REPLAY_MAX_ITEMS) {
      return sendValidationError(
        respond,
        res,
        `Batch exceeds maximum of ${OFFLINE_REPLAY_MAX_ITEMS} items.`,
        headOnly,
      );
    }
    const result = service.replayOfflineActions(body.items);
    respond.sendJson(res, 200, result, { headOnly });
    return true;
  };
}
