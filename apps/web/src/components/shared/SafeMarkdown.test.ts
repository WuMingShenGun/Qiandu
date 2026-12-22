import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { SafeMarkdown } from './SafeMarkdown.tsx';

const render = (children: string) =>
  renderToStaticMarkup(createElement(SafeMarkdown, { children }));

it('renders only supported formatting and explicit web links', () => {
  const html = render(
    '# title\n###### small\n\n**bold** *italic* `var`\n- first\n- second\n1. step\n> quote\n```js\n**literal**\n```\n[one](http://example.org) [two](https://example.org)',
  );
  for (const tag of [
    'h3',
    'h6',
    'p',
    'strong',
    'em',
    'code',
    'ul',
    'ol',
    'li',
    'blockquote',
    'pre',
  ])
    expect(html).toContain(`<${tag}`);
  expect(html).toContain('**literal**');
  expect(html.match(/<a /g)).toHaveLength(2);
  expect(html).toContain('rel="noopener noreferrer"');
});

it.each([
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '**<svg onload=alert(1)>**',
  '> <div><script>alert(1)</script></div>',
  '```\n<iframe srcdoc="test">\n```',
])('escapes raw markup in %s', (text) => {
  const html = render(text);
  expect(html).toContain('&lt;');
  expect(html).not.toMatch(/<(script|img|svg|iframe)\b/i);
});

it.each([
  'javascript:alert(1)',
  'JaVaScRiPt:foo',
  'data:text/html,script',
  'vbscript:foo',
  '//example.org',
  'java\tscript:foo',
  'https://',
  'file:///tmp',
  'https://example.org" onclick="bad',
])('leaves unsafe link text inert for %s', (url) => {
  const html = render(`[click](${url})`);
  expect(html).toContain('click');
  expect(html).not.toContain('<a ');
});
