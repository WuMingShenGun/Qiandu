import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  API_ROUTES,
  type HostLanActionResponse,
  type HostLanResponse,
} from '@qiandu/shared';
import {
  parseHostLanActionRequest,
  type HostLanStore,
} from '../system/host-lan-store.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { readJsonBody } from './json-body.ts';

export async function handleHostLanRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  headOnly: boolean,
  store: HostLanStore,
  hasOwnerCredential: () => boolean,
  respond: ApiResponseHelpers,
  methodNotAllowed: () => void,
  logInfo?: (message: string) => void,
): Promise<boolean> {
  if (pathname === API_ROUTES.systemHostLan) {
    if (method !== 'GET' && method !== 'HEAD') {
      methodNotAllowed();
      return true;
    }
    const baseState = store.get();
    const state = baseState.supported
      ? { ...baseState, requiresPasswordSetup: !hasOwnerCredential() }
      : baseState;
    const payload: HostLanResponse = { state };
    respond.sendJson(res, 200, payload, { headOnly });
    return true;
  }

  if (pathname === API_ROUTES.systemHostLanAction) {
    if (method !== 'POST') {
      methodNotAllowed();
      return true;
    }
    const body = await readJsonBody(req);
    const parsed = parseHostLanActionRequest(body);
    if (!parsed.ok) {
      respond.sendError(res, 400, {
        error: {
          code: 'VALIDATION_ERROR',
          category: 'network',
          message: parsed.message,
          retryable: false,
        },
      });
      return true;
    }
    const accepted = store.dispatchAction(parsed.request);
    logInfo?.(
      `[host-lan] relayed action=${parsed.request.action} accepted=${String(accepted)} hasPassword=${String(parsed.request.password !== undefined)}`,
    );
    const payload: HostLanActionResponse = { accepted };
    respond.sendJson(res, accepted ? 202 : 200, payload);
    return true;
  }

  return false;
}
