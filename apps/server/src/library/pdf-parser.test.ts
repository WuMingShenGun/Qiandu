import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildExternalCMapPdf,
  buildValidPdfFixture,
} from '../../test/pdf-fixture.ts';
import { detectBookChapters } from './chapter-detector.ts';
import {
  extractNativePdfPage,
  openPdfDocument,
  readPdfDocumentOverview,
  resolvePdfjsAssetUrls,
} from './pdf-parser.ts';

const require = createRequire(import.meta.url);
const bundledPdfjsDir = dirname(require.resolve('pdfjs-dist/package.json'));
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('native pdfjs-dist parser and chapter detector', () => {
  it('reads Chinese CID text through the external GBK-EUC-H CMap', async () => {
    const opened = await openPdfDocument(buildExternalCMapPdf());
    try {
      const page = await extractNativePdfPage(opened.doc, 1, null);
      expect(page).toMatchObject({
        hasNativeText: true,
        canonicalText: expect.stringContaining('目录'),
      });
    } finally {
      await opened.destroy();
    }
  });

  it('opens the same Uint8Array safely multiple times without ArrayBuffer transfer crashes', async () => {
    const pdfBytes = buildValidPdfFixture({
      pages: [
        {
          lines: [{ text: 'Hello Qiandu Page One', y: 720, fontSize: 12 }],
        },
      ],
    });

    const doc1 = await openPdfDocument(pdfBytes);
    try {
      expect(doc1.numPages).toBe(1);
    } finally {
      await doc1.destroy();
    }

    // Reusing the exact same Uint8Array instance must still succeed (never detached!).
    expect(pdfBytes.byteLength).toBeGreaterThan(0);
    const opened2 = await openPdfDocument(pdfBytes);
    try {
      expect(opened2.numPages).toBe(1);
      const page1 = await extractNativePdfPage(opened2.doc, 1, null);
      expect(page1.canonicalText).toContain('Hello Qiandu Page One');
    } finally {
      await opened2.destroy();
    }
  });

  it('extracts printed pages from PDF PageLabels (Roman + Arabic) and falls back to physical page numbers when absent', async () => {
    const labeledPdf = buildValidPdfFixture({
      pageLabels: [
        { startPageIndex: 0, style: 'r' },
        { startPageIndex: 2, style: 'D', startNumber: 1 },
      ],
      pages: [
        { lines: [{ text: 'Preface page one', y: 700 }] },
        { lines: [{ text: 'Preface page two', y: 700 }] },
        { lines: [{ text: 'Body page one', y: 700 }] },
        { lines: [{ text: 'Body page two', y: 700 }] },
      ],
    });

    const opened = await openPdfDocument(labeledPdf);
    try {
      const overview = await readPdfDocumentOverview(opened.doc);
      expect(overview.pageCount).toBe(4);
      expect(overview.printedPages).toEqual(['i', 'ii', '1', '2']);
    } finally {
      await opened.destroy();
    }

    const unlabeledPdf = buildValidPdfFixture({
      pages: [
        { lines: [{ text: 'First page', y: 700 }] },
        { lines: [{ text: 'Second page', y: 700 }] },
      ],
    });

    const opened2 = await openPdfDocument(unlabeledPdf);
    try {
      const overview2 = await readPdfDocumentOverview(opened2.doc);
      expect(overview2.printedPages).toEqual(['1', '2']);
    } finally {
      await opened2.destroy();
    }
  });

  it('detects paragraph boundaries from baseline spacing and flags blank scanned pages as hasNativeText=false', async () => {
    const pdfBytes = buildValidPdfFixture({
      pages: [
        {
          lines: [
            // Paragraph 1 (tight 16pt line spacing)
            { text: 'First paragraph line one.', y: 720, fontSize: 12 },
            { text: 'First paragraph line two.', y: 704, fontSize: 12 },
            // Paragraph 2 (large 40pt vertical gap)
            { text: 'Second paragraph line one.', y: 664, fontSize: 12 },
            { text: 'Second paragraph line two.', y: 648, fontSize: 12 },
          ],
        },
        {
          // Blank/image-only scanned page without any native text operators
          lines: [],
        },
      ],
    });

    const opened = await openPdfDocument(pdfBytes);
    try {
      const overview = await readPdfDocumentOverview(opened.doc);
      const page1 = await extractNativePdfPage(
        opened.doc,
        1,
        overview.printedPages[0] ?? '1',
      );
      expect(page1.physicalPage).toBe(1);
      expect(page1.printedPage).toBe('1');
      expect(page1.hasNativeText).toBe(true);
      expect(page1.paragraphs).toHaveLength(2);
      expect(page1.paragraphs[0]!.text).toBe(
        'First paragraph line one. First paragraph line two.',
      );
      expect(page1.paragraphs[1]!.text).toBe(
        'Second paragraph line one. Second paragraph line two.',
      );
      // Exact canonicalText offset invariant: slicing canonicalText reproduces each paragraph verbatim.
      for (const paragraph of page1.paragraphs) {
        expect(
          page1.canonicalText.slice(paragraph.startOffset, paragraph.endOffset),
        ).toBe(paragraph.text);
      }

      const page2 = await extractNativePdfPage(
        opened.doc,
        2,
        overview.printedPages[1] ?? '2',
      );
      expect(page2.hasNativeText).toBe(false);
      expect(page2.canonicalText).toBe('');
      expect(page2.paragraphs).toEqual([]);
    } finally {
      await opened.destroy();
    }
  });

  it('extracts chapters from PDF outlines, falls back to heuristic headings, and falls back to whole book when neither exists', async () => {
    // 1. Outline-based chapters
    const outlinePdf = buildValidPdfFixture({
      pageLabels: [
        { startPageIndex: 0, style: 'r' },
        { startPageIndex: 1, style: 'D', startNumber: 1 },
      ],
      outlines: [
        { title: 'Preface', pageNumber: 1 },
        { title: 'Chapter 1 Foundations', pageNumber: 2 },
        { title: 'Chapter 2 Deep Reading', pageNumber: 4 },
      ],
      pages: [
        { lines: [{ text: 'Preface text', y: 700 }] },
        { lines: [{ text: 'Chapter 1 body start', y: 700 }] },
        { lines: [{ text: 'Chapter 1 continued', y: 700 }] },
        { lines: [{ text: 'Chapter 2 body start', y: 700 }] },
      ],
    });

    const outlineOpened = await openPdfDocument(outlinePdf);
    try {
      const overview = await readPdfDocumentOverview(outlineOpened.doc);
      const pages = [];
      for (let p = 1; p <= overview.pageCount; p += 1) {
        pages.push(
          await extractNativePdfPage(
            outlineOpened.doc,
            p,
            overview.printedPages[p - 1] ?? String(p),
          ),
        );
      }
      const chapters = await detectBookChapters({
        doc: outlineOpened.doc,
        pages,
        bookTitle: 'Test Book',
      });
      expect(chapters).toHaveLength(3);
      expect(
        chapters.map((c) => ({
          title: c.title,
          startPhysicalPage: c.startPhysicalPage,
          endPhysicalPage: c.endPhysicalPage,
          startPrintedPage: c.startPrintedPage,
          endPrintedPage: c.endPrintedPage,
          source: c.source,
        })),
      ).toEqual([
        {
          title: 'Preface',
          startPhysicalPage: 1,
          endPhysicalPage: 1,
          startPrintedPage: 'i',
          endPrintedPage: 'i',
          source: 'outline',
        },
        {
          title: 'Chapter 1 Foundations',
          startPhysicalPage: 2,
          endPhysicalPage: 3,
          startPrintedPage: '1',
          endPrintedPage: '2',
          source: 'outline',
        },
        {
          title: 'Chapter 2 Deep Reading',
          startPhysicalPage: 4,
          endPhysicalPage: 4,
          startPrintedPage: '3',
          endPrintedPage: '3',
          source: 'outline',
        },
      ]);
    } finally {
      await outlineOpened.destroy();
    }

    // 2. Heuristic heading detection (no PDF outline)
    const heuristicPdf = buildValidPdfFixture({
      pages: [
        {
          lines: [
            { text: 'Chapter 1 First Principles', y: 720, fontSize: 18 },
            {
              text: 'Body text explaining first principles.',
              y: 680,
              fontSize: 12,
            },
          ],
        },
        {
          lines: [
            { text: 'Continuation of chapter one.', y: 720, fontSize: 12 },
          ],
        },
        {
          lines: [
            { text: 'Chapter 2 Synthesis', y: 720, fontSize: 18 },
            { text: 'Body text explaining synthesis.', y: 680, fontSize: 12 },
          ],
        },
      ],
    });

    const heuristicOpened = await openPdfDocument(heuristicPdf);
    try {
      const overview = await readPdfDocumentOverview(heuristicOpened.doc);
      const pages = [];
      for (let p = 1; p <= overview.pageCount; p += 1) {
        pages.push(
          await extractNativePdfPage(
            heuristicOpened.doc,
            p,
            overview.printedPages[p - 1] ?? String(p),
          ),
        );
      }
      const chapters = await detectBookChapters({
        doc: heuristicOpened.doc,
        pages,
        bookTitle: 'Heuristic Book',
      });
      expect(chapters).toHaveLength(2);
      expect(chapters[0]).toMatchObject({
        title: 'Chapter 1 First Principles',
        startPhysicalPage: 1,
        endPhysicalPage: 2,
        source: 'heuristic',
      });
      expect(chapters[1]).toMatchObject({
        title: 'Chapter 2 Synthesis',
        startPhysicalPage: 3,
        endPhysicalPage: 3,
        source: 'heuristic',
      });
    } finally {
      await heuristicOpened.destroy();
    }

    // 3. Whole-book fallback (no outline and no chapter headings)
    const fallbackPdf = buildValidPdfFixture({
      pages: [
        {
          lines: [
            { text: 'Just an ordinary essay paragraph.', y: 700, fontSize: 12 },
          ],
        },
        {
          lines: [
            { text: 'Another ordinary essay paragraph.', y: 700, fontSize: 12 },
          ],
        },
      ],
    });

    const fallbackOpened = await openPdfDocument(fallbackPdf);
    try {
      const overview = await readPdfDocumentOverview(fallbackOpened.doc);
      const pages = [];
      for (let p = 1; p <= overview.pageCount; p += 1) {
        pages.push(
          await extractNativePdfPage(
            fallbackOpened.doc,
            p,
            overview.printedPages[p - 1] ?? String(p),
          ),
        );
      }
      const chapters = await detectBookChapters({
        doc: fallbackOpened.doc,
        pages,
        bookTitle: 'Short Essay',
      });
      expect(chapters).toHaveLength(1);
      expect(chapters[0]).toMatchObject({
        title: 'Short Essay',
        startPhysicalPage: 1,
        endPhysicalPage: 2,
        startPrintedPage: '1',
        endPrintedPage: '2',
        source: 'fallback',
      });
    } finally {
      await fallbackOpened.destroy();
    }
  });

  it('produces strictly deterministic line ordering under baseline jitter and cycle-prone Y deltas across span permutations', async () => {
    // 1. Multi-line baseline jitter: identical output regardless of content-stream span order.
    const jitteredSpans = [
      { text: 'Alpha', x: 72, y: 720.0, fontSize: 12 },
      { text: 'Beta', x: 130, y: 721.2, fontSize: 12 },
      { text: 'Gamma', x: 185, y: 719.3, fontSize: 12 },
      { text: 'Delta', x: 250, y: 720.6, fontSize: 12 },
      { text: 'One', x: 72, y: 680.4, fontSize: 12 },
      { text: 'Two', x: 125, y: 679.2, fontSize: 12 },
      { text: 'Three', x: 175, y: 680.1, fontSize: 12 },
    ] as const;

    const jitterPermutations = [
      jitteredSpans,
      [...jitteredSpans].reverse(),
      [
        jitteredSpans[6]!,
        jitteredSpans[2]!,
        jitteredSpans[4]!,
        jitteredSpans[0]!,
        jitteredSpans[5]!,
        jitteredSpans[3]!,
        jitteredSpans[1]!,
      ],
    ];

    for (const lines of jitterPermutations) {
      const pdfBytes = buildValidPdfFixture({ pages: [{ lines }] });
      const opened = await openPdfDocument(pdfBytes);
      try {
        const page = await extractNativePdfPage(opened.doc, 1, '1');
        expect(page.paragraphs).toHaveLength(2);
        expect(page.paragraphs[0]!.text).toBe('Alpha Beta Gamma Delta');
        expect(page.paragraphs[1]!.text).toBe('One Two Three');
      } finally {
        await opened.destroy();
      }
    }

    // 2. Adversarial cycle for non-transitive tolerance comparators:
    //    |703-700|=3 <= 4.2, |700-697|=3 <= 4.2, |703-697|=6 > 4.2 with descending X.
    //    A strict weak ordering MUST yield identical canonicalText for all 6 permutations.
    const a = { text: 'TopRight', x: 260, y: 703, fontSize: 12 };
    const b = { text: 'MidCenter', x: 160, y: 700, fontSize: 12 };
    const c = { text: 'LowLeft', x: 72, y: 697, fontSize: 12 };
    const allSixPermutations = [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ];

    const outputs = new Set<string>();
    for (const lines of allSixPermutations) {
      const pdfBytes = buildValidPdfFixture({ pages: [{ lines }] });
      const opened = await openPdfDocument(pdfBytes);
      try {
        const page = await extractNativePdfPage(opened.doc, 1, '1');
        outputs.add(page.canonicalText);
      } finally {
        await opened.destroy();
      }
    }

    expect(outputs.size).toBe(1);
    expect([...outputs][0]).toBe('MidCenter TopRight LowLeft');
  });
});

describe('pdfjs runtime asset resolution', () => {
  it('resolves explicit and env asset roots with URL-safe separators and falls back to bundled pdfjs-dist assets', () => {
    const assetsRoot = makeTempDir('qiandu-pdfjs-assets-');
    const normalizedRoot = assetsRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const expected = {
      standardFontDataUrl: `${normalizedRoot}/standard_fonts/`,
      cMapUrl: `${normalizedRoot}/cmaps/`,
      wasmUrl: `${normalizedRoot}/wasm/`,
      iccUrl: `${normalizedRoot}/iccs/`,
    };

    expect(resolvePdfjsAssetUrls(assetsRoot, {})).toEqual(expected);
    expect(
      resolvePdfjsAssetUrls(undefined, {
        QIANDU_PDFJS_ASSETS_DIR: assetsRoot,
      }),
    ).toEqual(expected);
    // An explicit argument wins over the environment variable.
    expect(
      resolvePdfjsAssetUrls(assetsRoot, {
        QIANDU_PDFJS_ASSETS_DIR: join(assetsRoot, 'ignored'),
      }),
    ).toEqual(expected);

    // Path separators are normalized even when a relative override uses backslashes.
    const relativeOverride = ['relative', 'pdfjs assets'].join('\\');
    const normalizedOverride = resolvePdfjsAssetUrls(relativeOverride, {});
    expect(normalizedOverride.cMapUrl).toBe(
      `${resolve('relative', 'pdfjs assets').replace(/\\/g, '/')}/cmaps/`,
    );
    expect(normalizedOverride.cMapUrl).not.toContain('\\');

    // Without overrides, resolution dynamically falls back to bundled pdfjs-dist.
    const bundled = resolvePdfjsAssetUrls(undefined, {});
    const normalizedBundled = bundledPdfjsDir
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');
    expect(bundled).toEqual({
      standardFontDataUrl: `${normalizedBundled}/standard_fonts/`,
      cMapUrl: `${normalizedBundled}/cmaps/`,
      wasmUrl: `${normalizedBundled}/wasm/`,
      iccUrl: `${normalizedBundled}/iccs/`,
    });
  });

  it('treats blank env and override values as unset and falls back to bundled pdfjs-dist assets', async () => {
    const normalizedBundled = bundledPdfjsDir
      .replace(/\\/g, '/')
      .replace(/\/+$/, '');
    const expectedBundled = {
      standardFontDataUrl: `${normalizedBundled}/standard_fonts/`,
      cMapUrl: `${normalizedBundled}/cmaps/`,
      wasmUrl: `${normalizedBundled}/wasm/`,
      iccUrl: `${normalizedBundled}/iccs/`,
    };

    for (const blank of ['', '   ', '\t\n']) {
      expect(resolvePdfjsAssetUrls(blank, {})).toEqual(expectedBundled);
      expect(
        resolvePdfjsAssetUrls(undefined, { QIANDU_PDFJS_ASSETS_DIR: blank }),
      ).toEqual(expectedBundled);
      expect(
        resolvePdfjsAssetUrls(blank, { QIANDU_PDFJS_ASSETS_DIR: '' }),
      ).toEqual(expectedBundled);
    }

    // A blank env value must also fall back when decoding a CMap-dependent PDF.
    const previous = process.env.QIANDU_PDFJS_ASSETS_DIR;
    try {
      for (const blank of ['', '   ']) {
        process.env.QIANDU_PDFJS_ASSETS_DIR = blank;
        const opened = await openPdfDocument(buildExternalCMapPdf(), {
          pdfjsAssetsDir: blank,
        });
        try {
          const page = await extractNativePdfPage(opened.doc, 1, null);
          expect(page.hasNativeText).toBe(true);
          expect(page.canonicalText).toContain('目录');
        } finally {
          await opened.destroy();
        }
      }
    } finally {
      if (previous === undefined) {
        delete process.env.QIANDU_PDFJS_ASSETS_DIR;
      } else {
        process.env.QIANDU_PDFJS_ASSETS_DIR = previous;
      }
    }
  });

  it('opens a CMap-dependent PDF through the explicitly configured asset root', async () => {
    const assetsRoot = makeTempDir('qiandu-pdfjs-open-override-');
    mkdirSync(join(assetsRoot, 'standard_fonts'), { recursive: true });
    mkdirSync(join(assetsRoot, 'wasm'), { recursive: true });
    mkdirSync(join(assetsRoot, 'iccs'), { recursive: true });
    cpSync(join(bundledPdfjsDir, 'cmaps'), join(assetsRoot, 'cmaps'), {
      recursive: true,
    });

    const opened = await openPdfDocument(buildExternalCMapPdf(), {
      pdfjsAssetsDir: assetsRoot,
    });
    try {
      const page = await extractNativePdfPage(opened.doc, 1, null);
      expect(page.canonicalText).toContain('目录');
    } finally {
      await opened.destroy();
    }

    // An override root without cmaps yields no decoded text instead of silently using bundled cmaps.
    const emptyAssetsRoot = makeTempDir('qiandu-pdfjs-open-empty-');
    const emptyOpened = await openPdfDocument(buildExternalCMapPdf(), {
      pdfjsAssetsDir: emptyAssetsRoot,
    });
    try {
      const emptyPage = await extractNativePdfPage(emptyOpened.doc, 1, null);
      expect(emptyPage.hasNativeText).toBe(false);
      expect(emptyPage.canonicalText).not.toContain('目录');
    } finally {
      await emptyOpened.destroy();
    }
  });
});
