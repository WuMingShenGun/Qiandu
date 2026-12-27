import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ReaderNoteCard } from './ReaderNoteCard.tsx';

it('keeps research separate from the reader’s words with a collapsed, quiet citation panel', () => {
  const action = () => undefined;
  const html = renderToStaticMarkup(
    createElement(ReaderNoteCard, {
      note: {
        id: 'note',
        bookId: 'book',
        type: 'margin',
        body: '读者原话',
        category: 'question',
        categorySource: 'ai',
        anchor: { kind: 'chapter', chapterId: 'chapter' },
        regionBox: null,
        cropImageUrl: null,
        anchorStatus: 'anchored',
        createdAt: 'today',
        updatedAt: 'today',
        aiDraft: {
          noteId: 'note',
          bookId: 'book',
          category: 'question',
          title: 'AI 对这个疑问的整理',
          summary: '第一句。第二句。',
          citations: [{ physicalPage: 5, printedPage: 'iii', quote: '摘录' }],
          modelDisplayName: null,
          visionUsed: false,
          createdAt: 'today',
          updatedAt: 'today',
        },
      },
      isActive: false,
      shouldFocusEditor: false,
      isRebindingThis: false,
      isOffline: false,
      onEditorFocused: action,
      onSavePatch: action,
      onJumpToPage: action,
      onStartRebind: action,
      onRequestDelete: action,
    }),
  );
  expect(html).toContain('已归为：疑问（点击可改）');
  expect(html).toMatch(
    /读者原话<\/textarea>.*<details[^>]*>.*AI 对这个疑问的整理.*第一句。第二句。.*<button[^>]*>.*第 iii 页.*摘录/,
  );
  expect(html).not.toMatch(/<details[^>]*\bopen|有 AI 回复|未读|role="alert"/);
});
