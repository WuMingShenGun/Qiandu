import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { RegionNoteFigure } from './RegionNoteFigure.tsx';

it('renders the saved image and page jump for a region note', () => {
  const html = renderToStaticMarkup(
    createElement(RegionNoteFigure, {
      note: {
        id: 'n',
        bookId: 'b',
        type: 'margin',
        body: '图示说明',
        category: null,
        anchor: {
          kind: 'region',
          physicalPage: 7,
          regionBox: { x: 0.2, y: 0.3, w: 0.4, h: 0.2 },
        },
        regionBox: { x: 0.2, y: 0.3, w: 0.4, h: 0.2 },
        cropImageUrl: '/v1/books/b/crops/c.png',
        anchorStatus: 'anchored',
        createdAt: 'now',
        updatedAt: 'now',
      },
      onJumpToPage: () => undefined,
    }),
  );
  expect(html).toContain('src="/v1/books/b/crops/c.png"');
  expect(html).toContain('跳转到 PDF 第 7 页');
});
