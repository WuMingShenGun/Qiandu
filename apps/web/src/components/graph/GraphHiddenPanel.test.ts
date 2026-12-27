import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect } from 'vitest';
import { HiddenGroups } from './GraphHiddenPanel.tsx';

it('groups manual nodes, deleted edges and chapter exclusions with restoration only for manual actions', () => {
  const html = renderToStaticMarkup(
    createElement(HiddenGroups, {
      items: {
        bookId: 'book',
        manualHiddenNodes: [
          {
            correctionId: 'hide',
            targetLayer: 'l2',
            targetId: 'a',
            statement: '子节点',
            chapterId: 'ch',
            chapterTitle: '第一章',
            isCascadedChild: true,
            canRestore: true,
            createdAt: 'now',
          },
        ],
        manualDeletedEdges: [
          {
            correctionId: 'delete',
            targetLayer: 'l2',
            fromId: 'a',
            toId: 'b',
            relationType: 'causal',
            canRestore: true,
            createdAt: 'now',
          },
        ],
        derivedExcludedNodes: [
          {
            targetId: 'c',
            targetLayer: 'l1',
            statement: '前言论点',
            chapterId: 'preface',
            chapterTitle: '前言',
            source: 'non_content_chapter',
            canRestore: false,
          },
          {
            targetId: 'd',
            targetLayer: 'l2',
            statement: '第二章知识点',
            chapterId: 'ch2',
            chapterTitle: '第二章',
            source: 'prep_disabled_chapter',
            canRestore: false,
          },
        ],
      },
      names: new Map([['b', '另一点']]),
      busy: false,
      onCorrect: () => undefined,
    }),
  );
  for (const label of [
    '手动隐藏的节点',
    '手动删除的关系边',
    '按章节设置排除',
    '子节点',
    '因果',
    '另一点',
    '来自非正文章节：前言',
    '该章已关闭备课',
    '去修改章节设置',
    '#/books/book?chapterId=preface',
  ])
    expect(html).toContain(label);
  expect(html.match(/>恢复</g)).toHaveLength(2);
  expect(html.split('按章节设置排除')[1]).not.toContain('恢复');
});
