import { describe, expect, it } from 'vitest';
import { graphEntryAvailable, reviewEntryAvailable } from './p3-entry-gates.ts';

const book = {
  id: 'book-a',
  allowOutboundContent: true,
  readingMode: 'cognitive' as const,
};
const capable = {
  features: { prep: { available: true }, review: { available: true } },
};
const graph = {
  bookId: 'book-a',
  mode: 'reflective' as const,
  chapters: [{ structureState: 'available' }],
};

describe('P3 entry gates', () => {
  it('shows the review entry only while online with review capability', () => {
    expect(reviewEntryAvailable(capable, false)).toBe(true);
    expect(
      reviewEntryAvailable(
        { features: { review: { available: false } } },
        false,
      ),
    ).toBe(false);
    expect(reviewEntryAvailable(capable, true)).toBe(false);
    expect(reviewEntryAvailable(null, false)).toBe(false);
  });

  it('requires graph capability and outbound authorization for cognitive books', () => {
    expect(graphEntryAvailable(book, capable, null, false)).toBe(true);
    expect(
      graphEntryAvailable(
        { ...book, allowOutboundContent: false },
        capable,
        null,
        false,
      ),
    ).toBe(false);
    expect(
      graphEntryAvailable(
        book,
        { features: { prep: { available: false } } },
        null,
        false,
      ),
    ).toBe(false);
    expect(graphEntryAvailable(book, capable, null, true)).toBe(false);
  });

  it('shows reflective graph entry as soon as one content chapter has structure', () => {
    const reflective = { ...book, readingMode: 'reflective' as const };
    expect(graphEntryAvailable(reflective, capable, graph, false)).toBe(true);
    const pending = [
      { structureState: 'missing' },
      { structureState: 'needs_ocr' },
    ];
    expect(
      graphEntryAvailable(
        reflective,
        capable,
        { ...graph, chapters: [...pending, ...graph.chapters] },
        false,
      ),
    ).toBe(true);
    expect(
      graphEntryAvailable(
        reflective,
        capable,
        {
          ...graph,
          chapters: [
            ...pending,
            { structureState: 'available', sectionKind: 'front_matter' },
          ],
        },
        false,
      ),
    ).toBe(false);
    expect(
      graphEntryAvailable(
        reflective,
        capable,
        { ...graph, chapters: [{ structureState: 'missing' }] },
        false,
      ),
    ).toBe(false);
    expect(
      graphEntryAvailable(
        reflective,
        capable,
        { ...graph, bookId: 'other' },
        false,
      ),
    ).toBe(false);
    expect(
      graphEntryAvailable(
        reflective,
        capable,
        { ...graph, chapters: [] },
        false,
      ),
    ).toBe(false);
  });
});
