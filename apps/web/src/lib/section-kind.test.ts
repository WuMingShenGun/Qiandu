import { expect, it } from 'vitest';
import type { BookChapterSummary } from '@qiandu/shared';
import {
  chapterHierarchyDepth,
  chapterOwnPageLabel,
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
