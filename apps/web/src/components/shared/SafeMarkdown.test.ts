import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MarkdownPageJumpProvider,
  type MarkdownPageJumpContextValue,
} from './MarkdownPageJumpContext.tsx';
import { SafeMarkdown } from './SafeMarkdown.tsx';

const render = (children: string) =>
  renderToStaticMarkup(createElement(SafeMarkdown, { children }));

const renderWithJump = (
  children: string,
  pageJump: MarkdownPageJumpContextValue | null,
) =>
  renderToStaticMarkup(
    createElement(MarkdownPageJumpProvider, {
      value: pageJump,
      children: createElement(SafeMarkdown, { children }),
    }),
  );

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

describe('SafeMarkdown inline page jump buttons', () => {
  const bookContext: MarkdownPageJumpContextValue = {
    bookId: 'book-1',
    totalPages: 50,
    pages: [
      { physicalPage: 4, printedPage: 'iv' },
      { physicalPage: 22, printedPage: '11' },
      { physicalPage: 23, printedPage: '12' },
      { physicalPage: 24, printedPage: '13' },
    ],
    onJumpToPage: () => undefined,
  };

  function extractButtons(html: string) {
    return Array.from(
      html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g),
      (match) => {
        const attrs = match[1]!;
        const inner = match[2]!.replace(/<[^>]+>/g, '');
        const page = attrs.match(/data-page-jump="(\d+)"/)?.[1] ?? null;
        const title = attrs.match(/title="([^"]*)"/)?.[1] ?? null;
        return { page: page ? Number(page) : null, title, label: inner };
      },
    );
  }

  it('renders combined and standalone page citations with PDF-first, range-start, and printed-page lookup priority', () => {
    const html = renderWithJump(
      [
        '建议对照原文（可回看 PDF 第 22 页 / 书页 011）。',
        '也可以看 PDF 第 23 页（书页 012）与 PDF 第 22–24 页。',
        '- 单独书页：书页 011、书页 iv',
        '> 通用页码：第 15 页，以及 p. 18、P.19、pp. 20-25。',
        '加粗 **PDF 第 24 页** 与斜体 *书页 012* 也支持。',
      ].join('\n'),
      bookContext,
    );

    const buttons = extractButtons(html);
    expect(buttons).toEqual([
      {
        page: 22,
        title: '跳转到 PDF 第 22 页',
        label: 'PDF 第 22 页 / 书页 011',
      },
      {
        page: 23,
        title: '跳转到 PDF 第 23 页',
        label: 'PDF 第 23 页（书页 012）',
      },
      {
        page: 22,
        title: '跳转到 PDF 第 22 页',
        label: 'PDF 第 22–24 页',
      },
      {
        page: 22,
        title: '跳转到 PDF 第 22 页',
        label: '书页 011',
      },
      {
        page: 4,
        title: '跳转到 PDF 第 4 页',
        label: '书页 iv',
      },
      {
        page: 15,
        title: '跳转到 PDF 第 15 页',
        label: '第 15 页',
      },
      {
        page: 18,
        title: '跳转到 PDF 第 18 页',
        label: 'p. 18',
      },
      {
        page: 19,
        title: '跳转到 PDF 第 19 页',
        label: 'P.19',
      },
      {
        page: 20,
        title: '跳转到 PDF 第 20 页',
        label: 'pp. 20-25',
      },
      {
        page: 24,
        title: '跳转到 PDF 第 24 页',
        label: 'PDF 第 24 页',
      },
      {
        page: 23,
        title: '跳转到 PDF 第 23 页',
        label: '书页 012',
      },
    ]);
  });

  it('prefers PDF physical page even when paired printed page maps elsewhere and handles reverse combined order', () => {
    const html = renderWithJump(
      [
        '对照 PDF 第 30 页 / 书页 011 与 书页 011（PDF 第 31 页）。',
        '区间：PDF 第 22–24 页 / 书页 011–013、PDF 第 22 页–第 24 页、PDF 第 22 至 24 页、书页 011–013。',
        'See p. 18. Reversed PDF 第 24–22 页 stays inert.',
      ].join('\n'),
      bookContext,
    );
    expect(extractButtons(html)).toEqual([
      {
        page: 30,
        title: '跳转到 PDF 第 30 页',
        label: 'PDF 第 30 页 / 书页 011',
      },
      {
        page: 31,
        title: '跳转到 PDF 第 31 页',
        label: '书页 011（PDF 第 31 页）',
      },
      {
        page: 22,
        title: '跳转到 PDF 第 22 页',
        label: 'PDF 第 22–24 页 / 书页 011–013',
      },
      {
        page: 22,
        title: '跳转到 PDF 第 22 页',
        label: 'PDF 第 22 页–第 24 页',
      },
      {
        page: 22,
        title: '跳转到 PDF 第 22 页',
        label: 'PDF 第 22 至 24 页',
      },
      {
        page: 22,
        title: '跳转到 PDF 第 22 页',
        label: '书页 011–013',
      },
      {
        page: 18,
        title: '跳转到 PDF 第 18 页',
        label: 'p. 18',
      },
    ]);
  });

  it('keeps printed-page-only citations inert when the printed-page mapping is unavailable while PDF citations still jump', () => {
    const contexts: MarkdownPageJumpContextValue[] = [
      {
        bookId: 'book-1',
        totalPages: 50,
        pages: [],
        onJumpToPage: () => undefined,
      },
      {
        bookId: 'book-1',
        totalPages: 50,
        onJumpToPage: () => undefined,
      },
    ];
    for (const context of contexts) {
      const html = renderWithJump(
        '对照 PDF 第 22 页，另见 书页 011、印刷页 012 与 书页 iv。',
        context,
      );
      expect(extractButtons(html)).toEqual([
        {
          page: 22,
          title: '跳转到 PDF 第 22 页',
          label: 'PDF 第 22 页',
        },
      ]);
      expect(html).toContain('书页 011');
      expect(html).toContain('印刷页 012');
      expect(html).toContain('书页 iv');
    }

    const missingLabel = renderWithJump('书页 011 与 书页 iv', {
      bookId: 'book-1',
      totalPages: 50,
      pages: [{ physicalPage: 4, printedPage: 'iv' }],
      onJumpToPage: () => undefined,
    });
    expect(extractButtons(missingLabel)).toEqual([
      {
        page: 4,
        title: '跳转到 PDF 第 4 页',
        label: '书页 iv',
      },
    ]);
    expect(missingLabel).toContain('书页 011');
  });

  it('keeps citations inert without book context, when out of range, or inside code/links/headings/non-page numbers', () => {
    const withoutContext = render('请回看 PDF 第 22 页 / 书页 011 与 p. 18。');
    expect(withoutContext).not.toContain('<button');

    const nullContext = renderWithJump(
      '请回看 PDF 第 22 页 / 书页 011。',
      null,
    );
    expect(nullContext).not.toContain('<button');

    const guarded = renderWithJump(
      [
        '### PDF 第 22 页 标题不渲染按钮',
        '行内代码 `PDF 第 22 页` 与链接 [PDF 第 22 页](https://example.org/p.22) 不渲染。',
        '超界页码：PDF 第 0 页、PDF 第 51 页、PDF 第 99 页 / 书页 011、第 80 页、书页 999、p. 55、PDF 第 49–55 页。',
        '非页码数字：2026年、共 22 个、app. 22、http.22、p. 22.5、p. 22px。',
        '```txt',
        'PDF 第 22 页 / 书页 011',
        '```',
      ].join('\n'),
      bookContext,
    );
    expect(guarded).not.toContain('<button');
    expect(guarded).toContain('<a ');
    expect(guarded).toContain('PDF 第 22 页 / 书页 011');
  });
});
