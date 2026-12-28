import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, FileArchive, X } from 'lucide-react';

export interface SelectedRestoreFile {
  readonly name: string;
  readonly size: number;
}

interface RestoreConfirmDialogProps {
  readonly file: SelectedRestoreFile | null;
  readonly busy?: boolean;
  readonly usePortal?: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

export function formatArchiveSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function RestoreConfirmDialog({
  file,
  busy = false,
  usePortal = true,
  onCancel,
  onConfirm,
}: RestoreConfirmDialogProps) {
  const dialogBody = (
    <>
      <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-50 bg-black/35 backdrop-blur-[1px]" />
      <Dialog.Content
        data-restore-confirm-dialog="true"
        className="qiandu-dialog-panel fixed top-1/2 left-1/2 z-50 w-[min(460px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-5 font-sans text-[var(--qiandu-ink)] shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]">
              <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            </span>
            <Dialog.Title className="font-serif text-base font-bold">
              确认从备份包在线热恢复？
            </Dialog.Title>
          </div>
          <Dialog.Close asChild>
            <button
              type="button"
              disabled={busy}
              aria-label="取消恢复"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)] disabled:opacity-50"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </Dialog.Close>
        </div>

        <Dialog.Description className="mt-3 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-xs leading-relaxed text-[var(--qiandu-warn-text)]">
          恢复将原子替换当前数据库中的所有书籍进度与笔记；若备份包损坏或版本不兼容，系统会自动回滚确保当前数据不丢失。
        </Dialog.Description>

        {file && (
          <div className="mt-3 flex items-center gap-2.5 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2.5 text-xs">
            <FileArchive
              className="h-4 w-4 shrink-0 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-[var(--qiandu-ink)]">
                {file.name}
              </p>
              <p className="font-mono text-[11px] text-[var(--qiandu-muted)]">
                文件大小：{formatArchiveSize(file.size)}
              </p>
            </div>
          </div>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <Dialog.Close asChild>
            <button
              type="button"
              disabled={busy}
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
            >
              取消
            </button>
          </Dialog.Close>
          <button
            type="button"
            disabled={busy || !file}
            data-confirm-restore="true"
            onClick={onConfirm}
            className="rounded-lg bg-[var(--qiandu-accent)] px-3.5 py-2 text-xs font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
          >
            确认开始恢复
          </button>
        </div>
      </Dialog.Content>
    </>
  );

  return (
    <Dialog.Root
      open={file !== null}
      onOpenChange={(open) => {
        if (!open && !busy) {
          onCancel();
        }
      }}
    >
      {usePortal ? <Dialog.Portal>{dialogBody}</Dialog.Portal> : dialogBody}
    </Dialog.Root>
  );
}
