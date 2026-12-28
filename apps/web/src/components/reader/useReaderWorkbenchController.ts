import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { TtsReaderController } from './TtsReaderController.ts';
import { DEFAULT_READER_ZOOM } from '../../lib/reading-position.ts';
import { offlineCache } from '../../lib/offline-cache.ts';
import {
  useCognitiveSession,
  useInitialProgress,
  type ZenPdfReaderViewProps,
} from './useCognitiveSession.ts';
import {
  usePageLabel,
  useReaderPageNavigation,
} from './useReaderPageNavigation.ts';
import { useClusterNavigation } from './useClusterNavigation.ts';
import { useReaderPanels } from './useReaderPanels.ts';
import { useReaderDocument } from './useReaderDocument.ts';
import { useReaderWorkbenchNotes } from './useReaderWorkbenchNotes.ts';
import { useReaderViewportSync } from './useReaderViewportSync.ts';
import { useReaderCropAndOffset } from './useReaderCropAndOffset.ts';
import { usePdfRegionTool } from './usePdfRegionTool.ts';
import { useBackJumpOrigin } from './useBackJumpOrigin.ts';
import { useReaderCompanion } from './useReaderCompanion.ts';
import { isPreparableChapter } from '../../lib/section-kind.ts';
import { resolveSidebarTab } from './checkpoint-ui-state.ts';

export function shouldUseReflowMode(options: {
  readonly offlineMode: boolean;
  readonly hasOfflinePack: boolean;
  readonly preferredRenderMode?: string | null;
  readonly fileFormat?: string | null;
}): boolean {
  if (options.offlineMode) {
    return options.hasOfflinePack;
  }
  return (
    options.preferredRenderMode === 'reflow' || options.fileFormat === 'epub'
  );
}

export type ReaderWorkbenchControllerProps = ZenPdfReaderViewProps & {
  initial: ReturnType<typeof useInitialProgress>;
};

export function useReaderWorkbenchController({
  requestedPage,
  requestedNoteId,
  requestedRange,
  initial,
  bookId,
  isOffline,
  onOfflineDetected,
  onRetryOnline,
  onAuthRequired,
  onOpenReflectiveDialogue: customDialogue,
}: ReaderWorkbenchControllerProps) {
  const [currentPage, setCurrentPage] = useState(
    initial.position?.physicalPage ?? 1,
  );
  const [zoom, setZoom] = useState(
    initial.position?.zoom ?? DEFAULT_READER_ZOOM,
  );
  const [pinned, setPinned] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const clampCurrentPage = useCallback((maxPages: number) => {
    setCurrentPage((prev) =>
      Math.min(Math.max(1, prev), Math.max(1, maxPages)),
    );
  }, []);
  const readerDocument = useReaderDocument({
    bookId,
    isOffline,
    currentPage,
    onClampCurrentPage: clampCurrentPage,
    onOfflineDetected,
    onRetryOnline,
    onAuthRequired,
  });
  const {
    bookMeta,
    patchBookMeta,
    capabilities,
    pagesMeta,
    nativeLayerByPhysical,
    ocrLayerByPhysical,
    layersLoaded,
    chapters,
    pdfDocument,
    totalPages,
    offlineMode,
    visitedOfflinePages,
    notes,
    liveNotesLoaded,
    refreshNotes,
    setNotes,
    loading,
  } = readerDocument;
  const [offlinePackBookId, setOfflinePackBookId] = useState<string | null>(
    null,
  );
  useEffect(() => {
    if (!offlineMode) {
      return;
    }
    let cancelled = false;
    void offlineCache
      .getOfflinePackPages(bookId)
      .then((pages) => {
        if (!cancelled) {
          setOfflinePackBookId(pages.length > 0 ? bookId : null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setOfflinePackBookId(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, offlineMode]);
  const hasOfflinePack = offlineMode && offlinePackBookId === bookId;
  const reflow = shouldUseReflowMode({
    offlineMode,
    hasOfflinePack,
    preferredRenderMode: bookMeta?.preferredRenderMode,
    fileFormat: bookMeta?.fileFormat,
  });
  const tts = useMemo(() => new TtsReaderController(), []);
  useEffect(() => () => tts.dispose(), [tts]);
  const panels = useReaderPanels(offlineMode, refreshNotes, bookId);
  const onOpenReflectiveDialogue = offlineMode
    ? undefined
    : (customDialogue ?? panels.reflect);
  const readingMode = bookMeta?.readingMode ?? 'cognitive';
  const effectiveTab = resolveSidebarTab(
    panels.activeTab,
    readingMode,
    offlineMode,
  );
  const unpinHud = useCallback(() => setPinned(false), []);
  const togglePin = useCallback(() => setPinned((prev) => !prev), []);
  const layers = {
    nativeLayerByPhysical,
    ocrLayerByPhysical,
    visitedOfflinePages,
    pagesMeta,
    totalPages,
  };
  const getPrintedPageLabel = usePageLabel(layers);
  const cropState = useReaderCropAndOffset({
    bookId,
    offlineMode,
    cropMargins: bookMeta?.cropMargins ?? null,
    patchBookMeta,
  });
  const lastContentChapterId = chapters.reduce<string | null>(
    (acc, chapter) =>
      isPreparableChapter(chapter) && chapter.prepEnabled ? chapter.id : acc,
    null,
  );
  const inspection = useBackJumpOrigin(bookId, totalPages);
  const session = useCognitiveSession({
    bookId,
    progress: initial.progress,
    chapters,
    currentPage,
    online:
      !!bookMeta &&
      (bookMeta.fileFormat === 'epub' || !!pdfDocument) &&
      !offlineMode &&
      !loading &&
      !inspection.hidden,
    inspecting: inspection.inspecting,
  });
  const { learning, checkpoints, post, banner, panelRef } = useReaderCompanion({
    bookId,
    chapters,
    capabilities,
    page: currentPage,
    viewport: session,
    startupDraft: initial.hasUnsentDraft,
    viewportChapterId: inspection.origin
      ? inspection.origin.chapterId
      : (session.chapter?.id ?? null),
    inspecting: inspection.inspecting,
    progress: initial.progress,
    onRecover: panels.openCompanionSidebar,
    enabled: !loading && !offlineMode && bookMeta?.readingMode === 'cognitive',
    allowed: !!bookMeta?.allowOutboundContent,
  });
  const jumpRef = useRef<
    ReturnType<typeof useReaderViewportSync>['jumpToPhysicalPage']
  >(() => undefined);
  const annotations = useReaderWorkbenchNotes({
    bookId,
    refreshNoteAi:
      panels.sidebarOpen &&
      liveNotesLoaded &&
      (bookMeta?.readingMode === 'reflective' || effectiveTab === 'notes') &&
      !!capabilities?.features.annotateClassify.available,
    offlineMode,
    scrollContainerRef,
    layers,
    chapters,
    getPrintedPageLabel,
    setNotes,
    openSidebar: panels.openSidebar,
    closeSidebarDirect: panels.closeSidebarDirect,
    closeChapters: panels.closeChapters,
    notes,
    layersLoaded,
    loading,
    liveNotesLoaded,
    requestedPage,
    requestedNoteId,
    requestedRange,
    inspecting: inspection.inspecting,
    jumpToPhysicalPage: (...args) => jumpRef.current(...args),
  });
  const { rebindingNoteId, pendingDeleteNote } = annotations;
  const { closeSidebarDirect } = panels;
  const { regionTool, toggleRegion } = usePdfRegionTool(
    !reflow && !offlineMode && !rebindingNoteId && !!pdfDocument,
    annotations.createRegionNote,
  );
  const closeSidebar = useCallback(() => {
    if (pendingDeleteNote !== null || rebindingNoteId !== null) return;
    closeSidebarDirect();
  }, [closeSidebarDirect, pendingDeleteNote, rebindingNoteId]);
  const viewport = useReaderViewportSync({
    reflow,
    inspection,
    viewportChapterId: session.chapter?.id ?? null,
    sourceRequested: !!(requestedNoteId || requestedRange),
    bookId,
    requestedPage,
    reflective: bookMeta?.readingMode === 'reflective',
    hasBookMeta:
      bookMeta !== null &&
      (bookMeta.fileFormat === 'epub' || pdfDocument !== null),
    onPosition: session.sync.schedule,
    scrollContainerRef,
    currentPage,
    setCurrentPage,
    totalPages,
    zoom,
    setZoom,
    layoutRevision:
      pagesMeta.length + Object.keys(annotations.measuredRatios).length,
    initialScrollRatio: initial.position?.scrollRatio ?? 0,
    initialSavedPage: initial.position?.physicalPage ?? null,
    offlineMode,
    loading,
    chaptersOpen: panels.chaptersOpen,
    sidebarOpen: panels.sidebarOpen,
    pinned,
    onCloseChapters: panels.closeChapters,
    onCloseSidebar: closeSidebar,
    onUnpinHud: unpinHud,
  });
  const { jumpToPhysicalPage } = viewport;
  useLayoutEffect(() => {
    jumpRef.current = jumpToPhysicalPage;
  }, [jumpToPhysicalPage]);
  const navigation = useReaderPageNavigation(
    layers,
    scrollContainerRef,
    jumpToPhysicalPage,
    inspection.inspecting,
    bookMeta?.pageOffset ?? null,
  );
  const cluster = useClusterNavigation({
    chapters,
    jumpToPhysicalPage,
    checkpoints,
    currentPage,
    unitId: initial.progress?.currentUnitId ?? null,
    rebindingNoteId,
    sidebarOpen: panels.sidebarOpen,
    activeTab: effectiveTab,
    chapterId: checkpoints.chapterId ?? null,
    session: learning.session,
    postMode: !!post.state?.mode,
    setActiveTab: panels.setActiveTab,
    setChaptersOpen: panels.setChaptersOpen,
    setSidebarOpen: panels.setSidebarOpen,
  });
  return {
    reflow,
    tts,
    bookId,
    currentPage,
    zoom,
    pinned,
    togglePin,
    scrollContainerRef,
    readerDocument,
    bookMeta,
    capabilities,
    nativeLayerByPhysical,
    ocrLayerByPhysical,
    layersLoaded,
    chapters,
    totalPages,
    offlineMode,
    visitedOfflinePages,
    notes,
    refreshNotes,
    loading,
    panels,
    readingMode,
    effectiveTab,
    getPrintedPageLabel,
    cropState,
    inspection,
    session,
    learning,
    checkpoints,
    post,
    banner,
    panelRef,
    annotations,
    regionTool,
    toggleRegion,
    viewport,
    navigation,
    cluster,
    onOpenReflectiveDialogue,
    lastContentChapterId,
  };
}
