import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TermHint } from './TermHint.tsx';
describe('TermHint', () => {
  it('renders an accessible info button', () => {
    const html = renderToStaticMarkup(<TermHint term="argument" />);
    expect(html).toContain('button');
    expect(html).toContain('什么是「论点」');
  });
});
