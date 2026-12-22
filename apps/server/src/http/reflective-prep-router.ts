import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  REFLECTIVE_PREP_API_ROUTES,
  REFLECTIVE_SUB_GENRES,
} from '@qiandu/shared';
import type { ReflectiveEntryService } from '../cognitive/reflective-entry-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import { decodePathSegment } from './library-router.ts';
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
export async function handleReflectivePrepRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  searchParams: URLSearchParams,
  service: ReflectiveEntryService,
  respond: ApiResponseHelpers,
) {
  const segments = pathname.split('/');
  const routeShape = segments
    .map((segment, index) => (index === 3 ? ':bookId' : segment))
    .join('/');
  const infer = routeShape === REFLECTIVE_PREP_API_ROUTES.inferSubGenre;
  const entry = routeShape === REFLECTIVE_PREP_API_ROUTES.entryCard;
  const dismiss = routeShape === REFLECTIVE_PREP_API_ROUTES.dismissEntryCard;
  if (!infer && !entry && !dismiss) return false;
  if (searchParams.size) invalid('此接口不接受查询参数。');
  if (entry ? !['GET', 'HEAD'].includes(method) : method !== 'POST')
    throw new ModelServiceError({
      statusCode: 405,
      code: 'VALIDATION_ERROR',
      category: 'network',
      message: '不支持此请求方法。',
    });
  const bookId = decodePathSegment(segments[3] ?? '', 'book ID');
  if (!bookId.trim() || bookId.includes('/') || bookId.includes('\0'))
    invalid('无效书籍标识。');
  const body =
    method === 'POST' &&
    (Number(req.headers['content-length']) > 0 ||
      req.headers['transfer-encoding'])
      ? await readJsonBody(req)
      : {};
  if (dismiss) {
    const subGenre = REFLECTIVE_SUB_GENRES.find(
      (genre) => genre === body.subGenre,
    );
    if (!subGenre || Object.keys(body).length !== 1)
      invalid('请提供有效的子体裁。');
    respond.sendJson(res, 200, {
      entryCard: service.dismiss(bookId, subGenre),
    });
  } else {
    if (Object.keys(body).length) invalid('此接口不接受请求字段。');
    respond.sendJson(
      res,
      200,
      infer
        ? await service.infer(bookId)
        : { entryCard: await service.entryCard(bookId, method === 'GET') },
      { headOnly: method === 'HEAD' },
    );
  }
  return true;
}
