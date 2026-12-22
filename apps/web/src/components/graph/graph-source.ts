import {
  buildBookReadHashUrl,
  buildCanonicalTextMap,
  relocateQuoteAnchor,
  type QuoteAnchor,
  type BookPageLayer,
} from '@qiandu/shared';

export function graphSourceUrl(
  bookId: string,
  anchor: QuoteAnchor,
  page:
    | Pick<
        BookPageLayer,
        'bookId' | 'physicalPage' | 'canonicalText' | 'layerType'
      >
    | undefined,
) {
  if (
    !page ||
    page.bookId !== bookId ||
    page.physicalPage !== anchor.physicalPage ||
    page.layerType !== anchor.layerType
  )
    return null;
  const map = buildCanonicalTextMap(page.canonicalText);
  const location = relocateQuoteAnchor({
    anchor,
    pageCanonicalText: map.canonical,
    pageLayerType: page.layerType,
  });
  if (location.status !== 'anchored') return null;
  const startOffset = map.canonicalToRawStart[location.startOffset];
  const endOffset = map.canonicalToRawEnd[location.endOffset - 1];
  if (startOffset === undefined || endOffset === undefined) return null;
  return buildBookReadHashUrl(bookId, page.physicalPage, undefined, {
    startOffset,
    endOffset,
    layerType: page.layerType,
  });
}
