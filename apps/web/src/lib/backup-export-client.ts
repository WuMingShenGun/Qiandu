import {
  BACKUP_API_ROUTES,
  EXPORT_API_ROUTES,
  buildBookExportJsonRoute,
  buildBookExportMarkdownRoute,
  type ApiErrorBody,
  type CreateBackupRequest,
  type RestoreBackupResponse,
  type RestoreStatusResponse,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';
import type { FetchLike } from './capabilities-client.ts';

interface BinaryDownloadResult {
  readonly filename: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

interface BackupDownloadResult {
  readonly filename: string;
  readonly schemaVersion: number | null;
  readonly bytes: Uint8Array;
}

interface BackupExportClientOptions {
  readonly fetchImpl?: FetchLike;
  readonly baseUrl?: string;
}

export interface BackupExportClient {
  downloadBookMarkdown(
    bookId: string,
    bundle?: 'zip' | 'md',
    signal?: AbortSignal,
  ): Promise<BinaryDownloadResult>;
  downloadBookJson(
    bookId: string,
    signal?: AbortSignal,
  ): Promise<BinaryDownloadResult>;
  downloadLibraryBundle(signal?: AbortSignal): Promise<BinaryDownloadResult>;
  createBackup(
    options?: CreateBackupRequest,
    signal?: AbortSignal,
  ): Promise<BackupDownloadResult>;
  restoreBackup(
    archiveBytes: Blob | ArrayBuffer | Uint8Array,
    signal?: AbortSignal,
  ): Promise<RestoreBackupResponse>;
  getRestoreStatus(signal?: AbortSignal): Promise<RestoreStatusResponse>;
}

function normalizeBaseUrl(baseUrl?: string): string {
  if (!baseUrl) return '';
  return baseUrl.replace(/\/+$/, '');
}

function sanitizeDownloadFilename(candidate: string): string | null {
  const cleaned = candidate.replace(/[/\\"\r\n\0]/g, '').trim();
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
    return null;
  }
  return cleaned;
}

export function parseContentDispositionFilename(
  header: string | null,
  fallback: string,
): string {
  if (!header) return fallback;

  const utf8Match = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (utf8Match?.[1]) {
    try {
      const sanitized = sanitizeDownloadFilename(
        decodeURIComponent(utf8Match[1].trim()),
      );
      if (sanitized) return sanitized;
    } catch {
      // Fall through to ASCII filename parameter when percent-encoding is malformed.
    }
  }

  const quotedMatch = /filename\s*=\s*"([^"]+)"/i.exec(header);
  if (quotedMatch?.[1]) {
    const sanitized = sanitizeDownloadFilename(quotedMatch[1]);
    if (sanitized) return sanitized;
  }

  const plainMatch = /filename\s*=\s*([^;\s]+)/i.exec(header);
  if (plainMatch?.[1]) {
    const sanitized = sanitizeDownloadFilename(plainMatch[1]);
    if (sanitized) return sanitized;
  }

  return fallback;
}

async function parseApiError(
  response: Response,
  fallback: string,
): Promise<ApiClientError> {
  const payload = (await response
    .json()
    .catch(() => null)) as Partial<ApiErrorBody> | null;
  const err = payload?.error;
  return new ApiClientError({
    status: response.status,
    code: err?.code,
    category: err?.category,
    message: err?.message ?? `${fallback}（HTTP ${response.status}）`,
    retryable: err?.retryable,
    retryAfterSeconds: err?.retryAfterSeconds,
    lockedUntil: err?.lockedUntil,
    requestId: err?.requestId,
    canSwitchModel: err?.canSwitchModel,
    reason: err?.reason,
  });
}

function toRequestBody(bytes: Blob | ArrayBuffer | Uint8Array): BodyInit {
  if (bytes instanceof Blob || bytes instanceof ArrayBuffer) {
    return bytes;
  }
  return new Uint8Array(bytes);
}

export function triggerBrowserDownload(
  bytes: Uint8Array,
  filename: string,
  contentType: string,
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return;
  }
  const copy = new Uint8Array(bytes);
  const blob = new Blob([copy.buffer], { type: contentType });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, 1000);
  }
}

export function createBackupExportClient(
  options: BackupExportClientOptions = {},
): BackupExportClient {
  const fetchImpl: FetchLike =
    options.fetchImpl ?? ((input, init) => fetch(input, init));
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const resolveUrl = (path: string) => `${baseUrl}${path}`;

  async function fetchBinaryDownload(
    path: string,
    fallbackFilename: string,
    errorFallback: string,
    init?: RequestInit,
  ): Promise<{ response: Response; result: BinaryDownloadResult }> {
    const response = await fetchImpl(resolveUrl(path), {
      credentials: 'same-origin',
      ...init,
    });
    if (!response.ok) {
      throw await parseApiError(response, errorFallback);
    }
    const contentType =
      response.headers.get('content-type') ?? 'application/octet-stream';
    const filename = parseContentDispositionFilename(
      response.headers.get('content-disposition'),
      fallbackFilename,
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { response, result: { filename, contentType, bytes } };
  }

  return {
    async downloadBookMarkdown(bookId, bundle, signal) {
      const ext = bundle === 'zip' ? 'zip' : 'md';
      const { result } = await fetchBinaryDownload(
        buildBookExportMarkdownRoute(bookId, bundle),
        `book-${bookId}.${ext}`,
        '导出 Obsidian 笔记失败',
        { method: 'GET', signal },
      );
      return result;
    },

    async downloadBookJson(bookId, signal) {
      const { result } = await fetchBinaryDownload(
        buildBookExportJsonRoute(bookId),
        `book-${bookId}.json`,
        '导出 JSON 失败',
        { method: 'GET', signal },
      );
      return result;
    },

    async downloadLibraryBundle(signal) {
      const { result } = await fetchBinaryDownload(
        EXPORT_API_ROUTES.exportLibraryBundle,
        'qiandu-library.zip',
        '导出全库笔记包失败',
        { method: 'GET', signal },
      );
      return result;
    },

    async createBackup(requestOptions, signal) {
      const { response, result } = await fetchBinaryDownload(
        BACKUP_API_ROUTES.createBackup,
        'qiandu-backup.zip',
        '创建备份快照失败',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            includeBooks: Boolean(requestOptions?.includeBooks),
          }),
          signal,
        },
      );
      const rawVersion = response.headers.get('x-qiandu-schema-version');
      const parsedVersion = rawVersion !== null ? Number(rawVersion) : NaN;
      return {
        filename: result.filename,
        schemaVersion: Number.isInteger(parsedVersion) ? parsedVersion : null,
        bytes: result.bytes,
      };
    },

    async restoreBackup(archiveBytes, signal) {
      const response = await fetchImpl(
        resolveUrl(BACKUP_API_ROUTES.restoreBackup),
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/zip' },
          body: toRequestBody(archiveBytes),
          signal,
        },
      );
      if (!response.ok) {
        throw await parseApiError(response, '备份恢复失败');
      }
      return (await response.json()) as RestoreBackupResponse;
    },

    async getRestoreStatus(signal) {
      const response = await fetchImpl(
        resolveUrl(BACKUP_API_ROUTES.restoreStatus),
        {
          method: 'GET',
          credentials: 'same-origin',
          signal,
        },
      );
      if (!response.ok) {
        throw await parseApiError(response, '读取恢复状态失败');
      }
      return (await response.json()) as RestoreStatusResponse;
    },
  };
}

export const backupExportClient = createBackupExportClient();
