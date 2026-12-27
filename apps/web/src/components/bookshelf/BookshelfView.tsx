import {
  AlertCircle,
  ArrowDownWideNarrow,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  Loader2,
  RefreshCw,
  Trash2,
  Upload,
  WifiOff,
} from 'lucide-react';
import { useState } from 'react';
import { BookshelfBookCard } from './BookshelfBookCard.tsx';
import { DesktopUpdateStatusLine } from './DesktopUpdateStatusLine.tsx';
import {
  BookshelfHeroCard,
  type BookshelfDisplayBook,
} from './BookshelfHeroCard.tsx';
import { ConfirmDeleteBookDialog, TrashBooksDialog } from './TrashDialog.tsx';
import { useBookshelfData, type ShelfSortKey } from './useBookshelfData.ts';

interface BookshelfViewProps {
  readonly searchQuery: string;
  readonly onClearSearch: () => void;
  readonly isOffline: boolean;
  readonly onOfflineDetected?: () => void;
  readonly onRetryOnline?: () => void;
}

const SORT_LABELS: Readonly<Record<ShelfSortKey, string>> = {
  recent: '最近阅读',
  progress: '阅读进度',
  title: '书名',
};

export function BookshelfView({
  searchQuery,
  onClearSearch,
  isOffline,
  onOfflineDetected,
  onRetryOnline,
}: BookshelfViewProps) {
  const [sort, setSort] = useState<ShelfSortKey>('recent');
  const [trashOpen, setTrashOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BookshelfDisplayBook | null>(
    null,
  );

  const {
    books,
    trashBooks,
    offlineMode,
    loading,
    busyId,
    notice,
    errorMessage,
    positionsMap,
    heroBook,
    heroChapterTitle,
    heroPrintedPage,
    filteredBooks,
    softDeleteBook,
    restoreBook,
    permanentlyDeleteTrashBook,
    clearTrash,
    reload,
  } = useBookshelfData({
    searchQuery,
    sort,
    isOffline,
    onOfflineDetected,
  });

  const handleConfirmDelete = async (book: BookshelfDisplayBook) => {
    const ok = await softDeleteBook(book);
    if (ok) {
      setDeleteTarget(null);
    }
  };

  return (
    <main className="mx-auto w-full max-w-[1140px] px-4 pt-7 pb-20 sm:px-6 sm:pt-9">
      <DesktopUpdateStatusLine isOffline={isOffline} />
      {offlineMode && (
        <div
          role="status"
          className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-4 py-3 font-sans text-xs text-[var(--qiandu-warn-text)]"
        >
          <div className="flex items-center gap-2">
            <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              <strong>离线只读缓存</strong> ·
              当前无法连接个人服务端，仅展示已缓存书目，且写操作（导入、删除、恢复）已停用。
            </span>
          </div>
          {onRetryOnline && (
            <button
              type="button"
              onClick={onRetryOnline}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              重新连线
            </button>
          )}
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="mb-5 flex items-center justify-between gap-3 rounded-xl border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] px-4 py-3 font-sans text-xs text-[var(--qiandu-ok-text)]"
        >
          <span className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            {notice}
          </span>
          {!offlineMode && trashBooks.length > 0 && (
            <button
              type="button"
              onClick={() => setTrashOpen(true)}
              className="font-medium underline underline-offset-2"
            >
              打开回收站
            </button>
          )}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="mb-5 flex items-start gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-4 py-3 font-sans text-xs text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center gap-2.5 py-24 font-sans text-sm text-[var(--qiandu-muted)]">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          <span>正在整理个人书架…</span>
        </div>
      ) : books.length === 0 ? (
        <section className="mx-auto max-w-xl rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-8 py-14 text-center shadow-xs">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--qiandu-wash)] text-[var(--qiandu-accent)]">
            <BookOpen className="h-6 w-6" aria-hidden="true" />
          </div>
          <h1 className="font-serif text-2xl font-bold text-[var(--qiandu-ink)]">
            {offlineMode ? '本地尚无离线缓存书籍' : '你的个人书房刚刚开启'}
          </h1>
          <p className="mt-2 font-sans text-sm leading-relaxed text-[var(--qiandu-muted)]">
            {offlineMode
              ? '恢复联网后打开任意 PDF 书籍，访问过的页面会自动写入本地只读离线缓存。'
              : '导入第一本 PDF 文档，按书设定认知理解或阅读体悟意图，进入专注无干扰的精读工作台。'}
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3 font-sans text-xs">
            {!offlineMode && (
              <a
                href="#/import"
                className="inline-flex items-center gap-2 rounded-lg bg-[var(--qiandu-accent)] px-5 py-2.5 font-semibold text-[var(--qiandu-contrast)] transition hover:opacity-90"
              >
                <Upload className="h-4 w-4" aria-hidden="true" />
                导入第一本 PDF
              </a>
            )}
            {!offlineMode && trashBooks.length > 0 && (
              <button
                type="button"
                aria-label={`回收站（${trashBooks.length}）`}
                onClick={() => setTrashOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-4 py-2.5 font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                回收站（{trashBooks.length}）
              </button>
            )}
          </div>
        </section>
      ) : (
        <>
          {heroBook && !searchQuery.trim() && (
            <BookshelfHeroCard
              book={heroBook}
              position={positionsMap.get(heroBook.id) ?? null}
              currentChapterTitle={heroChapterTitle}
              currentPrintedPage={heroPrintedPage}
              isOffline={offlineMode}
            />
          )}

          <div className="mt-9 mb-6 flex flex-wrap items-center gap-3">
            <h2 className="font-serif text-2xl font-bold text-[var(--qiandu-ink)]">
              {searchQuery.trim() ? '搜索结果' : '全部书籍'}
            </h2>
            <span className="font-sans text-xs text-[var(--qiandu-muted)]">
              {filteredBooks.length} 本
            </span>

            <div className="ml-auto flex items-center gap-3 font-sans text-xs">
              <label className="relative inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-accent)]">
                <ArrowDownWideNarrow
                  className="h-3.5 w-3.5"
                  aria-hidden="true"
                />
                <span>{SORT_LABELS[sort]}</span>
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                <select
                  aria-label="书籍排序"
                  value={sort}
                  onChange={(event) =>
                    setSort(event.target.value as ShelfSortKey)
                  }
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                >
                  <option value="recent">最近阅读</option>
                  <option value="progress">阅读进度</option>
                  <option value="title">书名</option>
                </select>
              </label>

              {!offlineMode && (
                <button
                  type="button"
                  aria-label={`回收站（${trashBooks.length}）`}
                  onClick={() => setTrashOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-medium text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>回收站</span>
                  {trashBooks.length > 0 && (
                    <span className="rounded-full bg-[var(--qiandu-tint)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--qiandu-accent)]">
                      {trashBooks.length}
                    </span>
                  )}
                </button>
              )}
            </div>
          </div>

          {filteredBooks.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-6 py-12 text-center font-sans text-sm text-[var(--qiandu-muted)]">
              没有找到与「{searchQuery}」相符的书籍。
              <button
                type="button"
                onClick={onClearSearch}
                className="ml-2 font-medium text-[var(--qiandu-accent)] underline underline-offset-2"
              >
                清除搜索
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-x-5 gap-y-8 sm:grid-cols-3 md:gap-x-7 lg:grid-cols-4 xl:grid-cols-5">
              {filteredBooks.map((book) => (
                <BookshelfBookCard
                  key={book.id}
                  book={book}
                  position={positionsMap.get(book.id) ?? null}
                  isOffline={offlineMode}
                  onRequestDelete={setDeleteTarget}
                  onModeChanged={reload}
                />
              ))}
            </div>
          )}
        </>
      )}

      <TrashBooksDialog
        open={trashOpen}
        onOpenChange={setTrashOpen}
        trashBooks={trashBooks}
        busyId={busyId}
        onRestore={(book) => void restoreBook(book)}
        onPurgeBook={(book) => void permanentlyDeleteTrashBook(book)}
        onClearTrash={(snapshot) => void clearTrash(snapshot)}
        loading={loading}
        notice={notice}
        errorMessage={errorMessage}
      />

      <ConfirmDeleteBookDialog
        book={deleteTarget}
        busy={deleteTarget !== null && busyId === deleteTarget.id}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={(book) => void handleConfirmDelete(book)}
      />
    </main>
  );
}
