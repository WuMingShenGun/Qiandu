import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { ReflectiveEntryCardRecord } from '@qiandu/shared';
import { EntryCardContent } from './ReflectiveEntryCard.tsx';
import { ReflectiveOutline } from '../book-detail/ReflectiveStructureSection.tsx';

it.each(['literature', 'undecided'] as const)(
  'ignores narrative prose and theme conclusions in %s reader cards',
  (subGenre) => {
    const card: ReflectiveEntryCardRecord = {
      bookId: 'book',
      subGenre,
      facts: ['两位旅人没能返回故乡。', '此书证明孤独终会战胜信任。'],
      readingGoal: null,
      chapterCount: 1,
      pageCount: 4,
      dismissed: false,
      cached: true,
      generatedAt: null,
    };
    const render = (value: ReflectiveEntryCardRecord) =>
      renderToStaticMarkup(
        createElement(EntryCardContent, {
          card: value,
          onDismiss: () => undefined,
        }),
      );
    expect(render(card)).toBe('');
    const html = render({
      ...card,
      documentFacts: { physicalPages: 4, textLayerPages: 3 },
    });
    expect(html).toContain('PDF 共 4 页');
    expect(html).toContain('3 页有可读取的文字层');
    expect(html).not.toContain('旅人');
    expect(html).not.toContain('孤独');
    expect(
      render({
        ...card,
        documentFacts: { physicalPages: 4, textLayerPages: 5 },
      }),
    ).toBe('');
  },
);

it('renders unclustered L2 beneath neutral chapter headings with persistent destination URLs', () => {
  const html = renderToStaticMarkup(
    createElement(ReflectiveOutline, {
      bookId: 'book id',
      outline: [
        {
          id: 'chapter',
          kind: 'chapter',
          text: '章节',
          physicalPage: 2,
          children: [{ id: 'object', text: '已校验要点', physicalPage: 3 }],
        },
      ],
    }),
  );
  expect(html).toContain('<h3');
  expect(html).toContain('href="#/books/book%20id/read?page=3"');
  expect(html).not.toContain('sage');
});
