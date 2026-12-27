import { describe, expect, it } from 'vitest';
import type { BookChapterSummary } from '@qiandu/shared';
import {
  READER_VIEWPORT_REFERENCE_OFFSET_PX,
  computeScrollRatioForPage,
  computeScrollTopForPosition,
  computeVirtualWindow,
  findChapterForPage,
  matchPrintedPagePhysicalPage,
  resolvePrintedPageJump,
  resolveReaderKeyAction,
  resolveViewportPagePosition,
  shouldIgnoreReaderShortcut,
} from './reader-math.ts';

describe('reader-math pure helpers', () => {
  describe('computeVirtualWindow', () => {
    it('computes ±4 virtual window in the middle of a long book', () => {
      const win = computeVirtualWindow(20, 200, 4);
      expect(win).toEqual({
        startPage: 16,
        endPage: 24,
        pages: [16, 17, 18, 19, 20, 21, 22, 23, 24],
      });
    });

    it('clamps near start and end of document and handles short or empty books', () => {
      expect(computeVirtualWindow(1, 50)).toEqual({
        startPage: 1,
        endPage: 5,
        pages: [1, 2, 3, 4, 5],
      });
      expect(computeVirtualWindow(49, 50)).toEqual({
        startPage: 45,
        endPage: 50,
        pages: [45, 46, 47, 48, 49, 50],
      });
      expect(computeVirtualWindow(2, 3, 4)).toEqual({
        startPage: 1,
        endPage: 3,
        pages: [1, 2, 3],
      });
      expect(computeVirtualWindow(99, 3, 4)).toEqual({
        startPage: 1,
        endPage: 3,
        pages: [1, 2, 3],
      });
      expect(computeVirtualWindow(1, 0, 4)).toEqual({
        startPage: 0,
        endPage: 0,
        pages: [],
      });
    });
  });

  describe('resolvePrintedPageJump', () => {
    const pages = [
      { physicalPage: 1, printedPage: 'i' },
      { physicalPage: 2, printedPage: 'ii' },
      { physicalPage: 3, printedPage: 'iii' },
      { physicalPage: 4, printedPage: 'iv' },
      { physicalPage: 5, printedPage: '1' },
      { physicalPage: 6, printedPage: '2' },
      { physicalPage: 15, printedPage: '011' },
      { physicalPage: 16, printedPage: '12' },
      { physicalPage: 17, printedPage: 'A-1' },
    ];

    it('resolves Roman and Arabic printed page labels case-insensitively with optional prefixes', () => {
      expect(resolvePrintedPageJump('iv', pages, 20)).toBe(4);
      expect(resolvePrintedPageJump('IV', pages, 20)).toBe(4);
      expect(resolvePrintedPageJump('p. iv', pages, 20)).toBe(4);
      expect(resolvePrintedPageJump('12', pages, 20)).toBe(16);
      expect(resolvePrintedPageJump('012', pages, 20)).toBe(16);
      expect(resolvePrintedPageJump('11', pages, 20)).toBe(15);
      expect(resolvePrintedPageJump('011', pages, 20)).toBe(15);
      expect(resolvePrintedPageJump('p.12', pages, 20)).toBe(16);
      expect(resolvePrintedPageJump('第 12 页', pages, 20)).toBe(16);
      expect(resolvePrintedPageJump('a-1', pages, 20)).toBe(17);
    });

    it('falls back to physical page number when no printed label matches or explicit #physical syntax is used', () => {
      expect(resolvePrintedPageJump('19', pages, 20)).toBe(19);
      expect(resolvePrintedPageJump('#5', pages, 20)).toBe(5);
      expect(resolvePrintedPageJump('#12', pages, 20)).toBe(12);
      expect(resolvePrintedPageJump('10', [], 20)).toBe(10);
    });

    it('returns null for empty, non-matching, or out-of-range inputs', () => {
      expect(resolvePrintedPageJump('', pages, 20)).toBeNull();
      expect(resolvePrintedPageJump('   ', pages, 20)).toBeNull();
      expect(resolvePrintedPageJump('0', pages, 20)).toBeNull();
      expect(resolvePrintedPageJump('21', pages, 20)).toBeNull();
      expect(resolvePrintedPageJump('#99', pages, 20)).toBeNull();
      expect(resolvePrintedPageJump('xyz', pages, 20)).toBeNull();
    });

    it('matchPrintedPagePhysicalPage matches labels without falling back to physical page numbers', () => {
      expect(matchPrintedPagePhysicalPage('iv', pages, 20)).toBe(4);
      expect(matchPrintedPagePhysicalPage('IV', pages, 20)).toBe(4);
      expect(matchPrintedPagePhysicalPage('11', pages, 20)).toBe(15);
      expect(matchPrintedPagePhysicalPage('012', pages, 20)).toBe(16);
      expect(matchPrintedPagePhysicalPage('a-1', pages, 20)).toBe(17);
      // No physical page fallback when no printed label matches or list is empty.
      expect(matchPrintedPagePhysicalPage('19', pages, 20)).toBeNull();
      expect(matchPrintedPagePhysicalPage('10', [], 20)).toBeNull();
      expect(matchPrintedPagePhysicalPage('12', pages, 10)).toBeNull();
      expect(matchPrintedPagePhysicalPage('  ', pages, 20)).toBeNull();
    });
  });

  describe('findChapterForPage', () => {
    const chapters: BookChapterSummary[] = [
      {
        id: 'ch1',
        bookId: 'b1',
        chapterIndex: 0,
        title: 'Part I',
        level: 1,
        startPhysicalPage: 1,
        endPhysicalPage: 30,
        startPrintedPage: '1',
        endPrintedPage: '30',
        source: 'outline',
        confidence: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        sectionKind: 'content',
        kindSource: 'rule',
        kindConfidence: 0.5,
        kindDisagreement: false,
        prepEnabled: true,
        prepStartPhysicalPage: 1,
        prepEndPhysicalPage: 30,
      },
      {
        id: 'ch1-1',
        bookId: 'b1',
        chapterIndex: 1,
        title: 'Chapter 1',
        level: 2,
        startPhysicalPage: 5,
        endPhysicalPage: 15,
        startPrintedPage: '5',
        endPrintedPage: '15',
        source: 'outline',
        confidence: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        sectionKind: 'content',
        kindSource: 'rule',
        kindConfidence: 0.5,
        kindDisagreement: false,
        prepEnabled: true,
        prepStartPhysicalPage: 5,
        prepEndPhysicalPage: 15,
      },
    ];

    it('picks the most specific enclosing chapter for a physical page', () => {
      expect(findChapterForPage(2, chapters)?.id).toBe('ch1');
      expect(findChapterForPage(10, chapters)?.id).toBe('ch1-1');
      expect(findChapterForPage(25, chapters)?.id).toBe('ch1');
      expect(findChapterForPage(40, chapters)).toBeNull();
    });
  });

  describe('scroll ratio and keyboard shortcut guards', () => {
    it('computes and restores clamped scroll ratios cleanly across zoom changes', () => {
      const ratio = computeScrollRatioForPage(1350, 1000, 700);
      expect(ratio).toBeCloseTo(0.5, 4);

      // Zoom increases page height from 700px to 1050px at new top 1500px
      expect(computeScrollTopForPosition(1500, 1050, ratio)).toBeCloseTo(
        2025,
        2,
      );
      expect(computeScrollRatioForPage(900, 1000, 700)).toBe(0);
      expect(computeScrollRatioForPage(2000, 1000, 700)).toBe(1);
    });

    it('ignores keyboard shortcuts when IME composing or focus is inside editable controls', () => {
      expect(shouldIgnoreReaderShortcut(null, true)).toBe(true);
      expect(shouldIgnoreReaderShortcut(null, false)).toBe(false);
      expect(
        shouldIgnoreReaderShortcut(
          { tagName: 'INPUT' } as unknown as EventTarget,
          false,
        ),
      ).toBe(true);
      expect(
        shouldIgnoreReaderShortcut(
          { tagName: 'TEXTAREA' } as unknown as EventTarget,
          false,
        ),
      ).toBe(true);
      expect(
        shouldIgnoreReaderShortcut(
          { tagName: 'DIV', isContentEditable: true } as unknown as EventTarget,
          false,
        ),
      ).toBe(true);
      expect(
        shouldIgnoreReaderShortcut(
          {
            tagName: 'DIV',
            isContentEditable: false,
          } as unknown as EventTarget,
          false,
        ),
      ).toBe(false);
    });

    it('uses the same scrollTop + 56 reference offset for both bestPage and scrollRatio so near-bottom positions never snap forward on zoom/reload', () => {
      expect(READER_VIEWPORT_REFERENCE_OFFSET_PX).toBe(56);

      // Two stacked 1000px pages with a 28px gap at 100% zoom
      const pagesAt100 = [
        { physicalPage: 1, offsetTop: 64, offsetHeight: 1000 },
        { physicalPage: 2, offsetTop: 1092, offsetHeight: 1000 },
      ];

      // Near the bottom of page 1: scrollTop = 900 -> referenceY = 956 (inside page 1: 64..1064)
      // Previously clientHeight*0.28 picked page 2 while scrollTop+56 clamped ratio to 0 (snapping forward!).
      const pos = resolveViewportPagePosition(900, pagesAt100);
      expect(pos.physicalPage).toBe(1);
      expect(pos.scrollRatio).toBeCloseTo(0.892, 4);

      // Now zoom to 150% (page heights scale to 1500px): restoring must land at exact 0.892 on page 1!
      const pagesAt150 = [
        { physicalPage: 1, offsetTop: 64, offsetHeight: 1500 },
        { physicalPage: 2, offsetTop: 1592, offsetHeight: 1500 },
      ];
      const restoredScrollTop =
        computeScrollTopForPosition(
          pagesAt150[0]!.offsetTop,
          pagesAt150[0]!.offsetHeight,
          pos.scrollRatio,
        ) - READER_VIEWPORT_REFERENCE_OFFSET_PX;

      const roundTripped = resolveViewportPagePosition(
        restoredScrollTop,
        pagesAt150,
      );
      expect(roundTripped.physicalPage).toBe(1);
      expect(roundTripped.scrollRatio).toBeCloseTo(pos.scrollRatio, 4);
    });

    it('allows Escape to close open drawers/sidebars even when focus is inside an HUD input, while still blocking arrow navigation in inputs and during IME composition', () => {
      const inputTarget = { tagName: 'INPUT' } as unknown as EventTarget;

      // Escape inside HUD page-jump input closes open drawers/sidebars!
      expect(
        resolveReaderKeyAction(
          { key: 'Escape', target: inputTarget, isComposing: false },
          { chaptersOpen: true, sidebarOpen: false, pinned: false },
        ),
      ).toBe('close_chapters');
      expect(
        resolveReaderKeyAction(
          { key: 'Escape', target: inputTarget, isComposing: false },
          { chaptersOpen: false, sidebarOpen: true, pinned: false },
        ),
      ).toBe('close_sidebar');
      expect(
        resolveReaderKeyAction(
          { key: 'Escape', target: inputTarget, isComposing: false },
          { chaptersOpen: false, sidebarOpen: false, pinned: true },
        ),
      ).toBe('unpin_hud');

      // IME composition still blocks Escape so user can cancel composition safely
      expect(
        resolveReaderKeyAction(
          { key: 'Escape', target: inputTarget, isComposing: true },
          { chaptersOpen: false, sidebarOpen: true, pinned: false },
        ),
      ).toBeNull();

      // Arrow keys inside input remain blocked (no accidental page flip while editing page number)
      expect(
        resolveReaderKeyAction(
          { key: 'ArrowRight', target: inputTarget, isComposing: false },
          { chaptersOpen: false, sidebarOpen: false, pinned: false },
        ),
      ).toBeNull();

      // Already-handled events (e.g. sidebar separator ArrowLeft/ArrowRight resize) must not flip pages
      expect(
        resolveReaderKeyAction(
          {
            key: 'ArrowLeft',
            target: { tagName: 'DIV' } as unknown as EventTarget,
            isComposing: false,
            defaultPrevented: true,
          },
          { chaptersOpen: false, sidebarOpen: true, pinned: false },
        ),
      ).toBeNull();
    });
  });
});
