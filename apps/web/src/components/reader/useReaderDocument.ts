import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BookChapterSummary,
  BookCropMargins,
  BookFootnoteAssetSummary,
  BookImageAssetSummary,
  BookMediaAssetsResponse,
  BookPageLayer,
  BookFileFormat,
  PreferredRenderMode,
  CapabilitiesResponse,
  ReadingMode,
} from '@qiandu/shared';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { libraryClient } from '../../lib/library-client.ts';
import { toCachedReadOnlyNotes } from '../../lib/notes-client.ts';
import {
  offlineCache,
  type CachedPageRecord,
  type CachedReadOnlyNote,
  type OfflinePageLookupResult,
} from '../../lib/offline-cache.ts';
import { OFFLINE_NOTES_SYNCED_EVENT } from '../../lib/offline-replay-sync.ts';
import {
  openAuthenticatedPdfDocument,
  type PDFDocumentProxy,
} from './pdfjs-runtime.ts';
import { loadReaderDocument } from './reader-document-loader.ts';
import { useReaderNotesState } from './useReaderNotesState.ts';

interface ReaderBookMeta {
  readonly preferredRenderMode?: PreferredRenderMode;
  readonly fileFormat?: BookFileFormat;
  readonly id: string;
  readonly title: string;
  readonly readingMode: ReadingMode;
  readonly pageCount: number;
  readonly pageOffset?: number | null;
  readonly cropMargins?: BookCropMargins | null;
  readonly allowOutboundContent: boolean;
}

interface UseReaderDocumentOptions {
  readonly bookId: string;
  readonly isOffline: boolean;
  readonly currentPage: number;
  readonly onClampCurrentPage: (maxPages: number) => void;
  readonly onOfflineDetected?: () => void;
  readonly onRetryOnline?: () => void;
  readonly onAuthRequired?: () => void;
}

const EMPTY_PAGES: readonly BookPageLayer[] = [];

export function useReaderDocument({
  bookId,
  isOffline,
  currentPage,
  onClampCurrentPage,
  onOfflineDetected,
  onRetryOnline,
  onAuthRequired,
}: UseReaderDocumentOptions) {
  const [bookMeta, setBookMeta] = useState<ReaderBookMeta | null>(null);
  const [nativePagesMeta, setNativePagesMeta] = useState<
    readonly BookPageLayer[] | null
  >(null);
  const [ocrPagesMeta, setOcrPagesMeta] = useState<
    readonly BookPageLayer[] | null
  >(null);
  const missingText = useMemo(
    () =>
      nativePagesMeta !== null &&
      ocrPagesMeta !== null &&
      !nativePagesMeta.some((page) => page.canonicalText.length > 0) &&
      !ocrPagesMeta.some((page) => page.canonicalText.length > 0),
    [nativePagesMeta, ocrPagesMeta],
  );
  const [chapters, setChapters] = useState<readonly BookChapterSummary[]>([]);
  const [pdfDocument, setPdfDocument] = useState<PDFDocumentProxy | null>(null);
  const [pdfPageCount, setPdfPageCount] = useState(0);
  const [offlineMode, setOfflineMode] = useState(isOffline);
  const [offlineLookup, setOfflineLookup] = useState<OfflinePageLookupResult>({
    status: 'needs_online',
    reason: 'uncached_page',
  });
  const [visitedOfflinePages, setVisitedOfflinePages] = useState<
    readonly CachedPageRecord[]
  >([]);
  const [layersLoaded, setLayersLoaded] = useState(false);
  const [offlineCachedNotes, setOfflineCachedNotes] = useState<
    readonly CachedReadOnlyNote[]
  >([]);
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(
    null,
  );
  const [mediaAssets, setMediaAssets] =
    useState<BookMediaAssetsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const notesCycle = useMemo(
    () => ({
      bookId,
      isOffline,
      onAuthRequired,
      onClampCurrentPage,
      onOfflineDetected,
      reloadTick,
    }),
    [
      bookId,
      isOffline,
      onAuthRequired,
      onClampCurrentPage,
      onOfflineDetected,
      reloadTick,
    ],
  );
  const { notes, setNotes, liveNotesLoaded, refreshNotes } =
    useReaderNotesState(bookId, isOffline || offlineMode, notesCycle);

  const nativeLayerByPhysical = useMemo(() => {
    const map = new Map<number, BookPageLayer>();
    for (const layer of nativePagesMeta ?? []) {
      map.set(layer.physicalPage, layer);
    }
    return map;
  }, [nativePagesMeta]);

  const ocrLayerByPhysical = useMemo(() => {
    const map = new Map<number, BookPageLayer>();
    for (const layer of ocrPagesMeta ?? []) {
      map.set(layer.physicalPage, layer);
    }
    return map;
  }, [ocrPagesMeta]);

  const liveCachedNotes = useMemo(() => toCachedReadOnlyNotes(notes), [notes]);
  const cachedNotes =
    !offlineMode && liveNotesLoaded ? liveCachedNotes : offlineCachedNotes;

  useEffect(() => {
    const controller = new AbortController();
    let handle: ReturnType<typeof loadReaderDocument> | null = null;

    async function startLoad() {
      setLoading(true);
      setErrorMessage(null);
      setNativePagesMeta(null);
      setOcrPagesMeta(null);
      setLayersLoaded(false);
      setChapters([]);
      setCapabilities(null);
      setMediaAssets(null);

      handle = loadReaderDocument({
        bookId,
        isOffline,
        signal: controller.signal,
        deps: {
          getBookDetail: (id, signal) =>
            libraryClient.getBookDetail(id, signal),
          getBookPages: (id, layer, signal) =>
            libraryClient.getBookPages(id, layer, signal),
          getBookChapters: (id, signal) =>
            libraryClient.getBookChapters(id, signal),
          getBookCapabilities: (id, signal) =>
            capabilitiesClient.getCapabilities({ bookId: id, signal }),
          getBookMediaAssets: (id, signal) =>
            libraryClient.getBookMediaAssets(id, undefined, signal),
          openPdfDocument: (id) => openAuthenticatedPdfDocument(id),
          getCachedBook: (id) => offlineCache.getBook(id),
          listVisitedPages: (id) => offlineCache.listVisitedPages(id),
          getCachedNotes: (id) => offlineCache.getNotes(id),
          cacheBook: (meta) => offlineCache.cacheBook(meta),
        },
        callbacks: {
          onOnlineReady: ({
            bookMeta: meta,
            pdfDocument: doc,
            numPages,
            fallbackChapters,
          }) => {
            setBookMeta(meta);
            setChapters((prev) => (prev.length > 0 ? prev : fallbackChapters));
            setOfflineMode(false);
            setPdfDocument(doc);
            setPdfPageCount(numPages);
            onClampCurrentPage(numPages);
            setLoading(false);
          },
          onPagesLoaded: (pages) => {
            setNativePagesMeta(pages);
          },
          onOcrPagesLoaded: (pages) => {
            setOcrPagesMeta(pages);
          },
          onLayersSettled: () => {
            setLayersLoaded(true);
          },
          onChaptersLoaded: (loadedChapters) => {
            setChapters(loadedChapters);
          },
          onNotesLoaded: (loadedCachedNotes) => {
            setOfflineCachedNotes(loadedCachedNotes);
          },
          onCapabilitiesLoaded: (caps) => {
            setCapabilities(caps);
          },
          onMediaAssetsLoaded: (assets) => {
            setMediaAssets(assets);
          },
          onOfflineDetected,
          onOfflineFallback: ({
            cachedBook,
            cachedPages,
            cachedNotes: offlineNotes,
          }) => {
            setOfflineMode(true);
            setPdfDocument(null);
            setVisitedOfflinePages(cachedPages);
            setOfflineCachedNotes(offlineNotes);
            if (cachedBook) {
              setBookMeta(cachedBook);
              setPdfPageCount(cachedBook.pageCount);
              setErrorMessage(null);
            } else {
              setErrorMessage(
                '离线状态下未找到本书的本地缓存。恢复联网后打开本书即可自动缓存访问过的页面。',
              );
            }
            setLoading(false);
          },
          onAuthRequired,
          onError: (message) => {
            setErrorMessage(message);
            setLoading(false);
          },
        },
      });
      await handle.done;
    }

    void startLoad();

    return () => {
      controller.abort();
      handle?.dispose();
    };
  }, [
    bookId,
    isOffline,
    onAuthRequired,
    onClampCurrentPage,
    onOfflineDetected,
    reloadTick,
  ]);

  // Persist ONLY visited pages into IndexedDB as the reader navigates online.
  useEffect(() => {
    if (offlineMode || !bookMeta) {
      return;
    }
    const nativeLayer = nativeLayerByPhysical.get(currentPage);
    if (nativeLayer) {
      void offlineCache
        .cacheVisitedPage({
          bookId: nativeLayer.bookId,
          physicalPage: nativeLayer.physicalPage,
          printedPage:
            nativeLayer.printedPage || String(nativeLayer.physicalPage),
          layerType: nativeLayer.layerType,
          canonicalText: nativeLayer.canonicalText,
          paragraphs: nativeLayer.paragraphs,
        })
        .catch(() => undefined);
    }
    const ocrLayer = ocrLayerByPhysical.get(currentPage);
    if (ocrLayer) {
      void offlineCache
        .cacheVisitedPage({
          bookId: ocrLayer.bookId,
          physicalPage: ocrLayer.physicalPage,
          printedPage: ocrLayer.printedPage || String(ocrLayer.physicalPage),
          layerType: ocrLayer.layerType,
          canonicalText: ocrLayer.canonicalText,
          paragraphs: ocrLayer.paragraphs,
        })
        .catch(() => undefined);
    }
  }, [
    bookMeta,
    currentPage,
    nativeLayerByPhysical,
    ocrLayerByPhysical,
    offlineMode,
  ]);

  useEffect(() => {
    const onOfflineSynced = (event: Event) => {
      const detail = (event as CustomEvent<{ bookIds?: readonly string[] }>)
        .detail;
      if (!detail?.bookIds || detail.bookIds.includes(bookId)) {
        refreshNotes();
      }
    };
    window.addEventListener(OFFLINE_NOTES_SYNCED_EVENT, onOfflineSynced);
    return () =>
      window.removeEventListener(OFFLINE_NOTES_SYNCED_EVENT, onOfflineSynced);
  }, [bookId, refreshNotes]);

  // Look up current page from IndexedDB when in offline read-only mode.
  useEffect(() => {
    if (!offlineMode) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const nativeResult = await offlineCache.getPage(
        bookId,
        currentPage,
        'native',
      );
      if (cancelled) {
        return;
      }
      if (
        nativeResult.status === 'hit' &&
        nativeResult.page.canonicalText.trim().length > 0
      ) {
        setOfflineLookup(nativeResult);
        return;
      }
      const ocrResult = await offlineCache.getPage(bookId, currentPage, 'ocr');
      if (!cancelled) {
        setOfflineLookup(ocrResult.status === 'hit' ? ocrResult : nativeResult);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bookId, currentPage, offlineMode]);

  const retryOnline = useCallback(() => {
    setOfflineMode(false);
    setReloadTick((tick) => tick + 1);
    onRetryOnline?.();
  }, [onRetryOnline]);

  const patchBookMeta = useCallback(
    (
      patch: Partial<
        Pick<
          ReaderBookMeta,
          'pageOffset' | 'cropMargins' | 'preferredRenderMode'
        >
      >,
    ) => {
      setBookMeta((prev) => (prev ? { ...prev, ...patch } : prev));
    },
    [],
  );

  const imageAssetsByKey = useMemo(() => {
    const map = new Map<string, BookImageAssetSummary>();
    for (const img of mediaAssets?.images ?? []) {
      map.set(img.logicalKey, img);
    }
    return map;
  }, [mediaAssets]);

  const footnoteAssetsByKey = useMemo(() => {
    const map = new Map<string, BookFootnoteAssetSummary>();
    for (const fn of mediaAssets?.footnotes ?? []) {
      map.set(fn.logicalKey, fn);
    }
    return map;
  }, [mediaAssets]);

  const resolveAssetUrl = useCallback(
    (logicalKey: string): string | null =>
      imageAssetsByKey.get(logicalKey)?.fileUrl ?? null,
    [imageAssetsByKey],
  );

  const resolveFootnoteText = useCallback(
    (logicalKey: string): string | null =>
      footnoteAssetsByKey.get(logicalKey)?.footnoteText ?? null,
    [footnoteAssetsByKey],
  );

  return {
    bookMeta,
    patchBookMeta,
    pagesMeta: nativePagesMeta ?? EMPTY_PAGES,
    missingText,
    pageLayerByPhysical: nativeLayerByPhysical,
    nativeLayerByPhysical,
    ocrLayerByPhysical,
    layersLoaded,
    chapters,
    pdfDocument,
    resolveAssetUrl,
    resolveFootnoteText,
    totalPages: Math.max(
      pdfPageCount,
      bookMeta?.pageCount ?? 0,
      nativePagesMeta?.length ?? 0,
      ocrPagesMeta?.length ?? 0,
    ),
    offlineMode,
    offlineLookup,
    visitedOfflinePages,
    notes,
    liveNotesLoaded,
    setNotes,
    refreshNotes,
    cachedNotes,
    capabilities,
    loading,
    errorMessage,
    retryOnline,
  };
}
