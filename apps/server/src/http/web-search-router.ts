import type { IncomingMessage, ServerResponse } from 'node:http';
import { RETRIEVAL_API_ROUTES } from '@qiandu/shared';
import type { ApiResponseHelpers } from './api-router.ts';
import { readJsonBody } from './json-body.ts';
import { parseWebSearch } from '../retrieval/web-provider-store.ts';
import type { WebSearchService } from '../retrieval/web-search.ts';
import { invalid } from '../retrieval/service-config.ts';

export function createWebSearchRouter(
  getService: () => WebSearchService | null,
  respond: ApiResponseHelpers,
) {
  const prefix = `${RETRIEVAL_API_ROUTES.webSearch}/`;
  return async (
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    headOnly: boolean,
  ) => {
    const service = getService();
    if (!service) return false;
    const read = method === 'GET' || method === 'HEAD';
    const send = (payload: unknown, status = 200) =>
      respond.sendJson(res, status, payload, {
        headOnly,
        redactMode: 'known-only',
      });
    const reject = () =>
      respond.sendError(
        res,
        405,
        {
          error: {
            code: 'VALIDATION_ERROR',
            category: 'network',
            message: '不支持此请求方法。',
            retryable: false,
          },
        },
        { headOnly },
      );
    if (pathname === RETRIEVAL_API_ROUTES.webSearch) {
      if (read) send({ providers: service.list() });
      else if (method === 'POST')
        send(service.save(parseWebSearch(await readJsonBody(req))), 201);
      else reject();
      return true;
    }
    if (!pathname.startsWith(prefix)) return false;
    const parts = pathname.slice(prefix.length).split('/');
    const id = parts[0];
    if (!id || !/^[-a-zA-Z0-9_]{1,128}$/.test(id)) invalid('搜索源 ID 无效。');
    if (parts.length === 1) {
      if (read) send(service.get(id));
      else if (method === 'PATCH')
        send(service.save(parseWebSearch(await readJsonBody(req)), id));
      else if (method === 'DELETE') send(service.remove(id));
      else reject();
      return true;
    }
    if (parts.length === 2 && parts[1] === 'test') {
      if (method === 'POST') {
        if (Object.keys(await readJsonBody(req)).length) invalid();
        send(await service.test(id));
      } else reject();
      return true;
    }
    return false;
  };
}
