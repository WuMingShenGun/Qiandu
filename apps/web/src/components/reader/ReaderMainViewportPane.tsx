import { useResponsiveLayout } from '../../lib/use-responsive-layout.ts';
import { MobileReaderHud } from './mobile/MobileReaderHud.tsx';
import { useMemo, useContext } from 'react';
import type { ActiveReadingBeat } from './companion/active-beat.ts';
import { ActiveBeatEndCue } from './companion/ActiveBeatEndCue.tsx';
import { NarrowClusterEdgeBar } from './NarrowClusterEdgeBar.tsx';
import { ChapterQuestionsContext } from './ChapterQuestionsCallout.tsx';
import { ReaderReflowPane, RenderModeToggle } from './ReaderReflowPane.tsx';
import { ReaderPdfPages } from './ReaderPdfPages.tsx';
import {
  ClusterTrackContext,
  type ClusterTracks,
} from './OuterClusterTrack.tsx';
import { OfflineTextPageView } from './OfflineTextPageView.tsx';
import { ReflectiveEntryCard } from './ReflectiveEntryCard.tsx';
import { ReaderCueOverlays } from './ReaderCueOverlays.tsx';
import { ReaderFloatingModals } from './ReaderFloatingModals.tsx';
import {
  ReaderErrorFallback,
  ReaderLoadingState,
} from './ReaderStatusViews.tsx';
import { ReaderZenHud } from './ReaderZenHud.tsx';
import { BackJumpPill } from './BackJumpPill.tsx';
import { useReaderWorkbenchController } from './useReaderWorkbenchController.ts';
type Controller = ReturnType<typeof useReaderWorkbenchController>;
export function ReaderMainViewportPane({
  controller,
  dialogue = false,
  beat,
}: {
  readonly beat?: ActiveReadingBeat | null;
  readonly dialogue?: boolean;
  readonly controller: Controller;
}) {
  const {
    bookId,
    bookMeta,
    capabilities,
    loading,
    readerDocument,
    offlineMode,
    totalPages,
    visitedOfflinePages,
    chapters,
    currentPage,
    zoom,
    nativeLayerByPhysical,
    ocrLayerByPhysical,
    layersLoaded,
    annotations,
    viewport,
    learning,
    checkpoints,
    cluster,
    panels,
    inspection,
    scrollContainerRef,
    getPrintedPageLabel,
    cropState,
    regionTool,
    onOpenReflectiveDialogue,
    navigation,
    togglePin,
    pinned,
  } = controller;
  const tracks: ClusterTracks =
    useContext(ClusterTrackContext) ?? cluster.tracks;
  const beatStart = tracks.beat?.startPhysicalPage;
  const edgeChapter = beatStart
    ? (chapters.find((chapter) => chapter.id === beat?.chapterId) ??
      chapters.find(
        (chapter) =>
          chapter.startPhysicalPage <= beatStart &&
          chapter.endPhysicalPage >= beatStart,
      ))
    : controller.session.chapter;
  const hideCues =
    panels.chaptersOpen ||
    annotations.pendingDeleteNote !== null ||
    annotations.rebindingNoteId !== null;
  const chapterQuestionsValue = useMemo(
    () => ({
      readingMode: bookMeta?.readingMode ?? 'cognitive',
      notes: readerDocument.notes,
      isOffline: offlineMode,
    }),
    [bookMeta?.readingMode, offlineMode, readerDocument.notes],
  );
  const { isMobileLayout } = useResponsiveLayout();
  const hud = isMobileLayout ? (
    <MobileReaderHud controller={controller} />
  ) : (
    <ReaderZenHud
      bookId={bookId}
      bookTitle={bookMeta?.title ?? '阅读工作台'}
      currentPhysicalPage={currentPage}
      currentPrintedPage={getPrintedPageLabel(currentPage)}
      pageOffset={bookMeta?.pageOffset ?? null}
      cropEnabled={cropState.cropEnabled}
      cropBusy={cropState.cropBusy}
      totalPages={totalPages}
      zoom={zoom}
      pinned={pinned}
      chaptersOpen={panels.chaptersOpen}
      sidebarOpen={panels.sidebarOpen}
      noteCount={
        offlineMode
          ? readerDocument.cachedNotes.length
          : readerDocument.notes.length
      }
      isOffline={offlineMode}
      readingMode={bookMeta?.readingMode ?? 'cognitive'}
      onTogglePin={togglePin}
      onToggleChapters={panels.toggleChapters}
      onToggleSidebar={panels.toggleSidebar}
      onPrevPage={() => viewport.jumpToPhysicalPage(currentPage - 1)}
      onNextPage={() => viewport.jumpToPhysicalPage(currentPage + 1)}
      onJumpByInput={navigation.handleJumpByInput}
      onChangeZoom={viewport.changeZoom}
      renderModeToggle={
        !offlineMode &&
        bookMeta &&
        bookMeta.fileFormat !== 'epub' && (
          <RenderModeToggle controller={controller} />
        )
      }
      onToggleCrop={controller.reflow ? undefined : cropState.toggleCrop}
      selecting={!!regionTool}
      onToggleRegion={controller.reflow ? undefined : controller.toggleRegion}
      onSavePageOffset={offlineMode ? undefined : cropState.savePageOffset}
    />
  );
  return (
    <div
      data-reader-workbench-pane="true"
      data-dialogue-reader={dialogue || undefined}
      data-beat-fading={tracks.fading || undefined}
      data-pinned={pinned ? 'true' : 'false'}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div
        className="qiandu-zen-workbench relative min-h-0 flex-1 overflow-x-auto overflow-y-auto bg-[var(--qiandu-canvas)] text-[var(--qiandu-ink)]"
        data-rebind-mode={
          annotations.rebindingNoteId !== null ? 'true' : 'false'
        }
        ref={scrollContainerRef}
      >
        <ReaderCueOverlays
          hidden={hideCues || dialogue}
          sidebarOpen={panels.sidebarOpen}
          learning={learning}
          showPreReading={
            cluster.reason === null &&
            !checkpoints.loading &&
            !checkpoints.failure
          }
          readyController={checkpoints}
          showReadyCue={!cluster.reason && !checkpoints.loading}
          openCompanion={cluster.openCompanion}
          rebinding={annotations.rebindingNoteId !== null}
          onCancelRebind={annotations.cancelRebind}
        />
        {bookMeta && (
          <ReflectiveEntryCard
            key={bookId}
            bookId={bookId}
            readingMode={bookMeta.readingMode}
            offline={offlineMode}
            {...viewport.entryCard}
            authorized={bookMeta.allowOutboundContent}
          />
        )}
        {loading ? (
          <ReaderLoadingState />
        ) : readerDocument.errorMessage && !bookMeta ? (
          <ReaderErrorFallback
            message={readerDocument.errorMessage}
            onRetry={readerDocument.retryOnline}
          />
        ) : offlineMode && controller.reflow ? (
          <ReaderReflowPane
            key={'offline-reflow-' + bookId}
            controller={controller}
          />
        ) : offlineMode ? (
          <OfflineTextPageView
            bookTitle={bookMeta?.title ?? '离线书籍'}
            physicalPage={currentPage}
            totalPages={totalPages}
            zoom={zoom}
            lookup={readerDocument.offlineLookup}
            visitedPages={visitedOfflinePages}
            onSelectPage={viewport.jumpToPhysicalPage}
            onRetryOnline={readerDocument.retryOnline}
          />
        ) : controller.reflow ? (
          <ReaderReflowPane key={'reflow-' + bookId} controller={controller} />
        ) : (
          <ChapterQuestionsContext.Provider value={chapterQuestionsValue}>
            <ReaderPdfPages
              capability={capabilities?.features.prep}
              chapters={chapters}
              currentPage={currentPage}
              totalPages={totalPages}
              containerWidth={viewport.containerWidth}
              viewportWidth={viewport.viewportWidth}
              pdfDocument={readerDocument.pdfDocument}
              nativeLayerByPhysical={nativeLayerByPhysical}
              ocrLayerByPhysical={ocrLayerByPhysical}
              measuredRatios={annotations.measuredRatios}
              getPrintedPageLabel={getPrintedPageLabel}
              zoom={zoom}
              layersLoaded={layersLoaded}
              notesByPhysicalPage={annotations.notesByPhysicalPage}
              activeNoteId={annotations.activeNoteId}
              rebindingNoteId={annotations.rebindingNoteId}
              handleMeasuredAspectRatio={annotations.handleMeasuredAspectRatio}
              handleSelectNoteFromPage={annotations.handleSelectNoteFromPage}
              handleCreateChapterThought={
                annotations.handleCreateChapterThought
              }
              bookId={bookId}
              readingMode={bookMeta?.readingMode ?? 'cognitive'}
              onOpenReflectiveDialogue={onOpenReflectiveDialogue}
              postReading={cluster.tracks.postReading}
              cropMargins={bookMeta?.cropMargins ?? null}
              regionTool={regionTool}
              cropEnabled={cropState.cropEnabled}
            />
          </ChapterQuestionsContext.Provider>
        )}
        <ReaderFloatingModals controller={controller} />
      </div>
      {edgeChapter && (!dialogue || isMobileLayout) && (
        <NarrowClusterEdgeBar
          tracks={tracks}
          chapter={edgeChapter}
          currentPage={currentPage}
          pageLength={(anchor) =>
            (anchor.layerType === 'native'
              ? nativeLayerByPhysical
              : ocrLayerByPhysical
            ).get(anchor.physicalPage)?.canonicalText.length ?? 0
          }
        />
      )}
      {beat && (
        <ActiveBeatEndCue
          key={[
            beat.threadId,
            beat.span.clusterId,
            beat.span.unitId,
            beat.span.beatIndex,
          ].join(':')}
          beat={beat}
          currentPage={currentPage}
          container={scrollContainerRef}
          hidden={hideCues}
        />
      )}
      {inspection.origin && (
        <BackJumpPill
          physicalPage={inspection.origin.physicalPage}
          // prettier-ignore
          onReturn={() => { const origin = inspection.origin; if (origin) viewport.jumpToPhysicalPage(origin.physicalPage, true, origin.scrollRatio); }}
        />
      )}
      <div className="pointer-events-none absolute inset-0 z-20">{hud}</div>
      {(cropState.cropError ?? cropState.offsetError) && (
        <p
          role="alert"
          className="absolute top-14 left-1/2 z-30 -translate-x-1/2 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-3 py-1.5 text-xs text-[var(--qiandu-warn-text)] shadow"
        >
          {cropState.cropError ?? cropState.offsetError}
        </p>
      )}
    </div>
  );
}
