import { describe, expect, it } from 'vitest';
import type { QuoteAnchor } from '@qiandu/shared';
import { pageSpan, chapterEdgeGeometry } from './cluster-track-geometry.ts';

function anchor(physicalPage: number, startOffset: number): QuoteAnchor {
  return {
    kind: 'quote',
    physicalPage,
    printedPage: String(physicalPage),
    layerType: 'native',
    startOffset,
    endOffset: startOffset + 10,
    quote: 'first line',
    contextBefore: '',
    contextAfter: '',
  };
}

const range = {
  questionId: 'beat-unit',
  clusterNumber: 1,
  start: anchor(3, 10),
  end: anchor(5, 60),
  isCurrentActive: true,
};

describe('active reading beat track geometry', () => {
  it('uses measured boundary lines and continues through intervening pages only', () => {
    const span = (page: number) =>
      pageSpan(range, page, (_anchor, edge) => (edge === 'top' ? 0.18 : 0.65));
    expect(span(2)).toBeNull();
    expect(span(3)).toMatchObject({
      topFraction: 0.18,
      bottomFraction: 0.96,
      startsOnPage: true,
      continuesToNextPage: true,
    });
    expect(span(4)).toMatchObject({
      topFraction: 0.04,
      bottomFraction: 0.96,
      startsOnPage: false,
      continuesFromPrevPage: true,
      continuesToNextPage: true,
    });
    expect(span(5)).toMatchObject({
      topFraction: 0.04,
      bottomFraction: 0.65,
      startsOnPage: false,
      continuesToNextPage: false,
    });
    expect(span(6)).toBeNull();
  });

  it('clamps off-page coordinates', () => {
    expect(
      pageSpan(range, 3, (_anchor, edge) => (edge === 'top' ? -1 : 1.1)),
    ).toMatchObject({ topFraction: 0.04, bottomFraction: 0.96 });
  });

  it('maps a chapter-relative edge segment for the active beat with a page triangle', () => {
    const { segments, triangle } = chapterEdgeGeometry(
      [range],
      { startPhysicalPage: 3, endPhysicalPage: 6 },
      5,
      () => 0,
    );
    expect(triangle).toBe(0.625);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({
      questionId: 'beat-unit',
      clusterNumber: 1,
      topFraction: 0,
      bottomFraction: 0.75,
    });
  });

  it('uses measured page offsets when page lengths are supplied', () => {
    const { segments } = chapterEdgeGeometry(
      [
        {
          ...range,
          start: anchor(3, 25),
          end: anchor(4, 50),
        },
      ],
      { startPhysicalPage: 3, endPhysicalPage: 6 },
      3,
      () => 100,
    );
    expect(segments[0]).toMatchObject({
      topFraction: 0.0625,
      bottomFraction: 0.4,
    });
  });
});
