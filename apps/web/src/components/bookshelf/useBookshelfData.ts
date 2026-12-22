import { useCallback, useEffect, useMemo, useState } from 'react';
import type { BookSummary, ClearTrashRequest } from '@qiandu/shared';
import { libraryClient } from '../../lib/library-client.ts';
import { offlineCache } from '../../lib/offline-cache.ts';
import { findChapterForPage } from '../../lib/reader-math.ts';
import {
  readingPositionStore,
  type ReadingPosition,
} from '../../lib/reading-position.ts';
import {
  computeBookProgressPercent,
  type BookshelfDisplayBook,
} from './BookshelfHeroCard.tsx';
import { createBookshelfLoader } from './bookshelf-loader.ts';

export type ShelfSortKey = 'recent' | 'progress' | 'title';

interface UseBookshelfDataOptions {
  readonly searchQuery: string;
  readonly sort: ShelfSortKey;
  readonly isOffline: boolean;
  readonly onOfflineDetected?: () => void;
}

export function useBookshelfData({
  searchQuery,
  sort,
  isOffline,
  onOfflineDetected,
}: UseBookshelfDataOptions) {
  const [books, setBooks] = useState<readonly BookshelfDisplayBook[]>([]);
  const [trashBooks, setTrashBooks] = useState<readonly BookSummary[]>([]);
  const [offlineMode, setOfflineMode] = useState(isOffline);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [heroContext, setHeroContext] = useState<{
    readonly bookId: string;
    readonly chapterTitle: string | null;
    readonly printedPage: string | null;
  } | null>(null);

  const positionsMap = useMemo(() => {
    const map = new Map<string, ReadingPosition>();
    for (const book of books) {
      const pos = readingPositionStore.get(book.id);
      if (pos) {
        map.set(book.id, pos);
      }
    }
    return map;
  }, [books]);

  const [loader] = useState(() =>
    createBookshelfLoader({
      listBooks: (opts) => libraryClient.listBooks(opts),
      listTrash: (signal) => libraryClient.listTrash(signal),
      listOfflineBooks: () => offlineCache.listBooks(),
      cacheBooks: (items) => offlineCache.cacheBooks(items),
    }),
  );

  useEffect(() => {
    const controller = new AbortController();

    async function runLoad() {
      setLoading(true);

      await loader.load({
        isOffline,
        signal: controller.signal,
        onOfflineDetected,
        onApply: (snapshot) => {
          setBooks(snapshot.books);
          setTrashBooks(snapshot.trashBooks);
          setOfflineMode(snapshot.offlineMode);
          setLoading(false);
        },
        onError: (message) => {
          setErrorMessage(message);
          setLoading(false);
        },
      });
    }

    void runLoad();

    return () => {
      controller.abort();
    };
  }, [isOffline, loader, onOfflineDetected, reloadTick]);

  const heroBook = useMemo(() => {
    if (books.length === 0) {
      return null;
    }
    const readable = books.filter(
      (b) => b.importStatus === undefined || b.importStatus === 'readable',
    );
    const pool = readable.length > 0 ? readable : books;

    let best: BookshelfDisplayBook = pool[0]!;
    let bestScore = positionsMap.get(best.id)?.lastOpenedAt ?? best.updatedAt;
    for (const book of pool.slice(1)) {
      const score = positionsMap.get(book.id)?.lastOpenedAt ?? book.updatedAt;
      if (score.localeCompare(bestScore) > 0) {
        best = book;
        bestScore = score;
      }
    }
    return best;
  }, [books, positionsMap]);

  useEffect(() => {
    if (!heroBook || offlineMode) {
      return;
    }
    const controller = new AbortController();
    const pos = positionsMap.get(heroBook.id);
    const targetPage = Math.max(1, pos?.physicalPage ?? 1);

    void Promise.all([
      libraryClient
        .getBookChapters(heroBook.id, controller.signal)
        .catch(() => null),
      libraryClient
        .getBookPages(heroBook.id, 'native', controller.signal)
        .catch(() => null),
    ]).then(([chaptersRes, pagesRes]) => {
      if (controller.signal.aborted) {
        return;
      }
      const matchedChapter = chaptersRes
        ? findChapterForPage(targetPage, chaptersRes.chapters)
        : null;
      const matchedPage = pagesRes?.pages.find(
        (p) => p.physicalPage === targetPage,
      );
      setHeroContext({
        bookId: heroBook.id,
        chapterTitle: matchedChapter?.title ?? null,
        printedPage: matchedPage?.printedPage ?? null,
      });
    });

    return () => {
      controller.abort();
    };
  }, [heroBook, offlineMode, positionsMap]);

  const activeHeroContext =
    heroBook && !offlineMode && heroContext?.bookId === heroBook.id
      ? heroContext
      : null;
  const heroChapterTitle = activeHeroContext?.chapterTitle ?? null;
  const heroPrintedPage = activeHeroContext?.printedPage ?? null;

  const filteredBooks = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const matched = query
      ? books.filter((book) => book.title.toLowerCase().includes(query))
      : [...books];

    matched.sort((left, right) => {
      if (sort === 'title') {
        return left.title.localeCompare(right.title, 'zh-CN');
      }
      if (sort === 'progress') {
        const rightPct = computeBookProgressPercent(
          right.pageCount,
          positionsMap.get(right.id) ?? null,
        );
        const leftPct = computeBookProgressPercent(
          left.pageCount,
          positionsMap.get(left.id) ?? null,
        );
        return rightPct - leftPct;
      }
      const rightTime =
        positionsMap.get(right.id)?.lastOpenedAt ?? right.updatedAt;
      const leftTime =
        positionsMap.get(left.id)?.lastOpenedAt ?? left.updatedAt;
      return rightTime.localeCompare(leftTime);
    });

    return matched;
  }, [books, positionsMap, searchQuery, sort]);

  const softDeleteBook = useCallback(async (book: BookshelfDisplayBook) => {
    setBusyId(book.id);
    setErrorMessage(null);
    setNotice(null);
    try {
      await libraryClient.softDeleteBook(book.id);
      await offlineCache.removeBook(book.id).catch(() => undefined);
      setNotice(`《${book.title}》已移入 7 天回收站，可随时撤销恢复。`);
      setReloadTick((tick) => tick + 1);
      return true;
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '移入回收站失败。',
      );
      return false;
    } finally {
      setBusyId(null);
    }
  }, []);

  const restoreBook = useCallback(async (book: BookSummary) => {
    setBusyId(book.id);
    setErrorMessage(null);
    setNotice(null);
    try {
      await libraryClient.restoreBook(book.id);
      setNotice(`已从回收站恢复《${book.title}》。`);
      setReloadTick((tick) => tick + 1);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '恢复书籍失败。',
      );
    } finally {
      setBusyId(null);
    }
  }, []);

  const purgeExpired = useCallback(async () => {
    setBusyId('purge');
    setErrorMessage(null);
    setNotice(null);
    try {
      const res = await libraryClient.purgeExpiredBooks();
      setNotice(
        res.purgedCount > 0
          ? `已彻底清理 ${res.purgedCount} 本到期书籍。`
          : '当前没有超过 7 天保留期的到期书籍。',
      );
      setReloadTick((tick) => tick + 1);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '清理到期书籍失败。',
      );
    } finally {
      setBusyId(null);
    }
  }, []);

  const permanentlyDeleteTrashBook = useCallback(async (book: BookSummary) => {
    setBusyId(book.id);
    setErrorMessage(null);
    setNotice(null);
    try {
      await libraryClient.permanentlyDeleteTrashBook(book.id);
      setNotice(
        `已永久删除《${book.title}》。现在可以重新导入并重新解析该 PDF。`,
      );
      setReloadTick((tick) => tick + 1);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '永久删除书籍失败。',
      );
    } finally {
      setBusyId(null);
    }
  }, []);

  const clearTrash = useCallback(async (snapshot: ClearTrashRequest) => {
    setBusyId('purge-all');
    setErrorMessage(null);
    setNotice(null);
    try {
      const res = await libraryClient.clearTrash(snapshot);
      setNotice(
        `永久删除 ${res.purgedCount} 本书，失败 ${res.failedBookIds.length} 本，跳过 ${res.skippedBookIds.length} 本。`,
      );
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '清空回收站失败。',
      );
    } finally {
      setLoading(true);
      setReloadTick((tick) => tick + 1);
      setBusyId(null);
    }
  }, []);

  return {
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
    purgeExpired,
    permanentlyDeleteTrashBook,
    clearTrash,
    reload: () => {
      setErrorMessage(null);
      setReloadTick((tick) => tick + 1);
    },
  };
}
