import type { BookChapterSummary } from '@qiandu/shared';
import { expect, it } from 'vitest';
import { resumeBanner, shouldWriteProgress } from './useCognitiveSession.ts';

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
  ).toBe('上次停在：导论 · 回顾');
});

it('suspends position progress only while inspecting and always allows zoom', () => {
  for (const field of [
    'currentChapterId',
    'currentPhysicalPage',
    'scrollRatio',
    'visiblePageRanges',
    'currentUnitId',
    'lastStage',
  ] as const) {
    expect(shouldWriteProgress({ inspecting: true, field })).toBe(false);
    expect(shouldWriteProgress({ inspecting: false, field })).toBe(true);
  }
  expect(shouldWriteProgress({ inspecting: true, field: 'zoom' })).toBe(true);
  expect(shouldWriteProgress({ inspecting: false, field: 'zoom' })).toBe(true);
});
