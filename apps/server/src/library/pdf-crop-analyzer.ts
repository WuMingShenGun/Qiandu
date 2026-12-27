import type { DatabaseSync } from 'node:sqlite';
import {
  CROP_HEADER_FOOTER_BAND,
  CROP_MARGINS_SCHEMA_VER,
  CROP_MAX_SAMPLE_PAGES,
  CROP_OVERFLOW_EXEMPT_THRESHOLD,
  CROP_SAFETY_PADDING,
  ZERO_PAGE_MARGINS,
  clampCropMargin,
  type BookCropMargins,
  type NormalizedPageMargins,
} from '@qiandu/shared';
import { OPS, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { openPdfDocument, type PDFDocumentProxy } from './pdf-parser.ts';

export interface NormalizedElementBox {
  readonly xMin: number;
  readonly yMin: number;
  readonly xMax: number;
  readonly yMax: number;
  readonly text?: string;
  readonly kind?: 'text' | 'image' | 'graphic';
}

export interface PageGeometrySample {
  readonly physicalPage: number;
  readonly width: number;
  readonly height: number;
  readonly elements: readonly NormalizedElementBox[];
}

const PAGE_NUMBER_RE =
  /^(?:[-—–·•\s]*\d{1,5}[-—–·•\s]*|(?:page|p\.?)\s*\d{1,5}|第\s*\d{1,5}\s*页|[ivxlcdm]{1,6}|\d{1,5}\s*\/\s*\d{1,5})$/i;

const SHORT_HEADER_MAX_CHARS = 32;
const BAND_DENSE_ELEMENT_COUNT = 4;
const BAND_DENSE_TOTAL_WIDTH = 0.65;
const BAND_DENSE_TOTAL_CHARS = 60;
const BAND_BODY_GAP_MIN = 0.025;
const MIN_PARITY_BUCKET_PAGES = 3;
const WIDE_FIGURE_WIDTH_THRESHOLD = 0.3;

function normalizeHeaderSignature(raw: string): string {
  return raw.trim().replace(/\d+/g, '#').replace(/\s+/g, ' ').toLowerCase();
}

function isPageNumberText(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.length > 0 && trimmed.length <= 20 && PAGE_NUMBER_RE.test(trimmed)
  );
}

function isDenseEdgeBand(elements: readonly NormalizedElementBox[]): boolean {
  if (elements.length === 0) {
    return false;
  }
  if (elements.length >= BAND_DENSE_ELEMENT_COUNT) {
    return true;
  }
  let totalWidth = 0;
  let totalChars = 0;
  for (const el of elements) {
    const w = Math.max(0, el.xMax - el.xMin);
    if (
      (el.kind === 'image' || el.kind === 'graphic') &&
      w > WIDE_FIGURE_WIDTH_THRESHOLD
    ) {
      return true;
    }
    totalWidth += w;
    totalChars += el.text?.trim().length ?? 0;
  }
  return (
    totalWidth > BAND_DENSE_TOTAL_WIDTH || totalChars > BAND_DENSE_TOTAL_CHARS
  );
}

/**
 * Evenly selects up to `maxSamples` pages (excluding cover page 1), preferring
 * `content` pages while preserving odd/even page parity balance.
 */
export function selectCropSamplePages(
  totalPages: number,
  contentPages: readonly number[],
  maxSamples: number = CROP_MAX_SAMPLE_PAGES,
): number[] {
  const safeTotal = Math.floor(totalPages);
  const safeCap = Math.max(1, Math.floor(maxSamples));
  if (safeTotal <= 1) {
    return [];
  }

  const uniqueContent = Array.from(
    new Set(
      contentPages.filter(
        (p) => Number.isInteger(p) && p >= 2 && p <= safeTotal,
      ),
    ),
  ).sort((a, b) => a - b);

  const pool =
    uniqueContent.length > 0
      ? uniqueContent
      : Array.from({ length: safeTotal - 1 }, (_, i) => i + 2);

  if (pool.length <= safeCap) {
    return pool;
  }

  const pickEvenly = (list: readonly number[], count: number): number[] => {
    if (count <= 0 || list.length === 0) {
      return [];
    }
    if (list.length <= count) {
      return [...list];
    }
    if (count === 1) {
      return [list[Math.floor(list.length / 2)]!];
    }
    const out: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const idx = Math.round((i * (list.length - 1)) / (count - 1));
      out.push(list[idx]!);
    }
    return out;
  };

  const odds = pool.filter((p) => p % 2 === 1);
  const evens = pool.filter((p) => p % 2 === 0);
  const half = Math.floor(safeCap / 2);
  let oddQuota = Math.min(odds.length, half);
  const evenQuota = Math.min(evens.length, safeCap - oddQuota);
  if (oddQuota + evenQuota < safeCap && odds.length > oddQuota) {
    oddQuota = Math.min(odds.length, safeCap - evenQuota);
  }

  return [...pickEvenly(odds, oddQuota), ...pickEvenly(evens, evenQuota)].sort(
    (a, b) => a - b,
  );
}

/**
 * Strips repeated short running headers, footers, and page numbers residing inside
 * the top/bottom 12% bands without removing dense body paragraphs or wide figures.
 */
export function stripHeaderFooterNoise(
  samples: readonly PageGeometrySample[],
): PageGeometrySample[] {
  const topSignatures = new Map<string, Set<number>>();
  const bottomSignatures = new Map<string, Set<number>>();

  for (const sample of samples) {
    for (const el of sample.elements) {
      const text = el.text?.trim() ?? '';
      if (
        (el.kind !== undefined && el.kind !== 'text') ||
        text.length === 0 ||
        text.length > SHORT_HEADER_MAX_CHARS
      ) {
        continue;
      }
      const sig = normalizeHeaderSignature(text);
      if (el.yMax <= CROP_HEADER_FOOTER_BAND) {
        const set = topSignatures.get(sig) ?? new Set<number>();
        set.add(sample.physicalPage);
        topSignatures.set(sig, set);
      } else if (el.yMin >= 1 - CROP_HEADER_FOOTER_BAND) {
        const set = bottomSignatures.get(sig) ?? new Set<number>();
        set.add(sample.physicalPage);
        bottomSignatures.set(sig, set);
      }
    }
  }

  return samples.map((sample) => {
    const topBand: NormalizedElementBox[] = [];
    const bottomBand: NormalizedElementBox[] = [];
    const bodyBand: NormalizedElementBox[] = [];

    for (const el of sample.elements) {
      if (el.yMax <= CROP_HEADER_FOOTER_BAND) {
        topBand.push(el);
      } else if (el.yMin >= 1 - CROP_HEADER_FOOTER_BAND) {
        bottomBand.push(el);
      } else {
        bodyBand.push(el);
      }
    }

    const topDense = isDenseEdgeBand(topBand);
    const bottomDense = isDenseEdgeBand(bottomBand);
    const bodyMinY =
      bodyBand.length > 0 ? Math.min(...bodyBand.map((el) => el.yMin)) : 0.5;
    const bodyMaxY =
      bodyBand.length > 0 ? Math.max(...bodyBand.map((el) => el.yMax)) : 0.5;

    const filterBand = (
      band: readonly NormalizedElementBox[],
      isDense: boolean,
      position: 'top' | 'bottom',
    ): NormalizedElementBox[] => {
      return band.filter((el) => {
        if (el.kind === 'image' || el.kind === 'graphic') {
          return true;
        }
        const text = el.text?.trim() ?? '';
        if (text.length === 0) {
          return true;
        }
        if (isPageNumberText(text)) {
          return false;
        }
        if (isDense || text.length > SHORT_HEADER_MAX_CHARS) {
          return true;
        }
        const sig = normalizeHeaderSignature(text);
        const sigCount =
          position === 'top'
            ? (topSignatures.get(sig)?.size ?? 0)
            : (bottomSignatures.get(sig)?.size ?? 0);
        const isRepeating = sigCount >= 2;
        const hasVerticalGap =
          position === 'top'
            ? bodyMinY - el.yMax >= BAND_BODY_GAP_MIN
            : el.yMin - bodyMaxY >= BAND_BODY_GAP_MIN;

        return !(isRepeating || (bodyBand.length > 0 && hasVerticalGap));
      });
    };

    const kept = [
      ...filterBand(topBand, topDense, 'top'),
      ...bodyBand,
      ...filterBand(bottomBand, bottomDense, 'bottom'),
    ];
    return {
      physicalPage: sample.physicalPage,
      width: sample.width,
      height: sample.height,
      elements: kept,
    };
  });
}

function computePercentile(
  sorted: readonly number[],
  percentile: number,
): number {
  if (sorted.length === 0) {
    return 0;
  }
  if (sorted.length === 1) {
    return sorted[0]!;
  }
  const index = (percentile / 100) * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) {
    return sorted[lower]!;
  }
  const weight = index - lower;
  return sorted[lower]! * (1 - weight) + sorted[upper]! * weight;
}

function roundMargin(value: number): number {
  return Math.round(clampCropMargin(value) * 10000) / 10000;
}

function computeMarginsFromElements(
  elements: readonly NormalizedElementBox[],
): NormalizedPageMargins {
  if (elements.length === 0) {
    return ZERO_PAGE_MARGINS;
  }
  const xMins = elements.map((el) => el.xMin).sort((a, b) => a - b);
  const yMins = elements.map((el) => el.yMin).sort((a, b) => a - b);
  const xMaxs = elements.map((el) => el.xMax).sort((a, b) => a - b);
  const yMaxs = elements.map((el) => el.yMax).sort((a, b) => a - b);

  const p3Left = computePercentile(xMins, 3);
  const p3Top = computePercentile(yMins, 3);
  const p97Right = computePercentile(xMaxs, 97);
  const p97Bottom = computePercentile(yMaxs, 97);

  return {
    left: roundMargin(p3Left - CROP_SAFETY_PADDING),
    top: roundMargin(p3Top - CROP_SAFETY_PADDING),
    right: roundMargin(1 - (p97Right + CROP_SAFETY_PADDING)),
    bottom: roundMargin(1 - (p97Bottom + CROP_SAFETY_PADDING)),
  };
}

function pageOverflowsMargins(
  elements: readonly NormalizedElementBox[],
  margins: NormalizedPageMargins,
): boolean {
  if (elements.length === 0) {
    return false;
  }
  const minAllowedX = margins.left - CROP_OVERFLOW_EXEMPT_THRESHOLD;
  const minAllowedY = margins.top - CROP_OVERFLOW_EXEMPT_THRESHOLD;
  const maxAllowedX = 1 - margins.right + CROP_OVERFLOW_EXEMPT_THRESHOLD;
  const maxAllowedY = 1 - margins.bottom + CROP_OVERFLOW_EXEMPT_THRESHOLD;

  for (const el of elements) {
    if (
      el.xMin < minAllowedX ||
      el.yMin < minAllowedY ||
      el.xMax > maxAllowedX ||
      el.yMax > maxAllowedY
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Computes denoised odd/even P3/P97 + 1.8% safe PDF crop margins with automatic
 * single-page exemption for cover page 1 and any page overflowing > 1.0%.
 */
export function analyzeCropMargins(
  rawSamples: readonly PageGeometrySample[],
  options?: {
    readonly computedAt?: string;
    readonly overflowScanPages?: readonly PageGeometrySample[];
  },
): BookCropMargins | null {
  const computedAt = options?.computedAt ?? new Date().toISOString();
  const nonCoverSamples = rawSamples.filter(
    (s) => s.physicalPage !== 1 && s.elements.length > 0,
  );
  if (nonCoverSamples.length === 0) {
    return {
      schemaVer: CROP_MARGINS_SCHEMA_VER,
      odd: ZERO_PAGE_MARGINS,
      even: ZERO_PAGE_MARGINS,
      exemptedPages: [1],
      sampledPageCount: 0,
      computedAt,
    };
  }

  const denoisedSamples = stripHeaderFooterNoise(nonCoverSamples);
  const withContent = denoisedSamples.filter((s) => s.elements.length > 0);
  if (withContent.length === 0) {
    return {
      schemaVer: CROP_MARGINS_SCHEMA_VER,
      odd: ZERO_PAGE_MARGINS,
      even: ZERO_PAGE_MARGINS,
      exemptedPages: [1],
      sampledPageCount: nonCoverSamples.length,
      computedAt,
    };
  }

  const oddPages = withContent.filter((s) => s.physicalPage % 2 === 1);
  const evenPages = withContent.filter((s) => s.physicalPage % 2 === 0);
  const allElements = withContent.flatMap((s) => s.elements);

  const oddMargins = computeMarginsFromElements(
    oddPages.length >= MIN_PARITY_BUCKET_PAGES
      ? oddPages.flatMap((s) => s.elements)
      : allElements,
  );
  const evenMargins = computeMarginsFromElements(
    evenPages.length >= MIN_PARITY_BUCKET_PAGES
      ? evenPages.flatMap((s) => s.elements)
      : allElements,
  );

  const exemptedSet = new Set<number>([1]);
  const scanPages = options?.overflowScanPages
    ? stripHeaderFooterNoise(
        options.overflowScanPages.filter((s) => s.physicalPage !== 1),
      )
    : denoisedSamples;

  for (const page of scanPages) {
    const activeMargins =
      page.physicalPage % 2 === 1 ? oddMargins : evenMargins;
    if (pageOverflowsMargins(page.elements, activeMargins)) {
      exemptedSet.add(page.physicalPage);
    }
  }

  return {
    schemaVer: CROP_MARGINS_SCHEMA_VER,
    odd: oddMargins,
    even: evenMargins,
    exemptedPages: Array.from(exemptedSet).sort((a, b) => a - b),
    sampledPageCount: nonCoverSamples.length,
    computedAt,
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function applyAffinePoint(
  x: number,
  y: number,
  m: readonly number[],
): readonly [number, number] {
  return [
    x * (m[0] ?? 1) + y * (m[2] ?? 0) + (m[4] ?? 0),
    x * (m[1] ?? 0) + y * (m[3] ?? 1) + (m[5] ?? 0),
  ];
}

function isTextItemWithTransform(item: unknown): item is {
  readonly str: string;
  readonly transform: readonly number[];
  readonly width: number;
  readonly height: number;
} {
  return (
    typeof item === 'object' &&
    item !== null &&
    'str' in item &&
    typeof (item as { str?: unknown }).str === 'string' &&
    'transform' in item &&
    Array.isArray((item as { transform?: unknown }).transform)
  );
}

/**
 * Extracts normalized [0, 1] top-down text and image bounding boxes from a
 * single pdfjs page, accounting for page rotation via viewport transform.
 */
async function extractPageGeometryFromPdf(
  doc: PDFDocumentProxy,
  physicalPage: number,
): Promise<PageGeometrySample> {
  const page = await doc.getPage(physicalPage);
  try {
    const viewport = page.getViewport({ scale: 1 });
    const pageW = Math.max(1, viewport.width);
    const pageH = Math.max(1, viewport.height);
    const elements: NormalizedElementBox[] = [];

    const textContent = await page.getTextContent();
    for (const item of textContent.items) {
      if (!isTextItemWithTransform(item)) {
        continue;
      }
      const trimmed = item.str.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const t = item.transform;
      const x = typeof t[4] === 'number' ? t[4] : 0;
      const y = typeof t[5] === 'number' ? t[5] : 0;
      const scaleY = Math.hypot(
        typeof t[2] === 'number' ? t[2] : 0,
        typeof t[3] === 'number' ? t[3] : 0,
      );
      const itemW =
        typeof item.width === 'number' && item.width > 0 ? item.width : 0;
      const itemH =
        typeof item.height === 'number' && item.height > 0
          ? item.height
          : scaleY > 0
            ? scaleY
            : 12;

      const p0 = applyAffinePoint(x, y, viewport.transform);
      const p1 = applyAffinePoint(x + itemW, y + itemH, viewport.transform);
      const xMin = clamp01(Math.min(p0[0], p1[0]) / pageW);
      const xMax = clamp01(Math.max(p0[0], p1[0]) / pageW);
      const yMin = clamp01(Math.min(p0[1], p1[1]) / pageH);
      const yMax = clamp01(Math.max(p0[1], p1[1]) / pageH);

      if (xMax > xMin || yMax > yMin) {
        elements.push({ xMin, yMin, xMax, yMax, text: trimmed, kind: 'text' });
      }
    }

    // Best-effort capture of embedded image/figure bounds via operator list CTM stack
    try {
      const opList = await page.getOperatorList();
      const stack: number[][] = [];
      let ctm: number[] = [1, 0, 0, 1, 0, 0];

      for (let i = 0; i < opList.fnArray.length; i += 1) {
        const fn = opList.fnArray[i];
        const args = opList.argsArray[i] as unknown[];
        if (fn === OPS.save) {
          stack.push([...ctm]);
        } else if (fn === OPS.restore) {
          ctm = stack.pop() ?? [1, 0, 0, 1, 0, 0];
        } else if (
          fn === OPS.transform &&
          Array.isArray(args) &&
          args.length >= 6
        ) {
          ctm = Util.transform(ctm, args as number[]);
        } else if (
          fn === OPS.paintImageXObject ||
          fn === OPS.paintInlineImageXObject ||
          fn === OPS.paintImageMaskXObject
        ) {
          // Unit square [0,0]..[1,1] transformed by CTM -> PDF space -> viewport space
          const pdfP0 = applyAffinePoint(0, 0, ctm);
          const pdfP1 = applyAffinePoint(1, 1, ctm);
          const vpP0 = applyAffinePoint(pdfP0[0], pdfP0[1], viewport.transform);
          const vpP1 = applyAffinePoint(pdfP1[0], pdfP1[1], viewport.transform);
          const xMin = clamp01(Math.min(vpP0[0], vpP1[0]) / pageW);
          const xMax = clamp01(Math.max(vpP0[0], vpP1[0]) / pageW);
          const yMin = clamp01(Math.min(vpP0[1], vpP1[1]) / pageH);
          const yMax = clamp01(Math.max(vpP0[1], vpP1[1]) / pageH);
          const area = (xMax - xMin) * (yMax - yMin);
          // Skip tiny decorative icons and ignore full-page scan backgrounds when native text exists
          if (area > 0.002 && (elements.length === 0 || area < 0.92)) {
            elements.push({ xMin, yMin, xMax, yMax, kind: 'image' });
          }
        }
      }
    } catch {
      // Non-fatal: operator list unavailable on some malformed streams
    }

    return { physicalPage, width: pageW, height: pageH, elements };
  } finally {
    page.cleanup();
  }
}

function loadOcrWordBoxSamples(
  db: DatabaseSync,
  bookId: string,
  pages: readonly number[],
): PageGeometrySample[] {
  if (pages.length === 0) {
    return [];
  }
  const hasTable = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'book_page_word_boxes'",
    )
    .get();
  if (!hasTable) {
    return [];
  }
  const out: PageGeometrySample[] = [];
  const stmt = db.prepare(
    `SELECT bp.width, bp.height, wb.word_boxes_json
     FROM book_page_word_boxes wb
     LEFT JOIN book_pages bp
       ON bp.book_id = wb.book_id
      AND bp.physical_page = wb.physical_page
      AND bp.layer_type = 'ocr'
     WHERE wb.book_id = ? AND wb.physical_page = ? AND wb.layer_type = 'ocr'`,
  );

  for (const physicalPage of pages) {
    const row = stmt.get(bookId, physicalPage) as
      | {
          readonly width: number | null;
          readonly height: number | null;
          readonly word_boxes_json: string;
        }
      | undefined;
    if (!row?.word_boxes_json) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.word_boxes_json);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      continue;
    }
    const pageW = row.width && row.width > 0 ? row.width : 1;
    const pageH = row.height && row.height > 0 ? row.height : 1;
    const elements: NormalizedElementBox[] = [];

    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) {
        continue;
      }
      const box = item as {
        readonly text?: unknown;
        readonly bbox?: readonly unknown[];
        readonly x?: unknown;
        readonly y?: unknown;
        readonly width?: unknown;
        readonly height?: unknown;
      };
      let xMin: number;
      let yMin: number;
      let xMax: number;
      let yMax: number;
      if (Array.isArray(box.bbox) && box.bbox.length >= 4) {
        const b0 = Number(box.bbox[0]);
        const b1 = Number(box.bbox[1]);
        const b2 = Number(box.bbox[2]);
        const b3 = Number(box.bbox[3]);
        const isNormalized = b0 <= 1 && b1 <= 1 && b2 <= 1 && b3 <= 1;
        xMin = clamp01(
          isNormalized ? Math.min(b0, b2) : Math.min(b0, b2) / pageW,
        );
        yMin = clamp01(
          isNormalized ? Math.min(b1, b3) : Math.min(b1, b3) / pageH,
        );
        xMax = clamp01(
          isNormalized ? Math.max(b0, b2) : Math.max(b0, b2) / pageW,
        );
        yMax = clamp01(
          isNormalized ? Math.max(b1, b3) : Math.max(b1, b3) / pageH,
        );
      } else if (
        typeof box.x === 'number' &&
        typeof box.y === 'number' &&
        typeof box.width === 'number' &&
        typeof box.height === 'number'
      ) {
        const isNormalized =
          box.x <= 1 &&
          box.y <= 1 &&
          box.x + box.width <= 1.01 &&
          box.y + box.height <= 1.01;
        xMin = clamp01(isNormalized ? box.x : box.x / pageW);
        yMin = clamp01(isNormalized ? box.y : box.y / pageH);
        xMax = clamp01(
          isNormalized ? box.x + box.width : (box.x + box.width) / pageW,
        );
        yMax = clamp01(
          isNormalized ? box.y + box.height : (box.y + box.height) / pageH,
        );
      } else {
        continue;
      }
      elements.push({
        xMin,
        yMin,
        xMax,
        yMax,
        text: typeof box.text === 'string' ? box.text : undefined,
        kind: 'text',
      });
    }

    if (elements.length > 0) {
      out.push({ physicalPage, width: pageW, height: pageH, elements });
    }
  }

  return out;
}

function listContentPhysicalPages(db: DatabaseSync, bookId: string): number[] {
  const rows = db
    .prepare(
      `SELECT start_physical_page, end_physical_page
       FROM book_chapters
       WHERE book_id = ? AND section_kind = 'content'
       ORDER BY chapter_index ASC`,
    )
    .all(bookId) as unknown as Array<{
    readonly start_physical_page: number;
    readonly end_physical_page: number;
  }>;

  const pageSet = new Set<number>();
  for (const row of rows) {
    const start = Math.max(2, Math.floor(row.start_physical_page));
    const end = Math.max(start, Math.floor(row.end_physical_page));
    for (let p = start; p <= end; p += 1) {
      pageSet.add(p);
    }
  }
  return Array.from(pageSet).sort((a, b) => a - b);
}

/**
 * Computes and persists odd/even P3/P97 safe crop margins for a book from its
 * original PDF (or OCR word boxes for scanned books).
 */
export async function computeBookCropMargins(params: {
  readonly db: DatabaseSync;
  readonly bookId: string;
  readonly pdfBytes: Uint8Array;
  readonly totalPages: number;
  readonly computedAt: string;
  readonly pdfjsAssetsDir?: string;
}): Promise<BookCropMargins> {
  const { db, bookId, pdfBytes, totalPages, computedAt, pdfjsAssetsDir } =
    params;
  const contentPages = listContentPhysicalPages(db, bookId);
  const sampledPages = selectCropSamplePages(totalPages, contentPages);

  if (sampledPages.length === 0) {
    return {
      schemaVer: CROP_MARGINS_SCHEMA_VER,
      odd: ZERO_PAGE_MARGINS,
      even: ZERO_PAGE_MARGINS,
      exemptedPages: [1],
      sampledPageCount: 0,
      computedAt,
    };
  }

  // Prefer OCR word boxes for scanned books with zero native text
  const nativeTextRow = db
    .prepare(
      "SELECT 1 FROM book_pages WHERE book_id = ? AND layer_type = 'native' AND has_native_text = 1 LIMIT 1",
    )
    .get(bookId);

  if (!nativeTextRow) {
    const ocrSamples = loadOcrWordBoxSamples(db, bookId, sampledPages);
    if (ocrSamples.length > 0) {
      const analyzed = analyzeCropMargins(ocrSamples, { computedAt });
      if (analyzed) {
        return analyzed;
      }
    }
  }

  const opened = await openPdfDocument(pdfBytes, { pdfjsAssetsDir });
  try {
    const samples: PageGeometrySample[] = [];
    for (const physicalPage of sampledPages) {
      if (physicalPage <= opened.numPages) {
        samples.push(
          await extractPageGeometryFromPdf(opened.doc, physicalPage),
        );
      }
    }

    // For moderate-length PDFs (<= 64 pages), scan all remaining non-cover pages for overflow exemptions
    let overflowScanPages: PageGeometrySample[] | undefined;
    if (opened.numPages <= 64) {
      const sampledSet = new Set(sampledPages);
      overflowScanPages = [...samples];
      for (let p = 2; p <= opened.numPages; p += 1) {
        if (!sampledSet.has(p)) {
          overflowScanPages.push(
            await extractPageGeometryFromPdf(opened.doc, p),
          );
        }
      }
    }

    return (
      analyzeCropMargins(samples, { computedAt, overflowScanPages }) ?? {
        schemaVer: CROP_MARGINS_SCHEMA_VER,
        odd: ZERO_PAGE_MARGINS,
        even: ZERO_PAGE_MARGINS,
        exemptedPages: [1],
        sampledPageCount: 0,
        computedAt,
      }
    );
  } finally {
    await opened.destroy();
  }
}
