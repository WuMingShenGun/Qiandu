import type {
  BookChapterSummary,
  SectionKind,
  SectionKindSource,
} from '@qiandu/shared';

export const SECTION_KIND_OPTIONS: ReadonlyArray<{
  readonly value: SectionKind;
  readonly label: string;
}> = [
  { value: 'content', label: '正文' },
  { value: 'front_matter', label: '前置辅文' },
  { value: 'back_matter', label: '后置辅文' },
  { value: 'toc', label: '目录' },
];

export const SECTION_KIND_SOURCE_LABELS: Readonly<
  Record<SectionKindSource, string>
> = {
  rule: '规则识别',
  ai: 'AI 复核',
  user: '手动修改',
};

type ChapterClassification = Pick<
  BookChapterSummary,
  | 'sectionKind'
  | 'kindSource'
  | 'kindConfidence'
  | 'kindDisagreement'
  | 'prepStartPhysicalPage'
  | 'prepEndPhysicalPage'
>;

export function sortedChapters(
  chapters: readonly BookChapterSummary[],
): BookChapterSummary[] {
  return [...chapters].sort(
    (left, right) =>
      left.chapterIndex - right.chapterIndex || left.id.localeCompare(right.id),
  );
}

function hasOwnPrepPages(
  chapter: Pick<
    BookChapterSummary,
    'prepStartPhysicalPage' | 'prepEndPhysicalPage'
  >,
): boolean {
  return (
    chapter.prepStartPhysicalPage !== null &&
    chapter.prepEndPhysicalPage !== null &&
    chapter.prepStartPhysicalPage <= chapter.prepEndPhysicalPage
  );
}

export function isPreparableChapter(
  chapter: Pick<
    BookChapterSummary,
    'sectionKind' | 'prepStartPhysicalPage' | 'prepEndPhysicalPage'
  >,
): boolean {
  return chapter.sectionKind === 'content' && hasOwnPrepPages(chapter);
}

export function chapterHierarchyDepth(
  chapters: readonly BookChapterSummary[],
  chapter: Pick<BookChapterSummary, 'level'>,
): number {
  const levels = chapters.map((item) => item.level);
  if (!levels.length) return 0;
  return Math.max(0, chapter.level - Math.min(...levels));
}

function hasChildChapters(
  chapters: readonly BookChapterSummary[],
  chapter: Pick<BookChapterSummary, 'id' | 'level'>,
): boolean {
  const ordered = sortedChapters(chapters);
  const index = ordered.findIndex((item) => item.id === chapter.id);
  if (index < 0) return false;
  const next = ordered[index + 1];
  return next !== undefined && next.level > chapter.level;
}

export function chapterOwnPageLabel(
  chapter: Pick<
    BookChapterSummary,
    'id' | 'level' | 'prepStartPhysicalPage' | 'prepEndPhysicalPage'
  >,
  chapters: readonly BookChapterSummary[],
): string | null {
  return !hasOwnPrepPages(chapter) && hasChildChapters(chapters, chapter)
    ? '内容见下级章节'
    : null;
}

function formatPhysicalPageSpan(start: number, end: number): string {
  return start === end ? `第 ${start} 页` : `第 ${start}–${end} 页`;
}

export function formatChapterPageHint(
  chapter: Pick<
    BookChapterSummary,
    | 'id'
    | 'level'
    | 'startPhysicalPage'
    | 'endPhysicalPage'
    | 'prepStartPhysicalPage'
    | 'prepEndPhysicalPage'
  >,
  chapters: readonly BookChapterSummary[],
): string {
  const hasChildren = hasChildChapters(chapters, chapter);
  if (hasOwnPrepPages(chapter)) {
    const start = chapter.prepStartPhysicalPage!;
    const end = chapter.prepEndPhysicalPage!;
    const ownCount = end - start + 1;
    const span = formatPhysicalPageSpan(start, end);
    return hasChildren
      ? `${span} · 独享 ${ownCount} 页`
      : `${span} · ${ownCount} 页`;
  }
  if (hasChildren) {
    return `第 ${chapter.startPhysicalPage} 页 · 内容见下级章节`;
  }
  return formatPhysicalPageSpan(
    chapter.startPhysicalPage,
    chapter.endPhysicalPage,
  );
}

export function groupChaptersForPrep(chapters: readonly BookChapterSummary[]): {
  readonly content: BookChapterSummary[];
  readonly notPrepared: BookChapterSummary[];
} {
  const ordered = sortedChapters(chapters);
  return {
    content: ordered.filter((chapter) => chapter.sectionKind === 'content'),
    notPrepared: ordered.filter((chapter) => chapter.sectionKind !== 'content'),
  };
}

export function mergeChapterClassification(
  chapter: BookChapterSummary,
  override: ChapterClassification | undefined,
): BookChapterSummary {
  if (!override) return chapter;
  return {
    ...chapter,
    sectionKind: override.sectionKind,
    kindSource: override.kindSource,
    kindConfidence: override.kindConfidence,
    kindDisagreement: override.kindDisagreement,
    prepStartPhysicalPage: override.prepStartPhysicalPage,
    prepEndPhysicalPage: override.prepEndPhysicalPage,
  };
}
