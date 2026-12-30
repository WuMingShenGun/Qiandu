import { ClusterReadyCue } from './ClusterReadyCue.tsx';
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
      {rebinding && <ReaderRebindBanner onCancel={onCancelRebind} />}
    </>
  );
}
