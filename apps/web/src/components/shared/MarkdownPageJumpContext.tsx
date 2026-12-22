import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { buildBookReadHashUrl } from '../../lib/hash-route.ts';
import { libraryClient } from '../../lib/library-client.ts';
import type { PrintedPageEntry } from '../../lib/reader-math.ts';

export interface MarkdownPageJumpContextValue {
  readonly bookId?: string;
  readonly totalPages: number;
  readonly pages?: readonly PrintedPageEntry[];
  readonly onJumpToPage: (physicalPage: number) => void;
}

const MarkdownPageJumpContext =
  createContext<MarkdownPageJumpContextValue | null>(null);

export function MarkdownPageJumpProvider({
  value,
  children,
}: {
  readonly value: MarkdownPageJumpContextValue | null;
  readonly children: ReactNode;
}) {
  return (
    <MarkdownPageJumpContext.Provider value={value}>
      {children}
    </MarkdownPageJumpContext.Provider>
  );
}

export function useMarkdownPageJump(): MarkdownPageJumpContextValue | null {
  return useContext(MarkdownPageJumpContext);
}

function navigateToBookPage(
  bookId: string,
  physicalPage: number,
  onBeforeNavigate?: () => void,
): void {
  onBeforeNavigate?.();
  const targetHashUrl = buildBookReadHashUrl(bookId, physicalPage);
  if (window.location.hash === targetHashUrl) {
    window.dispatchEvent(new Event('qiandu:repeat-source-jump'));
  } else {
    window.location.hash = targetHashUrl;
  }
}

interface LoadedBookPages {
  readonly bookId: string;
  readonly totalPages: number;
  readonly pages: readonly PrintedPageEntry[];
}

interface BookPageJumpLoaderClient {
  readonly getBookDetail: (
    bookId: string,
    signal?: AbortSignal,
  ) => Promise<{
    readonly book?: { readonly pageCount?: number } | null;
  } | null>;
  readonly getBookPages: (
    bookId: string,
    layer: 'native' | 'ocr',
    signal?: AbortSignal,
  ) => Promise<{
    readonly pages?: ReadonlyArray<{
      readonly physicalPage: number;
      readonly printedPage?: string | null;
    }>;
  } | null>;
}

export async function loadBookPageJumpData(
  bookId: string,
  signal: AbortSignal,
  client: BookPageJumpLoaderClient = libraryClient,
): Promise<LoadedBookPages | null> {
  const detailPromise = client.getBookDetail(bookId, signal);
  const pagesPromise = client
    .getBookPages(bookId, 'native', signal)
    .catch(() => null)
    .then(async (nativeResponse) => {
      const nativePages = Array.isArray(nativeResponse?.pages)
        ? nativeResponse.pages
        : [];
      const hasPrintedPages = nativePages.some(
        (entry) =>
          typeof entry.printedPage === 'string' &&
          entry.printedPage.trim().length > 0,
      );
      if (nativePages.length > 0 && hasPrintedPages) {
        return nativePages;
      }
      if (signal.aborted) {
        return nativePages;
      }
      const ocrResponse = await client
        .getBookPages(bookId, 'ocr', signal)
        .catch(() => null);
      const ocrPages = Array.isArray(ocrResponse?.pages)
        ? ocrResponse.pages
        : [];
      return ocrPages.length > 0 ? ocrPages : nativePages;
    });

  const [detail, rawPages] = await Promise.all([detailPromise, pagesPromise]);
  if (signal.aborted) return null;
  const pageCount =
    typeof detail?.book?.pageCount === 'number' ? detail.book.pageCount : 0;
  const totalPages = Math.max(pageCount, rawPages.length);
  if (totalPages <= 0) {
    return null;
  }
  return {
    bookId,
    totalPages,
    pages: rawPages.map((entry) => ({
      physicalPage: entry.physicalPage,
      printedPage: entry.printedPage || String(entry.physicalPage),
    })),
  };
}

export function BookPageJumpProvider({
  bookId,
  onBeforeNavigate,
  children,
}: {
  readonly bookId?: string;
  readonly onBeforeNavigate?: () => void;
  readonly children: ReactNode;
}) {
  const [loaded, setLoaded] = useState<LoadedBookPages | null>(null);

  useEffect(() => {
    if (!bookId) return;
    const controller = new AbortController();
    let active = true;
    void loadBookPageJumpData(bookId, controller.signal)
      .then((result) => {
        if (!active || controller.signal.aborted) return;
        setLoaded(result);
      })
      .catch(() => {
        if (active && !controller.signal.aborted) setLoaded(null);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bookId]);

  const value = useMemo<MarkdownPageJumpContextValue | null>(() => {
    if (!bookId || !loaded || loaded.bookId !== bookId) return null;
    return {
      bookId,
      totalPages: loaded.totalPages,
      pages: loaded.pages,
      onJumpToPage: (physicalPage) =>
        navigateToBookPage(bookId, physicalPage, onBeforeNavigate),
    };
  }, [bookId, loaded, onBeforeNavigate]);

  return (
    <MarkdownPageJumpProvider value={value}>
      {children}
    </MarkdownPageJumpProvider>
  );
}

export function DialoguePageJumpScope({
  bookId,
  onBeforeNavigate,
  children,
}: {
  readonly bookId?: string;
  readonly onBeforeNavigate?: () => void;
  readonly children: ReactNode;
}) {
  const parent = useMarkdownPageJump();
  if (!bookId) {
    return (
      <MarkdownPageJumpProvider value={null}>
        {children}
      </MarkdownPageJumpProvider>
    );
  }
  if (parent && parent.bookId === bookId) {
    return <>{children}</>;
  }
  return (
    <BookPageJumpProvider bookId={bookId} onBeforeNavigate={onBeforeNavigate}>
      {children}
    </BookPageJumpProvider>
  );
}
