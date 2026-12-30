import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { NoteRecord } from '@qiandu/shared';
import { arePdfPageCanvasPropsEqual, PdfPageCanvas } from './PdfPageCanvas.tsx';
import type { PDFDocumentProxy } from './pdfjs-runtime.ts';
import {
  detectTextContentCropOverflow,
  findHitNoteHighlight,
} from './usePdfPageCanvasController.ts';

type PageProps = ComponentProps<typeof PdfPageCanvas>;
const timestamp = '2026-12-26T12:00:00.000Z';
const page = { bookId: 'book', physicalPage: 8, printedPage: '6' };
const props: PageProps = {
  ...page,
  pdfDocument: {} as PDFDocumentProxy,
  isInWindow: true,
  zoom: 125,
  basePageWidth: 480,
  aspectRatio: 1.5,
};

function renderPage(overrides: Partial<PageProps>) {
  return renderToStaticMarkup(
    createElement(PdfPageCanvas, { ...props, ...overrides }),
  );
}

const note: NoteRecord = {
  id: 'first',
  bookId: page.bookId,
  type: 'margin',
  body: 'A note',
  category: null,
  anchor: {
    kind: 'quote',
    physicalPage: page.physicalPage,
    printedPage: page.printedPage,
    layerType: 'native',
    startOffset: 0,
    endOffset: 5,
    quote: 'Hello',
    contextBefore: '',
    contextAfter: ' world',
  },
  regionBox: null,
  cropImageUrl: null,
  anchorStatus: 'anchored',
  createdAt: timestamp,
  updatedAt: timestamp,
};

describe('PdfPageCanvas', () => {
  it('reserves the zoomed page dimensions outside the virtual window', () => {
    const html = renderPage({ isInWindow: false });
    expect(html).toContain('data-physical-page="8"');
    expect(html).toContain('data-printed-page="6"');
    expect(html).toContain('data-page-virtualized="placeholder"');
    expect(html).toContain(
      'data-page-placeholder="true" style="width:600px;height:900px"',
    );
    expect(html).not.toContain('qiandu-pdf-stage');
    expect(html).toContain('— 6 —');
  });

  it('renders both tracks and groups colocated notes on the visible page', () => {
    const html = renderPage({
      nativeLayer: {
        ...page,
        layerType: 'native',
        canonicalText: 'Hello world',
        paragraphs: [],
        hasNativeText: true,
        charCount: 11,
        width: 480,
        height: 720,
        extractedAt: timestamp,
      },
      notes: [note, { ...note, id: 'second' }],
    });
    expect(html).toContain('data-page-virtualized="rendered"');
    expect(html).toContain('qiandu-pdf-stage');
    expect(html).toContain('--total-scale-factor:1');
    expect(html).toContain('qiandu-pdf-canvas-surface');
    expect(html).toContain('class="textLayer"');
    expect(html).toContain('data-margin-track="inner"');
    expect(html).toContain('data-margin-tick="first"');
    expect(html).toContain('data-margin-tick-count="2"');
    expect(html).toContain('aria-label="第 6 页此处有 2 条批注"');
    expect(html).toContain('data-margin-track="outer"');
  });

  it('offers chapter actions when the page ends a chapter', () => {
    const html = renderPage({
      endingChapter: {
        id: 'chapter',
        bookId: page.bookId,
        chapterIndex: 0,
        title: 'First chapter',
        level: 1,
        startPhysicalPage: 3,
        endPhysicalPage: page.physicalPage,
        startPrintedPage: '1',
        endPrintedPage: page.printedPage,
        source: 'outline',
        confidence: 1,
        createdAt: timestamp,
        sectionKind: 'content',
        kindSource: 'rule',
        kindConfidence: 1,
        kindDisagreement: false,
        prepEnabled: true,
        prepStartPhysicalPage: null,
        prepEndPhysicalPage: null,
      },
      onOpenChapterThought: vi.fn(),
    });
    expect(html).toContain('data-chapter-end-thought="chapter"');
    expect(html).toContain('First chapter');
    expect(html).toContain('记录本章想法');
    expect(html).not.toContain('进入本章读后回顾');
    expect(html).not.toContain('一键带入对话探讨');
  });

  it('wraps stage in cropped viewport when crop is enabled on non-exempted pages and shows exemption badge on wide pages', () => {
    const cropMargins = {
      schemaVer: 1 as const,
      odd: { top: 0.1, right: 0.05, bottom: 0.1, left: 0.15 },
      even: { top: 0.1, right: 0.15, bottom: 0.1, left: 0.05 },
      exemptedPages: [1, 8],
      sampledPageCount: 20,
      computedAt: timestamp,
    };

    // Page 8 is exempted -> full viewport + subtle exemption badge
    const exemptedHtml = renderPage({
      physicalPage: 8,
      cropEnabled: true,
      cropMargins,
    });
    expect(exemptedHtml).not.toContain('data-crop-viewport="true"');
    expect(exemptedHtml).toContain('本页宽幅已自动保留全页');

    // Page 7 is non-exempted odd page -> cropped viewport wrapper
    const croppedHtml = renderPage({
      physicalPage: 7,
      cropEnabled: true,
      cropMargins,
    });
    expect(croppedHtml).toContain('data-crop-viewport="true"');
    expect(croppedHtml).toContain('qiandu-pdf-stage');
    expect(croppedHtml).not.toContain('本页宽幅已自动保留全页');
  });
});

it('memoizes by document, callback and note identity even when the note list is rebuilt', () => {
  const previous = { ...props, notes: [note], onSelectNote: vi.fn() };
  expect(arePdfPageCanvasPropsEqual(props, { ...props, notes: [] })).toBe(true);
  expect(
    arePdfPageCanvasPropsEqual(previous, { ...previous, notes: [note] }),
  ).toBe(true);
  for (const change of [
    { notes: [{ ...note }] },
    { pdfDocument: {} as PDFDocumentProxy },
    { onSelectNote: vi.fn() },
    { isInWindow: false },
    { zoom: 100 },
  ]) {
    expect(
      arePdfPageCanvasPropsEqual(previous, { ...previous, ...change }),
    ).toBe(false);
  }
});

it('selects the first matching highlight up to and including three pixels beyond each edge', () => {
  const rect = { left: 10, top: 20, width: 30, height: 10 };
  const highlights = [
    {
      noteId: 'first',
      verticalFraction: 0.2,
      rects: [{ ...rect, top: 60 }, rect],
    },
    { noteId: 'second', verticalFraction: 0.2, rects: [rect] },
  ];
  const hit = (x: number, y: number) =>
    findHitNoteHighlight(highlights, x, y, 3)?.noteId;
  expect(hit(7, 17)).toBe('first');
  expect(hit(43, 33)).toBe('first');
  expect(hit(6.99, 25)).toBeUndefined();
  expect(hit(43.01, 25)).toBeUndefined();
  expect(hit(20, 16.99)).toBeUndefined();
  expect(hit(20, 33.01)).toBeUndefined();
});

it('detects runtime text-content crop overflow while ignoring top/bottom header and footer bands', () => {
  const viewport = { width: 1000, height: 1000 };
  const margins = { top: 0.1, right: 0.15, bottom: 0.1, left: 0.15 };

  // Wide header inside top 12% noise band -> ignored
  expect(
    detectTextContentCropOverflow(
      [
        {
          str: 'Running Header',
          transform: [1, 0, 0, 1, 20, 960],
          width: 950,
          height: 12,
        },
      ],
      viewport,
      margins,
    ),
  ).toBe(false);

  // Body text inside margins -> no overflow
  expect(
    detectTextContentCropOverflow(
      [
        {
          str: 'Normal line',
          transform: [1, 0, 0, 1, 180, 500],
          width: 620,
          height: 14,
        },
      ],
      viewport,
      margins,
    ),
  ).toBe(false);

  // Wide table cell outside right margin by > 1% -> overflow detected
  expect(
    detectTextContentCropOverflow(
      [
        {
          str: 'Wide Table Col',
          transform: [1, 0, 0, 1, 200, 500],
          width: 700,
          height: 14,
        },
      ],
      viewport,
      margins,
    ),
  ).toBe(true);
});
