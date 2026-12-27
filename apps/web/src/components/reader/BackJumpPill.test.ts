import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { BackJumpPill } from './BackJumpPill.tsx';

it('names the return action and its original page', () => {
  const html = renderToStaticMarkup(
    createElement(BackJumpPill, { physicalPage: 23, onReturn: () => {} }),
  );
  expect(html).toContain('↩ 返回原阅读处');
  expect(html).toContain('第 23 页');
  expect(html).toContain('aria-label="返回原阅读处，第 23 页"');
});
