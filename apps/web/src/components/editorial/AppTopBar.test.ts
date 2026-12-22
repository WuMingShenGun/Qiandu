import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { AppTopBar } from './AppTopBar.tsx';
import { DialogueDrawerProvider } from '../dialogue/DialogueDrawerProvider.tsx';

function render(showReview: boolean) {
  return renderToStaticMarkup(
    createElement(DialogueDrawerProvider, {
      offline: false,
      children: createElement(AppTopBar, {
        route: '/',
        isOffline: false,
        searchQuery: '',
        onSearchQueryChange: () => undefined,
        showSearch: false,
        showReview,
        reviewSummary: { dueCount: 7, newCount: 2, groupCount: 3 },
      }),
    }),
  );
}

it('renders the review navigation only when review capability is available', () => {
  expect(render(true)).toContain('href="#/review"');
  expect(render(true)).toContain('>复习</span>');
  expect(render(true)).toContain('7 到期 · 2 新 · 3 组');
  expect(render(false)).not.toContain('href="#/review"');
});
