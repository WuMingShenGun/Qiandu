import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FootnotePreviewPopover } from './FootnotePreviewPopover.tsx';

describe('FootnotePreviewPopover', () => {
  it('renders a collapsed accessible footnote trigger button without leaking dialog markup initially', () => {
    const html = renderToStaticMarkup(
      createElement(FootnotePreviewPopover, {
        logicalKey: 'sp1#fn1',
        label: '[1]',
        text: '这是一条脚注正文。',
      }),
    );

    expect(html).toContain('aria-label="脚注 [1]"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('[1]');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('这是一条脚注正文。');
  });
});
