export function reviewEntryAvailable(
  capabilities: { features: { review: { available: boolean } } } | null,
  offline: boolean,
): boolean {
  return !offline && capabilities?.features.review.available === true;
}

type StructureChapter = { structureState?: string; sectionKind?: string };
export function hasAvailableStructure(chapters: readonly StructureChapter[]) {
  return chapters.some(
    (chapter) =>
      (chapter.sectionKind ?? 'content') === 'content' &&
      chapter.structureState === 'available',
  );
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
    chapters: readonly StructureChapter[];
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
    hasAvailableStructure(graph.chapters)
  );
}
