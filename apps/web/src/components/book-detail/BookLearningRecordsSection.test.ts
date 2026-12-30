import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { BookLearningRecordsResponse } from '@qiandu/shared';
import {
  BookLearningRecordsBody,
  hasLearningRecords,
} from './BookLearningRecordsSection.tsx';

function records(
  archivedCheckpoints: BookLearningRecordsResponse['archivedCheckpoints'],
): BookLearningRecordsResponse {
  return {
    bookId: 'book-legacy',
    archivedCheckpoints,
    sessions: [],
    weakPoints: [],
    explanations: [],
    implementationIntentions: [],
    summary: {
      totalSessions: 0,
      totalEvents: 0,
      evaluatedCount: 0,
      weakCount: 0,
      orphanedCount: 0,
    },
  };
}

const archivedThread: BookLearningRecordsResponse['archivedCheckpoints'][number] =
  {
    threadId: 'legacy-thread-1',
    chapterId: 'ch-1',
    chapterTitle: '第一章 记忆机制',
    questionId: 'q-legacy',
    questionStem: '如何巩固记忆？',
    title: '旧版回顾 · 第一次',
    seq: 1,
    isConfirmed: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    messages: [
      {
        messageId: 'm-1',
        seq: 1,
        role: 'user',
        intent: 'answer',
        content: '主动练习能巩固记忆。',
        thought: null,
        evidenceAnchors: [],
        createdAt: '2026-12-01T00:00:01.000Z',
      },
      {
        messageId: 'm-2',
        seq: 2,
        role: 'assistant',
        intent: 'grade_feedback',
        content: '说清了核心机制。',
        thought: '对照原文逐点核对。',
        evidenceAnchors: [],
        createdAt: '2026-12-01T00:00:02.000Z',
      },
    ],
  };

it('shows archived legacy checkpoint threads read-only when only archived history exists', () => {
  const onlyArchived = records([archivedThread]);
  expect(hasLearningRecords(onlyArchived)).toBe(true);
  const html = renderToStaticMarkup(
    createElement(BookLearningRecordsBody, {
      records: onlyArchived,
      link: (chapterId, title) =>
        createElement(
          'a',
          {
            href: `#/books/book-legacy/read?page=${chapterId === 'ch-1' ? 2 : 1}`,
          },
          title ?? '原文',
        ),
    }),
  );
  expect(html).not.toContain('暂无学习记录');
  expect(html).toContain('历史问答归档（只读）');
  expect(html).toContain('data-archived-checkpoints="true"');
  expect(html).toContain('<details');
  expect(html).toContain('旧版回顾 · 第一次');
  expect(html).toContain('如何巩固记忆？');
  expect(html).toContain('第一章 记忆机制');
  expect(html).toContain('href="#/books/book-legacy/read?page=2"');
  expect(html).toContain('主动练习能巩固记忆。');
  expect(html).toContain('说清了核心机制。');
  expect(html).toContain('思路：对照原文逐点核对。');
  expect(html.indexOf('data-archived-message-seq="1"')).toBeLessThan(
    html.indexOf('data-archived-message-seq="2"'),
  );
  expect(html).not.toMatch(/<(?:input|textarea|select|button)\b/);
});

it('renders the missing stems fallback for archived legacy checkpoint threads', () => {
  const html = renderToStaticMarkup(
    createElement(BookLearningRecordsBody, {
      records: records([
        {
          ...archivedThread,
          threadId: 'legacy-thread-missing-stem',
          questionStem: null,
        },
      ]),
      link: () => null,
    }),
  );
  expect(html).toContain('原题：题干未保留');
  expect(html).toContain('legacy-thread-missing-stem');
});

it('keeps the empty learning-records message when neither history nor archive exists', () => {
  const empty = records([]);
  expect(hasLearningRecords(empty)).toBe(false);
  const html = renderToStaticMarkup(
    createElement(BookLearningRecordsBody, {
      records: empty,
      link: () => null,
    }),
  );
  expect(html).toContain('暂无学习记录');
  expect(html).not.toContain('历史问答归档');
});
