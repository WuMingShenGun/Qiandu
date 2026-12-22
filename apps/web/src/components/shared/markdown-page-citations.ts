import type { PrintedPageEntry } from '../../lib/reader-math.ts';

type PageCitationSegment =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'page_jump';
      readonly label: string;
      readonly physicalPage: number;
    };

interface PageCitationOptions {
  readonly totalPages: number;
  readonly pages?: readonly PrintedPageEntry[];
}

const RANGE_SEP = '(?:[-–—~～]|到|至)';
const PDF_ZH = `(?<![A-Za-z0-9_])PDF\\s*第\\s*\\d+(?:(?:\\s*页)?\\s*${RANGE_SEP}\\s*(?:第\\s*)?\\d+\\s*页|\\s*页)`;
const PDF_EN =
  '(?<![A-Za-z0-9_])PDF\\s*pp?\\.\\s*\\d+(?:\\s*[-–—~～]\\s*\\d+)?(?![A-Za-z0-9]|\\.\\d)';
const PDF_EXPR = `(?:${PDF_ZH}|${PDF_EN})`;
const PRINTED_TOKEN = '(?:\\d+|[ivxlcdm]+)';
const PRINTED_EXPR = `(?:书页|印刷页|原书\\s*第?)\\s*(?:第\\s*)?${PRINTED_TOKEN}(?:\\s*${RANGE_SEP}\\s*(?:第\\s*)?${PRINTED_TOKEN})?(?:\\s*页)?(?![A-Za-z0-9]|\\.\\d)`;
const ZH_PAGE_EXPR = `第\\s*\\d+(?:(?:\\s*页)?\\s*${RANGE_SEP}\\s*(?:第\\s*)?\\d+\\s*页|\\s*页)`;
const EN_PAGE_EXPR =
  '(?<![A-Za-z0-9_/.])pp?\\.\\s*\\d+(?:\\s*[-–—~～]\\s*\\d+)?(?![A-Za-z0-9]|\\.\\d)';
const SECONDARY_EXPR = `(?:${PRINTED_EXPR}|${ZH_PAGE_EXPR}|${EN_PAGE_EXPR})`;

const COMBINED_PDF_SLASH = `${PDF_EXPR}\\s*[/／|｜]\\s*${SECONDARY_EXPR}`;
const COMBINED_PDF_PAREN = `${PDF_EXPR}\\s*(?:（\\s*${SECONDARY_EXPR}\\s*）|\\(\\s*${SECONDARY_EXPR}\\s*\\))`;
const COMBINED_PRINTED_FIRST = `(?:${PRINTED_EXPR}|${ZH_PAGE_EXPR})\\s*(?:[/／|｜]\\s*${PDF_EXPR}|（\\s*${PDF_EXPR}\\s*）|\\(\\s*${PDF_EXPR}\\s*\\))`;

const CITATION_PATTERN = new RegExp(
  [
    COMBINED_PDF_SLASH,
    COMBINED_PDF_PAREN,
    COMBINED_PRINTED_FIRST,
    PDF_EXPR,
    PRINTED_EXPR,
    ZH_PAGE_EXPR,
    EN_PAGE_EXPR,
  ].join('|'),
  'gi',
);

const PDF_EXTRACT = new RegExp(
  `PDF\\s*(?:第\\s*(\\d+)(?:(?:\\s*页)?\\s*${RANGE_SEP}\\s*(?:第\\s*)?(\\d+)\\s*页|\\s*页)|pp?\\.\\s*(\\d+)(?:\\s*[-–—~～]\\s*(\\d+))?)`,
  'i',
);

const PRINTED_EXTRACT = new RegExp(
  `^(?:书页|印刷页|原书\\s*第?)\\s*(?:第\\s*)?(${PRINTED_TOKEN})(?:\\s*${RANGE_SEP}\\s*(?:第\\s*)?(${PRINTED_TOKEN}))?(?:\\s*页)?$`,
  'i',
);

const GENERIC_EXTRACT = new RegExp(
  `^(?:第\\s*(\\d+)(?:(?:\\s*页)?\\s*${RANGE_SEP}\\s*(?:第\\s*)?(\\d+)\\s*页|\\s*页)|pp?\\.\\s*(\\d+)(?:\\s*[-–—~～]\\s*(\\d+))?)$`,
  'i',
);

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

function validatePhysicalRange(
  startRaw: string | undefined,
  endRaw: string | undefined,
  totalPages: number,
): number | null {
  const start = parsePositiveInt(startRaw);
  if (start === null || start > totalPages) return null;
  if (endRaw !== undefined) {
    const end = parsePositiveInt(endRaw);
    if (end === null || end < start || end > totalPages) return null;
  }
  return start;
}

function lookupPrintedPage(
  raw: string,
  pages: readonly PrintedPageEntry[],
  totalPages: number,
): number | null {
  if (pages.length === 0) return null;
  const normalized = raw.trim();
  if (!normalized) return null;
  const inRange = (entry: PrintedPageEntry) =>
    entry.physicalPage >= 1 && entry.physicalPage <= totalPages;
  for (const entry of pages) {
    if (inRange(entry) && entry.printedPage.trim() === normalized) {
      return entry.physicalPage;
    }
  }
  const lower = normalized.toLowerCase();
  for (const entry of pages) {
    if (inRange(entry) && entry.printedPage.trim().toLowerCase() === lower) {
      return entry.physicalPage;
    }
  }
  if (/^\d+$/.test(normalized)) {
    const canonical = String(Number(normalized));
    for (const entry of pages) {
      const candidate = entry.printedPage.trim();
      if (
        /^\d+$/.test(candidate) &&
        String(Number(candidate)) === canonical &&
        inRange(entry)
      ) {
        return entry.physicalPage;
      }
    }
  }
  return null;
}

function resolveCandidatePage(
  raw: string,
  totalPages: number,
  pages: readonly PrintedPageEntry[],
): number | null {
  const pdfMatch = PDF_EXTRACT.exec(raw);
  if (pdfMatch) {
    return validatePhysicalRange(
      pdfMatch[1] ?? pdfMatch[3],
      pdfMatch[2] ?? pdfMatch[4],
      totalPages,
    );
  }

  const printedMatch = PRINTED_EXTRACT.exec(raw);
  if (printedMatch) {
    const startPage = lookupPrintedPage(printedMatch[1]!, pages, totalPages);
    if (startPage === null) return null;
    if (printedMatch[2] !== undefined) {
      const endPage = lookupPrintedPage(printedMatch[2], pages, totalPages);
      if (endPage === null || endPage < startPage) return null;
    }
    return startPage;
  }

  const genericMatch = GENERIC_EXTRACT.exec(raw);
  if (genericMatch) {
    return validatePhysicalRange(
      genericMatch[1] ?? genericMatch[3],
      genericMatch[2] ?? genericMatch[4],
      totalPages,
    );
  }

  return null;
}

function pushText(segments: PageCitationSegment[], text: string): void {
  if (!text) return;
  const last = segments.at(-1);
  if (last?.type === 'text') {
    segments[segments.length - 1] = { type: 'text', text: last.text + text };
  } else {
    segments.push({ type: 'text', text });
  }
}

export function tokenizePageCitations(
  text: string,
  options: PageCitationOptions,
): readonly PageCitationSegment[] {
  const safeTotal = Math.floor(options.totalPages);
  if (!text || !Number.isFinite(safeTotal) || safeTotal <= 0) {
    return text ? [{ type: 'text', text }] : [];
  }

  const pages = options.pages ?? [];
  const segments: PageCitationSegment[] = [];
  let cursor = 0;

  for (const match of text.matchAll(CITATION_PATTERN)) {
    const raw = match[0];
    const index = match.index;
    pushText(segments, text.slice(cursor, index));

    const physicalPage = resolveCandidatePage(raw, safeTotal, pages);
    if (physicalPage !== null) {
      segments.push({
        type: 'page_jump',
        label: raw,
        physicalPage,
      });
    } else {
      pushText(segments, raw);
    }

    cursor = index + raw.length;
  }

  pushText(segments, text.slice(cursor));
  return segments;
}
