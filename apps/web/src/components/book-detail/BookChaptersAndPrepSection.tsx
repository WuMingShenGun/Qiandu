import { useEffect } from 'react';
import type { BookChapterSummary, BookSummary } from '@qiandu/shared';
import { BookPrepProgressSection } from './BookPrepProgressSection.tsx';
import {
  RedetectChaptersDialog,
  type useRedetectChapters,
} from './RedetectChaptersDialog.tsx';
import { ReflectiveStructureSection } from './ReflectiveStructureSection.tsx';
import {
  ChapterMergeCheckbox,
  ChapterMergeControls,
  useChapterMerge,
} from './ChapterMergeControls.tsx';
import type { BookDetailState } from './useBookDetailController.ts';

interface BookChaptersAndPrepSectionProps {
  readonly state: Extract<BookDetailState, { status: 'ready' | 'offline' }>;
  readonly bookId: string;
  readonly isOffline: boolean;
  readonly readUrl: string;
  readonly revision: number;
  readonly redetect: Readonly<ReturnType<typeof useRedetectChapters>>;
  readonly handlePrepareChapter: (physicalPage: number) => void;
  readonly onChaptersUpdated?: (
    chapters: readonly BookChapterSummary[],
    refresh?: boolean,
  ) => void;
  readonly onBookUpdated?: (book: BookSummary) => void;
}

export function BookChaptersAndPrepSection({
  state,
  bookId,
  isOffline,
  readUrl,
  revision,
  redetect,
  handlePrepareChapter,
  onChaptersUpdated,
  onBookUpdated,
}: BookChaptersAndPrepSectionProps) {
  useEffect(() => {
    if (state.status !== 'ready') return;
    const chapterId = new URLSearchParams(
      window.location.hash.split('?')[1],
    ).get('chapterId');
    if (!chapterId) return;
    const row = document.querySelector<HTMLElement>(
      '[data-chapter-id="' + CSS.escape(chapterId) + '"]',
    );
    const group = row?.closest('details');
    if (group) group.open = true;
    row?.scrollIntoView({ block: 'center' });
  }, [state.status, bookId]);
  const book = state.book;
  const chapters = state.status === 'ready' ? state.chapters : [];
  const maintenance =
    state.status === 'ready' ? state.chapterMaintenance : undefined;
  const mergeState = useChapterMerge(
    bookId,
    chapters,
    maintenance,
    onChaptersUpdated
      ? (result) => onChaptersUpdated(result.chapters, false)
      : undefined,
    onChaptersUpdated ? () => onChaptersUpdated(chapters, false) : undefined,
  );

  return (
    <>
      {state.status === 'ready' &&
        state.book.readingMode === 'cognitive' &&
        !isOffline &&
        state.book.id === bookId && (
          <BookPrepProgressSection
            key={`${bookId}:${revision}`}
            book={state.book}
            chapters={state.chapters}
            chapterMaintenance={
              maintenance ?? {
                hasActiveJob: false,
                hasExistingPrep: false,
                hasRealLearningHistory: false,
                chapters: [],
              }
            }
            capabilities={state.capabilities}
            redetectPending={redetect.pending}
            redetectNotice={redetect.notice}
            redetectError={redetect.error}
            redetectNeedsClearPrep={redetect.needsClearPrep}
            redetectNeedsClearLearningHistory={
              redetect.needsClearLearningHistory
            }
            onRedetectChapters={redetect.run}
            onChaptersUpdated={onChaptersUpdated}
            onBookUpdated={onBookUpdated}
            onJump={handlePrepareChapter}
          />
        )}
      {state.status === 'ready' &&
        state.book.readingMode === 'reflective' &&
        !isOffline && (
          <ReflectiveStructureSection
            key={`${book.id}:${revision}`}
            book={state.book}
            capabilities={state.capabilities}
          />
        )}
      {book.readingMode !== 'cognitive' && chapters.length > 0 && (
        <section className="space-y-2.5 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-serif text-sm font-bold text-[var(--qiandu-ink)]">
              目录与章节
            </h2>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-[var(--qiandu-muted)]">
                点击章节直达对应页码
              </span>
              {state.status === 'ready' && !isOffline && (
                <>
                  <RedetectChaptersDialog
                    disabled={state.book.importStatus !== 'readable'}
                    pending={redetect.pending}
                    hasExistingPrep={
                      (maintenance?.hasExistingPrep ?? false) ||
                      redetect.needsClearPrep
                    }
                    hasLearningHistory={
                      (maintenance?.hasRealLearningHistory ?? false) ||
                      redetect.needsClearLearningHistory
                    }
                    hasActiveJob={maintenance?.hasActiveJob ?? false}
                    onConfirm={redetect.run}
                  />
                  <ChapterMergeControls
                    disabled={state.book.importStatus !== 'readable'}
                    state={mergeState}
                  />
                </>
              )}
            </div>
          </div>
          {redetect.notice && (
            <p role="status" className="text-[var(--qiandu-sage)]">
              {redetect.notice}
            </p>
          )}
          {redetect.error && (
            <p role="alert" className="text-[var(--qiandu-warn-text)]">
              {redetect.error}
            </p>
          )}
          <BookChapterLinks
            chapters={chapters}
            readUrl={readUrl}
            handlePrepareChapter={handlePrepareChapter}
            mergeState={mergeState}
          />
        </section>
      )}
    </>
  );
}

function BookChapterLinks({
  chapters,
  readUrl,
  handlePrepareChapter,
  mergeState,
}: {
  readonly chapters: readonly BookChapterSummary[];
  readonly readUrl: string;
  readonly handlePrepareChapter: (physicalPage: number) => void;
  readonly mergeState: ReturnType<typeof useChapterMerge>;
}) {
  return (
    <ol className="space-y-1.5">
      {chapters.map((chapter) => (
        <li key={chapter.id} data-chapter-id={chapter.id}>
          <div className="flex w-full items-center gap-2 rounded-lg bg-[var(--qiandu-surface)] px-3 py-2 transition hover:bg-[var(--qiandu-wash)]">
            <ChapterMergeCheckbox chapter={chapter} state={mergeState} />
            <a
              href={readUrl}
              onClick={() => handlePrepareChapter(chapter.startPhysicalPage)}
              className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
            >
              <span className="truncate font-serif text-[13px] font-medium text-[var(--qiandu-ink)]">
                {chapter.title}
              </span>
              <span className="shrink-0 font-mono text-[11px] text-[var(--qiandu-muted)]">
                p.{chapter.startPrintedPage}–{chapter.endPrintedPage}
              </span>
            </a>
          </div>
        </li>
      ))}
    </ol>
  );
}
