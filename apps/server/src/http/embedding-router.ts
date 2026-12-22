import type { IncomingMessage, ServerResponse } from 'node:http';
import { RETRIEVAL_API_ROUTES } from '@qiandu/shared';
import type { ApiResponseHelpers } from './api-router.ts';
import { readJsonBody } from './json-body.ts';
import { parseEmbeddingSettings } from '../retrieval/embedding-config.ts';
import { invalid } from '../retrieval/service-config.ts';
import type { EmbeddingService } from '../retrieval/embedding-index.ts';

export function createEmbeddingRouter(
  getService: () => EmbeddingService | null,
  respond: ApiResponseHelpers,
) {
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
    if (pathname === RETRIEVAL_API_ROUTES.embedding) {
      if (read)
        respond.sendJson(res, 200, service.settings(), {
          headOnly,
          redactMode: 'known-only',
        });
      else if (method === 'PATCH')
        respond.sendJson(
          res,
          200,
          service.update(parseEmbeddingSettings(await readJsonBody(req))),
          { redactMode: 'known-only' },
        );
      else reject();
      return true;
    }
    if (pathname === RETRIEVAL_API_ROUTES.embeddingTest) {
      if (method === 'POST')
        respond.sendJson(
          res,
          200,
          await service.test(
            parseEmbeddingSettings(await readJsonBody(req), true),
          ),
        );
      else reject();
      return true;
    }
    if (pathname === RETRIEVAL_API_ROUTES.embeddingReindex) {
      if (method === 'POST') {
        const body = await readJsonBody(req);
        if (Object.keys(body).length) invalid();
        const accepted = service.reindex();
        respond.sendJson(res, accepted ? 202 : 200, service.status());
      } else reject();
      return true;
    }
    if (pathname === RETRIEVAL_API_ROUTES.embeddingStatus) {
      if (read) respond.sendJson(res, 200, service.status(), { headOnly });
      else reject();
      return true;
    }
    return false;
  };
}
