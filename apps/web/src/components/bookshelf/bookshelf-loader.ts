import type { BookSummary, BooksListResponse } from '@qiandu/shared';
import { isGenuineNetworkError } from '../../lib/network-error.ts';
import type { CachedBookMetadata } from '../../lib/offline-cache.ts';
import type { BookshelfDisplayBook } from './BookshelfHeroCard.tsx';

interface BookshelfLoaderDeps {
  readonly listBooks: (options?: {
    readonly signal?: AbortSignal;
  }) => Promise<BooksListResponse>;
  readonly listTrash: (signal?: AbortSignal) => Promise<BooksListResponse>;
  readonly listOfflineBooks: () => Promise<readonly CachedBookMetadata[]>;
  readonly cacheBooks: (books: readonly CachedBookMetadata[]) => Promise<void>;
  readonly isOnline?: () => boolean;
}

interface BookshelfLoadSnapshot {
  readonly books: readonly BookshelfDisplayBook[];
  readonly trashBooks: readonly BookSummary[];
  readonly offlineMode: boolean;
}

interface BookshelfLoadRequest {
  readonly isOffline: boolean;
  readonly signal: AbortSignal;
  readonly onOfflineDetected?: () => void;
  readonly onApply: (snapshot: BookshelfLoadSnapshot) => void;
  readonly onError: (message: string) => void;
}

export function createBookshelfLoader(deps: BookshelfLoaderDeps) {
  let generation = 0;

  const isBrowserOnline = () =>
    deps.isOnline
      ? deps.isOnline()
      : typeof navigator === 'undefined'
        ? true
        : navigator.onLine;

  async function loadOfflineBooks(
    signal: AbortSignal,
    activeGeneration: number,
    onApply: (snapshot: BookshelfLoadSnapshot) => void,
  ): Promise<void> {
    const cached = await deps.listOfflineBooks();
    if (signal.aborted || generation !== activeGeneration) {
      return;
    }
    onApply({
      books: cached.map((item) => ({ ...item, offlineCached: true })),
      trashBooks: [],
      offlineMode: true,
    });
  }

  return {
    async load(request: BookshelfLoadRequest): Promise<void> {
      const activeGeneration = ++generation;
      const { isOffline, signal, onOfflineDetected, onApply, onError } =
        request;

      if (isOffline || !isBrowserOnline()) {
        await loadOfflineBooks(signal, activeGeneration, onApply);
        return;
      }

      try {
        const [activeRes, trashRes] = await Promise.all([
          deps.listBooks({ signal }),
          deps.listTrash(signal),
        ]);
        if (signal.aborted || generation !== activeGeneration) {
          return;
        }
        onApply({
          books: activeRes.books,
          trashBooks: trashRes.books,
          offlineMode: false,
        });

        void deps
          .cacheBooks(
            activeRes.books.map((book) => ({
              id: book.id,
              title: book.title,
              readingMode: book.readingMode,
              readingGoal: book.readingGoal,
              pageCount: book.pageCount,
              allowOutboundContent: book.allowOutboundContent,
              updatedAt: book.updatedAt,
            })),
          )
          .catch(() => undefined);
      } catch (error) {
        if (signal.aborted || generation !== activeGeneration) {
          return;
        }
        if (isGenuineNetworkError(error, isBrowserOnline())) {
          onOfflineDetected?.();
          await loadOfflineBooks(signal, activeGeneration, onApply);
          return;
        }
        onError(
          error instanceof Error ? error.message : '加载书架失败，请稍后重试。',
        );
      }
    },
  };
}
