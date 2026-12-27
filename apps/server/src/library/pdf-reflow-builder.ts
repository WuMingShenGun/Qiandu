import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_PAGE_BLOCKS_WINDOW_SPAN,
  type GetBookPageBlocksResponse,
  type OcrWordBox,
  type PageBlocksEntry,
  type PageBlocksLayerMode,
  type PdfParagraph,
  type PreSplitSentence,
  type SemanticBlock,
  type SpanPiece,
  type TextLayerType,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';

const PAGE_BLOCKS_SCHEMA_VER = 1 as const;

const PAGE_NUMBER_LINE_RE =
  /^(?:[-—–·•\s]*\d{1,5}[-—–·•\s]*|(?:page|p\.?)\s*\d{1,5}|第\s*\d{1,5}\s*页|[ivxlcdm]{1,6}|\d{1,5}\s*\/\s*\d{1,5})$/i;

const RUNNING_HEADER_WITH_PAGE_RE =
  /^(?:[^\r\n。！？!?;；]{1,36}\s*[·•|—–]\s*\d{1,5}|\d{1,5}\s*[·•|—–]\s*[^\r\n。！？!?;；]{1,36})$/;

const TERMINAL_SENTENCE_END_RE = /[。！？!?.]["'”’」』）)\]]*\s*$/;
const EDGE_SENTENCE_PUNCT_RE = /[。！？!?]/;
const MARKDOWN_HEADING_RE = /^(#{1,4})\s+(\S.*)$/;
const FENCE_RE = /^```([A-Za-z0-9_+-]*)\s*$/;
const DIVIDER_RE = /^(?:[-*_]\s*){3,}$/;
const UNORDERED_LIST_RE = /^([-*•·○●◆■]\s+)/;
const ORDERED_LIST_RE = /^(\d{1,3}[.)、]\s+)/;
const BLOCKQUOTE_RE = /^(>\s?)/;
const CN_CHAPTER_HEADING_RE =
  /^第\s*[零一二三四五六七八九十百千万\d]+\s*[卷部篇章回节讲编]\b/;
const EN_CHAPTER_HEADING_RE = /^(?:Chapter|Part)\s+\d+\b/i;
const EN_SECTION_HEADING_RE = /^Section\s+\d+\b/i;
const NUM_HEADING_L3_RE = /^\d+\.\d+\.\d+\s+\S/;
const NUM_HEADING_L2_RE = /^\d+\.\d+\s+\S/;
const CN_SECTION_HEADING_RE = /^[一二三四五六七八九十]+、\s*\S/;

export interface ReflowSourcePage {
  readonly physicalPage: number;
  readonly layerType: TextLayerType;
  readonly canonicalText: string;
  readonly hasVisualFigures?: boolean;
  readonly paragraphs?: readonly PdfParagraph[];
  readonly wordBoxes?: readonly OcrWordBox[];
}

interface RawLine {
  readonly rawStart: number;
  readonly rawEnd: number;
  readonly trimStart: number;
  readonly trimEnd: number;
  readonly text: string;
  readonly trimmed: string;
  readonly leadingSpaces: number;
  readonly isBlank: boolean;
  readonly lineEndingEnd: number;
  stripped: boolean;
}

interface RawSliceSegment {
  readonly physicalPage: number;
  readonly canonicalText: string;
  readonly rawStart: number;
  readonly rawEnd: number;
  readonly preserveNewline?: boolean;
}

interface MutableSpanPiece {
  renderedStart: number;
  renderedEnd: number;
  physicalPage: number;
  rawStartOffset: number;
  rawEndOffset: number;
}

interface PieceBuilder {
  text: string;
  pieces: MutableSpanPiece[];
}

type DraftBlock =
  | {
      kind: 'paragraph';
      builder: PieceBuilder;
      segments: RawSliceSegment[];
      rawEnd: number;
    }
  | {
      kind: 'heading';
      level: 1 | 2 | 3 | 4;
      builder: PieceBuilder;
      rawEnd: number;
    }
  | {
      kind: 'blockquote';
      builder: PieceBuilder;
      rawEnd: number;
    }
  | {
      kind: 'code';
      language: string | null;
      builder: PieceBuilder;
      rawEnd: number;
    }
  | {
      kind: 'list';
      ordered: boolean;
      items: Array<{ builder: PieceBuilder }>;
      rawEnd: number;
    }
  | {
      kind: 'divider';
      rawEnd: number;
    };

interface DraftPage {
  readonly physicalPage: number;
  readonly layerType: TextLayerType;
  readonly canonicalText: string;
  readonly hasVisualFigures: boolean;
  hasStitchedNextPrefix: boolean;
  skippedHeadEndOffset: number;
  blocks: DraftBlock[];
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

function splitRawLines(canonicalText: string): RawLine[] {
  const lines: RawLine[] = [];
  let cursor = 0;
  const len = canonicalText.length;

  while (cursor < len) {
    let lineEnd = cursor;
    while (
      lineEnd < len &&
      canonicalText[lineEnd] !== '\n' &&
      canonicalText[lineEnd] !== '\r'
    ) {
      lineEnd += 1;
    }

    let lineEndingEnd = lineEnd;
    if (lineEnd < len) {
      if (
        canonicalText[lineEnd] === '\r' &&
        canonicalText[lineEnd + 1] === '\n'
      ) {
        lineEndingEnd = lineEnd + 2;
      } else {
        lineEndingEnd = lineEnd + 1;
      }
    }

    const text = canonicalText.slice(cursor, lineEnd);
    let lead = 0;
    while (lead < text.length && /\s/.test(text[lead]!)) {
      lead += 1;
    }
    let trail = text.length;
    while (trail > lead && /\s/.test(text[trail - 1]!)) {
      trail -= 1;
    }
    let leadingSpaces = 0;
    for (let i = 0; i < lead; i += 1) {
      leadingSpaces += text[i] === '\t' ? 4 : 1;
    }

    lines.push({
      rawStart: cursor,
      rawEnd: lineEnd,
      trimStart: cursor + lead,
      trimEnd: cursor + trail,
      text,
      trimmed: text.slice(lead, trail),
      leadingSpaces,
      isBlank: lead === trail,
      lineEndingEnd,
      stripped: false,
    });

    cursor = lineEndingEnd;
  }

  return lines;
}

function normalizeEdgeSignature(trimmed: string): string {
  return trimmed.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
}

function isStandalonePageNumber(trimmed: string): boolean {
  return (
    trimmed.length > 0 &&
    trimmed.length <= 24 &&
    !EDGE_SENTENCE_PUNCT_RE.test(trimmed) &&
    PAGE_NUMBER_LINE_RE.test(trimmed)
  );
}

function isRunningHeaderWithPage(trimmed: string): boolean {
  return (
    trimmed.length > 0 &&
    trimmed.length <= 44 &&
    !EDGE_SENTENCE_PUNCT_RE.test(trimmed) &&
    RUNNING_HEADER_WITH_PAGE_RE.test(trimmed)
  );
}

function findFirstNonBlank(lines: readonly RawLine[]): RawLine | undefined {
  return lines.find((line) => !line.isBlank);
}

function findLastNonBlank(lines: readonly RawLine[]): RawLine | undefined {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i]!.isBlank) {
      return lines[i];
    }
  }
  return undefined;
}

function markStrippedEdgeLines(pagesLines: readonly RawLine[][]): void {
  const topCounts = new Map<string, number>();
  const bottomCounts = new Map<string, number>();

  for (const lines of pagesLines) {
    const first = findFirstNonBlank(lines);
    if (
      first &&
      first.trimmed.length <= 60 &&
      !EDGE_SENTENCE_PUNCT_RE.test(first.trimmed)
    ) {
      const sig = normalizeEdgeSignature(first.trimmed);
      if (sig.length > 0) {
        topCounts.set(sig, (topCounts.get(sig) ?? 0) + 1);
      }
    }
    const last = findLastNonBlank(lines);
    if (
      last &&
      last !== first &&
      last.trimmed.length <= 60 &&
      !EDGE_SENTENCE_PUNCT_RE.test(last.trimmed)
    ) {
      const sig = normalizeEdgeSignature(last.trimmed);
      if (sig.length > 0) {
        bottomCounts.set(sig, (bottomCounts.get(sig) ?? 0) + 1);
      }
    }
  }

  for (const lines of pagesLines) {
    const first = findFirstNonBlank(lines);
    if (first) {
      const sig = normalizeEdgeSignature(first.trimmed);
      if (
        isStandalonePageNumber(first.trimmed) ||
        isRunningHeaderWithPage(first.trimmed) ||
        ((topCounts.get(sig) ?? 0) >= 2 &&
          first.trimmed.length <= 60 &&
          !EDGE_SENTENCE_PUNCT_RE.test(first.trimmed))
      ) {
        first.stripped = true;
      }
    }
    const last = findLastNonBlank(lines);
    if (last && !last.stripped) {
      const sig = normalizeEdgeSignature(last.trimmed);
      if (
        isStandalonePageNumber(last.trimmed) ||
        isRunningHeaderWithPage(last.trimmed) ||
        ((bottomCounts.get(sig) ?? 0) >= 2 &&
          last.trimmed.length <= 60 &&
          !EDGE_SENTENCE_PUNCT_RE.test(last.trimmed))
      ) {
        last.stripped = true;
      }
    }
  }
}

function createPieceBuilder(): PieceBuilder {
  return { text: '', pieces: [] };
}

function appendSegmentToBuilder(
  builder: PieceBuilder,
  segment: RawSliceSegment,
): void {
  const { physicalPage, canonicalText, rawStart, rawEnd, preserveNewline } =
    segment;
  if (rawEnd <= rawStart) {
    return;
  }
  const slice = canonicalText.slice(rawStart, rawEnd);

  if (preserveNewline) {
    const renderedStart = builder.text.length;
    builder.text += slice;
    const prev = builder.pieces[builder.pieces.length - 1];
    if (
      prev !== undefined &&
      prev.physicalPage === physicalPage &&
      prev.renderedEnd === renderedStart &&
      prev.rawEndOffset === rawStart
    ) {
      prev.renderedEnd = builder.text.length;
      prev.rawEndOffset = rawEnd;
    } else {
      builder.pieces.push({
        renderedStart,
        renderedEnd: builder.text.length,
        physicalPage,
        rawStartOffset: rawStart,
        rawEndOffset: rawEnd,
      });
    }
    return;
  }

  if (builder.text.length === 0) {
    builder.text = slice;
    builder.pieces.push({
      renderedStart: 0,
      renderedEnd: slice.length,
      physicalPage,
      rawStartOffset: rawStart,
      rawEndOffset: rawEnd,
    });
    return;
  }

  const lastChar = builder.text[builder.text.length - 1] ?? '';
  const prevChar =
    builder.text.length >= 2
      ? (builder.text[builder.text.length - 2] ?? '')
      : '';
  const firstChar = slice[0] ?? '';

  // English end-of-line de-hyphenation: [a-zA-Z]-\n[a-z]
  if (
    lastChar === '-' &&
    /[A-Za-z]/.test(prevChar) &&
    /[a-z]/.test(firstChar) &&
    builder.pieces.length > 0
  ) {
    const lastPiece = builder.pieces[builder.pieces.length - 1]!;
    if (lastPiece.renderedEnd === builder.text.length) {
      builder.text = builder.text.slice(0, -1);
      lastPiece.renderedEnd -= 1;
      lastPiece.rawEndOffset -= 1;
      if (lastPiece.renderedEnd <= lastPiece.renderedStart) {
        builder.pieces.pop();
      }
      const renderedStart = builder.text.length;
      builder.text += slice;
      builder.pieces.push({
        renderedStart,
        renderedEnd: builder.text.length,
        physicalPage,
        rawStartOffset: rawStart,
        rawEndOffset: rawEnd,
      });
      return;
    }
  }

  const needsSpace =
    !isCjkChar(lastChar) &&
    !isCjkChar(firstChar) &&
    !/[\s([{"'“‘]$/.test(builder.text) &&
    !/^[\s,.;:!?)}\]"'”’，。；：！？、]/.test(slice);

  if (needsSpace) {
    // Synthetic space is intentionally excluded from SpanPiece ranges so every
    // piece strictly matches canonicalText.slice(rawStartOffset, rawEndOffset).
    builder.text += ' ';
  }

  const renderedStart = builder.text.length;
  builder.text += slice;
  const prev = builder.pieces[builder.pieces.length - 1];
  if (
    prev !== undefined &&
    prev.physicalPage === physicalPage &&
    prev.renderedEnd === renderedStart &&
    prev.rawEndOffset === rawStart
  ) {
    prev.renderedEnd = builder.text.length;
    prev.rawEndOffset = rawEnd;
  } else {
    builder.pieces.push({
      renderedStart,
      renderedEnd: builder.text.length,
      physicalPage,
      rawStartOffset: rawStart,
      rawEndOffset: rawEnd,
    });
  }
}

function detectHeading(
  line: RawLine,
): { readonly level: 1 | 2 | 3 | 4; readonly contentOffset: number } | null {
  const md = MARKDOWN_HEADING_RE.exec(line.trimmed);
  if (md) {
    const marker = md[1]!;
    const afterHashes = line.trimmed.indexOf(md[2]!, marker.length);
    return {
      level: marker.length as 1 | 2 | 3 | 4,
      contentOffset: line.trimStart + afterHashes,
    };
  }

  if (
    line.trimmed.length === 0 ||
    line.trimmed.length > 60 ||
    /[。！？；，,;]/.test(line.trimmed)
  ) {
    return null;
  }

  if (CN_CHAPTER_HEADING_RE.test(line.trimmed)) {
    const isSub = /[节讲回]/.test(line.trimmed.slice(0, 12));
    return { level: isSub ? 2 : 1, contentOffset: line.trimStart };
  }
  if (EN_CHAPTER_HEADING_RE.test(line.trimmed)) {
    return { level: 1, contentOffset: line.trimStart };
  }
  if (EN_SECTION_HEADING_RE.test(line.trimmed)) {
    return { level: 2, contentOffset: line.trimStart };
  }
  if (NUM_HEADING_L3_RE.test(line.trimmed)) {
    return { level: 3, contentOffset: line.trimStart };
  }
  if (
    NUM_HEADING_L2_RE.test(line.trimmed) ||
    CN_SECTION_HEADING_RE.test(line.trimmed)
  ) {
    return { level: 2, contentOffset: line.trimStart };
  }

  return null;
}

function matchListItem(
  trimmed: string,
): { readonly ordered: boolean; readonly markerLength: number } | null {
  const ul = UNORDERED_LIST_RE.exec(trimmed);
  if (ul) {
    return { ordered: false, markerLength: ul[1]!.length };
  }
  const ol = ORDERED_LIST_RE.exec(trimmed);
  if (ol) {
    return { ordered: true, markerLength: ol[1]!.length };
  }
  return null;
}

function parsePageBlocks(
  physicalPage: number,
  canonicalText: string,
  lines: readonly RawLine[],
): DraftBlock[] {
  const blocks: DraftBlock[] = [];
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx]!;
    if (line.isBlank || line.stripped) {
      idx += 1;
      continue;
    }

    // 1. Fenced code block
    const fence = FENCE_RE.exec(line.trimmed);
    if (fence) {
      const language = fence[1] ? fence[1] : null;
      const builder = createPieceBuilder();
      idx += 1;
      let lastEnd = line.rawEnd;
      let firstCodeLine = true;
      let prevLineEndingStart = -1;
      let prevLineEndingEnd = -1;
      while (idx < lines.length) {
        const inner = lines[idx]!;
        if (inner.stripped) {
          idx += 1;
          continue;
        }
        if (FENCE_RE.test(inner.trimmed) && inner.trimmed === '```') {
          lastEnd = inner.rawEnd;
          idx += 1;
          break;
        }
        if (!firstCodeLine && prevLineEndingEnd > prevLineEndingStart) {
          appendSegmentToBuilder(builder, {
            physicalPage,
            canonicalText,
            rawStart: prevLineEndingStart,
            rawEnd: prevLineEndingEnd,
            preserveNewline: true,
          });
        }
        appendSegmentToBuilder(builder, {
          physicalPage,
          canonicalText,
          rawStart: inner.rawStart,
          rawEnd: inner.rawEnd,
          preserveNewline: true,
        });
        prevLineEndingStart = inner.rawEnd;
        prevLineEndingEnd = inner.lineEndingEnd;
        lastEnd = inner.rawEnd;
        firstCodeLine = false;
        idx += 1;
      }
      if (builder.text.length > 0) {
        blocks.push({ kind: 'code', language, builder, rawEnd: lastEnd });
      }
      continue;
    }

    // 2. Indented code block (>= 4 leading spaces or tab)
    if (line.leadingSpaces >= 4) {
      const builder = createPieceBuilder();
      let lastEnd = line.rawEnd;
      let firstCodeLine = true;
      let prevLineEndingStart = -1;
      let prevLineEndingEnd = -1;
      while (idx < lines.length) {
        const cur = lines[idx]!;
        if (cur.isBlank || cur.stripped || cur.leadingSpaces < 4) {
          break;
        }
        if (!firstCodeLine && prevLineEndingEnd > prevLineEndingStart) {
          appendSegmentToBuilder(builder, {
            physicalPage,
            canonicalText,
            rawStart: prevLineEndingStart,
            rawEnd: prevLineEndingEnd,
            preserveNewline: true,
          });
        }
        appendSegmentToBuilder(builder, {
          physicalPage,
          canonicalText,
          rawStart: cur.rawStart,
          rawEnd: cur.rawEnd,
          preserveNewline: true,
        });
        prevLineEndingStart = cur.rawEnd;
        prevLineEndingEnd = cur.lineEndingEnd;
        lastEnd = cur.rawEnd;
        firstCodeLine = false;
        idx += 1;
      }
      if (builder.text.length > 0) {
        blocks.push({ kind: 'code', language: null, builder, rawEnd: lastEnd });
      }
      continue;
    }

    // 3. Divider
    if (DIVIDER_RE.test(line.trimmed)) {
      blocks.push({ kind: 'divider', rawEnd: line.rawEnd });
      idx += 1;
      continue;
    }

    // 4. Blockquote
    if (BLOCKQUOTE_RE.test(line.trimmed)) {
      const builder = createPieceBuilder();
      let lastEnd = line.rawEnd;
      while (idx < lines.length) {
        const cur = lines[idx]!;
        if (cur.isBlank || cur.stripped) {
          break;
        }
        const match = BLOCKQUOTE_RE.exec(cur.trimmed);
        if (!match) {
          break;
        }
        const contentStart = cur.trimStart + match[1]!.length;
        if (cur.trimEnd > contentStart) {
          appendSegmentToBuilder(builder, {
            physicalPage,
            canonicalText,
            rawStart: contentStart,
            rawEnd: cur.trimEnd,
          });
        }
        lastEnd = cur.rawEnd;
        idx += 1;
      }
      if (builder.text.length > 0) {
        blocks.push({ kind: 'blockquote', builder, rawEnd: lastEnd });
      }
      continue;
    }

    // 5. List
    const firstListMatch = matchListItem(line.trimmed);
    if (firstListMatch) {
      const ordered = firstListMatch.ordered;
      const items: Array<{ builder: PieceBuilder }> = [];
      let lastEnd = line.rawEnd;

      while (idx < lines.length) {
        const cur = lines[idx]!;
        if (cur.isBlank || cur.stripped) {
          break;
        }
        const lm = matchListItem(cur.trimmed);
        if (lm && lm.ordered === ordered) {
          const itemBuilder = createPieceBuilder();
          const contentStart = cur.trimStart + lm.markerLength;
          if (cur.trimEnd > contentStart) {
            appendSegmentToBuilder(itemBuilder, {
              physicalPage,
              canonicalText,
              rawStart: contentStart,
              rawEnd: cur.trimEnd,
            });
          }
          items.push({ builder: itemBuilder });
          lastEnd = cur.rawEnd;
          idx += 1;
          continue;
        }
        // Continuation line for the current list item
        if (
          lm ||
          detectHeading(cur) ||
          BLOCKQUOTE_RE.test(cur.trimmed) ||
          FENCE_RE.test(cur.trimmed)
        ) {
          break;
        }
        const currentItem = items[items.length - 1]!;
        appendSegmentToBuilder(currentItem.builder, {
          physicalPage,
          canonicalText,
          rawStart: cur.trimStart,
          rawEnd: cur.trimEnd,
        });
        lastEnd = cur.rawEnd;
        idx += 1;
      }

      if (items.length > 0) {
        blocks.push({ kind: 'list', ordered, items, rawEnd: lastEnd });
      }
      continue;
    }

    // 6. Heading
    const heading = detectHeading(line);
    if (heading) {
      const builder = createPieceBuilder();
      if (line.trimEnd > heading.contentOffset) {
        appendSegmentToBuilder(builder, {
          physicalPage,
          canonicalText,
          rawStart: heading.contentOffset,
          rawEnd: line.trimEnd,
        });
      }
      if (builder.text.length > 0) {
        blocks.push({
          kind: 'heading',
          level: heading.level,
          builder,
          rawEnd: line.rawEnd,
        });
      }
      idx += 1;
      continue;
    }

    // 7. Paragraph
    const builder = createPieceBuilder();
    const segments: RawSliceSegment[] = [];
    let lastEnd = line.rawEnd;

    while (idx < lines.length) {
      const cur = lines[idx]!;
      if (cur.isBlank || cur.stripped) {
        break;
      }
      if (
        segments.length > 0 &&
        (detectHeading(cur) ||
          matchListItem(cur.trimmed) ||
          BLOCKQUOTE_RE.test(cur.trimmed) ||
          FENCE_RE.test(cur.trimmed) ||
          DIVIDER_RE.test(cur.trimmed) ||
          cur.leadingSpaces >= 4)
      ) {
        break;
      }
      const segment: RawSliceSegment = {
        physicalPage,
        canonicalText,
        rawStart: cur.trimStart,
        rawEnd: cur.trimEnd,
      };
      appendSegmentToBuilder(builder, segment);
      segments.push(segment);
      lastEnd = cur.rawEnd;
      idx += 1;
    }

    if (builder.text.length > 0) {
      blocks.push({ kind: 'paragraph', builder, segments, rawEnd: lastEnd });
    }
  }

  return blocks;
}

function splitSentenceRangesByPage(
  blockId: string,
  text: string,
  rawStart: number,
  rawEnd: number,
  pieces: readonly SpanPiece[],
  startCounter: number,
): { readonly sentences: PreSplitSentence[]; readonly nextCounter: number } {
  let s = rawStart;
  let e = rawEnd;
  while (s < e && /\s/.test(text[s]!)) {
    s += 1;
  }
  while (e > s && /\s/.test(text[e - 1]!)) {
    e -= 1;
  }
  if (e <= s) {
    return { sentences: [], nextCounter: startCounter };
  }

  const pageSegments: Array<{
    renderedStart: number;
    renderedEnd: number;
    physicalPage: number;
  }> = [];

  for (const piece of pieces) {
    const overlapStart = Math.max(s, piece.renderedStart);
    const overlapEnd = Math.min(e, piece.renderedEnd);
    if (overlapEnd <= overlapStart) {
      continue;
    }
    const prev = pageSegments[pageSegments.length - 1];
    if (prev !== undefined && prev.physicalPage === piece.physicalPage) {
      prev.renderedEnd = overlapEnd;
    } else {
      pageSegments.push({
        renderedStart: overlapStart,
        renderedEnd: overlapEnd,
        physicalPage: piece.physicalPage,
      });
    }
  }

  if (pageSegments.length === 0) {
    return { sentences: [], nextCounter: startCounter };
  }

  const sentences: PreSplitSentence[] = [];
  let counter = startCounter;
  for (const seg of pageSegments) {
    sentences.push({
      sentenceId: `${blockId}-s${counter}`,
      renderedStart: seg.renderedStart,
      renderedEnd: seg.renderedEnd,
      physicalPage: seg.physicalPage,
    });
    counter += 1;
  }

  return { sentences, nextCounter: counter };
}

export function splitPreSplitSentences(
  blockId: string,
  text: string,
  pieces: readonly SpanPiece[],
): readonly PreSplitSentence[] {
  if (text.trim().length === 0 || pieces.length === 0) {
    return [];
  }

  const sentences: PreSplitSentence[] = [];
  let counter = 0;
  let sentenceStart = 0;
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    const isCjkTerm = ch === '。' || ch === '！' || ch === '？' || ch === '；';
    const isAsciiStrong = ch === '!' || ch === '?' || ch === ';';
    const isAsciiPeriod = ch === '.';

    let endAfterTerm = -1;
    if (isCjkTerm || isAsciiStrong) {
      endAfterTerm = i + 1;
      while (
        endAfterTerm < text.length &&
        (text[endAfterTerm] === ch ||
          '。！？；!?;'.includes(text[endAfterTerm]!))
      ) {
        endAfterTerm += 1;
      }
      while (
        endAfterTerm < text.length &&
        '"\'”’」』）)]'.includes(text[endAfterTerm]!)
      ) {
        endAfterTerm += 1;
      }
    } else if (isAsciiPeriod) {
      let cursor = i + 1;
      while (cursor < text.length && text[cursor] === '.') {
        cursor += 1;
      }
      while (cursor < text.length && '"\'”’」』）)]'.includes(text[cursor]!)) {
        cursor += 1;
      }
      if (cursor === text.length || /\s/.test(text[cursor]!)) {
        endAfterTerm = cursor;
      }
    }

    if (endAfterTerm !== -1) {
      const result = splitSentenceRangesByPage(
        blockId,
        text,
        sentenceStart,
        endAfterTerm,
        pieces,
        counter,
      );
      sentences.push(...result.sentences);
      counter = result.nextCounter;
      sentenceStart = endAfterTerm;
      i = endAfterTerm;
      continue;
    }

    i += 1;
  }

  if (sentenceStart < text.length) {
    const result = splitSentenceRangesByPage(
      blockId,
      text,
      sentenceStart,
      text.length,
      pieces,
      counter,
    );
    sentences.push(...result.sentences);
  }

  return sentences;
}

function finalizeDraftBlock(
  ownerPage: number,
  blockIndex: number,
  draft: DraftBlock,
): SemanticBlock {
  const blockId = `p${ownerPage}-b${blockIndex}`;
  switch (draft.kind) {
    case 'divider':
      return { kind: 'divider', blockId };
    case 'code':
      return {
        kind: 'code',
        blockId,
        language: draft.language,
        text: draft.builder.text,
        pieces: draft.builder.pieces,
      };
    case 'heading':
      return {
        kind: 'heading',
        blockId,
        level: draft.level,
        text: draft.builder.text,
        pieces: draft.builder.pieces,
        sentences: splitPreSplitSentences(
          blockId,
          draft.builder.text,
          draft.builder.pieces,
        ),
      };
    case 'blockquote':
      return {
        kind: 'blockquote',
        blockId,
        text: draft.builder.text,
        pieces: draft.builder.pieces,
        sentences: splitPreSplitSentences(
          blockId,
          draft.builder.text,
          draft.builder.pieces,
        ),
      };
    case 'paragraph':
      return {
        kind: 'paragraph',
        blockId,
        text: draft.builder.text,
        pieces: draft.builder.pieces,
        sentences: splitPreSplitSentences(
          blockId,
          draft.builder.text,
          draft.builder.pieces,
        ),
      };
    case 'list': {
      const items = draft.items.map((item, itemIdx) => ({
        text: item.builder.text,
        pieces: item.builder.pieces,
        sentences: splitPreSplitSentences(
          `${blockId}-i${itemIdx}`,
          item.builder.text,
          item.builder.pieces,
        ),
      }));
      return {
        kind: 'list',
        blockId,
        ordered: draft.ordered,
        items,
      };
    }
  }
}

/**
 * Pure Piece-Table PDF reflow block builder.
 * Never modifies input `canonicalText` strings; every emitted `SpanPiece`
 * satisfies `canonicalText(piece.physicalPage).slice(rawStartOffset, rawEndOffset)
 * === block.text.slice(renderedStart, renderedEnd)`.
 */
export function buildPdfReflowBlocks(
  sourcePages: readonly ReflowSourcePage[],
): PageBlocksEntry[] {
  if (sourcePages.length === 0) {
    return [];
  }

  const ordered = [...sourcePages].sort(
    (a, b) => a.physicalPage - b.physicalPage,
  );
  const pagesLines = ordered.map((page) => splitRawLines(page.canonicalText));
  markStrippedEdgeLines(pagesLines);

  const draftPages: DraftPage[] = ordered.map((page, index) => ({
    physicalPage: page.physicalPage,
    layerType: page.layerType,
    canonicalText: page.canonicalText,
    hasVisualFigures: page.hasVisualFigures === true,
    hasStitchedNextPrefix: false,
    skippedHeadEndOffset: 0,
    blocks: parsePageBlocks(
      page.physicalPage,
      page.canonicalText,
      pagesLines[index]!,
    ),
  }));

  // Cross-page backward paragraph stitching (supports multi-page chains P -> P+1 -> P+2)
  let activeTail: {
    ownerPageIdx: number;
    block: Extract<DraftBlock, { kind: 'paragraph' }>;
  } | null = null;

  for (let i = 0; i < draftPages.length; i += 1) {
    const page = draftPages[i]!;
    const prevPage = i > 0 ? draftPages[i - 1]! : null;
    const isConsecutive =
      prevPage !== null && page.physicalPage === prevPage.physicalPage + 1;

    if (
      isConsecutive &&
      activeTail !== null &&
      page.blocks.length > 0 &&
      page.blocks[0]!.kind === 'paragraph' &&
      !TERMINAL_SENTENCE_END_RE.test(activeTail.block.builder.text)
    ) {
      const head = page.blocks.shift()! as Extract<
        DraftBlock,
        { kind: 'paragraph' }
      >;
      for (const seg of head.segments) {
        appendSegmentToBuilder(activeTail.block.builder, seg);
      }
      draftPages[activeTail.ownerPageIdx]!.hasStitchedNextPrefix = true;
      page.skippedHeadEndOffset =
        page.blocks.length === 0 ? page.canonicalText.length : head.rawEnd;

      if (page.blocks.length === 0) {
        // Keep activeTail pointing at the original owner so P+2 can keep stitching.
        continue;
      }
    }

    const lastBlock = page.blocks[page.blocks.length - 1];
    if (lastBlock && lastBlock.kind === 'paragraph') {
      activeTail = { ownerPageIdx: i, block: lastBlock };
    } else {
      activeTail = null;
    }
  }

  return draftPages.map((page) => ({
    physicalPage: page.physicalPage,
    layerType: page.layerType,
    hasVisualFigures: page.hasVisualFigures,
    hasStitchedNextPrefix: page.hasStitchedNextPrefix,
    skippedHeadEndOffset: page.skippedHeadEndOffset,
    blocks: page.blocks.map((block, blockIdx) =>
      finalizeDraftBlock(page.physicalPage, blockIdx, block),
    ),
  }));
}

interface StoredBookPageRow {
  readonly physical_page: number;
  readonly layer_type: TextLayerType;
  readonly canonical_text: string;
  readonly has_visual_figures: number;
}

interface StoredPageBlocksRow {
  readonly physical_page: number;
  readonly layer_type: TextLayerType;
  readonly has_stitched_next_prefix: number;
  readonly skipped_head_end_offset: number;
  readonly blocks_json: string;
}

function loadSourcePagesForLayer(
  db: DatabaseSync,
  bookId: string,
  layerType: TextLayerType,
): ReflowSourcePage[] {
  const rows = db
    .prepare(
      `SELECT physical_page, layer_type, canonical_text, has_visual_figures
       FROM book_pages
       WHERE book_id = ? AND layer_type = ?
       ORDER BY physical_page ASC`,
    )
    .all(bookId, layerType) as unknown as StoredBookPageRow[];

  return rows.map((row) => ({
    physicalPage: row.physical_page,
    layerType: row.layer_type,
    canonicalText: row.canonical_text,
    hasVisualFigures: row.has_visual_figures === 1,
  }));
}

function persistBookPageBlocks(
  db: DatabaseSync,
  bookId: string,
  layerType: TextLayerType,
  built: readonly PageBlocksEntry[],
  updatedAt: string,
): void {
  const write = () => {
    db.prepare(
      `DELETE FROM book_page_blocks WHERE book_id = ? AND layer_type = ?`,
    ).run(bookId, layerType);

    const insert = db.prepare(
      `INSERT OR REPLACE INTO book_page_blocks (
         book_id, physical_page, layer_type,
         has_stitched_next_prefix, skipped_head_end_offset,
         blocks_json, schema_ver, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const page of built) {
      insert.run(
        bookId,
        page.physicalPage,
        page.layerType,
        page.hasStitchedNextPrefix ? 1 : 0,
        page.skippedHeadEndOffset,
        JSON.stringify(page.blocks),
        PAGE_BLOCKS_SCHEMA_VER,
        updatedAt,
      );
    }
  };

  if (db.isTransaction) {
    write();
  } else {
    withImmediateTransaction(db, write);
  }
}

export function rebuildBookPageBlocks(
  db: DatabaseSync,
  bookId: string,
  options?: { readonly layer?: TextLayerType; readonly updatedAt?: string },
): PageBlocksEntry[] {
  const layerType: TextLayerType = options?.layer ?? 'native';
  const updatedAt = options?.updatedAt ?? new Date().toISOString();
  const sourcePages = loadSourcePagesForLayer(db, bookId, layerType);
  const built = buildPdfReflowBlocks(sourcePages);
  persistBookPageBlocks(db, bookId, layerType, built, updatedAt);
  return built;
}

function ensureLayerBlocksBuilt(
  db: DatabaseSync,
  bookId: string,
  layerType: TextLayerType,
  updatedAt: string,
): void {
  const pageCountRow = db
    .prepare(
      `SELECT COUNT(*) AS count FROM book_pages WHERE book_id = ? AND layer_type = ?`,
    )
    .get(bookId, layerType) as { readonly count: number } | undefined;
  const pageCount = pageCountRow?.count ?? 0;
  if (pageCount === 0) {
    return;
  }

  const blockCountRow = db
    .prepare(
      `SELECT COUNT(*) AS count FROM book_page_blocks WHERE book_id = ? AND layer_type = ?`,
    )
    .get(bookId, layerType) as { readonly count: number } | undefined;
  const blockCount = blockCountRow?.count ?? 0;

  if (blockCount !== pageCount) {
    rebuildBookPageBlocks(db, bookId, { layer: layerType, updatedAt });
  }
}

function parseBlocksJson(raw: string): readonly SemanticBlock[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as readonly SemanticBlock[]) : [];
  } catch {
    return [];
  }
}

function readWindowRowsForLayer(
  db: DatabaseSync,
  bookId: string,
  layerType: TextLayerType,
  from: number,
  to: number,
): PageBlocksEntry[] {
  const rows = db
    .prepare(
      `SELECT b.physical_page, b.layer_type, b.has_stitched_next_prefix,
              b.skipped_head_end_offset, b.blocks_json,
              COALESCE(p.has_visual_figures, 0) AS has_visual_figures
       FROM book_page_blocks b
       LEFT JOIN book_pages p
         ON p.book_id = b.book_id
        AND p.physical_page = b.physical_page
        AND p.layer_type = b.layer_type
       WHERE b.book_id = ?
         AND b.layer_type = ?
         AND b.physical_page >= ?
         AND b.physical_page <= ?
       ORDER BY b.physical_page ASC`,
    )
    .all(bookId, layerType, from, to) as unknown as Array<
    StoredPageBlocksRow & { readonly has_visual_figures: number }
  >;

  return rows.map((row) => ({
    physicalPage: row.physical_page,
    layerType: row.layer_type,
    hasVisualFigures: row.has_visual_figures === 1,
    hasStitchedNextPrefix: row.has_stitched_next_prefix === 1,
    skippedHeadEndOffset: row.skipped_head_end_offset,
    blocks: parseBlocksJson(row.blocks_json),
  }));
}

export function getBookPageBlocksWindow(
  db: DatabaseSync,
  bookId: string,
  options: {
    readonly from: number;
    readonly to: number;
    readonly layer?: PageBlocksLayerMode;
    readonly updatedAt?: string;
  },
): GetBookPageBlocksResponse {
  const { from, to } = options;
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 1 ||
    to < 1 ||
    from > to ||
    to - from + 1 > MAX_PAGE_BLOCKS_WINDOW_SPAN
  ) {
    throw new RangeError(
      `Invalid page-blocks window [${from}, ${to}] (must satisfy 1 <= from <= to and span <= ${MAX_PAGE_BLOCKS_WINDOW_SPAN}).`,
    );
  }

  const layer: PageBlocksLayerMode = options.layer ?? 'auto';
  const updatedAt = options.updatedAt ?? new Date().toISOString();

  const meta = db
    .prepare(
      `SELECT b.page_count,
              COALESCE((SELECT MAX(p.physical_page) FROM book_pages p WHERE p.book_id = b.id), 0) AS max_page
       FROM books b
       WHERE b.id = ? AND b.deleted_at IS NULL`,
    )
    .get(bookId) as
    { readonly page_count: number; readonly max_page: number } | undefined;
  const totalPages = Math.max(meta?.page_count ?? 0, meta?.max_page ?? 0);

  if (layer === 'native' || layer === 'ocr') {
    ensureLayerBlocksBuilt(db, bookId, layer, updatedAt);
    const pages = readWindowRowsForLayer(db, bookId, layer, from, to);
    return {
      bookId,
      totalPages,
      fromPage: from,
      toPage: to,
      pages,
    };
  }

  // layer === 'auto': lazily backfill whichever layers exist for this book,
  // then prefer non-empty OCR per page with clean fallback to native.
  ensureLayerBlocksBuilt(db, bookId, 'native', updatedAt);
  ensureLayerBlocksBuilt(db, bookId, 'ocr', updatedAt);

  const ocrCharRows = db
    .prepare(
      `SELECT physical_page, char_count
       FROM book_pages
       WHERE book_id = ? AND layer_type = 'ocr'
         AND physical_page >= ? AND physical_page <= ?`,
    )
    .all(bookId, from, to) as unknown as Array<{
    readonly physical_page: number;
    readonly char_count: number;
  }>;
  const ocrCharByPage = new Map(
    ocrCharRows.map((row) => [row.physical_page, row.char_count]),
  );

  const nativeEntries = readWindowRowsForLayer(db, bookId, 'native', from, to);
  const ocrEntries = readWindowRowsForLayer(db, bookId, 'ocr', from, to);

  const byPage = new Map<number, PageBlocksEntry>();
  for (const entry of nativeEntries) {
    byPage.set(entry.physicalPage, entry);
  }
  for (const entry of ocrEntries) {
    const hasNative = byPage.has(entry.physicalPage);
    const ocrChars = ocrCharByPage.get(entry.physicalPage) ?? 0;
    if (!hasNative || ocrChars > 0) {
      byPage.set(entry.physicalPage, entry);
    }
  }

  const pages = Array.from(byPage.values()).sort(
    (a, b) => a.physicalPage - b.physicalPage,
  );

  return {
    bookId,
    totalPages,
    fromPage: from,
    toPage: to,
    pages,
  };
}
