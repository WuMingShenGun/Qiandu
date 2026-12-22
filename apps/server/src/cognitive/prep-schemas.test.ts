import { expect, it } from 'vitest';
import { validateExtraction } from './prep-schemas.ts';

it('accepts an extraction with no reading units, objects or edges', () => {
  expect(
    validateExtraction({ readingUnits: [], objects: [], edges: [] }),
  ).toEqual({
    ok: true,
    value: { readingUnits: [], objects: [], edges: [] },
  });
});

it('accepts an extraction whose objects array is empty', () => {
  const anchor = { physicalPage: 1, quote: 'Active recall.' };
  expect(
    validateExtraction({
      readingUnits: [{ title: null, startAnchor: anchor, endAnchor: anchor }],
      objects: [],
      edges: [],
    }),
  ).toEqual({
    ok: true,
    value: {
      readingUnits: [{ title: null, startAnchor: anchor, endAnchor: anchor }],
      objects: [],
      edges: [],
    },
  });
});
