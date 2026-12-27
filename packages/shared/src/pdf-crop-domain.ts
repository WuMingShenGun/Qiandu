const MAX_CROP_MARGIN = 0.35 as const;
export const CROP_SAFETY_PADDING = 0.018 as const;
export const CROP_OVERFLOW_EXEMPT_THRESHOLD = 0.01 as const;
export const CROP_HEADER_FOOTER_BAND = 0.12 as const;
export const CROP_MAX_SAMPLE_PAGES = 32 as const;
export const CROP_MARGINS_SCHEMA_VER = 1 as const;

export const MIN_PAGE_OFFSET = -500 as const;
export const MAX_PAGE_OFFSET = 5000 as const;

export interface NormalizedPageMargins {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface BookCropMargins {
  readonly schemaVer: 1;
  readonly odd: NormalizedPageMargins;
  readonly even: NormalizedPageMargins;
  readonly exemptedPages: readonly number[];
  readonly sampledPageCount: number;
  readonly computedAt: string;
}

interface NormalizedRegionBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface StagePointPx {
  readonly x: number;
  readonly y: number;
}

interface StageSizePx {
  readonly width: number;
  readonly height: number;
}

interface StageRectPx {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface RecomputeBookCropMarginsResponse {
  readonly bookId: string;
  readonly cropMargins: BookCropMargins;
}

export const ZERO_PAGE_MARGINS: NormalizedPageMargins = {
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
};

export function clampCropMargin(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(MAX_CROP_MARGIN, Math.max(0, value));
}

export function hasNonZeroMargins(margins: NormalizedPageMargins): boolean {
  return (
    margins.top > 0 ||
    margins.right > 0 ||
    margins.bottom > 0 ||
    margins.left > 0
  );
}

function isValidMarginsObject(value: unknown): value is NormalizedPageMargins {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  for (const key of ['top', 'right', 'bottom', 'left'] as const) {
    const num = obj[key];
    if (
      typeof num !== 'number' ||
      !Number.isFinite(num) ||
      num < 0 ||
      num > MAX_CROP_MARGIN
    ) {
      return false;
    }
  }
  return true;
}

export function parseBookCropMarginsJson(
  raw: string | null | undefined,
): BookCropMargins | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVer !== CROP_MARGINS_SCHEMA_VER) {
    return null;
  }
  if (!isValidMarginsObject(obj.odd) || !isValidMarginsObject(obj.even)) {
    return null;
  }
  if (!Array.isArray(obj.exemptedPages)) {
    return null;
  }
  const exemptedPages = obj.exemptedPages.filter(
    (item): item is number =>
      typeof item === 'number' && Number.isInteger(item) && item >= 1,
  );
  if (
    typeof obj.sampledPageCount !== 'number' ||
    !Number.isInteger(obj.sampledPageCount) ||
    obj.sampledPageCount < 0
  ) {
    return null;
  }
  if (typeof obj.computedAt !== 'string' || obj.computedAt.length === 0) {
    return null;
  }
  return {
    schemaVer: CROP_MARGINS_SCHEMA_VER,
    odd: {
      top: obj.odd.top,
      right: obj.odd.right,
      bottom: obj.odd.bottom,
      left: obj.odd.left,
    },
    even: {
      top: obj.even.top,
      right: obj.even.right,
      bottom: obj.even.bottom,
      left: obj.even.left,
    },
    exemptedPages,
    sampledPageCount: obj.sampledPageCount,
    computedAt: obj.computedAt,
  };
}

/**
 * Resolves the active crop margins for a given physical page.
 * Cover page (1) and exempted overflow pages always return zero margins.
 */
export function resolveEffectivePageMargins(
  cropMargins: BookCropMargins | null | undefined,
  cropEnabled: boolean,
  physicalPage: number,
): NormalizedPageMargins {
  if (
    !cropEnabled ||
    !cropMargins ||
    physicalPage === 1 ||
    cropMargins.exemptedPages.includes(physicalPage)
  ) {
    return ZERO_PAGE_MARGINS;
  }
  return physicalPage % 2 === 1 ? cropMargins.odd : cropMargins.even;
}

/**
 * Inverse linear transform: maps a pixel point inside the visible cropped
 * viewport (sized `stageSizePx`) back to uncropped original page normalized [0, 1] coords.
 */
export function croppedViewportPointToOriginalNormalized(
  pointPx: StagePointPx,
  stageSizePx: StageSizePx,
  activeMargins: NormalizedPageMargins,
): { readonly x: number; readonly y: number } {
  const safeW = stageSizePx.width > 0 ? stageSizePx.width : 1;
  const safeH = stageSizePx.height > 0 ? stageSizePx.height : 1;
  const visibleW = 1 - activeMargins.left - activeMargins.right;
  const visibleH = 1 - activeMargins.top - activeMargins.bottom;
  return {
    x: activeMargins.left + (pointPx.x / safeW) * visibleW,
    y: activeMargins.top + (pointPx.y / safeH) * visibleH,
  };
}

/**
 * Forward linear transform: maps an uncropped original page normalized rect
 * into pixel coordinates inside the visible cropped viewport (sized `stageSizePx`).
 * Strictly inverse to `croppedViewportPointToOriginalNormalized`.
 */
export function originalNormalizedRectToCroppedStagePx(
  rect: NormalizedRegionBox,
  stageSizePx: StageSizePx,
  activeMargins: NormalizedPageMargins,
): StageRectPx {
  const safeW = stageSizePx.width > 0 ? stageSizePx.width : 1;
  const safeH = stageSizePx.height > 0 ? stageSizePx.height : 1;
  const visibleW = 1 - activeMargins.left - activeMargins.right;
  const visibleH = 1 - activeMargins.top - activeMargins.bottom;
  return {
    left: ((rect.x - activeMargins.left) / visibleW) * safeW,
    top: ((rect.y - activeMargins.top) / visibleH) * safeH,
    width: (rect.w / visibleW) * safeW,
    height: (rect.h / visibleH) * safeH,
  };
}

const ROMAN_NUMERAL_RE = /^[ivxlcdm]+$/i;

/**
 * Formats dual printed/PDF page labels when `pageOffset` is calibrated.
 * Front matter (physicalPage <= pageOffset) never displays negative book page numbers.
 */
export function formatDualPageLabel(
  physicalPage: number,
  pdfPrintedLabel: string | null | undefined,
  pageOffset: number | null | undefined,
): string {
  const trimmedLabel = pdfPrintedLabel?.trim() ?? '';
  if (
    pageOffset !== null &&
    pageOffset !== undefined &&
    Number.isInteger(pageOffset)
  ) {
    const bookPage = physicalPage - pageOffset;
    if (bookPage >= 1) {
      return `第 ${bookPage} 页（PDF ${physicalPage}）`;
    }
    if (trimmedLabel.length > 0 && ROMAN_NUMERAL_RE.test(trimmedLabel)) {
      return `${trimmedLabel}（PDF ${physicalPage}）`;
    }
    return `PDF ${physicalPage}`;
  }
  return trimmedLabel.length > 0 ? trimmedLabel : String(physicalPage);
}

type DualPageJumpResult =
  | { readonly kind: 'physical'; readonly physicalPage: number }
  | { readonly kind: 'printed'; readonly physicalPage: number };

/**
 * Parses a page jump query under dual-page offset calibration.
 * Always honors explicit `pdf:N` / `#N` physical syntax.
 * Returns null if the query should fall back to PDF `/PageLabels` matching.
 */
export function parseDualPageJumpInput(
  rawInput: string,
  totalPages: number,
  pageOffset: number | null | undefined,
  mode: 'printed' | 'physical' = 'printed',
): DualPageJumpResult | null {
  const safeTotal = Math.floor(totalPages);
  if (!Number.isFinite(safeTotal) || safeTotal <= 0) {
    return null;
  }
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const pdfPrefixMatch = /^pdf\s*[:：]\s*(\d+)$/i.exec(trimmed);
  if (pdfPrefixMatch) {
    const physical = Number(pdfPrefixMatch[1]);
    return physical >= 1 && physical <= safeTotal
      ? { kind: 'physical', physicalPage: physical }
      : null;
  }

  if (trimmed.startsWith('#')) {
    const numText = trimmed.slice(1).trim();
    if (/^\d+$/.test(numText)) {
      const physical = Number(numText);
      return physical >= 1 && physical <= safeTotal
        ? { kind: 'physical', physicalPage: physical }
        : null;
    }
    return null;
  }

  const withoutChinese = trimmed.replace(/^第\s*(.+?)\s*页$/, '$1').trim();
  const normalized = withoutChinese.replace(/^p\.?\s*/i, '').trim();

  if (mode === 'physical') {
    if (/^\d+$/.test(normalized)) {
      const physical = Number(normalized);
      return physical >= 1 && physical <= safeTotal
        ? { kind: 'physical', physicalPage: physical }
        : null;
    }
    return null;
  }

  if (
    pageOffset !== null &&
    pageOffset !== undefined &&
    Number.isInteger(pageOffset) &&
    /^\d+$/.test(normalized)
  ) {
    const printedNum = Number(normalized);
    if (printedNum < 1) {
      return null;
    }
    const physical = printedNum + pageOffset;
    if (physical >= 1 && physical <= safeTotal) {
      return { kind: 'printed', physicalPage: physical };
    }
    return null;
  }

  return null;
}
