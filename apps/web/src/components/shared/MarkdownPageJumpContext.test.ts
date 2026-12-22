import { describe, expect, it } from 'vitest';
import { loadBookPageJumpData } from './MarkdownPageJumpContext.tsx';

describe('loadBookPageJumpData', () => {
  it('uses native pages directly without requesting OCR when native printed pages exist', async () => {
    const requestedLayers: string[] = [];
    const controller = new AbortController();

    const result = await loadBookPageJumpData(
      'book-native',
      controller.signal,
      {
        getBookDetail: async () => ({ book: { pageCount: 20 } }),
        getBookPages: async (_bookId, layer) => {
          requestedLayers.push(layer);
          return {
            pages: [
              { physicalPage: 15, printedPage: '011' },
              { physicalPage: 16, printedPage: '12' },
            ],
          };
        },
      },
    );

    expect(requestedLayers).toEqual(['native']);
    expect(result).toEqual({
      bookId: 'book-native',
      totalPages: 20,
      pages: [
        { physicalPage: 15, printedPage: '011' },
        { physicalPage: 16, printedPage: '12' },
      ],
    });
  });

  it('falls back to OCR pages when native layer returns an empty array', async () => {
    const requestedLayers: string[] = [];
    const controller = new AbortController();

    const result = await loadBookPageJumpData('book-ocr', controller.signal, {
      getBookDetail: async () => ({ book: { pageCount: 30 } }),
      getBookPages: async (_bookId, layer) => {
        requestedLayers.push(layer);
        if (layer === 'native') return { pages: [] };
        return { pages: [{ physicalPage: 22, printedPage: '011' }] };
      },
    });

    expect(requestedLayers).toEqual(['native', 'ocr']);
    expect(result).toEqual({
      bookId: 'book-ocr',
      totalPages: 30,
      pages: [{ physicalPage: 22, printedPage: '011' }],
    });
  });

  it('falls back to OCR pages when native layer request fails', async () => {
    const requestedLayers: string[] = [];
    const controller = new AbortController();

    const result = await loadBookPageJumpData(
      'book-ocr-err',
      controller.signal,
      {
        getBookDetail: async () => ({ book: { pageCount: 25 } }),
        getBookPages: async (_bookId, layer) => {
          requestedLayers.push(layer);
          if (layer === 'native') throw new Error('native unavailable');
          return { pages: [{ physicalPage: 12, printedPage: '5' }] };
        },
      },
    );

    expect(requestedLayers).toEqual(['native', 'ocr']);
    expect(result).toEqual({
      bookId: 'book-ocr-err',
      totalPages: 25,
      pages: [{ physicalPage: 12, printedPage: '5' }],
    });
  });

  it('falls back to OCR pages when native rows carry no printedPage labels', async () => {
    const requestedLayers: string[] = [];
    const controller = new AbortController();

    const result = await loadBookPageJumpData(
      'book-ocr-blank',
      controller.signal,
      {
        getBookDetail: async () => ({ book: { pageCount: 18 } }),
        getBookPages: async (_bookId, layer) => {
          requestedLayers.push(layer);
          if (layer === 'native') {
            return { pages: [{ physicalPage: 1, printedPage: '   ' }] };
          }
          return { pages: [{ physicalPage: 14, printedPage: '11' }] };
        },
      },
    );

    expect(requestedLayers).toEqual(['native', 'ocr']);
    expect(result).toEqual({
      bookId: 'book-ocr-blank',
      totalPages: 18,
      pages: [{ physicalPage: 14, printedPage: '11' }],
    });
  });

  it('falls back to detail pageCount when both layers are empty and skips OCR when aborted', async () => {
    const requestedLayers: string[] = [];
    const activeController = new AbortController();
    const emptyResult = await loadBookPageJumpData(
      'book-empty',
      activeController.signal,
      {
        getBookDetail: async () => ({ book: { pageCount: 10 } }),
        getBookPages: async (_bookId, layer) => {
          requestedLayers.push(layer);
          return { pages: [] };
        },
      },
    );
    expect(requestedLayers).toEqual(['native', 'ocr']);
    expect(emptyResult).toEqual({
      bookId: 'book-empty',
      totalPages: 10,
      pages: [],
    });

    const abortedLayers: string[] = [];
    const abortedController = new AbortController();
    const abortedResult = await loadBookPageJumpData(
      'book-aborted',
      abortedController.signal,
      {
        getBookDetail: async () => ({ book: { pageCount: 10 } }),
        getBookPages: async (_bookId, layer) => {
          abortedLayers.push(layer);
          abortedController.abort();
          return { pages: [] };
        },
      },
    );
    expect(abortedLayers).toEqual(['native']);
    expect(abortedResult).toBeNull();
  });
});
