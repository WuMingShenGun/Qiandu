/**
 * Compute pixel highlight rects on a rendered PDF stage for relocated anchored notes.
 * Supports:
 *   1. Native PDF.js .textLayer DOM Range measurement
 *   2. OCR normalized [0..1] wordBoxes projection
 *   3. Paragraph / offset-ratio fallback band while textLayer spans settle
 */

import {
  buildCanonicalTextMap,
  type BookPageLayer,
  type OcrWordBox,
} from '@qiandu/shared';
import type { RelocatedNote } from './reader-note-relocation.ts';
import { locateSelectionOffsetsInCanonical } from './reader-selection.ts';

type HighlightTarget = Omit<RelocatedNote, 'note'> & {
  note: Pick<RelocatedNote['note'], 'anchor'>;
};

export interface StageHighlightRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface TextNodeEntry {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

function collectLayerTextIndex(container: HTMLElement): {
  readonly rawText: string;
  readonly entries: readonly TextNodeEntry[];
} {
  const entries: TextNodeEntry[] = [];
  const parts: string[] = [];
  let cursor = 0;

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const value = textNode.nodeValue ?? '';
    if (value.length > 0) {
      // Insert a virtual space separator between adjacent non-whitespace spans so words don't fuse.
      if (
        parts.length > 0 &&
        !/\s$/.test(parts[parts.length - 1]!) &&
        !/^\s/.test(value)
      ) {
        parts.push(' ');
        cursor += 1;
      }
      const start = cursor;
      parts.push(value);
      cursor += value.length;
      entries.push({ node: textNode, start, end: cursor });
    }
    current = walker.nextNode();
  }

  return { rawText: parts.join(''), entries };
}

function resolveTextPoint(
  entries: readonly TextNodeEntry[],
  rawIndex: number,
  isEnd: boolean,
): { readonly node: Text; readonly offset: number } | null {
  if (entries.length === 0) return null;

  for (const entry of entries) {
    if (isEnd) {
      if (rawIndex <= entry.end) {
        return {
          node: entry.node,
          offset: Math.max(
            0,
            Math.min(entry.end - entry.start, rawIndex - entry.start),
          ),
        };
      }
    } else if (rawIndex < entry.end) {
      return {
        node: entry.node,
        offset: Math.max(
          0,
          Math.min(entry.end - entry.start, rawIndex - entry.start),
        ),
      };
    }
  }

  const last = entries[entries.length - 1]!;
  return { node: last.node, offset: last.end - last.start };
}

function computeOcrWordBoxRects(
  relocated: HighlightTarget,
  ocrLayer: BookPageLayer,
  stageWidth: number,
  stageHeight: number,
): StageHighlightRect[] {
  const wordBoxes: readonly OcrWordBox[] = ocrLayer.wordBoxes ?? [];
  if (wordBoxes.length === 0 || stageWidth <= 0 || stageHeight <= 0) {
    return [];
  }

  const textMap = buildCanonicalTextMap(ocrLayer.canonicalText);
  const startIdx = Math.max(
    0,
    Math.min(
      textMap.canonicalToRawStart.length - 1,
      relocated.relocation.startOffset,
    ),
  );
  const endIdx = Math.max(
    startIdx,
    Math.min(
      textMap.canonicalToRawEnd.length - 1,
      relocated.relocation.endOffset - 1,
    ),
  );
  const rawStart = textMap.canonicalToRawStart[startIdx];
  const rawEnd = textMap.canonicalToRawEnd[endIdx];
  if (rawStart === undefined || rawEnd === undefined) {
    return [];
  }

  const rects: StageHighlightRect[] = [];
  for (const box of wordBoxes) {
    if (box.endOffset <= rawStart || box.startOffset >= rawEnd) {
      continue;
    }
    const boxLen = Math.max(1, box.endOffset - box.startOffset);
    const clipStart = Math.max(box.startOffset, rawStart);
    const clipEnd = Math.min(box.endOffset, rawEnd);
    const leftRatio = (clipStart - box.startOffset) / boxLen;
    const widthRatio = Math.max(0.05, (clipEnd - clipStart) / boxLen);

    rects.push({
      left: (box.x + box.width * leftRatio) * stageWidth,
      top: box.y * stageHeight,
      width: Math.max(4, box.width * widthRatio * stageWidth),
      height: Math.max(8, box.height * stageHeight),
    });
  }

  return rects;
}

export function computeFallbackBandRect(
  relocated: HighlightTarget,
  pageLayer: BookPageLayer | undefined,
  stageWidth: number,
  stageHeight: number,
): StageHighlightRect[] {
  if (stageWidth <= 0 || stageHeight <= 0) return [];
  const totalLen = Math.max(1, relocated.canonicalText.length);
  const ratio = Math.min(
    0.94,
    Math.max(0.04, relocated.relocation.startOffset / totalLen),
  );

  // Check if paragraph vertical bounds exist on the page layer (bottom-up PDF Y coordinates: yTop >= yBottom).
  const paragraphs = pageLayer?.paragraphs ?? [];
  const pageH = pageLayer?.height ?? 0;
  if (paragraphs.length > 0 && pageH > 0) {
    let rawStart = relocated.relocation.startOffset;
    if (pageLayer?.canonicalText) {
      const textMap = buildCanonicalTextMap(pageLayer.canonicalText);
      if (textMap.canonicalToRawStart.length > 0) {
        const canonIdx = Math.max(
          0,
          Math.min(
            textMap.canonicalToRawStart.length - 1,
            relocated.relocation.startOffset,
          ),
        );
        rawStart = textMap.canonicalToRawStart[canonIdx] ?? rawStart;
      }
    }

    const match = paragraphs.find(
      (p) => rawStart >= p.startOffset && rawStart <= p.endOffset,
    );
    if (match) {
      const topNorm = Math.min(0.92, Math.max(0.04, 1 - match.yTop / pageH));
      const spanHeight =
        Math.max(0, match.yTop - match.yBottom) + Math.max(10, match.fontSize);
      const heightNorm = Math.max(0.022, Math.min(0.18, spanHeight / pageH));
      return [
        {
          left: stageWidth * 0.08,
          top: topNorm * stageHeight,
          width: stageWidth * 0.84,
          height: heightNorm * stageHeight,
        },
      ];
    }
  }

  return [
    {
      left: stageWidth * 0.08,
      top: ratio * stageHeight,
      width: stageWidth * 0.84,
      height: Math.max(14, stageHeight * 0.024),
    },
  ];
}

function mergeLineRects(
  rects: readonly StageHighlightRect[],
): StageHighlightRect[] {
  if (rects.length <= 1) return [...rects];
  const sorted = [...rects].sort((a, b) =>
    Math.abs(a.top - b.top) <= 4 ? a.left - b.left : a.top - b.top,
  );
  const merged: StageHighlightRect[] = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.top - r.top) <= 4 &&
      Math.abs(prev.height - r.height) <= 6 &&
      r.left <= prev.left + prev.width + 4
    ) {
      const right = Math.max(prev.left + prev.width, r.left + r.width);
      const bottom = Math.max(prev.top + prev.height, r.top + r.height);
      const top = Math.min(prev.top, r.top);
      merged[merged.length - 1] = {
        left: prev.left,
        top,
        width: right - prev.left,
        height: bottom - top,
      };
    } else {
      merged.push(r);
    }
  }
  return merged;
}

export function computeNoteHighlightRects(options: {
  readonly relocated: HighlightTarget;
  readonly stageEl: HTMLElement | null;
  readonly textLayerEl: HTMLElement | null;
  readonly nativeLayer: BookPageLayer | undefined;
  readonly ocrLayer: BookPageLayer | undefined;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly requireExact?: boolean;
}): readonly StageHighlightRect[] {
  const {
    relocated,
    stageEl,
    textLayerEl,
    nativeLayer,
    ocrLayer,
    stageWidth,
    stageHeight,
  } = options;

  if (
    relocated.relocation.status !== 'anchored' ||
    relocated.note.anchor.kind !== 'quote'
  ) {
    return [];
  }

  // OCR notes use exact normalized wordBoxes directly
  if (relocated.note.anchor.layerType === 'ocr' && ocrLayer) {
    const ocrRects = computeOcrWordBoxRects(
      relocated,
      ocrLayer,
      stageWidth,
      stageHeight,
    );
    if (ocrRects.length > 0) {
      return mergeLineRects(ocrRects);
    }
  }

  // Native notes measure rendered .textLayer spans via DOM Range
  if (
    relocated.note.anchor.layerType === 'native' &&
    stageEl &&
    textLayerEl &&
    textLayerEl.childNodes.length > 0
  ) {
    const { rawText, entries } = collectLayerTextIndex(textLayerEl);
    if (rawText.trim().length > 0 && entries.length > 0) {
      const domMap = buildCanonicalTextMap(rawText);
      const quote = relocated.canonicalText.slice(
        relocated.relocation.startOffset,
        relocated.relocation.endOffset,
      );
      const relativeHint =
        relocated.relocation.startOffset /
        Math.max(1, relocated.canonicalText.length);

      const domOffsets = locateSelectionOffsetsInCanonical({
        pageCanonicalText: domMap.canonical,
        selectedText: quote,
        beforeText: relocated.note.anchor.contextBefore,
        afterText: relocated.note.anchor.contextAfter,
        relativeHint,
      });

      if (domOffsets && domOffsets.endOffset > domOffsets.startOffset) {
        const rawStart = domMap.canonicalToRawStart[domOffsets.startOffset];
        const rawEnd = domMap.canonicalToRawEnd[domOffsets.endOffset - 1];
        if (rawStart !== undefined && rawEnd !== undefined) {
          const startPoint = resolveTextPoint(entries, rawStart, false);
          const endPoint = resolveTextPoint(entries, rawEnd, true);
          if (startPoint && endPoint) {
            const range = document.createRange();
            range.setStart(startPoint.node, startPoint.offset);
            range.setEnd(endPoint.node, endPoint.offset);

            const stageRect = stageEl.getBoundingClientRect();
            const clientRects = range.getClientRects();
            const rects: StageHighlightRect[] = [];
            for (let i = 0; i < clientRects.length; i += 1) {
              const cr = clientRects[i];
              if (!cr || cr.width < 1 || cr.height < 1) continue;
              rects.push({
                left: cr.left - stageRect.left,
                top: cr.top - stageRect.top,
                width: cr.width,
                height: cr.height,
              });
            }
            if (rects.length > 0) {
              return mergeLineRects(rects);
            }
          }
        }
      }
    }
  }

  if (options.requireExact) return [];
  return computeFallbackBandRect(
    relocated,
    relocated.note.anchor.layerType === 'native' ? nativeLayer : ocrLayer,
    stageWidth,
    stageHeight,
  );
}
