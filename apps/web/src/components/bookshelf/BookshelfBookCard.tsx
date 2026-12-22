import {
  BookOpen,
  Cloud,
  Info,
  LockKeyhole,
  Trash2,
  WifiOff,
} from 'lucide-react';
import {
  buildBookHashUrl,
  buildBookReadHashUrl,
} from '../../lib/hash-route.ts';
import type { ReadingPosition } from '../../lib/reading-position.ts';
import { BookCoverArt } from '../editorial/EditorialArtwork.tsx';
import { ReadingModeSwitch } from '../book-detail/ReadingModeSwitch.tsx';
import {
  computeBookProgressPercent,
  type BookshelfDisplayBook,
} from './BookshelfHeroCard.tsx';

interface BookshelfBookCardProps {
  readonly book: BookshelfDisplayBook;
  readonly position: ReadingPosition | null;
  readonly isOffline: boolean;
  readonly onRequestDelete: (book: BookshelfDisplayBook) => void;
  readonly onModeChanged: () => void;
}

export function BookshelfBookCard({
  book,
  position,
  isOffline,
  onRequestDelete,
  onModeChanged,
}: BookshelfBookCardProps) {
  const percent = computeBookProgressPercent(book.pageCount, position);
  const modeLabel = book.readingMode === 'cognitive' ? '认知理解' : '阅读体悟';
  const isReadable =
    isOffline ||
    book.importStatus === undefined ||
    book.importStatus === 'readable';
  const primaryHref = isReadable
    ? buildBookReadHashUrl(book.id)
    : buildBookHashUrl(book.id);
  const detailHref = buildBookHashUrl(book.id);

  return (
    <article className="group flex min-w-0 flex-col">
      <a
        href={primaryHref}
        title={book.title}
        className="block rounded-md focus-visible:outline-2 focus-visible:outline-offset-4"
      >
        <BookCoverArt
          bookId={book.id}
          title={book.title}
          readingMode={book.readingMode}
          className="group-hover:-translate-y-1"
        />
      </a>

      <div className="mt-3.5 min-w-0 flex-1 space-y-1.5">
        <a
          href={primaryHref}
          title={book.title}
          className="block truncate font-serif text-[16px] font-bold text-[var(--qiandu-ink)] transition hover:text-[var(--qiandu-accent)]"
        >
          {book.title}
        </a>

        <div className="flex items-center justify-between gap-2 font-sans text-xs text-[var(--qiandu-muted)]">
          <span
            className={`inline-flex items-center gap-1.5 ${
              book.readingMode === 'cognitive'
                ? 'text-[var(--qiandu-sage)]'
                : 'text-[var(--qiandu-accent)]'
            }`}
          >
            <span className="h-1.5 w-1.5 rounded-full bg-current" />
            {modeLabel}
          </span>
          <span className="tabular-nums">
            {book.pageCount > 0 ? `${percent}%` : '解析中'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pt-0.5 font-sans text-[11px] text-[var(--qiandu-muted)]">
          <span className="inline-flex items-center gap-1">
            {book.allowOutboundContent ? (
              <>
                <Cloud className="h-3 w-3 shrink-0" aria-hidden="true" />
                允许外发
              </>
            ) : (
              <>
                <LockKeyhole className="h-3 w-3 shrink-0" aria-hidden="true" />
                纯本地
              </>
            )}
          </span>
          {isOffline && (
            <span className="inline-flex items-center gap-1 rounded bg-[var(--qiandu-warn-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--qiandu-warn-text)]">
              <WifiOff className="h-2.5 w-2.5" aria-hidden="true" />
              离线只读缓存
            </span>
          )}
        </div>
      </div>

      <div className="mt-2.5 flex items-center gap-1.5 border-t border-[var(--qiandu-border)]/70 pt-2 font-sans text-[11px]">
        <a
          href={primaryHref}
          className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-[var(--qiandu-wash)] px-2 py-1 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-tint)] hover:text-[var(--qiandu-accent)]"
        >
          <BookOpen className="h-3 w-3" aria-hidden="true" />
          <span>{isReadable ? '阅读' : '查看'}</span>
        </a>
        <a
          href={detailHref}
          aria-label={`查看《${book.title}》详情`}
          title="书籍详情"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--qiandu-border)] text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
        >
          <Info className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
        {!isOffline && (
          <details className="relative">
            <summary
              className="cursor-pointer rounded-md border border-[var(--qiandu-border)] px-2 py-1"
              aria-label={`《${book.title}》操作菜单`}
            >
              更多
            </summary>
            <div className="absolute right-0 z-10 mt-1 w-max rounded-lg bg-[var(--qiandu-paper)] p-2 shadow-lg">
              <ReadingModeSwitch book={book} onChanged={onModeChanged} />
            </div>
          </details>
        )}
        {!isOffline && (
          <button
            type="button"
            onClick={() => onRequestDelete(book)}
            aria-label={`将《${book.title}》移入 7 天回收站`}
            title="移入 7 天回收站"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--qiandu-border)] text-[var(--qiandu-muted)] transition hover:border-[var(--qiandu-danger-border)] hover:bg-[var(--qiandu-danger-bg)] hover:text-[var(--qiandu-danger-text)]"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </article>
  );
}
