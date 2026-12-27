/**
 * Helpers for reading and mapping DOM text selections in the PDF reader
 * (both PDF.js .textLayer and OCR [data-ocr-text-layer="true"]) into
 * canonical per-page quote anchors via @qiandu/shared.
 */

import { readReflowSelection } from './reflow-anchors.ts';
import {
  buildCanonicalTextMap,
  canonicalizeAnchorText,
  splitCrossPageSelection,
  type BookPageLayer,
  type CrossPageSelectionSlice,
  type ExtractedQuoteAnchor,
  type TextLayerType,
} from '@qiandu/shared';

interface ScrollOffset {
  readonly top: number;
  readonly left: number;
}

export function shouldClearSelectionOnScroll(
  origin: ScrollOffset | null,
  current: ScrollOffset,
): boolean {
  if (!origin) {
    return false;
  }
  return origin.top !== current.top || origin.left !== current.left;
}

type GetSelectionFn = () => Selection | null;

interface ToolbarAnchorRect {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

interface ToolbarPosition {
  readonly top: number;
  readonly left: number;
  readonly placement: 'above' | 'below';
}

interface ReaderSelectionPageLookup {
  readonly getNativeLayer: (physicalPage: number) => BookPageLayer | undefined;
  readonly getOcrLayer: (physicalPage: number) => BookPageLayer | undefined;
  readonly getPrintedPage: (physicalPage: number) => string;
}

export interface ExtractedReaderSelection {
  readonly rawText: string;
  readonly copyText: string;
  readonly canonicalText: string;
  readonly anchors: readonly ExtractedQuoteAnchor[];
  readonly wasSplit: boolean;
  readonly toolbarPosition: ToolbarPosition;
}

/**
 * Read the current window selection, returning null for empty/collapsed.
 */
export function readCurrentSelection(
  getSelection: GetSelectionFn = () => window.getSelection(),
): { text: string; rangeCount: number } | null {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const text = sel.toString();
  if (text.trim().length === 0) return null;
  return { text, rangeCount: sel.rangeCount };
}

/**
 * Schedule a next-frame retry for empty selection reads.
 * Returns a cleanup function.
 */
export function scheduleSelectionRetry(
  getSelection: GetSelectionFn,
  onResult: (text: string | null) => void,
  requestAnimationFrameFn: (cb: FrameRequestCallback) => number = (cb) =>
    globalThis.requestAnimationFrame(cb),
): () => void {
  let cancelled = false;
  const rafId = requestAnimationFrameFn(() => {
    if (cancelled) return;
    const result = readCurrentSelection(getSelection);
    onResult(result ? result.text : null);
  });
  return () => {
    cancelled = true;
    globalThis.cancelAnimationFrame(rafId);
  };
}

/**
 * Compute floating toolbar coordinates clamped safely within the viewport.
 */
export function computeToolbarPosition(
  selectionRect: ToolbarAnchorRect,
  viewport: { readonly width: number; readonly height: number },
  toolbarSize: { readonly width: number; readonly height: number } = {
    width: 268,
    height: 44,
  },
  margin = 12,
): ToolbarPosition {
  const topSafeZone = 60;
  const gap = 10;
  const centerX = (selectionRect.left + selectionRect.right) / 2;
  const maxLeft = Math.max(margin, viewport.width - toolbarSize.width - margin);
  const left = Math.min(
    maxLeft,
    Math.max(margin, Math.round(centerX - toolbarSize.width / 2)),
  );

  const aboveTop = Math.round(selectionRect.top - toolbarSize.height - gap);
  if (aboveTop >= topSafeZone) {
    return { top: aboveTop, left, placement: 'above' };
  }

  const maxTop = Math.max(
    margin,
    viewport.height - toolbarSize.height - margin,
  );
  const belowTop = Math.min(
    maxTop,
    Math.max(margin, Math.round(selectionRect.bottom + gap)),
  );
  return { top: belowTop, left, placement: 'below' };
}

function commonSuffixLength(a: string, b: string, limit = 40): number {
  const max = Math.min(a.length, b.length, limit);
  let matched = 0;
  for (let i = 1; i <= max; i += 1) {
    if (a[a.length - i] === b[b.length - i]) {
      matched += 1;
    } else {
      break;
    }
  }
  return matched;
}

function commonPrefixLength(a: string, b: string, limit = 40): number {
  const max = Math.min(a.length, b.length, limit);
  let matched = 0;
  for (let i = 0; i < max; i += 1) {
    if (a[i] === b[i]) {
      matched += 1;
    } else {
      break;
    }
  }
  return matched;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (needle.length === 0) return positions;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + 1);
  }
  return positions;
}

function stripWhitespaceWithMap(text: string): {
  readonly compact: string;
  readonly toOriginal: number[];
} {
  let compact = '';
  const toOriginal: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (!/\s/.test(ch)) {
      compact += ch;
      toOriginal.push(i);
    }
  }
  return { compact, toOriginal };
}

interface LocateSelectionInput {
  readonly pageCanonicalText: string;
  readonly selectedText: string;
  readonly beforeText?: string;
  readonly afterText?: string;
  readonly relativeHint?: number;
}

/**
 * Pure helper mapping a selected text snippet + surrounding DOM context
 * onto exact [startOffset, endOffset) inside canonicalizeAnchorText(pageCanonicalText).
 */
export function locateSelectionOffsetsInCanonical(
  input: LocateSelectionInput,
): { readonly startOffset: number; readonly endOffset: number } | null {
  const pageCanonical = canonicalizeAnchorText(input.pageCanonicalText);
  const selected = canonicalizeAnchorText(input.selectedText);
  if (pageCanonical.length === 0 || selected.length === 0) {
    return null;
  }

  const before = canonicalizeAnchorText(input.beforeText ?? '');
  const after = canonicalizeAnchorText(input.afterText ?? '');
  const hint =
    input.relativeHint !== undefined && Number.isFinite(input.relativeHint)
      ? Math.min(1, Math.max(0, input.relativeHint))
      : null;

  const exactPositions = findAllOccurrences(pageCanonical, selected);
  if (exactPositions.length === 1) {
    const start = exactPositions[0]!;
    return { startOffset: start, endOffset: start + selected.length };
  }
  if (exactPositions.length > 1) {
    let bestPos = exactPositions[0]!;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const pos of exactPositions) {
      const beforeMatch = commonSuffixLength(
        before,
        pageCanonical.slice(0, pos).trimEnd(),
      );
      const afterMatch = commonPrefixLength(
        after,
        pageCanonical.slice(pos + selected.length).trimStart(),
      );
      const ratioPenalty =
        hint === null
          ? 0
          : Math.abs(pos / Math.max(1, pageCanonical.length) - hint) * 5;
      const score = beforeMatch + afterMatch - ratioPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestPos = pos;
      }
    }
    return { startOffset: bestPos, endOffset: bestPos + selected.length };
  }

  // Whitespace-tolerant fallback when PDF.js span breaks differ slightly from server canonicalText.
  const pageCompact = stripWhitespaceWithMap(pageCanonical);
  const selCompact = stripWhitespaceWithMap(selected).compact;
  if (selCompact.length === 0) {
    return null;
  }
  const compactPositions = findAllOccurrences(pageCompact.compact, selCompact);
  if (compactPositions.length === 0) {
    return null;
  }

  const beforeCompact = stripWhitespaceWithMap(before).compact;
  const afterCompact = stripWhitespaceWithMap(after).compact;

  let bestCompactPos = compactPositions[0]!;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const pos of compactPositions) {
    const beforeMatch = commonSuffixLength(
      beforeCompact,
      pageCompact.compact.slice(0, pos),
    );
    const afterMatch = commonPrefixLength(
      afterCompact,
      pageCompact.compact.slice(pos + selCompact.length),
    );
    const ratioPenalty =
      hint === null
        ? 0
        : Math.abs(pos / Math.max(1, pageCompact.compact.length) - hint) * 5;
    const score = beforeMatch + afterMatch - ratioPenalty;
    if (score > bestScore) {
      bestScore = score;
      bestCompactPos = pos;
    }
  }

  const startOffset = pageCompact.toOriginal[bestCompactPos]!;
  const lastCharIndex =
    pageCompact.toOriginal[bestCompactPos + selCompact.length - 1]!;
  return { startOffset, endOffset: lastCharIndex + 1 };
}

function isEditableOrToolbarNode(node: Node | null): boolean {
  const el = node instanceof Element ? node : (node?.parentElement ?? null);
  if (!el) return false;
  return Boolean(
    el.closest(
      'input, textarea, [contenteditable="true"], [data-reader-toolbar]',
    ),
  );
}

function clampRangeToContainer(
  sourceRange: Range,
  container: Element,
): Range | null {
  const containerRange = document.createRange();
  containerRange.selectNodeContents(container);

  // Check if ranges overlap:
  // START_TO_END compares sourceRange.end vs containerRange.start (<= 0 means source ends before container starts).
  // END_TO_START compares sourceRange.start vs containerRange.end (>= 0 means source starts after container ends).
  if (
    sourceRange.compareBoundaryPoints(Range.START_TO_END, containerRange) <=
      0 ||
    sourceRange.compareBoundaryPoints(Range.END_TO_START, containerRange) >= 0
  ) {
    return null;
  }

  const clipped = document.createRange();
  if (
    sourceRange.compareBoundaryPoints(Range.START_TO_START, containerRange) <= 0
  ) {
    clipped.setStart(containerRange.startContainer, containerRange.startOffset);
  } else {
    clipped.setStart(sourceRange.startContainer, sourceRange.startOffset);
  }

  if (
    sourceRange.compareBoundaryPoints(Range.END_TO_END, containerRange) >= 0
  ) {
    clipped.setEnd(containerRange.endContainer, containerRange.endOffset);
  } else {
    clipped.setEnd(sourceRange.endContainer, sourceRange.endOffset);
  }

  return clipped.collapsed ? null : clipped;
}

function findWordBoxFromNode(node: Node | null): Element | null {
  if (!node) return null;
  if (node instanceof Element) {
    return (
      node.closest('[data-ocr-start][data-ocr-end]') ??
      node.querySelector('[data-ocr-start][data-ocr-end]')
    );
  }
  return node.parentElement?.closest('[data-ocr-start][data-ocr-end]') ?? null;
}

function findAdjacentWordBox(
  el: Element,
  direction: 'prev' | 'next',
): Element | null {
  let cursor: Element | null =
    direction === 'prev' ? el.previousElementSibling : el.nextElementSibling;
  while (cursor) {
    if (
      cursor.hasAttribute('data-ocr-start') &&
      cursor.hasAttribute('data-ocr-end')
    ) {
      return cursor;
    }
    cursor =
      direction === 'prev'
        ? cursor.previousElementSibling
        : cursor.nextElementSibling;
  }
  return null;
}

function resolveOcrRawStart(container: Node, offset: number): number | null {
  if (container.nodeType === Node.TEXT_NODE) {
    const el = container.parentElement?.closest(
      '[data-ocr-start][data-ocr-end]',
    );
    if (!el) return null;
    const boxStart = Number(el.getAttribute('data-ocr-start'));
    const boxEnd = Number(el.getAttribute('data-ocr-end'));
    if (!Number.isFinite(boxStart) || !Number.isFinite(boxEnd)) return null;
    const textLen = container.nodeValue?.length ?? 0;
    if (offset >= textLen && textLen > 0) {
      const next = findAdjacentWordBox(el, 'next');
      if (!next) return null;
      const nextStart = Number(next.getAttribute('data-ocr-start'));
      return Number.isFinite(nextStart) ? nextStart : null;
    }
    return Math.min(boxEnd, boxStart + Math.max(0, offset));
  }

  if (container instanceof Element) {
    const directBox = container.closest('[data-ocr-start][data-ocr-end]');
    if (directBox) {
      if (
        offset >= container.childNodes.length &&
        container.childNodes.length > 0
      ) {
        const next = findAdjacentWordBox(directBox, 'next');
        if (!next) return null;
        const nextStart = Number(next.getAttribute('data-ocr-start'));
        return Number.isFinite(nextStart) ? nextStart : null;
      }
      const boxStart = Number(directBox.getAttribute('data-ocr-start'));
      return Number.isFinite(boxStart) ? boxStart : null;
    }

    // Container is a parent element (e.g., [data-ocr-text-layer]) — offset is child index.
    const child = container.childNodes[offset] ?? null;
    const childBox = findWordBoxFromNode(child);
    if (!childBox) return null;
    const boxStart = Number(childBox.getAttribute('data-ocr-start'));
    return Number.isFinite(boxStart) ? boxStart : null;
  }

  return null;
}

function resolveOcrRawEnd(container: Node, offset: number): number | null {
  if (container.nodeType === Node.TEXT_NODE) {
    const el = container.parentElement?.closest(
      '[data-ocr-start][data-ocr-end]',
    );
    if (!el) return null;
    if (offset === 0) {
      // Ending at offset 0 of a word box means it does NOT include this word box.
      const prev = findAdjacentWordBox(el, 'prev');
      if (!prev) return null;
      const prevEnd = Number(prev.getAttribute('data-ocr-end'));
      return Number.isFinite(prevEnd) ? prevEnd : null;
    }
    const endBoxStart = Number(el.getAttribute('data-ocr-start'));
    const endBoxEnd = Number(el.getAttribute('data-ocr-end'));
    if (!Number.isFinite(endBoxStart) || !Number.isFinite(endBoxEnd))
      return null;
    return Math.min(endBoxEnd, endBoxStart + offset);
  }

  if (container instanceof Element) {
    const directBox = container.closest('[data-ocr-start][data-ocr-end]');
    if (directBox) {
      if (offset === 0) {
        // Ending at Element offset 0 MUST NOT include this word box!
        const prev = findAdjacentWordBox(directBox, 'prev');
        if (!prev) return null;
        const prevEnd = Number(prev.getAttribute('data-ocr-end'));
        return Number.isFinite(prevEnd) ? prevEnd : null;
      }
      const boxEnd = Number(directBox.getAttribute('data-ocr-end'));
      return Number.isFinite(boxEnd) ? boxEnd : null;
    }

    // Parent container element — last included child is index (offset - 1).
    if (offset <= 0) return null;
    const child = container.childNodes[offset - 1] ?? null;
    const childBox = findWordBoxFromNode(child);
    if (!childBox) return null;
    const boxEnd = Number(childBox.getAttribute('data-ocr-end'));
    return Number.isFinite(boxEnd) ? boxEnd : null;
  }

  return null;
}

export function tryResolveOcrWordBoxOffsets(
  clippedRange: Range,
  ocrLayer: BookPageLayer,
): { readonly startOffset: number; readonly endOffset: number } | null {
  const rawStart = resolveOcrRawStart(
    clippedRange.startContainer,
    clippedRange.startOffset,
  );
  const rawEnd = resolveOcrRawEnd(
    clippedRange.endContainer,
    clippedRange.endOffset,
  );

  if (rawStart === null || rawEnd === null || rawEnd <= rawStart) {
    return null;
  }

  const textMap = buildCanonicalTextMap(ocrLayer.canonicalText);
  let canonStart = -1;
  for (
    let i = Math.max(0, rawStart);
    i < Math.min(rawEnd, textMap.rawToCanonical.length);
    i += 1
  ) {
    const mapped = textMap.rawToCanonical[i];
    if (mapped !== undefined && mapped >= 0) {
      canonStart = mapped;
      break;
    }
  }
  let canonEnd = -1;
  for (
    let i = Math.min(rawEnd - 1, textMap.rawToCanonical.length - 1);
    i >= Math.max(0, rawStart);
    i -= 1
  ) {
    const mapped = textMap.rawToCanonical[i];
    if (mapped !== undefined && mapped >= 0) {
      canonEnd = mapped + 1;
      // Include full NFKC expansion if the last raw char expanded into multiple canonical chars.
      const lastRawOrigin = textMap.canonicalToRawStart[mapped];
      while (
        canonEnd < textMap.canonicalToRawStart.length &&
        textMap.canonicalToRawStart[canonEnd] === lastRawOrigin
      ) {
        canonEnd += 1;
      }
      break;
    }
  }

  if (canonStart < 0 || canonEnd <= canonStart) {
    return null;
  }

  return { startOffset: canonStart, endOffset: canonEnd };
}

function readRangeBoundaryContext(
  layerEl: Element,
  clippedRange: Range,
): {
  readonly beforeText: string;
  readonly selectedText: string;
  readonly afterText: string;
} {
  const beforeRange = document.createRange();
  beforeRange.selectNodeContents(layerEl);
  beforeRange.setEnd(clippedRange.startContainer, clippedRange.startOffset);

  const afterRange = document.createRange();
  afterRange.selectNodeContents(layerEl);
  afterRange.setStart(clippedRange.endContainer, clippedRange.endOffset);

  return {
    beforeText: beforeRange.toString(),
    selectedText: clippedRange.toString(),
    afterText: afterRange.toString(),
  };
}

function resolveSelectionRect(range: Range): ToolbarAnchorRect | null {
  const bounding = range.getBoundingClientRect();
  if (bounding.width > 0 || bounding.height > 0) {
    return {
      top: bounding.top,
      left: bounding.left,
      bottom: bounding.bottom,
      right: bounding.right,
      width: bounding.width,
      height: bounding.height,
    };
  }
  const rects = range.getClientRects();
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i];
    if (rect && (rect.width > 0 || rect.height > 0)) {
      return {
        top: rect.top,
        left: rect.left,
        bottom: rect.bottom,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      };
    }
  }
  return null;
}

/**
 * Extract canonical per-page quote anchors from a live browser Selection inside the PDF reader.
 * Supports single-page and cross-page selections across native (.textLayer) and OCR ([data-ocr-text-layer]) layers.
 */
export function extractReaderSelection(
  selection: Selection | null,
  rootContainer: HTMLElement | null,
  lookup: ReaderSelectionPageLookup,
  viewport: { readonly width: number; readonly height: number } = {
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  },
): ExtractedReaderSelection | null {
  if (
    !selection ||
    !rootContainer ||
    selection.isCollapsed ||
    selection.rangeCount === 0
  ) {
    return null;
  }

  const rawText = selection.toString();
  const canonicalText = canonicalizeAnchorText(rawText);
  if (canonicalText.length === 0) {
    return null;
  }

  const range = selection.getRangeAt(0);
  if (
    isEditableOrToolbarNode(range.startContainer) ||
    isEditableOrToolbarNode(range.endContainer)
  ) {
    return null;
  }

  const reader = rootContainer.querySelector('[data-reflow-reader]');
  const pageEls = reader
    ? []
    : Array.from(
        rootContainer.querySelectorAll<HTMLElement>('[data-physical-page]'),
      )
        .filter((el) => {
          try {
            return range.intersectsNode(el);
          } catch {
            return false;
          }
        })
        .sort(
          (a, b) =>
            Number(a.dataset.physicalPage ?? 0) -
            Number(b.dataset.physicalPage ?? 0),
        );

  if (!reader && pageEls.length === 0) {
    return null;
  }

  const slices: CrossPageSelectionSlice[] = reader
    ? readReflowSelection(range, reader, lookup)
    : [];

  for (const pageEl of pageEls) {
    const physicalPage = Number(pageEl.dataset.physicalPage);
    if (!Number.isFinite(physicalPage) || physicalPage < 1) continue;

    const ocrLayerEl = pageEl.querySelector<HTMLElement>(
      '[data-ocr-text-layer="true"]',
    );
    const nativeLayerEl = pageEl.querySelector<HTMLElement>('.textLayer');

    let layerType: TextLayerType | null = null;
    let layerEl: HTMLElement | null = null;

    if (ocrLayerEl && range.intersectsNode(ocrLayerEl)) {
      layerType = 'ocr';
      layerEl = ocrLayerEl;
    } else if (nativeLayerEl && range.intersectsNode(nativeLayerEl)) {
      layerType = 'native';
      layerEl = nativeLayerEl;
    }

    if (!layerType || !layerEl) continue;

    const clipped = clampRangeToContainer(range, layerEl);
    if (!clipped) continue;

    const pageLayer =
      layerType === 'native'
        ? lookup.getNativeLayer(physicalPage)
        : lookup.getOcrLayer(physicalPage);

    if (!pageLayer || pageLayer.canonicalText.trim().length === 0) {
      continue;
    }

    const pageCanonical = canonicalizeAnchorText(pageLayer.canonicalText);
    let offsets =
      layerType === 'ocr'
        ? tryResolveOcrWordBoxOffsets(clipped, pageLayer)
        : null;

    if (!offsets) {
      const { beforeText, selectedText, afterText } = readRangeBoundaryContext(
        layerEl,
        clipped,
      );
      const totalLen =
        beforeText.length + selectedText.length + afterText.length;
      offsets = locateSelectionOffsetsInCanonical({
        pageCanonicalText: pageCanonical,
        selectedText,
        beforeText,
        afterText,
        relativeHint: totalLen > 0 ? beforeText.length / totalLen : 0,
      });
    }

    if (!offsets || offsets.endOffset <= offsets.startOffset) {
      continue;
    }

    slices.push({
      physicalPage,
      printedPage: pageLayer.printedPage || lookup.getPrintedPage(physicalPage),
      layerType,
      pageCanonicalText: pageCanonical,
      startOffset: offsets.startOffset,
      endOffset: offsets.endOffset,
    });
  }

  if (slices.length === 0) {
    return null;
  }

  const splitResult = splitCrossPageSelection(slices);
  if (splitResult.anchors.length === 0) {
    return null;
  }

  const rect = resolveSelectionRect(range);
  if (!rect) {
    return null;
  }

  const hasOcrSlice = slices.some((s) => s.layerType === 'ocr');
  const sliceText = slices
    .map((s) => s.pageCanonicalText.slice(s.startOffset, s.endOffset))
    .join('\n');
  const copyText = hasOcrSlice ? sliceText : rawText;
  const effectiveCanonicalText = hasOcrSlice
    ? canonicalizeAnchorText(sliceText)
    : canonicalText;

  return {
    rawText,
    copyText,
    canonicalText: effectiveCanonicalText,
    anchors: splitResult.anchors,
    wasSplit: splitResult.wasSplit,
    toolbarPosition: computeToolbarPosition(rect, viewport),
  };
}
