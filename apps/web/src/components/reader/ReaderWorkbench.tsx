import { useCallback, useState } from 'react';
import type { QuoteAnchor } from '@qiandu/shared';
import {
  useBeatTracks,
  type ActiveReadingBeat,
} from './companion/active-beat.ts';
import { ClusterTrackContext } from './OuterClusterTrack.tsx';
import { CompanionTabPanel } from './CompanionTabPanel.tsx';
import { companionQuietReason } from './companion/companion-ui-state.ts';
import { ReaderMainViewportPane } from './ReaderMainViewportPane.tsx';
import { ReaderSidebar } from './ReaderSidebar.tsx';
import { ReaderCanvas } from './ReaderStatusViews.tsx';
import { CompanionInterjectionBridge } from './companion/companion-interjection-bridge.tsx';
import { SharedDialoguePanel } from '../dialogue/SharedDialoguePanel.tsx';
import {
  useReaderWorkbenchController,
  type ReaderWorkbenchControllerProps,
} from './useReaderWorkbenchController.ts';

export function ReaderWorkbench(props: ReaderWorkbenchControllerProps) {
  const controller = useReaderWorkbenchController(props);
  const {
    bookId,
    bookMeta,
    capabilities,
    chapters,
    currentPage,
    notes,
    offlineMode,
    effectiveTab,
    refreshNotes,
    onOpenReflectiveDialogue,
    panels,
    inspection,
    navigation,
    viewport,
    loading,
  } = controller;
  const readingMode = bookMeta?.readingMode ?? 'cognitive';
  const dialogue = readingMode === 'cognitive' && !offlineMode;
  const companionReason = companionQuietReason(
    capabilities,
    bookMeta?.allowOutboundContent,
  );
  const [beat, setBeat] = useState<ActiveReadingBeat | null>(null);
  const { begin } = inspection;
  const { jumpToAnchor } = navigation;
  const jumpToBeat = useCallback(
    (anchor: QuoteAnchor) => {
      begin();
      jumpToAnchor(anchor, true);
    },
    [begin, jumpToAnchor],
  );
  const beatTracks = useBeatTracks(dialogue ? beat : null, jumpToBeat);
  return (
    <CompanionInterjectionBridge>
      <ReaderCanvas
        bookId={bookId}
        showNotice={
          !loading &&
          !offlineMode &&
          !!bookMeta &&
          controller.readerDocument.missingText
        }
      >
        <div className="flex min-h-0 min-w-0 flex-1 items-stretch overflow-x-clip max-md:flex-col">
          <ClusterTrackContext.Provider value={beatTracks}>
            <ReaderMainViewportPane
              controller={controller}
              dialogue={dialogue}
              beat={dialogue ? beat : null}
            />
          </ClusterTrackContext.Provider>
          <ReaderSidebar
            capability={capabilities?.features.prep}
            bookId={bookId}
            activeTab={effectiveTab}
            onChangeTab={panels.setActiveTab}
            shareViewport={dialogue && effectiveTab === 'companion'}
            cognitiveSection={
              <div className="contents">
                <CompanionTabPanel
                  bookId={bookId}
                  chapters={chapters}
                  viewportChapterId={controller.session.chapter?.id ?? null}
                  currentPhysicalPage={currentPage}
                  readingMode={readingMode}
                  isOffline={offlineMode}
                  quietReason={companionReason}
                  onJumpToAnchor={(anchor, firstLine) => {
                    inspection.begin();
                    if (!firstLine) panels.closeSidebarDirect();
                    navigation.jumpToAnchor(anchor, firstLine);
                  }}
                  onJumpToPage={viewport.jumpToPhysicalPage}
                  onActiveBeatChange={setBeat}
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
            open={panels.sidebarOpen}
            onClose={panels.closeSidebarDirect}
            disableEscapeClose={
              controller.annotations.pendingDeleteNote !== null ||
              controller.annotations.rebindingNoteId !== null
            }
            bookTitle={bookMeta?.title ?? ''}
            readingMode={readingMode}
            allowOutboundContent={bookMeta?.allowOutboundContent ?? false}
            chapters={chapters}
            currentChapter={controller.session.chapter}
            currentPhysicalPage={currentPage}
            currentPrintedPage={controller.getPrintedPageLabel(currentPage)}
            printedPages={navigation.printedPages}
            totalPages={controller.totalPages}
            isOffline={offlineMode}
            notes={notes}
            needsReanchorIds={
              controller.annotations.failedTargetId
                ? new Set([
                    ...controller.annotations.clientNeedsReanchorIds,
                    controller.annotations.failedTargetId,
                  ])
                : controller.annotations.clientNeedsReanchorIds
            }
            cachedNotes={controller.readerDocument.cachedNotes}
            activeNoteId={controller.annotations.activeNoteId}
            focusEditorNoteId={controller.annotations.focusEditorNoteId}
            rebindingNoteId={controller.annotations.rebindingNoteId}
            onClearFocusEditor={controller.annotations.clearFocusEditorRequest}
            onUpdateNote={controller.annotations.handleUpdateNote}
            onCreateChapterThought={
              controller.annotations.handleCreateChapterThought
            }
            onOpenReflectiveDialogue={onOpenReflectiveDialogue}
            onStartRebind={controller.annotations.startRebind}
            onRequestDeleteNote={controller.annotations.requestDeleteNote}
            onJumpToPage={viewport.jumpToPhysicalPage}
            onJumpToSource={
              controller.reflow
                ? (note) => {
                    if (note.anchor.kind === 'quote')
                      viewport.jumpToPhysicalPage(
                        note.anchor.physicalPage,
                        true,
                        0,
                        note.anchor,
                      );
                  }
                : undefined
            }
          />
        </div>
      </ReaderCanvas>
    </CompanionInterjectionBridge>
  );
}
