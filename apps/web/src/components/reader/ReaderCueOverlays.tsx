import type { BookChapterSummary, BookPageLayer } from '@qiandu/shared';
import { ClusterReadyCue } from './ClusterReadyCue.tsx';
import { NarrowClusterEdgeBar } from './NarrowClusterEdgeBar.tsx';
import type { ClusterTracks } from './OuterClusterTrack.tsx';
import { ReaderLearningCue } from './PreReadingPanel.tsx';
import { ReaderRebindBanner } from './ReaderStatusViews.tsx';
import type { ChapterCheckpoints } from './useChapterCheckpoints.ts';
import type { useCompanionLearning } from './useCognitiveSession.ts';

export function ReaderCueOverlays({
  hidden,
  sidebarOpen,
  learning,
  showPreReading,
  readyController,
  showReadyCue,
  openCompanion,
  activeChapter,
  tracks,
  currentPage,
  nativeLayerByPhysical,
  ocrLayerByPhysical,
  rebinding,
  onCancelRebind,
}: {
  readonly hidden: boolean;
  readonly sidebarOpen: boolean;
  readonly learning: ReturnType<typeof useCompanionLearning>;
  readonly showPreReading: boolean;
  readonly readyController: Pick<
    ChapterCheckpoints,
    'ready' | 'busy' | 'errors' | 'run'
  >;
  readonly showReadyCue: boolean;
  readonly openCompanion: (id: string | null, source?: 'cue' | 'outer') => void;
  readonly activeChapter: BookChapterSummary | null;
  readonly tracks: ClusterTracks;
  readonly currentPage: number;
  readonly nativeLayerByPhysical: ReadonlyMap<number, BookPageLayer>;
  readonly ocrLayerByPhysical: ReadonlyMap<number, BookPageLayer>;
  readonly rebinding: boolean;
  readonly onCancelRebind: () => void;
}) {
  return (
    <>
      {!hidden && (
        <>
          {!sidebarOpen && (
            <ReaderLearningCue
              learning={learning}
              showPreReading={showPreReading}
              open={() => openCompanion(null)}
            />
          )}
          {showReadyCue && (
            <ClusterReadyCue
              controller={readyController}
              open={openCompanion}
              sidebarOpen={sidebarOpen}
            />
          )}
        </>
      )}
      {activeChapter && (
        <NarrowClusterEdgeBar
          tracks={tracks}
          chapter={activeChapter}
          currentPage={currentPage}
          pageLength={(anchor) =>
            (anchor.layerType === 'native'
              ? nativeLayerByPhysical
              : ocrLayerByPhysical
            ).get(anchor.physicalPage)?.canonicalText.length ?? 0
          }
        />
      )}
      {rebinding && <ReaderRebindBanner onCancel={onCancelRebind} />}
    </>
  );
}
