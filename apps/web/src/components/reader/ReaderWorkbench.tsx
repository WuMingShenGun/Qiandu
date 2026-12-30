import { useCallback, useState } from 'react';
import type { QuoteAnchor } from '@qiandu/shared';
import {
  useBeatTracks,
  type ActiveReadingBeat,
} from './companion/active-beat.ts';
import { ClusterTrackContext } from './OuterClusterTrack.tsx';
import { ChapterSyncBanner } from './ChapterSyncBanner.tsx';
import { CompanionTabPanel } from './CompanionTabPanel.tsx';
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
  const [companionMode, setCompanionMode] = useState<'legacy' | 'dialogue'>(
    'legacy',
  );
  const {
    bookId,
    bookMeta,
    capabilities,
    chapters,
    currentPage,
    notes,
    offlineMode,
    effectiveTab,
    lastContentChapterId,
    refreshNotes,
    onOpenReflectiveDialogue,
    panels,
    learning,
    checkpoints,
    post,
    banner,
    panelRef,
    session,
    annotations,
    inspection,
    navigation,
    viewport,
    cluster,
    loading,
  } = controller;
  const readingMode = bookMeta?.readingMode ?? 'cognitive';
  const dialogue =
    companionMode === 'dialogue' && readingMode === 'cognitive' && !offlineMode;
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
    <CompanionInterjectionBridge mode={companionMode}>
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
          <ClusterTrackContext.Provider
            value={dialogue ? beatTracks : cluster.tracks}
          >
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
            hasTodo={!dialogue && !cluster.reason && checkpoints.hasTodo}
            cognitiveSection={
              <div className="contents" ref={panelRef}>
                {companionMode === 'legacy' && (
                  <ChapterSyncBanner {...banner} />
                )}
                <CompanionTabPanel
                  controller={checkpoints}
                  post={post}
                  learning={learning}
                  readingMode={readingMode}
                  isOffline={offlineMode}
                  isLastContentChapter={
                    !!session.chapter &&
                    session.chapter.id === lastContentChapterId
                  }
                  onClose={panels.closeSidebarDirect}
                  onJump={(anchor, firstLine) => {
                    inspection.begin();
                    if (!firstLine) panels.closeSidebarDirect();
                    navigation.jumpToAnchor(anchor, firstLine);
                  }}
                  companionMode={companionMode}
                  onCompanionModeChange={setCompanionMode}
                  onActiveBeatChange={setBeat}
                  chapters={chapters}
                  viewportChapterId={session.chapter?.id ?? null}
                  currentPhysicalPage={currentPage}
                  onJumpToPage={viewport.jumpToPhysicalPage}
                  onJumpToAnchor={jumpToBeat}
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
              annotations.pendingDeleteNote !== null ||
              annotations.rebindingNoteId !== null
            }
            bookTitle={bookMeta?.title ?? ''}
            readingMode={readingMode}
            allowOutboundContent={bookMeta?.allowOutboundContent ?? false}
            chapters={chapters}
            currentChapter={session.chapter}
            currentPhysicalPage={currentPage}
            currentPrintedPage={controller.getPrintedPageLabel(currentPage)}
            printedPages={navigation.printedPages}
            totalPages={controller.totalPages}
            isOffline={offlineMode}
            notes={notes}
            needsReanchorIds={
              annotations.failedTargetId
                ? new Set([
                    ...annotations.clientNeedsReanchorIds,
                    annotations.failedTargetId,
                  ])
                : annotations.clientNeedsReanchorIds
            }
            cachedNotes={controller.readerDocument.cachedNotes}
            activeNoteId={annotations.activeNoteId}
            focusEditorNoteId={annotations.focusEditorNoteId}
            rebindingNoteId={annotations.rebindingNoteId}
            onClearFocusEditor={annotations.clearFocusEditorRequest}
            onUpdateNote={annotations.handleUpdateNote}
            onCreateChapterThought={annotations.handleCreateChapterThought}
            onOpenReflectiveDialogue={onOpenReflectiveDialogue}
            onStartRebind={annotations.startRebind}
            onRequestDeleteNote={annotations.requestDeleteNote}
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
