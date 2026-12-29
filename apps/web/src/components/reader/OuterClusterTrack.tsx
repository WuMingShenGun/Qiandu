import {
  createContext,
  useContext,
  useEffect,
  useState,
  type RefObject,
} from 'react';
import {
  canonicalizeAnchorText,
  relocateQuoteAnchor,
  type BookPageLayer,
  type CompanionActiveBeatSpan,
  type QuoteAnchor,
} from '@qiandu/shared';
import {
  clusterTrackAriaLabel,
  clusterTrackTitle,
} from './cluster-track-copy.ts';
import { pageSpan, type ClusterRange } from './cluster-track-geometry.ts';
import { createPortal } from 'react-dom';
import { ActiveBeatTrack } from './companion/ActiveBeatTrack.tsx';
import {
  computeNoteHighlightRects,
  type StageHighlightRect,
} from './reader-highlight-rects.ts';

interface AnchorBounds {
  top: number;
  bottom: number;
  first: StageHighlightRect;
  last: StageHighlightRect;
}

export interface ClusterTracks {
  beat?: CompanionActiveBeatSpan;
  fading?: boolean;
  ranges: readonly ClusterRange[];
  select: (range: ClusterRange) => void;
}
export const ClusterTrackContext = createContext<ClusterTracks | null>(null);

export function OuterClusterTrack({
  page,
  stageRef,
  nativeLayer,
  ocrLayer,
  revision,
}: {
  page: number;
  stageRef: RefObject<HTMLDivElement | null>;
  nativeLayer?: BookPageLayer;
  ocrLayer?: BookPageLayer;
  revision: string;
}) {
  const tracks = useContext(ClusterTrackContext);
  const [measurement, setMeasurement] = useState<{
    stage: HTMLDivElement;
    lines: Map<QuoteAnchor, AnchorBounds>;
  }>();
  const lines = measurement?.lines;
  const ranges = tracks?.ranges;
  useEffect(() => {
    const stageEl = stageRef.current;
    if (
      !stageEl ||
      !ranges?.some(
        (range) =>
          range.start.physicalPage === page || range.end.physicalPage === page,
      )
    )
      return;
    const measure = () => {
      const measured = new Map<QuoteAnchor, AnchorBounds>();
      const crop = stageEl.closest('[data-crop-viewport]');
      const visibleHeight = crop?.clientHeight ?? stageEl.clientHeight;
      const offset = crop
        ? crop.getBoundingClientRect().top - stageEl.getBoundingClientRect().top
        : 0;
      const stageHeight = stageEl.clientHeight;
      for (const range of ranges) {
        for (const anchor of [range.start, range.end]) {
          if (anchor.physicalPage !== page) continue;
          const layer = anchor.layerType === 'native' ? nativeLayer : ocrLayer;
          if (!layer) continue;
          const canonicalText = canonicalizeAnchorText(layer.canonicalText);
          const relocation = relocateQuoteAnchor({
            anchor,
            pageCanonicalText: canonicalText,
            pageLayerType: anchor.layerType,
          });
          const rects = computeNoteHighlightRects({
            relocated: { note: { anchor }, canonicalText, relocation },
            stageEl,
            textLayerEl: stageEl.querySelector('.textLayer'),
            nativeLayer,
            ocrLayer,
            stageWidth: stageEl.clientWidth,
            stageHeight,
          });
          const last = rects.at(-1);
          if (rects[0] && last)
            measured.set(anchor, {
              first: rects[0],
              last,
              top: (rects[0].top - offset) / visibleHeight,
              bottom: (last.top + last.height - offset) / visibleHeight,
            });
        }
      }
      setMeasurement({ stage: stageEl, lines: measured });
    };
    let frame = requestAnimationFrame(measure);
    const layer = stageEl.querySelector('.textLayer');
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    if (layer) observer.observe(layer, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [page, ranges, nativeLayer, ocrLayer, revision, stageRef]);
  const spans =
    ranges?.flatMap(
      (range) =>
        pageSpan(range, page, (anchor, edge) => lines?.get(anchor)?.[edge]) ??
        [],
    ) ?? [];
  const span = spans[0];
  if (tracks?.beat && span) {
    return (
      <div
        data-margin-track="outer"
        aria-label="本段阅读范围"
        className="relative hidden w-14 md:block"
      >
        <ActiveBeatTrack
          span={tracks.beat}
          starts={span.startsOnPage}
          ends={!span.continuesToNextPage}
          disabled={tracks.fading}
          style={{
            top: span.topFraction * 100 + '%',
            height: (span.bottomFraction - span.topFraction) * 100 + '%',
          }}
          onJump={() => tracks.select(span)}
        />
        {measurement &&
          createPortal(
            (['start', 'end'] as const).map((edge) => {
              const rect =
                edge === 'start'
                  ? lines?.get(span.start)?.first
                  : lines?.get(span.end)?.last;
              return (
                rect && (
                  <span
                    key={edge}
                    aria-hidden
                    data-active-beat-highlight={edge}
                    style={rect}
                    className="pointer-events-none absolute z-[3] rounded-sm bg-[var(--qiandu-accent)]/20 border-[var(--qiandu-accent)] data-[active-beat-highlight=start]:border-l-[3px] data-[active-beat-highlight=end]:border-r-[3px]"
                  />
                )
              );
            }),
            measurement.stage,
          )}
      </div>
    );
  }
  return (
    <div
      data-margin-track="outer"
      aria-label="论点范围轨道"
      className={`relative hidden w-14 md:block ${spans.length ? 'pointer-events-auto' : 'pointer-events-none'}`}
    >
      {spans.map((span) => (
        <button
          key={span.questionId}
          type="button"
          data-cluster-bracket={span.questionId}
          data-cluster-number={span.clusterNumber}
          title={clusterTrackTitle(span.clusterNumber)}
          aria-label={clusterTrackAriaLabel(span.clusterNumber)}
          onClick={() => tracks?.select(span)}
          style={{
            top: `${100 * span.topFraction}%`,
            height: `${100 * (span.bottomFraction - span.topFraction)}%`,
          }}
          className="group absolute inset-x-0 text-[var(--qiandu-accent)] transition hover:text-[var(--qiandu-ink)]"
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 w-[3px] rounded-full bg-current"
          />
          {span.startsOnPage && (
            <span
              aria-label="本论点起点"
              className="pointer-events-none absolute left-0 top-0 h-[3px] w-3 bg-current"
            />
          )}
          {span.continuesFromPrevPage && (
            <span
              aria-label="接上页"
              className="pointer-events-none absolute left-0 top-0 size-2 -translate-x-[25%] -translate-y-1/2 rotate-45 border-l-2 border-t-2 border-current bg-[var(--qiandu-canvas)]"
            />
          )}
          {span.continuesToNextPage ? (
            <span
              aria-label="续下页"
              className="pointer-events-none absolute bottom-0 left-0 size-2 -translate-x-[25%] translate-y-1/2 rotate-45 border-b-2 border-r-2 border-current bg-[var(--qiandu-canvas)]"
            />
          ) : (
            <span
              aria-label="本论点终点"
              className="pointer-events-none absolute bottom-0 left-0 h-[3px] w-3 bg-current"
            />
          )}
          <span
            data-cluster-badge={span.clusterNumber}
            className="pointer-events-none absolute left-2.5 top-0 inline-flex -translate-y-1/2 items-center whitespace-nowrap rounded-full border border-[var(--qiandu-accent)] bg-[var(--qiandu-tint)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--qiandu-accent)] shadow-sm"
          >
            论点 {span.clusterNumber}
          </span>
        </button>
      ))}
    </div>
  );
}
