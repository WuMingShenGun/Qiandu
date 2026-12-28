import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BookChapterSummary, QuizItemView } from '@qiandu/shared';
import { QuizConfigForm, selectableQuizChapters } from './QuizConfigForm.tsx';
import { QuizActiveCard } from './QuizActiveCard.tsx';
import { QuizVerdictCard } from './QuizVerdictCard.tsx';
const item = (overrides: Partial<QuizItemView> = {}) =>
  ({
    id: 'q',
    quizSessionId: 's',
    bookId: 'b',
    itemIndex: 1,
    lens: 'fallacy_trap',
    targetObjectIds: [],
    targetClusterIds: [],
    sourceNoteId: null,
    stem: { title: '题目', prompt: '论证', requiresStanceChoice: true },
    revealedKey: null,
    evidenceAnchors: [],
    userStance: null,
    answerText: null,
    feedbackMd: null,
    thought: null,
    groundedVerdict: 'strong',
    reasoningVerdict: 'coherent',
    matchedObjectIds: [],
    weakObjectIds: [],
    followupPrompt: null,
    jumpCards: [
      {
        id: 'j',
        marker: '原文',
        kind: 'book_chunk',
        bookId: 'b',
        bookTitle: '书',
        chapterId: null,
        chapterTitle: null,
        physicalPage: 12,
        printedPage: '12',
        excerpt: '原理段落',
        targetHashUrl: '#/books/b/read?page=12',
      },
    ],
    followupMessages: [],
    fsrsSyncedAt: null,
    savedNoteId: null,
    createdAt: '2026-01-01',
    answeredAt: '2026-01-01',
    ...overrides,
  }) as QuizItemView;
describe('quiz workshop components', () => {
  it('renders scopes and lenses with disabled-note guidance', () => {
    const html = renderToStaticMarkup(
      createElement(QuizConfigForm, {
        chapters: [],
        allowAiReadNotes: false,
        onCreate: () => {},
      }),
    );
    for (const text of [
      '已读章节（推荐 · 零后文剧透）',
      '自选章节',
      '全书已备章节',
      '专攻薄弱知识点与疑问批注',
      '伪命题排雷',
      '边界失效推演',
      '跨章机制搭桥',
      '具体情境诊断',
      '个人批注交锋',
      '核心骨架重构',
      '需在访问与隐私设置中开启允许 AI 参考笔记',
    ])
      expect(html).toContain(text);
    expect(html).toContain('disabled=');
  });
  it('shows stance controls only for fallacy trap', () => {
    const html = renderToStaticMarkup(
      createElement(QuizActiveCard, {
        item: item(),
        onSubmit: () => {},
        onCancel: () => {},
      }),
    );
    const normal = renderToStaticMarkup(
      createElement(QuizActiveCard, {
        item: item({ lens: 'case_diagnosis' }),
        onSubmit: () => {},
        onCancel: () => {},
      }),
    );
    expect(html).toContain('推论成立');
    expect(html).toContain('存在隐蔽漏洞');
    expect(normal).not.toContain('推论成立');
  });
  it('renders dual verdicts, source jump and synced lock', () => {
    const html = renderToStaticMarkup(
      createElement(QuizVerdictCard, {
        item: item({ fsrsSyncedAt: '2026-01-01' }),
        onFollowup: () => {},
        onSync: () => {},
        onSaveNote: () => {},
      }),
    );
    expect(html).toContain('原书原理锚定');
    expect(html).toContain('推演逻辑自洽');
    expect(html).toContain('第 12 页');
    expect(html).toContain('已同步至复习进度');
  });

  it('renders interactive saved-note link, live followup stream, and per-object sync checkboxes', () => {
    const savedHtml = renderToStaticMarkup(
      createElement(QuizVerdictCard, {
        item: item({
          savedNoteId: 'note-1',
          targetObjectIds: ['obj-1', 'obj-2'],
          weakObjectIds: ['obj-2'],
        }),
        followupBusy: true,
        followupFeedback: '正在展开追问回应',
        onFollowup: () => {},
        onCancelFollowup: () => {},
        onSync: () => {},
        onSaveNote: () => {},
      }),
    );
    expect(savedHtml).toContain('href="#/books/b/notes"');
    expect(savedHtml).toContain('查看已存笔记');
    expect(savedHtml).toContain('正在展开追问回应');
    expect(savedHtml).toContain('取消追问');
    expect(savedHtml).toContain('知识点 1');
    expect(savedHtml).toContain('知识点 2（薄弱）');
  });

  it('excludes 0-own-page parent containers and non-content chapters from quiz selection', () => {
    const baseChapter = (
      overrides: Partial<BookChapterSummary> &
        Pick<BookChapterSummary, 'id' | 'title'>,
    ): BookChapterSummary => ({
      bookId: 'b',
      chapterIndex: 0,
      level: 1,
      startPhysicalPage: 1,
      endPhysicalPage: 5,
      startPrintedPage: '1',
      endPrintedPage: '5',
      source: 'outline',
      confidence: 0.95,
      createdAt: '2026-01-01T00:00:00.000Z',
      sectionKind: 'content',
      kindSource: 'ai',
      kindConfidence: 0.9,
      kindDisagreement: false,
      prepEnabled: true,
      prepStartPhysicalPage: 1,
      prepEndPhysicalPage: 5,
      ...overrides,
    });
    const selectable = selectableQuizChapters([
      baseChapter({ id: 'cover', title: '封面', sectionKind: 'front_matter' }),
      baseChapter({
        id: 'container',
        title: '第一章 你不等于你的大脑',
        prepStartPhysicalPage: null,
        prepEndPhysicalPage: null,
      }),
      baseChapter({
        id: 'sub1',
        title: '开悟的最大障碍',
        level: 2,
        prepStartPhysicalPage: 1,
        prepEndPhysicalPage: 3,
      }),
      baseChapter({
        id: 'sub2',
        title: '从你的大脑中解放出来',
        level: 2,
        prepStartPhysicalPage: 4,
        prepEndPhysicalPage: 5,
      }),
      baseChapter({ id: 'after', title: '致谢', sectionKind: 'back_matter' }),
    ]);
    expect(selectable.map((chapter) => chapter.id)).toEqual(['sub1', 'sub2']);
  });
});
