import {
  MAX_VISIBLE_PAGE_RANGES,
  type BookChapterSummary,
  type VisiblePageRange,
} from '@qiandu/shared';

interface VirtualPageWindow {
  readonly startPage: number;
  readonly endPage: number;
  readonly pages: readonly number[];
}

export interface PrintedPageEntry {
  readonly physicalPage: number;
  readonly printedPage: string;
}

export function computeVirtualWindow(
  currentPage: number,
  totalPages: number,
  overscan = 4,
): VirtualPageWindow {
  const safeTotal = Math.floor(totalPages);
  if (!Number.isFinite(safeTotal) || safeTotal <= 0) {
    return { startPage: 0, endPage: 0, pages: [] };
  }

  const safeOverscan = Math.max(0, Math.floor(overscan));
  const clampedCurrent = Math.min(
    safeTotal,
    Math.max(1, Math.floor(currentPage || 1)),
  );
  const startPage = Math.max(1, clampedCurrent - safeOverscan);
  const endPage = Math.min(safeTotal, clampedCurrent + safeOverscan);

  const pages: number[] = [];
  for (let page = startPage; page <= endPage; page += 1) {
    pages.push(page);
  }
  return { startPage, endPage, pages };
}

function normalizePageJumpToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const withoutChinese = trimmed.replace(/^第\s*(.+?)\s*页$/, '$1').trim();
  const withoutPrefix = withoutChinese.replace(/^p\.?\s*/i, '').trim();
  return withoutPrefix;
}

export function matchPrintedPagePhysicalPage(
  rawLabel: string,
  pages: readonly PrintedPageEntry[],
  totalPages: number,
): number | null {
  const safeTotal = Math.floor(totalPages);
  if (!Number.isFinite(safeTotal) || safeTotal <= 0 || pages.length === 0) {
    return null;
  }

  const normalized = rawLabel.trim();
  if (normalized.length === 0) {
    return null;
  }

  const inRange = (entry: PrintedPageEntry) =>
    entry.physicalPage >= 1 && entry.physicalPage <= safeTotal;

  // 1. Exact trimmed printed page match
  for (const entry of pages) {
    if (inRange(entry) && entry.printedPage.trim() === normalized) {
      return entry.physicalPage;
    }
  }

  // 2. Case-insensitive printed page match (e.g. Roman numerals "iv" / "IV", "a-1" / "A-1")
  const lower = normalized.toLowerCase();
  for (const entry of pages) {
    if (inRange(entry) && entry.printedPage.trim().toLowerCase() === lower) {
      return entry.physicalPage;
    }
  }

  // 3. Leading-zero-insensitive numeric printed page match (e.g. "011" <-> "11")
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

export function resolvePrintedPageJump(
  rawInput: string,
  pages: readonly PrintedPageEntry[],
  totalPages: number,
): number | null {
  const safeTotal = Math.floor(totalPages);
  if (safeTotal <= 0) {
    return null;
  }

  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Explicit physical page jump syntax: "#12"
  if (trimmed.startsWith('#')) {
    const numText = trimmed.slice(1).trim();
    if (/^\d+$/.test(numText)) {
      const physical = Number(numText);
      if (physical >= 1 && physical <= safeTotal) {
        return physical;
      }
    }
    return null;
  }

  const normalized = normalizePageJumpToken(trimmed);
  if (normalized.length === 0) {
    return null;
  }

  const matched = matchPrintedPagePhysicalPage(normalized, pages, safeTotal);
  if (matched !== null) {
    return matched;
  }

  // Fallback to physical page number if positive integer within range
  if (/^\d+$/.test(normalized)) {
    const physical = Number(normalized);
    if (physical >= 1 && physical <= safeTotal) {
      return physical;
    }
  }

  return null;
}

export function findChapterForPage(
  physicalPage: number,
  chapters: readonly BookChapterSummary[],
): BookChapterSummary | null {
  let match: BookChapterSummary | null = null;
  for (const chapter of chapters) {
    if (
      physicalPage >= chapter.startPhysicalPage &&
      physicalPage <= chapter.endPhysicalPage
    ) {
      if (
        match === null ||
        chapter.level > match.level ||
        (chapter.level === match.level &&
          chapter.startPhysicalPage >= match.startPhysicalPage)
      ) {
        match = chapter;
      }
    }
  }
  return match;
}

export const READER_VIEWPORT_REFERENCE_OFFSET_PX = 56;

export interface PageLayoutBox {
  readonly physicalPage: number;
  readonly offsetTop: number;
  readonly offsetHeight: number;
  readonly placeholder?: boolean;
}

export function visiblePageRanges(
  pages: readonly PageLayoutBox[],
  physicalPage: number,
  scrollRatio: number,
  viewportBottom: number,
): VisiblePageRange[] | undefined {
  const ranges: VisiblePageRange[] = [];
  for (const page of pages) {
    if (page.physicalPage < physicalPage) continue;
    if (
      page.physicalPage !== physicalPage + ranges.length ||
      page.placeholder ||
      page.offsetHeight <= 0
    )
      break;
    const topRatio = ranges.length === 0 ? scrollRatio : 0;
    const bottomRatio = computeScrollRatioForPage(
      viewportBottom,
      page.offsetTop,
      page.offsetHeight,
    );
    if (bottomRatio < topRatio || (bottomRatio === topRatio && topRatio !== 1))
      break;
    ranges.push({ physicalPage: page.physicalPage, topRatio, bottomRatio });
    if (bottomRatio < 1 || ranges.length === MAX_VISIBLE_PAGE_RANGES) break;
  }
  return ranges.length ? ranges : undefined;
}

interface ViewportPagePosition {
  readonly physicalPage: number;
  readonly scrollRatio: number;
}

export function computeScrollRatioForPage(
  scrollTop: number,
  pageTop: number,
  pageHeight: number,
): number {
  if (!Number.isFinite(pageHeight) || pageHeight <= 0) {
    return 0;
  }
  const raw = (scrollTop - pageTop) / pageHeight;
  return Math.min(1, Math.max(0, raw));
}

export function computeScrollTopForPosition(
  pageTop: number,
  pageHeight: number,
  scrollRatio: number,
): number {
  const clampedRatio = Math.min(1, Math.max(0, scrollRatio));
  return pageTop + Math.max(0, pageHeight) * clampedRatio;
}

export function resolveViewportPagePosition(
  scrollTop: number,
  pages: readonly PageLayoutBox[],
  referenceOffset: number = READER_VIEWPORT_REFERENCE_OFFSET_PX,
  fallbackPage = 1,
): ViewportPagePosition {
  if (pages.length === 0) {
    return { physicalPage: fallbackPage, scrollRatio: 0 };
  }

  const referenceY = scrollTop + referenceOffset;
  let bestPage = pages[0]!;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const page of pages) {
    const top = page.offsetTop;
    const bottom = top + page.offsetHeight;
    if (referenceY >= top && referenceY <= bottom) {
      bestPage = page;
      break;
    }
    const distance = Math.min(
      Math.abs(referenceY - top),
      Math.abs(referenceY - bottom),
    );
    if (distance < bestDistance) {
      bestDistance = distance;
      bestPage = page;
    }
  }

  return {
    physicalPage: bestPage.physicalPage,
    scrollRatio: computeScrollRatioForPage(
      referenceY,
      bestPage.offsetTop,
      bestPage.offsetHeight,
    ),
  };
}

interface ElementLikeTarget {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
  readonly closest?: (selector: string) => unknown;
}

export function shouldIgnoreReaderShortcut(
  target: EventTarget | null,
  isComposing: boolean,
): boolean {
  if (isComposing) {
    return true;
  }
  if (!target || typeof target !== 'object') {
    return false;
  }
  const el = target as ElementLikeTarget;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (el.isContentEditable) {
    return true;
  }
  if (typeof el.closest === 'function') {
    try {
      if (
        el.closest(
          'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="separator"]',
        )
      ) {
        return true;
      }
    } catch {
      // Ignore non-DOM closest implementations.
    }
  }
  return false;
}

type ReaderKeyAction =
  'close_chapters' | 'close_sidebar' | 'unpin_hud' | 'prev_page' | 'next_page';

export function resolveReaderKeyAction(
  event: {
    readonly key: string;
    readonly target: EventTarget | null;
    readonly isComposing: boolean;
    readonly defaultPrevented?: boolean;
    readonly metaKey?: boolean;
    readonly ctrlKey?: boolean;
    readonly altKey?: boolean;
  },
  state: {
    readonly chaptersOpen: boolean;
    readonly sidebarOpen: boolean;
    readonly pinned: boolean;
  },
): ReaderKeyAction | null {
  if (event.isComposing) {
    return null;
  }
  if (event.key === 'Escape') {
    if (state.chaptersOpen) {
      return 'close_chapters';
    }
    if (state.sidebarOpen) {
      return 'close_sidebar';
    }
    if (state.pinned) {
      return 'unpin_hud';
    }
    return null;
  }
  if (
    event.defaultPrevented ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    shouldIgnoreReaderShortcut(event.target, event.isComposing)
  ) {
    return null;
  }
  if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
    return 'prev_page';
  }
  if (event.key === 'ArrowRight' || event.key === 'PageDown') {
    return 'next_page';
  }
  return null;
}
