import { describe, expect, it } from 'vitest';
import type {
  BookChapterSummary,
  BookPageLayer,
  NoteRecord,
} from '@qiandu/shared';
import { computeFallbackBandRect } from './reader-highlight-rects.ts';
import {
  buildMarginTrackTicks,
  computeClientNeedsReanchorIds,
  groupNotesByPhysicalPage,
  relocatePageNotes,
  sortNotesByBookPosition,
  type PageTextLayers,
} from './reader-note-relocation.ts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ReaderSelectionToolbar } from './ReaderSelectionToolbar.tsx';
import { DialogueDrawerProvider } from '../dialogue/DialogueDrawerProvider.tsx';

function makeQuoteNote(
  overrides: Partial<NoteRecord> & {
    startOffset: number;
    endOffset: number;
    quote: string;
    layerType?: 'native' | 'ocr';
    physicalPage?: number;
    body?: string;
    contextBefore?: string;
    contextAfter?: string;
  },
): NoteRecord {
  return {
    id: `note_${Math.random().toString(36).slice(2)}`,
    bookId: 'book_test',
    type: 'margin',
    body: overrides.body ?? '',
    category: null,
    anchor: {
      kind: 'quote',
      physicalPage: overrides.physicalPage ?? 1,
      printedPage: '1',
      layerType: overrides.layerType ?? 'native',
      startOffset: overrides.startOffset,
      endOffset: overrides.endOffset,
      quote: overrides.quote,
      contextBefore: overrides.contextBefore ?? '',
      contextAfter: overrides.contextAfter ?? '',
    },
    regionBox: null,
    cropImageUrl: null,
    anchorStatus: 'anchored',
    createdAt: '2026-12-14T10:00:00.000Z',
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

const NATIVE_TEXT = 'The quick brown fox jumps over the lazy dog';
const OCR_TEXT = 'Scanned page text with distinct OCR wording';

const nativeOnlyLayers: PageTextLayers = {
  physicalPage: 1,
  nativeCanonicalText: NATIVE_TEXT,
};

const ocrOnlyLayers: PageTextLayers = {
  physicalPage: 1,
  ocrCanonicalText: OCR_TEXT,
};

const dualLayers: PageTextLayers = {
  physicalPage: 1,
  nativeCanonicalText: NATIVE_TEXT,
  ocrCanonicalText: OCR_TEXT,
};

describe('relocatePageNotes — mandatory pre-render relocation', () => {
  it('relocates a pure highlight (body empty) at exact offsets', () => {
    const highlight = makeQuoteNote({
      startOffset: 4,
      endOffset: 9,
      quote: 'quick',
      body: '',
    });
    const results = relocatePageNotes([highlight], nativeOnlyLayers);
    expect(results).toHaveLength(1);
    expect(results[0]!.relocation.status).toBe('anchored');
    expect(results[0]!.relocation.stage).toBe('exact_offset');
  });

  it('marks note as needs_reanchor when quote is gone', () => {
    const note = makeQuoteNote({
      startOffset: 0,
      endOffset: 5,
      quote: 'xyzzy',
    });
    const results = relocatePageNotes([note], nativeOnlyLayers);
    expect(results).toHaveLength(1);
    expect(results[0]!.relocation.status).toBe('needs_reanchor');
    expect(results[0]!.relocation.stage).toBe('failed');
  });

  it('filters out notes for other pages', () => {
    const note = makeQuoteNote({
      startOffset: 0,
      endOffset: 3,
      quote: 'The',
      physicalPage: 2,
    });
    const results = relocatePageNotes([note], nativeOnlyLayers);
    expect(results).toHaveLength(0);
  });

  it('filters out chapter-anchored notes', () => {
    const chNote: NoteRecord = {
      id: 'note_ch',
      bookId: 'b',
      type: 'margin',
      body: 'Chapter thoughts',
      category: null,
      anchor: { kind: 'chapter', chapterId: 'ch1' },
      regionBox: null,
      cropImageUrl: null,
      anchorStatus: 'anchored',
      createdAt: '2026-12-14T10:00:00.000Z',
      updatedAt: '2026-12-14T10:00:00.000Z',
    };
    const results = relocatePageNotes([chNote], nativeOnlyLayers);
    expect(results).toHaveLength(0);
  });
});

describe('relocatePageNotes — strict native/ocr dual-layer isolation', () => {
  it('returns needs_reanchor (NEVER skips and NEVER cross-relocates) when native layer is missing even if ocr layer has the same text', () => {
    const note = makeQuoteNote({
      startOffset: 4,
      endOffset: 9,
      quote: 'quick',
      layerType: 'native',
    });
    const results = relocatePageNotes([note], {
      physicalPage: 1,
      ocrCanonicalText: NATIVE_TEXT,
    });
    expect(results).toHaveLength(1);
    expect(results[0]!.relocation.status).toBe('needs_reanchor');
    expect(results[0]!.relocation.stage).toBe('failed');
    expect(results[0]!.relocation.reason).toBe('layer_missing');
  });

  it('returns needs_reanchor when ocr layer is missing even if native layer has the same text', () => {
    const note = makeQuoteNote({
      startOffset: 4,
      endOffset: 9,
      quote: 'quick',
      layerType: 'ocr',
    });
    const results = relocatePageNotes([note], nativeOnlyLayers);
    expect(results).toHaveLength(1);
    expect(results[0]!.relocation.status).toBe('needs_reanchor');
    expect(results[0]!.relocation.stage).toBe('failed');
    expect(results[0]!.relocation.reason).toBe('layer_missing');
  });

  it('relocates both native and ocr notes on the same page strictly against their matching layer', () => {
    const nativeNote = makeQuoteNote({
      startOffset: 4,
      endOffset: 9,
      quote: 'quick',
      layerType: 'native',
    });
    const ocrNote = makeQuoteNote({
      startOffset: 23,
      endOffset: 31,
      quote: 'distinct',
      layerType: 'ocr',
    });
    const results = relocatePageNotes([nativeNote, ocrNote], dualLayers);
    expect(results).toHaveLength(2);
    expect(results[0]!.relocation.status).toBe('anchored');
    expect(results[0]!.canonicalText).toBe(NATIVE_TEXT);
    expect(results[1]!.relocation.status).toBe('anchored');
    expect(results[1]!.canonicalText).toBe(OCR_TEXT);
  });

  it('relocates ocr-layer note against ocr-only page', () => {
    const note = makeQuoteNote({
      startOffset: 0,
      endOffset: 7,
      quote: 'Scanned',
      layerType: 'ocr',
    });
    const results = relocatePageNotes([note], ocrOnlyLayers);
    expect(results).toHaveLength(1);
    expect(results[0]!.relocation.status).toBe('anchored');
  });
});

describe('buildMarginTrackTicks', () => {
  it('returns empty for pure highlights (empty body)', () => {
    const note = makeQuoteNote({
      startOffset: 4,
      endOffset: 9,
      quote: 'quick',
      body: '',
    });
    const relocated = relocatePageNotes([note], nativeOnlyLayers);
    const ticks = buildMarginTrackTicks(relocated, 1000, NATIVE_TEXT.length);
    expect(ticks).toHaveLength(0);
  });

  it('creates one tick per annotated note when far apart', () => {
    const note1 = makeQuoteNote({
      startOffset: 0,
      endOffset: 3,
      quote: 'The',
      body: 'First',
    });
    const note2 = makeQuoteNote({
      startOffset: 35,
      endOffset: 39,
      quote: 'lazy',
      body: 'Second',
    });
    const relocated = relocatePageNotes([note1, note2], nativeOnlyLayers);
    const ticks = buildMarginTrackTicks(relocated, 1000, NATIVE_TEXT.length);
    expect(ticks).toHaveLength(2);
    expect(ticks[0]!.count).toBe(1);
    expect(ticks[1]!.count).toBe(1);
  });

  it('merges nearby annotations into one tick with count badge', () => {
    const note1 = makeQuoteNote({
      id: 'n1',
      startOffset: 4,
      endOffset: 9,
      quote: 'quick',
      body: 'First annotation',
    });
    const note2 = makeQuoteNote({
      id: 'n2',
      startOffset: 10,
      endOffset: 15,
      quote: 'brown',
      body: 'Second annotation',
    });
    const relocated = relocatePageNotes([note1, note2], nativeOnlyLayers);
    const ticks = buildMarginTrackTicks(
      relocated,
      1000,
      NATIVE_TEXT.length,
      0.2,
    );
    expect(ticks).toHaveLength(1);
    expect(ticks[0]!.count).toBe(2);
    expect(ticks[0]!.noteIds).toEqual(['n1', 'n2']);
  });

  it('uses measured DOM vertical fractions when provided', () => {
    const note1 = makeQuoteNote({
      id: 'm1',
      startOffset: 4,
      endOffset: 9,
      quote: 'quick',
      body: 'A',
    });
    const note2 = makeQuoteNote({
      id: 'm2',
      startOffset: 35,
      endOffset: 39,
      quote: 'lazy',
      body: 'B',
    });
    const relocated = relocatePageNotes([note1, note2], nativeOnlyLayers);
    const fractions = new Map<string, number>([
      ['m1', 0.42],
      ['m2', 0.43],
    ]);
    const ticks = buildMarginTrackTicks(
      relocated,
      1000,
      NATIVE_TEXT.length,
      0.03,
      fractions,
    );
    expect(ticks).toHaveLength(1);
    expect(ticks[0]!.count).toBe(2);
    expect(ticks[0]!.verticalFraction).toBeCloseTo(0.42, 2);
  });

  it('excludes needs_reanchor notes from ticks', () => {
    const note = makeQuoteNote({
      startOffset: 0,
      endOffset: 5,
      quote: 'xyzzy',
      body: 'Some note',
    });
    const relocated = relocatePageNotes([note], nativeOnlyLayers);
    const ticks = buildMarginTrackTicks(relocated, 1000, NATIVE_TEXT.length);
    expect(ticks).toHaveLength(0);
  });
});

describe('code-review frontend regressions', () => {
  it('computeFallbackBandRect converts bottom-up PDF Y coordinates to top-down and maps canonical offsets to raw paragraphs', () => {
    // Raw text has 4 leading spaces + ﬁ ligature before paragraph 2
    const rawCanonical = '    ﬁrst paragraph text. Second paragraph near top.';
    const pageLayer: BookPageLayer = {
      bookId: 'b1',
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      canonicalText: rawCanonical,
      hasNativeText: true,
      charCount: rawCanonical.length,
      width: 600,
      height: 800,
      paragraphs: [
        {
          index: 0,
          text: 'ﬁrst paragraph text.',
          startOffset: 4,
          endOffset: 24,
          yTop: 720, // near TOP of page in bottom-up PDF coordinates (1 - 720/800 = 0.10)
          yBottom: 700,
          fontSize: 12,
          lineCount: 1,
        },
        {
          index: 1,
          text: 'Second paragraph near top.',
          startOffset: 25,
          endOffset: 51,
          yTop: 120, // near BOTTOM of page in bottom-up PDF coordinates (1 - 120/800 = 0.85)
          yBottom: 100,
          fontSize: 12,
          lineCount: 1,
        },
      ],
      extractedAt: '2026-12-14T10:00:00.000Z',
    };

    // Canonical text is 'first paragraph text. Second paragraph near top.'
    // 'first' starts at canonical offset 0 -> raw offset 4 (paragraph 0, yTop = 720 -> topNorm = 0.10)
    const noteTop = makeQuoteNote({
      startOffset: 0,
      endOffset: 5,
      quote: 'first',
    });
    const relocatedTop = relocatePageNotes([noteTop], {
      physicalPage: 1,
      nativeCanonicalText: rawCanonical,
    })[0]!;
    const rectsTop = computeFallbackBandRect(relocatedTop, pageLayer, 600, 800);
    expect(rectsTop).toHaveLength(1);
    expect(rectsTop[0]!.top).toBeCloseTo(80, 1); // 0.10 * 800 = 80 (top of page, NOT 720!)
    expect(rectsTop[0]!.height).toBeCloseTo(32, 1); // (720-700+12)/800 * 800 = 32

    // 'Second' starts at canonical offset 22 -> raw offset 25 (paragraph 1, yTop = 120 -> topNorm = 0.85)
    const noteBottom = makeQuoteNote({
      startOffset: 22,
      endOffset: 28,
      quote: 'Second',
    });
    const relocatedBottom = relocatePageNotes([noteBottom], {
      physicalPage: 1,
      nativeCanonicalText: rawCanonical,
    })[0]!;
    const rectsBottom = computeFallbackBandRect(
      relocatedBottom,
      pageLayer,
      600,
      800,
    );
    expect(rectsBottom).toHaveLength(1);
    expect(rectsBottom[0]!.top).toBeCloseTo(680, 1); // 0.85 * 800 = 680
  });

  it.each([
    ['abcdefgh', false, null, ''],
    ['abcdefg', false, null, '至少选中 8'],
    ['abcdefgh', true, null, '离线只读'],
    ['abcdefgh', false, 'ai_off', '全局 AI 已关闭'],
    ['abcdefgh', false, 'book_not_authorized', '本书未授权原文外发'],
  ] as const)(
    'gates selection %s offline=%s reason=%s',
    (text, offline, reason, label) => {
      const action = () => undefined;
      const html = renderToStaticMarkup(
        createElement(DialogueDrawerProvider, {
          offline,
          children: createElement(ReaderSelectionToolbar, {
            bookId: 'book',
            capability: { available: !reason, reason },
            selection: {
              rawText: text,
              copyText: text,
              canonicalText: text,
              anchors: [
                {
                  physicalPage: 1,
                  printedPage: '1',
                  layerType: 'native',
                  startOffset: 0,
                  endOffset: text.length,
                  quote: text,
                  contextBefore: '',
                  contextAfter: '',
                },
              ],
              wasSplit: false,
              toolbarPosition: { top: 0, left: 0, placement: 'above' },
            },
            isOffline: offline,
            isRebinding: false,
            onHighlight: action,
            onAnnotate: action,
            onCopy: action,
            onConfirmRebind: action,
            onCancelRebind: action,
          }),
        }),
      );
      if (!offline) {
        expect(html).toContain('划线');
        expect(html).toContain('批注');
      }
      expect(html).toContain('查询');
      expect(html).toContain(label);
      expect(
        html
          .match(/<button[^>]+data-toolbar-action="query"[^>]*>/)?.[0]
          ?.includes('disabled=""'),
      ).toBe(!!label);
    },
  );

  it('computeClientNeedsReanchorIds waits for layersLoaded and flags client-detected needs_reanchor notes', () => {
    const driftedNote = makeQuoteNote({
      id: 'n_drifted',
      startOffset: 0,
      endOffset: 5,
      quote: 'missing_quote',
      anchorStatus: 'anchored',
    });
    const emptyLayers = new Map<number, BookPageLayer>();

    // Before layers finish loading, do NOT flash false needs_reanchor
    expect(
      computeClientNeedsReanchorIds(
        [driftedNote],
        emptyLayers,
        emptyLayers,
        false,
      ).has('n_drifted'),
    ).toBe(false);

    // Once layers are loaded, client pre-render relocation detects needs_reanchor
    expect(
      computeClientNeedsReanchorIds(
        [driftedNote],
        emptyLayers,
        emptyLayers,
        true,
      ).has('n_drifted'),
    ).toBe(true);
  });

  it('sortNotesByBookPosition and groupNotesByPhysicalPage preserve canonical book order', () => {
    const chapters: BookChapterSummary[] = [
      {
        id: 'ch2',
        bookId: 'b',
        chapterIndex: 1,
        title: 'Ch 2',
        level: 1,
        startPhysicalPage: 5,
        endPhysicalPage: 10,
        startPrintedPage: '5',
        endPrintedPage: '10',
        source: 'outline',
        confidence: 1,
        createdAt: '2026-12-14T10:00:00.000Z',
        sectionKind: 'content',
        kindSource: 'rule',
        kindConfidence: 0.5,
        kindDisagreement: false,
        prepEnabled: true,
        prepStartPhysicalPage: 5,
        prepEndPhysicalPage: 10,
      },
    ];
    const p3Note = makeQuoteNote({
      id: 'p3',
      physicalPage: 3,
      startOffset: 10,
      endOffset: 15,
      quote: 'alpha',
    });
    const p1Late = makeQuoteNote({
      id: 'p1_late',
      physicalPage: 1,
      startOffset: 20,
      endOffset: 25,
      quote: 'beta',
    });
    const p1Early = makeQuoteNote({
      id: 'p1_early',
      physicalPage: 1,
      startOffset: 4,
      endOffset: 9,
      quote: 'quick',
    });
    const chNote: NoteRecord = {
      id: 'ch_note',
      bookId: 'b',
      type: 'margin',
      body: 'Ch2 thought',
      category: null,
      anchor: { kind: 'chapter', chapterId: 'ch2' },
      regionBox: null,
      cropImageUrl: null,
      anchorStatus: 'anchored',
      createdAt: '2026-12-14T10:00:00.000Z',
      updatedAt: '2026-12-14T10:00:00.000Z',
    };

    const sorted = sortNotesByBookPosition(
      [chNote, p3Note, p1Late, p1Early],
      chapters,
    );
    expect(sorted.map((n) => n.id)).toEqual([
      'p1_early',
      'p1_late',
      'p3',
      'ch_note',
    ]);

    const grouped = groupNotesByPhysicalPage(sorted);
    expect(grouped.get(1)?.map((n) => n.id)).toEqual(['p1_early', 'p1_late']);
    expect(grouped.get(3)?.map((n) => n.id)).toEqual(['p3']);
  });
});
