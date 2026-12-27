import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect } from 'vitest';
import { PdfRegionSelectorOverlay } from './PdfRegionSelectorOverlay.tsx';

const regionBox = { x: 0.25, y: 0.2, w: 0.5, h: 0.4 };
const props = {
  bookId: 'book',
  physicalPage: 3,
  notes: [
    {
      id: 'chart',
      bookId: 'book',
      anchor: { kind: 'region', physicalPage: 3, regionBox },
      type: 'margin',
      category: null,
      body: '图例',
      regionBox,
      cropImageUrl: '/v1/books/book/crops/image.png',
      createdAt: 'today',
      updatedAt: 'today',
      anchorStatus: 'anchored',
    },
  ],
} as const;
const view = {
  stageWidth: 1000,
  stageHeight: 1500,
  cropOffsetLeft: 120,
  cropOffsetTop: 120,
  clipWidth: 780,
  clipHeight: 1245,
};
it('aligns saved annotations with the visible viewport, including the crop offset', () => {
  const html = renderToStaticMarkup(
    createElement(PdfRegionSelectorOverlay, { page: props, view }),
  );
  expect(html).toContain('data-region-note="chart"');
  expect(html).toContain('border-dashed');
  expect(html).toContain('left:130px');
  expect(html).toContain('top:180px');
  const width = /data-region-note="chart"[^>]+width:([\d.]+)px/.exec(html);
  expect(Number(width?.[1])).toBeCloseTo(500, 7);
  expect(html).not.toContain('cursor-crosshair');
});
it('only captures drags in selection mode', () => {
  const html = renderToStaticMarkup(
    createElement(PdfRegionSelectorOverlay, {
      page: {
        ...props,
        regionTool: {
          exit: () => {},
          save: async () => {},
          page: 0,
          start: () => {},
        },
      },
      view,
    }),
  );
  expect(html).toContain('cursor-crosshair');
  expect(html).toContain('框选读图');
});
