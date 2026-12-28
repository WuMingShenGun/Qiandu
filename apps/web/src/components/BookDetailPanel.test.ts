import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { BookChapterSummary, BookSummary } from '@qiandu/shared';
import { BookDetailPanel, BookDetailView } from './BookDetailPanel.tsx';

function renderDetail(
  detail: Parameters<typeof BookDetailView>[0]['detail'],
  isOffline = false,
) {
  return renderToStaticMarkup(
    createElement(BookDetailView, { bookId: 'book', isOffline, detail }),
  );
}

it('shows a load error as an alert with a link back to the bookshelf', () => {
  const html = renderDetail({ status: 'error', message: '无法加载书籍详情。' });
  expect(html).toContain('role="alert"');
  expect(html).toContain('无法加载书籍详情。');
  expect(html).toMatch(/<a href="#\/"[^>]*>.*返回书架<\/a>/);
});

const timestamp = '2026-01-01T00:00:00Z';
const book: BookSummary = {
  id: 'book',
  fileHash: 'book-hash',
  title: '合成书',
  originalFilename: 'example.pdf',
  fileSizeBytes: 1024,
  originalPdfPath: 'example.pdf',
  fileFormat: 'pdf',
  preferredRenderMode: 'auto',
  readingMode: 'cognitive',
  prepStrategy: 'progressive',
  cognitiveArchetype: 'system_tech',
  archetypeConfirmed: false,
  subGenre: 'undecided',
  allowOutboundContent: true,
  readingGoal: '回顾第一章',
  pageCount: 16,
  pageOffset: null,
  cropMargins: null,
  importStatus: 'readable',
  deletedAt: null,
  purgeAfter: null,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const chapter: BookChapterSummary = {
  id: 'chapter',
  bookId: book.id,
  chapterIndex: 0,
  title: '第一章',
  level: 1,
  startPhysicalPage: 2,
  endPhysicalPage: 6,
  startPrintedPage: '1',
  endPrintedPage: '5',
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
};

const noop = () => undefined;
function readyDetail(
  readingMode: BookSummary['readingMode'],
  overrides: Partial<BookSummary> = {},
) {
  return {
    status: 'loaded',
    state: {
      status: 'ready',
      book: { ...book, readingMode, ...overrides },
      chapters: [chapter],
      chapterMaintenance: {
        hasActiveJob: false,
        hasExistingPrep: false,
        hasRealLearningHistory: false,
        chapters: [],
      },
      capabilities: null,
      offline: false,
    },
    revision: 0,
    redetect: {
      pending: false,
      notice: null,
      error: null,
      needsClearPrep: false,
      needsClearLearningHistory: false,
      run: noop,
    },
    handlePrepareChapter: noop,
    onReadingSettingsChanged: noop,
    onChaptersUpdated: noop,
  } as const;
}

it('shows cognitive preparation after the full-book goal in cognitive mode', () => {
  const html = renderDetail(readyDetail('cognitive'));
  expect(html).toMatch(/全书目标.*认知备课/);
  expect(html).not.toContain('点击章节直达对应页码');
});

it('shows the structure and chapter links in reflective mode without prep strategy controls', () => {
  const html = renderDetail(readyDetail('reflective'));
  expect(html).toMatch(/全书结构.*目录与章节.*第一章.*p\.1–5/);
  expect(html).toContain('重新识别章节');
  expect(html).not.toContain('认知备课');
  expect(html).not.toContain('备课策略');
});

const offlineDetail = {
  ...readyDetail('reflective'),
  state: {
    status: 'offline',
    offline: true,
    book: {
      id: book.id,
      title: book.title,
      readingMode: 'reflective',
      pageCount: book.pageCount,
      allowOutboundContent: false,
      updatedAt: timestamp,
    },
  },
} as const;

it('shows the cached book with an offline badge and a reading link', () => {
  const html = renderDetail(offlineDetail, true);
  expect(html).toContain('离线只读缓存');
  expect(html).toContain('进入阅读工作台');
  expect(html).not.toContain('打开原版 PDF');
  expect(html).not.toContain('/v1/books/book/pdf');
});

it('shows cognitive archetype auto-detected or confirmed state only in cognitive mode and disables editing offline', () => {
  const unconfirmed = renderDetail(
    readyDetail('cognitive', {
      cognitiveArchetype: 'system_tech',
      archetypeConfirmed: false,
    }),
  );
  expect(unconfirmed).toContain('体裁：系统技术（自动识别，点此修改）');

  const confirmed = renderDetail(
    readyDetail('cognitive', {
      cognitiveArchetype: 'methodology',
      archetypeConfirmed: true,
    }),
  );
  expect(confirmed).toContain('体裁：方法实践（点此修改）');
  expect(confirmed).not.toContain('自动识别');

  const reflective = renderDetail(readyDetail('reflective'));
  expect(reflective).not.toContain('体裁：');
  expect(reflective).not.toContain('自动识别');

  const offlineCognitive = renderDetail(
    {
      ...readyDetail('cognitive'),
      state: {
        status: 'offline',
        offline: true,
        book: {
          id: book.id,
          title: book.title,
          readingMode: 'cognitive',
          cognitiveArchetype: 'argument_history',
          archetypeConfirmed: true,
          pageCount: book.pageCount,
          allowOutboundContent: false,
          updatedAt: timestamp,
        },
      },
    },
    true,
  );
  expect(offlineCognitive).toContain('体裁：论证历史');
  expect(offlineCognitive).not.toContain('点此修改');
});

it('shows a permanent full-book goal row in both modes and keeps it read-only offline', () => {
  for (const readingMode of ['cognitive', 'reflective'] as const) {
    const html = renderDetail(readyDetail(readingMode, { readingGoal: null }));
    expect(html).toContain('全书目标');
    expect(html).toContain('尚未设置');
    expect(html).toContain('编辑全书目标');
  }

  const offlineHtml = renderDetail(
    {
      ...readyDetail('reflective'),
      state: {
        status: 'offline',
        offline: true,
        book: {
          id: book.id,
          title: book.title,
          readingMode: 'reflective',
          readingGoal: '离线目标',
          pageCount: book.pageCount,
          allowOutboundContent: false,
          updatedAt: timestamp,
        },
      },
    },
    true,
  );
  expect(offlineHtml).toContain('全书目标');
  expect(offlineHtml).toContain('离线目标');
  expect(offlineHtml).not.toContain('编辑全书目标');
});

it('shows the loading state before details are available', () => {
  const html = renderToStaticMarkup(
    createElement(BookDetailPanel, { bookId: book.id }),
  );
  expect(html).toContain('正在加载书籍详情…');
});

it('hides the open original PDF button for EPUB books while keeping core reader entries', () => {
  const html = renderDetail(
    readyDetail('cognitive', {
      fileFormat: 'epub',
      preferredRenderMode: 'reflow',
      originalFilename: 'demo.epub',
      originalPdfPath: 'books/book/original.epub',
    }),
  );
  expect(html).toContain('进入阅读工作台');
  expect(html).toContain('我的笔记');
  expect(html).toContain('深度测验工坊');
  expect(html).not.toContain('打开原版 PDF');
  expect(html).not.toContain('/v1/books/book/pdf');
});
