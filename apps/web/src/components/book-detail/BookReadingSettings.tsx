import { useEffect, useRef, useState } from 'react';
import type { BookSummary, UpdateBookMetadataRequest } from '@qiandu/shared';
import { libraryClient } from '../../lib/library-client.ts';
import { ReadingModeSwitch } from './ReadingModeSwitch.tsx';
import { SubGenreSelect } from '../shared/SubGenreSelect.tsx';

export function BookReadingSettings({
  book,
  onChanged,
}: {
  book: BookSummary;
  onChanged: (book: BookSummary) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mutation = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      mutation.current?.abort();
    },
    [book.id],
  );
  async function update(patch: UpdateBookMetadataRequest) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setError(null);
    try {
      const updated = await libraryClient.updateBookMetadata(
        book.id,
        patch,
        controller.signal,
      );
      if (!controller.signal.aborted) onChanged(updated);
    } catch (error) {
      if (!controller.signal.aborted)
        setError(error instanceof Error ? error.message : '保存失败。');
    } finally {
      if (!controller.signal.aborted) {
        mutation.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <section className="flex flex-wrap items-center gap-4 rounded-xl border border-[var(--qiandu-border)] p-4 text-xs">
      <ReadingModeSwitch book={book} onChanged={onChanged} disabled={busy} />
      {book.readingMode === 'reflective' && (
        <SubGenreSelect
          value={book.subGenre}
          disabled={busy}
          onChange={(subGenre) => void update({ subGenre })}
        />
      )}
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={book.allowOutboundContent}
          disabled={busy}
          onChange={(event) =>
            void update({ allowOutboundContent: event.target.checked })
          }
        />
        允许本书原文外发
      </label>
      <p className="text-[var(--qiandu-muted)]">
        关闭外发会取消备课。阅读与本地笔记不受影响。
      </p>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
