import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { BookChapterSummary, BookPrepResponse } from '@qiandu/shared';
import { PrepChapterListSection } from './PrepChapterListSection.tsx';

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

const chapters = [
  chapter({
    id: 'cover',
    title: '封面',
    chapterIndex: 0,
    sectionKind: 'front_matter',
    kindSource: 'rule',
  }),
  chapter({
    id: 'part',
    title: '第一部分',
    chapterIndex: 1,
    level: 0,
    prepStartPhysicalPage: null,
    prepEndPhysicalPage: null,
  }),
  chapter({ id: 'first', title: '第一章', chapterIndex: 2, level: 1 }),
  chapter({ id: 'second', title: '第二章', chapterIndex: 3, level: 1 }),
  chapter({
    id: 'toc',
    title: '目录',
    chapterIndex: 4,
    sectionKind: 'toc',
    kindSource: 'user',
  }),
];

function render(pending = false) {
  return renderToStaticMarkup(
    createElement(PrepChapterListSection, {
      bookId: 'book',
      chapters,
      prep: null,
      kindOverrides: new Map(),
      blocked: 'book_not_authorized',
      disabled: true,
      pending,
      onChapterSectionKindChange: () => undefined,
      onRerun: () => undefined,
      onJump: () => undefined,
    }),
  );
}

it('offers chapter rerun controls when prep details are available', () => {
  const prep: BookPrepResponse = {
    bookId: 'book',
    prepStatus: 'completed',
    prepStrategy: 'progressive',
    prepDenominatorLocked: false,
    activeL2Denominator: 1,
    sourceLanguage: 'en',
    qaLanguage: 'zh',
    latestPrepJob: null,
    chapters: [
      {
        chapterId: 'first',
        chapterIndex: 2,
        title: '第一章',
        sectionKind: 'content',
        kindSource: 'ai',
        kindConfidence: 0.9,
        kindDisagreement: false,
        prepEnabled: true,
        prepStartPhysicalPage: 1,
        prepEndPhysicalPage: 1,
        preparedAt: '2026-12-17T00:00:00.000Z',
        qaLanguageUsed: 'zh',
        orphanedObjectCount: 0,
        staleClusterCount: 0,
        evaluatedObjectCount: 1,
        orphanedObjects: [],
        prepMode: 'full',
        chapterPrepState: {
          status: 'ready',
          totalClusters: 1,
          usableClusters: 1,
          errorCode: null,
        },
        unitCount: 1,
        objectCount: 1,
        clusterCount: 1,
        questionCount: 5,
      },
    ],
  };
  const html = renderToStaticMarkup(
    createElement(PrepChapterListSection, {
      bookId: 'book',
      chapters,
      prep,
      kindOverrides: new Map(),
      blocked: null,
      disabled: false,
      pending: false,
      onChapterSectionKindChange: () => undefined,
      onRerun: () => undefined,
      onJump: () => undefined,
    }),
  );
  expect(html).toContain('重跑备课');
  expect(html).toContain('已备课');
});

it('shows classifications for content chapters, labels parents without own pages, and folds non-content chapters into a not-prepared group', () => {
  const html = render();
  const detailsIndex = html.indexOf('<details');
  expect(detailsIndex).toBeGreaterThan(0);
  const main = html.slice(0, detailsIndex);
  const notPrepared = html.slice(detailsIndex);
  expect(main).toContain('aria-label="正文章节"');
  expect(main).toContain('第一部分');
  expect(main).toContain('内容见下级章节');
  expect(main).not.toContain('aria-label="纳入备课：第一部分"');
  expect(main).not.toContain('未纳入备课');
  expect(main).toContain('第一章');
  expect(main).toContain('第二章');
  expect(main.match(/padding-left:14px/g) ?? []).toHaveLength(2);
  expect(main).not.toContain('封面');
  expect(main).not.toContain('不备课');
  expect(main).toContain('aria-label="章节归类：第一章"');
  expect(notPrepared).toMatch(/<details[^>]*>/);
  expect(notPrepared).not.toMatch(/<details[^>]*open/);
  expect(notPrepared).toContain('不备课（2 章）');
  expect(notPrepared).toContain('封面');
  expect(notPrepared).toContain('目录');
  expect(notPrepared).toContain('aria-label="章节归类：封面"');
  expect(notPrepared).toContain('aria-label="章节归类：目录"');
  expect(main).toContain('AI 复核');
  expect(notPrepared).toContain('规则识别');
  expect(notPrepared).toContain('手动修改');
  expect(html).not.toMatch(/<select[^>]* disabled=/);
  expect(render(true).match(/<select[^>]* disabled=/g) ?? []).toHaveLength(5);
});

it('renders prepEnabled checkboxes with aria-labels and labels unchecked chapters as 未纳入备课', () => {
  const mixed = chapters.map((ch) =>
    ch.id === 'second' ? { ...ch, prepEnabled: false } : ch,
  );
  const html = renderToStaticMarkup(
    createElement(PrepChapterListSection, {
      bookId: 'book',
      chapters: mixed,
      prep: null,
      kindOverrides: new Map(),
      blocked: null,
      disabled: false,
      pending: false,
      onChapterSectionKindChange: () => undefined,
      onChapterPrepEnabledChange: () => undefined,
      onRerun: () => undefined,
      onJump: () => undefined,
    }),
  );
  expect(html).toContain('aria-label="纳入备课：第一章"');
  expect(html).toContain('aria-label="纳入备课：第二章"');
  expect(html).toContain('data-prep-enabled="true"');
  expect(html).toContain('data-prep-enabled="false"');
  expect(html).toContain('未纳入备课');
  expect(html).not.toContain('论点');

  const disabledHtml = renderToStaticMarkup(
    createElement(PrepChapterListSection, {
      bookId: 'book',
      chapters: mixed,
      prep: null,
      kindOverrides: new Map(),
      blocked: null,
      disabled: false,
      pending: true,
      onChapterSectionKindChange: () => undefined,
      onChapterPrepEnabledChange: () => undefined,
      onRerun: () => undefined,
      onJump: () => undefined,
    }),
  );
  expect(
    disabledHtml.match(/<input[^>]*type="checkbox"[^>]*disabled=""/g) ?? [],
  ).toHaveLength(2);
});

it('shows friendly Chinese copy and collapsible technical details for unknown chapter prep errors', () => {
  const prep: BookPrepResponse = {
    bookId: 'book',
    prepStatus: 'failed',
    prepStrategy: 'progressive',
    prepDenominatorLocked: false,
    activeL2Denominator: 0,
    sourceLanguage: 'en',
    qaLanguage: 'zh',
    latestPrepJob: null,
    chapters: [
      {
        chapterId: 'first',
        chapterIndex: 2,
        title: '第一章',
        sectionKind: 'content',
        kindSource: 'ai',
        kindConfidence: 0.9,
        kindDisagreement: false,
        prepEnabled: true,
        prepStartPhysicalPage: 1,
        prepEndPhysicalPage: 1,
        preparedAt: null,
        qaLanguageUsed: null,
        orphanedObjectCount: 0,
        staleClusterCount: 0,
        evaluatedObjectCount: 0,
        orphanedObjects: [],
        prepMode: 'full',
        chapterPrepState: {
          status: 'failed',
          totalClusters: 0,
          usableClusters: 0,
          errorCode: 'WEIRD_UPSTREAM_ERR',
        },
        unitCount: 0,
        objectCount: 0,
        clusterCount: 0,
        questionCount: 0,
      },
    ],
  };
  const html = renderToStaticMarkup(
    createElement(PrepChapterListSection, {
      bookId: 'book',
      chapters,
      prep,
      kindOverrides: new Map(),
      blocked: null,
      disabled: false,
      pending: false,
      onChapterSectionKindChange: () => undefined,
      onRerun: () => undefined,
      onJump: () => undefined,
    }),
  );
  expect(html).toContain('备课失败，可重试');
  expect(html).toContain('<summary');
  expect(html).toContain('查看技术详情');
  expect(html).toContain('<code class="text-[11px]">WEIRD_UPSTREAM_ERR</code>');
});

it('does not add orphan left indentation when all part dividers are moved to not-prepared', () => {
  const withoutVisiblePart = chapters.map((ch) =>
    ch.id === 'part' ? { ...ch, sectionKind: 'front_matter' as const } : ch,
  );
  const html = renderToStaticMarkup(
    createElement(PrepChapterListSection, {
      bookId: 'book',
      chapters: withoutVisiblePart,
      prep: null,
      kindOverrides: new Map(),
      blocked: null,
      disabled: false,
      pending: false,
      onChapterSectionKindChange: () => undefined,
      onRerun: () => undefined,
      onJump: () => undefined,
    }),
  );
  const detailsIndex = html.indexOf('<details');
  expect(detailsIndex).toBeGreaterThan(0);
  const main = html.slice(0, detailsIndex);
  const notPrepared = html.slice(detailsIndex);
  expect(main).toContain('第一章');
  expect(main).toContain('第二章');
  expect(main).not.toContain('padding-left:14px');
  expect(notPrepared).toContain('第一部分');
});
