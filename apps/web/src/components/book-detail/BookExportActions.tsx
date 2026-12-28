import { Download, FileJson, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiClientError } from '../../lib/auth-client.ts';
import {
  backupExportClient,
  triggerBrowserDownload,
  type BackupExportClient,
} from '../../lib/backup-export-client.ts';

interface BookExportActionsProps {
  readonly bookId: string;
  readonly offline: boolean;
  readonly client?: BackupExportClient;
}

const OFFLINE_EXPORT_TITLE = '离线状态下不可导出，请连接服务端后重试';

export function BookExportActions({
  bookId,
  offline,
  client = backupExportClient,
}: BookExportActionsProps) {
  const [busyKind, setBusyKind] = useState<'markdown' | 'json' | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, []);

  const runExport = useCallback(
    async (kind: 'markdown' | 'json') => {
      if (offline || busyKind !== null) return;
      setErrorMessage(null);
      setBusyKind(kind);
      const controller = new AbortController();
      controllerRef.current = controller;
      try {
        const file =
          kind === 'markdown'
            ? await client.downloadBookMarkdown(
                bookId,
                undefined,
                controller.signal,
              )
            : await client.downloadBookJson(bookId, controller.signal);
        if (!mountedRef.current || controller.signal.aborted) return;
        triggerBrowserDownload(file.bytes, file.filename, file.contentType);
      } catch (error) {
        if (!mountedRef.current || controller.signal.aborted) return;
        setErrorMessage(
          error instanceof ApiClientError
            ? error.userMessage
            : error instanceof Error
              ? error.message
              : '导出失败，请稍后重试',
        );
      } finally {
        if (mountedRef.current && controllerRef.current === controller) {
          controllerRef.current = null;
          setBusyKind(null);
        }
      }
    },
    [bookId, busyKind, client, offline],
  );

  const disabled = offline || busyKind !== null;
  const buttonClass =
    'inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <div className="space-y-1.5 pt-1">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={disabled}
          title={offline ? OFFLINE_EXPORT_TITLE : undefined}
          onClick={() => void runExport('markdown')}
          className={buttonClass}
        >
          {busyKind === 'markdown' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          导出 Obsidian 笔记
        </button>
        <button
          type="button"
          disabled={disabled}
          title={offline ? OFFLINE_EXPORT_TITLE : undefined}
          onClick={() => void runExport('json')}
          className={buttonClass}
        >
          {busyKind === 'json' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <FileJson className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          导出 JSON
        </button>
        {offline && (
          <span className="text-[11px] text-[var(--qiandu-muted)]">
            导出需要连接服务端
          </span>
        )}
      </div>
      {errorMessage && (
        <p
          role="alert"
          className="text-[11px] text-[var(--qiandu-danger-text)]"
        >
          {errorMessage}
        </p>
      )}
    </div>
  );
}
