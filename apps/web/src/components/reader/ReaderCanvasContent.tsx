import { useMemo } from 'react';
import { ChapterQuestionsContext } from './ChapterQuestionsCallout.tsx';
import { ReaderPdfPages } from './ReaderPdfPages.tsx';
import { ClusterTrackContext } from './OuterClusterTrack.tsx';
import { NoteDeleteDialog } from './NoteDeleteDialog.tsx';
import { OfflineTextPageView } from './OfflineTextPageView.tsx';
import { ReaderChapterDrawer } from './ReaderChapterDrawer.tsx';
import { ReaderSelectionToolbar } from './ReaderSelectionToolbar.tsx';
import { ReaderToastBar } from './ReaderToastBar.tsx';
import { ReflectiveEntryCard } from './ReflectiveEntryCard.tsx';
import {
  ReaderErrorFallback,
  ReaderLoadingState,
} from './ReaderStatusViews.tsx';
import type { useReaderDocument } from './useReaderDocument.ts';
import type { useReaderWorkbenchNotes } from './useReaderWorkbenchNotes.ts';
import type { useReaderViewportSync } from './useReaderViewportSync.ts';
import type { useClusterNavigation } from './useClusterNavigation.ts';
import type { ZenPdfReaderViewProps } from './useCognitiveSession.ts';

export function ReaderCanvasContent({
  bookId,
  document,
  annotations,
  viewport,
  tracks,
  currentPage,
  zoom,
  getPrintedPageLabel,
  chaptersOpen,
  setChaptersOpen,
  activeChapter,
  onOpenReflectiveDialogue,
  regionTool,
  cropEnabled,
}: {
  bookId: string;
  document: ReturnType<typeof useReaderDocument>;
  annotations: ReturnType<typeof useReaderWorkbenchNotes>;
  viewport: ReturnType<typeof useReaderViewportSync>;
  tracks: ReturnType<typeof useClusterNavigation>['tracks'];
  currentPage: number;
  zoom: number;
  getPrintedPageLabel: (page: number) => string;
  chaptersOpen: boolean;
  setChaptersOpen: (open: boolean) => void;
  activeChapter: { id: string } | null;
  onOpenReflectiveDialogue: ZenPdfReaderViewProps['onOpenReflectiveDialogue'];
  regionTool?: import('./usePdfRegionTool.ts').RegionTool;
  cropEnabled?: boolean;
}) {
  const {
    bookMeta,
    capabilities,
    loading,
    errorMessage,
    retryOnline,
    offlineMode,
    totalPages,
    offlineLookup,
    visitedOfflinePages,
    chapters,
    pdfDocument,
    nativeLayerByPhysical,
    ocrLayerByPhysical,
    layersLoaded,
  } = document;
  const { jumpToPhysicalPage, entryCard, containerWidth, viewportWidth } =
    viewport;
  const {
    measuredRatios,
    notesByPhysicalPage,
    activeNoteId,
    rebindingNoteId,
    handleMeasuredAspectRatio,
    handleSelectNoteFromPage,
    handleCreateChapterThought,
    activeSelection,
    busyAction,
    handleHighlight,
    handleAnnotate,
    handleCopy,
    handleConfirmRebind,
    cancelRebind,
    pendingDeleteNote,
    cancelDeleteNote,
    confirmDeleteNote,
    toast,
    handleUndoDelete,
    dismissToast,
  } = annotations;
  const readingMode = bookMeta?.readingMode ?? 'cognitive';
  const chapterQuestionsValue = useMemo(
    () => ({ readingMode, notes: document.notes, isOffline: offlineMode }),
    [readingMode, document.notes, offlineMode],
  );
  return (
    <>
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
          <ChapterQuestionsContext.Provider value={chapterQuestionsValue}>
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
              cropMargins={bookMeta?.cropMargins ?? null}
              regionTool={regionTool}
              cropEnabled={cropEnabled}
            />
          </ChapterQuestionsContext.Provider>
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
    </>
  );
}
