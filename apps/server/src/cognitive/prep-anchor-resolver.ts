import {
  canonicalizeAnchorText,
  extractQuoteAnchorFromCanonical,
  relocateQuoteAnchor,
  type QuoteAnchor,
} from '@qiandu/shared';
import type { ChapterPage } from '../library/chapter-pages.ts';

export function createAnchorResolver(pages: readonly ChapterPage[]) {
  const byPage = new Map(
    pages.map((page) => [
      page.physicalPage,
      { ...page, canonicalText: canonicalizeAnchorText(page.canonicalText) },
    ]),
  );
  return (input: {
    physicalPage: number;
    quote: string;
  }): QuoteAnchor | null => {
    const page = byPage.get(input.physicalPage);
    if (!page) return null;
    const { physicalPage, printedPage, layerType, canonicalText } = page;
    const context = {
      pageCanonicalText: canonicalText,
      pageLayerType: layerType,
    };
    const quote = canonicalizeAnchorText(input.quote);
    if (!quote) return null;
    const location = relocateQuoteAnchor({
      ...context,
      anchor: {
        physicalPage,
        printedPage,
        layerType,
        quote,
        startOffset: -1,
        endOffset: -1,
        contextBefore: '',
        contextAfter: '',
      },
    });
    if (location.status !== 'anchored') return null;
    const anchor = extractQuoteAnchorFromCanonical({
      physicalPage,
      printedPage,
      layerType,
      pageCanonicalText: canonicalText,
      startOffset: location.startOffset,
      endOffset: location.endOffset,
    });
    const verified = relocateQuoteAnchor({ ...context, anchor });
    return verified.status === 'anchored' && !verified.offsetsChanged
      ? { kind: 'quote', ...anchor }
      : null;
  };
}
