import {
  buildCanonicalTextMap,
  locateRawAnchorInBlocks,
  mapRenderedRangeToRawPageSpans,
  type BookPageLayer,
  type CompanionActiveBeatSpan,
  type PageBlocksEntry,
  type CrossPageSelectionSlice,
  type NoteRecord,
  type QuoteAnchor,
  type SpanPiece,
} from '@qiandu/shared';
import { relocatePageNotes } from './reader-note-relocation.ts';

interface ReflowJump {
  targetPage: number;
  rawStartOffset?: number;
  rawEndOffset?: number;
  anchor?: QuoteAnchor;
}
export interface ReflowMark {
  blockId: string;
  ownerPage: number;
  itemIndex?: number;
  renderedStart: number;
  renderedEnd: number;
  noteId?: string;
  beat?: { start: boolean; end: boolean };
}
interface Projection {
  pages: readonly PageBlocksEntry[];
  jump?: ReflowJump;
  activeBeatSpan?: CompanionActiveBeatSpan;
  notesByPage?: ReadonlyMap<number, readonly NoteRecord[]>;
  nativeLayers?: ReadonlyMap<number, BookPageLayer>;
  ocrLayers?: ReadonlyMap<number, BookPageLayer>;
}

// A quote can cover more than one block or list item. Locate each intersection
// separately because locateRawAnchorInBlocks returns only its first match.
function projectRange(
  pages: readonly PageBlocksEntry[],
  physicalPage: number,
  start: number,
  end: number,
  noteId?: string,
) {
  const marks: ReflowMark[] = [];
  for (const page of pages) {
    if (page.physicalPage > physicalPage) continue;
    for (const block of page.blocks) {
      const items = block.kind === 'list' ? block.items : [block];
      items.forEach((item, index) => {
        const candidate =
          block.kind === 'list'
            ? { ...block, items: [block.items[index]!] }
            : block;
        const location = locateRawAnchorInBlocks(
          [{ ...page, blocks: [candidate] }],
          physicalPage,
          start,
          end,
        );
        if (location)
          marks.push({
            ...location,
            itemIndex: block.kind === 'list' ? index : undefined,
            noteId,
          });
      });
    }
  }
  return marks;
}

export function projectReflowMarks({
  pages,
  jump,
  activeBeatSpan,
  notesByPage,
  nativeLayers,
  ocrLayers,
}: Projection) {
  const marks: ReflowMark[] = [];
  for (const { physicalPage, layerType } of pages) {
    const source = (layerType === 'ocr' ? ocrLayers : nativeLayers)?.get(
      physicalPage,
    );
    const notes = notesByPage?.get(physicalPage) ?? [];
    const target = jump?.targetPage === physicalPage ? jump : undefined;
    const beat =
      activeBeatSpan &&
      physicalPage >= activeBeatSpan.startPhysicalPage &&
      physicalPage <= activeBeatSpan.endPhysicalPage
        ? activeBeatSpan
        : undefined;
    if (!notes.length && !target && !beat) continue;
    const map = source && buildCanonicalTextMap(source.canonicalText);
    if (beat && map) {
      const starts = physicalPage === beat.startPhysicalPage;
      const ends = physicalPage === beat.endPhysicalPage;
      const start = starts
        ? map.canonicalToRawStart[beat.startAnchor.startOffset]
        : 0;
      const end = ends
        ? map.canonicalToRawEnd[beat.endAnchor.endOffset - 1]
        : source.canonicalText.length;
      if (
        start !== undefined &&
        end !== undefined &&
        (!starts || beat.startAnchor.layerType === layerType) &&
        (!ends || beat.endAnchor.layerType === layerType)
      ) {
        const pieces = projectRange(pages, physicalPage, start, end);
        for (const [i, piece] of pieces.entries()) {
          marks.push({
            ...piece,
            beat: {
              start: starts && i === 0,
              end: ends && i === pieces.length - 1,
            },
          });
        }
      }
    }
    if (target) {
      const start =
        target.rawStartOffset ??
        (target.anchor && map?.canonicalToRawStart[target.anchor.startOffset]);
      const end =
        target.rawEndOffset ??
        (target.anchor && map?.canonicalToRawEnd[target.anchor.endOffset - 1]);
      if (
        start !== undefined &&
        (!target.anchor || target.anchor.layerType === layerType)
      )
        marks.push(
          ...projectRange(pages, physicalPage, start, end ?? start + 1),
        );
    }
    if (!map) continue;
    const relocated = relocatePageNotes(notes, {
      physicalPage,
      nativeCanonicalText:
        layerType === 'native' ? source.canonicalText : undefined,
      ocrCanonicalText: layerType === 'ocr' ? source.canonicalText : undefined,
    });
    for (const { note, relocation } of relocated) {
      if (relocation.status !== 'anchored') continue;
      const start = map.canonicalToRawStart[relocation.startOffset];
      const end = map.canonicalToRawEnd[relocation.endOffset - 1];
      if (start !== undefined && end !== undefined)
        marks.push(...projectRange(pages, physicalPage, start, end, note.id));
    }
  }
  return marks;
}

// Each leaf is an exact sub-piece, even after sentence, footnote or highlight
// cuts. Ignore synthetic whitespace, page controls and footnote labels.
export function readReflowSelection(
  range: Range,
  reader: Element,
  lookup: {
    getNativeLayer: (page: number) => BookPageLayer | undefined;
    getOcrLayer: (page: number) => BookPageLayer | undefined;
    getPrintedPage: (page: number) => string;
  },
) {
  const pieces: SpanPiece[] = [];
  const sources = new Map<number, BookPageLayer>();
  let cursor = 0;
  let start = 0,
    end = 0;
  for (const leaf of reader.querySelectorAll<HTMLElement>(
    '[data-reflow-piece]',
  )) {
    const text = leaf.firstChild;
    if (!text || !range.intersectsNode(text)) continue;
    const physicalPage = Number(leaf.dataset.physicalPage);
    const rawStartOffset = Number(leaf.dataset.rawOffset);
    const length = text.textContent?.length ?? 0;
    const source =
      leaf.dataset.layerType === 'ocr'
        ? lookup.getOcrLayer(physicalPage)
        : lookup.getNativeLayer(physicalPage);
    if (
      !source ||
      source.canonicalText.slice(rawStartOffset, rawStartOffset + length) !==
        text.textContent
    )
      return [];
    sources.set(physicalPage, source);
    pieces.push({
      physicalPage,
      rawStartOffset,
      rawEndOffset: rawStartOffset + length,
      renderedStart: cursor,
      renderedEnd: cursor + length,
    });
    if (range.startContainer === text) start = cursor + range.startOffset;
    end = cursor + (range.endContainer === text ? range.endOffset : length);
    cursor += length;
  }
  const slices: CrossPageSelectionSlice[] = [];
  for (const span of mapRenderedRangeToRawPageSpans(pieces, start, end)) {
    const { physicalPage, rawStartOffset, rawEndOffset } = span;
    const source = sources.get(physicalPage)!;
    const map = buildCanonicalTextMap(source.canonicalText);
    const startOffset = map.rawToCanonical[rawStartOffset] ?? -1;
    const endOffset =
      map.canonicalToRawEnd.findLastIndex((rawEnd) => rawEnd <= rawEndOffset) +
      1;
    if (startOffset < 0 || endOffset <= startOffset) continue;
    slices.push({
      physicalPage,
      layerType: source.layerType,
      printedPage: source.printedPage || lookup.getPrintedPage(physicalPage),
      pageCanonicalText: map.canonical,
      startOffset,
      endOffset,
    });
  }
  return slices;
}
