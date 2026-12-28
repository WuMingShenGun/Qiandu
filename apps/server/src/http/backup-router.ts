import { createReadStream, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BACKUP_API_ROUTES } from '@qiandu/shared';
import type { BackupRestoreService } from '../backup/backup-restore-service.ts';
import type { ApiResponseHelpers } from './api-router.ts';
import { readJsonBody } from './json-body.ts';

const DEFAULT_MAX_BACKUP_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

async function readBinaryBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error(`BACKUP_UPLOAD_TOO_LARGE:${maxBytes}`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export async function handleBackupRequest(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  headOnly: boolean,
  service: BackupRestoreService,
  respond: ApiResponseHelpers,
  sendMethodNotAllowed: () => void,
  maxUploadBytes = DEFAULT_MAX_BACKUP_UPLOAD_BYTES,
): Promise<boolean> {
  if (pathname === BACKUP_API_ROUTES.restoreStatus) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendMethodNotAllowed();
      return true;
    }
    respond.sendJson(res, 200, service.getStatus(), { headOnly });
    return true;
  }

  if (pathname === BACKUP_API_ROUTES.createBackup) {
    if (method !== 'POST') {
      sendMethodNotAllowed();
      return true;
    }
    const rawContentLength = req.headers['content-length'];
    let hasBody = Boolean(req.headers['transfer-encoding']);
    if (rawContentLength !== undefined) {
      const trimmed = String(rawContentLength).trim();
      if (!/^\d+$/.test(trimmed)) {
        respond.sendError(res, 400, {
          error: {
            code: 'VALIDATION_ERROR',
            category: 'network',
            message: 'Header "content-length" must be a non-negative integer.',
            retryable: false,
          },
        });
        return true;
      }
      hasBody = hasBody || Number(trimmed) > 0;
    }
    const body = hasBody ? await readJsonBody(req) : {};
    if (
      body.includeBooks !== undefined &&
      typeof body.includeBooks !== 'boolean'
    ) {
      respond.sendError(res, 400, {
        error: {
          code: 'VALIDATION_ERROR',
          category: 'network',
          message: 'Field "includeBooks" must be a boolean.',
          retryable: false,
        },
      });
      return true;
    }

    const artifact = service.createBackup({
      includeBooks: body.includeBooks === true,
    });
    const stat = statSync(artifact.filePath);
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': stat.size,
      'content-disposition': `attachment; filename="${artifact.fileName}"`,
      'x-qiandu-schema-version': String(artifact.schemaVersion),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    const stream = createReadStream(artifact.filePath);
    const cleanupOnce = (() => {
      let cleaned = false;
      return () => {
        if (!cleaned) {
          cleaned = true;
          artifact.cleanup();
        }
      };
    })();
    stream.once('close', cleanupOnce);
    stream.once('error', () => {
      cleanupOnce();
      if (!res.destroyed) {
        res.destroy();
      }
    });
    res.once('close', cleanupOnce);
    stream.pipe(res);
    return true;
  }

  if (pathname === BACKUP_API_ROUTES.restoreBackup) {
    if (method !== 'POST') {
      sendMethodNotAllowed();
      return true;
    }
    let zipBytes: Buffer;
    try {
      zipBytes = await readBinaryBody(req, maxUploadBytes);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith('BACKUP_UPLOAD_TOO_LARGE:')
      ) {
        respond.sendError(res, 413, {
          error: {
            code: 'VALIDATION_ERROR',
            category: 'network',
            message: 'Backup archive exceeds maximum allowed upload size.',
            retryable: false,
          },
        });
        return true;
      }
      throw error;
    }
    if (zipBytes.byteLength === 0) {
      respond.sendError(res, 400, {
        error: {
          code: 'VALIDATION_ERROR',
          category: 'network',
          message: 'Backup upload body cannot be empty.',
          retryable: false,
        },
      });
      return true;
    }
    const result = await service.restoreBackup(zipBytes);
    respond.sendJson(res, 200, result);
    return true;
  }

  return false;
}
