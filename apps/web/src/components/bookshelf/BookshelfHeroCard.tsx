import {
  ArrowRight,
  Bookmark,
  Cloud,
  LockKeyhole,
  WifiOff,
} from 'lucide-react';
import type { ReadingMode, ReflectiveSubGenre } from '@qiandu/shared';
import {
  buildBookHashUrl,
  buildBookReadHashUrl,
} from '../../lib/hash-route.ts';
import type { ReadingPosition } from '../../lib/reading-position.ts';
import {
  BookCoverArt,
  EditorialLandscape,
} from '../editorial/EditorialArtwork.tsx';

export interface BookshelfDisplayBook {
  readonly id: string;
  readonly title: string;
  readonly readingMode: ReadingMode;
  readonly subGenre?: ReflectiveSubGenre;
  readonly pageCount: number;
  readonly allowOutboundContent: boolean;
  readonly updatedAt: string;
  readonly importStatus?: string;
  readonly offlineCached?: boolean;
}

interface BookshelfHeroCardProps {
  readonly book: BookshelfDisplayBook;
  readonly position: ReadingPosition | null;
  readonly currentChapterTitle?: string | null;
  readonly currentPrintedPage?: string | null;
  readonly isOffline: boolean;
}

export function computeBookProgressPercent(
  pageCount: number,
  position: ReadingPosition | null,
): number {
  if (pageCount <= 0 || !position) {
    return 0;
  }
  const clampedPage = Math.min(pageCount, Math.max(1, position.physicalPage));
  return Math.min(
    100,
    Math.max(0, Math.round((clampedPage / pageCount) * 100)),
  );
}

export function BookshelfHeroCard({
  book,
  position,
  currentChapterTitle = null,
  currentPrintedPage = null,
  isOffline,
}: BookshelfHeroCardProps) {
  const percent = computeBookProgressPercent(book.pageCount, position);
  const currentPage = position
    ? Math.min(Math.max(1, position.physicalPage), Math.max(1, book.pageCount))
    : 1;
  const modeLabel = book.readingMode === 'cognitive' ? '认知理解' : '阅读体悟';
  const readHref = buildBookReadHashUrl(book.id);
  const detailHref = buildBookHashUrl(book.id);

  return (
    <section
      aria-label="继续阅读"
      className="group relative isolate flex flex-col items-start gap-6 overflow-hidden rounded-[14px] border border-[var(--qiandu-border)]/70 bg-[var(--qiandu-hero-bg)] p-5 sm:flex-row sm:items-center sm:gap-9 sm:px-9 sm:py-7"
    >
      <EditorialLandscape />

      <a
        href={readHref}
        aria-label={`继续阅读《${book.title}》`}
        className="relative z-10 w-[112px] shrink-0 transition duration-200 group-hover:-translate-y-1 sm:w-[138px]"
      >
        <BookCoverArt
          bookId={book.id}
          title={book.title}
          readingMode={book.readingMode}
        />
      </a>

      <div className="relative z-10 min-w-0 flex-1 space-y-3">
        <div className="flex flex-wrap items-center gap-2.5 font-sans text-xs">
          <span className="inline-flex items-center gap-1.5 font-semibold tracking-[0.08em] text-[var(--qiandu-accent)]">
            <Bookmark className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
            上次读到
          </span>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)]/90 px-2.5 py-0.5 text-[11px] font-medium ${
              book.readingMode === 'cognitive'
                ? 'text-[var(--qiandu-sage)]'
                : 'text-[var(--qiandu-accent)]'
            }`}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-current" />
            {modeLabel}
          </span>
          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--qiandu-muted)]">
            {book.allowOutboundContent ? (
              <>
                <Cloud className="h-3.5 w-3.5" aria-hidden="true" />
                允许原文外发
              </>
            ) : (
              <>
                <LockKeyhole className="h-3.5 w-3.5" aria-hidden="true" />
                仅本地阅读
              </>
            )}
          </span>
          {isOffline && (
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--qiandu-warn-text)]">
              <WifiOff className="h-3 w-3" aria-hidden="true" />
              离线只读缓存
            </span>
          )}
        </div>

        <h1 className="font-serif text-2xl leading-snug font-bold text-[var(--qiandu-ink)] sm:text-[30px]">
          {book.title}
        </h1>

        <p className="font-sans text-[13px] text-[var(--qiandu-muted)]">
          {book.pageCount > 0 ? (
            <>
              {currentChapterTitle ? `${currentChapterTitle} · ` : ''}
              {currentPrintedPage
                ? `p.${currentPrintedPage}（第 ${currentPage} / ${book.pageCount} 页）`
                : `第 ${currentPage} / ${book.pageCount} 页`}
            </>
          ) : (
            '等待解析完成后即可连续阅读'
          )}
        </p>

        <div className="flex max-w-[280px] items-center gap-3 font-sans text-xs text-[var(--qiandu-muted)] tabular-nums">
          <span className="h-[3px] flex-1 overflow-hidden rounded-full bg-[var(--qiandu-border)]">
            <span
              className="block h-full rounded-full bg-[var(--qiandu-accent)] transition-[width]"
              style={{ width: `${percent}%` }}
            />
          </span>
          <span>{percent}%</span>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1 font-sans text-xs">
          <a
            href={readHref}
            className="inline-flex items-center gap-2.5 rounded-lg bg-[var(--qiandu-accent)] px-5 py-2.5 font-semibold text-[var(--qiandu-contrast)] shadow-xs transition hover:opacity-90"
          >
            <span>继续阅读</span>
            <ArrowRight
              className="h-4 w-4 transition-transform group-hover:translate-x-0.5"
              aria-hidden="true"
            />
          </a>
          <a
            href={detailHref}
            className="inline-flex items-center rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)]/85 px-3.5 py-2.5 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
          >
            书籍详情
          </a>
        </div>
      </div>
    </section>
  );
}
