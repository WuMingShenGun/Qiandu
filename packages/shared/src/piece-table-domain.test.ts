import { describe, expect, it } from 'vitest';
import type { PageBlocksEntry, SpanPiece } from './library-contracts.ts';
import {
  locateRawAnchorInBlocks,
  mapRenderedRangeToRawPageSpans,
} from './piece-table-domain.ts';

describe('piece-table-domain', () => {
  it('maps a cross-page rendered selection back to exact per-page raw spans', () => {
    const page10Raw = '前面的背景。当认知负荷超过工作记忆容量';
    const page11Raw = '第 2 章 · 11\n时，图式建构就会被迫中断。\n第二段内容。';
    const rendered = '当认知负荷超过工作记忆容量时，图式建构就会被迫中断。';
    const pieces: readonly SpanPiece[] = [
      {
        renderedStart: 0,
        renderedEnd: 13,
        physicalPage: 10,
        rawStartOffset: 6,
        rawEndOffset: 19,
      },
      {
        renderedStart: 13,
        renderedEnd: 26,
        physicalPage: 11,
        rawStartOffset: 11,
        rawEndOffset: 24,
      },
    ];

    const spans = mapRenderedRangeToRawPageSpans(pieces, 8, 19);

    expect(spans).toEqual([
      { physicalPage: 10, rawStartOffset: 14, rawEndOffset: 19 },
      { physicalPage: 11, rawStartOffset: 11, rawEndOffset: 17 },
    ]);
    expect(
      page10Raw.slice(spans[0]!.rawStartOffset, spans[0]!.rawEndOffset),
    ).toBe(rendered.slice(8, 13));
    expect(
      page11Raw.slice(spans[1]!.rawStartOffset, spans[1]!.rawEndOffset),
    ).toBe(rendered.slice(13, 19));
  });

  it('collapses same-page de-hyphenated pieces into one raw span and returns [] for empty ranges', () => {
    const raw = 'inter-\nnational';
    const pieces: readonly SpanPiece[] = [
      {
        renderedStart: 0,
        renderedEnd: 5,
        physicalPage: 3,
        rawStartOffset: 0,
        rawEndOffset: 5,
      },
      {
        renderedStart: 5,
        renderedEnd: 13,
        physicalPage: 3,
        rawStartOffset: 7,
        rawEndOffset: 15,
      },
    ];

    expect(mapRenderedRangeToRawPageSpans(pieces, 0, 13)).toEqual([
      { physicalPage: 3, rawStartOffset: 0, rawEndOffset: 15 },
    ]);
    expect(raw.slice(0, 15)).toBe('inter-\nnational');
    expect(mapRenderedRangeToRawPageSpans(pieces, 4, 4)).toEqual([]);
    expect(mapRenderedRangeToRawPageSpans(pieces, 20, 25)).toEqual([]);
  });

  it('locates a raw anchor inside the owning page or stitched into P-1 (including 100%-swallowed pages)', () => {
    const pages: readonly PageBlocksEntry[] = [
      {
        physicalPage: 10,
        layerType: 'native',
        hasVisualFigures: false,
        hasStitchedNextPrefix: true,
        skippedHeadEndOffset: 0,
        blocks: [
          {
            kind: 'paragraph',
            blockId: 'p10-b0',
            text: '当认知负荷超过工作记忆容量时，图式建构就会被迫中断。',
            pieces: [
              {
                renderedStart: 0,
                renderedEnd: 13,
                physicalPage: 10,
                rawStartOffset: 0,
                rawEndOffset: 13,
              },
              {
                renderedStart: 13,
                renderedEnd: 26,
                physicalPage: 11,
                rawStartOffset: 11,
                rawEndOffset: 24,
              },
            ],
            sentences: [],
          },
        ],
      },
      {
        physicalPage: 11,
        layerType: 'native',
        hasVisualFigures: false,
        hasStitchedNextPrefix: false,
        skippedHeadEndOffset: 24,
        blocks: [],
      },
    ];

    const locatedOnP10 = locateRawAnchorInBlocks(pages, 10, 2, 7);
    expect(locatedOnP10).toEqual({
      ownerPage: 10,
      blockId: 'p10-b0',
      renderedStart: 2,
      renderedEnd: 7,
    });

    const locatedFromSwallowedP11 = locateRawAnchorInBlocks(pages, 11, 15, 20);
    expect(locatedFromSwallowedP11).toEqual({
      ownerPage: 10,
      blockId: 'p10-b0',
      renderedStart: 17,
      renderedEnd: 22,
    });
  });

  it('locates raw anchors inside list items and skips blocks with no matching pieces', () => {
    const pages: readonly PageBlocksEntry[] = [
      {
        physicalPage: 2,
        layerType: 'native',
        hasVisualFigures: false,
        hasStitchedNextPrefix: false,
        skippedHeadEndOffset: 0,
        blocks: [
          { kind: 'divider', blockId: 'p2-b0' },
          {
            kind: 'list',
            blockId: 'p2-b1',
            ordered: false,
            items: [
              {
                text: '第一项',
                pieces: [
                  {
                    renderedStart: 0,
                    renderedEnd: 3,
                    physicalPage: 2,
                    rawStartOffset: 6,
                    rawEndOffset: 9,
                  },
                ],
                sentences: [],
              },
              {
                text: '第二项内容',
                pieces: [
                  {
                    renderedStart: 0,
                    renderedEnd: 5,
                    physicalPage: 2,
                    rawStartOffset: 12,
                    rawEndOffset: 17,
                  },
                ],
                sentences: [],
              },
            ],
          },
        ],
      },
    ];

    expect(locateRawAnchorInBlocks(pages, 2, 13, 16)).toEqual({
      ownerPage: 2,
      blockId: 'p2-b1',
      renderedStart: 1,
      renderedEnd: 4,
      itemIndex: 1,
    });
    expect(locateRawAnchorInBlocks(pages, 9, 0, 5)).toBeNull();
  });
});
