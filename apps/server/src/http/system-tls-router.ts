import type { IncomingMessage, ServerResponse } from 'node:http';
import { SYSTEM_TLS_API_ROUTES } from '@qiandu/shared';
import type { LocalTlsCa } from '../secrets/local-tls-ca.ts';
import type { ApiResponseHelpers } from './api-router.ts';

function sendRawDownload(
  res: ServerResponse,
  options: {
    readonly contentType: string;
    readonly filename: string;
    readonly body: string;
    readonly headOnly: boolean;
  },
): void {
  const bytes = Buffer.from(options.body, 'utf8');
  res.writeHead(200, {
    'content-type': options.contentType,
    'content-length': bytes.byteLength,
    'content-disposition': `attachment; filename="${options.filename}"`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  if (options.headOnly) {
    res.end();
    return;
  }
  res.end(bytes);
}

export async function handlePublicSystemTlsRequest(
  _req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  headOnly: boolean,
  localTlsCa: LocalTlsCa,
  methodNotAllowed: () => void,
): Promise<boolean> {
  if (pathname === SYSTEM_TLS_API_ROUTES.localCaCrt) {
    if (method !== 'GET' && method !== 'HEAD') {
      methodNotAllowed();
      return true;
    }
    const rootCaPem = await localTlsCa.getRootCaPem();
    if (rootCaPem.includes('PRIVATE KEY')) {
      throw new Error(
        'Refusing to serve private key material on public CA route.',
      );
    }
    sendRawDownload(res, {
      contentType: 'application/x-x509-ca-cert',
      filename: 'qiandu-local-ca.crt',
      body: rootCaPem,
      headOnly,
    });
    return true;
  }

  if (pathname === SYSTEM_TLS_API_ROUTES.localCaMobileconfig) {
    if (method !== 'GET' && method !== 'HEAD') {
      methodNotAllowed();
      return true;
    }
    const mobileconfigXml = await localTlsCa.getMobileconfigXml();
    if (mobileconfigXml.includes('PRIVATE KEY')) {
      throw new Error(
        'Refusing to serve private key material on public mobileconfig route.',
      );
    }
    sendRawDownload(res, {
      contentType: 'application/x-apple-aspen-config',
      filename: 'qiandu-local-ca.mobileconfig',
      body: mobileconfigXml,
      headOnly,
    });
    return true;
  }

  return false;
}

export async function handleProtectedSystemTlsRequest(
  _req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  headOnly: boolean,
  localTlsCa: LocalTlsCa,
  getTlsStatusContext: () => {
    readonly port: number;
    readonly externalHttpsOrigin: string | null;
    readonly host?: string;
  },
  respond: ApiResponseHelpers,
  methodNotAllowed: () => void,
): Promise<boolean> {
  if (pathname === SYSTEM_TLS_API_ROUTES.tlsStatus) {
    if (method !== 'GET' && method !== 'HEAD') {
      methodNotAllowed();
      return true;
    }
    const status = await localTlsCa.getStatus(getTlsStatusContext());
    respond.sendJson(res, 200, status, { headOnly });
    return true;
  }
  return false;
}
