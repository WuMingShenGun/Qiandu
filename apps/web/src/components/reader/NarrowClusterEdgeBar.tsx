import type { BookChapterSummary } from '@qiandu/shared';
import { activeBeatLabel } from './companion/active-beat.ts';
import { chapterEdgeGeometry } from './cluster-track-geometry.ts';
import type { ClusterTracks } from './OuterClusterTrack.tsx';

export function NarrowClusterEdgeBar({
  tracks,
  chapter,
  currentPage,
}: {
  tracks: ClusterTracks;
  chapter: BookChapterSummary;
  currentPage: number;
}) {
  if (!tracks.beat) return null;
  const { segments, triangle } = chapterEdgeGeometry(
    tracks.ranges,
    chapter,
    currentPage,
    () => 0,
  );
  const segment = segments[0];
  if (!segment) return null;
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
