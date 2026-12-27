import type { CachedReadOnlyNote } from '../../lib/offline-cache.ts';
import { HighlightedText } from '../notes-page-filters.tsx';

export function CachedNoteEntry({
  bookId,
  bookTitle,
  note,
  query,
  onJump,
}: {
  bookId: string;
  bookTitle: string;
  note: CachedReadOnlyNote;
  query: string;
  onJump: (bookId: string, physicalPage: number, noteId?: string) => void;
}) {
  const location = note.printedPage
    ? '第 ' + note.printedPage + ' 页'
    : note.chapterId
      ? '本章想法'
      : '全书体悟';
  return (
    <article className="space-y-2 rounded-xl border bg-[var(--qiandu-paper)] p-3">
      <p className="text-xs text-[var(--qiandu-muted)]">
        {bookTitle} · {location}{' '}
        {note.anchorStatus === 'needs_reanchor' ? '· 待重新定位' : ''}
      </p>
      {note.quote && (
        <blockquote className="border-l-2 pl-3 text-sm">
          <HighlightedText text={note.quote} query={query} />
        </blockquote>
      )}
      {note.body && (
        <p className="whitespace-pre-wrap text-sm">
          <HighlightedText text={note.body} query={query} />
        </p>
      )}
      {note.physicalPage && (
        <button
          onClick={() => onJump(bookId, note.physicalPage!, note.id)}
          className="text-xs text-[var(--qiandu-accent)]"
        >
          打开缓存原文页
        </button>
      )}
    </article>
  );
}
