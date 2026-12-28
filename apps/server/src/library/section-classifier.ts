import {
  SECTION_KINDS,
  SECTION_KIND_SOURCES,
  type BookChapterSummary,
  type ChapterSource,
  type SectionKind,
  type SectionKindSource,
} from '@qiandu/shared';

export { SECTION_KINDS, SECTION_KIND_SOURCES };
export type { SectionKind, SectionKindSource };

interface SectionRuleResult {
  readonly kind: SectionKind;
  readonly confidence: number;
}

export interface SectionFields {
  readonly sectionKind: SectionKind;
  readonly kindSource: SectionKindSource;
  readonly kindConfidence: number;
  readonly kindDisagreement: boolean;
  readonly prepStartPhysicalPage: number | null;
  readonly prepEndPhysicalPage: number | null;
}

export type PrepChapter = BookChapterSummary & SectionFields;

export function isPreparableChapter(
  chapter: Pick<
    SectionFields,
    'sectionKind' | 'prepStartPhysicalPage' | 'prepEndPhysicalPage'
  >,
): boolean {
  return (
    chapter.sectionKind === 'content' &&
    chapter.prepStartPhysicalPage !== null &&
    chapter.prepEndPhysicalPage !== null &&
    chapter.prepStartPhysicalPage <= chapter.prepEndPhysicalPage
  );
}

interface ChapterPrepRangeInput {
  readonly chapterIndex: number;
  readonly level: number;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly source: ChapterSource;
}

interface ChapterPrepRange {
  readonly prepStartPhysicalPage: number | null;
  readonly prepEndPhysicalPage: number | null;
}

type PageFeatureKind = 'copyright' | 'toc';

const DEFAULT_CONTENT_CONFIDENCE = 0.5;
const TITLE_RULE_CONFIDENCE = 0.9;
const CONTENT_TITLE_CONFIDENCE = 0.85;
const PAGE_FEATURE_CONFIDENCE = 0.8;
const PART_DIVIDER_CONFIDENCE = 0.75;
const FALLBACK_SHORT_PAGE_MAX_CHARS = 600;
const PART_DIVIDER_MAX_OWN_PAGES = 2;
const PART_DIVIDER_MAX_EFFECTIVE_CHARS = 180;

const TOC_TITLE_PATTERN =
  /^(?:目\s*录(?:\s|$|[:：、.·\-—(（])|contents(?:\s|$|[:：.·\-—(（])|table\s+of\s+contents\b)/i;

const FRONT_MATTER_TITLE_PATTERNS: readonly RegExp[] = [
  /(?:推荐序言|推荐序|推荐语|推荐前言|名人推荐)/,
  /(?:译者(?:序言|序|前言|说明|的话)|译序|翻译说明)/,
  /(?:出版说明|出版者说明|出版前言|编者说明|编辑说明|编辑部说明|再版说明)/,
  /(?:内容简介|内容提要|内容概述|作品简介|图书简介|作者简介|关于本书|本书简介)/,
  /(?:版权页|版权信息|版权声明|著作权页?|版权)/,
  /(?:封面|封皮|封底|书名页|书名|题名页|扉页|内封|前封面|后封面)/,
  /(?:translator(?:'s|’s)?\s+(?:preface|note|introduction|foreword)|note\s+on\s+the\s+translation|translation\s+(?:preface|note))/i,
  /(?:publisher(?:'s|’s)?\s+(?:note|preface|foreword|acknowledg(?:e)?ments?)|note\s+from\s+the\s+publisher|editor(?:'s|’s)?\s+note|editorial\s+note)/i,
  /(?:about\s+(?:the\s+|this\s+)?book|book\s+description|about\s+the\s+author|blurb)/i,
  /(?:copyright|imprint|colophon|legal\s+notice)/i,
  /(?:cover|front\s+cover|back\s+cover|title\s+page|half[\s-]?title(?:\s+page)?|front\s+matter)/i,
];

const BACK_MATTER_TITLE_PATTERNS: readonly RegExp[] = [
  /(?:致谢|鸣谢|谢辞|谢词)/,
  /(?:acknowledg(?:e)?ments?|thanks|credits)/i,
  /(?:年表|大事年表|编年史表|生平年表|纪年表|年谱)/,
  /(?:chronology|timeline|chronological\s+table)/i,
  /(?:参考文献|参考数据|参考书目|引用文献|引用书目|书目|文献目录|主要参考文献)/,
  /(?:references|bibliography|works\s+cited|selected\s+bibliography|further\s+reading|sources)/i,
  /(?:尾注|注释表|注释|注解|注文|脚注|章末注释|附注)/,
  /(?:notes|endnotes|footnotes|annotations)/i,
  /(?:索引|主题索引|人名索引|地名索引|书后索引)/,
  /(?:index\s+of\s+names|indexes|indices|index)/i,
];

const AUX_PREFIX_TOKEN_PATTERN =
  /^(?:[\s:：、.·—–\-/()（）【】[\]「」]+|第\s*(?:\d+|[一二三四五六七八九十百千零〇两]+|[ivxlcdm]+)\s*(?:章|节|部分|篇|卷)|附录(?:\s*(?:\d+|[一二三四五六七八九十百千零〇两]+|[ivxlcdm]+|[a-z](?![a-z])))?|(?:part|chapter|section)\s+(?:\d+|[ivxlcdm]+|[a-z])(?![a-z])(?=[\s:：、.·—–\-/()（）【】[\]「」])|appendix(?:\s+(?:\d+|[ivxlcdm]+|[a-z])(?![a-z]))?(?=[\s:：、.·—–\-/()（）【】[\]「」])|(?:\d+(?:\.\d+)*|[一二三四五六七八九十百千零〇两]+)(?=[\s:：、.·—–\-/()（）【】[\]「」])|(?:[ivxlcdm]+|[a-z])(?=\s*[:：、.·—–\-/]))/i;

const AUX_TITLE_SUFFIX_PATTERN =
  /^(?:$|\s*[：:、.·—–\-（(【[「]|\s+(?:\d+|[ivxlcdm]+|[一二三四五六七八九十百千零〇两]+)$)/i;

function isValidAuxTitlePrefix(prefix: string): boolean {
  if (!prefix) return true;
  let offset = 0;
  while (offset < prefix.length) {
    const match = AUX_PREFIX_TOKEN_PATTERN.exec(prefix.slice(offset));
    if (!match || match[0].length === 0) return false;
    offset += match[0].length;
  }
  return true;
}

function matchesAuxTitleKeyword(
  title: string,
  keywordPattern: RegExp,
): boolean {
  const flags = keywordPattern.flags.includes('i') ? 'gi' : 'g';
  const globalPattern = new RegExp(keywordPattern.source, flags);
  for (const match of title.matchAll(globalPattern)) {
    const index = match.index;
    const matched = match[0];
    if (
      index > 0 &&
      /[a-z0-9]/i.test(matched[0] ?? '') &&
      /[a-z0-9]/i.test(title[index - 1] ?? '')
    ) {
      continue;
    }
    const prefix = title.slice(0, index);
    const suffix = title.slice(index + matched.length);
    if (
      isValidAuxTitlePrefix(prefix) &&
      AUX_TITLE_SUFFIX_PATTERN.test(suffix)
    ) {
      return true;
    }
  }
  return false;
}

const CONTENT_TITLE_PATTERNS: readonly RegExp[] = [
  /^(?:前言|序|序言|序章|自序|原序|代序|新序|再版序|中文版序|作者序|引言|引子|导言|导论|绪论|开篇|后记|跋|结语|尾声|结论)(?=\s|$|[:：、.·\-—(（])/,
  /^(?:preface|foreword|introduction|intro|prologue|epilogue|afterword|conclusion|opening|closing)\b/i,
];

const COPYRIGHT_PAGE_PATTERNS: readonly RegExp[] = [
  /ISBN/i,
  /\bCIP\b|图书在版编目|cataloging[\s-]+in[\s-]+publication/i,
  /定价/,
  /开本/,
  /印张/,
  /印次/,
  /版次/,
  /©|all\s+rights\s+reserved|版权所有/i,
];

const TOC_HEADING_PATTERN =
  /^(?:目\s*录(?!学)|contents(?:\b|$|[^a-z])|table\s+of\s+contents\b)/i;
const TOC_LEADER_PATTERN =
  /(?:\.{3,}|…{2,}|·{3,}|-{4,}|_{3,})\s*(?:[ivxlcdm]+|\d+)/gi;

function normalizeTitle(title: string): string {
  return title.replace(/\s+/g, ' ').trim();
}

export function isExplicitContentIntroTitle(title: string): boolean {
  const normalized = normalizeTitle(title);
  return CONTENT_TITLE_PATTERNS.some((pattern) => pattern.test(normalized));
}

function firstNonEmptyPageText(
  pageTexts: readonly string[] | undefined,
): string {
  for (const text of pageTexts ?? []) {
    const trimmed = text.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

export function classifyPageFeature(text: string): PageFeatureKind | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (TOC_HEADING_PATTERN.test(trimmed)) return 'toc';
  const leaders = trimmed.match(TOC_LEADER_PATTERN) ?? [];
  if (leaders.length >= 2 && trimmed.length <= 2000) return 'toc';
  if (
    trimmed.length <= FALLBACK_SHORT_PAGE_MAX_CHARS &&
    COPYRIGHT_PAGE_PATTERNS.some((pattern) => pattern.test(trimmed))
  )
    return 'copyright';
  return null;
}

export function classifyPageExcluded(text: string): boolean {
  return classifyPageFeature(text) !== null;
}

function countEffectiveTextChars(pageTexts: readonly string[]): number {
  return pageTexts.reduce(
    (sum, text) => sum + text.replace(/\s+/g, '').length,
    0,
  );
}

export function chapterOwnPageCount(
  range: Pick<
    ChapterPrepRange,
    'prepStartPhysicalPage' | 'prepEndPhysicalPage'
  >,
): number {
  if (
    range.prepStartPhysicalPage === null ||
    range.prepEndPhysicalPage === null ||
    range.prepEndPhysicalPage < range.prepStartPhysicalPage
  )
    return 0;
  return range.prepEndPhysicalPage - range.prepStartPhysicalPage + 1;
}

export function findChaptersWithChildren(
  chapters: readonly {
    readonly chapterIndex: number;
    readonly level: number;
  }[],
): Set<number> {
  const sorted = [...chapters].sort(
    (left, right) => left.chapterIndex - right.chapterIndex,
  );
  const parents = new Set<number>();
  for (const [index, chapter] of sorted.entries()) {
    for (let next = index + 1; next < sorted.length; next += 1) {
      const candidate = sorted[next]!;
      if (candidate.level <= chapter.level) break;
      if (isDescendantLevel(chapter.level, candidate.level)) {
        parents.add(chapter.chapterIndex);
        break;
      }
    }
  }
  return parents;
}

export function classifySectionKind(input: {
  readonly title: string;
  readonly pageTexts?: readonly string[];
  readonly hasChildren?: boolean;
  readonly ownPageCount?: number;
}): SectionRuleResult {
  const title = normalizeTitle(input.title);
  if (TOC_TITLE_PATTERN.test(title))
    return { kind: 'toc', confidence: TITLE_RULE_CONFIDENCE };
  if (
    FRONT_MATTER_TITLE_PATTERNS.some((pattern) =>
      matchesAuxTitleKeyword(title, pattern),
    )
  )
    return { kind: 'front_matter', confidence: TITLE_RULE_CONFIDENCE };
  if (
    BACK_MATTER_TITLE_PATTERNS.some((pattern) =>
      matchesAuxTitleKeyword(title, pattern),
    )
  )
    return { kind: 'back_matter', confidence: TITLE_RULE_CONFIDENCE };
  if (CONTENT_TITLE_PATTERNS.some((pattern) => pattern.test(title)))
    return { kind: 'content', confidence: CONTENT_TITLE_CONFIDENCE };
  const pageFeature = classifyPageFeature(
    firstNonEmptyPageText(input.pageTexts),
  );
  if (pageFeature === 'toc')
    return { kind: 'toc', confidence: PAGE_FEATURE_CONFIDENCE };
  if (pageFeature === 'copyright')
    return { kind: 'front_matter', confidence: PAGE_FEATURE_CONFIDENCE };
  if (
    input.hasChildren &&
    input.ownPageCount !== undefined &&
    input.ownPageCount >= 1 &&
    input.ownPageCount <= PART_DIVIDER_MAX_OWN_PAGES &&
    input.pageTexts !== undefined &&
    input.pageTexts.length > 0 &&
    countEffectiveTextChars(input.pageTexts) <= PART_DIVIDER_MAX_EFFECTIVE_CHARS
  )
    return { kind: 'front_matter', confidence: PART_DIVIDER_CONFIDENCE };
  return { kind: 'content', confidence: DEFAULT_CONTENT_CONFIDENCE };
}

function isDescendantLevel(current: number, candidate: number): boolean {
  return candidate > current;
}

export function computeChapterPrepRanges(
  chapters: readonly ChapterPrepRangeInput[],
  pages: readonly {
    readonly physicalPage: number;
    readonly canonicalText: string;
  }[],
): Map<number, ChapterPrepRange> {
  const sorted = [...chapters].sort(
    (left, right) => left.chapterIndex - right.chapterIndex,
  );
  const pageByNumber = new Map(
    pages.map((page) => [page.physicalPage, page.canonicalText]),
  );
  const ranges = new Map<number, ChapterPrepRange>();
  for (const [index, chapter] of sorted.entries()) {
    let firstChild: ChapterPrepRangeInput | null = null;
    for (let next = index + 1; next < sorted.length; next += 1) {
      const candidate = sorted[next]!;
      if (candidate.level <= chapter.level) break;
      if (isDescendantLevel(chapter.level, candidate.level)) {
        firstChild = candidate;
        break;
      }
    }
    const rawStart = chapter.startPhysicalPage;
    const rawEnd = firstChild
      ? Math.min(chapter.endPhysicalPage, firstChild.startPhysicalPage - 1)
      : chapter.endPhysicalPage;
    if (rawEnd < rawStart) {
      ranges.set(chapter.chapterIndex, {
        prepStartPhysicalPage: null,
        prepEndPhysicalPage: null,
      });
      continue;
    }
    if (chapter.source !== 'fallback') {
      ranges.set(chapter.chapterIndex, {
        prepStartPhysicalPage: rawStart,
        prepEndPhysicalPage: rawEnd,
      });
      continue;
    }
    const pagesInRange: number[] = [];
    for (let pageNumber = rawStart; pageNumber <= rawEnd; pageNumber += 1) {
      if (pageByNumber.has(pageNumber)) pagesInRange.push(pageNumber);
    }
    if (pagesInRange.length === 0) {
      ranges.set(chapter.chapterIndex, {
        prepStartPhysicalPage: rawStart,
        prepEndPhysicalPage: rawEnd,
      });
      continue;
    }
    const retained = pagesInRange.filter(
      (pageNumber) => !classifyPageExcluded(pageByNumber.get(pageNumber) ?? ''),
    );
    ranges.set(
      chapter.chapterIndex,
      retained.length === 0
        ? { prepStartPhysicalPage: null, prepEndPhysicalPage: null }
        : {
            prepStartPhysicalPage: retained[0]!,
            prepEndPhysicalPage: retained.at(-1)!,
          },
    );
  }
  return ranges;
}

export function filterFallbackPages<
  Page extends { readonly canonicalText: string },
>(source: ChapterSource | undefined, pages: readonly Page[]): Page[] {
  if (source !== 'fallback') return [...pages];
  return pages.filter((page) => !classifyPageExcluded(page.canonicalText));
}

export function classifyChaptersByRules(
  chapters: readonly (ChapterPrepRangeInput & { readonly title: string })[],
  pages: readonly {
    readonly physicalPage: number;
    readonly canonicalText: string;
  }[],
): Map<number, SectionFields> {
  const ranges = computeChapterPrepRanges(chapters, pages);
  const parents = findChaptersWithChildren(chapters);
  const sortedPages = [...pages].sort(
    (left, right) => left.physicalPage - right.physicalPage,
  );
  const pageByNumber = new Map(
    sortedPages.map((page) => [page.physicalPage, page.canonicalText]),
  );
  const result = new Map<number, SectionFields>();
  for (const chapter of chapters) {
    const range = ranges.get(chapter.chapterIndex) ?? {
      prepStartPhysicalPage: chapter.startPhysicalPage,
      prepEndPhysicalPage: chapter.endPhysicalPage,
    };
    const pageTexts: string[] = [];
    if (
      range.prepStartPhysicalPage !== null &&
      range.prepEndPhysicalPage !== null
    ) {
      for (
        let pageNumber = range.prepStartPhysicalPage;
        pageNumber <= range.prepEndPhysicalPage;
        pageNumber += 1
      ) {
        const text = pageByNumber.get(pageNumber);
        if (text !== undefined) pageTexts.push(text);
      }
    }
    const rule = classifySectionKind({
      title: chapter.title,
      pageTexts,
      hasChildren: parents.has(chapter.chapterIndex),
      ownPageCount: chapterOwnPageCount(range),
    });
    result.set(chapter.chapterIndex, {
      sectionKind: rule.kind,
      kindSource: 'rule',
      kindConfidence: rule.confidence,
      kindDisagreement: false,
      ...range,
    });
  }
  return result;
}

export function applyAiSectionKinds(
  ruleFields: ReadonlyMap<number, SectionFields>,
  aiKinds: ReadonlyMap<
    number,
    { readonly kind: SectionKind; readonly confidence: number }
  >,
): Map<number, SectionFields> {
  const merged = new Map<number, SectionFields>();
  for (const [chapterIndex, fields] of ruleFields) {
    const ai = aiKinds.get(chapterIndex);
    if (!ai) {
      merged.set(chapterIndex, fields);
      continue;
    }
    merged.set(chapterIndex, {
      ...fields,
      sectionKind: ai.kind,
      kindSource: 'ai',
      kindConfidence: ai.confidence,
      kindDisagreement: ai.kind !== fields.sectionKind,
    });
  }
  return merged;
}
