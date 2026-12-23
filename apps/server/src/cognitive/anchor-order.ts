import type { QuoteAnchor } from '@qiandu/shared';

type AnchorPosition = Pick<
  QuoteAnchor,
  'physicalPage' | 'startOffset' | 'endOffset'
>;

export function compareAnchorStart(
  left: AnchorPosition,
  right: AnchorPosition,
): number {
  return (
    left.physicalPage - right.physicalPage ||
    left.startOffset - right.startOffset
  );
}

export function compareAnchorEnd(
  left: AnchorPosition,
  right: AnchorPosition,
): number {
  return (
    left.physicalPage - right.physicalPage || left.endOffset - right.endOffset
  );
}

function anchorBounds(anchors: readonly AnchorPosition[]): {
  start: AnchorPosition;
  end: AnchorPosition;
} | null {
  if (!anchors.length) return null;
  let start = anchors[0]!;
  let end = anchors[0]!;
  for (let index = 1; index < anchors.length; index++) {
    const anchor = anchors[index]!;
    if (compareAnchorStart(anchor, start) < 0) start = anchor;
    if (compareAnchorEnd(anchor, end) > 0) end = anchor;
  }
  return { start, end };
}

export function compareClustersByBookOrder(
  left: {
    readonly anchors: readonly AnchorPosition[];
    readonly importance?: number;
    readonly seq?: number;
    readonly id?: string;
  },
  right: {
    readonly anchors: readonly AnchorPosition[];
    readonly importance?: number;
    readonly seq?: number;
    readonly id?: string;
  },
): number {
  const leftBounds = anchorBounds(left.anchors);
  const rightBounds = anchorBounds(right.anchors);
  if (leftBounds && rightBounds) {
    const diff =
      compareAnchorStart(leftBounds.start, rightBounds.start) ||
      compareAnchorEnd(leftBounds.end, rightBounds.end) ||
      (right.importance ?? 0) - (left.importance ?? 0);
    if (diff !== 0) return diff;
  } else if (leftBounds) {
    return -1;
  } else if (rightBounds) {
    return 1;
  }
  return (
    (left.seq ?? Infinity) - (right.seq ?? Infinity) ||
    (left.id ?? '').localeCompare(right.id ?? '')
  );
}
