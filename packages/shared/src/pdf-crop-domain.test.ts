import { describe, expect, it } from 'vitest';
import {
  croppedViewportPointToOriginalNormalized,
  formatDualPageLabel,
  originalNormalizedRectToCroppedStagePx,
  parseBookCropMarginsJson,
  parseDualPageJumpInput,
  resolveEffectivePageMargins,
  type BookCropMargins,
  type NormalizedPageMargins,
} from './pdf-crop-domain.ts';

const SAMPLE_MARGINS: BookCropMargins = {
  schemaVer: 1,
  odd: { top: 0.1, right: 0.06, bottom: 0.09, left: 0.14 },
  even: { top: 0.1, right: 0.14, bottom: 0.09, left: 0.06 },
  exemptedPages: [1, 8],
  sampledPageCount: 24,
  computedAt: '2026-12-27T00:00:00.000Z',
};

describe('resolveEffectivePageMargins', () => {
  it('returns zero margins when disabled, missing, cover page, or exempted', () => {
    const zero = { top: 0, right: 0, bottom: 0, left: 0 };
    expect(resolveEffectivePageMargins(SAMPLE_MARGINS, false, 3)).toEqual(zero);
    expect(resolveEffectivePageMargins(null, true, 3)).toEqual(zero);
    expect(resolveEffectivePageMargins(SAMPLE_MARGINS, true, 1)).toEqual(zero);
    expect(resolveEffectivePageMargins(SAMPLE_MARGINS, true, 8)).toEqual(zero);
  });

  it('selects odd and even margins for non-exempted content pages', () => {
    expect(resolveEffectivePageMargins(SAMPLE_MARGINS, true, 3)).toEqual(
      SAMPLE_MARGINS.odd,
    );
    expect(resolveEffectivePageMargins(SAMPLE_MARGINS, true, 4)).toEqual(
      SAMPLE_MARGINS.even,
    );
  });
});

describe('cropped viewport coordinate transforms', () => {
  const cases: readonly { label: string; margins: NormalizedPageMargins }[] = [
    {
      label: 'uncropped',
      margins: { top: 0, right: 0, bottom: 0, left: 0 },
    },
    { label: 'odd cropped', margins: SAMPLE_MARGINS.odd },
    { label: 'even cropped', margins: SAMPLE_MARGINS.even },
    {
      label: 'max clamp margins',
      margins: { top: 0.35, right: 0.35, bottom: 0.35, left: 0.35 },
    },
  ];

  const stage = { width: 720, height: 1080 };

  it('satisfies inverse(forward(rect)) ≈ rect within < 1e-9 for both cropped and uncropped states', () => {
    const rects = [
      { x: 0.14, y: 0.1, w: 0.8, h: 0.81 },
      { x: 0.25, y: 0.32, w: 0.41, h: 0.19 },
      { x: 0.0, y: 0.0, w: 1.0, h: 1.0 },
      { x: 0.37, y: 0.51, w: 0.1234567, h: 0.2345678 },
    ];

    for (const c of cases) {
      for (const rect of rects) {
        const px = originalNormalizedRectToCroppedStagePx(
          rect,
          stage,
          c.margins,
        );
        const topLeft = croppedViewportPointToOriginalNormalized(
          { x: px.left, y: px.top },
          stage,
          c.margins,
        );
        const bottomRight = croppedViewportPointToOriginalNormalized(
          { x: px.left + px.width, y: px.top + px.height },
          stage,
          c.margins,
        );

        expect(Math.abs(topLeft.x - rect.x), `${c.label} x`).toBeLessThan(1e-9);
        expect(Math.abs(topLeft.y - rect.y), `${c.label} y`).toBeLessThan(1e-9);
        expect(
          Math.abs(bottomRight.x - topLeft.x - rect.w),
          `${c.label} w`,
        ).toBeLessThan(1e-9);
        expect(
          Math.abs(bottomRight.y - topLeft.y - rect.h),
          `${c.label} h`,
        ).toBeLessThan(1e-9);
      }
    }
  });
});

describe('formatDualPageLabel', () => {
  it('formats printed and PDF physical pages when pageOffset is active', () => {
    expect(formatDualPageLabel(158, '158', 16)).toBe('第 142 页（PDF 158）');
    expect(formatDualPageLabel(17, '17', 16)).toBe('第 1 页（PDF 17）');
  });

  it('never displays negative book page numbers for front matter', () => {
    expect(formatDualPageLabel(16, '16', 16)).toBe('PDF 16');
    expect(formatDualPageLabel(4, 'iv', 16)).toBe('iv（PDF 4）');
    expect(formatDualPageLabel(2, '2', 16)).toBe('PDF 2');
  });

  it('falls back to PDF printed label when pageOffset is null', () => {
    expect(formatDualPageLabel(12, 'iv', null)).toBe('iv');
    expect(formatDualPageLabel(12, '', null)).toBe('12');
    expect(formatDualPageLabel(12, null, undefined)).toBe('12');
  });
});

describe('parseDualPageJumpInput', () => {
  it('parses printed page input when pageOffset is set', () => {
    expect(parseDualPageJumpInput('142', 300, 16)).toEqual({
      kind: 'printed',
      physicalPage: 158,
    });
    expect(parseDualPageJumpInput('第 142 页', 300, 16)).toEqual({
      kind: 'printed',
      physicalPage: 158,
    });
    expect(parseDualPageJumpInput('p. 1', 300, 16)).toEqual({
      kind: 'printed',
      physicalPage: 17,
    });
    // Out of bounds returns null
    expect(parseDualPageJumpInput('290', 300, 16)).toBeNull();
    expect(parseDualPageJumpInput('0', 300, 16)).toBeNull();
  });

  it('supports explicit pdf: prefix and physical mode override', () => {
    expect(parseDualPageJumpInput('pdf:158', 300, 16)).toEqual({
      kind: 'physical',
      physicalPage: 158,
    });
    expect(parseDualPageJumpInput('PDF: 17', 300, 16)).toEqual({
      kind: 'physical',
      physicalPage: 17,
    });
    expect(parseDualPageJumpInput('#12', 300, 16)).toEqual({
      kind: 'physical',
      physicalPage: 12,
    });
    expect(parseDualPageJumpInput('158', 300, 16, 'physical')).toEqual({
      kind: 'physical',
      physicalPage: 158,
    });
  });
});

describe('parseBookCropMarginsJson', () => {
  it('roundtrips valid JSON and rejects malformed payloads', () => {
    const raw = JSON.stringify(SAMPLE_MARGINS);
    expect(parseBookCropMarginsJson(raw)).toEqual(SAMPLE_MARGINS);
    expect(parseBookCropMarginsJson(null)).toBeNull();
    expect(parseBookCropMarginsJson('not-json')).toBeNull();
    expect(
      parseBookCropMarginsJson(JSON.stringify({ schemaVer: 2 })),
    ).toBeNull();
  });
});
