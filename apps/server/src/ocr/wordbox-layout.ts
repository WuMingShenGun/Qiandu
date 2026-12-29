import type { OcrModel, OcrWordBox, PdfParagraph } from '@qiandu/shared';

export interface PixelBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly polygon?: readonly (readonly [number, number])[];
}

interface RawWordItem {
  readonly text: string;
  readonly box: PixelBox;
  readonly confidence?: number;
}

interface RawLineItem {
  readonly words: readonly RawWordItem[];
  readonly yTop: number;
  readonly yBottom: number;
  readonly xStart: number;
  readonly fontSize: number;
}

interface RawParagraphGroup {
  readonly lines: readonly RawLineItem[];
}

export interface ParsedOcrLayout {
  readonly canonicalText: string;
  readonly paragraphs: readonly PdfParagraph[];
  readonly wordBoxes: readonly OcrWordBox[];
  readonly pageWidth: number;
  readonly pageHeight: number;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const clamped = Math.max(0, Math.min(1, value));
  return Math.round(clamped * 1_000_000) / 1_000_000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCjkChar(char: string): boolean {
  if (!char) {
    return false;
  }
  const code = char.charCodeAt(0);
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

function separatorBetweenWords(prevText: string, nextText: string): string {
  if (prevText.length === 0 || nextText.length === 0) {
    return '';
  }
  const lastChar = prevText[prevText.length - 1] ?? '';
  const firstChar = nextText[0] ?? '';
  if (isCjkChar(lastChar) || isCjkChar(firstChar)) {
    return '';
  }
  if (
    /[\s([{"'“‘]$/.test(prevText) ||
    /^[\s,.;:!?)}\]"'”’，。；：！？、]/.test(nextText)
  ) {
    return '';
  }
  return ' ';
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function parsePolygon(
  raw: unknown,
): readonly (readonly [number, number])[] | null {
  if (!Array.isArray(raw) || raw.length < 3) {
    return null;
  }
  const points: Array<readonly [number, number]> = [];
  for (const pt of raw) {
    if (
      !Array.isArray(pt) ||
      pt.length < 2 ||
      typeof pt[0] !== 'number' ||
      typeof pt[1] !== 'number' ||
      !Number.isFinite(pt[0]) ||
      !Number.isFinite(pt[1])
    ) {
      return null;
    }
    points.push([pt[0], pt[1]]);
  }
  return points;
}

function pixelBoxFromPolygon(
  polygon: readonly (readonly [number, number])[],
): PixelBox {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [px, py] of polygon) {
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  return {
    x: Math.max(0, minX),
    y: Math.max(0, minY),
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
    polygon,
  };
}

function parseXyxyArray(raw: unknown): PixelBox | null {
  if (
    !Array.isArray(raw) ||
    raw.length !== 4 ||
    !raw.every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    return null;
  }
  const [x1, y1, x2, y2] = raw as [number, number, number, number];
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  return {
    x: Math.max(0, minX),
    y: Math.max(0, minY),
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

function parseXywhBox(raw: unknown): PixelBox | null {
  if (isRecord(raw)) {
    const x = raw.x;
    const y = raw.y;
    const width = raw.width ?? raw.w;
    const height = raw.height ?? raw.h;
    if (
      typeof x === 'number' &&
      typeof y === 'number' &&
      typeof width === 'number' &&
      typeof height === 'number' &&
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(width) &&
      Number.isFinite(height)
    ) {
      return {
        x: Math.max(0, x),
        y: Math.max(0, y),
        width: Math.max(0, width),
        height: Math.max(0, height),
      };
    }
    return null;
  }

  if (
    Array.isArray(raw) &&
    raw.length === 4 &&
    raw.every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    const [x, y, width, height] = raw as [number, number, number, number];
    return {
      x: Math.max(0, x),
      y: Math.max(0, y),
      width: Math.max(0, width),
      height: Math.max(0, height),
    };
  }

  return null;
}

function parseFlexibleRegion(
  raw: unknown,
  preferXywh: boolean,
): PixelBox | null {
  const polygon = parsePolygon(raw);
  if (polygon) {
    return pixelBoxFromPolygon(polygon);
  }
  if (preferXywh) {
    return parseXywhBox(raw);
  }
  return parseXyxyArray(raw) ?? parseXywhBox(raw);
}

function tokenizeLineText(text: string): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length === 0) {
    return [];
  }
  // Keep Latin/digit runs as whole words and split CJK runs naturally by space/punctuation or character chunks.
  const tokens: string[] = [];
  const pattern =
    /[A-Za-z0-9]+(?:['’.-][A-Za-z0-9]+)*|[\u4e00-\u9fff\u3400-\u4dbf]|[^\s]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(cleaned)) !== null) {
    tokens.push(match[0]);
  }
  return tokens;
}

function splitBoxAcrossTokens(
  text: string,
  box: PixelBox,
  confidence?: number,
): RawWordItem[] {
  const tokens = tokenizeLineText(text);
  if (tokens.length === 0) {
    return [];
  }
  if (tokens.length === 1) {
    return [{ text: tokens[0]!, box, confidence }];
  }
  const totalWeight = tokens.reduce(
    (sum, token) => sum + Math.max(1, token.length),
    0,
  );
  let cursorX = box.x;
  const items: RawWordItem[] = [];
  for (const token of tokens) {
    const weight = Math.max(1, token.length);
    const tokenWidth = (box.width * weight) / totalWeight;
    items.push({
      text: token,
      box: {
        x: cursorX,
        y: box.y,
        width: tokenWidth,
        height: box.height,
      },
      confidence,
    });
    cursorX += tokenWidth;
  }
  return items;
}

function makeLineFromWords(words: readonly RawWordItem[]): RawLineItem | null {
  const cleanWords = words
    .map((word) => ({
      ...word,
      text: word.text.replace(/\s+/g, ' ').trim(),
    }))
    .filter((word) => word.text.length > 0);
  if (cleanWords.length === 0) {
    return null;
  }
  const sorted = [...cleanWords].sort((a, b) => a.box.x - b.box.x);
  let yTop = Infinity;
  let yBottom = -Infinity;
  let maxHeight = 0;
  for (const word of sorted) {
    if (word.box.y < yTop) yTop = word.box.y;
    if (word.box.y + word.box.height > yBottom) {
      yBottom = word.box.y + word.box.height;
    }
    if (word.box.height > maxHeight) {
      maxHeight = word.box.height;
    }
  }
  return {
    words: sorted,
    yTop,
    yBottom,
    xStart: sorted[0]!.box.x,
    fontSize: maxHeight > 0 ? maxHeight : 12,
  };
}

function groupFlatWordsIntoLines(words: readonly RawWordItem[]): RawLineItem[] {
  const cleanWords = words
    .map((w) => ({ ...w, text: w.text.replace(/\s+/g, ' ').trim() }))
    .filter((w) => w.text.length > 0);
  if (cleanWords.length === 0) {
    return [];
  }

  const sorted = [...cleanWords].sort((a, b) => {
    const cyA = a.box.y + a.box.height / 2;
    const cyB = b.box.y + b.box.height / 2;
    if (cyA !== cyB) {
      return cyA - cyB;
    }
    return a.box.x - b.box.x;
  });

  const buckets: Array<{
    centerY: number;
    height: number;
    words: RawWordItem[];
  }> = [];
  for (const word of sorted) {
    const centerY = word.box.y + word.box.height / 2;
    const last = buckets[buckets.length - 1];
    if (!last) {
      buckets.push({
        centerY,
        height: Math.max(1, word.box.height),
        words: [word],
      });
      continue;
    }
    const tolerance = Math.max(
      4,
      Math.min(last.height, Math.max(1, word.box.height)) * 0.65,
    );
    if (Math.abs(centerY - last.centerY) <= tolerance) {
      last.words.push(word);
      last.centerY =
        (last.centerY * (last.words.length - 1) + centerY) / last.words.length;
    } else {
      buckets.push({
        centerY,
        height: Math.max(1, word.box.height),
        words: [word],
      });
    }
  }

  const lines: RawLineItem[] = [];
  for (const bucket of buckets) {
    const line = makeLineFromWords(bucket.words);
    if (line) {
      lines.push(line);
    }
  }
  return lines;
}

function groupLinesIntoParagraphs(
  lines: readonly RawLineItem[],
): RawParagraphGroup[] {
  if (lines.length === 0) {
    return [];
  }

  const sorted = [...lines].sort((a, b) =>
    a.yTop !== b.yTop ? a.yTop - b.yTop : a.xStart - b.xStart,
  );

  const lineHeights = sorted.map((line) =>
    Math.max(1, line.yBottom - line.yTop),
  );
  const medianHeight = median(lineHeights) ?? 12;

  const positiveGaps: number[] = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const gap = sorted[i]!.yTop - sorted[i - 1]!.yBottom;
    if (gap > 0) {
      positiveGaps.push(gap);
    }
  }
  const medianGap = median(positiveGaps);
  const baseGap =
    medianGap !== null
      ? Math.min(medianGap, medianHeight * 1.4)
      : medianHeight * 0.5;

  const groups: RawLineItem[][] = [[sorted[0]!]];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    const verticalGap = curr.yTop - prev.yBottom;
    const isParagraphBreak =
      verticalGap > Math.max(medianHeight * 1.15, baseGap * 1.8) ||
      Math.abs(curr.fontSize - prev.fontSize) >
        Math.max(6, medianHeight * 0.45);
    if (isParagraphBreak) {
      groups.push([curr]);
    } else {
      groups[groups.length - 1]!.push(curr);
    }
  }

  return groups.map((group) => ({ lines: group }));
}

function parseWordsFromParallelBoxes(
  lineWordList: readonly unknown[],
  lineBoxList: readonly unknown[],
  confidence: number | undefined,
): RawWordItem[] {
  const words: RawWordItem[] = [];
  const count = Math.min(lineWordList.length, lineBoxList.length);
  for (let w = 0; w < count; w += 1) {
    const rawWord = lineWordList[w];
    const wordText = typeof rawWord === 'string' ? rawWord : '';
    const box = parseFlexibleRegion(lineBoxList[w], false);
    if (wordText.trim().length > 0 && box) {
      words.push({ text: wordText, box, confidence });
    }
  }
  return words;
}

function extractLinesFromPrunedResult(
  pruned: Record<string, unknown>,
): RawLineItem[] {
  const recTexts = Array.isArray(pruned.rec_texts) ? pruned.rec_texts : [];
  const recScores = Array.isArray(pruned.rec_scores) ? pruned.rec_scores : [];
  const textWords = Array.isArray(pruned.text_word) ? pruned.text_word : null;
  const textWordBoxes = Array.isArray(pruned.text_word_boxes)
    ? pruned.text_word_boxes
    : null;
  const textWordRegions = Array.isArray(pruned.text_word_region)
    ? pruned.text_word_region
    : null;
  const recPolys = Array.isArray(pruned.rec_polys) ? pruned.rec_polys : null;
  const dtPolys = Array.isArray(pruned.dt_polys) ? pruned.dt_polys : null;
  const recBoxes = Array.isArray(pruned.rec_boxes) ? pruned.rec_boxes : null;

  const lineCount = Math.max(
    recTexts.length,
    textWords ? textWords.length : 0,
    textWordBoxes ? textWordBoxes.length : 0,
  );
  const lines: RawLineItem[] = [];

  for (let i = 0; i < lineCount; i += 1) {
    const scoreRaw = recScores[i];
    const confidence =
      typeof scoreRaw === 'number' && Number.isFinite(scoreRaw)
        ? scoreRaw
        : undefined;

    const lineWordList = textWords?.[i];
    const lineWordBoxList = textWordBoxes?.[i];
    const lineRegionList = textWordRegions?.[i];

    // Prefer official PaddleOCR PP-OCRv6 `text_word_boxes`, then fall back to `text_word_region`.
    const explicitWordCandidates = [lineWordBoxList, lineRegionList];
    let matchedExplicitLine: RawLineItem | null = null;
    for (const candidateBoxList of explicitWordCandidates) {
      if (!Array.isArray(candidateBoxList) || candidateBoxList.length === 0) {
        continue;
      }

      if (Array.isArray(lineWordList) && lineWordList.length > 0) {
        const words = parseWordsFromParallelBoxes(
          lineWordList,
          candidateBoxList,
          confidence,
        );
        const line = makeLineFromWords(words);
        if (line) {
          matchedExplicitLine = line;
          break;
        }
      }

      const recordWords: RawWordItem[] = [];
      for (const rawWord of candidateBoxList) {
        const parsed = parseWordRecord(rawWord);
        if (parsed) {
          recordWords.push(
            parsed.confidence === undefined && confidence !== undefined
              ? { ...parsed, confidence }
              : parsed,
          );
        }
      }
      const recordLine = makeLineFromWords(recordWords);
      if (recordLine) {
        matchedExplicitLine = recordLine;
        break;
      }

      const lineTextForTokens =
        typeof recTexts[i] === 'string' ? recTexts[i] : '';
      if (lineTextForTokens.trim().length > 0) {
        const tokens = tokenizeLineText(lineTextForTokens);
        if (tokens.length > 0 && tokens.length === candidateBoxList.length) {
          const pairedWords = parseWordsFromParallelBoxes(
            tokens,
            candidateBoxList,
            confidence,
          );
          if (pairedWords.length === tokens.length) {
            const pairedLine = makeLineFromWords(pairedWords);
            if (pairedLine) {
              matchedExplicitLine = pairedLine;
              break;
            }
          }
        }
      }
    }

    if (matchedExplicitLine) {
      lines.push(matchedExplicitLine);
      continue;
    }

    const lineText = typeof recTexts[i] === 'string' ? recTexts[i] : '';
    if (lineText.trim().length === 0) {
      continue;
    }
    const lineBox = parseFlexibleRegion(recPolys?.[i], false) ??
      parseFlexibleRegion(dtPolys?.[i], false) ??
      parseFlexibleRegion(recBoxes?.[i], false) ?? {
        x: 0,
        y: i * 24,
        width: 100,
        height: 20,
      };
    const words = splitBoxAcrossTokens(lineText, lineBox, confidence);
    const line = makeLineFromWords(words);
    if (line) {
      lines.push(line);
    }
  }

  return lines;
}

export function stripSimpleMarkdownSyntax(raw: string): string {
  return raw
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

function parseWordRecord(raw: unknown): RawWordItem | null {
  if (!isRecord(raw)) {
    return null;
  }
  const text =
    typeof raw.text === 'string'
      ? raw.text
      : typeof raw.word === 'string'
        ? raw.word
        : '';
  if (text.trim().length === 0) {
    return null;
  }
  const confidence =
    typeof raw.confidence === 'number' && Number.isFinite(raw.confidence)
      ? raw.confidence
      : typeof raw.score === 'number' && Number.isFinite(raw.score)
        ? raw.score
        : undefined;

  const box =
    parseFlexibleRegion(raw.polygon ?? raw.poly, false) ??
    parseFlexibleRegion(raw.bbox ?? raw.box ?? raw.rect, true);
  if (!box) {
    return null;
  }
  return { text, box, confidence };
}

function extractLayoutBlocksToParagraphs(
  blocks: readonly unknown[],
  pageWidth: number,
  pageHeight: number,
): RawParagraphGroup[] {
  const groups: RawParagraphGroup[] = [];

  for (let i = 0; i < blocks.length; i += 1) {
    const rawBlock = blocks[i];
    if (!isRecord(rawBlock)) {
      continue;
    }

    // If block carries explicit word boxes, use them directly.
    if (Array.isArray(rawBlock.words) && rawBlock.words.length > 0) {
      const words: RawWordItem[] = [];
      for (const rawWord of rawBlock.words) {
        const parsed = parseWordRecord(rawWord);
        if (parsed) {
          words.push(parsed);
        }
      }
      const lines = groupFlatWordsIntoLines(words);
      if (lines.length > 0) {
        groups.push({ lines });
        continue;
      }
    }

    const rawContent =
      typeof rawBlock.block_content === 'string'
        ? rawBlock.block_content
        : typeof rawBlock.content === 'string'
          ? rawBlock.content
          : typeof rawBlock.text === 'string'
            ? rawBlock.text
            : '';
    const cleaned = stripSimpleMarkdownSyntax(rawContent);
    if (cleaned.length === 0) {
      continue;
    }

    const blockBox = parseFlexibleRegion(rawBlock.block_bbox, false) ??
      parseFlexibleRegion(rawBlock.polygon ?? rawBlock.poly, false) ??
      parseFlexibleRegion(rawBlock.bbox, false) ?? {
        x: 0,
        y: Math.min(pageHeight * 0.9, i * 32),
        width: pageWidth,
        height: Math.min(32, pageHeight * 0.1),
      };

    const textLines = cleaned
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (textLines.length === 0) {
      continue;
    }

    const perLineHeight = blockBox.height / textLines.length;
    const parsedLines: RawLineItem[] = [];
    for (let li = 0; li < textLines.length; li += 1) {
      const lineBox: PixelBox = {
        x: blockBox.x,
        y: blockBox.y + li * perLineHeight,
        width: blockBox.width,
        height: perLineHeight,
      };
      const words = splitBoxAcrossTokens(textLines[li]!, lineBox);
      const line = makeLineFromWords(words);
      if (line) {
        parsedLines.push(line);
      }
    }
    if (parsedLines.length > 0) {
      groups.push({ lines: parsedLines });
    }
  }

  return groups;
}

function readDimensionsFromPayload(
  payload: Record<string, unknown>,
  fallbackWidth: number,
  fallbackHeight: number,
): { readonly pageWidth: number; readonly pageHeight: number } {
  const candidates: ReadonlyArray<{
    readonly w: unknown;
    readonly h: unknown;
  }> = [
    { w: payload.pageWidth, h: payload.pageHeight },
    { w: payload.imageWidth, h: payload.imageHeight },
    { w: payload.width, h: payload.height },
  ];

  for (const cand of candidates) {
    if (
      typeof cand.w === 'number' &&
      typeof cand.h === 'number' &&
      Number.isFinite(cand.w) &&
      Number.isFinite(cand.h) &&
      cand.w > 0 &&
      cand.h > 0
    ) {
      return { pageWidth: cand.w, pageHeight: cand.h };
    }
  }

  return {
    pageWidth: Math.max(1, fallbackWidth),
    pageHeight: Math.max(1, fallbackHeight),
  };
}

function assembleCanonicalLayout(
  groups: readonly RawParagraphGroup[],
  pageWidth: number,
  pageHeight: number,
): ParsedOcrLayout {
  let canonicalText = '';
  const paragraphs: PdfParagraph[] = [];
  const wordBoxes: OcrWordBox[] = [];

  for (let pIndex = 0; pIndex < groups.length; pIndex += 1) {
    const group = groups[pIndex]!;
    if (group.lines.length === 0) {
      continue;
    }

    if (canonicalText.length > 0) {
      canonicalText += '\n\n';
    }
    const paragraphStart = canonicalText.length;
    let paragraphYTop = Infinity;
    let paragraphYBottom = -Infinity;
    let maxFontSize = 0;
    let prevWordTextInParagraph = '';

    for (const line of group.lines) {
      if (line.yTop < paragraphYTop) paragraphYTop = line.yTop;
      if (line.yBottom > paragraphYBottom) paragraphYBottom = line.yBottom;
      if (line.fontSize > maxFontSize) maxFontSize = line.fontSize;

      for (const word of line.words) {
        const sep = separatorBetweenWords(prevWordTextInParagraph, word.text);
        if (sep.length > 0) {
          canonicalText += sep;
        }

        const startOffset = canonicalText.length;
        canonicalText += word.text;
        const endOffset = canonicalText.length;
        prevWordTextInParagraph = word.text;

        const normX = clamp01(word.box.x / pageWidth);
        const normY = clamp01(word.box.y / pageHeight);
        const normWidth = clamp01(
          Math.min(word.box.width / pageWidth, 1 - normX),
        );
        const normHeight = clamp01(
          Math.min(word.box.height / pageHeight, 1 - normY),
        );

        const normPolygon = word.box.polygon
          ? word.box.polygon.map(
              ([px, py]) =>
                [clamp01(px / pageWidth), clamp01(py / pageHeight)] as const,
            )
          : undefined;

        wordBoxes.push({
          index: wordBoxes.length,
          text: word.text,
          startOffset,
          endOffset,
          x: normX,
          y: normY,
          width: normWidth,
          height: normHeight,
          ...(normPolygon !== undefined ? { polygon: normPolygon } : {}),
          ...(word.confidence !== undefined
            ? { confidence: word.confidence }
            : {}),
        });
      }
    }

    const paragraphEnd = canonicalText.length;
    const paragraphText = canonicalText.slice(paragraphStart, paragraphEnd);
    if (paragraphText.length > 0) {
      paragraphs.push({
        index: paragraphs.length,
        text: paragraphText,
        startOffset: paragraphStart,
        endOffset: paragraphEnd,
        yTop: Number.isFinite(paragraphYTop) ? paragraphYTop : 0,
        yBottom: Number.isFinite(paragraphYBottom) ? paragraphYBottom : 0,
        fontSize: maxFontSize > 0 ? maxFontSize : 12,
        lineCount: group.lines.length,
      });
    }
  }

  return {
    canonicalText,
    paragraphs,
    wordBoxes,
    pageWidth,
    pageHeight,
  };
}

function unwrapPayloadRoot(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (isRecord(payload.result)) {
    return payload.result;
  }
  if (
    isRecord(payload.data) &&
    !('ocrResults' in payload) &&
    !('layoutParsingResults' in payload)
  ) {
    return payload.data;
  }
  return payload;
}

function readExplicitDimensionsFromPayload(
  payload: Record<string, unknown>,
): { readonly pageWidth: number; readonly pageHeight: number } | null {
  const candidates: ReadonlyArray<{
    readonly w: unknown;
    readonly h: unknown;
  }> = [
    { w: payload.pageWidth, h: payload.pageHeight },
    { w: payload.imageWidth, h: payload.imageHeight },
    { w: payload.width, h: payload.height },
  ];

  for (const cand of candidates) {
    if (
      typeof cand.w === 'number' &&
      typeof cand.h === 'number' &&
      Number.isFinite(cand.w) &&
      Number.isFinite(cand.h) &&
      cand.w > 0 &&
      cand.h > 0
    ) {
      return { pageWidth: cand.w, pageHeight: cand.h };
    }
  }
  return null;
}

function extractGroupsFromSingleRoot(
  root: Record<string, unknown>,
  model: OcrModel,
  pageWidth: number,
  pageHeight: number,
): RawParagraphGroup[] {
  // 1. PaddleOCR-VL layoutParsingResults path
  if (
    Array.isArray(root.layoutParsingResults) &&
    root.layoutParsingResults.length > 0
  ) {
    const allGroups: RawParagraphGroup[] = [];
    for (const item of root.layoutParsingResults) {
      if (!isRecord(item)) {
        continue;
      }
      const pruned = isRecord(item.prunedResult) ? item.prunedResult : item;
      const parsingList = Array.isArray(pruned.parsing_res_list)
        ? pruned.parsing_res_list
        : null;
      if (parsingList && parsingList.length > 0) {
        allGroups.push(
          ...extractLayoutBlocksToParagraphs(
            parsingList,
            pageWidth,
            pageHeight,
          ),
        );
        continue;
      }

      if (isRecord(pruned.overall_ocr_res)) {
        const lines = extractLinesFromPrunedResult(pruned.overall_ocr_res);
        allGroups.push(...groupLinesIntoParagraphs(lines));
        continue;
      }

      const mdText =
        isRecord(item.markdown) && typeof item.markdown.text === 'string'
          ? item.markdown.text
          : typeof item.markdown === 'string'
            ? item.markdown
            : '';
      if (mdText.trim().length > 0) {
        const mdBlocks = mdText.split(/\n{2,}/).map((blockText, idx) => ({
          block_content: blockText,
          block_bbox: [0, idx * 40, pageWidth, (idx + 1) * 40],
        }));
        allGroups.push(
          ...extractLayoutBlocksToParagraphs(mdBlocks, pageWidth, pageHeight),
        );
      }
    }
    return allGroups;
  }

  // 2. Explicit `blocks` layout array (alternative VL-1.6 shape)
  if (Array.isArray(root.blocks) && root.blocks.length > 0) {
    return extractLayoutBlocksToParagraphs(root.blocks, pageWidth, pageHeight);
  }

  // 3. Official PaddleOCR v2 `ocrResults: [{ prunedResult: ... }]`
  if (Array.isArray(root.ocrResults) && root.ocrResults.length > 0) {
    const allLines: RawLineItem[] = [];
    for (const entry of root.ocrResults) {
      if (!isRecord(entry)) {
        continue;
      }
      const pruned = isRecord(entry.prunedResult) ? entry.prunedResult : entry;
      allLines.push(...extractLinesFromPrunedResult(pruned));
    }
    return groupLinesIntoParagraphs(allLines);
  }

  // 4. Direct `prunedResult` object
  if (isRecord(root.prunedResult)) {
    return groupLinesIntoParagraphs(
      extractLinesFromPrunedResult(root.prunedResult),
    );
  }

  // 5. Direct `rec_texts` / `text_word` / `text_word_boxes` on root
  if (
    Array.isArray(root.rec_texts) ||
    Array.isArray(root.text_word) ||
    Array.isArray(root.text_word_boxes)
  ) {
    return groupLinesIntoParagraphs(extractLinesFromPrunedResult(root));
  }

  // 6. Explicit `lines` array with optional `words`
  if (Array.isArray(root.lines)) {
    const parsedLines: RawLineItem[] = [];
    for (let i = 0; i < root.lines.length; i += 1) {
      const rawLine = root.lines[i];
      if (!isRecord(rawLine)) {
        continue;
      }
      if (Array.isArray(rawLine.words) && rawLine.words.length > 0) {
        const words: RawWordItem[] = [];
        for (const rawWord of rawLine.words) {
          const parsed = parseWordRecord(rawWord);
          if (parsed) {
            words.push(parsed);
          }
        }
        const line = makeLineFromWords(words);
        if (line) {
          parsedLines.push(line);
        }
      } else if (
        typeof rawLine.text === 'string' &&
        rawLine.text.trim().length > 0
      ) {
        const box = parseFlexibleRegion(
          rawLine.polygon ?? rawLine.poly,
          false,
        ) ??
          parseFlexibleRegion(rawLine.bbox ?? rawLine.box, true) ?? {
            x: 0,
            y: i * 24,
            width: pageWidth,
            height: 20,
          };
        const line = makeLineFromWords(splitBoxAcrossTokens(rawLine.text, box));
        if (line) {
          parsedLines.push(line);
        }
      }
    }
    return groupLinesIntoParagraphs(parsedLines);
  }

  // 7. Flat `words` / `wordBoxes` array (`[x, y, width, height]` or polygon)
  const rawWordsList = Array.isArray(root.words)
    ? root.words
    : Array.isArray(root.wordBoxes)
      ? root.wordBoxes
      : null;
  if (rawWordsList !== null) {
    const words: RawWordItem[] = [];
    for (const rawWord of rawWordsList) {
      const parsed = parseWordRecord(rawWord);
      if (parsed) {
        words.push(parsed);
      }
    }
    const lines = groupFlatWordsIntoLines(words);
    return groupLinesIntoParagraphs(lines);
  }

  // 8. Markdown fallback for PaddleOCR-VL when only markdown text is returned
  if (model.startsWith('PaddleOCR-VL-') && typeof root.markdown === 'string') {
    const mdBlocks = root.markdown.split(/\n{2,}/).map((blockText, idx) => ({
      block_content: blockText,
      block_bbox: [0, idx * 40, pageWidth, (idx + 1) * 40],
    }));
    return extractLayoutBlocksToParagraphs(mdBlocks, pageWidth, pageHeight);
  }

  return [];
}

/**
 * Parses PaddleOCR v2 result payloads for both PP-OCRv6 (`returnWordBox: true`)
 * and PaddleOCR-VL (layout/markdown blocks) into canonical text, paragraphs,
 * and normalized [0..1] word boxes strictly aligned to canonical character offsets.
 * Accepts either a single JSON object or an array of JSONL records.
 */
export function parsePaddleOcrResultPayload(options: {
  readonly payload: unknown;
  readonly model: OcrModel;
  readonly fallbackWidth: number;
  readonly fallbackHeight: number;
}): ParsedOcrLayout {
  const { payload, model, fallbackWidth, fallbackHeight } = options;

  if (Array.isArray(payload)) {
    const roots: Record<string, unknown>[] = [];
    for (const entry of payload) {
      if (isRecord(entry)) {
        roots.push(unwrapPayloadRoot(entry));
      }
    }
    if (roots.length === 0) {
      return {
        canonicalText: '',
        paragraphs: [],
        wordBoxes: [],
        pageWidth: Math.max(1, fallbackWidth),
        pageHeight: Math.max(1, fallbackHeight),
      };
    }

    let pageWidth = Math.max(1, fallbackWidth);
    let pageHeight = Math.max(1, fallbackHeight);
    for (const root of roots) {
      const dims = readExplicitDimensionsFromPayload(root);
      if (dims !== null) {
        pageWidth = dims.pageWidth;
        pageHeight = dims.pageHeight;
        break;
      }
    }

    // Merge homogeneous ocrResults or layoutParsingResults arrays across JSONL lines
    // so cross-line paragraph grouping uses real page Y coordinates.
    const mergedLayoutResults: unknown[] = [];
    const mergedOcrResults: unknown[] = [];
    for (const root of roots) {
      if (Array.isArray(root.layoutParsingResults)) {
        mergedLayoutResults.push(...root.layoutParsingResults);
      }
      if (Array.isArray(root.ocrResults)) {
        mergedOcrResults.push(...root.ocrResults);
      }
    }
    if (mergedLayoutResults.length > 0) {
      const groups = extractGroupsFromSingleRoot(
        { layoutParsingResults: mergedLayoutResults },
        model,
        pageWidth,
        pageHeight,
      );
      return assembleCanonicalLayout(groups, pageWidth, pageHeight);
    }
    if (mergedOcrResults.length > 0) {
      const groups = extractGroupsFromSingleRoot(
        { ocrResults: mergedOcrResults },
        model,
        pageWidth,
        pageHeight,
      );
      return assembleCanonicalLayout(groups, pageWidth, pageHeight);
    }

    const allGroups: RawParagraphGroup[] = [];
    for (const root of roots) {
      allGroups.push(
        ...extractGroupsFromSingleRoot(root, model, pageWidth, pageHeight),
      );
    }
    return assembleCanonicalLayout(allGroups, pageWidth, pageHeight);
  }

  if (!isRecord(payload)) {
    return {
      canonicalText: '',
      paragraphs: [],
      wordBoxes: [],
      pageWidth: Math.max(1, fallbackWidth),
      pageHeight: Math.max(1, fallbackHeight),
    };
  }

  const root = unwrapPayloadRoot(payload);
  const { pageWidth, pageHeight } = readDimensionsFromPayload(
    root,
    fallbackWidth,
    fallbackHeight,
  );

  const groups = extractGroupsFromSingleRoot(
    root,
    model,
    pageWidth,
    pageHeight,
  );
  return assembleCanonicalLayout(groups, pageWidth, pageHeight);
}

export interface DetectedLineInput {
  readonly text: string;
  readonly box: unknown;
  readonly confidence?: number;
}

/**
 * Shared line-box-to-wordBox interpolation helper used by Local PP-OCRv6
 * (and reusable by other line-level OCR adapters) to emit normalized [0..1]
 * wordBoxes strictly aligned to canonicalText offsets in the segregated `ocr` layer.
 */
export function buildNormalizedLayoutFromLines(options: {
  readonly lines: readonly DetectedLineInput[];
  readonly fallbackWidth: number;
  readonly fallbackHeight: number;
}): ParsedOcrLayout {
  const pageWidth = Math.max(1, options.fallbackWidth);
  const pageHeight = Math.max(1, options.fallbackHeight);
  const rawLines: RawLineItem[] = [];

  for (const entry of options.lines) {
    const text = entry.text.replace(/\s+/g, ' ').trim();
    if (text.length === 0) {
      continue;
    }
    const region = parseFlexibleRegion(entry.box, false);
    if (!region) {
      continue;
    }
    const confidence =
      typeof entry.confidence === 'number' && Number.isFinite(entry.confidence)
        ? entry.confidence
        : undefined;
    const words = splitBoxAcrossTokens(text, region, confidence);
    const line = makeLineFromWords(words);
    if (line) {
      rawLines.push(line);
    }
  }

  const groups = groupLinesIntoParagraphs(rawLines);
  return assembleCanonicalLayout(groups, pageWidth, pageHeight);
}
