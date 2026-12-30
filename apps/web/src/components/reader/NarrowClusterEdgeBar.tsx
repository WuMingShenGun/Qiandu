import type { BookChapterSummary, QuoteAnchor } from '@qiandu/shared';
import {
  clusterTrackAriaLabel,
  clusterTrackTitle,
} from './cluster-track-copy.ts';
import { activeBeatLabel } from './companion/active-beat.ts';
import { chapterEdgeGeometry } from './cluster-track-geometry.ts';
import type { ClusterTracks } from './OuterClusterTrack.tsx';

export function NarrowClusterEdgeBar({
  tracks,
  chapter,
  currentPage,
  pageLength,
}: {
  tracks: ClusterTracks;
  chapter: BookChapterSummary;
  currentPage: number;
  pageLength: (anchor: QuoteAnchor) => number;
}) {
  const { segments, triangle } = chapterEdgeGeometry(
    tracks.ranges,
    chapter,
    currentPage,
    tracks.beat ? () => 0 : pageLength,
  );
  if (!segments.length) return null;
  if (tracks.beat) {
    const segment = segments[0]!;
    const label = activeBeatLabel(tracks.beat);
    return (
      <nav
        aria-label="本段阅读进度"
        className="absolute right-0 top-[12%] h-[76%] w-[4px] z-20 bg-[var(--qiandu-border)]"
      >
        <button
          type="button"
          aria-label={label + '，跳转起点'}
          disabled={tracks.fading}
          onClick={() => tracks.select(segment)}
          className="absolute right-0 w-6"
          style={{
            top: segment.topFraction * 100 + '%',
            height: (segment.bottomFraction - segment.topFraction) * 100 + '%',
          }}
        >
          <span
            data-active-beat-edge="true"
            className="absolute inset-y-0 right-0 w-[4px] rounded-full bg-[var(--qiandu-accent)]"
          />
        </button>
        <span
          aria-hidden
          className="absolute right-1 -translate-y-1/2 border-y-[5px] border-l-[6px] border-y-transparent border-l-[var(--qiandu-accent)]"
          style={{ top: triangle * 100 + '%' }}
        />
      </nav>
    );
  }
  return (
    <nav
      aria-label="本章论点进度"
      className="fixed right-0 top-[12dvh] z-20 h-[76dvh] w-[4px] bg-[var(--qiandu-border)] md:hidden"
    >
      {segments.map((segment) => (
        <button
          key={segment.questionId}
          type="button"
          data-cluster-edge={segment.questionId}
          data-cluster-number={segment.clusterNumber}
          title={clusterTrackTitle(segment.clusterNumber)}
          aria-label={clusterTrackAriaLabel(segment.clusterNumber)}
          onClick={() => tracks.select(segment)}
          style={{
            top: `${100 * segment.topFraction}%`,
            height: `${100 * (segment.bottomFraction - segment.topFraction)}%`,
          }}
          className="absolute right-0 flex min-h-1 w-5 justify-end pb-px"
        >
          <span
            className={`w-[4px] rounded-full ${segment.isCurrentActive ? 'bg-[var(--qiandu-accent)]' : 'bg-[var(--qiandu-sage)]/75'}`}
          />
          <span
            data-cluster-badge={segment.clusterNumber}
            className="pointer-events-none absolute right-2 top-0 inline-flex -translate-y-1/2 items-center whitespace-nowrap rounded-full border border-[var(--qiandu-accent)] bg-[var(--qiandu-tint)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--qiandu-accent)] shadow-sm"
          >
            论点 {segment.clusterNumber}
          </span>
        </button>
      ))}
      <span
        aria-hidden
        className="pointer-events-none absolute right-1 -translate-y-1/2 border-y-[5px] border-l-[6px] border-y-transparent border-l-[var(--qiandu-accent)]"
        style={{ top: `${triangle * 100}%` }}
      />
    </nav>
  );
}
