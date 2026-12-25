import { useMemo, useCallback } from 'react';
import type { ChapterCheckpoints } from './useChapterCheckpoints.ts';
import {
  focusedClusterRanges,
  type ClusterRange,
} from './cluster-track-geometry.ts';
import {
  companionViewState,
  tabForSource,
  type SidebarTab,
} from './checkpoint-ui-state.ts';
export function useClusterNavigation({
  checkpoints,
  currentPage,
  unitId,
  rebindingNoteId,
  sidebarOpen,
  activeTab,
  chapterId,
  session,
  postMode,
  setActiveTab,
  setChaptersOpen,
  setSidebarOpen,
  chapters,
  jumpToPhysicalPage,
}: {
  checkpoints: ChapterCheckpoints;
  currentPage: number;
  unitId: string | null;
  rebindingNoteId: string | null;
  sidebarOpen: boolean;
  activeTab: SidebarTab;
  chapterId: string | null;
  session: { chapterId: string | null; stage: string } | null;
  postMode: boolean;
  setActiveTab: (tab: SidebarTab) => void;
  setChaptersOpen: (open: boolean) => void;
  setSidebarOpen: (open: boolean) => void;
  chapters: readonly { id: string; endPhysicalPage: number }[];
  jumpToPhysicalPage: (page: number) => void;
}) {
  const { bookId, items, select, selected, reason, setPostView, enabled } =
    checkpoints;
  const companionView = companionViewState({
    chapterId,
    selected: !!selected,
    postView: checkpoints.postView,
    sessionChapterId: session?.chapterId,
    sessionStage: session?.stage,
    hasPostMode: postMode,
  }).view;
  const openCompanion = useCallback(
    (id: string | null, source: 'cue' | 'outer' = 'cue') => {
      setActiveTab(tabForSource(source));
      select(id);
      setChaptersOpen(false);
      setSidebarOpen(true);
    },
    [select, setActiveTab, setChaptersOpen, setSidebarOpen],
  );
  const tracks = useMemo(
    () => ({
      ranges: focusedClusterRanges({
        checkpoints: items,
        currentPage,
        currentUnitId: unitId,
        selectedQuestionId: selected?.questionId ?? null,
        sidebarOpen,
        activeTab,
        companionView,
        blocked: !!reason || !!rebindingNoteId,
      }),
      select: (range: ClusterRange) => {
        openCompanion(range.questionId, 'outer');
      },
      postReading: enabled
        ? {
            bookId,
            open: (chapterId: string) => {
              const chapter = chapters.find((item) => item.id === chapterId);
              if (chapter) jumpToPhysicalPage(chapter.endPhysicalPage);
              setActiveTab(tabForSource('cue'));
              select(null, { persist: false });
              setChaptersOpen(false);
              setSidebarOpen(true);
              setPostView({ chapterId, stage: 'post_reading' });
            },
          }
        : undefined,
    }),
    [
      items,
      currentPage,
      unitId,
      selected,
      sidebarOpen,
      activeTab,
      companionView,
      openCompanion,
      reason,
      rebindingNoteId,
      chapters,
      jumpToPhysicalPage,
      setPostView,
      setActiveTab,
      select,
      setChaptersOpen,
      setSidebarOpen,
      bookId,
      enabled,
    ],
  );
  return { tracks, openCompanion, reason };
}
