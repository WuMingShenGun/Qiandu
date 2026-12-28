import type { IncomingMessage, ServerResponse } from 'node:http';
import { EXPORT_API_ROUTES } from '@qiandu/shared';
import {
  exportBookJsonBundle,
  exportBookMarkdownBundle,
  exportLibraryZipBundle,
  type ExportContext,
} from '../export/export-service.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { matchRoute } from './cognitive-session-router.ts';

interface ExportRouterDeps {
  readonly getExportContext: () => ExportContext | null;
  readonly respond: ApiResponseHelpers;
}

function buildContentDisposition(utf8Filename: string): string {
  const asciiFallback =
    utf8Filename
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\;]/g, '_')
      .trim() || 'qiandu-export';
  const encoded = encodeURIComponent(utf8Filename).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function sendBinaryDownload(
  res: ServerResponse,
  options: {
    readonly contentType: string;
    readonly filename: string;
    readonly body: Buffer;
    readonly headOnly: boolean;
  },
): void {
  res.writeHead(200, {
    'content-type': options.contentType,
    'content-length': options.body.byteLength,
    'content-disposition': buildContentDisposition(options.filename),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  if (options.headOnly) {
    res.end();
    return;
  }
  res.end(options.body);
}

function sendExportValidationError(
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

export function createExportRouter(deps: ExportRouterDeps) {
  const { respond } = deps;

  return async function handleExportRequest(
    _req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    searchParams: URLSearchParams,
    headOnly: boolean,
  ): Promise<boolean> {
    const markdownMatch = matchRoute(
      pathname,
      EXPORT_API_ROUTES.exportBookMarkdown,
    );
    const jsonMatch = matchRoute(pathname, EXPORT_API_ROUTES.exportBookJson);
    const isLibraryBundle = pathname === EXPORT_API_ROUTES.exportLibraryBundle;

    if (!markdownMatch && !jsonMatch && !isLibraryBundle) {
      return false;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      return sendExportValidationError(
        respond,
        res,
        `Method ${method} is not allowed on ${pathname}.`,
        headOnly,
        405,
      );
    }

    const ctx = deps.getExportContext();
    if (ctx === null) {
      respond.sendError(
        res,
        503,
        {
          error: {
            code: 'INTERNAL_ERROR',
            category: 'network',
            message: 'Export service is not initialized.',
            retryable: true,
          },
        },
        { headOnly },
      );
      return true;
    }

    if (markdownMatch) {
      let requestedBundle: 'zip' | 'md' | undefined;
      for (const key of searchParams.keys()) {
        if (key !== 'bundle' || searchParams.getAll(key).length !== 1) {
          return sendExportValidationError(
            respond,
            res,
            'Unexpected query parameters.',
            headOnly,
          );
        }
      }
      const rawBundle = searchParams.get('bundle');
      if (rawBundle !== null) {
        if (rawBundle !== 'zip' && rawBundle !== 'md') {
          return sendExportValidationError(
            respond,
            res,
            'Query param "bundle" must be "zip" or "md".',
            headOnly,
          );
        }
        requestedBundle = rawBundle;
      }

      const result = exportBookMarkdownBundle(
        ctx,
        markdownMatch[0]!,
        requestedBundle,
      );
      sendBinaryDownload(res, {
        contentType: result.contentType,
        filename: result.filename,
        body: result.body,
        headOnly,
      });
      return true;
    }

    if (searchParams.size > 0) {
      return sendExportValidationError(
        respond,
        res,
        'Unexpected query parameters.',
        headOnly,
      );
    }

    if (jsonMatch) {
      const result = exportBookJsonBundle(ctx, jsonMatch[0]!);
      sendBinaryDownload(res, {
        contentType: 'application/json; charset=utf-8',
        filename: result.filename,
        body: Buffer.from(JSON.stringify(result.payload, null, 2), 'utf8'),
        headOnly,
      });
      return true;
    }

    if (pathname === EXPORT_API_ROUTES.exportLibraryBundle) {
      const result = exportLibraryZipBundle(ctx);
      sendBinaryDownload(res, {
        contentType: 'application/zip',
        filename: result.filename,
        body: result.body,
        headOnly,
      });
      return true;
    }

    return false;
  };
}
