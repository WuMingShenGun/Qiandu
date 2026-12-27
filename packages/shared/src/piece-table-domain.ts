import type {
  PageBlocksEntry,
  SemanticBlock,
  SpanPiece,
} from './library-contracts.ts';

interface RawPageSpan {
  readonly physicalPage: number;
  readonly rawStartOffset: number;
  readonly rawEndOffset: number;
}

interface LocatedRawAnchor {
  readonly ownerPage: number;
  readonly blockId: string;
  readonly renderedStart: number;
  readonly renderedEnd: number;
  readonly itemIndex?: number;
}

/**
 * Inverse-maps a half-open rendered offset range `[renderedStart, renderedEnd)`
 * within a block back to 1 or more raw `(physicalPage, rawStartOffset, rawEndOffset)`
 * intervals split cleanly at page boundaries.
 *
 * Contiguous overlaps on the same `physicalPage` (such as intra-paragraph line
 * wraps or English de-hyphenation) merge into one raw span on that page while
 * distinct physical pages always produce separate spans in reading order.
 */
export function mapRenderedRangeToRawPageSpans(
  pieces: readonly SpanPiece[],
  renderedStart: number,
  renderedEnd: number,
): readonly RawPageSpan[] {
  if (
    !Number.isFinite(renderedStart) ||
    !Number.isFinite(renderedEnd) ||
    renderedEnd <= renderedStart
  ) {
    return [];
  }

  const spans: Array<{
    physicalPage: number;
    rawStartOffset: number;
    rawEndOffset: number;
  }> = [];

  for (const piece of pieces) {
    const overlapStart = Math.max(renderedStart, piece.renderedStart);
    const overlapEnd = Math.min(renderedEnd, piece.renderedEnd);
    if (overlapEnd <= overlapStart) {
      continue;
    }

    const rawStartOffset =
      piece.rawStartOffset + (overlapStart - piece.renderedStart);
    const rawEndOffset =
      piece.rawStartOffset + (overlapEnd - piece.renderedStart);
    if (rawEndOffset <= rawStartOffset) {
      continue;
    }

    const prev = spans[spans.length - 1];
    if (
      prev !== undefined &&
      prev.physicalPage === piece.physicalPage &&
      rawStartOffset >= prev.rawEndOffset
    ) {
      prev.rawEndOffset = rawEndOffset;
    } else {
      spans.push({
        physicalPage: piece.physicalPage,
        rawStartOffset,
        rawEndOffset,
      });
    }
  }

  return spans;
}

function locateInPieces(
  pieces: readonly SpanPiece[],
  targetPage: number,
  rawStartOffset: number,
  rawEndOffset: number,
): { readonly renderedStart: number; readonly renderedEnd: number } | null {
  const safeStart = Math.max(0, rawStartOffset);
  const safeEnd = Math.max(safeStart, rawEndOffset);

  if (safeEnd === safeStart) {
    for (const piece of pieces) {
      if (piece.physicalPage !== targetPage) {
        continue;
      }
      if (
        safeStart >= piece.rawStartOffset &&
        safeStart <= piece.rawEndOffset
      ) {
        const rendered =
          piece.renderedStart + (safeStart - piece.rawStartOffset);
        return { renderedStart: rendered, renderedEnd: rendered };
      }
    }
    return null;
  }

  let firstRenderedStart: number | null = null;
  let lastRenderedEnd: number | null = null;

  for (const piece of pieces) {
    if (piece.physicalPage !== targetPage) {
      continue;
    }
    const overlapStart = Math.max(safeStart, piece.rawStartOffset);
    const overlapEnd = Math.min(safeEnd, piece.rawEndOffset);
    if (overlapEnd <= overlapStart) {
      continue;
    }
    const pieceRenderedStart =
      piece.renderedStart + (overlapStart - piece.rawStartOffset);
    const pieceRenderedEnd =
      piece.renderedStart + (overlapEnd - piece.rawStartOffset);
    if (firstRenderedStart === null) {
      firstRenderedStart = pieceRenderedStart;
    }
    lastRenderedEnd = pieceRenderedEnd;
  }

  if (firstRenderedStart === null || lastRenderedEnd === null) {
    return null;
  }
  return {
    renderedStart: firstRenderedStart,
    renderedEnd: lastRenderedEnd,
  };
}

function locateInBlock(
  ownerPage: number,
  block: SemanticBlock,
  targetPage: number,
  rawStartOffset: number,
  rawEndOffset: number,
): LocatedRawAnchor | null {
  if (block.kind === 'figure' || block.kind === 'divider') {
    return null;
  }
  if (block.kind === 'list') {
    for (let itemIndex = 0; itemIndex < block.items.length; itemIndex += 1) {
      const item = block.items[itemIndex]!;
      const range = locateInPieces(
        item.pieces,
        targetPage,
        rawStartOffset,
        rawEndOffset,
      );
      if (range !== null) {
        return {
          ownerPage,
          blockId: block.blockId,
          renderedStart: range.renderedStart,
          renderedEnd: range.renderedEnd,
          itemIndex,
        };
      }
    }
    return null;
  }

  const range = locateInPieces(
    block.pieces,
    targetPage,
    rawStartOffset,
    rawEndOffset,
  );
  if (range === null) {
    return null;
  }
  return {
    ownerPage,
    blockId: block.blockId,
    renderedStart: range.renderedStart,
    renderedEnd: range.renderedEnd,
  };
}

function locateInPageBlocks(
  entry: PageBlocksEntry,
  targetPage: number,
  rawStartOffset: number,
  rawEndOffset: number,
): LocatedRawAnchor | null {
  for (const block of entry.blocks) {
    const found = locateInBlock(
      entry.physicalPage,
      block,
      targetPage,
      rawStartOffset,
      rawEndOffset,
    );
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/**
 * Locates a raw `(targetPage, rawStartOffset, rawEndOffset)` anchor inside the
 * loaded `PageBlocksEntry[]` window, whether it remains on `targetPage` or was
 * stitched backward into `targetPage - 1` (or an even earlier page for multi-page
 * paragraphs where intermediate pages were 100% swallowed and have `blocks: []`).
 */
export function locateRawAnchorInBlocks(
  pages: readonly PageBlocksEntry[],
  targetPage: number,
  rawStartOffset: number,
  rawEndOffset: number,
): LocatedRawAnchor | null {
  const targetEntry = pages.find((page) => page.physicalPage === targetPage);
  const likelyStitched =
    targetEntry === undefined ||
    rawStartOffset < targetEntry.skippedHeadEndOffset;

  if (!likelyStitched && targetEntry !== undefined) {
    const direct = locateInPageBlocks(
      targetEntry,
      targetPage,
      rawStartOffset,
      rawEndOffset,
    );
    if (direct !== null) {
      return direct;
    }
  }

  const earlierPages = pages
    .filter((page) => page.physicalPage < targetPage)
    .sort((a, b) => b.physicalPage - a.physicalPage);

  // Prefer pages explicitly marked as stitching forward first.
  for (const entry of earlierPages) {
    if (!entry.hasStitchedNextPrefix) {
      continue;
    }
    const found = locateInPageBlocks(
      entry,
      targetPage,
      rawStartOffset,
      rawEndOffset,
    );
    if (found !== null) {
      return found;
    }
  }

  for (const entry of earlierPages) {
    if (entry.hasStitchedNextPrefix) {
      continue;
    }
    const found = locateInPageBlocks(
      entry,
      targetPage,
      rawStartOffset,
      rawEndOffset,
    );
    if (found !== null) {
      return found;
    }
  }

  if (likelyStitched && targetEntry !== undefined) {
    return locateInPageBlocks(
      targetEntry,
      targetPage,
      rawStartOffset,
      rawEndOffset,
    );
  }

  return null;
}
