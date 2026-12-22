export function reviewEntryAvailable(
  capabilities: { features: { review: { available: boolean } } } | null,
  offline: boolean,
): boolean {
  return !offline && capabilities?.features.review.available === true;
}

export function graphEntryAvailable(
  book: {
    id: string;
    allowOutboundContent: boolean;
    readingMode: 'cognitive' | 'reflective';
  },
  capabilities: { features: { prep: { available: boolean } } } | null,
  graph: {
    bookId: string;
    mode: 'cognitive' | 'reflective';
    chapters: readonly { structureState?: string }[];
  } | null,
  offline: boolean,
): boolean {
  if (
    offline ||
    !book.allowOutboundContent ||
    capabilities?.features.prep.available !== true
  )
    return false;
  if (book.readingMode === 'cognitive') return true;
  return (
    book.readingMode === 'reflective' &&
    graph?.bookId === book.id &&
    graph.mode === 'reflective' &&
    graph.chapters.length > 0 &&
    graph.chapters.every((chapter) => chapter.structureState === 'available')
  );
}
