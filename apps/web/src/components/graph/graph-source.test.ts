import { it, expect } from 'vitest';
import { graphSourceUrl } from './graph-source.ts';

it('verifies the same layer and converts folded whitespace and ligatures to reader offsets', () => {
  const anchor = {
    kind: 'quote',
    physicalPage: 4,
    printedPage: 'iv',
    layerType: 'ocr',
    quote: 'point',
    startOffset: 6,
    endOffset: 11,
    contextBefore: 'first ',
    contextAfter: '',
  } as const;
  const page = {
    bookId: 'book',
    physicalPage: 4,
    layerType: 'ocr',
    canonicalText: '    ﬁrst   point',
  } as const;
  expect(graphSourceUrl('book', anchor, page)).toBe(
    '#/books/book/read?page=4&startOffset=11&endOffset=16&layerType=ocr',
  );
  expect(
    graphSourceUrl('book', anchor, { ...page, layerType: 'native' }),
  ).toBeNull();
  expect(
    graphSourceUrl('book', anchor, { ...page, canonicalText: 'different' }),
  ).toBeNull();
});
