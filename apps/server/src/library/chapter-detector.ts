import type {
  BookSourceLanguage,
  ChapterSource,
  PdfParagraph,
} from '@qiandu/shared';
import type { PDFDocumentProxy } from './pdf-parser.ts';

interface ChapterPageInput {
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly paragraphs: readonly PdfParagraph[];
}

export function detectBookSourceLanguage(
  pages: readonly {
    readonly canonicalText?: string;
    readonly paragraphs?: readonly Pick<PdfParagraph, 'text'>[];
  }[],
): BookSourceLanguage {
  let total = 0;
  let cjkLetters = 0;
  let latinLetters = 0;
  for (const page of pages) {
    const text =
      page.canonicalText ??
      page.paragraphs?.map((paragraph) => paragraph.text).join(' ') ??
      '';
    for (const character of text) {
      if (!/\p{Letter}/u.test(character)) continue;
      total += 1;
      if (/\p{Script=Han}/u.test(character)) {
        cjkLetters += 1;
      } else if (/\p{Script=Latin}/u.test(character)) {
        latinLetters += 1;
      }
    }
  }
  if (total === 0) return 'other';
  if (cjkLetters / total >= 0.5) return 'zh';
  if (latinLetters / total >= 0.5) return 'en';
  return 'other';
}

export interface DetectedChapter {
  readonly chapterIndex: number;
  readonly title: string;
  readonly level: number;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly startPrintedPage: string;
  readonly endPrintedPage: string;
  readonly source: ChapterSource;
  readonly confidence: number;
}

interface RawChapterAnchor {
  readonly title: string;
  readonly level: number;
  readonly startPhysicalPage: number;
  readonly order: number;
}

interface PdfOutlineNodeLike {
  readonly title?: unknown;
  readonly dest?: unknown;
  readonly items?: readonly PdfOutlineNodeLike[];
}

const EXPLICIT_CHAPTER_HEADING_PATTERNS: readonly RegExp[] = [
  /^(?:chapter|part|section|appendix)\s+(?:\d+|[ivxlcdm]+)\b/i,
  /^第\s*[零一二三四五六七八九十百千万两\d]+\s*[章节回部篇卷]/,
  /^(?:preface|foreword|introduction|prologue|epilogue|conclusion|afterword)\b/i,
  /^(?:序言?|前言|引言|导论|绪论|结语|后记|附录)(?:\s|$|[:：])/,
];

const NUMBERED_HEADING_PATTERN = /^\d+(?:\.\d+)?\s+\S+/;

async function resolveOutlineDestToPhysicalPage(
  doc: PDFDocumentProxy,
  dest: unknown,
): Promise<number | null> {
  let explicitDest: unknown = dest;
  if (typeof dest === 'string') {
    try {
      explicitDest = await doc.getDestination(dest);
    } catch {
      return null;
    }
  }

  if (!Array.isArray(explicitDest) || explicitDest.length === 0) {
    return null;
  }

  const target = explicitDest[0] as unknown;
  if (typeof target === 'number' && Number.isInteger(target)) {
    const physical = target + 1;
    return physical >= 1 && physical <= doc.numPages ? physical : null;
  }

  if (
    typeof target === 'object' &&
    target !== null &&
    'num' in target &&
    'gen' in target
  ) {
    try {
      const pageIndex = await doc.getPageIndex(
        target as { num: number; gen: number },
      );
      const physical = pageIndex + 1;
      return physical >= 1 && physical <= doc.numPages ? physical : null;
    } catch {
      return null;
    }
  }

  return null;
}

async function extractOutlineAnchors(
  doc: PDFDocumentProxy,
): Promise<RawChapterAnchor[]> {
  let outline: readonly PdfOutlineNodeLike[] | null;
  try {
    outline = (await doc.getOutline()) as readonly PdfOutlineNodeLike[] | null;
  } catch {
    return [];
  }

  if (!outline || outline.length === 0) {
    return [];
  }

  const anchors: RawChapterAnchor[] = [];
  let order = 0;

  async function walk(
    nodes: readonly PdfOutlineNodeLike[],
    level: number,
  ): Promise<void> {
    for (const node of nodes) {
      const title =
        typeof node.title === 'string'
          ? node.title.replace(/\s+/g, ' ').trim()
          : '';
      if (title.length > 0 && node.dest !== undefined && node.dest !== null) {
        const physicalPage = await resolveOutlineDestToPhysicalPage(
          doc,
          node.dest,
        );
        if (physicalPage !== null) {
          anchors.push({
            title,
            level,
            startPhysicalPage: physicalPage,
            order,
          });
          order += 1;
        }
      }

      if (Array.isArray(node.items) && node.items.length > 0) {
        await walk(node.items, level + 1);
      }
    }
  }

  await walk(outline, 1);
  return anchors;
}

function estimateBodyFontSize(pages: readonly ChapterPageInput[]): number {
  const sizes: number[] = [];
  for (const page of pages) {
    for (const paragraph of page.paragraphs) {
      if (paragraph.text.length >= 16) {
        sizes.push(paragraph.fontSize);
      }
    }
  }
  if (sizes.length === 0) {
    return 12;
  }
  sizes.sort((a, b) => a - b);
  return sizes[Math.floor(sizes.length / 2)] ?? 12;
}

function isLikelyHeadingText(
  text: string,
  fontSize: number,
  bodyFontSize: number,
): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 90) {
    return false;
  }
  if (
    EXPLICIT_CHAPTER_HEADING_PATTERNS.some((pattern) => pattern.test(trimmed))
  ) {
    return true;
  }
  if (
    NUMBERED_HEADING_PATTERN.test(trimmed) &&
    fontSize >= bodyFontSize * 1.2 &&
    !/[.!?。！？]$/.test(trimmed)
  ) {
    return true;
  }
  return false;
}

function extractHeuristicAnchors(
  pages: readonly ChapterPageInput[],
): RawChapterAnchor[] {
  const bodyFontSize = estimateBodyFontSize(pages);
  const anchors: RawChapterAnchor[] = [];
  let order = 0;

  for (const page of pages) {
    const seenOnPage = new Set<string>();
    for (const paragraph of page.paragraphs) {
      const candidate = paragraph.text.replace(/\s+/g, ' ').trim();
      if (
        !seenOnPage.has(candidate) &&
        isLikelyHeadingText(candidate, paragraph.fontSize, bodyFontSize)
      ) {
        seenOnPage.add(candidate);
        anchors.push({
          title: candidate,
          level: 1,
          startPhysicalPage: page.physicalPage,
          order,
        });
        order += 1;
        break;
      }
    }
  }

  return anchors;
}

function buildDetectedChapters(
  anchors: readonly RawChapterAnchor[],
  pages: readonly ChapterPageInput[],
  source: ChapterSource,
  confidence: number,
): DetectedChapter[] {
  const totalPages = pages.length;
  if (totalPages === 0 || anchors.length === 0) {
    return [];
  }

  const printedPageByPhysical = new Map<number, string>();
  for (const page of pages) {
    printedPageByPhysical.set(page.physicalPage, page.printedPage);
  }
  const printedOf = (physicalPage: number): string =>
    printedPageByPhysical.get(physicalPage) ?? String(physicalPage);

  const sorted = [...anchors].sort((a, b) =>
    a.startPhysicalPage !== b.startPhysicalPage
      ? a.startPhysicalPage - b.startPhysicalPage
      : a.order - b.order,
  );

  return sorted.map((anchor, index) => {
    // End at the page before the next chapter at the same or higher level (smaller/equal level).
    let nextBoundaryStart: number | null = null;
    for (let j = index + 1; j < sorted.length; j += 1) {
      const candidate = sorted[j]!;
      if (candidate.level <= anchor.level) {
        nextBoundaryStart = candidate.startPhysicalPage;
        break;
      }
    }

    const rawEnd =
      nextBoundaryStart !== null ? nextBoundaryStart - 1 : totalPages;
    const endPhysicalPage = Math.max(
      anchor.startPhysicalPage,
      Math.min(totalPages, rawEnd),
    );

    return {
      chapterIndex: index,
      title: anchor.title,
      level: anchor.level,
      startPhysicalPage: anchor.startPhysicalPage,
      endPhysicalPage,
      startPrintedPage: printedOf(anchor.startPhysicalPage),
      endPrintedPage: printedOf(endPhysicalPage),
      source,
      confidence,
    };
  });
}

export async function detectBookChapters(options: {
  readonly doc: PDFDocumentProxy;
  readonly pages: readonly ChapterPageInput[];
  readonly bookTitle: string;
}): Promise<DetectedChapter[]> {
  const { doc, pages, bookTitle } = options;
  if (pages.length === 0) {
    return [];
  }

  const outlineAnchors = await extractOutlineAnchors(doc);
  if (outlineAnchors.length > 0) {
    return buildDetectedChapters(outlineAnchors, pages, 'outline', 0.95);
  }

  return detectTextChapters(pages, bookTitle);
}

export function detectTextChapters(
  pages: readonly ChapterPageInput[],
  bookTitle: string,
): DetectedChapter[] {
  if (!pages.length) return [];
  const heuristicAnchors = extractHeuristicAnchors(pages);
  if (heuristicAnchors.length > 0) {
    return buildDetectedChapters(heuristicAnchors, pages, 'heuristic', 0.7);
  }

  if (pages.length > 20) {
    const chunkSize = 15;
    const chunks: ChapterPageInput[][] = [];
    for (let offset = 0; offset < pages.length; offset += chunkSize) {
      chunks.push(pages.slice(offset, offset + chunkSize));
    }
    if (chunks.length > 1 && (chunks.at(-1)?.length ?? 0) <= 3) {
      const trailing = chunks.pop()!;
      chunks[chunks.length - 1]!.push(...trailing);
    }
    return chunks.map((chunk, chapterIndex) => {
      const firstPage = chunk[0]!;
      const lastPage = chunk.at(-1)!;
      return {
        chapterIndex,
        title: `第 ${chapterIndex + 1} 部分（第 ${firstPage.physicalPage}–${lastPage.physicalPage} 页）`,
        level: 1,
        startPhysicalPage: firstPage.physicalPage,
        endPhysicalPage: lastPage.physicalPage,
        startPrintedPage: firstPage.printedPage,
        endPrintedPage: lastPage.printedPage,
        source: 'fallback',
        confidence: 0.5,
      };
    });
  }

  const firstPage = pages[0]!;
  const lastPage = pages[pages.length - 1]!;
  return [
    {
      chapterIndex: 0,
      title: bookTitle.trim().length > 0 ? bookTitle.trim() : '全书',
      level: 1,
      startPhysicalPage: firstPage.physicalPage,
      endPhysicalPage: lastPage.physicalPage,
      startPrintedPage: firstPage.printedPage,
      endPrintedPage: lastPage.printedPage,
      source: 'fallback',
      confidence: 0.5,
    },
  ];
}
