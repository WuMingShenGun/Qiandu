import * as Dialog from '@radix-ui/react-dialog';
import { Trash2, X } from 'lucide-react';
import type { ReactNode } from 'react';

interface ConfirmDeleteThreadDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly detail?: ReactNode;
  readonly error?: string;
  readonly busy?: boolean;
  readonly cancelLabel?: string;
  readonly confirmLabel?: string;
  readonly busyLabel?: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

export function ConfirmDeleteThreadDialog({
  open,
  title,
  description,
  detail,
  error = '',
  busy = false,
  cancelLabel = '取消',
  confirmLabel = '确认删除',
  busyLabel = '正在删除…',
  onCancel,
  onConfirm,
}: ConfirmDeleteThreadDialogProps) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-[70] bg-black/30" />
        <Dialog.Content
          data-dialogue-surface="true"
          data-thread-delete-dialog="true"
          data-qiandu-font-scope="sidebar"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
          }}
          className="qiandu-dialog-panel fixed top-1/2 left-1/2 z-[71] w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-5 font-sans text-sm text-[var(--qiandu-ink)] shadow-xl"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--qiandu-danger-bg)] text-[var(--qiandu-danger-text)]">
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </span>
              <Dialog.Title className="font-serif text-base font-bold">
                {title}
              </Dialog.Title>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={busy}
                aria-label="取消删除"
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)] disabled:opacity-50"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>
          <Dialog.Description className="mt-2.5 text-xs leading-relaxed text-[var(--qiandu-muted)]">
            {description}
          </Dialog.Description>
          {detail}
          {error && (
            <p
              role="alert"
              className="mt-3 text-xs text-[var(--qiandu-danger-text)]"
            >
              {error}
            </p>
          )}
          <div className="mt-5 flex items-center justify-end gap-2">
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={busy}
                className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
              >
                {cancelLabel}
              </button>
            </Dialog.Close>
            <button
              type="button"
              disabled={busy}
              data-confirm-delete-thread="true"
              onClick={onConfirm}
              className="rounded-lg bg-[var(--qiandu-danger-text)] px-3.5 py-2 text-xs font-medium text-white transition hover:opacity-90 disabled:opacity-50"
            >
              {busy ? busyLabel : confirmLabel}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
