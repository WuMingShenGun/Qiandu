import type { BookChapterSummary } from '@qiandu/shared';
import { expect, it } from 'vitest';
import { resumeBanner } from './useCognitiveSession.ts';

const chapters: BookChapterSummary[] = [
  {
    id: 'intro',
    bookId: 'book',
    chapterIndex: 0,
    title: '导论',
    level: 1,
    startPhysicalPage: 1,
    endPhysicalPage: 5,
    startPrintedPage: '1',
    endPrintedPage: '5',
    source: 'outline',
    confidence: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    sectionKind: 'content',
    kindSource: 'rule',
    kindConfidence: 0.5,
    kindDisagreement: false,
    prepEnabled: true,
    prepStartPhysicalPage: 1,
    prepEndPhysicalPage: 5,
  },
];
const start = {
  currentChapterId: 'intro',
  currentPhysicalPage: 1,
  scrollRatio: 0,
  lastStage: 'reading',
};

it('distinguishes a fresh start from reading progress without an active session', () => {
  expect(resumeBanner(start, chapters, null)).toBe('');
  expect(
    resumeBanner(
      { ...start, currentChapterId: null, currentPhysicalPage: 3 },
      chapters,
      null,
    ),
  ).toBe('上次停在：导论 · 阅读中');
  expect(
    resumeBanner({ ...start, lastStage: 'post_reading' }, chapters, null),
  ).toBe('上次停在：导论 · 读后');
});

it('only uses an active stage for the saved chapter', () => {
  const session = { chapterId: 'intro', stage: 'pre_reading' };
  expect(resumeBanner(start, chapters, session)).toBe('上次停在：导论 · 读前');
  expect(
    resumeBanner({ ...start, lastStage: 'checkpoint' }, chapters, {
      ...session,
      chapterId: 'next',
    }),
  ).toBe('上次停在：导论 · 检查点');
});
