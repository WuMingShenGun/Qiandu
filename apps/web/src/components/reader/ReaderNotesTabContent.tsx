import { FileText, MessageSquarePlus, WifiOff } from 'lucide-react';
import { useMemo } from 'react';
import type {
  BookChapterSummary,
  FeatureCapability,
  NoteCategory,
  NoteRecord,
  ReadingMode,
  ReflectiveDialogueContext,
} from '@qiandu/shared';
import type { CachedReadOnlyNote } from '../../lib/offline-cache.ts';
import {
  AiUnavailableInlineCard,
  needsModelSetup,
} from '../AiUnavailableInlineCard.tsx';
import { ReaderNoteCard } from './ReaderNoteCard.tsx';
import { ReaderBookSummary } from './ReaderBookSummary.tsx';
import { ReaderOfflineNotesList } from './ReaderOfflineNotesList.tsx';
export interface ReaderNotesTabProps {
  readonly capability?: FeatureCapability;
  readonly bookId: string;
  readonly bookTitle: string;
  readonly readingMode: ReadingMode;
  readonly allowOutboundContent: boolean;
  readonly chapters: readonly BookChapterSummary[];
  readonly currentChapter: BookChapterSummary | null;
  readonly currentPhysicalPage: number;
  readonly currentPrintedPage: string;
  readonly totalPages: number;
  readonly isOffline: boolean;
  readonly notes: readonly NoteRecord[];
  readonly needsReanchorIds?: ReadonlySet<string>;
  readonly cachedNotes: readonly CachedReadOnlyNote[];
  readonly activeNoteId: string | null;
  readonly focusEditorNoteId: string | null;
  readonly rebindingNoteId: string | null;
  readonly onClearFocusEditor: () => void;
  readonly onUpdateNote: (
    noteId: string,
    patch: { readonly body?: string; readonly category?: NoteCategory | null },
  ) => void;
  readonly onCreateChapterThought: (chapterId: string) => void;
  readonly onOpenReflectiveDialogue?: (
    context: ReflectiveDialogueContext,
  ) => void;
  readonly onStartRebind: (noteId: string) => void;
  readonly onRequestDeleteNote: (note: NoteRecord) => void;
  readonly onJumpToSource?: (note: NoteRecord) => void;
  readonly onJumpToPage: (physicalPage: number) => void;
}
export function ReaderNotesTabContent({
  capability,
  bookId,
  bookTitle,
  readingMode,
  allowOutboundContent,
  chapters,
  currentChapter,
  currentPhysicalPage,
  currentPrintedPage,
  totalPages,
  isOffline,
  notes,
  needsReanchorIds,
  cachedNotes,
  activeNoteId,
  focusEditorNoteId,
  rebindingNoteId,
  onClearFocusEditor,
  onUpdateNote,
  onCreateChapterThought,
  onOpenReflectiveDialogue,
  onStartRebind,
  onRequestDeleteNote,
  onJumpToPage,
  onJumpToSource,
}: ReaderNotesTabProps) {
  const chapterTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ch of chapters) {
      map.set(ch.id, ch.title);
    }
    return map;
  }, [chapters]);

  const targetChapter = currentChapter ?? chapters[0] ?? null;
  const displayCount = isOffline ? cachedNotes.length : notes.length;
  return (
    <>
      {isOffline && (
        <div className="flex items-start gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-[var(--qiandu-warn-text)]">
          <WifiOff className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>
            离线只读模式：当前仅展示已缓存书目、页面与只读笔记，写操作已停用。
          </span>
        </div>
      )}

      <ReaderBookSummary
        bookTitle={bookTitle}
        readingMode={readingMode}
        currentPrintedPage={currentPrintedPage}
        currentPhysicalPage={currentPhysicalPage}
        totalPages={totalPages}
        currentChapter={currentChapter}
        allowOutboundContent={allowOutboundContent}
      />

      <section className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 font-serif text-sm font-semibold text-[var(--qiandu-ink)]">
            <FileText
              className="h-3.5 w-3.5 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
            页边记录
            <span className="shrink-0 font-sans text-2xs font-normal text-[var(--qiandu-muted)] tabular-nums">
              （{displayCount}）
            </span>
          </h3>

          <a
            href={`#/books/${encodeURIComponent(bookId)}/notes`}
            className="text-xs text-[var(--qiandu-accent)] hover:underline"
          >
            打开独立笔记页
          </a>

          {!isOffline && targetChapter && (
            <button
              type="button"
              data-sidebar-chapter-thought="true"
              onClick={() => onCreateChapterThought(targetChapter.id)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1 text-xs font-medium text-[var(--qiandu-ink)] transition hover:border-[var(--qiandu-accent)]/60 hover:bg-[var(--qiandu-wash)]"
            >
              <MessageSquarePlus
                className="h-3.5 w-3.5 text-[var(--qiandu-accent)]"
                aria-hidden="true"
              />
              <span>记录本章想法</span>
            </button>
          )}
          {!isOffline &&
            readingMode === 'reflective' &&
            targetChapter &&
            onOpenReflectiveDialogue &&
            (needsModelSetup(capability?.reason) ? (
              <AiUnavailableInlineCard />
            ) : (
              <button
                type="button"
                data-sidebar-reflective-dialogue="true"
                onClick={() =>
                  onOpenReflectiveDialogue({
                    bookId,
                    chapterId: targetChapter.id,
                  })
                }
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1 text-xs font-medium text-[var(--qiandu-accent)] transition hover:border-[var(--qiandu-accent)]/60 hover:bg-[var(--qiandu-wash)]"
              >
                开启体悟对话
              </button>
            ))}
        </div>

        {isOffline ? (
          <ReaderOfflineNotesList
            notes={cachedNotes}
            onJumpToPage={onJumpToPage}
          />
        ) : notes.length === 0 ? (
          <div className="space-y-3 rounded-xl border border-dashed border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-5 text-center leading-relaxed text-[var(--qiandu-muted)]">
            <p>
              在正文中拖动选中文字即可划线或批注，也可以直接记录本章的整体想法。
            </p>
            {targetChapter && (
              <button
                type="button"
                onClick={() => onCreateChapterThought(targetChapter.id)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] transition hover:border-[var(--qiandu-accent)]/60 hover:bg-[var(--qiandu-wash)]"
              >
                <MessageSquarePlus
                  className="h-3.5 w-3.5 text-[var(--qiandu-accent)]"
                  aria-hidden="true"
                />
                <span>+ 记录本章想法</span>
              </button>
            )}
          </div>
        ) : (
          <ul className="space-y-2.5">
            {notes.map((note) => (
              <ReaderNoteCard
                key={note.id}
                note={note}
                effectiveAnchorStatus={
                  needsReanchorIds?.has(note.id)
                    ? 'needs_reanchor'
                    : note.anchorStatus
                }
                chapterTitle={
                  note.anchor.kind === 'chapter'
                    ? (chapterTitleById.get(note.anchor.chapterId) ?? null)
                    : null
                }
                isActive={activeNoteId === note.id}
                shouldFocusEditor={focusEditorNoteId === note.id}
                isRebindingThis={rebindingNoteId === note.id}
                isOffline={false}
                onEditorFocused={onClearFocusEditor}
                onSavePatch={onUpdateNote}
                onJumpToPage={onJumpToPage}
                onJumpToSource={
                  onJumpToSource && note.anchor.kind === 'quote'
                    ? () => onJumpToSource(note)
                    : undefined
                }
                onStartRebind={onStartRebind}
                onRequestDelete={onRequestDeleteNote}
              />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
