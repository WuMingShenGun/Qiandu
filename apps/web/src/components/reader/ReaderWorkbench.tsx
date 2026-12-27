import { usePdfRegionTool } from './usePdfRegionTool.ts';
import { ReaderCanvasContent } from './ReaderCanvasContent.tsx';
import { BackJumpPill } from './BackJumpPill.tsx';
import { useBackJumpOrigin } from './useBackJumpOrigin.ts';
import { ChapterSyncBanner } from './ChapterSyncBanner.tsx';
import { useReaderCompanion } from './useReaderCompanion.ts';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { DEFAULT_READER_ZOOM } from '../../lib/reading-position.ts';
import {
  useCognitiveSession,
  useInitialProgress,
  type ZenPdfReaderViewProps,
} from './useCognitiveSession.ts';
import {
  usePageLabel,
  useReaderPageNavigation,
} from './useReaderPageNavigation.ts';
import { CompanionTabPanel } from './CompanionTabPanel.tsx';
import { useClusterNavigation } from './useClusterNavigation.ts';
import { useReaderPanels } from './useReaderPanels.ts';
import { ReaderSidebar } from './ReaderSidebar.tsx';
import { ReaderCanvas } from './ReaderStatusViews.tsx';
import { ReaderZenHud } from './ReaderZenHud.tsx';
import { useReaderDocument } from './useReaderDocument.ts';
import { useReaderWorkbenchNotes } from './useReaderWorkbenchNotes.ts';
import { useReaderViewportSync } from './useReaderViewportSync.ts';
import { useReaderCropAndOffset } from './useReaderCropAndOffset.ts';
import { SharedDialoguePanel } from '../dialogue/SharedDialoguePanel.tsx';
import { ReaderCueOverlays } from './ReaderCueOverlays.tsx';
import { resolveSidebarTab } from './checkpoint-ui-state.ts';
export function ReaderWorkbench({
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
}: ZenPdfReaderViewProps & { initial: ReturnType<typeof useInitialProgress> }) {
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
    missingText,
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
    cachedNotes,
    loading,
  } = readerDocument;
  const {
    sidebarOpen,
    chaptersOpen,
    setSidebarOpen,
    setChaptersOpen,
    activeTab,
    setActiveTab,
    closeSidebarDirect,
    closeChapters,
    openSidebar,
    toggleChapters,
    toggleSidebar,
    openCompanionSidebar,
    reflect,
  } = useReaderPanels(offlineMode, refreshNotes, bookId);
  const onOpenReflectiveDialogue = offlineMode
    ? undefined
    : (customDialogue ?? reflect);
  const readingMode = bookMeta?.readingMode ?? 'cognitive';
  const effectiveTab = resolveSidebarTab(activeTab, readingMode, offlineMode);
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
  const { cropEnabled, cropBusy, toggleCrop, savePageOffset } = cropState;
  const lastContentChapterId = chapters.reduce<string | null>(
    (acc, ch) => (ch.sectionKind === 'content' && ch.prepEnabled ? ch.id : acc),
    null,
  );
  const hudError = cropState.cropError ?? cropState.offsetError;
  const inspection = useBackJumpOrigin(bookId, totalPages);
  const session = useCognitiveSession({
    bookId,
    progress: initial.progress,
    chapters,
    currentPage,
    online:
      !!bookMeta &&
      !!pdfDocument &&
      !offlineMode &&
      !loading &&
      !inspection.hidden,
    inspecting: inspection.inspecting,
  });
  const activeChapter = session.chapter;
  const { learning, checkpoints, post, banner, panelRef } = useReaderCompanion({
    bookId,
    chapters,
    capabilities,
    page: currentPage,
    viewport: session,
    startupDraft: initial.hasUnsentDraft,
    viewportChapterId: inspection.origin
      ? inspection.origin.chapterId
      : (activeChapter?.id ?? null),
    inspecting: inspection.inspecting,
    progress: initial.progress,
    onRecover: openCompanionSidebar,
    enabled: !loading && !offlineMode && bookMeta?.readingMode === 'cognitive',
    allowed: !!bookMeta?.allowOutboundContent,
  });

  const jumpRef = useRef<(page: number, userInitiated?: boolean) => void>(
    () => undefined,
  );
  const annotations = useReaderWorkbenchNotes({
    bookId,
    refreshNoteAi:
      sidebarOpen &&
      liveNotesLoaded &&
      (bookMeta?.readingMode === 'reflective' || effectiveTab === 'notes') &&
      !!capabilities?.features.annotateClassify.available,
    offlineMode,
    scrollContainerRef,
    layers,
    chapters,
    getPrintedPageLabel,
    setNotes,
    openSidebar,
    closeSidebarDirect,
    closeChapters,
    notes,
    layersLoaded,
    loading,
    liveNotesLoaded,
    requestedPage,
    requestedNoteId,
    requestedRange,
    inspecting: inspection.inspecting,
    jumpToPhysicalPage: (page, userInitiated) =>
      jumpRef.current(page, userInitiated),
  });
  const {
    activeNoteId,
    focusEditorNoteId,
    clearFocusEditorRequest,
    rebindingNoteId,
    startRebind,
    cancelRebind,
    pendingDeleteNote,
    requestDeleteNote,
    handleUpdateNote,
    handleCreateChapterThought,
    clientNeedsReanchorIds,
    measuredRatios,
    failedTargetId,
  } = annotations;

  const { regionTool, toggleRegion } = usePdfRegionTool(
    !offlineMode && !rebindingNoteId && !!pdfDocument,
    annotations.createRegionNote,
  );
  const closeSidebar = useCallback(() => {
    if (pendingDeleteNote !== null || rebindingNoteId !== null) {
      return;
    }
    closeSidebarDirect();
  }, [pendingDeleteNote, rebindingNoteId, closeSidebarDirect]);

  const viewport = useReaderViewportSync({
    inspection,
    viewportChapterId: activeChapter?.id ?? null,
    sourceRequested: !!(requestedNoteId || requestedRange),
    bookId,
    requestedPage,
    reflective: bookMeta?.readingMode === 'reflective',
    hasBookMeta: bookMeta !== null && pdfDocument !== null,
    onPosition: session.sync.schedule,
    scrollContainerRef,
    currentPage,
    setCurrentPage,
    totalPages,
    zoom,
    setZoom,
    layoutRevision: pagesMeta.length + Object.keys(measuredRatios).length,
    initialScrollRatio: initial.position?.scrollRatio ?? 0,
    initialSavedPage: initial.position?.physicalPage ?? null,
    offlineMode,
    loading,
    chaptersOpen,
    sidebarOpen,
    pinned,
    onCloseChapters: closeChapters,
    onCloseSidebar: closeSidebar,
    onUnpinHud: unpinHud,
  });
  const { jumpToPhysicalPage, changeZoom } = viewport;
  useLayoutEffect(() => {
    jumpRef.current = jumpToPhysicalPage;
  }, [jumpToPhysicalPage]);

  const { printedPages, handleJumpByInput, jumpToAnchor } =
    useReaderPageNavigation(
      layers,
      scrollContainerRef,
      jumpToPhysicalPage,
      inspection.inspecting,
      bookMeta?.pageOffset ?? null,
    );
  const { tracks, openCompanion, reason } = useClusterNavigation({
    chapters,
    jumpToPhysicalPage,
    checkpoints,
    currentPage,
    unitId: initial.progress?.currentUnitId ?? null,
    rebindingNoteId,
    sidebarOpen,
    activeTab: effectiveTab,
    chapterId: checkpoints.chapterId ?? null,
    session: learning.session,
    postMode: !!post.state?.mode,
    setActiveTab,
    setChaptersOpen,
    setSidebarOpen,
  });

  const hud = (
    <ReaderZenHud
      bookId={bookId}
      bookTitle={bookMeta?.title ?? '阅读工作台'}
      currentPhysicalPage={currentPage}
      currentPrintedPage={getPrintedPageLabel(currentPage)}
      pageOffset={bookMeta?.pageOffset ?? null}
      cropEnabled={cropEnabled}
      cropBusy={cropBusy}
      totalPages={totalPages}
      zoom={zoom}
      pinned={pinned}
      chaptersOpen={chaptersOpen}
      sidebarOpen={sidebarOpen}
      noteCount={offlineMode ? cachedNotes.length : notes.length}
      isOffline={offlineMode}
      readingMode={bookMeta?.readingMode ?? 'cognitive'}
      onTogglePin={togglePin}
      onToggleChapters={toggleChapters}
      onToggleSidebar={toggleSidebar}
      onPrevPage={() => jumpToPhysicalPage(currentPage - 1)}
      onNextPage={() => jumpToPhysicalPage(currentPage + 1)}
      onJumpByInput={handleJumpByInput}
      onChangeZoom={changeZoom}
      onToggleCrop={toggleCrop}
      selecting={!!regionTool}
      onToggleRegion={toggleRegion}
      onSavePageOffset={offlineMode ? undefined : savePageOffset}
    />
  );

  const canvas = (
    <div className="flex min-h-0 min-w-0 flex-1 items-stretch overflow-x-clip">
      <div
        data-reader-workbench-pane="true"
        data-pinned={pinned ? 'true' : 'false'}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <div
          className="qiandu-zen-workbench relative min-h-0 flex-1 overflow-x-auto overflow-y-auto bg-[var(--qiandu-canvas)] text-[var(--qiandu-ink)]"
          data-rebind-mode={rebindingNoteId !== null ? 'true' : 'false'}
          ref={scrollContainerRef}
        >
          <ReaderCueOverlays
            hidden={
              chaptersOpen ||
              pendingDeleteNote !== null ||
              rebindingNoteId !== null
            }
            sidebarOpen={sidebarOpen}
            learning={learning}
            showPreReading={
              reason === null && !checkpoints.loading && !checkpoints.failure
            }
            readyController={checkpoints}
            showReadyCue={!reason && !checkpoints.loading}
            openCompanion={openCompanion}
            activeChapter={activeChapter}
            tracks={tracks}
            currentPage={currentPage}
            nativeLayerByPhysical={nativeLayerByPhysical}
            ocrLayerByPhysical={ocrLayerByPhysical}
            rebinding={rebindingNoteId !== null}
            onCancelRebind={cancelRebind}
          />

          <ReaderCanvasContent
            bookId={bookId}
            document={readerDocument}
            annotations={annotations}
            viewport={viewport}
            tracks={tracks}
            currentPage={currentPage}
            zoom={zoom}
            getPrintedPageLabel={getPrintedPageLabel}
            chaptersOpen={chaptersOpen}
            setChaptersOpen={setChaptersOpen}
            activeChapter={activeChapter}
            onOpenReflectiveDialogue={onOpenReflectiveDialogue}
            cropEnabled={cropEnabled}
            regionTool={regionTool}
          />
        </div>
        {inspection.origin && (
          <BackJumpPill
            physicalPage={inspection.origin.physicalPage}
            onReturn={() => {
              const o = inspection.origin;
              if (o) jumpToPhysicalPage(o.physicalPage, true, o.scrollRatio);
            }}
          />
        )}
        <div className="pointer-events-none absolute inset-0 z-20">{hud}</div>
        {hudError && (
          <p
            role="alert"
            className="absolute top-14 left-1/2 z-30 -translate-x-1/2 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-3 py-1.5 text-xs text-[var(--qiandu-warn-text)] shadow"
          >
            {hudError}
          </p>
        )}
      </div>
      <ReaderSidebar
        capability={capabilities?.features.prep}
        bookId={bookId}
        activeTab={effectiveTab}
        onChangeTab={setActiveTab}
        hasTodo={!reason && checkpoints.hasTodo}
        cognitiveSection={
          <div className="contents" ref={panelRef}>
            <ChapterSyncBanner {...banner} />
            <CompanionTabPanel
              controller={checkpoints}
              post={post}
              learning={learning}
              readingMode={readingMode}
              isOffline={offlineMode}
              isLastContentChapter={
                !!activeChapter && activeChapter.id === lastContentChapterId
              }
              onClose={closeSidebarDirect}
              onJump={(anchor, firstLine) => {
                inspection.begin();
                if (!firstLine) closeSidebarDirect();
                jumpToAnchor(anchor, firstLine);
              }}
            />
          </div>
        }
        dialogueSection={(onModalOpenChange) => (
          <SharedDialoguePanel
            bookId={bookId}
            page={currentPage}
            onModalOpenChange={onModalOpenChange}
            onSaved={(id) => {
              if (id === bookId) void refreshNotes().catch(() => undefined);
            }}
          />
        )}
        open={sidebarOpen}
        onClose={closeSidebarDirect}
        disableEscapeClose={
          pendingDeleteNote !== null || rebindingNoteId !== null
        }
        bookTitle={bookMeta?.title ?? ''}
        readingMode={readingMode}
        allowOutboundContent={bookMeta?.allowOutboundContent ?? false}
        chapters={chapters}
        currentChapter={activeChapter}
        currentPhysicalPage={currentPage}
        currentPrintedPage={getPrintedPageLabel(currentPage)}
        printedPages={printedPages}
        totalPages={totalPages}
        isOffline={offlineMode}
        notes={notes}
        needsReanchorIds={
          failedTargetId
            ? new Set([...clientNeedsReanchorIds, failedTargetId])
            : clientNeedsReanchorIds
        }
        cachedNotes={cachedNotes}
        activeNoteId={activeNoteId}
        focusEditorNoteId={focusEditorNoteId}
        rebindingNoteId={rebindingNoteId}
        onClearFocusEditor={clearFocusEditorRequest}
        onUpdateNote={handleUpdateNote}
        onCreateChapterThought={handleCreateChapterThought}
        onOpenReflectiveDialogue={onOpenReflectiveDialogue}
        onStartRebind={startRebind}
        onRequestDeleteNote={requestDeleteNote}
        onJumpToPage={jumpToPhysicalPage}
      />
    </div>
  );
  return (
    <ReaderCanvas
      bookId={bookId}
      showNotice={!loading && !offlineMode && !!bookMeta && missingText}
    >
      {canvas}
    </ReaderCanvas>
  );
}
