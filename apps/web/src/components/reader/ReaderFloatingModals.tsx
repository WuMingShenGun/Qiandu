import { extendSentenceSelection } from './mobile/MobileActionDock.tsx';
import { NoteDeleteDialog } from './NoteDeleteDialog.tsx';
import { ReaderChapterDrawer } from './ReaderChapterDrawer.tsx';
import { ReaderSelectionToolbar } from './ReaderSelectionToolbar.tsx';
import { ReaderToastBar } from './ReaderToastBar.tsx';
import {
  canAskCompanionFromSelection,
  useCompanionInterjectionBridge,
} from './companion/companion-interjection-bridge.tsx';
import { useReaderWorkbenchController } from './useReaderWorkbenchController.ts';
type Controller = ReturnType<typeof useReaderWorkbenchController>;

export function ReaderFloatingModals({
  controller,
}: {
  readonly controller: Controller;
}) {
  const {
    bookId,
    capabilities,
    offlineMode,
    chapters,
    bookMeta,
    panels,
    currentPage,
    totalPages,
    annotations,
    readingMode,
  } = controller;
  const bridge = useCompanionInterjectionBridge();
  const canAskCompanion = canAskCompanionFromSelection({
    readingMode,
    sidebarOpen: panels.sidebarOpen,
    activeTab: controller.effectiveTab,
    mode: bridge.mode,
  });
  return (
    <>
      <ReaderSelectionToolbar
        bookId={bookId}
        capability={capabilities?.features.prep}
        selection={annotations.activeSelection}
        isOffline={offlineMode}
        isRebinding={annotations.rebindingNoteId !== null}
        busy={annotations.busyAction}
        askCompanionBusy={bridge.busy}
        onHighlight={annotations.handleHighlight}
        onAnnotate={annotations.handleAnnotate}
        onCopy={annotations.handleCopy}
        onAskCompanion={
          canAskCompanion
            ? (payload) => {
                return bridge.ask(payload);
              }
            : undefined
        }
        onExtend={
          controller.reflow
            ? () => {
                if (extendSentenceSelection())
                  annotations.captureCurrentSelection();
                else annotations.showToast('当前没有可扩选的下一句');
              }
            : undefined
        }
        onConfirmRebind={annotations.handleConfirmRebind}
        onCancelRebind={annotations.cancelRebind}
      />
      <ReaderChapterDrawer
        open={panels.chaptersOpen}
        onOpenChange={panels.setChaptersOpen}
        bookTitle={bookMeta?.title ?? ''}
        readingMode={readingMode}
        allowOutboundContent={bookMeta?.allowOutboundContent ?? false}
        chapters={chapters}
        activeChapterId={controller.session.chapter?.id ?? null}
        currentPhysicalPage={currentPage}
        totalPages={totalPages}
        onSelectPhysicalPage={controller.viewport.jumpToPhysicalPage}
      />
      <NoteDeleteDialog
        note={annotations.pendingDeleteNote}
        busy={annotations.busyAction}
        onCancel={annotations.cancelDeleteNote}
        onConfirm={annotations.confirmDeleteNote}
      />
      <ReaderToastBar
        toast={annotations.toast}
        busyUndo={annotations.busyAction}
        onUndoDelete={annotations.handleUndoDelete}
        onDismiss={annotations.dismissToast}
      />
    </>
  );
}
