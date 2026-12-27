import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { BookChapterSummary } from '@qiandu/shared';
import { ImportMetadataSteps } from './ImportMetadataSteps.tsx';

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
    prepEnabled: true,
    prepStartPhysicalPage: 1,
    prepEndPhysicalPage: 1,
    ...rest,
  };
}

it('lists indented chapter classifications with disagreement highlight and no per-row confirmation', () => {
  const chapters = [
    chapter({
      id: 'appendix',
      title: '附录',
      chapterIndex: 3,
      startPhysicalPage: 12,
      endPhysicalPage: 15,
      prepStartPhysicalPage: 12,
      prepEndPhysicalPage: 15,
      sectionKind: 'back_matter',
      kindDisagreement: true,
    }),
    chapter({
      id: 'part',
      title: '第一部分',
      chapterIndex: 0,
      level: 0,
      startPhysicalPage: 4,
      endPhysicalPage: 11,
      sectionKind: 'front_matter',
      prepStartPhysicalPage: 4,
      prepEndPhysicalPage: 4,
    }),
    chapter({
      id: 'first',
      title: '第一章',
      chapterIndex: 1,
      level: 1,
      startPhysicalPage: 5,
      endPhysicalPage: 8,
      prepStartPhysicalPage: 5,
      prepEndPhysicalPage: 8,
    }),
    chapter({
      id: 'second',
      title: '第二章',
      chapterIndex: 2,
      level: 1,
      startPhysicalPage: 9,
      endPhysicalPage: 11,
      prepStartPhysicalPage: 9,
      prepEndPhysicalPage: 11,
    }),
  ];
  const html = renderToStaticMarkup(
    createElement(ImportMetadataSteps, {
      step: 'reading_goal',
      readingMode: 'cognitive',
      completed: false,
      book: null,
      chapters,
      inferredSubGenre: null,
      inferenceStatus: 'unavailable',
      explicitGenre: false,
      subGenre: 'undecided',
      readingGoal: '',
      busy: false,
      onSubGenreChange: () => undefined,
      onConfirmSubGenre: () => undefined,
      onSkipSubGenre: () => undefined,
      onReadingGoalChange: () => undefined,
      onChapterSectionKindChange: () => undefined,
      onFinishImport: () => undefined,
      onReset: () => undefined,
    }),
  );
  expect(html).toContain('确认章节归类');
  expect(html).toContain('不需要逐项确认');
  expect(html).toContain('aria-label="章节归类确认"');
  expect(html.indexOf('第一部分')).toBeLessThan(html.indexOf('第一章'));
  expect(html.indexOf('第一章')).toBeLessThan(html.indexOf('第二章'));
  expect(html).toMatch(
    /data-chapter-id="part"[^>]*data-disagreement="false"[^>]*data-depth="0"/,
  );
  expect(html).toMatch(
    /data-chapter-id="first"[^>]*data-disagreement="false"[^>]*data-depth="1"/,
  );
  expect(html).toMatch(/data-chapter-id="first"[\s\S]*?padding-left:14px/);
  expect(html).toContain('第 4 页 · 独享 1 页');
  expect(html).toContain('第 5–8 页 · 4 页');
  expect(html).toContain('第 12–15 页 · 4 页');
  expect(html.match(/AI 与规则判断不同/g)).toHaveLength(1);
  expect(html).toMatch(
    /data-chapter-id="appendix"[^>]*data-disagreement="true"[\s\S]*?AI 与规则判断不同/,
  );
  expect(html).toContain('aria-label="章节归类：附录"');
  for (const label of ['正文', '前置辅文', '后置辅文', '目录'])
    expect(html).toContain(`>${label}</option>`);
  expect(html).not.toContain('type="checkbox"');
  expect(html).toContain('完成导入');
});
