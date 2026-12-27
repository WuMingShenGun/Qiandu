import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BookChapterSummary, BookTakeawaysResponse } from '@qiandu/shared';
import {
  BookTakeawaysView,
  resolveTakeawayJumpUrl,
} from './BookTakeawaysSection.tsx';

const timestamp = '2026-12-27T08:00:00.000Z';
const chapters: readonly BookChapterSummary[] = [
  {
    id: 'ch-1',
    bookId: 'book-1',
    chapterIndex: 0,
    title: '第一章 机制',
    level: 1,
    startPhysicalPage: 4,
    endPhysicalPage: 10,
    startPrintedPage: '1',
    endPrintedPage: '7',
    source: 'outline',
    confidence: 1,
    createdAt: timestamp,
    sectionKind: 'content',
    kindSource: 'rule',
    kindConfidence: 1,
    kindDisagreement: false,
    prepEnabled: true,
    prepStartPhysicalPage: null,
    prepEndPhysicalPage: null,
  },
];

const populatedData: BookTakeawaysResponse = {
  bookId: 'book-1',
  countsByKind: {
    if_then: 1,
    belief_reversal: 1,
    synthesis: 0,
    insight: 1,
  },
  items: [
    {
      id: 'ev-1',
      schemaVer: 1,
      kind: 'if_then',
      title: '行动意图',
      body: '如果读完一章，我就写三条总结。',
      chapterTitle: '第一章 机制',
      createdAt: '2026-12-27T09:00:00.000Z',
      source: {
        chapterId: 'ch-1',
        objectIds: ['obj-1'],
        noteId: null,
        anchorPage: null,
      },
    },
    {
      id: 'ev-2',
      schemaVer: 1,
      kind: 'belief_reversal',
      title: '认知反转',
      body: '原本以为划重点最有效，实际闭卷提取更好。',
      chapterTitle: '第一章 机制',
      createdAt: '2026-12-27T08:30:00.000Z',
      source: {
        chapterId: 'ch-1',
        objectIds: ['obj-2'],
        noteId: null,
        anchorPage: null,
      },
    },
    {
      id: 'insight:note-1',
      schemaVer: 1,
      kind: 'insight',
      title: '体悟卡片',
      body: '阅读需要留白与停顿。',
      chapterTitle: '第一章 机制',
      createdAt: '2026-12-27T08:00:00.000Z',
      source: {
        chapterId: 'ch-1',
        objectIds: [],
        noteId: 'note-1',
        anchorPage: 7,
      },
    },
  ],
};

describe('BookTakeawaysSection', () => {
  it('resolves jump URL from anchorPage with noteId, or falls back to chapter startPhysicalPage', () => {
    const chapterPageById = new Map(
      chapters.map((ch) => [ch.id, ch.startPhysicalPage]),
    );
    expect(
      resolveTakeawayJumpUrl(
        'book-1',
        populatedData.items[2]!.source,
        chapterPageById,
      ),
    ).toBe('#/books/book-1/read?page=7&noteId=note-1');
    expect(
      resolveTakeawayJumpUrl(
        'book-1',
        populatedData.items[0]!.source,
        chapterPageById,
      ),
    ).toBe('#/books/book-1/read?page=4');
    expect(
      resolveTakeawayJumpUrl(
        'book-1',
        { chapterId: null, objectIds: [], noteId: null, anchorPage: null },
        chapterPageById,
      ),
    ).toBeNull();
  });

  it('renders grouped takeaways with non-empty group headers, hides empty groups, and includes source jump links', () => {
    const html = renderToStaticMarkup(
      createElement(BookTakeawaysView, {
        bookId: 'book-1',
        chapters,
        isOffline: false,
        status: 'ready',
        data: populatedData,
        error: null,
        activeKind: 'all',
        onSelectKind: () => undefined,
      }),
    );
    expect(html).toContain('我的本书收获清单');
    expect(html).toContain('行动意图（if-then）');
    expect(html).toContain('认知反转');
    expect(html).toContain('体悟卡片');
    // Empty synthesis subgroup header should be hidden when showing grouped "all" view.
    expect(html).not.toContain('data-takeaway-group="synthesis"');
    expect(html).toContain('data-takeaway-group="if_then"');
    expect(html).toContain('data-takeaway-group="belief_reversal"');
    expect(html).toContain('data-takeaway-group="insight"');
    expect(html).toContain('如果读完一章，我就写三条总结。');
    expect(html).toContain('原本以为划重点最有效，实际闭卷提取更好。');
    expect(html).toContain('阅读需要留白与停顿。');
    expect(html).toContain('href="#/books/book-1/read?page=4"');
    expect(html).toContain(
      'href="#/books/book-1/read?page=7&amp;noteId=note-1"',
    );
  });

  it('shows calm empty state when there are no takeaways', () => {
    const html = renderToStaticMarkup(
      createElement(BookTakeawaysView, {
        bookId: 'book-1',
        chapters,
        isOffline: false,
        status: 'ready',
        data: {
          bookId: 'book-1',
          items: [],
          countsByKind: {
            if_then: 0,
            belief_reversal: 0,
            synthesis: 0,
            insight: 0,
          },
        },
        error: null,
        activeKind: 'all',
        onSelectKind: () => undefined,
      }),
    );
    expect(html).toContain(
      '完成章节读后回顾或记录体悟卡后，你的个人收获会汇聚在这里',
    );
  });

  it('shows offline notice without crashing when offline', () => {
    const html = renderToStaticMarkup(
      createElement(BookTakeawaysView, {
        bookId: 'book-1',
        chapters,
        isOffline: true,
        status: 'offline',
        data: null,
        error: null,
        activeKind: 'all',
        onSelectKind: () => undefined,
      }),
    );
    expect(html).toContain('连接服务后可查看收获清单');
  });

  it('renders localized error message when loading fails', () => {
    const html = renderToStaticMarkup(
      createElement(BookTakeawaysView, {
        bookId: 'book-1',
        chapters,
        isOffline: false,
        status: 'error',
        data: null,
        error: '服务暂时出了问题，请稍后重试',
        activeKind: 'all',
        onSelectKind: () => undefined,
      }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('服务暂时出了问题，请稍后重试');
  });
});
