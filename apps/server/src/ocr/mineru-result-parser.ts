import type { OcrWordBox, PdfParagraph } from '@qiandu/shared';
import { OcrEngineError } from './ocr-engine.ts';
import {
  clamp01,
  stripSimpleMarkdownSyntax,
  type ParsedOcrLayout,
  type PixelBox,
} from './wordbox-layout.ts';
import {
  openZipBuffer,
  type ZipBufferArchive,
  type ZipBufferEntry,
} from './zip-reader.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function htmlTableToPlainText(html: string): string {
  const rowMatches = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi);
  if (!rowMatches || rowMatches.length === 0) {
    return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
  }
  const rows: string[] = [];
  for (const rowHtml of rowMatches) {
    const cellMatches = rowHtml.match(/<t[hd]\b[^>]*>[\s\S]*?<\/t[hd]>/gi);
    if (!cellMatches) {
      continue;
    }
    const cells = cellMatches
      .map((cell) =>
        decodeHtmlEntities(cell.replace(/<[^>]+>/g, ' '))
          .replace(/\s+/g, ' ')
          .trim(),
      )
      .filter((c) => c.length > 0);
    if (cells.length > 0) {
      rows.push(cells.join(' | '));
    }
  }
  return rows.join('\n');
}

function normalizeEquationText(raw: string): string {
  return raw
    .trim()
    .replace(/^\$\$\s*([\s\S]*?)\s*\$\$$/, '$1')
    .replace(/^\$\s*([\s\S]*?)\s*\$$/, '$1')
    .replace(/\\\[([\s\S]*?)\\\]/g, '$1')
    .trim();
}

function normalizeBboxTuple(
  raw: unknown,
): [number, number, number, number] | null {
  if (
    !Array.isArray(raw) ||
    raw.length !== 4 ||
    !raw.every((v) => typeof v === 'number' && Number.isFinite(v))
  ) {
    return null;
  }
  const [x0, y0, x1, y1] = raw as [number, number, number, number];
  return [
    Math.min(x0, x1),
    Math.min(y0, y1),
    Math.max(x0, x1),
    Math.max(y0, y1),
  ];
}

function applyTransformMatrixToBbox(
  bbox: readonly [number, number, number, number],
  matrix: unknown,
): [number, number, number, number] {
  if (
    !Array.isArray(matrix) ||
    matrix.length !== 3 ||
    !matrix.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 3 &&
        row.every((v) => typeof v === 'number' && Number.isFinite(v)),
    )
  ) {
    return [bbox[0], bbox[1], bbox[2], bbox[3]];
  }
  const m = matrix as readonly (readonly [number, number, number])[];
  const [x0, y0, x1, y1] = bbox;
  const corners: readonly (readonly [number, number])[] = [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [cx, cy] of corners) {
    const u = m[0]![0] * cx + m[0]![1] * cy + m[0]![2];
    const v = m[1]![0] * cx + m[1]![1] * cy + m[1]![2];
    const w = m[2]![0] * cx + m[2]![1] * cy + m[2]![2];
    if (Math.abs(w) < 1e-9) {
      return [bbox[0], bbox[1], bbox[2], bbox[3]];
    }
    const px = u / w;
    const py = v / w;
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  return [minX, minY, maxX, maxY];
}

function toPixelBox(
  bbox: readonly [number, number, number, number],
  scaleX: number,
  scaleY: number,
  pageWidth: number,
  pageHeight: number,
): PixelBox {
  const x = Math.max(0, Math.min(pageWidth, bbox[0] * scaleX));
  const y = Math.max(0, Math.min(pageHeight, bbox[1] * scaleY));
  const x2 = Math.max(x, Math.min(pageWidth, bbox[2] * scaleX));
  const y2 = Math.max(y, Math.min(pageHeight, bbox[3] * scaleY));
  return { x, y, width: x2 - x, height: y2 - y };
}

interface PositionedBlock {
  readonly text: string;
  readonly box: PixelBox;
  readonly isEquation: boolean;
}

/**
 * Tokenizes a line while recording exact character offsets inside `lineText`
 * so interpolated word boxes stay strictly aligned to the verbatim canonical text.
 * Equations remain whole tokens to preserve LaTeX readability and offsets.
 */
function interpolateWordBoxesForLine(params: {
  readonly lineText: string;
  readonly lineStartOffset: number;
  readonly lineBox: PixelBox;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly isEquation: boolean;
  readonly nextIndex: () => number;
}): OcrWordBox[] {
  const {
    lineText,
    lineStartOffset,
    lineBox,
    pageWidth,
    pageHeight,
    isEquation,
    nextIndex,
  } = params;
  const totalLen = Math.max(1, lineText.length);
  const out: OcrWordBox[] = [];

  if (isEquation) {
    const trimmed = lineText.trim();
    if (trimmed.length === 0) return out;
    const relStart = lineText.indexOf(trimmed);
    const startOffset = lineStartOffset + relStart;
    const normX = clamp01(lineBox.x / pageWidth);
    const normY = clamp01(lineBox.y / pageHeight);
    out.push({
      index: nextIndex(),
      text: trimmed,
      startOffset,
      endOffset: startOffset + trimmed.length,
      x: normX,
      y: normY,
      width: clamp01(Math.min(lineBox.width / pageWidth, 1 - normX)),
      height: clamp01(Math.min(lineBox.height / pageHeight, 1 - normY)),
    });
    return out;
  }

  // Keep Latin/digit/symbol runs intact, split CJK chars individually, skip whitespace.
  const tokenPattern =
    /[\u4e00-\u9fff\u3400-\u4dbf]|[^\s\u4e00-\u9fff\u3400-\u4dbf]+/g;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(lineText)) !== null) {
    const tokenText = match[0];
    const relStart = match.index;
    const relEnd = relStart + tokenText.length;
    const pxX = lineBox.x + (lineBox.width * relStart) / totalLen;
    const pxW = (lineBox.width * tokenText.length) / totalLen;
    const normX = clamp01(pxX / pageWidth);
    const normY = clamp01(lineBox.y / pageHeight);
    out.push({
      index: nextIndex(),
      text: tokenText,
      startOffset: lineStartOffset + relStart,
      endOffset: lineStartOffset + relEnd,
      x: normX,
      y: normY,
      width: clamp01(Math.min(pxW / pageWidth, 1 - normX)),
      height: clamp01(Math.min(lineBox.height / pageHeight, 1 - normY)),
    });
  }
  return out;
}

function assemblePositionedBlocks(
  blocks: readonly PositionedBlock[],
  pageWidth: number,
  pageHeight: number,
): ParsedOcrLayout {
  let canonicalText = '';
  const paragraphs: PdfParagraph[] = [];
  const wordBoxes: OcrWordBox[] = [];

  for (const block of blocks) {
    const lines = block.text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) {
      continue;
    }

    if (canonicalText.length > 0) {
      canonicalText += '\n\n';
    }
    const paragraphStart = canonicalText.length;
    const perLineHeight = block.box.height / lines.length;

    for (let li = 0; li < lines.length; li += 1) {
      if (li > 0) {
        canonicalText += '\n';
      }
      const lineText = lines[li]!;
      const lineStartOffset = canonicalText.length;
      canonicalText += lineText;

      const lineBox: PixelBox = {
        x: block.box.x,
        y: block.box.y + li * perLineHeight,
        width: block.box.width,
        height: perLineHeight,
      };
      wordBoxes.push(
        ...interpolateWordBoxesForLine({
          lineText,
          lineStartOffset,
          lineBox,
          pageWidth,
          pageHeight,
          isEquation: block.isEquation,
          nextIndex: () => wordBoxes.length,
        }),
      );
    }

    const paragraphEnd = canonicalText.length;
    paragraphs.push({
      index: paragraphs.length,
      text: canonicalText.slice(paragraphStart, paragraphEnd),
      startOffset: paragraphStart,
      endOffset: paragraphEnd,
      yTop: block.box.y,
      yBottom: block.box.y + block.box.height,
      fontSize: perLineHeight > 0 ? perLineHeight : 12,
      lineCount: lines.length,
    });
  }

  return {
    canonicalText,
    paragraphs,
    wordBoxes,
    pageWidth,
    pageHeight,
  };
}

function extractReadableTextFromBlock(block: Record<string, unknown>): {
  readonly text: string;
  readonly isEquation: boolean;
} {
  const blockType = typeof block.type === 'string' ? block.type : '';
  if (typeof block.html === 'string' && block.html.trim().length > 0) {
    return { text: htmlTableToPlainText(block.html), isEquation: false };
  }
  if (
    typeof block.table_body === 'string' &&
    block.table_body.trim().length > 0
  ) {
    return { text: htmlTableToPlainText(block.table_body), isEquation: false };
  }
  if (typeof block.latex === 'string' && block.latex.trim().length > 0) {
    return { text: normalizeEquationText(block.latex), isEquation: true };
  }
  if (typeof block.content === 'string' && block.content.trim().length > 0) {
    if (blockType.includes('table') && /<table/i.test(block.content)) {
      return { text: htmlTableToPlainText(block.content), isEquation: false };
    }
    if (blockType.includes('equation')) {
      return { text: normalizeEquationText(block.content), isEquation: true };
    }
    return {
      text: stripSimpleMarkdownSyntax(block.content),
      isEquation: false,
    };
  }
  if (typeof block.text === 'string' && block.text.trim().length > 0) {
    if (blockType.includes('equation')) {
      return { text: normalizeEquationText(block.text), isEquation: true };
    }
    return { text: stripSimpleMarkdownSyntax(block.text), isEquation: false };
  }
  return { text: '', isEquation: false };
}

function parseDocVortexMiddle(
  doc: Record<string, unknown>,
  fallbackWidth: number,
  fallbackHeight: number,
): ParsedOcrLayout {
  const extensions = isRecord(doc.extensions) ? doc.extensions : {};
  const layoutExt = isRecord(extensions.docvortex_layout)
    ? extensions.docvortex_layout
    : {};
  const layoutPages = Array.isArray(layoutExt.pages) ? layoutExt.pages : [];
  const transforms = isRecord(extensions.mineru_source_transforms)
    ? extensions.mineru_source_transforms
    : {};

  const resolvePageGeometry = (
    pageIdx: number,
  ): {
    readonly pageWidth: number;
    readonly pageHeight: number;
    readonly transformMatrix: unknown;
  } => {
    const pageDimEntry = layoutPages.find(
      (entry) => isRecord(entry) && entry.page_idx === pageIdx,
    );
    const pageWidth =
      isRecord(pageDimEntry) &&
      typeof pageDimEntry.width_pt === 'number' &&
      pageDimEntry.width_pt > 0
        ? pageDimEntry.width_pt
        : Math.max(1, fallbackWidth);
    const pageHeight =
      isRecord(pageDimEntry) &&
      typeof pageDimEntry.height_pt === 'number' &&
      pageDimEntry.height_pt > 0
        ? pageDimEntry.height_pt
        : Math.max(1, fallbackHeight);
    return {
      pageWidth,
      pageHeight,
      transformMatrix: transforms[String(pageIdx)],
    };
  };

  const pages = Array.isArray(doc.pages) ? doc.pages : [];
  const firstPage = pages.find(isRecord);
  const firstGeometry = resolvePageGeometry(
    firstPage && typeof firstPage.page_idx === 'number'
      ? firstPage.page_idx
      : 0,
  );
  const blocks: PositionedBlock[] = [];

  const emitBlock = (
    block: Record<string, unknown>,
    idx: number,
    geometry: {
      readonly pageWidth: number;
      readonly pageHeight: number;
      readonly transformMatrix: unknown;
    },
  ): void => {
    const children = Array.isArray(block.children)
      ? block.children.filter(isRecord)
      : [];
    if (children.length > 0) {
      for (let c = 0; c < children.length; c += 1) {
        emitBlock(children[c]!, idx + c, geometry);
      }
      return;
    }

    const { text, isEquation } = extractReadableTextFromBlock(block);
    if (text.length === 0) {
      return;
    }

    const { pageWidth, pageHeight, transformMatrix } = geometry;
    const rawBbox = normalizeBboxTuple(block.bbox);
    let box: PixelBox;
    if (rawBbox) {
      const maxVal = Math.max(...rawBbox);
      const isNormalized = maxVal <= 1.001;
      const isThousandScale = !isNormalized && maxVal <= 1000.5;
      const transformed = applyTransformMatrixToBbox(rawBbox, transformMatrix);
      const scaleX = isNormalized
        ? pageWidth
        : isThousandScale
          ? pageWidth / 1000
          : 1;
      const scaleY = isNormalized
        ? pageHeight
        : isThousandScale
          ? pageHeight / 1000
          : 1;
      box = toPixelBox(transformed, scaleX, scaleY, pageWidth, pageHeight);
    } else {
      box = {
        x: 0,
        y: Math.min(pageHeight * 0.9, idx * 32),
        width: pageWidth,
        height: Math.min(32, pageHeight * 0.1),
      };
    }
    // Rescale each page's box into firstGeometry dimensions so assemblePositionedBlocks
    // normalizes every block against its own page_idx width_pt/height_pt.
    if (
      pageWidth !== firstGeometry.pageWidth ||
      pageHeight !== firstGeometry.pageHeight
    ) {
      const rx = firstGeometry.pageWidth / pageWidth;
      const ry = firstGeometry.pageHeight / pageHeight;
      box = {
        x: box.x * rx,
        y: box.y * ry,
        width: box.width * rx,
        height: box.height * ry,
      };
    }
    blocks.push({ text, box, isEquation });
  };

  for (let p = 0; p < pages.length; p += 1) {
    const page = pages[p];
    if (!isRecord(page) || !Array.isArray(page.blocks)) {
      continue;
    }
    const pageIdx = typeof page.page_idx === 'number' ? page.page_idx : p;
    const geometry = resolvePageGeometry(pageIdx);
    for (let i = 0; i < page.blocks.length; i += 1) {
      const block = page.blocks[i];
      if (isRecord(block)) {
        emitBlock(block, i, geometry);
      }
    }
  }

  return assemblePositionedBlocks(
    blocks,
    firstGeometry.pageWidth,
    firstGeometry.pageHeight,
  );
}

function collectLegacyMiddleBlockText(block: Record<string, unknown>): {
  readonly text: string;
  readonly isEquation: boolean;
} {
  const parts: string[] = [];
  if (Array.isArray(block.lines)) {
    for (const rawLine of block.lines) {
      if (!isRecord(rawLine)) continue;
      if (Array.isArray(rawLine.spans)) {
        let lineText = '';
        for (const span of rawLine.spans) {
          if (!isRecord(span)) continue;
          const spanType = typeof span.type === 'string' ? span.type : '';
          const rawContent =
            typeof span.html === 'string'
              ? htmlTableToPlainText(span.html)
              : typeof span.content === 'string'
                ? spanType.includes('equation')
                  ? normalizeEquationText(span.content)
                  : span.content
                : '';
          lineText += rawContent;
        }
        const cleaned = lineText.trim();
        if (cleaned.length > 0) {
          parts.push(cleaned);
        }
      } else if (
        typeof rawLine.text === 'string' &&
        rawLine.text.trim().length > 0
      ) {
        parts.push(rawLine.text.trim());
      }
    }
  }
  if (parts.length > 0) {
    const blockType = typeof block.type === 'string' ? block.type : '';
    return {
      text: parts.join('\n'),
      isEquation: blockType.includes('equation'),
    };
  }
  return extractReadableTextFromBlock(block);
}

function parseLegacyMiddleJson(
  doc: Record<string, unknown>,
  fallbackWidth: number,
  fallbackHeight: number,
): ParsedOcrLayout {
  const pdfInfo = Array.isArray(doc.pdf_info) ? doc.pdf_info : [];
  const firstPage = pdfInfo.find(isRecord);
  const pageSize =
    firstPage &&
    Array.isArray(firstPage.page_size) &&
    firstPage.page_size.length >= 2 &&
    typeof firstPage.page_size[0] === 'number' &&
    firstPage.page_size[0] > 0 &&
    typeof firstPage.page_size[1] === 'number' &&
    firstPage.page_size[1] > 0
      ? ([firstPage.page_size[0], firstPage.page_size[1]] as const)
      : ([Math.max(1, fallbackWidth), Math.max(1, fallbackHeight)] as const);
  const [pageWidth, pageHeight] = pageSize;

  const blocks: PositionedBlock[] = [];
  const emitBlock = (block: Record<string, unknown>, idx: number): void => {
    const nestedBlocks = Array.isArray(block.blocks)
      ? block.blocks.filter(isRecord)
      : [];
    if (nestedBlocks.length > 0) {
      for (let i = 0; i < nestedBlocks.length; i += 1) {
        emitBlock(nestedBlocks[i]!, idx + i);
      }
      return;
    }
    const { text, isEquation } = collectLegacyMiddleBlockText(block);
    if (text.length === 0) {
      return;
    }
    const rawBbox = normalizeBboxTuple(block.bbox);
    const box = rawBbox
      ? toPixelBox(rawBbox, 1, 1, pageWidth, pageHeight)
      : {
          x: 0,
          y: Math.min(pageHeight * 0.9, idx * 32),
          width: pageWidth,
          height: Math.min(32, pageHeight * 0.1),
        };
    blocks.push({ text, box, isEquation });
  };

  for (const page of pdfInfo) {
    if (!isRecord(page)) continue;
    const rawBlocks =
      Array.isArray(page.para_blocks) && page.para_blocks.length > 0
        ? page.para_blocks
        : Array.isArray(page.preproc_blocks)
          ? page.preproc_blocks
          : [];
    for (let i = 0; i < rawBlocks.length; i += 1) {
      if (isRecord(rawBlocks[i])) {
        emitBlock(rawBlocks[i] as Record<string, unknown>, i);
      }
    }
  }

  return assemblePositionedBlocks(blocks, pageWidth, pageHeight);
}

function parseContentListJson(
  items: readonly unknown[],
  fallbackWidth: number,
  fallbackHeight: number,
): ParsedOcrLayout {
  const pageWidth = Math.max(1, fallbackWidth);
  const pageHeight = Math.max(1, fallbackHeight);
  const blocks: PositionedBlock[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!isRecord(item)) continue;
    const { text, isEquation } = extractReadableTextFromBlock(item);
    if (text.length === 0) continue;

    const rawBbox = normalizeBboxTuple(item.bbox);
    let box: PixelBox;
    if (rawBbox) {
      const maxVal = Math.max(...rawBbox);
      const scaleX =
        maxVal <= 1.001 ? pageWidth : maxVal <= 1000.5 ? pageWidth / 1000 : 1;
      const scaleY =
        maxVal <= 1.001 ? pageHeight : maxVal <= 1000.5 ? pageHeight / 1000 : 1;
      box = toPixelBox(rawBbox, scaleX, scaleY, pageWidth, pageHeight);
    } else {
      box = {
        x: 0,
        y: Math.min(pageHeight * 0.9, i * 32),
        width: pageWidth,
        height: Math.min(32, pageHeight * 0.1),
      };
    }
    blocks.push({ text, box, isEquation });
  }

  return assemblePositionedBlocks(blocks, pageWidth, pageHeight);
}

function parseMarkdownFallback(
  markdown: string,
  fallbackWidth: number,
  fallbackHeight: number,
): ParsedOcrLayout {
  const pageWidth = Math.max(1, fallbackWidth);
  const pageHeight = Math.max(1, fallbackHeight);
  const blocks = markdown
    .split(/\r?\n\s*\r?\n/)
    .map((b) => stripSimpleMarkdownSyntax(b))
    .filter((b) => b.length > 0);
  if (blocks.length === 0) {
    return {
      canonicalText: '',
      paragraphs: [],
      wordBoxes: [],
      pageWidth,
      pageHeight,
    };
  }

  let canonicalText = '';
  const paragraphs = blocks.map((text, index) => {
    if (canonicalText.length > 0) {
      canonicalText += '\n\n';
    }
    const startOffset = canonicalText.length;
    canonicalText += text;
    const endOffset = canonicalText.length;
    return {
      index,
      text,
      startOffset,
      endOffset,
      yTop: index * 32,
      yBottom: (index + 1) * 32,
      fontSize: 12,
      lineCount: text.split(/\r?\n/).length,
    };
  });

  // Markdown-only fallback has no layout coordinates, so emit empty wordBoxes.
  return {
    canonicalText,
    paragraphs,
    wordBoxes: [],
    pageWidth,
    pageHeight,
  };
}

function findEntryBySuffix(
  archive: ZipBufferArchive,
  predicate: (basename: string, fullPath: string) => boolean,
): ZipBufferEntry | null {
  for (const entry of archive.entries) {
    if (entry.isDirectory) continue;
    const lower = entry.path.toLowerCase();
    const slash = lower.lastIndexOf('/');
    const base = slash === -1 ? lower : lower.slice(slash + 1);
    if (predicate(base, lower)) {
      return entry;
    }
  }
  return null;
}

function readJsonEntry(
  archive: ZipBufferArchive,
  entry: ZipBufferEntry,
): unknown {
  const text = archive.readEntry(entry).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new OcrEngineError({
        category: 'task_failed',
        code: 'TASK_FAILED',
        retryable: false,
        message: `MinerU 结果 ZIP 中的 ${entry.path} 不是有效 JSON。`,
      });
    }
    throw error;
  }
}

export function parseMinerUResultZip(options: {
  readonly zipBytes: Uint8Array;
  readonly fallbackWidth: number;
  readonly fallbackHeight: number;
}): ParsedOcrLayout {
  const { zipBytes, fallbackWidth, fallbackHeight } = options;
  const archive = openZipBuffer(zipBytes);

  // 1. Prefer docvortex.middle 2.1 (MinerU 4.5.6+ `middle_json.json` or `middle.json`)
  const middleJsonCandidates = [
    findEntryBySuffix(archive, (b) => b === 'middle_json.json'),
    findEntryBySuffix(archive, (b) => b === 'middle.json'),
  ].filter((e): e is ZipBufferEntry => e !== null);

  for (const entry of middleJsonCandidates) {
    const parsed = readJsonEntry(archive, entry);
    if (isRecord(parsed) && parsed.schema === 'docvortex.middle') {
      return parseDocVortexMiddle(parsed, fallbackWidth, fallbackHeight);
    }
    if (isRecord(parsed) && Array.isArray(parsed.pdf_info)) {
      return parseLegacyMiddleJson(parsed, fallbackWidth, fallbackHeight);
    }
  }

  // 2. content_list.json / *_content_list.json
  const contentListEntry = findEntryBySuffix(
    archive,
    (b) => b === 'content_list.json' || b.endsWith('_content_list.json'),
  );
  if (contentListEntry) {
    const parsed = readJsonEntry(archive, contentListEntry);
    if (Array.isArray(parsed)) {
      return parseContentListJson(parsed, fallbackWidth, fallbackHeight);
    }
  }

  // 3. Markdown fallback (`full.md`, `markdown.md`, any `*.md`)
  const mdEntry =
    findEntryBySuffix(archive, (b) => b === 'full.md') ??
    findEntryBySuffix(archive, (b) => b === 'markdown.md') ??
    findEntryBySuffix(archive, (b) => b.endsWith('.md'));
  if (mdEntry) {
    const mdText = archive.readEntry(mdEntry).toString('utf8');
    return parseMarkdownFallback(mdText, fallbackWidth, fallbackHeight);
  }

  return {
    canonicalText: '',
    paragraphs: [],
    wordBoxes: [],
    pageWidth: Math.max(1, fallbackWidth),
    pageHeight: Math.max(1, fallbackHeight),
  };
}
