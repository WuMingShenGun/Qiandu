import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { JumpCard } from '@qiandu/shared';
import { expect, it } from 'vitest';
import {
  DialogueAssistantBubble,
  DialogueExecutionFooter,
  DialogueUserBubble,
} from './DialogueBubblePrimitives.tsx';
import { DialogueInputBar, isDialogueSendKey } from './DialogueInputBar.tsx';
import { DialogueScrollList } from './DialogueScrollList.tsx';
import { JumpCardList } from './JumpCardList.tsx';

const card: JumpCard = {
  id: 'jump-1',
  marker: '[B1]',
  kind: 'book_chunk',
  bookId: 'book',
  bookTitle: '测试书',
  chapterId: 'chapter',
  chapterTitle: '第一章',
  physicalPage: 3,
  printedPage: '3',
  excerpt: '原文片段',
  targetHashUrl: '#/books/book/read?page=3',
};

it('renders shared dialogue bubbles with thought, slots and execution footer', () => {
  const user = renderToStaticMarkup(
    createElement(DialogueUserBubble, { content: '我的问题' }),
  );
  expect(user).toContain('data-message-role="user"');
  expect(user).toContain('我的问题');
  const assistant = renderToStaticMarkup(
    createElement(DialogueAssistantBubble, {
      content: '**回答**',
      thought: '思考内容',
      after: createElement('span', null, '附加槽'),
      footer: createElement(DialogueExecutionFooter, {
        meta: { providerName: '接入点', modelId: 'm1', reasoningLevel: 'high' },
        usage: {
          inputTokens: 10,
          outputTokens: 4,
          cacheHitTokens: 2,
          cacheWriteTokens: 1,
          usageEstimated: false,
        },
      }),
    }),
  );
  expect(assistant).toContain('data-message-role="assistant"');
  expect(assistant).toContain('思考过程');
  expect(assistant).toContain('回答');
  expect(assistant).toContain('附加槽');
  expect(assistant).toContain('接入点 · m1 · 思考高');
  expect(assistant).toContain('缓存命中 2');
});

it('renders scroll list slots, pending bubble and streaming partials', () => {
  const markup = renderToStaticMarkup(
    createElement(DialogueScrollList<string>, {
      items: ['u1', 'a1'],
      getKey: (item) => item,
      intro: createElement('p', null, '开场引导'),
      empty: createElement('p', null, '空空如也'),
      pending: createElement('div', null, '待发送问题'),
      partialThought: '流式思考',
      partialText: '流式正文',
      streaming: true,
      loading: createElement('p', { role: 'status' }, '正在思考…'),
      afterMessage: (item) => createElement('em', null, `after-${item}`),
      renderMessage: (item, after) =>
        createElement('section', null, item, after),
    }),
  );
  expect(markup).toContain('role="log"');
  expect(markup).toContain('aria-label="对话消息"');
  expect(markup).toContain('开场引导');
  expect(markup).toContain('空空如也');
  expect(markup).toContain('after-u1');
  expect(markup).toContain('after-a1');
  expect(markup).toContain('待发送问题');
  expect(markup).toContain('流式思考');
  expect(markup).toContain('流式正文');
  expect(markup).toContain('正在思考…');
});

it('renders jump cards, web queries and http-only web sources', () => {
  const markup = renderToStaticMarkup(
    createElement(JumpCardList, {
      jumpCards: [card],
      webSearchQueries: ['', '检索词一'],
      webSources: [
        {
          id: 's1',
          marker: '[W1]',
          title: '网页来源',
          url: 'https://example.org/a',
          snippet: '',
        },
        {
          id: 's2',
          marker: '[W2]',
          title: '危险来源',
          url: 'javascript:alert(1)',
          snippet: '',
        },
      ],
    }),
  );
  expect(markup).toContain('测试书');
  expect(markup).toContain('第 3 页');
  expect(markup).toContain('原文片段');
  expect(markup).toContain('检索词一');
  expect(markup).toContain('网页来源');
  expect(markup).not.toContain('危险来源');
  expect(
    renderToStaticMarkup(
      createElement(JumpCardList, { jumpCards: [], webSources: [] }),
    ),
  ).toBe('');
});

it('sends on Enter without Shift and ignores IME composition', () => {
  expect(
    isDialogueSendKey({ key: 'Enter', shiftKey: false, isComposing: false }),
  ).toBe(true);
  expect(
    isDialogueSendKey({ key: 'Enter', shiftKey: true, isComposing: false }),
  ).toBe(false);
  expect(
    isDialogueSendKey({ key: 'Enter', shiftKey: false, isComposing: true }),
  ).toBe(false);
  expect(
    isDialogueSendKey({ key: 'a', shiftKey: false, isComposing: false }),
  ).toBe(false);
});

it('renders the input bar with error retry, blocked bar and unavailable card', () => {
  const normal = renderToStaticMarkup(
    createElement(DialogueInputBar, {
      value: '草稿',
      onChange: () => undefined,
      onSend: () => undefined,
      error: '出错了',
      onRetry: () => undefined,
      blocked: '未授权',
      onRefreshBlocked: () => undefined,
      extraControls: createElement('span', null, '场景控件'),
    }),
  );
  expect(normal).toContain('aria-label="对话输入"');
  expect(normal).toContain('场景控件');
  expect(normal).toContain('出错了');
  expect(normal).toContain('重试');
  expect(normal).toContain('未授权');
  expect(normal).toContain('重新检查权限');
  expect(normal).not.toContain('答题框默认禁止粘贴');
  const unavailable = renderToStaticMarkup(
    createElement(DialogueInputBar, {
      value: '',
      onChange: () => undefined,
      onSend: () => undefined,
      unavailable: true,
      unavailableControls: createElement('span', null, '保留控件'),
    }),
  );
  expect(unavailable).toContain('保留控件');
  expect(unavailable).toContain('连接 AI 后可用');
  expect(unavailable).not.toContain('aria-label="对话输入"');
});
