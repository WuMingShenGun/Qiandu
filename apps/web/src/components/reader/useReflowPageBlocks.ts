import { useEffect, useMemo, useState } from 'react';
import type {
  PageBlocksEntry,
  GetBookPageBlocksResponse,
} from '@qiandu/shared';
import { libraryClient } from '../../lib/library-client.ts';
import { offlineCache } from '../../lib/offline-cache.ts';

export function resolveOfflineFootnoteText(
  footnotes: Readonly<Record<string, string>>,
  logicalKey: string,
): string | null {
  return footnotes[logicalKey] ?? null;
}

export function computeReflowBlockWindow(
  targetPage: number,
  totalPages: number,
) {
  return {
    fromPage: Math.max(1, targetPage - 1),
    toPage: Math.min(totalPages, targetPage + 3),
  };
}

export function useReflowPageBlocks(
  bookId: string,
  targetPage: number,
  totalPages: number,
  preloadedPages?: readonly PageBlocksEntry[],
  offlineMode = false,
) {
  const { fromPage, toPage } = computeReflowBlockWindow(targetPage, totalPages);
  const key = fromPage + ':' + toPage;
  const [cache] = useState(() => new Map<string, GetBookPageBlocksResponse>());
  const [loaded, setLoaded] = useState<GetBookPageBlocksResponse>();
  const [failed, setFailed] = useState<string>();
  const [offlineFootnotes, setOfflineFootnotes] = useState<
    Readonly<Record<string, string>>
  >({});
  const [attempt, retry] = useState(0);
  const requestKey = JSON.stringify([bookId, key, attempt]);
  useEffect(() => {
    if (preloadedPages || !bookId || toPage < fromPage) return;
    const controller = new AbortController();
    if (offlineMode) {
      void offlineCache.getOfflinePackPages(bookId).then((cached) => {
        if (controller.signal.aborted) return;
        setOfflineFootnotes(cached[0]?.footnotes ?? {});
        if (!cached.length) return;
        const pages = cached
          .filter(
            (page) =>
              page.physicalPage >= fromPage && page.physicalPage <= toPage,
          )
          .map(
            ({
              physicalPage,
              layerType,
              hasVisualFigures,
              hasStitchedNextPrefix,
              skippedHeadEndOffset,
              blocks,
            }) => ({
              physicalPage,
              layerType,
              hasVisualFigures,
              hasStitchedNextPrefix,
              skippedHeadEndOffset,
              blocks,
            }),
          );
        setLoaded({ bookId, totalPages, fromPage, toPage, pages });
      });
      return () => controller.abort();
    }
    const cached = cache.get(key);
    const request =
      cached?.bookId === bookId
        ? Promise.resolve(cached)
        : libraryClient.getBookPageBlocks(
            bookId,
            fromPage,
            toPage,
            controller.signal,
          );
    void request
      .then((result) => {
        if (controller.signal.aborted || result.bookId !== bookId) return;
        cache.delete(key);
        cache.set(key, result);
        if (cache.size > 8) cache.delete(cache.keys().next().value!);
        setLoaded(result);
        setFailed(undefined);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(requestKey);
      });
    return () => controller.abort();
  }, [
    bookId,
    cache,
    fromPage,
    key,
    offlineMode,
    preloadedPages,
    requestKey,
    toPage,
    totalPages,
  ]);
  const pages = useMemo(
    () =>
      preloadedPages?.filter(
        (p) => p.physicalPage >= fromPage && p.physicalPage <= toPage,
      ) ?? (loaded?.bookId === bookId ? loaded.pages : []),
    [bookId, loaded, fromPage, toPage, preloadedPages],
  );
  return {
    pages,
    offlineFootnotes,
    ready:
      !!preloadedPages ||
      (loaded?.bookId === bookId &&
        loaded.fromPage === fromPage &&
        loaded.toPage === toPage),
    failed: failed === requestKey,
    retry: () => retry((n) => n + 1),
  };
}
