import { describe, expect, it } from 'vitest';
import {
  buildBookHashUrl,
  buildBookGraphHashUrl,
  buildReviewHashUrl,
  buildBookReadHashUrl,
  normalizeHashRoute,
  parseBookReadRouteId,
  parseBookReadPage,
  parseBookReadNoteId,
  parseBookReadRange,
  parseBookNotesRouteId,
  resolveReaderEntryPosition,
  parseBookRouteId,
  parseBookGraphRouteId,
} from './hash-route.ts';

describe('hash routing helper', () => {
  it('restores a copied outline URL before saved progress and retains room for original-text parameters', () => {
    const saved = { physicalPage: 8, scrollRatio: 0.7 };
    const url = `${buildBookReadHashUrl('book id', 3)}&noteId=anchor`;
    expect(parseBookReadPage(url, 'book id')).toBe(3);
    expect(
      resolveReaderEntryPosition(parseBookReadPage(url, 'book id'), 10, saved),
    ).toEqual({ physicalPage: 3, scrollRatio: 0 });
    expect(resolveReaderEntryPosition(8, 10, saved)).toEqual({
      physicalPage: 8,
      scrollRatio: 0,
    });
    expect(resolveReaderEntryPosition(11, 10, saved)).toEqual(saved);
    expect(parseBookReadPage(url, 'another')).toBeNull();
    for (const value of [
      '0',
      '-1',
      '1.2',
      'NaN',
      'Infinity',
      '2e1',
      '9007199254740992',
      '2&page=3',
    ])
      expect(
        parseBookReadPage(`#/books/book/read?page=${value}`, 'book'),
      ).toBeNull();
  });
  it('normalizes empty, root, and nested hash locations consistently', () => {
    expect(normalizeHashRoute('')).toBe('/');
    expect(normalizeHashRoute('#')).toBe('/');
    expect(normalizeHashRoute('#/')).toBe('/');
    expect(normalizeHashRoute('#/settings')).toBe('/settings');
    expect(normalizeHashRoute('#books/42?page=3')).toBe('/books/42');
    expect(normalizeHashRoute('#/books/42/')).toBe('/books/42');
  });

  it('builds and parses /books/:bookId hash routes safely', () => {
    const url = buildBookHashUrl('book_abc123');
    expect(url).toBe('#/books/book_abc123');
    expect(parseBookRouteId(normalizeHashRoute(url))).toBe('book_abc123');
    expect(parseBookRouteId('/books/book%20id')).toBe('book id');
    expect(parseBookRouteId('/books')).toBeNull();
    expect(parseBookRouteId('/books/')).toBeNull();
    expect(parseBookRouteId('/books/a/b')).toBeNull();
    expect(parseBookRouteId('/books/abc/read')).toBeNull();
    expect(parseBookRouteId('/import')).toBeNull();
  });

  it('builds and parses review and graph routes while rejecting malformed book IDs', () => {
    expect(buildReviewHashUrl()).toBe('#/review');
    expect(buildBookGraphHashUrl('book id')).toBe('#/books/book%20id/graph');
    expect(parseBookGraphRouteId('/books/book%20id/graph')).toBe('book id');
    expect(parseBookGraphRouteId('/books/%E0%A4%A/graph')).toBeNull();
    expect(parseBookGraphRouteId('/books/a%2Fb/graph')).toBeNull();
    expect(parseBookGraphRouteId('/books/../graph')).toBeNull();
    expect(parseBookGraphRouteId('/books/a/graph/extra')).toBeNull();
  });

  it('builds and parses /books/:bookId/read hash routes safely', () => {
    const url = buildBookReadHashUrl('book_xyz987');
    expect(url).toBe('#/books/book_xyz987/read');
    expect(parseBookReadRouteId(normalizeHashRoute(url))).toBe('book_xyz987');
    expect(parseBookReadRouteId('/books/book%20with%20space/read')).toBe(
      'book with space',
    );
    expect(parseBookReadRouteId('/books/book_xyz987')).toBeNull();
    expect(parseBookReadRouteId('/books//read')).toBeNull();
    expect(parseBookReadRouteId('/books/book_xyz987/read/extra')).toBeNull();
    expect(parseBookReadRouteId('/books/%E0%A4%A/read')).toBeNull();
    expect(parseBookReadRouteId('/read')).toBeNull();
  });
  it('preserves note targets in copied read URLs and parses book note routes', () => {
    const url = buildBookReadHashUrl('book_xyz987', 4, 'note_abc123');
    expect(url).toBe('#/books/book_xyz987/read?page=4&noteId=note_abc123');
    expect(parseBookReadPage(url, 'book_xyz987')).toBe(4);
    expect(parseBookReadNoteId(url, 'book_xyz987')).toBe('note_abc123');
    expect(parseBookReadNoteId(url, 'other')).toBeNull();
    expect(parseBookReadNoteId(`${url}&noteId=bad`, 'book_xyz987')).toBeNull();
    expect(parseBookNotesRouteId('/books/book%20id/notes')).toBe('book id');
    expect(parseBookNotesRouteId('/books/a/b/notes')).toBeNull();
    for (const value of ['..', 'a%2Fb', '%00', 'bad%20id', '']) {
      expect(
        parseBookReadNoteId(`#/books/book/read?page=1&noteId=${value}`, 'book'),
      ).toBeNull();
    }
    expect(
      parseBookReadNoteId('#/books/book/read?noteId=abc', 'book'),
    ).toBeNull();
    expect(parseBookNotesRouteId('/books/%2E%2E/notes')).toBeNull();
    expect(parseBookReadRouteId('/books/a%2Fb/read')).toBeNull();
  });
  it('accepts a bounded source range only for the selected book and valid page', () => {
    const target = { startOffset: 0, endOffset: 5, layerType: 'ocr' } as const;
    const url = buildBookReadHashUrl('book', 2, undefined, target);
    expect(parseBookReadRange(url, 'book')).toEqual(target);
    expect(parseBookReadRange(url, 'other')).toBeNull();
    for (const malformed of [
      url + '&page=1',
      url + '&endOffset=3',
      url + '&noteId=..',
      url.replace('=5', '=0'),
      url.replace('ocr', 'other'),
      url.replace('=0', '=-1'),
    ])
      expect(parseBookReadRange(malformed, 'book')).toBeNull();
  });
});
