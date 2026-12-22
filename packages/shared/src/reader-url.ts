export type BookReadRange = {
  startOffset: number;
  endOffset: number;
  layerType: 'native' | 'ocr';
};

export function validNoteId(value: string) {
  return /^[\w.-]{1,128}$/.test(value) && value !== '.' && value !== '..';
}

export function validRange(range: BookReadRange) {
  return (
    (range.layerType === 'native' || range.layerType === 'ocr') &&
    Number.isSafeInteger(range.startOffset) &&
    range.startOffset >= 0 &&
    Number.isSafeInteger(range.endOffset) &&
    range.endOffset > range.startOffset
  );
}

export function buildBookReadHashUrl(
  bookId: string,
  physicalPage?: number,
  noteId?: string,
  range?: BookReadRange,
): string {
  const query: string[] = [];
  if (
    physicalPage !== undefined &&
    Number.isSafeInteger(physicalPage) &&
    physicalPage > 0
  )
    query.push(`page=${physicalPage}`);
  if (query.length && noteId && validNoteId(noteId))
    query.push(`noteId=${encodeURIComponent(noteId)}`);
  if (query.length && range && validRange(range)) {
    query.push(
      `startOffset=${range.startOffset}`,
      `endOffset=${range.endOffset}`,
      `layerType=${range.layerType}`,
    );
  }
  return `#/books/${encodeURIComponent(bookId)}/read${query.length ? `?${query.join('&')}` : ''}`;
}
