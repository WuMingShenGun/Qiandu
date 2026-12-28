import type {
  BookChapterSummary,
  BookChaptersResponse,
  BookDetailResponse,
  BookMediaAssetsResponse,
  BookSummary,
  BookNotesListResponse,
  BookPageLayer,
  BookPagesResponse,
  CapabilitiesResponse,
  NoteRecord,
  TextLayerType,
} from '@qiandu/shared';
import {
  isAuthUnauthorizedError,
  isGenuineNetworkError,
} from '../../lib/network-error.ts';
import type {
  CachedBookMetadata,
  CachedPageRecord,
  CachedReadOnlyNote,
} from '../../lib/offline-cache.ts';

type OnlineBookMeta = CachedBookMetadata &
  Pick<BookSummary, 'preferredRenderMode' | 'fileFormat'>;
interface PdfLoadingTaskLike<TDoc> {
  readonly promise: Promise<TDoc>;
  destroy(): Promise<unknown>;
}

interface PdfDocumentSummaryLike {
  readonly numPages: number;
}

interface ReaderDocumentLoaderDeps<TDoc extends PdfDocumentSummaryLike> {
  readonly getBookDetail: (
    bookId: string,
    signal: AbortSignal,
  ) => Promise<BookDetailResponse>;
  readonly getBookPages: (
    bookId: string,
    layer: TextLayerType,
    signal: AbortSignal,
  ) => Promise<BookPagesResponse>;
  readonly getBookChapters: (
    bookId: string,
    signal: AbortSignal,
  ) => Promise<BookChaptersResponse>;
  readonly listBookNotes?: (
    bookId: string,
    signal: AbortSignal,
  ) => Promise<BookNotesListResponse>;
  readonly getBookCapabilities?: (
    bookId: string,
    signal: AbortSignal,
  ) => Promise<CapabilitiesResponse>;
  readonly getBookMediaAssets?: (
    bookId: string,
    signal: AbortSignal,
  ) => Promise<BookMediaAssetsResponse>;
  readonly openPdfDocument: (bookId: string) => PdfLoadingTaskLike<TDoc>;
  readonly getCachedBook: (
    bookId: string,
  ) => Promise<CachedBookMetadata | null>;
  readonly listVisitedPages: (
    bookId: string,
  ) => Promise<readonly CachedPageRecord[]>;
  readonly getCachedNotes: (
    bookId: string,
  ) => Promise<readonly CachedReadOnlyNote[]>;
  readonly cacheBook: (book: CachedBookMetadata) => Promise<void>;
  readonly isOnline?: () => boolean;
}

interface ReaderDocumentLoaderCallbacks<TDoc extends PdfDocumentSummaryLike> {
  readonly onOnlineReady: (payload: {
    readonly bookMeta: OnlineBookMeta;
    readonly pdfDocument: TDoc | null;
    readonly numPages: number;
    readonly fallbackChapters: readonly BookChapterSummary[];
  }) => void;
  readonly onPagesLoaded: (pages: readonly BookPageLayer[]) => void;
  readonly onOcrPagesLoaded?: (pages: readonly BookPageLayer[]) => void;
  readonly onLayersSettled?: () => void;
  readonly onChaptersLoaded: (chapters: readonly BookChapterSummary[]) => void;
  readonly onNotesLoaded: (notes: readonly CachedReadOnlyNote[]) => void;
  readonly onLiveNotesLoaded?: (notes: readonly NoteRecord[]) => void;
  readonly onCapabilitiesLoaded?: (capabilities: CapabilitiesResponse) => void;
  readonly onMediaAssetsLoaded?: (assets: BookMediaAssetsResponse) => void;
  readonly onOfflineDetected?: () => void;
  readonly onOfflineFallback: (payload: {
    readonly cachedBook: CachedBookMetadata | null;
    readonly cachedPages: readonly CachedPageRecord[];
    readonly cachedNotes: readonly CachedReadOnlyNote[];
  }) => void;
  readonly onAuthRequired?: () => void;
  readonly onError: (message: string) => void;
}

interface LoadReaderDocumentOptions<TDoc extends PdfDocumentSummaryLike> {
  readonly bookId: string;
  readonly isOffline: boolean;
  readonly signal: AbortSignal;
  readonly deps: ReaderDocumentLoaderDeps<TDoc>;
  readonly callbacks: ReaderDocumentLoaderCallbacks<TDoc>;
}

interface ReaderDocumentLoadHandle {
  readonly done: Promise<void>;
  dispose(): void;
}

export function loadReaderDocument<TDoc extends PdfDocumentSummaryLike>({
  bookId,
  isOffline,
  signal,
  deps,
  callbacks,
}: LoadReaderDocumentOptions<TDoc>): ReaderDocumentLoadHandle {
  let loadingTask: PdfLoadingTaskLike<TDoc> | null = null;
  let disposed = false;

  const destroyLoadingTask = () => {
    const task = loadingTask;
    loadingTask = null;
    if (task) {
      void task.destroy().catch(() => undefined);
    }
  };

  const isBrowserOnline = () =>
    deps.isOnline
      ? deps.isOnline()
      : typeof navigator === 'undefined'
        ? true
        : navigator.onLine;

  async function runOfflineFallback() {
    const [cachedBook, cachedPages, cachedNotes] = await Promise.all([
      deps.getCachedBook(bookId),
      deps.listVisitedPages(bookId),
      deps.getCachedNotes(bookId),
    ]);
    if (signal.aborted || disposed) {
      return;
    }
    callbacks.onOfflineFallback({ cachedBook, cachedPages, cachedNotes });
  }

  const done = (async () => {
    if (isOffline || !isBrowserOnline()) {
      await runOfflineFallback();
      return;
    }

    // Launch book detail, text layers, chapters, live notes, and capabilities in parallel.
    // Wait for book detail before calling openPdfDocument so EPUB archives are NEVER fed to pdfjs!
    const detailPromise = deps.getBookDetail(bookId, signal);

    const nativePagesPromise = deps
      .getBookPages(bookId, 'native', signal)
      .then((res) => {
        if (!signal.aborted && !disposed) {
          callbacks.onPagesLoaded(res.pages);
        }
      })
      .catch(() => undefined);

    const ocrPagesPromise = deps
      .getBookPages(bookId, 'ocr', signal)
      .then((res) => {
        if (!signal.aborted && !disposed) {
          callbacks.onOcrPagesLoaded?.(res.pages);
        }
      })
      .catch(() => undefined);

    const chaptersPromise = deps
      .getBookChapters(bookId, signal)
      .then((res) => {
        if (!signal.aborted && !disposed && res.chapters.length > 0) {
          callbacks.onChaptersLoaded(res.chapters);
        }
      })
      .catch(() => undefined);

    const notesPromise = deps.listBookNotes
      ? deps
          .listBookNotes(bookId, signal)
          .then((res) => {
            if (!signal.aborted && !disposed) {
              callbacks.onLiveNotesLoaded?.(res.notes);
            }
          })
          .catch(() => undefined)
      : deps
          .getCachedNotes(bookId)
          .then((notes) => {
            if (!signal.aborted && !disposed) {
              callbacks.onNotesLoaded(notes);
            }
          })
          .catch(() => undefined);

    const capabilitiesPromise = deps.getBookCapabilities
      ? deps
          .getBookCapabilities(bookId, signal)
          .then((caps) => {
            if (!signal.aborted && !disposed) {
              callbacks.onCapabilitiesLoaded?.(caps);
            }
          })
          .catch(() => undefined)
      : Promise.resolve();

    void Promise.allSettled([nativePagesPromise, ocrPagesPromise]).then(() => {
      if (!signal.aborted && !disposed) {
        callbacks.onLayersSettled?.();
      }
    });

    void Promise.allSettled([
      nativePagesPromise,
      ocrPagesPromise,
      chaptersPromise,
      notesPromise,
      capabilitiesPromise,
    ]);

    try {
      const detail = await detailPromise;
      if (signal.aborted || disposed) {
        return;
      }

      const meta: OnlineBookMeta = {
        preferredRenderMode: detail.book.preferredRenderMode,
        fileFormat: detail.book.fileFormat,
        id: detail.book.id,
        title: detail.book.title,
        readingMode: detail.book.readingMode,
        readingGoal: detail.book.readingGoal,
        pageCount: detail.book.pageCount,
        pageOffset: detail.book.pageOffset,
        cropMargins: detail.book.cropMargins,
        allowOutboundContent: detail.book.allowOutboundContent,
        updatedAt: detail.book.updatedAt,
      };

      if (detail.book.fileFormat === 'epub') {
        callbacks.onOnlineReady({
          bookMeta: meta,
          pdfDocument: null,
          numPages: detail.book.pageCount,
          fallbackChapters: detail.chapters,
        });
        if (deps.getBookMediaAssets) {
          void deps
            .getBookMediaAssets(bookId, signal)
            .then((assets) => {
              if (!signal.aborted && !disposed) {
                callbacks.onMediaAssetsLoaded?.(assets);
              }
            })
            .catch(() => undefined);
        }
        void deps.cacheBook(meta).catch(() => undefined);
        return;
      }

      loadingTask = deps.openPdfDocument(bookId);
      const doc = await loadingTask.promise;
      if (signal.aborted || disposed) {
        return;
      }

      callbacks.onOnlineReady({
        bookMeta: meta,
        pdfDocument: doc,
        numPages: doc.numPages,
        fallbackChapters: detail.chapters,
      });

      void deps.cacheBook(meta).catch(() => undefined);
    } catch (error) {
      destroyLoadingTask();
      if (signal.aborted || disposed) {
        return;
      }

      if (isAuthUnauthorizedError(error)) {
        callbacks.onAuthRequired?.();
        callbacks.onError(
          error instanceof Error
            ? error.message
            : '登录状态已过期，请重新登录。',
        );
        return;
      }

      if (isGenuineNetworkError(error, isBrowserOnline())) {
        callbacks.onOfflineDetected?.();
        await runOfflineFallback();
        return;
      }

      callbacks.onError(
        error instanceof Error ? error.message : '无法加载 PDF 阅读工作台。',
      );
    }
  })();

  return {
    done,
    dispose() {
      disposed = true;
      destroyLoadingTask();
    },
  };
}
