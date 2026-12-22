import { AlertTriangle } from 'lucide-react';
import type { NoteCategory } from '@qiandu/shared';
import type { CachedReadOnlyNote } from '../../lib/offline-cache.ts';

const CATEGORY_LABEL: Readonly<Record<NoteCategory, string>> = {
  thought: '想法',
  question: '疑问',
  disagree: '反对',
  connection: '联想',
};

interface ReaderOfflineNotesListProps {
  readonly notes: readonly CachedReadOnlyNote[];
  readonly onJumpToPage: (physicalPage: number) => void;
}

export function ReaderOfflineNotesList({
  notes,
  onJumpToPage,
}: ReaderOfflineNotesListProps) {
  if (notes.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-5 text-center leading-relaxed text-[var(--qiandu-muted)]">
        离线缓存中暂无笔记记录。
      </p>
    );
  }

  return (
    <ul className="space-y-2">
      {notes.map((note) => (
        <li
          key={note.id}
          className="rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-2xs text-[var(--qiandu-muted)]">
            <div className="flex flex-wrap items-center gap-1.5">
              <span>
                {note.printedPage ? `p.${note.printedPage}` : '本章想法'}
              </span>
              {note.category && (
                <span className="rounded bg-[var(--qiandu-tint)] px-1.5 py-0.5 text-2xs text-[var(--qiandu-accent)]">
                  {CATEGORY_LABEL[note.category]}
                </span>
              )}
              {note.anchorStatus === 'needs_reanchor' && (
                <span
                  data-offline-needs-reanchor={note.id}
                  className="inline-flex items-center gap-1 rounded border border-dashed border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-1.5 py-0.5 text-2xs font-medium text-[var(--qiandu-warn-text)]"
                >
                  <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                  待重新定位
                </span>
              )}
            </div>
            {note.physicalPage !== null && (
              <button
                type="button"
                onClick={() => onJumpToPage(note.physicalPage!)}
                className="shrink-0 font-medium text-[var(--qiandu-accent)] hover:underline"
              >
                定位原文
              </button>
            )}
          </div>
          {note.quote && (
            <blockquote className="mt-1.5 border-l-2 border-[var(--qiandu-accent)] pl-2.5 font-serif text-sm leading-relaxed text-[var(--qiandu-muted)]">
              {note.quote}
            </blockquote>
          )}
          {note.body && (
            <p className="mt-2 whitespace-pre-wrap leading-relaxed text-[var(--qiandu-ink)]">
              {note.body}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}
