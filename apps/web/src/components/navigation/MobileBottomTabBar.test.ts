import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { MobileBottomTabBar } from './MobileBottomTabBar.tsx';

it('offers four safe-area navigation targets and marks the current section', () => {
  const html = renderToStaticMarkup(
    createElement(MobileBottomTabBar, { route: '/settings/access' }),
  );
  for (const label of ['书架', '今日复习', '我的笔记', '设置'])
    expect(html).toContain(label);
  expect(html).toContain('env(safe-area-inset-bottom)');
  expect(html).toContain('aria-current="page"');
  expect(html.match(/min-h-11/g)).toHaveLength(4);
});

it('keeps the review slot and respects the review capability gate', () => {
  const html = renderToStaticMarkup(
    createElement(MobileBottomTabBar, { route: '/', reviewAvailable: false }),
  );
  expect(html).toContain('今日复习');
  expect(html).toContain('aria-disabled="true"');
  expect(html).not.toContain('href="#/review"');
});
