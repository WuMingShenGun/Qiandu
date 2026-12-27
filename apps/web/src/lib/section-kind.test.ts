import { expect, it } from 'vitest';
import type { BookChapterSummary } from '@qiandu/shared';
import {
  chapterHierarchyDepth,
  chapterOwnPageLabel,
  formatChapterPageHint,
  groupChaptersForPrep,
  isPreparableChapter,
  mergeChapterClassification,
  SECTION_KIND_OPTIONS,
} from './section-kind.ts';

function chapter(
  overrides: Partial<BookChapterSummary> &
    Pick<BookChapterSummary, 'id' | 'title'>,
): BookChapterSummary {
  const { id, title, ...rest } = overrides;
  return {
    id,
    bookId: 'book',
    chapterIndex: 0,
    title,
    level: 0,
    startPhysicalPage: 1,
    endPhysicalPage: 1,
    startPrintedPage: '1',
    endPrintedPage: '1',
    source: 'outline',
    confidence: 1,
    createdAt: '2026-12-17T00:00:00.000Z',
    sectionKind: 'content',
    kindSource: 'ai',
    kindConfidence: 0.9,
    kindDisagreement: false,
    prepEnabled: (rest.sectionKind ?? 'content') === 'content',
    prepStartPhysicalPage: 1,
    prepEndPhysicalPage: 1,
    ...rest,
  };
}

const part = chapter({
  id: 'part',
  title: '第一部分',
  chapterIndex: 0,
  level: 0,
  prepStartPhysicalPage: null,
  prepEndPhysicalPage: null,
});
const first = chapter({
  id: 'first',
  title: '第一章',
  chapterIndex: 1,
  level: 1,
  prepStartPhysicalPage: 1,
  prepEndPhysicalPage: 2,
});
const cover = chapter({
  id: 'cover',
  title: '封面',
  chapterIndex: 2,
  level: 0,
  sectionKind: 'front_matter',
  prepStartPhysicalPage: 1,
  prepEndPhysicalPage: 1,
});
const toc = chapter({
  id: 'toc',
  title: '目录',
  chapterIndex: 3,
  level: 0,
  sectionKind: 'toc',
  prepStartPhysicalPage: 3,
  prepEndPhysicalPage: 3,
});

it('labels parent chapters without own pages and computes hierarchy depth', () => {
  const chapters = [toc, first, part, cover];
  expect(chapterOwnPageLabel(part, chapters)).toBe('内容见下级章节');
  expect(chapterOwnPageLabel(first, chapters)).toBeNull();
  expect(chapterOwnPageLabel(toc, chapters)).toBeNull();
  expect(chapterHierarchyDepth(chapters, part)).toBe(0);
  expect(chapterHierarchyDepth(chapters, first)).toBe(1);
  expect(isPreparableChapter(part)).toBe(false);
  expect(isPreparableChapter(first)).toBe(true);
  expect(isPreparableChapter(cover)).toBe(false);
  expect(isPreparableChapter(toc)).toBe(false);
});

it('groups non-content chapters into the not-prepared group in chapter order', () => {
  const grouped = groupChaptersForPrep([toc, first, cover, part]);
  expect(grouped.content.map((item) => item.id)).toEqual(['part', 'first']);
  expect(grouped.notPrepared.map((item) => item.id)).toEqual(['cover', 'toc']);
});

it('merges chapter classification overrides and exposes the four labels', () => {
  expect(SECTION_KIND_OPTIONS.map((option) => option.label)).toEqual([
    '正文',
    '前置辅文',
    '后置辅文',
    '目录',
  ]);
  expect(
    mergeChapterClassification(cover, {
      sectionKind: 'content',
      kindSource: 'user',
      kindConfidence: 0.9,
      kindDisagreement: false,
      prepStartPhysicalPage: 1,
      prepEndPhysicalPage: 1,
    }),
  ).toMatchObject({ sectionKind: 'content', kindSource: 'user' });
  expect(mergeChapterClassification(cover, undefined)).toBe(cover);
});

it('formats compact page range and own-page hints for import wizard review', () => {
  const dividerParent = chapter({
    id: 'divider',
    title: '第一部分 认知革命',
    chapterIndex: 0,
    level: 0,
    startPhysicalPage: 4,
    endPhysicalPage: 20,
    sectionKind: 'front_matter',
    prepStartPhysicalPage: 4,
    prepEndPhysicalPage: 4,
  });
  const leafChapter = chapter({
    id: 'ch1',
    title: '第一章 人类',
    chapterIndex: 1,
    level: 1,
    startPhysicalPage: 5,
    endPhysicalPage: 20,
    prepStartPhysicalPage: 5,
    prepEndPhysicalPage: 20,
  });
  const emptyParent = chapter({
    id: 'part2',
    title: '第二部分 农业革命',
    chapterIndex: 2,
    level: 0,
    startPhysicalPage: 21,
    endPhysicalPage: 30,
    prepStartPhysicalPage: null,
    prepEndPhysicalPage: null,
  });
  const leafSingle = chapter({
    id: 'ch2',
    title: '第二章 农业',
    chapterIndex: 3,
    level: 1,
    startPhysicalPage: 21,
    endPhysicalPage: 21,
    prepStartPhysicalPage: 21,
    prepEndPhysicalPage: 21,
  });
  const excludedLeaf = chapter({
    id: 'excluded',
    title: '版权',
    chapterIndex: 4,
    level: 0,
    startPhysicalPage: 2,
    endPhysicalPage: 3,
    sectionKind: 'front_matter',
    prepStartPhysicalPage: null,
    prepEndPhysicalPage: null,
  });
  const list = [
    dividerParent,
    leafChapter,
    emptyParent,
    leafSingle,
    excludedLeaf,
  ];
  expect(formatChapterPageHint(dividerParent, list)).toBe(
    '第 4 页 · 独享 1 页',
  );
  expect(formatChapterPageHint(leafChapter, list)).toBe('第 5–20 页 · 16 页');
  expect(formatChapterPageHint(emptyParent, list)).toBe(
    '第 21 页 · 内容见下级章节',
  );
  expect(formatChapterPageHint(leafSingle, list)).toBe('第 21 页 · 1 页');
  expect(formatChapterPageHint(excludedLeaf, list)).toBe('第 2–3 页');
});
