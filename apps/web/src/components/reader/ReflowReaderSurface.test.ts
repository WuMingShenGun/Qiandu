import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PageBlocksEntry } from '@qiandu/shared';
import { computeReflowBlockWindow } from './useReflowPageBlocks.ts';
import { ReflowReaderSurface } from './ReflowReaderSurface.tsx';
const malicious = '<img src=x onerror=alert(1)>';
const pieces = [
  {
    physicalPage: 10,
    renderedStart: 0,
    renderedEnd: 4,
    rawStartOffset: 0,
    rawEndOffset: 4,
  },
  {
    physicalPage: 11,
    renderedStart: 4,
    renderedEnd: 4 + malicious.length,
    rawStartOffset: 0,
    rawEndOffset: malicious.length,
  },
];
const sentences = pieces.map((piece) => ({
  ...piece,
  sentenceId: 'sentence-' + piece.physicalPage,
}));
const page: PageBlocksEntry = {
  physicalPage: 10,
  layerType: 'native',
  hasVisualFigures: false,
  hasStitchedNextPrefix: true,
  skippedHeadEndOffset: 0,
  blocks: [
    {
      kind: 'paragraph',
      blockId: 'a',
      text: 'tail' + malicious,
      pieces,
      sentences,
    },
  ],
};
const pages = [
  page,
  {
    ...page,
    physicalPage: 11,
    skippedHeadEndOffset: malicious.length,
    hasStitchedNextPrefix: false,
    blocks: [],
  },
];
it('loads the previous stitched tail and three pages ahead', () => {
  expect(computeReflowBlockWindow(11, 50)).toEqual({
    fromPage: 10,
    toPage: 14,
  });
  expect(computeReflowBlockWindow(1, 2)).toEqual({ fromPage: 1, toPage: 2 });
});
it('places a zero-height page anchor at the exact stitched boundary', () => {
  const html = renderToStaticMarkup(
    createElement(ReflowReaderSurface, { pages }),
  );
  expect(html).toContain('data-page-start="11" data-raw-offset="0"');
  expect(html).toContain(
    'data-sentence-id="sentence-10" data-physical-page="10"',
  );
  expect(html).toContain(
    'data-sentence-id="sentence-11" data-physical-page="11"',
  );
  expect(html.indexOf('tail')).toBeLessThan(
    html.indexOf('data-page-start="11"'),
  );
  expect(html.indexOf('data-page-start="11"')).toBeLessThan(
    html.indexOf('&lt;img'),
  );
});
it('renders untrusted text escaped with React controlled elements', () => {
  const html = renderToStaticMarkup(
    createElement(ReflowReaderSurface, { pages }),
  );
  expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('dangerouslySetInnerHTML');
});
