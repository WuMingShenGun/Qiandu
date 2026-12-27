import { describe, expect, it } from 'vitest';
import {
  analyzeCropMargins,
  selectCropSamplePages,
  stripHeaderFooterNoise,
  type NormalizedElementBox,
  type PageGeometrySample,
} from './pdf-crop-analyzer.ts';

function bodyLine(
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
  text = '这是一段正文内容用于测试裁白边算法的边界计算。',
): NormalizedElementBox {
  return { xMin, yMin, xMax, yMax, text, kind: 'text' };
}

function makeAsymmetricBookSamples(): PageGeometrySample[] {
  const samples: PageGeometrySample[] = [];
  // Page 1: full-bleed cover (must be exempted and excluded from sampling stats)
  samples.push({
    physicalPage: 1,
    width: 600,
    height: 900,
    elements: [
      { xMin: 0.01, yMin: 0.01, xMax: 0.99, yMax: 0.99, kind: 'image' },
    ],
  });

  // Pages 2..13: odd pages have wider left binding (0.16..0.90),
  // even pages have wider right binding (0.10..0.84).
  // All have running header at y=[0.04, 0.06] and page number at y=[0.93, 0.95].
  for (let p = 2; p <= 13; p += 1) {
    const isOdd = p % 2 === 1;
    const left = isOdd ? 0.16 : 0.1;
    const right = isOdd ? 0.9 : 0.84;

    const elements: NormalizedElementBox[] = [
      // Header noise inside top 12%
      {
        xMin: 0.35,
        yMin: 0.04,
        xMax: 0.65,
        yMax: 0.06,
        text: '第一章 导论',
        kind: 'text',
      },
      // Body lines from y=0.15 to y=0.84
      bodyLine(left, right, 0.15, 0.18),
      bodyLine(left, right, 0.25, 0.28),
      bodyLine(left, right, 0.4, 0.43),
      bodyLine(left, right, 0.55, 0.58),
      bodyLine(left, right, 0.7, 0.73),
      bodyLine(left, right, 0.81, 0.84),
      // Footer page number inside bottom 12%
      {
        xMin: 0.48,
        yMin: 0.93,
        xMax: 0.52,
        yMax: 0.95,
        text: String(p - 1),
        kind: 'text',
      },
    ];

    // Page 8: wide spanning table overflowing > 1.0% past even page envelope
    if (p === 8) {
      elements.push({
        xMin: 0.03,
        yMin: 0.46,
        xMax: 0.97,
        yMax: 0.62,
        text: '宽幅跨栏数据对比表格总览',
        kind: 'text',
      });
    }

    samples.push({ physicalPage: p, width: 600, height: 900, elements });
  }

  return samples;
}

describe('selectCropSamplePages', () => {
  it('excludes page 1, prefers content pages, caps at 32, and keeps odd/even parity', () => {
    const contentPages = Array.from({ length: 120 }, (_, i) => i + 1);
    const sampled = selectCropSamplePages(120, contentPages, 32);
    expect(sampled.length).toBe(32);
    expect(sampled).not.toContain(1);
    const odds = sampled.filter((p) => p % 2 === 1).length;
    const evens = sampled.filter((p) => p % 2 === 0).length;
    expect(odds).toBeGreaterThanOrEqual(12);
    expect(evens).toBeGreaterThanOrEqual(12);
  });

  it('falls back to pages 2..totalPages when content pages are empty', () => {
    expect(selectCropSamplePages(5, [], 32)).toEqual([2, 3, 4, 5]);
    expect(selectCropSamplePages(1, [], 32)).toEqual([]);
  });
});

describe('stripHeaderFooterNoise', () => {
  it('strips repeated short headers and page numbers inside top/bottom 12% bands', () => {
    const samples = makeAsymmetricBookSamples().filter(
      (s) => s.physicalPage !== 1 && s.physicalPage !== 8,
    );
    const cleaned = stripHeaderFooterNoise(samples);
    for (const page of cleaned) {
      for (const el of page.elements) {
        expect(el.yMax).toBeGreaterThan(0.12);
        expect(el.yMin).toBeLessThan(0.88);
      }
    }
  });

  it('preserves dense body text and wide figures extending into top/bottom 12% bands', () => {
    const samples: PageGeometrySample[] = [2, 3, 4].map((p) => ({
      physicalPage: p,
      width: 600,
      height: 900,
      elements: [
        // Dense paragraph block in top 12% (4 short spans covering >65% width)
        {
          xMin: 0.1,
          yMin: 0.04,
          xMax: 0.3,
          yMax: 0.06,
          text: '第一段高密度正文',
          kind: 'text',
        },
        {
          xMin: 0.32,
          yMin: 0.04,
          xMax: 0.52,
          yMax: 0.06,
          text: '继续延续在顶部',
          kind: 'text',
        },
        {
          xMin: 0.54,
          yMin: 0.04,
          xMax: 0.74,
          yMax: 0.06,
          text: '绝不能被当成页眉',
          kind: 'text',
        },
        {
          xMin: 0.76,
          yMin: 0.04,
          xMax: 0.92,
          yMax: 0.06,
          text: '误裁掉边缘文字。',
          kind: 'text',
        },
        bodyLine(0.1, 0.92, 0.3, 0.34),
        // Large figure in bottom 12%
        { xMin: 0.1, yMin: 0.89, xMax: 0.9, yMax: 0.97, kind: 'image' },
      ],
    }));

    const cleaned = stripHeaderFooterNoise(samples);
    for (const page of cleaned) {
      expect(page.elements.some((el) => el.yMin === 0.04)).toBe(true);
      expect(page.elements.some((el) => el.kind === 'image')).toBe(true);
    }
  });
});

describe('analyzeCropMargins', () => {
  it('computes odd/even P3/P97 + 1.8% margins, strips 12% noise, and exempts cover & overflowing wide pages', () => {
    const samples = makeAsymmetricBookSamples();
    const result = analyzeCropMargins(samples, {
      computedAt: '2026-12-27T00:00:00.000Z',
    });

    expect(result).not.toBeNull();
    // Odd pages: content x=[0.16, 0.90], y=[0.15, 0.84]
    // With 1.8% safety padding:
    // left = 0.16 - 0.018 = 0.142
    // right = 1 - (0.90 + 0.018) = 0.082
    // top = 0.15 - 0.018 = 0.132
    // bottom = 1 - (0.84 + 0.018) = 0.142
    expect(result!.odd.left).toBeCloseTo(0.142, 3);
    expect(result!.odd.right).toBeCloseTo(0.082, 3);
    expect(result!.odd.top).toBeCloseTo(0.132, 3);
    expect(result!.odd.bottom).toBeCloseTo(0.142, 3);

    // Even pages: content x=[0.10, 0.84] (page 8 wide table sits in <3% or triggers exemption)
    // left ≈ 0.10 - 0.018 = 0.082, right ≈ 1 - (0.84 + 0.018) = 0.142
    expect(result!.even.left).toBeLessThan(result!.odd.left);
    expect(result!.even.right).toBeGreaterThan(result!.odd.right);
    expect(result!.even.left).toBeCloseTo(0.082, 2);
    expect(result!.even.right).toBeCloseTo(0.142, 2);
    expect(result!.even.top).toBeCloseTo(0.132, 3);
    expect(result!.even.bottom).toBeCloseTo(0.142, 3);

    // Cover page 1 and wide table page 8 are exempted
    expect(result!.exemptedPages).toContain(1);
    expect(result!.exemptedPages).toContain(8);
    // Normal pages are NOT exempted
    expect(result!.exemptedPages).not.toContain(2);
    expect(result!.exemptedPages).not.toContain(3);
    expect(result!.exemptedPages).not.toContain(5);
    expect(result!.sampledPageCount).toBe(12);
    expect(result!.schemaVer).toBe(1);
  });

  it('falls back to combined pool when odd or even bucket has fewer than 3 pages', () => {
    const samples: PageGeometrySample[] = [
      {
        physicalPage: 2,
        width: 600,
        height: 900,
        elements: [bodyLine(0.12, 0.88, 0.15, 0.85)],
      },
      {
        physicalPage: 3,
        width: 600,
        height: 900,
        elements: [bodyLine(0.16, 0.86, 0.15, 0.85)],
      },
      {
        physicalPage: 4,
        width: 600,
        height: 900,
        elements: [bodyLine(0.12, 0.88, 0.15, 0.85)],
      },
      {
        physicalPage: 6,
        width: 600,
        height: 900,
        elements: [bodyLine(0.12, 0.88, 0.15, 0.85)],
      },
    ];
    // Odd bucket only has page 3 (count=1 < 3), so odd falls back to combined pool
    const result = analyzeCropMargins(samples);
    expect(result).not.toBeNull();
    // Combined min xMin is 0.12 (3/4 items), so odd should NOT be 0.16 - 0.018
    expect(result!.odd.left).toBeLessThan(0.14);
  });
});
