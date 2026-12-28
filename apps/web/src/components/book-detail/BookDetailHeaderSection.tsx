import { ArrowLeft, BookOpen, ExternalLink, Info, WifiOff } from 'lucide-react';
import { buildBookPdfRoute } from '@qiandu/shared';
import { BookCoverArt } from '../editorial/EditorialArtwork.tsx';
import { BookExportActions } from './BookExportActions.tsx';
import { GraphEntryLink } from './GraphEntryLink.tsx';
import {
  IMPORT_STATUS_LABELS,
  resolveQuietReadingNote,
  type BookDetailState,
} from './useBookDetailController.ts';

interface BookDetailHeaderSectionProps {
  readonly state: Extract<BookDetailState, { status: 'ready' | 'offline' }>;
  readonly readUrl: string;
}

export function BookDetailHeaderSection({
  state,
  readUrl,
}: BookDetailHeaderSectionProps) {
  const book = state.book;
  const aiOff =
    state.status === 'ready' && state.capabilities?.aiEnabled === false;
  const outboundDisabled = !book.allowOutboundContent;
  const quietReadingNote = resolveQuietReadingNote(aiOff, outboundDisabled);

  return (
    <>
      <div className="flex flex-col gap-6 sm:flex-row sm:items-start">
        <div className="w-[126px] shrink-0">
          <BookCoverArt
            bookId={book.id}
            title={book.title}
            readingMode={book.readingMode}
          />
        </div>

        <div className="min-w-0 flex-1 space-y-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="font-serif text-2xl font-bold text-[var(--qiandu-ink)]">
                《{book.title}》
              </h1>
              {state.offline && (
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--qiandu-warn-text)]">
                  <WifiOff className="h-3 w-3" aria-hidden="true" />
                  离线只读缓存
                </span>
              )}
            </div>
            {state.status === 'ready' && (
              <p className="text-xs text-[var(--qiandu-muted)]">
                {state.book.originalFilename} ·{' '}
                {IMPORT_STATUS_LABELS[state.book.importStatus]}
              </p>
            )}
          </div>

          <BookDetailLinks state={state} readUrl={readUrl} />
          <BookExportActions bookId={book.id} offline={state.offline} />
        </div>
      </div>

      {/* Calm non-blocking inline note when AI master switch is off or outbound auth is disabled */}
      {quietReadingNote && (
        <p
          role="note"
          className="flex items-center gap-2 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2.5 text-xs text-[var(--qiandu-muted)]"
        >
          <Info
            className="h-3.5 w-3.5 shrink-0 text-[var(--qiandu-sage)]"
            aria-hidden="true"
          />
          <span>{quietReadingNote}</span>
        </p>
      )}
    </>
  );
}

function BookDetailLinks({ state, readUrl }: BookDetailHeaderSectionProps) {
  const book = state.book;
  return (
    <div className="flex flex-wrap items-center gap-2.5 pt-1 text-xs">
      <a
        href={readUrl}
        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 font-semibold text-[var(--qiandu-contrast)] transition hover:opacity-90"
      >
        <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
        进入阅读工作台
      </a>
      {!state.offline &&
        state.status === 'ready' &&
        state.book.fileFormat !== 'epub' && (
          <a
            href={buildBookPdfRoute(book.id)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
          >
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            打开原版 PDF
          </a>
        )}
      <a
        href={`#/books/${encodeURIComponent(book.id)}/notes`}
        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
      >
        我的笔记
      </a>
      {state.status === 'ready' && book.readingMode === 'cognitive' && (
        <GraphEntryLink
          book={state.book}
          capabilities={state.capabilities}
          offline={state.offline}
        />
      )}
      {state.status === 'ready' && book.readingMode === 'cognitive' && (
        <a
          href={`#/books/${encodeURIComponent(book.id)}/quiz`}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
        >
          深度测验工坊
        </a>
      )}
      <a
        href="#/"
        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3.5 py-2 font-medium text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
      >
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
        返回书架
      </a>
    </div>
  );
}
