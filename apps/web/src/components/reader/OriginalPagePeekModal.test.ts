import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PDFDocumentProxy } from './pdfjs-runtime.ts';
import { OriginalPagePeekModal } from './OriginalPagePeekModal.tsx';

describe('OriginalPagePeekModal', () => {
  it('renders the trigger button while keeping the modal portal closed initially', () => {
    const fakePdf = {
      numPages: 12,
      getPage: async () => {
        throw new Error('should not load page while closed');
      },
    } as unknown as PDFDocumentProxy;

    const html = renderToStaticMarkup(
      createElement(OriginalPagePeekModal, {
        pdfDocument: fakePdf,
        page: 3,
        children: createElement(
          'button',
          { type: 'button' },
          '查看原版 PDF 页',
        ),
      }),
    );

    expect(html).toContain('查看原版 PDF 页');
    expect(html).not.toContain('原版 PDF · 第 3 页');
    expect(html).not.toContain('<canvas');
  });
});
