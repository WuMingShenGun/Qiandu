import * as Dialog from '@radix-ui/react-dialog';
import * as AlertDialog from '@radix-ui/react-dialog';
import { RotateCcw, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import type { BookSummary, ClearTrashRequest } from '@qiandu/shared';
import type { BookshelfDisplayBook } from './BookshelfHeroCard.tsx';

interface TrashBooksDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly trashBooks: readonly BookSummary[];
  readonly busyId: string | null;
  readonly onRestore: (book: BookSummary) => void;
  readonly onPurgeBook: (book: BookSummary) => void;
  readonly onClearTrash: (snapshot: ClearTrashRequest) => void;
  readonly loading: boolean;
  readonly notice: string | null;
  readonly errorMessage: string | null;
}

function formatPurgeDate(iso: string | null): string {
  if (!iso) {
    return '7 天后到期';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleDateString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function TrashBooksDialog({
  open,
  onOpenChange,
  trashBooks,
  busyId,
  onRestore,
  onPurgeBook,
  onClearTrash,
  loading,
  notice,
  errorMessage,
}: TrashBooksDialogProps) {
  const [confirmation, setConfirmation] = useState<
    { book: BookSummary } | { snapshot: ClearTrashRequest } | null
  >(null);
  const unavailable = loading || busyId !== null;
  return (
    <>
      <Dialog.Root
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmation(null);
          onOpenChange(nextOpen);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-40 bg-black/35 backdrop-blur-[1px]" />
          <Dialog.Content className="qiandu-dialog-panel fixed top-1/2 left-1/2 z-50 flex max-h-[82dvh] w-[min(540px,92vw)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 font-sans text-[var(--qiandu-ink)] shadow-xl">
            <div className="flex items-start justify-between gap-3 border-b border-[var(--qiandu-border)] pb-4">
              <div>
                <Dialog.Title className="font-serif text-lg font-bold">
                  7 天回收站
                </Dialog.Title>
                <Dialog.Description className="mt-1 text-xs text-[var(--qiandu-muted)]">
                  书籍保留 7 天，可随时恢复，也可立即永久删除。
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="关闭回收站窗口"
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>

            {notice && (
              <p role="status" className="mt-3 text-sm">
                {notice}
              </p>
            )}
            {errorMessage && (
              <p
                role="alert"
                className="mt-3 text-sm text-[var(--qiandu-danger-text)]"
              >
                {errorMessage}
              </p>
            )}
            <div
              className="mt-4 flex-1 overflow-y-auto pr-1"
              aria-busy={loading}
            >
              {trashBooks.length === 0 ? (
                <p className="rounded-xl border border-dashed border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-4 py-8 text-center text-xs text-[var(--qiandu-muted)]">
                  回收站为空。
                </p>
              ) : (
                <ul className="space-y-2.5">
                  {trashBooks.map((book) => (
                    <li
                      key={book.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-3 text-xs"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="truncate font-serif text-sm font-semibold text-[var(--qiandu-ink)]">
                          《{book.title}》
                        </p>
                        <p className="text-[11px] text-[var(--qiandu-muted)]">
                          {book.pageCount} 页 · 清理时间：
                          {formatPurgeDate(book.purgeAfter)}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={unavailable}
                        onClick={() => onRestore(book)}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3 py-1.5 font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        {busyId === book.id ? '恢复中…' : '恢复到书架'}
                      </button>
                      <button
                        type="button"
                        aria-label={'永久删除《' + book.title + '》'}
                        disabled={unavailable}
                        onClick={() => setConfirmation({ book })}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--qiandu-danger-border)] px-3 py-1.5 font-medium text-[var(--qiandu-danger-text)] disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        永久删除
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--qiandu-border)] pt-4 text-xs">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={unavailable || trashBooks.length === 0}
                  onClick={() => {
                    const books = trashBooks.flatMap(({ id, deletedAt }) =>
                      deletedAt === null ? [] : [{ id, deletedAt }],
                    );
                    if (books.length > 0)
                      setConfirmation({ snapshot: { books } });
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-danger-border)] px-3 py-1.5 font-medium text-[var(--qiandu-danger-text)] disabled:opacity-45"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {busyId === 'purge-all' ? '正在清空…' : '清空回收站'}
                </button>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-1.5 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
                >
                  关闭
                </button>
              </Dialog.Close>
            </div>
            <AlertDialog.Root
              open={confirmation !== null}
              onOpenChange={(nextOpen) => {
                if (!nextOpen) setConfirmation(null);
              }}
            >
              <AlertDialog.Portal>
                <AlertDialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-[60] bg-black/40" />
                <AlertDialog.Content className="qiandu-dialog-panel fixed top-1/2 left-1/2 z-[61] w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 text-[var(--qiandu-ink)] shadow-xl">
                  <AlertDialog.Title className="font-serif text-lg font-bold">
                    永久删除确认
                  </AlertDialog.Title>
                  <AlertDialog.Description className="mt-2 text-sm leading-relaxed text-[var(--qiandu-muted)]">
                    {confirmation && 'snapshot' in confirmation
                      ? '永久删除当前选定的 ' +
                        confirmation.snapshot.books.length +
                        ' 本书及其笔记、进度和本地文件？此操作无法撤销。'
                      : '永久删除《' +
                        (confirmation?.book.title ?? '') +
                        '》及其笔记、进度和本地文件？此操作无法撤销。'}
                  </AlertDialog.Description>
                  <div className="mt-5 flex justify-end gap-2 text-sm">
                    <AlertDialog.Close className="rounded-lg border border-[var(--qiandu-border)] px-3 py-2">
                      取消
                    </AlertDialog.Close>
                    <AlertDialog.Close asChild>
                      <button
                        type="button"
                        disabled={unavailable}
                        onClick={() => {
                          const selected = confirmation;
                          setConfirmation(null);
                          if (!selected) return;
                          if ('snapshot' in selected)
                            onClearTrash(selected.snapshot);
                          else onPurgeBook(selected.book);
                        }}
                        className="rounded-lg bg-[var(--qiandu-danger-text)] px-3 py-2 text-white disabled:opacity-50"
                      >
                        永久删除
                      </button>
                    </AlertDialog.Close>
                  </div>
                </AlertDialog.Content>
              </AlertDialog.Portal>
            </AlertDialog.Root>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

interface ConfirmDeleteBookDialogProps {
  readonly book: BookshelfDisplayBook | null;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: (book: BookshelfDisplayBook) => void;
}

export function ConfirmDeleteBookDialog({
  book,
  busy,
  onCancel,
  onConfirm,
}: ConfirmDeleteBookDialogProps) {
  return (
    <Dialog.Root
      open={book !== null}
      onOpenChange={(open) => {
        if (!open) {
          onCancel();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-40 bg-black/35 backdrop-blur-[1px]" />
        <Dialog.Content className="qiandu-dialog-panel fixed top-1/2 left-1/2 z-50 w-[min(440px,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 font-sans text-[var(--qiandu-ink)] shadow-xl">
          <Dialog.Title className="font-serif text-lg font-bold">
            移入 7 天回收站？
          </Dialog.Title>
          <Dialog.Description className="mt-2 text-xs leading-relaxed text-[var(--qiandu-muted)]">
            确定将《{book?.title ?? ''}》移入回收站吗？7
            天内可随时从书架右上角「回收站」一键恢复，同时本地离线只读缓存中的该书副本会被清除。
          </Dialog.Description>
          <div className="mt-5 flex items-center justify-end gap-2 text-xs">
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={busy}
                className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
              >
                取消
              </button>
            </Dialog.Close>
            {book && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onConfirm(book)}
                className="rounded-lg border border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] px-4 py-2 font-medium text-[var(--qiandu-danger-text)] transition hover:opacity-90 disabled:opacity-50"
              >
                {busy ? '正在移入…' : '确认移入回收站'}
              </button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
