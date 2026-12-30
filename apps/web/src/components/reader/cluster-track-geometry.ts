import type { BookChapterSummary, QuoteAnchor } from '@qiandu/shared';

export interface ClusterRange {
  questionId: string;
  clusterNumber: number;
  start: QuoteAnchor;
  end: QuoteAnchor;
  isCurrentActive: boolean;
}

const clamp = (value: number) => Math.min(0.96, Math.max(0.04, value));

export function pageSpan(
  range: ClusterRange,
  page: number,
  line: (anchor: QuoteAnchor, edge: 'top' | 'bottom') => number | undefined,
) {
  const { start, end } = range;
  if (page < start.physicalPage || page > end.physicalPage) return null;
  const startsOnPage = start.physicalPage === page;
  const continuesToNextPage = end.physicalPage > page;
  const first = startsOnPage ? line(start, 'top') : undefined;
  const last = continuesToNextPage ? undefined : line(end, 'bottom');
  const topFraction = Math.min(
    0.95,
    clamp(first !== undefined && Number.isFinite(first) ? first : 0.04),
  );
  return {
    ...range,
    topFraction,
    bottomFraction: Math.max(
      topFraction + 0.01,
      clamp(last !== undefined && Number.isFinite(last) ? last : 0.96),
    ),
    startsOnPage,
    continuesFromPrevPage: !startsOnPage,
    continuesToNextPage,
  };
}

export function chapterEdgeGeometry(
  ranges: readonly ClusterRange[],
  chapter: Pick<BookChapterSummary, 'startPhysicalPage' | 'endPhysicalPage'>,
  currentPage: number,
  pageLength: (anchor: QuoteAnchor) => number,
) {
  const first = chapter.startPhysicalPage;
  const count = Math.max(1, chapter.endPhysicalPage - first + 1);
  function position(page: number, fraction: number) {
    return Math.max(0, Math.min(1, (page - first + fraction) / count));
  }
  const segments = ranges.flatMap((range) => {
    const { start, end } = range;
    const startLength = pageLength(start);
    const endLength = pageLength(end);
    const topFraction = position(
      start.physicalPage,
      startLength ? clamp(start.startOffset / startLength) : 0,
    );
    const bottomFraction = position(
      end.physicalPage,
      endLength ? clamp(end.endOffset / endLength) : 1,
    );
    if (bottomFraction <= topFraction) return [];
    return [{ ...range, topFraction, bottomFraction }];
  });
  return { segments, triangle: position(currentPage, 0.5) };
}
