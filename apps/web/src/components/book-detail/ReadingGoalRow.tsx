import { useEffect, useRef, useState } from 'react';
import type { BookSummary } from '@qiandu/shared';
import { libraryClient } from '../../lib/library-client.ts';

interface ReadingGoalRowProps {
  readonly bookId: string;
  readonly readingGoal?: string | null;
  readonly offline: boolean;
  readonly onChanged: (book: BookSummary) => void;
}

export function ReadingGoalRow({
  bookId,
  readingGoal,
  offline,
  onChanged,
}: ReadingGoalRowProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(readingGoal ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mutation = useRef<AbortController | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(
    () => () => {
      mutation.current?.abort();
      mutation.current = null;
    },
    [bookId],
  );

  useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);

  async function save(value: string | null) {
    if (offline || mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await libraryClient.updateBookMetadata(
        bookId,
        { readingGoal: value },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setDraft(updated.readingGoal ?? '');
      setEditing(false);
      onChanged(updated);
      setNotice(value === null ? '已清空全书目标' : '全书目标已保存');
    } catch (caught) {
      if (!controller.signal.aborted) {
        setError(caught instanceof Error ? caught.message : '保存失败。');
      }
    } finally {
      if (mutation.current === controller) {
        mutation.current = null;
        setBusy(false);
      }
    }
  }

  if (offline) {
    return (
      <div className="col-span-2 border-t border-[var(--qiandu-border)]/70 pt-3 sm:col-span-3">
        <dt className="text-[var(--qiandu-muted)]">全书目标</dt>
        <dd className="mt-1 whitespace-pre-wrap leading-relaxed font-medium text-[var(--qiandu-ink)]">
          {readingGoal || '尚未设置'}
        </dd>
      </div>
    );
  }

  return (
    <div className="col-span-2 border-t border-[var(--qiandu-border)]/70 pt-3 sm:col-span-3">
      <dt className="text-[var(--qiandu-muted)]">全书目标</dt>
      <dd className="mt-1 space-y-1.5">
        {editing ? (
          <div className="space-y-2">
            <textarea
              ref={textareaRef}
              aria-label="编辑全书目标"
              rows={3}
              value={draft}
              disabled={busy}
              onChange={(event) => setDraft(event.target.value)}
              className="w-full resize-y rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2 text-xs leading-relaxed text-[var(--qiandu-ink)] outline-none focus:border-[var(--qiandu-accent)] disabled:opacity-50"
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void save(draft.trim() ? draft : null)}
                className="rounded border border-[var(--qiandu-accent)] bg-[var(--qiandu-accent)] px-2.5 py-1 text-[11px] text-[var(--qiandu-contrast)] disabled:opacity-50"
              >
                保存
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void save(null)}
                className="rounded border border-[var(--qiandu-border)] px-2.5 py-1 text-[11px] text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
              >
                清空
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setDraft(readingGoal ?? '');
                  setEditing(false);
                  setError(null);
                }}
                className="rounded border border-[var(--qiandu-border)] px-2.5 py-1 text-[11px] text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
              >
                取消
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            aria-label="编辑全书目标"
            disabled={busy}
            onClick={() => {
              setDraft(readingGoal ?? '');
              setNotice(null);
              setError(null);
              setEditing(true);
            }}
            className="w-full whitespace-pre-wrap text-left font-medium text-[var(--qiandu-ink)] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--qiandu-accent)] disabled:opacity-50"
          >
            {readingGoal || '尚未设置'}
          </button>
        )}
        {notice && (
          <p role="status" className="text-[11px] text-[var(--qiandu-sage)]">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" className="text-[11px] text-[var(--qiandu-danger)]">
            {error}
          </p>
        )}
      </dd>
    </div>
  );
}
