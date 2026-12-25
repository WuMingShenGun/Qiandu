import * as Dialog from '@radix-ui/react-dialog';
import { Trash2, X } from 'lucide-react';
import type { NoteRecord } from '@qiandu/shared';

interface NoteDeleteDialogProps {
  readonly note: NoteRecord | null;
  readonly busy?: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/**
 * Accessible confirmation dialog shown before deleting an annotation (body non-empty).
 * Displays a preview of the annotation body and supports Escape to cancel.
 */
export function NoteDeleteDialog({
  note,
  busy = false,
  onCancel,
  onConfirm,
}: NoteDeleteDialogProps) {
  const quote = note && note.anchor.kind === 'quote' ? note.anchor.quote : '';

  return (
    <Dialog.Root
      open={note !== null}
      onOpenChange={(open) => {
        if (!open && !busy) {
          onCancel();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-50 bg-black/35 backdrop-blur-[1px]" />
        <Dialog.Content
          data-note-delete-dialog="true"
          className="qiandu-dialog-panel fixed top-1/2 left-1/2 z-50 w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-5 font-sans text-[var(--qiandu-ink)] shadow-2xl"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--qiandu-danger-bg)] text-[var(--qiandu-danger-text)]">
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </span>
              <Dialog.Title className="font-serif text-base font-bold">
                确认删除这条批注？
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
            删除后可在 5
            秒内点击底部提示栏中的「撤销」恢复。以下批注内容将被移出当前记录：
          </Dialog.Description>

          {note && (
            <div
              data-delete-preview="true"
              className="mt-3 space-y-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3"
            >
              {quote && (
                <blockquote className="line-clamp-2 border-l-2 border-[var(--qiandu-accent)]/60 pl-2 font-serif text-xs text-[var(--qiandu-muted)]">
                  {quote}
                </blockquote>
              )}
              <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed text-[var(--qiandu-ink)]">
                {note.body}
              </p>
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
              disabled={busy}
              data-confirm-delete-note="true"
              onClick={onConfirm}
              className="rounded-lg bg-[var(--qiandu-danger-text)] px-3.5 py-2 text-xs font-medium text-white transition hover:opacity-90 disabled:opacity-50"
            >
              确认删除
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
