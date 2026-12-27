import { describe, expect, it } from 'vitest';
import {
  MIN_HIGHLIGHT_CHARS,
  splitCrossPageSelection,
  type BookPageLayer,
} from '@qiandu/shared';
import {
  computeToolbarPosition,
  locateSelectionOffsetsInCanonical,
  readCurrentSelection,
  scheduleSelectionRetry,
  shouldClearSelectionOnScroll,
  tryResolveOcrWordBoxOffsets,
} from './reader-selection.ts';

function makeSelection(text: string, collapsed = false): Selection {
  return {
    toString: () => text,
    isCollapsed: collapsed,
    rangeCount: collapsed ? 0 : 1,
  } as unknown as Selection;
}

describe('readCurrentSelection', () => {
  it('returns null for null selection', () => {
    expect(readCurrentSelection(() => null)).toBeNull();
  });

  it('returns null for collapsed selection', () => {
    expect(readCurrentSelection(() => makeSelection('', true))).toBeNull();
  });

  it('returns null for whitespace-only selection', () => {
    expect(readCurrentSelection(() => makeSelection('   '))).toBeNull();
  });

  it('returns text and rangeCount for valid selection', () => {
    const result = readCurrentSelection(() => makeSelection('hello world'));
    expect(result).not.toBeNull();
    expect(result!.text).toBe('hello world');
    expect(result!.rangeCount).toBe(1);
  });
});

describe('scheduleSelectionRetry — next-frame anti-empty-read', () => {
  it('calls onResult with text after one frame when selection is populated', () => {
    const getSelection = () => makeSelection('found text');
    const results: Array<string | null> = [];
    let rafCb: FrameRequestCallback | null = null;
    const raf = (cb: FrameRequestCallback): number => {
      rafCb = cb;
      return 1;
    };

    scheduleSelectionRetry(getSelection, (text) => results.push(text), raf);

    rafCb!(0);
    expect(results).toEqual(['found text']);
  });

  it('does not call onResult after cleanup cancels the frame', () => {
    const getSelection = () => makeSelection('text');
    const results: Array<string | null> = [];
    let rafCb: FrameRequestCallback | null = null;

    const raf = (cb: FrameRequestCallback): number => {
      rafCb = cb;
      return 42;
    };

    const origCancel = globalThis.cancelAnimationFrame;
    globalThis.cancelAnimationFrame = () => {};

    const cleanup = scheduleSelectionRetry(
      getSelection,
      (text) => results.push(text),
      raf,
    );
    cleanup();
    rafCb!(0);

    expect(results).toHaveLength(0);
    globalThis.cancelAnimationFrame = origCancel;
  });
});

describe('locateSelectionOffsetsInCanonical', () => {
  it('locates a unique exact substring cleanly', () => {
    const page = 'Deep reading builds durable mental models over time.';
    const res = locateSelectionOffsetsInCanonical({
      pageCanonicalText: page,
      selectedText: 'durable mental models',
    });
    expect(res).toEqual({ startOffset: 20, endOffset: 41 });
    expect(page.slice(res!.startOffset, res!.endOffset)).toBe(
      'durable mental models',
    );
  });

  it('disambiguates duplicate phrases using before/after context', () => {
    const page = 'Alpha note first. Beta note second. Gamma note third.';
    const res = locateSelectionOffsetsInCanonical({
      pageCanonicalText: page,
      selectedText: 'note',
      beforeText: 'Beta ',
      afterText: ' second.',
    });
    expect(res).toEqual({ startOffset: 23, endOffset: 27 });
    expect(page.slice(res!.startOffset, res!.endOffset)).toBe('note');
  });

  it('falls back to whitespace-tolerant matching when PDF.js span breaks differ', () => {
    const page = '潜读系统强调深度阅读与主动回忆。';
    const res = locateSelectionOffsetsInCanonical({
      pageCanonicalText: page,
      selectedText: '深度 阅读 与 主动',
    });
    expect(res).not.toBeNull();
    expect(page.slice(res!.startOffset, res!.endOffset)).toBe('深度阅读与主动');
  });
});

describe('cross-page slice splitting and single-character highlights', () => {
  it('allows single-char highlights', () => {
    expect(MIN_HIGHLIGHT_CHARS).toBe(1);
  });

  it('splits cross-page slices into distinct per-page anchors with wasSplit=true', () => {
    const res = splitCrossPageSelection([
      {
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        pageCanonicalText: 'First page ending sentence.',
        startOffset: 11,
        endOffset: 27,
      },
      {
        physicalPage: 2,
        printedPage: '2',
        layerType: 'native',
        pageCanonicalText: 'Second page opening sentence.',
        startOffset: 0,
        endOffset: 19,
      },
    ]);
    expect(res.wasSplit).toBe(true);
    expect(res.anchors).toHaveLength(2);
    expect(res.anchors[0]!.physicalPage).toBe(1);
    expect(res.anchors[1]!.physicalPage).toBe(2);
  });
});

describe('computeToolbarPosition', () => {
  it('places toolbar above selection when room exists and clamps horizontally inside viewport', () => {
    const pos = computeToolbarPosition(
      { top: 200, left: 10, bottom: 224, right: 60, width: 50, height: 24 },
      { width: 720, height: 900 },
    );
    expect(pos.placement).toBe('above');
    expect(pos.top).toBe(146);
    expect(pos.left).toBe(12);
  });

  it('flips below selection when too close to top HUD', () => {
    const pos = computeToolbarPosition(
      { top: 40, left: 400, bottom: 64, right: 520, width: 120, height: 24 },
      { width: 1024, height: 800 },
    );
    expect(pos.placement).toBe('below');
    expect(pos.top).toBe(74);
  });
});

describe('tryResolveOcrWordBoxOffsets — Element boundary handling', () => {
  it('excludes the next word box when endContainer is an Element with endOffset === 0', () => {
    class FakeElement {
      readonly nodeType = 1;
      readonly attrs: Record<string, string>;
      readonly childNodes: unknown[];
      previousElementSibling: FakeElement | null = null;
      nextElementSibling: FakeElement | null = null;
      constructor(attrs: Record<string, string>, childNodes: unknown[] = []) {
        this.attrs = attrs;
        this.childNodes = childNodes;
      }
      hasAttribute(name: string): boolean {
        return name in this.attrs;
      }
      getAttribute(name: string): string | null {
        return this.attrs[name] ?? null;
      }
      closest(sel: string): FakeElement | null {
        if (sel.includes('data-ocr-start') && 'data-ocr-start' in this.attrs) {
          return this;
        }
        return null;
      }
      querySelector(): null {
        return null;
      }
    }

    const origElement = globalThis.Element;
    const origNode = globalThis.Node;
    (globalThis as unknown as { Element: unknown }).Element = FakeElement;
    (globalThis as unknown as { Node: unknown }).Node = { TEXT_NODE: 3 };

    try {
      const box1 = new FakeElement(
        { 'data-ocr-start': '0', 'data-ocr-end': '5' },
        [{ nodeType: 3, nodeValue: 'Hello' }],
      );
      const box2 = new FakeElement(
        { 'data-ocr-start': '6', 'data-ocr-end': '11' },
        [{ nodeType: 3, nodeValue: 'world' }],
      );
      box1.nextElementSibling = box2;
      box2.previousElementSibling = box1;

      const ocrLayer: BookPageLayer = {
        bookId: 'b1',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'ocr',
        canonicalText: 'Hello world',
        paragraphs: [],
        hasNativeText: false,
        charCount: 11,
        width: 200,
        height: 200,
        extractedAt: '2026-12-14T10:00:00.000Z',
      };

      // Selection starts at box1[0] and ends at Element box2 with endOffset === 0 -> MUST ONLY cover 'Hello' [0, 5)
      const range = {
        startContainer: box1,
        startOffset: 0,
        endContainer: box2,
        endOffset: 0,
      } as unknown as Range;

      const offsets = tryResolveOcrWordBoxOffsets(range, ocrLayer);
      expect(offsets).toEqual({ startOffset: 0, endOffset: 5 });
    } finally {
      (globalThis as unknown as { Element: unknown }).Element = origElement;
      (globalThis as unknown as { Node: unknown }).Node = origNode;
    }
  });
});

describe('shouldClearSelectionOnScroll', () => {
  it('ignores scroll events when no selection scroll origin is recorded', () => {
    expect(shouldClearSelectionOnScroll(null, { top: 1085, left: 0 })).toBe(
      false,
    );
  });

  it('ignores stale queued scroll events at the same scroll position', () => {
    expect(
      shouldClearSelectionOnScroll(
        { top: 1085, left: 0 },
        { top: 1085, left: 0 },
      ),
    ).toBe(false);
  });

  it('clears the selection when vertical or horizontal scroll offset changes', () => {
    expect(
      shouldClearSelectionOnScroll(
        { top: 1085, left: 0 },
        { top: 1120, left: 0 },
      ),
    ).toBe(true);
    expect(
      shouldClearSelectionOnScroll(
        { top: 1085, left: 0 },
        { top: 1085, left: 24 },
      ),
    ).toBe(true);
  });
});
