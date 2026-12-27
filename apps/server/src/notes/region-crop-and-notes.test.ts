import { describe, expect, it } from 'vitest';
import { validateCreateNotePayload } from './note-service.ts';

describe('region note anchors', () => {
  it('accepts a valid uncropped-page region and keeps optional crop metadata', () => {
    const note = validateCreateNotePayload('book', {
      type: 'margin',
      body: '说明',
      anchor: {
        kind: 'region',
        physicalPage: 3,
        regionBox: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 },
      },
      cropImagePath: 'derived/crops/book/crop.png',
      clientRequestId: 'request-1',
    });
    expect(note.anchor).toMatchObject({
      kind: 'region',
      physicalPage: 3,
      regionBox: { x: 0.2, y: 0.1, w: 0.5, h: 0.4 },
    });
    expect(note.cropImagePath).toBe('derived/crops/book/crop.png');
  });

  it.each([
    { x: -0.1, y: 0.1, w: 0.5, h: 0.4 },
    { x: 0.2, y: 0.1, w: 0.005, h: 0.4 },
    { x: 0.9, y: 0.1, w: 0.2, h: 0.4 },
  ])('rejects an out-of-bounds region box %#', (regionBox) => {
    expect(() =>
      validateCreateNotePayload('book', {
        type: 'margin',
        anchor: { kind: 'region', physicalPage: 3, regionBox },
      }),
    ).toThrow(/regionBox/);
  });
});
