import type {
  BookSourceLanguage,
  ChapterDetectionMethod,
  ChapterSource,
  PdfParagraph,
} from '@qiandu/shared';
import type { PDFDocumentProxy } from './pdf-parser.ts';
import {
  classifyPageFeature,
  classifySectionKind,
  isExplicitContentIntroTitle,
} from './section-classifier.ts';

export interface ChapterPageInput {
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly canonicalText?: string;
  readonly paragraphs: readonly PdfParagraph[];
}

export interface ChapterDetectionReport {
  readonly chapters: DetectedChapter[];
  readonly method: Exclude<ChapterDetectionMethod, 'ai'>;
  readonly outlineRejectedAsJunk: boolean;
  readonly tocPages: readonly number[];
  readonly tocVerifiedCount: number;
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

export interface RawChapterAnchor {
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
  /^第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章节回部篇卷]/,
  /^(?:preface|foreword|introduction|prologue|epilogue|conclusion|afterword)\b/i,
  /^(?:序言?|前言|引言|导论|绪论|结语|后记|附录)(?:\s|$|[:：])/,
];

const BARE_CHAPTER_MARKER_PATTERN =
  /^(?:第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章节回部篇卷]|(?:chapter|part|section|appendix)\s+(?:\d+|[ivxlcdm]+))$/i;

const EMBEDDED_CN_CHAPTER_MARKER_PATTERN =
  /(第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章回部篇卷])(?:\s*(.*))?$/;

const NUMBERED_HEADING_PATTERN =
  /^(?:\d{1,2}(?:\.\d{1,2})?)\s+[\p{Letter}\p{Script=Han}]/u;

const CHART_NOISE_PATTERN = /[■□▪▫●○▲△◆◇★☆]/;

const JUNK_OUTLINE_TITLE_PATTERNS: readonly RegExp[] = [
  // SuperStar / PDG page-level bookmarks: cov001, bok001, leg001, fow001, !00001, 000001
  /^(?:(?:cov|bok|leg|fow|att|bac|ins|cnt|dir|end|ext|pre|pub|toc|add)\d{2,}|!\d{3,})$/i,
  /^\d{1,6}$/,
  /^(?:page|pg|p)\.?\s*\d{1,6}$/i,
  /^第\s*\d{1,6}\s*页$/,
  /^(?:img|image|scan|pic|page|slide|frame)[_\-\s]?\d+(?:\.[a-z0-9]+)?$/i,
  /\.(?:pdg|jpe?g|png|tiff?|bmp|jp2)$/i,
];

const TOC_HEADER_LINE_PATTERN = /^(?:目\s*录|contents|table\s+of\s+contents)$/i;

const TOC_ENTRY_SEPARATOR_GLOBAL =
  /([^\n/／╱|]{2,70}?)\s*(?:\/|／|╱|\.{3,}|…{2,}|·{3,}|-{3,}|—{2,}|_{3,})\s*(\d{1,4})(?=\s|$|[^\d])/g;

const TOC_EXPLICIT_ENTRY_PATTERN =
  /^(?:(?:第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章节回部篇卷])|(?:(?:chapter|part|section|appendix)\s+(?:\d+|[ivxlcdm]+)\b)|(?:(?:preface|foreword|introduction|prologue|epilogue|conclusion|afterword|references|bibliography|acknowledg(?:e)?ments?|index)\b)|(?:(?:序言?|自序|前言|引言|导言|导论|绪论|结语|尾声|后记|附录|致谢|参考文献)(?:\s|$|[:：、.·\-—/／])))/i;

const TOC_EXPLICIT_SPACE_PAGE_PATTERN =
  /^((?:第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章节回部篇卷][^\n]{0,50}?|(?:chapter|part|section|appendix)\s+(?:\d+|[ivxlcdm]+)[^\n]{0,60}?|(?:preface|foreword|introduction|prologue|epilogue|conclusion|afterword|references|bibliography|acknowledg(?:e)?ments?|index)[^\n]{0,40}?|(?:序言?|自序|前言|引言|导言|导论|绪论|结语|尾声|后记|附录|致谢|参考文献)[^\n]{0,30}?))\s+(\d{1,4})$/i;

const CN_PART_DIVIDER_SOURCE =
  '第\\s*[零一二三四五六七八九十百千万两〇\\d]+\\s*[部篇卷辑编]';

const PART_DIVIDER_PATTERN = new RegExp(
  `^(?:${CN_PART_DIVIDER_SOURCE}|part\\s+(?:\\d+|[ivxlcdm]+)\\b)`,
  'i',
);

const FLAT_OUTLINE_HARD_AUX_PATTERN =
  /^(?:附录(?:\s*(?:\d+|[零一二三四五六七八九十百千万两〇]+|[a-z](?![a-z])))?|appendix(?:\s+(?:\d+|[ivxlcdm]+|[a-z])(?![a-z]))?|译后记|出版后记|作者后记|编后记|后记|跋|尾声|致读者|写在最后|全书完|afterword|epilogue)(?:\s|$|[:：、.·\-—(（])/i;

const FLAT_OUTLINE_PART_PATTERN = new RegExp(
  `^(?:${CN_PART_DIVIDER_SOURCE}|(?:part|book|volume|vol\\.?)\\s+(?:\\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\\b|[上中下前后续][篇编卷部](?:\\s|$|[:：、.·\\-—]))`,
  'i',
);

const FLAT_OUTLINE_CHAPTER_PATTERN =
  /^(?:第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章回]|chapter\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b)/i;

type FlatOutlineRole = 'aux_hard' | 'aux_soft' | 'part' | 'chapter' | 'other';
type ResolvedFlatOutlineRole = 'aux_top' | 'part' | 'chapter' | 'other';

function classifyFlatOutlineRole(title: string): FlatOutlineRole {
  const normalized = title.replace(/\s+/g, ' ').trim();
  const section = classifySectionKind({ title });
  if (
    section.kind === 'front_matter' ||
    section.kind === 'back_matter' ||
    section.kind === 'toc' ||
    FLAT_OUTLINE_HARD_AUX_PATTERN.test(normalized)
  ) {
    return 'aux_hard';
  }
  if (FLAT_OUTLINE_PART_PATTERN.test(normalized)) {
    return 'part';
  }
  if (FLAT_OUTLINE_CHAPTER_PATTERN.test(normalized)) {
    return 'chapter';
  }
  if (isExplicitContentIntroTitle(normalized)) {
    return 'aux_soft';
  }
  return 'other';
}

export function inferFlatOutlineLevels(
  anchors: readonly RawChapterAnchor[],
): RawChapterAnchor[] {
  if (anchors.length < 3 || new Set(anchors.map((a) => a.level)).size !== 1) {
    return [...anchors];
  }

  const baseLevel = anchors[0]!.level;
  const sorted = [...anchors].sort((a, b) =>
    a.startPhysicalPage !== b.startPhysicalPage
      ? a.startPhysicalPage - b.startPhysicalPage
      : a.order - b.order,
  );

  const initialRoles = sorted.map((anchor) =>
    classifyFlatOutlineRole(anchor.title),
  );

  const firstParentIdx = initialRoles.findIndex(
    (role) => role === 'part' || role === 'chapter',
  );
  if (firstParentIdx < 0) {
    return [...anchors];
  }

  let lastParentIdx = firstParentIdx;
  for (let i = initialRoles.length - 1; i >= firstParentIdx; i -= 1) {
    const role = initialRoles[i]!;
    if (role === 'part' || role === 'chapter') {
      lastParentIdx = i;
      break;
    }
  }
  const lastParentStartPage = sorted[lastParentIdx]!.startPhysicalPage;

  const roles: ResolvedFlatOutlineRole[] = initialRoles.map((role, index) => {
    if (role === 'aux_hard') return 'aux_top';
    if (role === 'aux_soft') {
      if (
        index < firstParentIdx ||
        (index > lastParentIdx &&
          sorted[index]!.startPhysicalPage > lastParentStartPage)
      ) {
        return 'aux_top';
      }
      return 'other';
    }
    return role;
  });

  let partCount = 0;
  let chapterCount = 0;
  let activePartIdx: number | null = null;
  let activeChapterIdx: number | null = null;
  const partsWithChapters = new Set<number>();
  const partsWithOthers = new Set<number>();
  const chaptersWithOthers = new Set<number>();
  let hasPartSamePageChapter = false;
  let hasChapterSamePageOther = false;
  let hasPartSamePageOther = false;

  for (let i = 0; i < roles.length; i += 1) {
    const role = roles[i]!;
    const nextRole = roles[i + 1];
    const samePageNext =
      nextRole !== undefined &&
      sorted[i]!.startPhysicalPage === sorted[i + 1]!.startPhysicalPage;

    if (role === 'aux_top') {
      activePartIdx = null;
      activeChapterIdx = null;
    } else if (role === 'part') {
      partCount += 1;
      activePartIdx = i;
      activeChapterIdx = null;
      if (samePageNext && nextRole === 'chapter') {
        hasPartSamePageChapter = true;
      } else if (samePageNext && nextRole === 'other') {
        hasPartSamePageOther = true;
      }
    } else if (role === 'chapter') {
      chapterCount += 1;
      if (activePartIdx !== null) {
        partsWithChapters.add(activePartIdx);
      }
      activeChapterIdx = i;
      if (samePageNext && nextRole === 'other') {
        hasChapterSamePageOther = true;
      }
    } else if (role === 'other') {
      if (activeChapterIdx !== null) {
        chaptersWithOthers.add(activeChapterIdx);
      } else if (activePartIdx !== null) {
        partsWithOthers.add(activePartIdx);
      }
    }
  }

  const isPartChapterMode =
    partCount >= 2 &&
    (partsWithChapters.size >= 2 ||
      (chapterCount >= 2 && hasPartSamePageChapter));
  const isChapterSubMode =
    !isPartChapterMode &&
    chapterCount >= 2 &&
    (chaptersWithOthers.size >= 2 || hasChapterSamePageOther);
  const isPartSubMode =
    !isPartChapterMode &&
    !isChapterSubMode &&
    partCount >= 2 &&
    (partsWithOthers.size >= 2 || hasPartSamePageOther);

  if (!isPartChapterMode && !isChapterSubMode && !isPartSubMode) {
    return [...anchors];
  }

  const assignedLevels = new Map<RawChapterAnchor, number>();

  if (isPartChapterMode) {
    const nestOthersUnderChapter =
      chaptersWithOthers.size >= 2 || hasChapterSamePageOther;
    let activePart = false;
    let activeChapterLevel: number | null = null;
    sorted.forEach((anchor, i) => {
      const role = roles[i]!;
      let level = baseLevel;
      if (role === 'aux_top') {
        activePart = false;
        activeChapterLevel = null;
      } else if (role === 'part') {
        activePart = true;
        activeChapterLevel = null;
      } else if (role === 'chapter') {
        level = activePart ? baseLevel + 1 : baseLevel;
        activeChapterLevel = level;
      } else if (activeChapterLevel !== null) {
        if (nestOthersUnderChapter) {
          level = activeChapterLevel + 1;
        } else {
          level = activePart ? baseLevel + 1 : baseLevel;
          activeChapterLevel = null;
        }
      } else if (activePart) {
        level = baseLevel + 1;
      }
      assignedLevels.set(anchor, level);
    });
  } else if (isChapterSubMode) {
    let inChapter = false;
    sorted.forEach((anchor, i) => {
      const role = roles[i]!;
      let level = baseLevel;
      if (role === 'aux_top' || role === 'part') {
        inChapter = false;
      } else if (role === 'chapter') {
        inChapter = true;
      } else {
        level = inChapter ? baseLevel + 1 : baseLevel;
      }
      assignedLevels.set(anchor, level);
    });
  } else {
    let inPart = false;
    sorted.forEach((anchor, i) => {
      const role = roles[i]!;
      let level = baseLevel;
      if (role === 'aux_top' || role === 'chapter') {
        inPart = false;
      } else if (role === 'part') {
        inPart = true;
      } else {
        level = inPart ? baseLevel + 1 : baseLevel;
      }
      assignedLevels.set(anchor, level);
    });
  }

  return anchors.map((anchor) => ({
    ...anchor,
    level: assignedLevels.get(anchor) ?? anchor.level,
  }));
}

function getPageText(page: ChapterPageInput): string {
  if (typeof page.canonicalText === 'string' && page.canonicalText.length > 0) {
    return page.canonicalText;
  }
  return page.paragraphs.map((paragraph) => paragraph.text).join('\n\n');
}

export function normalizeHeadingMatchKey(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function parseChineseNumeral(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  const digits: Record<string, number> = {
    零: 0,
    〇: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  let total = 0;
  let current = 0;
  let seenAny = false;
  for (const ch of trimmed) {
    if (ch in digits) {
      current = digits[ch]!;
      seenAny = true;
    } else if (ch === '十') {
      total += (current === 0 ? 1 : current) * 10;
      current = 0;
      seenAny = true;
    } else if (ch === '百') {
      total += (current === 0 ? 1 : current) * 100;
      current = 0;
      seenAny = true;
    } else if (ch === '千') {
      total += (current === 0 ? 1 : current) * 1000;
      current = 0;
      seenAny = true;
    } else {
      return null;
    }
  }
  if (!seenAny) return null;
  return total + current;
}

function parseRomanNumeral(raw: string): number | null {
  const upper = raw.trim().toUpperCase();
  if (!/^[IVXLCDM]+$/.test(upper)) return null;
  const map: Record<string, number> = {
    I: 1,
    V: 5,
    X: 10,
    L: 50,
    C: 100,
    D: 500,
    M: 1000,
  };
  let total = 0;
  for (let i = 0; i < upper.length; i += 1) {
    const val = map[upper[i]!]!;
    const next = i + 1 < upper.length ? map[upper[i + 1]!]! : 0;
    total += val < next ? -val : val;
  }
  return total > 0 ? total : null;
}

function extractChapterNumberKey(text: string): string | null {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  const cnMatch = trimmed.match(
    /^第\s*([零一二三四五六七八九十百千万两〇\d]+)\s*([章节回部篇卷])/,
  );
  if (cnMatch) {
    const num = parseChineseNumeral(cnMatch[1]!);
    if (num !== null) return `${cnMatch[2]}:${num}`;
  }
  const enMatch = trimmed.match(
    /^(chapter|part|section|appendix)\s+(\d+|[ivxlcdm]+)\b/i,
  );
  if (enMatch) {
    const unit = enMatch[1]!.toLowerCase();
    const num = /^\d+$/.test(enMatch[2]!)
      ? Number(enMatch[2]!)
      : parseRomanNumeral(enMatch[2]!);
    if (num !== null) return `${unit}:${num}`;
  }
  return null;
}

function isJunkOutlineTitle(title: string): boolean {
  const trimmed = title.replace(/\s+/g, ' ').trim();
  if (trimmed.length === 0) return true;
  return JUNK_OUTLINE_TITLE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isJunkOutline(
  anchors: readonly RawChapterAnchor[],
  totalPages: number,
): boolean {
  if (anchors.length === 0) return true;
  // Single root bookmark pointing to page 1 of a long PDF (common converter stub).
  if (
    totalPages >= 20 &&
    anchors.length === 1 &&
    anchors[0]!.startPhysicalPage === 1
  ) {
    return true;
  }

  const distinctPages = new Set(anchors.map((a) => a.startPhysicalPage));
  if (totalPages >= 10 && anchors.length >= 3 && distinctPages.size === 1) {
    return true;
  }

  let junkCount = 0;
  for (const anchor of anchors) {
    if (isJunkOutlineTitle(anchor.title)) {
      junkCount += 1;
    }
  }
  const junkRatio = junkCount / anchors.length;
  if (anchors.length >= 3 && junkRatio >= 0.6) {
    return true;
  }

  // Check if outline is essentially one bookmark per page with high junk/numeric ratio.
  const sorted = [...anchors].sort((a, b) =>
    a.startPhysicalPage !== b.startPhysicalPage
      ? a.startPhysicalPage - b.startPhysicalPage
      : a.order - b.order,
  );
  let singlePageCount = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const curr = sorted[i]!;
    let nextSameOrHigher: number | null = null;
    for (let j = i + 1; j < sorted.length; j += 1) {
      if (sorted[j]!.level <= curr.level) {
        nextSameOrHigher = sorted[j]!.startPhysicalPage;
        break;
      }
    }
    const endPage =
      nextSameOrHigher !== null
        ? Math.max(curr.startPhysicalPage, nextSameOrHigher - 1)
        : totalPages;
    if (endPage - curr.startPhysicalPage === 0) {
      singlePageCount += 1;
    }
  }
  const singlePageRatio = singlePageCount / sorted.length;

  if (
    totalPages >= 10 &&
    anchors.length >= Math.max(10, Math.floor(totalPages * 0.7)) &&
    singlePageRatio >= 0.85 &&
    junkRatio >= 0.35
  ) {
    return true;
  }

  return false;
}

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

interface ParsedTocEntry {
  readonly title: string;
  readonly printedPage: number;
  readonly isExplicitChapter: boolean;
  readonly isPartDivider: boolean;
  readonly tocPhysicalPage: number;
}

function cleanTocTitle(raw: string): string {
  return raw
    .replace(/[\s]+/g, ' ')
    .replace(/[\s.·…\-—_/／╱|]+$/g, '')
    .trim();
}

function parseTocEntriesFromPage(page: ChapterPageInput): {
  readonly hasTocHeader: boolean;
  readonly entries: readonly ParsedTocEntry[];
} {
  let hasTocHeader = false;
  const entries: ParsedTocEntry[] = [];
  const rawLines: string[] = [];

  if (page.paragraphs.length > 0) {
    for (const para of page.paragraphs) {
      for (const line of para.text.split(/\n+/)) {
        const trimmed = line.replace(/\s+/g, ' ').trim();
        if (trimmed.length > 0) rawLines.push(trimmed);
      }
    }
  } else {
    for (const line of getPageText(page).split(/\n+/)) {
      const trimmed = line.replace(/\s+/g, ' ').trim();
      if (trimmed.length > 0) rawLines.push(trimmed);
    }
  }

  for (const line of rawLines) {
    if (line.length <= 24 && TOC_HEADER_LINE_PATTERN.test(line)) {
      hasTocHeader = true;
      continue;
    }

    let matchedSeparator = false;
    TOC_ENTRY_SEPARATOR_GLOBAL.lastIndex = 0;
    let match = TOC_ENTRY_SEPARATOR_GLOBAL.exec(line);
    while (match !== null) {
      matchedSeparator = true;
      const title = cleanTocTitle(match[1]!);
      const printedPage = Number(match[2]!);
      if (
        title.length >= 2 &&
        title.length <= 65 &&
        Number.isInteger(printedPage) &&
        printedPage >= 1 &&
        printedPage <= 5000 &&
        !/^\d+$/.test(title) &&
        !CHART_NOISE_PATTERN.test(title)
      ) {
        entries.push({
          title,
          printedPage,
          isExplicitChapter: TOC_EXPLICIT_ENTRY_PATTERN.test(title),
          isPartDivider: PART_DIVIDER_PATTERN.test(title),
          tocPhysicalPage: page.physicalPage,
        });
      }
      match = TOC_ENTRY_SEPARATOR_GLOBAL.exec(line);
    }

    if (!matchedSeparator) {
      const spaceMatch = line.match(TOC_EXPLICIT_SPACE_PAGE_PATTERN);
      if (spaceMatch) {
        const title = cleanTocTitle(spaceMatch[1]!);
        const printedPage = Number(spaceMatch[2]!);
        if (
          title.length >= 2 &&
          title.length <= 65 &&
          Number.isInteger(printedPage) &&
          printedPage >= 1 &&
          printedPage <= 5000
        ) {
          entries.push({
            title,
            printedPage,
            isExplicitChapter: TOC_EXPLICIT_ENTRY_PATTERN.test(title),
            isPartDivider: PART_DIVIDER_PATTERN.test(title),
            tocPhysicalPage: page.physicalPage,
          });
        }
      }
    }
  }

  return { hasTocHeader, entries };
}

export function detectTocPages(pages: readonly ChapterPageInput[]): number[] {
  if (pages.length < 3) return [];
  const scanLimit = Math.min(
    pages.length,
    Math.max(25, Math.ceil(pages.length * 0.25)),
  );
  const inspected = pages.slice(0, scanLimit).map((page) => ({
    page,
    ...parseTocEntriesFromPage(page),
  }));

  const tocPages: number[] = [];
  let inRun = false;

  for (let i = 0; i < inspected.length; i += 1) {
    const curr = inspected[i]!;
    const explicitCount = curr.entries.filter(
      (entry) => entry.isExplicitChapter,
    ).length;
    const totalCount = curr.entries.length;
    const next = inspected[i + 1];

    if (!inRun) {
      const startsRun =
        (curr.hasTocHeader &&
          (totalCount >= 1 ||
            (next !== undefined && next.entries.length >= 2))) ||
        (totalCount >= 4 && explicitCount >= 1) ||
        totalCount >= 6;
      if (startsRun) {
        inRun = true;
        tocPages.push(curr.page.physicalPage);
      }
    } else {
      const continuesRun =
        tocPages.length < 12 &&
        (totalCount >= 2 ||
          explicitCount >= 1 ||
          (curr.hasTocHeader && totalCount >= 1));
      if (continuesRun) {
        tocPages.push(curr.page.physicalPage);
      } else {
        break;
      }
    }
  }

  return tocPages;
}

interface EdgeRepetitionInfo {
  readonly repeatedTopKeys: ReadonlySet<string>;
  readonly earliestTopPageByKey: ReadonlyMap<string, number>;
  readonly repeatedBottomKeys: ReadonlySet<string>;
}

function pageMatchesTocEntry(
  page: ChapterPageInput,
  entry: ParsedTocEntry,
  edgeInfo: EdgeRepetitionInfo,
  bodyFontSize: number,
): boolean {
  const chapterKey = extractChapterNumberKey(entry.title);
  const titleWithoutMarker = entry.title
    .replace(
      /^(?:第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章节回部篇卷]|(?:chapter|part|section|appendix)\s+(?:\d+|[ivxlcdm]+))\s*[:：、.·\-—]?\s*/i,
      '',
    )
    .trim();
  const normalizedCore = normalizeHeadingMatchKey(titleWithoutMarker);
  const normalizedFull = normalizeHeadingMatchKey(entry.title);

  // Exclude repeated running footer/header paragraphs from matching as chapter openers,
  // while preserving the earliest/large-font top occurrence on the real opener page.
  const candidateParagraphs = page.paragraphs.filter((para, idx) => {
    const key = normalizeHeadingMatchKey(para.text);
    const isBottom =
      idx === page.paragraphs.length - 1 && page.paragraphs.length >= 2;
    if (isBottom && edgeInfo.repeatedBottomKeys.has(key)) {
      return false;
    }
    if (idx === 0 && edgeInfo.repeatedTopKeys.has(key)) {
      const isEarliest =
        edgeInfo.earliestTopPageByKey.get(key) === page.physicalPage;
      const isLarge = para.fontSize >= bodyFontSize * 1.25;
      return isEarliest || isLarge;
    }
    return true;
  });

  if (candidateParagraphs.length === 0) return false;
  const topParagraphs = candidateParagraphs.slice(0, 4);
  const topJoined = topParagraphs.map((para) => para.text).join(' ');
  const topNormalized = normalizeHeadingMatchKey(topJoined);

  if (chapterKey !== null) {
    // Check explicit chapter marker in top paragraphs (allows OCR prefix like "而非家中; 第四章").
    for (const para of topParagraphs) {
      const trimmed = para.text.replace(/\s+/g, ' ').trim();
      const directKey = extractChapterNumberKey(trimmed);
      if (directKey === chapterKey) return true;
      const embedded = trimmed.match(EMBEDDED_CN_CHAPTER_MARKER_PATTERN);
      if (embedded && extractChapterNumberKey(embedded[1]!) === chapterKey) {
        return true;
      }
      const enEmbedded = trimmed.match(
        /\b((?:chapter|part|section|appendix)\s+(?:\d+|[ivxlcdm]+))\b/i,
      );
      if (
        enEmbedded &&
        extractChapterNumberKey(enEmbedded[1]!) === chapterKey
      ) {
        return true;
      }
    }
  }

  if (normalizedCore.length >= 3 && topNormalized.includes(normalizedCore)) {
    return true;
  }
  if (normalizedFull.length >= 4 && topNormalized.includes(normalizedFull)) {
    return true;
  }

  return false;
}

function collectRepeatedEdgeInfo(
  pages: readonly ChapterPageInput[],
  excludedPages: ReadonlySet<number>,
): EdgeRepetitionInfo {
  const topCounts = new Map<string, number>();
  const earliestTopPageByKey = new Map<string, number>();
  const bottomCounts = new Map<string, number>();

  for (const page of pages) {
    if (excludedPages.has(page.physicalPage) || page.paragraphs.length === 0) {
      continue;
    }
    const firstText = page.paragraphs[0]!.text.replace(/\s+/g, ' ').trim();
    if (firstText.length >= 2 && firstText.length <= 65) {
      const topKey = normalizeHeadingMatchKey(firstText);
      if (topKey.length >= 2) {
        topCounts.set(topKey, (topCounts.get(topKey) ?? 0) + 1);
        if (!earliestTopPageByKey.has(topKey)) {
          earliestTopPageByKey.set(topKey, page.physicalPage);
        }
      }
    }
    if (page.paragraphs.length >= 2) {
      const lastText = page.paragraphs[
        page.paragraphs.length - 1
      ]!.text.replace(/\s+/g, ' ').trim();
      if (lastText.length >= 2 && lastText.length <= 65) {
        const bottomKey = normalizeHeadingMatchKey(lastText);
        if (bottomKey.length >= 2) {
          bottomCounts.set(bottomKey, (bottomCounts.get(bottomKey) ?? 0) + 1);
        }
      }
    }
  }

  const repeatedTopKeys = new Set<string>();
  for (const [key, count] of topCounts) {
    if (count >= 2) repeatedTopKeys.add(key);
  }
  const repeatedBottomKeys = new Set<string>();
  for (const [key, count] of bottomCounts) {
    if (count >= 2) repeatedBottomKeys.add(key);
  }
  return { repeatedTopKeys, earliestTopPageByKey, repeatedBottomKeys };
}

function extractTocAnchors(
  pages: readonly ChapterPageInput[],
  tocPages: readonly number[],
  edgeInfo: EdgeRepetitionInfo,
  bodyFontSize: number,
): { readonly anchors: RawChapterAnchor[]; readonly verifiedCount: number } {
  if (tocPages.length === 0) return { anchors: [], verifiedCount: 0 };

  const tocPageSet = new Set(tocPages);
  const lastTocPage = tocPages[tocPages.length - 1]!;
  const totalPages = pages.length;
  const pageByNumber = new Map(pages.map((p) => [p.physicalPage, p]));

  const allEntries: ParsedTocEntry[] = [];
  for (const tocPageNum of tocPages) {
    const page = pageByNumber.get(tocPageNum);
    if (!page) continue;
    allEntries.push(...parseTocEntriesFromPage(page).entries);
  }

  if (allEntries.length < 2) return { anchors: [], verifiedCount: 0 };

  const explicitEntries = allEntries.filter((entry) => entry.isExplicitChapter);
  let selectedEntries: ParsedTocEntry[];
  if (explicitEntries.length >= 2) {
    selectedEntries = explicitEntries;
  } else {
    // Keep clean monotonic generic entries (avoid 1-page subheading bursts).
    selectedEntries = allEntries.filter((entry) => entry.title.length <= 50);
  }

  // Enforce monotonically non-decreasing printed page numbers, dropping stray OCR outliers.
  const monotonicEntries: ParsedTocEntry[] = [];
  for (const entry of selectedEntries) {
    const prev = monotonicEntries[monotonicEntries.length - 1];
    if (prev && entry.printedPage < prev.printedPage) {
      continue;
    }
    if (
      prev &&
      entry.printedPage === prev.printedPage &&
      normalizeHeadingMatchKey(entry.title) ===
        normalizeHeadingMatchKey(prev.title)
    ) {
      continue;
    }
    monotonicEntries.push(entry);
  }

  if (monotonicEntries.length < 2) return { anchors: [], verifiedCount: 0 };

  // Vote on physical-to-printed page offset using verified body-page matches.
  const bodyPages = pages.filter(
    (p) => p.physicalPage > lastTocPage && !tocPageSet.has(p.physicalPage),
  );
  const offsetVotes = new Map<number, Set<number>>();
  for (let idx = 0; idx < monotonicEntries.length; idx += 1) {
    const entry = monotonicEntries[idx]!;
    for (const page of bodyPages) {
      const candidateOffset = page.physicalPage - entry.printedPage;
      if (candidateOffset < 0) continue;
      if (pageMatchesTocEntry(page, entry, edgeInfo, bodyFontSize)) {
        let voters = offsetVotes.get(candidateOffset);
        if (!voters) {
          voters = new Set();
          offsetVotes.set(candidateOffset, voters);
        }
        voters.add(idx);
      }
    }
  }

  let bestOffset: number | null = null;
  let bestVotes = 0;
  for (const [offset, voters] of offsetVotes) {
    let inBoundsCount = 0;
    for (const entry of monotonicEntries) {
      const target = entry.printedPage + offset;
      if (target > lastTocPage && target <= totalPages) {
        inBoundsCount += 1;
      }
    }
    if (inBoundsCount / monotonicEntries.length < 0.75) continue;
    if (
      voters.size > bestVotes ||
      (voters.size === bestVotes &&
        bestOffset !== null &&
        Math.abs(offset - lastTocPage) < Math.abs(bestOffset - lastTocPage))
    ) {
      bestVotes = voters.size;
      bestOffset = offset;
    }
  }

  const minRequiredVotes = Math.min(2, monotonicEntries.length);
  if (
    bestOffset === null ||
    bestVotes < minRequiredVotes ||
    bestVotes / monotonicEntries.length < 0.4
  ) {
    return { anchors: [], verifiedCount: 0 };
  }

  const hasParts = monotonicEntries.some((entry) => entry.isPartDivider);
  const hasNonParts = monotonicEntries.some((entry) => !entry.isPartDivider);
  const anchors: RawChapterAnchor[] = [];
  let prevStartPage = lastTocPage;

  for (let idx = 0; idx < monotonicEntries.length; idx += 1) {
    const entry = monotonicEntries[idx]!;
    let targetPage = entry.printedPage + bestOffset;
    if (targetPage <= lastTocPage || targetPage > totalPages) continue;

    // Allow ±1 page snap when a blank/illustration page shifts one opener slightly.
    const exactPage = pageByNumber.get(targetPage);
    if (
      exactPage &&
      !pageMatchesTocEntry(exactPage, entry, edgeInfo, bodyFontSize)
    ) {
      for (const delta of [-1, 1] as const) {
        const candidate = targetPage + delta;
        if (candidate <= prevStartPage || candidate > totalPages) continue;
        const candidatePage = pageByNumber.get(candidate);
        if (
          candidatePage &&
          pageMatchesTocEntry(candidatePage, entry, edgeInfo, bodyFontSize)
        ) {
          targetPage = candidate;
          break;
        }
      }
    }

    if (targetPage < prevStartPage) continue;
    const level = hasParts && hasNonParts ? (entry.isPartDivider ? 1 : 2) : 1;
    anchors.push({
      title: entry.title,
      level,
      startPhysicalPage: targetPage,
      order: anchors.length,
    });
    prevStartPage = targetPage;
  }

  if (anchors.length < 2) {
    return { anchors: [], verifiedCount: 0 };
  }

  return { anchors, verifiedCount: bestVotes };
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

function isLikelyNumberedHeading(
  trimmed: string,
  fontSize: number,
  bodyFontSize: number,
): boolean {
  if (trimmed.length > 70) return false;
  if (CHART_NOISE_PATTERN.test(trimmed)) return false;
  if (!NUMBERED_HEADING_PATTERN.test(trimmed)) return false;
  if (fontSize < bodyFontSize * 1.2) return false;
  if (/[.!?。！？]$/.test(trimmed)) return false;
  // Reject chart/table lines packed with numeric ticks (e.g. "7.5 7 6.5 6").
  const numberRuns = trimmed.match(/\d+(?:\.\d+)?/g) ?? [];
  if (numberRuns.length >= 3) return false;
  return true;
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
  if (isLikelyNumberedHeading(trimmed, fontSize, bodyFontSize)) {
    return true;
  }
  return false;
}

function extractEmbeddedHeadingCandidate(
  text: string,
  fontSize: number,
  bodyFontSize: number,
  paraIndex: number,
): string | null {
  if (paraIndex > 2 || fontSize < bodyFontSize * 1.8) return null;
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (trimmed.length === 0 || trimmed.length > 45) return null;
  const match = trimmed.match(EMBEDDED_CN_CHAPTER_MARKER_PATTERN);
  if (!match) return null;
  const heading = match[0].trim();
  return heading.length > 0 ? heading : null;
}

function mergeSplitChapterTitle(
  heading: string,
  nextParagraph: PdfParagraph | undefined,
): string {
  if (!nextParagraph || !BARE_CHAPTER_MARKER_PATTERN.test(heading)) {
    return heading;
  }
  const nextText = nextParagraph.text.replace(/\s+/g, ' ').trim();
  if (
    nextText.length >= 2 &&
    nextText.length <= 40 &&
    !/[。！？!?…]/.test(nextText) &&
    !/\.(?:\s|$)/.test(nextText) &&
    !CHART_NOISE_PATTERN.test(nextText) &&
    !EXPLICIT_CHAPTER_HEADING_PATTERNS.some((pattern) => pattern.test(nextText))
  ) {
    return `${heading} ${nextText}`;
  }
  return heading;
}

function extractHeuristicAnchors(
  pages: readonly ChapterPageInput[],
  tocPages: readonly number[],
  edgeInfo: EdgeRepetitionInfo,
  bodyFontSize: number,
): RawChapterAnchor[] {
  const tocPageSet = new Set(tocPages);
  const anchors: RawChapterAnchor[] = [];
  const seenChapterKeys = new Set<string>();
  const seenNormalizedTitles = new Set<string>();
  let order = 0;

  for (const page of pages) {
    if (tocPageSet.has(page.physicalPage)) continue;
    const pageFeature = classifyPageFeature(getPageText(page));
    if (pageFeature === 'toc' || pageFeature === 'copyright') continue;

    for (let idx = 0; idx < page.paragraphs.length; idx += 1) {
      const paragraph = page.paragraphs[idx]!;
      const rawCandidate = paragraph.text.replace(/\s+/g, ' ').trim();
      if (rawCandidate.length === 0) continue;

      const rawKey = normalizeHeadingMatchKey(rawCandidate);
      const isBottom =
        idx === page.paragraphs.length - 1 && page.paragraphs.length >= 2;
      if (isBottom && edgeInfo.repeatedBottomKeys.has(rawKey)) {
        continue;
      }
      if (idx === 0 && edgeInfo.repeatedTopKeys.has(rawKey)) {
        const isEarliest =
          edgeInfo.earliestTopPageByKey.get(rawKey) === page.physicalPage;
        const isLarge = paragraph.fontSize >= bodyFontSize * 1.25;
        if (!isEarliest && !isLarge) {
          continue;
        }
      }

      const candidate = isLikelyHeadingText(
        rawCandidate,
        paragraph.fontSize,
        bodyFontSize,
      )
        ? rawCandidate
        : extractEmbeddedHeadingCandidate(
            rawCandidate,
            paragraph.fontSize,
            bodyFontSize,
            idx,
          );

      if (candidate === null) continue;

      // Ignore bottom-edge running footers when a chapter marker was already seen
      // or when the text is at the last paragraph of a multi-paragraph body page.
      const chapterKey = extractChapterNumberKey(candidate);
      if (
        idx === page.paragraphs.length - 1 &&
        page.paragraphs.length >= 3 &&
        chapterKey !== null &&
        seenChapterKeys.has(chapterKey)
      ) {
        continue;
      }

      // Reset chapter-number deduplication when entering a new Part/部/篇/卷.
      if (PART_DIVIDER_PATTERN.test(candidate)) {
        for (const existingKey of [...seenChapterKeys]) {
          if (
            existingKey.startsWith('章:') ||
            existingKey.startsWith('chapter:')
          ) {
            seenChapterKeys.delete(existingKey);
          }
        }
      }

      if (chapterKey !== null && seenChapterKeys.has(chapterKey)) {
        continue;
      }

      const mergedTitle = mergeSplitChapterTitle(
        candidate,
        page.paragraphs[idx + 1],
      );
      const normalizedTitle = normalizeHeadingMatchKey(mergedTitle);
      if (
        normalizedTitle.length >= 4 &&
        seenNormalizedTitles.has(normalizedTitle)
      ) {
        continue;
      }

      if (chapterKey !== null) {
        seenChapterKeys.add(chapterKey);
      }
      if (normalizedTitle.length >= 4) {
        seenNormalizedTitles.add(normalizedTitle);
      }

      anchors.push({
        title: mergedTitle,
        level: 1,
        startPhysicalPage: page.physicalPage,
        order,
      });
      order += 1;
      break;
    }
  }

  return anchors;
}

export function buildDetectedChapters(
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

export async function detectBookChaptersDetailed(options: {
  readonly doc: PDFDocumentProxy;
  readonly pages: readonly ChapterPageInput[];
  readonly bookTitle: string;
}): Promise<ChapterDetectionReport> {
  const { doc, pages, bookTitle } = options;
  if (pages.length === 0) {
    return {
      chapters: [],
      method: 'fallback',
      outlineRejectedAsJunk: false,
      tocPages: [],
      tocVerifiedCount: 0,
    };
  }

  const outlineAnchors = await extractOutlineAnchors(doc);
  if (
    outlineAnchors.length > 0 &&
    !isJunkOutline(outlineAnchors, pages.length)
  ) {
    const normalizedAnchors = inferFlatOutlineLevels(outlineAnchors);
    return {
      chapters: buildDetectedChapters(
        normalizedAnchors,
        pages,
        'outline',
        0.95,
      ),
      method: 'outline',
      outlineRejectedAsJunk: false,
      tocPages: [],
      tocVerifiedCount: 0,
    };
  }

  const textReport = detectTextChaptersDetailed(pages, bookTitle);
  return {
    ...textReport,
    outlineRejectedAsJunk: outlineAnchors.length > 0,
  };
}

export async function detectBookChapters(options: {
  readonly doc: PDFDocumentProxy;
  readonly pages: readonly ChapterPageInput[];
  readonly bookTitle: string;
}): Promise<DetectedChapter[]> {
  const report = await detectBookChaptersDetailed(options);
  return report.chapters;
}

function detectTextChaptersDetailed(
  pages: readonly ChapterPageInput[],
  bookTitle: string,
): ChapterDetectionReport {
  if (!pages.length) {
    return {
      chapters: [],
      method: 'fallback',
      outlineRejectedAsJunk: false,
      tocPages: [],
      tocVerifiedCount: 0,
    };
  }

  const tocPages = detectTocPages(pages);
  const bodyFontSize = estimateBodyFontSize(pages);
  const edgeInfo = collectRepeatedEdgeInfo(pages, new Set(tocPages));

  const tocResult = extractTocAnchors(pages, tocPages, edgeInfo, bodyFontSize);
  if (tocResult.anchors.length > 0) {
    return {
      chapters: buildDetectedChapters(
        tocResult.anchors,
        pages,
        'heuristic',
        0.88,
      ),
      method: 'toc',
      outlineRejectedAsJunk: false,
      tocPages,
      tocVerifiedCount: tocResult.verifiedCount,
    };
  }

  const heuristicAnchors = extractHeuristicAnchors(
    pages,
    tocPages,
    edgeInfo,
    bodyFontSize,
  );
  if (heuristicAnchors.length > 0) {
    return {
      chapters: buildDetectedChapters(
        heuristicAnchors,
        pages,
        'heuristic',
        0.7,
      ),
      method: 'heuristic',
      outlineRejectedAsJunk: false,
      tocPages,
      tocVerifiedCount: 0,
    };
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
    return {
      chapters: chunks.map((chunk, chapterIndex) => {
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
      }),
      method: 'fallback',
      outlineRejectedAsJunk: false,
      tocPages,
      tocVerifiedCount: 0,
    };
  }

  const firstPage = pages[0]!;
  const lastPage = pages[pages.length - 1]!;
  return {
    chapters: [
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
    ],
    method: 'fallback',
    outlineRejectedAsJunk: false,
    tocPages,
    tocVerifiedCount: 0,
  };
}

export function detectTextChapters(
  pages: readonly ChapterPageInput[],
  bookTitle: string,
): DetectedChapter[] {
  return detectTextChaptersDetailed(pages, bookTitle).chapters;
}
