import type { useReaderViewportSync } from './useReaderViewportSync.ts';
import type { RefObject } from 'react';
import type {
  BookChapterSummary,
  BookPageLayer,
  NoteRecord,
} from '@qiandu/shared';
import type { BookReadRange } from '../../lib/hash-route.ts';
import { useReaderNotesController } from './useReaderNotesController.ts';
import {
  useReaderNoteLayout,
  useReaderNoteUrlJump,
} from './useReaderNoteUrlJump.ts';

type Layers = {
  readonly nativeLayerByPhysical: ReadonlyMap<number, BookPageLayer>;
  readonly ocrLayerByPhysical: ReadonlyMap<number, BookPageLayer>;
  readonly totalPages: number;
};

export function useReaderWorkbenchNotes({
  bookId,
  refreshNoteAi,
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
  inspecting,
  jumpToPhysicalPage,
}: {
  readonly bookId: string;
  readonly refreshNoteAi: boolean;
  readonly offlineMode: boolean;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly layers: Layers;
  readonly chapters: readonly BookChapterSummary[];
  readonly getPrintedPageLabel: (physicalPage: number) => string;
  readonly setNotes: (
    updater:
      | readonly NoteRecord[]
      | ((prev: readonly NoteRecord[]) => readonly NoteRecord[]),
  ) => void;
  readonly openSidebar: () => void;
  readonly closeSidebarDirect: () => void;
  readonly closeChapters: () => void;
  readonly notes: readonly NoteRecord[];
  readonly layersLoaded: boolean;
  readonly loading: boolean;
  readonly liveNotesLoaded: boolean;
  readonly requestedPage?: number | null;
  readonly requestedNoteId?: string | null;
  readonly inspecting: boolean;
  readonly requestedRange?: BookReadRange | null;
  readonly jumpToPhysicalPage: ReturnType<
    typeof useReaderViewportSync
  >['jumpToPhysicalPage'];
}) {
  const {
    captureCurrentSelection,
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
    createRegionNote,
    handleUndoDelete,
    handleSelectNoteFromPage,
    showToast,
  } = useReaderNotesController({
    bookId,
    refreshNoteAi,
    offlineMode,
    scrollContainerRef,
    nativeLayerByPhysical: layers.nativeLayerByPhysical,
    ocrLayerByPhysical: layers.ocrLayerByPhysical,
    chapters,
    getPrintedPageLabel,
    setNotes,
    onOpenSidebar: openSidebar,
    onCloseSidebar: closeSidebarDirect,
    onCloseChapters: closeChapters,
  });
  const {
    notesByPhysicalPage,
    clientNeedsReanchorIds,
    measuredRatios,
    handleMeasuredAspectRatio,
  } = useReaderNoteLayout(notes, layers, layersLoaded);
  const invalidNoteJump = Boolean(
    requestedNoteId && (!requestedPage || requestedPage > layers.totalPages),
  );
  const failedTargetId = useReaderNoteUrlJump({
    bookId,
    page: requestedPage,
    noteId: requestedNoteId,
    range: requestedRange,
    loaded:
      (inspecting || invalidNoteJump) &&
      !loading &&
      !offlineMode &&
      layersLoaded &&
      (!requestedNoteId || liveNotesLoaded),
    layers,
    container: scrollContainerRef,
    notes,
    chapters,
    jump: jumpToPhysicalPage,
    select: handleSelectNoteFromPage,
    message: showToast,
  });
  return {
    showToast,
    captureCurrentSelection,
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
    createRegionNote,
    handleUndoDelete,
    handleSelectNoteFromPage,
    notesByPhysicalPage,
    clientNeedsReanchorIds,
    measuredRatios,
    handleMeasuredAspectRatio,
    failedTargetId,
  };
}
