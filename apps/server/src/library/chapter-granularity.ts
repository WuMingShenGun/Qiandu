import {
  classifySectionKind,
  isExplicitContentIntroTitle,
} from './section-classifier.ts';

export type ChapterGranularity = 'auto' | 'level1' | 'level2';

export interface RawChapterAnchor {
  readonly title: string;
  readonly level: number;
  readonly startPhysicalPage: number;
  readonly order: number;
}

type OutlineNodeRole = 'aux_hard' | 'aux_soft' | 'part' | 'chapter' | 'other';
type ResolvedFlatOutlineRole = 'aux_top' | 'part' | 'chapter' | 'other';

const CN_PART_DIVIDER_SOURCE =
  '第\\s*[零一二三四五六七八九十百千万两〇\\d]+\\s*[部篇卷辑编]';

const FLAT_OUTLINE_HARD_AUX_PATTERN =
  /^(?:附录(?:\s*(?:\d+|[零一二三四五六七八九十百千万两〇]+|[a-z](?![a-z])))?|appendix(?:\s+(?:\d+|[ivxlcdm]+|[a-z])(?![a-z]))?|译后记|出版后记|作者后记|编后记|后记|跋|尾声|致读者|写在最后|全书完|afterword|epilogue)(?:\s|$|[:：、.·\-—(（])/i;

const FLAT_OUTLINE_PART_PATTERN = new RegExp(
  `^(?:${CN_PART_DIVIDER_SOURCE}|(?:part|book|volume|vol\\.?)\\s+(?:\\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\\b|[上中下前后续][篇编卷部](?:\\s|$|[:：、.·\\-—]))`,
  'i',
);

const FLAT_OUTLINE_CHAPTER_PATTERN =
  /^(?:第\s*[零一二三四五六七八九十百千万两〇\d]+\s*[章回]|chapter\s+(?:\d+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b)/i;

const AUTO_FOLD_PARENT_MAX_PAGES = 45;
const AUTO_FOLD_CHILD_MAX_MEDIAN_PAGES = 5;
const AUTO_FOLD_CHILD_MIN_MEAN_PAGES_TO_KEEP = 8;
const FRAGMENTED_OUTLINE_MIN_ENTRIES = 30;
const FRAGMENTED_OUTLINE_MAX_AVG_SPAN = 3;
const LOCAL_MERGE_TARGET_PAGES = 12;
const LOCAL_MERGE_MIN_TRAILING_PAGES = 3;

function classifyOutlineNodeRole(title: string): OutlineNodeRole {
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
    classifyOutlineNodeRole(anchor.title),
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

function findSubtreeEnd(
  nodes: readonly RawChapterAnchor[],
  startIdx: number,
  limitExclusive: number,
): number {
  const level = nodes[startIdx]!.level;
  for (let i = startIdx + 1; i < limitExclusive; i += 1) {
    if (nodes[i]!.level <= level) return i;
  }
  return limitExclusive;
}

function findDirectChildRanges(
  nodes: readonly RawChapterAnchor[],
  parentIdx: number,
  parentSubtreeEnd: number,
): Array<{ readonly index: number; readonly endExclusive: number }> {
  const ranges: Array<{
    readonly index: number;
    readonly endExclusive: number;
  }> = [];
  let cursor = parentIdx + 1;
  while (cursor < parentSubtreeEnd) {
    const childEnd = findSubtreeEnd(nodes, cursor, parentSubtreeEnd);
    ranges.push({ index: cursor, endExclusive: childEnd });
    cursor = childEnd;
  }
  return ranges;
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function computeNodeEndPage(
  nodes: readonly RawChapterAnchor[],
  subtreeEndExclusive: number,
  totalPages: number,
  startPhysicalPage: number,
): number {
  const rawEnd =
    subtreeEndExclusive < nodes.length
      ? nodes[subtreeEndExclusive]!.startPhysicalPage - 1
      : totalPages;
  return Math.max(startPhysicalPage, Math.min(totalPages, rawEnd));
}

function shouldFoldChildrenInAutoMode(
  nodes: readonly RawChapterAnchor[],
  parentIdx: number,
  parentSubtreeEnd: number,
  directChildren: readonly {
    readonly index: number;
    readonly endExclusive: number;
  }[],
  totalPages: number,
): boolean {
  if (directChildren.length === 0) return false;
  const parent = nodes[parentIdx]!;
  const parentRole = classifyOutlineNodeRole(parent.title);
  if (parentRole === 'part') return false;

  // Treat any node directly containing explicit chapter nodes as a Part-like container.
  if (
    directChildren.some(
      (child) =>
        classifyOutlineNodeRole(nodes[child.index]!.title) === 'chapter',
    )
  ) {
    return false;
  }

  const parentEndPage = computeNodeEndPage(
    nodes,
    parentSubtreeEnd,
    totalPages,
    parent.startPhysicalPage,
  );
  const parentSpan = parentEndPage - parent.startPhysicalPage + 1;
  if (parentSpan <= AUTO_FOLD_PARENT_MAX_PAGES) {
    return true;
  }

  const childSpans = directChildren.map((child) => {
    const childAnchor = nodes[child.index]!;
    const childEndPage = computeNodeEndPage(
      nodes,
      child.endExclusive,
      parentEndPage,
      childAnchor.startPhysicalPage,
    );
    return childEndPage - childAnchor.startPhysicalPage + 1;
  });
  const meanSpan =
    childSpans.reduce((sum, span) => sum + span, 0) / childSpans.length;
  const medianSpan = computeMedian(childSpans);

  return (
    medianSpan <= AUTO_FOLD_CHILD_MAX_MEDIAN_PAGES ||
    meanSpan < AUTO_FOLD_CHILD_MIN_MEAN_PAGES_TO_KEEP
  );
}

export function foldChapterAnchors(
  anchors: readonly RawChapterAnchor[],
  totalPages: number,
  granularity: ChapterGranularity = 'auto',
): RawChapterAnchor[] {
  if (anchors.length === 0) return [];
  const sorted = [...anchors].sort((a, b) =>
    a.startPhysicalPage !== b.startPhysicalPage
      ? a.startPhysicalPage - b.startPhysicalPage
      : a.order - b.order,
  );
  if (totalPages <= 0) return sorted;

  if (granularity === 'level1') {
    const minLevel = Math.min(...sorted.map((a) => a.level));
    return sorted.filter((a) => a.level <= minLevel);
  }
  if (granularity === 'level2') {
    const minLevel = Math.min(...sorted.map((a) => a.level));
    return sorted.filter((a) => a.level <= minLevel + 1);
  }

  const kept: RawChapterAnchor[] = [];
  const visit = (index: number, subtreeEnd: number): void => {
    const node = sorted[index]!;
    kept.push(node);
    const directChildren = findDirectChildRanges(sorted, index, subtreeEnd);
    if (
      directChildren.length === 0 ||
      shouldFoldChildrenInAutoMode(
        sorted,
        index,
        subtreeEnd,
        directChildren,
        totalPages,
      )
    ) {
      return;
    }
    for (const child of directChildren) {
      visit(child.index, child.endExclusive);
    }
  };

  let cursor = 0;
  while (cursor < sorted.length) {
    const end = findSubtreeEnd(sorted, cursor, sorted.length);
    visit(cursor, end);
    cursor = end;
  }
  return kept;
}

interface FoldedChapterSpan {
  readonly chapterIndex: number;
  readonly title: string;
  readonly level: number;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly startPrintedPage: string;
  readonly endPrintedPage: string;
}

export function isFragmentedUnhierarchicalOutline(
  chapters: readonly Pick<
    FoldedChapterSpan,
    'title' | 'level' | 'startPhysicalPage' | 'endPhysicalPage'
  >[],
  totalPages: number,
): boolean {
  if (totalPages < 5 || chapters.length < FRAGMENTED_OUTLINE_MIN_ENTRIES) {
    return false;
  }
  if (new Set(chapters.map((chapter) => chapter.level)).size > 1) {
    return false;
  }

  let explicitParentCount = 0;
  for (const chapter of chapters) {
    const role = classifyOutlineNodeRole(chapter.title);
    if (role === 'part' || role === 'chapter') {
      explicitParentCount += 1;
      if (explicitParentCount >= 2) {
        return false;
      }
    }
  }

  const totalSpan = chapters.reduce(
    (sum, chapter) =>
      sum +
      Math.max(1, chapter.endPhysicalPage - chapter.startPhysicalPage + 1),
    0,
  );
  const avgSpan = totalSpan / chapters.length;
  return avgSpan < FRAGMENTED_OUTLINE_MAX_AVG_SPAN;
}

export function mergeFragmentedFlatChapters<T extends FoldedChapterSpan>(
  chapters: readonly T[],
  totalPages: number,
): T[] {
  if (chapters.length <= 1) {
    return [...chapters];
  }

  interface MergedGroup {
    first: T;
    last: T;
    isAux: boolean;
  }

  const groups: MergedGroup[] = [];
  for (const chapter of chapters) {
    const isAux = classifyOutlineNodeRole(chapter.title) === 'aux_hard';
    if (isAux) {
      groups.push({ first: chapter, last: chapter, isAux: true });
      continue;
    }

    const previous = groups.at(-1);
    if (!previous || previous.isAux) {
      groups.push({ first: chapter, last: chapter, isAux: false });
      continue;
    }

    const previousSpan =
      previous.last.endPhysicalPage - previous.first.startPhysicalPage + 1;
    if (previousSpan < LOCAL_MERGE_TARGET_PAGES) {
      previous.last = chapter;
    } else {
      groups.push({ first: chapter, last: chapter, isAux: false });
    }
  }

  if (groups.length >= 2) {
    const tail = groups.at(-1)!;
    const prev = groups.at(-2)!;
    const tailSpan =
      tail.last.endPhysicalPage - tail.first.startPhysicalPage + 1;
    if (
      !tail.isAux &&
      !prev.isAux &&
      tailSpan <= LOCAL_MERGE_MIN_TRAILING_PAGES
    ) {
      prev.last = tail.last;
      groups.pop();
    }
  }

  return groups.map((group, index) => {
    const endPhysicalPage = Math.max(
      group.first.startPhysicalPage,
      Math.min(
        totalPages > 0 ? totalPages : group.last.endPhysicalPage,
        group.last.endPhysicalPage,
      ),
    );
    return {
      ...group.first,
      chapterIndex: index,
      endPhysicalPage,
      endPrintedPage: group.last.endPrintedPage,
    };
  });
}
