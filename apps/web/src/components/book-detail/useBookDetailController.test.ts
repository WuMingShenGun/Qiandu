import { expect, it } from 'vitest';
import {
  resolveBookDetailState,
  resolveQuietReadingNote,
  isCurrentChapterRefresh,
  type BookDetailState,
} from './useBookDetailController.ts';

it('rejects chapter detail refreshes from aborted, previous, or different-book requests', () => {
  const currentSignal = new AbortController().signal;
  expect(
    isCurrentChapterRefresh({
      bookId: 'book-a',
      activeBookId: 'book-a',
      requestSequence: 3,
      activeSequence: 3,
      signal: currentSignal,
    }),
  ).toBe(true);
  expect(
    isCurrentChapterRefresh({
      bookId: 'book-a',
      activeBookId: 'book-a',
      requestSequence: 2,
      activeSequence: 3,
      signal: currentSignal,
    }),
  ).toBe(false);
  expect(
    isCurrentChapterRefresh({
      bookId: 'book-a',
      activeBookId: 'book-b',
      requestSequence: 3,
      activeSequence: 3,
      signal: currentSignal,
    }),
  ).toBe(false);
  const controller = new AbortController();
  controller.abort();
  expect(
    isCurrentChapterRefresh({
      bookId: 'book-a',
      activeBookId: 'book-a',
      requestSequence: 3,
      activeSequence: 3,
      signal: controller.signal,
    }),
  ).toBe(false);
});

it.each([
  [
    true,
    true,
    '全局 AI 总开关与本书原文外发授权均已关闭，当前保持安静本地阅读模式，阅读、缩放、目录与离线缓存正常可用。',
  ],
  [
    true,
    false,
    '全局 AI 总开关已关闭，当前为安静阅读模式，阅读工作台、缩放、目录与本地离线缓存不受影响。',
  ],
  [
    false,
    true,
    '本书已禁止原文外发，保持纯本地安静阅读，所有阅读工作台与离线只读缓存功能完整可用。',
  ],
  [false, false, null],
])(
  'selects the quiet reading note when AI off is %s and outbound disabled is %s',
  (aiOff, outboundDisabled, expected) => {
    expect(resolveQuietReadingNote(aiOff, outboundDisabled)).toBe(expected);
  },
);

it('shows loading for a different book while retaining cached details for the current book', () => {
  const cached: BookDetailState = {
    status: 'offline',
    offline: true,
    book: {
      id: 'cached-book',
      title: '合成书',
      readingMode: 'cognitive',
      pageCount: 12,
      allowOutboundContent: false,
      updatedAt: '2026-01-01T00:00:00Z',
    },
  };
  expect(resolveBookDetailState(cached, 'next-book')).toEqual({
    status: 'loading',
  });
  expect(resolveBookDetailState(cached, 'cached-book')).toBe(cached);
});
