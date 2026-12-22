import type {
  BookChapterSummary,
  CheckpointItemView,
  QuoteAnchor,
} from '@qiandu/shared';
import type {
  CompanionClusterView,
  SidebarTab,
} from './checkpoint-ui-state.ts';

type Cluster = Pick<
  CheckpointItemView,
  'questionId' | 'startAnchor' | 'endAnchor' | 'unitIds'
>;
export interface ClusterRange {
  questionId: string;
  clusterNumber: number;
  start: QuoteAnchor;
  end: QuoteAnchor;
  isCurrentActive: boolean;
}
interface ValidClusterRange extends ClusterRange {
  unitIds: readonly string[];
}

function validClusterRanges(
  checkpoints: readonly Cluster[],
): ValidClusterRange[] {
  return checkpoints.flatMap((item, index) => {
    const start = item.startAnchor;
    const end = item.endAnchor ?? start;
    if (!start || !end || end.physicalPage < start.physicalPage) return [];
    return [
      {
        questionId: item.questionId,
        clusterNumber: index + 1,
        start,
        end,
        unitIds: item.unitIds,
        isCurrentActive: true,
      },
    ];
  });
}

function toRange(range: ValidClusterRange): ClusterRange {
  return {
    questionId: range.questionId,
    clusterNumber: range.clusterNumber,
    start: range.start,
    end: range.end,
    isCurrentActive: range.isCurrentActive,
  };
}

export function focusedClusterRanges({
  checkpoints,
  currentPage,
  currentUnitId,
  selectedQuestionId,
  sidebarOpen,
  activeTab,
  companionView,
  blocked,
}: {
  checkpoints: readonly Cluster[];
  currentPage: number;
  currentUnitId: string | null;
  selectedQuestionId: string | null;
  sidebarOpen: boolean;
  activeTab: SidebarTab;
  companionView: CompanionClusterView;
  blocked: boolean;
}): readonly ClusterRange[] {
  if (blocked) return [];
  const ranges = validClusterRanges(checkpoints);
  if (sidebarOpen) {
    if (
      activeTab !== 'companion' ||
      companionView !== 'checkpoint' ||
      !selectedQuestionId
    )
      return [];
    const selected = ranges.find(
      (range) => range.questionId === selectedQuestionId,
    );
    return selected ? [toRange(selected)] : [];
  }
  const onPage = ranges.filter(
    (range) =>
      range.start.physicalPage <= currentPage &&
      range.end.physicalPage >= currentPage,
  );
  const active =
    onPage.find(
      (range) => currentUnitId && range.unitIds.includes(currentUnitId),
    ) ?? onPage[0];
  return active ? [toRange(active)] : [];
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
