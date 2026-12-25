import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { ReaderPdfPages } from './ReaderPdfPages.tsx';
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
import { ClusterTrackContext } from './OuterClusterTrack.tsx';
import { useChapterCheckpoints } from './useChapterCheckpoints.ts';
import { useClusterNavigation } from './useClusterNavigation.ts';
import { useReaderPanels } from './useReaderPanels.ts';
import { NoteDeleteDialog } from './NoteDeleteDialog.tsx';
import { OfflineTextPageView } from './OfflineTextPageView.tsx';
import { ReaderChapterDrawer } from './ReaderChapterDrawer.tsx';
import { ReaderSelectionToolbar } from './ReaderSelectionToolbar.tsx';
import { ReaderSidebar } from './ReaderSidebar.tsx';
import {
  ReaderErrorFallback,
  ReaderLoadingState,
  ReaderCanvas,
} from './ReaderStatusViews.tsx';
import { ReaderToastBar } from './ReaderToastBar.tsx';
import { ReaderZenHud } from './ReaderZenHud.tsx';
import { useReaderDocument } from './useReaderDocument.ts';
import { useReaderWorkbenchNotes } from './useReaderWorkbenchNotes.ts';
import { useReaderViewportSync } from './useReaderViewportSync.ts';
import { usePostReading } from './usePostReading.ts';
import { ReflectiveEntryCard } from './ReflectiveEntryCard.tsx';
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
  const {
    bookMeta,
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
    offlineLookup,
    visitedOfflinePages,
    notes,
    liveNotesLoaded,
    refreshNotes,
    setNotes,
    cachedNotes,
    loading,
    errorMessage,
    retryOnline,
  } = useReaderDocument({
    bookId,
    isOffline,
    currentPage,
    onClampCurrentPage: clampCurrentPage,
    onOfflineDetected,
    onRetryOnline,
    onAuthRequired,
  });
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
  const learning = useCognitiveSession({
    bookId,
    progress: initial.progress,
    chapters,
    currentPage,
    online: !!bookMeta && !!pdfDocument && !offlineMode && !loading,
    cognitive: bookMeta?.readingMode === 'cognitive',
  });
  const activeChapter = learning.chapter;
  const checkpoints = useChapterCheckpoints({
    bookId,
    capabilities,
    page: currentPage,
    sessionId: learning.session?.id,
    onRecover: openCompanionSidebar,
    chapterId:
      !loading && !offlineMode && bookMeta?.readingMode === 'cognitive'
        ? activeChapter?.id
        : undefined,
    allowed: !!bookMeta?.allowOutboundContent,
  });
  const post = usePostReading(
    checkpoints,
    initial.progress,
    learning.session?.id,
    openCompanionSidebar,
  );

  const jumpRef = useRef<(page: number, userInitiated?: boolean) => void>(
    () => undefined,
  );
  const {
    activeSelection,
    activeNoteId,
    focusEditorNoteId,
    clearFocusEditorRequest,
    rebindingNoteId,
    startRebind,
    cancelRebind,
    pendingDeleteNote,
    requestDeleteNote,
    confirmDeleteNote,
    cancelDeleteNote,
    toast,
    dismissToast,
    busyAction,
    handleHighlight,
    handleAnnotate,
    handleCopy,
    handleConfirmRebind,
    handleUpdateNote,
    handleCreateChapterThought,
    handleUndoDelete,
    handleSelectNoteFromPage,
    notesByPhysicalPage,
    clientNeedsReanchorIds,
    measuredRatios,
    handleMeasuredAspectRatio,
    failedTargetId,
  } = useReaderWorkbenchNotes({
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
    jumpToPhysicalPage: (page, userInitiated) =>
      jumpRef.current(page, userInitiated),
  });

  const closeSidebar = useCallback(() => {
    if (pendingDeleteNote !== null || rebindingNoteId !== null) {
      return;
    }
    closeSidebarDirect();
  }, [pendingDeleteNote, rebindingNoteId, closeSidebarDirect]);

  const {
    containerWidth,
    viewportWidth,
    jumpToPhysicalPage,
    changeZoom,
    entryCard,
  } = useReaderViewportSync({
    bookId,
    requestedPage,
    reflective: bookMeta?.readingMode === 'reflective',
    hasBookMeta: bookMeta !== null && pdfDocument !== null,
    onPosition: learning.sync.schedule,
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
  useLayoutEffect(() => {
    jumpRef.current = jumpToPhysicalPage;
  }, [jumpToPhysicalPage]);

  const { printedPages, handleJumpByInput, jumpToAnchor } =
    useReaderPageNavigation(layers, scrollContainerRef, jumpToPhysicalPage);
  const { tracks, openCompanion, reason } = useClusterNavigation({
    chapters,
    jumpToPhysicalPage,
    checkpoints,
    currentPage,
    unitId: initial.progress?.currentUnitId ?? null,
    rebindingNoteId,
    sidebarOpen,
    activeTab: effectiveTab,
    chapterId: activeChapter?.id ?? null,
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

          {bookMeta && (
            <ReflectiveEntryCard
              key={bookId}
              bookId={bookId}
              readingMode={bookMeta.readingMode}
              offline={offlineMode}
              {...entryCard}
              authorized={bookMeta.allowOutboundContent}
            />
          )}
          {loading ? (
            <ReaderLoadingState />
          ) : errorMessage && !bookMeta ? (
            <ReaderErrorFallback message={errorMessage} onRetry={retryOnline} />
          ) : offlineMode ? (
            <OfflineTextPageView
              bookTitle={bookMeta?.title ?? '离线书籍'}
              physicalPage={currentPage}
              totalPages={totalPages}
              zoom={zoom}
              lookup={offlineLookup}
              visitedPages={visitedOfflinePages}
              onSelectPage={jumpToPhysicalPage}
              onRetryOnline={retryOnline}
            />
          ) : (
            <ClusterTrackContext.Provider value={tracks}>
              <ReaderPdfPages
                capability={capabilities?.features.prep}
                chapters={chapters}
                currentPage={currentPage}
                totalPages={totalPages}
                containerWidth={containerWidth}
                viewportWidth={viewportWidth}
                pdfDocument={pdfDocument}
                nativeLayerByPhysical={nativeLayerByPhysical}
                ocrLayerByPhysical={ocrLayerByPhysical}
                measuredRatios={measuredRatios}
                getPrintedPageLabel={getPrintedPageLabel}
                zoom={zoom}
                layersLoaded={layersLoaded}
                notesByPhysicalPage={notesByPhysicalPage}
                activeNoteId={activeNoteId}
                rebindingNoteId={rebindingNoteId}
                handleMeasuredAspectRatio={handleMeasuredAspectRatio}
                handleSelectNoteFromPage={handleSelectNoteFromPage}
                handleCreateChapterThought={handleCreateChapterThought}
                bookId={bookId}
                readingMode={bookMeta?.readingMode ?? 'cognitive'}
                onOpenReflectiveDialogue={onOpenReflectiveDialogue}
                postReading={tracks.postReading}
              />
            </ClusterTrackContext.Provider>
          )}
          <ReaderSelectionToolbar
            bookId={bookId}
            capability={capabilities?.features.prep}
            selection={activeSelection}
            isOffline={offlineMode}
            isRebinding={rebindingNoteId !== null}
            busy={busyAction}
            onHighlight={handleHighlight}
            onAnnotate={handleAnnotate}
            onCopy={handleCopy}
            onConfirmRebind={handleConfirmRebind}
            onCancelRebind={cancelRebind}
          />
          <ReaderChapterDrawer
            open={chaptersOpen}
            onOpenChange={setChaptersOpen}
            bookTitle={bookMeta?.title ?? ''}
            readingMode={readingMode}
            allowOutboundContent={bookMeta?.allowOutboundContent ?? false}
            chapters={chapters}
            activeChapterId={activeChapter?.id ?? null}
            currentPhysicalPage={currentPage}
            totalPages={totalPages}
            onSelectPhysicalPage={jumpToPhysicalPage}
          />
          <NoteDeleteDialog
            note={pendingDeleteNote}
            busy={busyAction}
            onCancel={cancelDeleteNote}
            onConfirm={confirmDeleteNote}
          />
          <ReaderToastBar
            toast={toast}
            busyUndo={busyAction}
            onUndoDelete={handleUndoDelete}
            onDismiss={dismissToast}
          />
        </div>
        <div className="pointer-events-none absolute inset-0 z-20">{hud}</div>
      </div>
      <ReaderSidebar
        capability={capabilities?.features.prep}
        bookId={bookId}
        activeTab={effectiveTab}
        onChangeTab={setActiveTab}
        hasTodo={!reason && checkpoints.hasTodo}
        cognitiveSection={
          <CompanionTabPanel
            controller={checkpoints}
            post={post}
            learning={learning}
            onClose={closeSidebarDirect}
            onJump={(anchor, firstLine) => {
              if (!firstLine) closeSidebarDirect();
              jumpToAnchor(anchor, firstLine);
            }}
          />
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
