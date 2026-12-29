import { useState } from 'react';
import { AlertCircle, ArrowLeft, Loader2 } from 'lucide-react';
import { buildBookReadHashUrl } from '../lib/hash-route.ts';
import { BookChaptersAndPrepSection } from './book-detail/BookChaptersAndPrepSection.tsx';
import { BookDetailHeaderSection } from './book-detail/BookDetailHeaderSection.tsx';
import { BookEntryCardsSection } from './book-detail/BookEntryCardsSection.tsx';
import { BookOcrControl } from './book-detail/BookOcrControl.tsx';
import { BookTakeawaysSection } from './book-detail/BookTakeawaysSection.tsx';
import { OfflinePackControl } from './book-detail/OfflinePackControl.tsx';
import { BookSynthesisPanel } from './synthesis/BookSynthesisPanel.tsx';
import { useBookDetailController } from './book-detail/useBookDetailController.ts';

interface BookDetailPanelProps {
  readonly bookId: string;
  readonly isOffline?: boolean;
}

export function BookDetailPanel({
  bookId,
  isOffline = false,
}: BookDetailPanelProps) {
  const detail = useBookDetailController(bookId, isOffline);
  return (
    <BookDetailView bookId={bookId} isOffline={isOffline} detail={detail} />
  );
}

export function BookDetailView({
  bookId,
  isOffline,
  detail,
}: Required<BookDetailPanelProps> & {
  readonly detail: ReturnType<typeof useBookDetailController>;
}) {
  const [takeawaysRefreshKey, setTakeawaysRefreshKey] = useState(0);
  if (detail.status === 'loading') {
    return (
      <div className="flex items-center gap-2 py-8 font-sans text-xs text-[var(--qiandu-muted)]">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        <span>正在加载书籍详情…</span>
      </div>
    );
  }

  if (detail.status === 'error') {
    return (
      <div className="space-y-4 font-sans">
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3.5 text-xs text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{detail.message}</span>
        </div>
        <a
          href="#/"
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          返回书架
        </a>
      </div>
    );
  }

  const {
    state,
    revision,
    redetect,
    handlePrepareChapter,
    onReadingSettingsChanged,
    onChaptersUpdated,
  } = detail;
  const readUrl = buildBookReadHashUrl(state.book.id);

  return (
    <div className="space-y-6 font-sans text-sm">
      <BookDetailHeaderSection state={state} readUrl={readUrl} />
      <OfflinePackControl bookId={bookId} />
      {state.status === 'ready' && (
        <BookOcrControl
          bookId={bookId}
          pageCount={state.book.pageCount}
          fileFormat={state.book.fileFormat}
          isOffline={isOffline}
        />
      )}
      <BookEntryCardsSection
        state={state}
        isOffline={isOffline}
        onReadingSettingsChanged={onReadingSettingsChanged}
      />
      <BookChaptersAndPrepSection
        key={bookId}
        state={state}
        bookId={bookId}
        isOffline={isOffline}
        readUrl={readUrl}
        revision={revision}
        redetect={redetect}
        handlePrepareChapter={handlePrepareChapter}
        onChaptersUpdated={onChaptersUpdated}
        onBookUpdated={onReadingSettingsChanged}
      />
      {state.book.readingMode === 'cognitive' && (
        <BookSynthesisPanel
          bookId={bookId}
          readingMode={state.book.readingMode}
          isOffline={isOffline || state.status === 'offline'}
          onCompleted={() => setTakeawaysRefreshKey((k) => k + 1)}
        />
      )}
      <BookTakeawaysSection
        key={`${bookId}:${takeawaysRefreshKey}`}
        bookId={bookId}
        chapters={state.status === 'ready' ? state.chapters : []}
        isOffline={isOffline || state.status === 'offline'}
        onPrepareChapter={handlePrepareChapter}
      />
    </div>
  );
}
