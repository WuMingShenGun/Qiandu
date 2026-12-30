import { useEffect, useMemo, useState } from 'react';
import type { CompanionActiveBeatSpan, QuoteAnchor } from '@qiandu/shared';
import type { ClusterTracks } from '../OuterClusterTrack.tsx';

export interface ActiveReadingBeat {
  span: CompanionActiveBeatSpan;
  threadId: string;
  chapterId: string | null;
  onMarkActiveBeatReadDone?: () => void;
}

export function activeBeatLabel(span: CompanionActiveBeatSpan) {
  const prefix =
    span.clusterIndex === null ? '' : `论点 ${span.clusterIndex} · `;
  return `${prefix}第 ${span.beatIndex}/${span.beatTotal} 段`;
}

export function useBeatTracks(
  beat: ActiveReadingBeat | null,
  jump: (anchor: QuoteAnchor) => void,
): ClusterTracks {
  const active = beat?.span;
  const [previous, setPrevious] = useState(active);
  if (active && active !== previous) setPrevious(active);
  useEffect(() => {
    if (active || !previous) return;
    const timer = window.setTimeout(() => setPrevious(undefined), 200);
    return () => window.clearTimeout(timer);
  }, [active, previous]);
  const span = active ?? previous;
  const ranges = useMemo(
    () =>
      span
        ? [
            {
              questionId:
                span.unitId ?? span.clusterId ?? String(span.beatIndex),
              clusterNumber: span.clusterIndex ?? 0,
              start: span.startAnchor,
              end: span.endAnchor,
              isCurrentActive: true,
            },
          ]
        : [],
    [span],
  );
  return useMemo(
    () => ({
      beat: span,
      fading: !!span && !active,
      ranges,
      select: () => {
        if (active) jump(active.startAnchor);
      },
    }),
    [active, jump, ranges, span],
  );
}
