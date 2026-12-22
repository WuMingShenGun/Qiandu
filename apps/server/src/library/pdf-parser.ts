import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { PdfParagraph } from '@qiandu/shared';
import {
  getDocument,
  VerbosityLevel,
  type PDFDocumentProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';

export type { PDFDocumentProxy };

interface PdfDocumentOverview {
  readonly pageCount: number;
  readonly printedPages: readonly string[];
  readonly infoTitle: string | null;
}

interface ExtractedPdfPage {
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly canonicalText: string;
  readonly paragraphs: readonly PdfParagraph[];
  readonly hasNativeText: boolean;
  readonly charCount: number;
  readonly width: number;
  readonly height: number;
}

interface TextItemLike {
  readonly str: string;
  readonly transform: readonly number[];
  readonly width: number;
  readonly height: number;
  readonly hasEOL: boolean;
}

interface VisualSpan {
  readonly str: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly fontSize: number;
  readonly hasEOL: boolean;
}

interface VisualLine {
  readonly text: string;
  readonly xStart: number;
  readonly xEnd: number;
  readonly y: number;
  readonly fontSize: number;
}

const require = createRequire(import.meta.url);

interface PdfjsAssetUrls {
  readonly standardFontDataUrl?: string;
  readonly cMapUrl?: string;
  readonly wasmUrl?: string;
  readonly iccUrl?: string;
}

function toDirectoryUrl(directory: string): string {
  const normalized = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  return `${normalized}/`;
}

function resolveBundledPdfjsDir(): string | undefined {
  try {
    return dirname(require.resolve('pdfjs-dist/package.json'));
  } catch {
    return undefined;
  }
}

/**
 * Resolves pdfjs-dist runtime asset URLs on demand so packaged bundles can
 * point at an explicit asset root (env or config) without relying on the
 * source-tree node_modules layout.
 */
export function resolvePdfjsAssetUrls(
  assetsDirOverride?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): PdfjsAssetUrls {
  const override =
    assetsDirOverride?.trim() ||
    env.QIANDU_PDFJS_ASSETS_DIR?.trim() ||
    undefined;
  const baseDir =
    override !== undefined ? resolve(override) : resolveBundledPdfjsDir();
  if (baseDir === undefined) {
    return {};
  }
  return {
    standardFontDataUrl: toDirectoryUrl(join(baseDir, 'standard_fonts')),
    cMapUrl: toDirectoryUrl(join(baseDir, 'cmaps')),
    wasmUrl: toDirectoryUrl(join(baseDir, 'wasm')),
    iccUrl: toDirectoryUrl(join(baseDir, 'iccs')),
  };
}

function isTextItem(item: unknown): item is TextItemLike {
  return (
    typeof item === 'object' &&
    item !== null &&
    'str' in item &&
    typeof (item as { str?: unknown }).str === 'string' &&
    'transform' in item &&
    Array.isArray((item as { transform?: unknown }).transform)
  );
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

function joinSegments(left: string, right: string, forceSpace = false): string {
  const a = left.trimEnd();
  const b = right.trimStart();
  if (a.length === 0) {
    return b;
  }
  if (b.length === 0) {
    return a;
  }
  const lastChar = a[a.length - 1] ?? '';
  const firstChar = b[0] ?? '';

  if (a.endsWith('-') && /[A-Za-z]/.test(firstChar) && a.length >= 2) {
    const beforeHyphen = a[a.length - 2] ?? '';
    if (/[A-Za-z]/.test(beforeHyphen)) {
      return `${a.slice(0, -1)}${b}`;
    }
  }

  if (!forceSpace && (isCjkChar(lastChar) || isCjkChar(firstChar))) {
    return `${a}${b}`;
  }
  if (/[\s([{"'“‘]$/.test(a) || /^[\s,.;:!?)}\]"'”’，。；：！？、]/.test(b)) {
    return `${a}${b}`;
  }
  return `${a} ${b}`;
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

function groupSpansIntoLines(spans: readonly VisualSpan[]): VisualLine[] {
  if (spans.length === 0) {
    return [];
  }

  // Strict weak ordering: descending numeric Y (-a.y), tie-break by ascending numeric X.
  const sorted = [...spans].sort((a, b) => {
    if (a.y !== b.y) {
      return b.y - a.y;
    }
    return a.x - b.x;
  });

  const lineBuckets: Array<{
    readonly baselineY: number;
    readonly spans: VisualSpan[];
  }> = [];
  for (const span of sorted) {
    const lastBucket = lineBuckets[lineBuckets.length - 1];
    if (!lastBucket) {
      lineBuckets.push({ baselineY: span.y, spans: [span] });
      continue;
    }
    const anchor = lastBucket.spans[0]!;
    const yTolerance = Math.max(
      2,
      Math.min(anchor.fontSize, span.fontSize) * 0.35,
    );
    if (Math.abs(span.y - lastBucket.baselineY) <= yTolerance) {
      lastBucket.spans.push(span);
    } else {
      lineBuckets.push({ baselineY: span.y, spans: [span] });
    }
  }

  const lines: VisualLine[] = [];
  for (const entry of lineBuckets) {
    const bucket = entry.spans;
    bucket.sort((a, b) => {
      if (a.x !== b.x) {
        return a.x - b.x;
      }
      return b.y - a.y;
    });
    let text = '';
    let prevEndX = bucket[0]!.x;
    let maxFontSize = bucket[0]!.fontSize;
    let ySum = 0;

    for (let i = 0; i < bucket.length; i += 1) {
      const span = bucket[i]!;
      ySum += span.y;
      if (span.fontSize > maxFontSize) {
        maxFontSize = span.fontSize;
      }

      if (i === 0) {
        text = span.str;
      } else {
        const horizontalGap = span.x - prevEndX;
        const spaceThreshold = Math.max(1.5, span.fontSize * 0.22);
        if (
          text.endsWith(' ') ||
          span.str.startsWith(' ') ||
          horizontalGap <= spaceThreshold
        ) {
          text += span.str;
        } else {
          text = joinSegments(
            text,
            span.str,
            horizontalGap > span.fontSize * 0.3,
          );
        }
      }

      prevEndX = Math.max(prevEndX, span.x + Math.max(0, span.width));
    }

    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized.length === 0) {
      continue;
    }

    const xStart = bucket[0]!.x;
    const lastSpan = bucket[bucket.length - 1]!;
    const xEnd = Math.max(prevEndX, lastSpan.x + Math.max(0, lastSpan.width));
    lines.push({
      text: normalized,
      xStart,
      xEnd,
      y: ySum / bucket.length,
      fontSize: maxFontSize,
    });
  }

  return lines;
}

function buildParagraphsFromLines(lines: readonly VisualLine[]): {
  readonly canonicalText: string;
  readonly paragraphs: readonly PdfParagraph[];
} {
  if (lines.length === 0) {
    return { canonicalText: '', paragraphs: [] };
  }

  const positiveGaps: number[] = [];
  const leftMargins: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    leftMargins.push(lines[i]!.xStart);
    if (i > 0) {
      const gap = lines[i - 1]!.y - lines[i]!.y;
      if (gap > 0.5) {
        positiveGaps.push(gap);
      }
    }
  }

  const medianGap = median(positiveGaps);
  const minMargin = Math.min(...leftMargins);

  const groupedLines: VisualLine[][] = [[lines[0]!]];
  for (let i = 1; i < lines.length; i += 1) {
    const prev = lines[i - 1]!;
    const curr = lines[i]!;
    const verticalGap = prev.y - curr.y;
    const baseLineSpacing =
      medianGap !== null
        ? Math.min(medianGap, Math.max(prev.fontSize, curr.fontSize) * 1.9)
        : Math.max(prev.fontSize, curr.fontSize) * 1.35;

    const hasLargeVerticalGap = verticalGap > baseLineSpacing * 1.45;
    const hasFontSizeBreak = Math.abs(curr.fontSize - prev.fontSize) > 2;
    const hasFirstLineIndent =
      curr.xStart - minMargin > curr.fontSize * 1.2 &&
      /[.!?。！？…]["'”’]?$/.test(prev.text);

    if (hasLargeVerticalGap || hasFontSizeBreak || hasFirstLineIndent) {
      groupedLines.push([curr]);
    } else {
      groupedLines[groupedLines.length - 1]!.push(curr);
    }
  }

  const paragraphs: PdfParagraph[] = [];
  let canonicalText = '';

  for (let i = 0; i < groupedLines.length; i += 1) {
    const group = groupedLines[i]!;
    let paragraphText = group[0]!.text;
    let maxFontSize = group[0]!.fontSize;
    let yTop = group[0]!.y;
    let yBottom = group[0]!.y;

    for (let j = 1; j < group.length; j += 1) {
      const line = group[j]!;
      paragraphText = joinSegments(paragraphText, line.text);
      if (line.fontSize > maxFontSize) {
        maxFontSize = line.fontSize;
      }
      if (line.y > yTop) {
        yTop = line.y;
      }
      if (line.y < yBottom) {
        yBottom = line.y;
      }
    }

    if (canonicalText.length > 0) {
      canonicalText += '\n\n';
    }
    const startOffset = canonicalText.length;
    canonicalText += paragraphText;
    const endOffset = canonicalText.length;

    paragraphs.push({
      index: i,
      text: paragraphText,
      startOffset,
      endOffset,
      yTop,
      yBottom,
      fontSize: maxFontSize,
      lineCount: group.length,
    });
  }

  return { canonicalText, paragraphs };
}

interface OpenedPdfDocument {
  readonly doc: PDFDocumentProxy;
  readonly numPages: number;
  destroy(): Promise<void>;
}

/**
 * Opens a PDF document through pdfjs-dist legacy Node build using a fresh
 * Uint8Array copy so worker ArrayBuffer transfers never detach the caller's bytes.
 */
export async function openPdfDocument(
  bytes: Uint8Array,
  options?: { readonly pdfjsAssetsDir?: string },
): Promise<OpenedPdfDocument> {
  const freshCopy = new Uint8Array(bytes.byteLength);
  freshCopy.set(bytes);
  const assetUrls = resolvePdfjsAssetUrls(options?.pdfjsAssetsDir);

  const loadingTask = getDocument({
    data: freshCopy,
    verbosity: VerbosityLevel.ERRORS,
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    ...(assetUrls.standardFontDataUrl
      ? { standardFontDataUrl: assetUrls.standardFontDataUrl }
      : {}),
    ...(assetUrls.cMapUrl
      ? { cMapUrl: assetUrls.cMapUrl, cMapPacked: true }
      : {}),
    ...(assetUrls.wasmUrl ? { wasmUrl: assetUrls.wasmUrl } : {}),
    ...(assetUrls.iccUrl ? { iccUrl: assetUrls.iccUrl } : {}),
  });

  const doc = await loadingTask.promise;
  return {
    doc,
    numPages: doc.numPages,
    async destroy() {
      await loadingTask.destroy();
    },
  };
}

export async function readPdfDocumentOverview(
  doc: PDFDocumentProxy,
): Promise<PdfDocumentOverview> {
  const pageCount = doc.numPages;
  const rawLabels = await doc.getPageLabels().catch(() => null);
  const printedPages: string[] = [];

  for (let i = 0; i < pageCount; i += 1) {
    const rawLabel = rawLabels?.[i];
    if (typeof rawLabel === 'string' && rawLabel.trim().length > 0) {
      printedPages.push(rawLabel.trim());
    } else {
      printedPages.push(String(i + 1));
    }
  }

  let infoTitle: string | null = null;
  try {
    const metadata = await doc.getMetadata();
    const info = metadata.info as { Title?: unknown } | undefined;
    if (typeof info?.Title === 'string' && info.Title.trim().length > 0) {
      infoTitle = info.Title.trim();
    }
  } catch {
    infoTitle = null;
  }

  return {
    pageCount,
    printedPages,
    infoTitle,
  };
}

export async function extractNativePdfPage(
  doc: PDFDocumentProxy,
  physicalPage: number,
  printedPageOverride: string | null,
): Promise<ExtractedPdfPage> {
  const page = await doc.getPage(physicalPage);
  try {
    const viewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const spans: VisualSpan[] = [];

    for (const item of textContent.items) {
      if (!isTextItem(item)) {
        continue;
      }
      if (item.str.length === 0) {
        continue;
      }
      const transform = item.transform;
      const x = typeof transform[4] === 'number' ? transform[4] : 0;
      const y = typeof transform[5] === 'number' ? transform[5] : 0;
      const scaleY = Math.hypot(
        typeof transform[2] === 'number' ? transform[2] : 0,
        typeof transform[3] === 'number' ? transform[3] : 0,
      );
      const scaleX = Math.hypot(
        typeof transform[0] === 'number' ? transform[0] : 0,
        typeof transform[1] === 'number' ? transform[1] : 0,
      );
      const fontSize =
        item.height > 0
          ? item.height
          : scaleY > 0
            ? scaleY
            : scaleX > 0
              ? scaleX
              : 12;

      spans.push({
        str: item.str,
        x,
        y,
        width: typeof item.width === 'number' ? item.width : 0,
        fontSize,
        hasEOL: Boolean(item.hasEOL),
      });
    }

    const lines = groupSpansIntoLines(spans);
    const { canonicalText, paragraphs } = buildParagraphsFromLines(lines);
    const printedPage =
      printedPageOverride && printedPageOverride.trim().length > 0
        ? printedPageOverride.trim()
        : String(physicalPage);

    return {
      physicalPage,
      printedPage,
      canonicalText,
      paragraphs,
      hasNativeText: canonicalText.trim().length > 0,
      charCount: canonicalText.length,
      width: viewport.width,
      height: viewport.height,
    };
  } finally {
    page.cleanup();
  }
}
