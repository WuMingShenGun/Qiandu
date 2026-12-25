import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useRef, useState } from 'react';
import type {
  BookSummary,
  ReadingMode,
  ReflectiveSubGenre,
} from '@qiandu/shared';
import { libraryClient } from '../../lib/library-client.ts';
import { SubGenreSelect } from '../shared/SubGenreSelect.tsx';

export function ReadingModeSwitch({
  book,
  onChanged,
  disabled = false,
}: {
  book: { id: string; readingMode: ReadingMode; subGenre?: ReflectiveSubGenre };
  onChanged: (book: BookSummary) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [genre, setGenre] = useState<ReflectiveSubGenre>(
    book.subGenre ?? 'undecided',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mutation = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      mutation.current?.abort();
    },
    [book.id],
  );
  const toReflective = book.readingMode === 'cognitive';
  async function confirmModeSwitch() {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setError(null);
    try {
      const updated = await libraryClient.updateBookMetadata(
        book.id,
        {
          readingMode: toReflective ? 'reflective' : 'cognitive',
          ...(toReflective ? { subGenre: genre } : {}),
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setOpen(false);
      onChanged(updated);
    } catch (error) {
      if (!controller.signal.aborted)
        setError(error instanceof Error ? error.message : '切换阅读模式失败。');
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (busy) return;
        if (value) {
          setGenre(book.subGenre ?? 'undecided');
          setError(null);
        }
        setOpen(value);
      }}
    >
      <Dialog.Trigger
        disabled={disabled}
        className="rounded-lg border border-[var(--qiandu-border)] px-3 py-2 text-xs"
      >
        切换阅读模式
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-50 bg-black/30" />
        <Dialog.Content className="qiandu-dialog-panel fixed left-1/2 top-1/2 z-50 w-[min(90vw,28rem)] -translate-x-1/2 -translate-y-1/2 space-y-4 rounded-xl bg-[var(--qiandu-paper)] p-6 text-sm text-[var(--qiandu-ink)] shadow-xl">
          <Dialog.Title className="font-serif text-lg font-bold">
            切换为{toReflective ? '阅读体悟' : '认知理解'}？
          </Dialog.Title>
          <Dialog.Description className="leading-relaxed">
            两套记录都会保留，互不删除。学习记录和 FSRS
            复习进度保留，体悟笔记、体悟卡与对话记录也会保留。
            {toReflective
              ? '将取消认知备课，不会回溯处理旧批注。'
              : '将自动排队补齐认知备课，复用有效结构并补题，授权和模型就绪后继续。'}
          </Dialog.Description>
          {toReflective && (
            <SubGenreSelect value={genre} onChange={setGenre} disabled={busy} />
          )}
          {error && <p role="alert">{error}</p>}
          <div className="flex justify-end gap-3">
            <Dialog.Close disabled={busy}>取消</Dialog.Close>
            <button
              disabled={busy}
              onClick={() => void confirmModeSwitch()}
              className="rounded-lg bg-[var(--qiandu-ink)] px-4 py-2 text-[var(--qiandu-paper)]"
            >
              {busy ? '正在切换…' : '确认切换'}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
