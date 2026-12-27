import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ChapterSyncBanner } from './ChapterSyncBanner.tsx';

const props = {
  companionTitle: '起点',
  pendingTitle: '终点',
  pendingChapterId: 'b',
  acceptPending: () => {},
  dismissPending: () => {},
};

it('renders nothing when the chapters agree', () => {
  expect(
    renderToStaticMarkup(
      createElement(ChapterSyncBanner, { ...props, pendingChapterId: null }),
    ),
  ).toBe('');
});

it.each(['有未提交的作答', '正在生成回答', '正在编辑', undefined])(
  'announces a switch and keeps both actions available (%s)',
  (reason) => {
    const html = renderToStaticMarkup(
      createElement(ChapterSyncBanner, { ...props, reason }),
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('已翻到《终点》，伴读仍停在《起点》');
    expect(html).toContain('切到本章');
    expect(html).toContain('继续留在《起点》');
    expect(html.match(/<button/g)).toHaveLength(2);
    expect(html).not.toContain('disabled');
    if (reason) expect(html).toContain(reason);
  },
);
