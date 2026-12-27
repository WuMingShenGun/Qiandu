import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import {
  computeMobileDrawerStyle,
  MobileThreeSnapDrawer,
} from './MobileThreeSnapDrawer.tsx';

it('locks a 500px visible viewport to 280px above the keyboard', () => {
  const viewport = {
    viewportHeight: 844,
    visualViewportHeight: 500,
    keyboardOpen: true,
  };
  expect(computeMobileDrawerStyle(viewport)).toMatchObject({
    height: '280px',
    bottom: '344px',
  });
  expect(
    computeMobileDrawerStyle({ ...viewport, offsetTop: 50, snap: 'full' }),
  ).toMatchObject({ height: '280px', bottom: '294px' });
  expect(
    computeMobileDrawerStyle({ ...viewport, keyboardOpen: false }).height,
  ).toBe('280px');
});
it('keeps the message scroller independent of the fixed drawer size', () => {
  for (const length of [10, 2000]) {
    const html = renderToStaticMarkup(
      createElement(
        MobileThreeSnapDrawer,
        {
          open: true,
          viewport: {
            viewportHeight: 844,
            visualViewportHeight: 500,
            keyboardOpen: true,
          },
        },
        createElement('textarea', { defaultValue: '字'.repeat(length) }),
      ),
    );
    expect(html).toContain('height:280px');
    expect(html).toContain('overflow-anchor:none');
    expect(html).toContain('16px');
    for (const label of ['收起', '半屏', '全屏']) expect(html).toContain(label);
  }
});

it('does not override hidden with display:contents when collapsed on mobile', () => {
  const html = renderToStaticMarkup(
    createElement(
      MobileThreeSnapDrawer,
      {
        open: true,
        viewport: {
          viewportHeight: 844,
          visualViewportHeight: 844,
          keyboardOpen: false,
        },
      },
      createElement('div', null, '抽屉内容'),
    ),
  );
  expect(html).toContain('class="contents"');
});
