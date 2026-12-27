import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  API_ROUTES,
  type HostUpdateActionResponse,
  type HostUpdateResponse,
} from '@qiandu/shared';
import {
  isHostUpdateAction,
  type HostUpdateStore,
} from '../system/host-update-store.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { readJsonBody } from './json-body.ts';

export async function handleHostUpdateRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  headOnly: boolean,
  store: HostUpdateStore,
  respond: ApiResponseHelpers,
  methodNotAllowed: () => void,
): Promise<boolean> {
  if (pathname === API_ROUTES.systemHostUpdate) {
    if (method !== 'GET' && method !== 'HEAD') {
      methodNotAllowed();
      return true;
    }
    const payload: HostUpdateResponse = { state: store.get() };
    respond.sendJson(res, 200, payload, { headOnly });
    return true;
  }

  if (pathname === API_ROUTES.systemHostUpdateAction) {
    if (method !== 'POST') {
      methodNotAllowed();
      return true;
    }
    const body = await readJsonBody(req);
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== 'action') {
      respond.sendError(res, 400, {
        error: {
          code: 'VALIDATION_ERROR',
          category: 'network',
          message: 'Request body must contain only field "action".',
          retryable: false,
        },
      });
      return true;
    }
    if (!isHostUpdateAction(body.action)) {
      respond.sendError(res, 400, {
        error: {
          code: 'VALIDATION_ERROR',
          category: 'network',
          message:
            'Field "action" must be one of "cancel", "apply_and_restart", or "dismiss_error".',
          retryable: false,
        },
      });
      return true;
    }
    const accepted = store.dispatchAction(body.action);
    const payload: HostUpdateActionResponse = { accepted };
    respond.sendJson(res, accepted ? 202 : 200, payload);
    return true;
  }

  return false;
}
