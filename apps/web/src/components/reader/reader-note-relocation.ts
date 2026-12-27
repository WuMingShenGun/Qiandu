/**
 * Pure helpers for pre-render mandatory note relocation and right-margin track ticks.
 * All functions are free of DOM side effects.
 */

import {
  canonicalizeAnchorText,
  relocateQuoteAnchor,
  type BookChapterSummary,
  type BookPageLayer,
  type ExtractedQuoteAnchor,
  type NoteRecord,
  type RelocateResult,
} from '@qiandu/shared';

export interface PageTextLayers {
  readonly physicalPage: number;
  readonly nativeCanonicalText?: string;
  readonly ocrCanonicalText?: string;
}

export interface RelocatedNote {
  readonly note: NoteRecord;
  readonly relocation: RelocateResult;
  /** Canonical text of the matching layer used for relocation (empty if missing). */
  readonly canonicalText: string;
}

/**
 * Run mandatory pre-render relocation for EVERY quote-anchored note on a page
 * (including pure highlights with body === '').
 * Strictly isolates native and ocr layers — never cross-relocates and never skips.
 */
export function relocatePageNotes(
  notes: readonly NoteRecord[],
  pageLayers: PageTextLayers,
): RelocatedNote[] {
  const nativeCanonical = pageLayers.nativeCanonicalText
    ? canonicalizeAnchorText(pageLayers.nativeCanonicalText)
    : '';
  const ocrCanonical = pageLayers.ocrCanonicalText
    ? canonicalizeAnchorText(pageLayers.ocrCanonicalText)
    : '';

  const results: RelocatedNote[] = [];

  for (const note of notes) {
    if (note.anchor.kind !== 'quote') continue;
    if (note.anchor.physicalPage !== pageLayers.physicalPage) continue;

    const matchingCanonical =
      note.anchor.layerType === 'native' ? nativeCanonical : ocrCanonical;

    if (matchingCanonical.length === 0) {
      results.push({
        note,
        relocation: {
          status: 'needs_reanchor',
          stage: 'failed',
          reason: 'layer_missing',
          startOffset: note.anchor.startOffset,
          endOffset: note.anchor.endOffset,
          offsetsChanged: false,
        },
        canonicalText: '',
      });
      continue;
    }

    const anchor: ExtractedQuoteAnchor = {
      physicalPage: note.anchor.physicalPage,
      printedPage: note.anchor.printedPage,
      layerType: note.anchor.layerType,
      startOffset: note.anchor.startOffset,
      endOffset: note.anchor.endOffset,
      quote: note.anchor.quote,
      contextBefore: note.anchor.contextBefore,
      contextAfter: note.anchor.contextAfter,
    };

    const relocation = relocateQuoteAnchor({
      anchor,
      pageCanonicalText: matchingCanonical,
      pageLayerType: note.anchor.layerType,
    });

    results.push({ note, relocation, canonicalText: matchingCanonical });
  }

  return results;
}

interface MarginTrackTick {
  /** Fraction of page height [0, 1] */
  readonly verticalFraction: number;
  readonly noteIds: readonly string[];
  readonly count: number;
}

/**
 * Group annotated notes (body non-empty) that are anchored into margin track ticks.
 * Merges notes within `mergeThreshold` fractional distance into a single tick with count badge.
 */
export function buildMarginTrackTicks(
  relocatedNotes: readonly RelocatedNote[],
  pageHeight: number,
  fallbackCanonicalLength = 0,
  mergeThreshold = 0.03,
  measuredVerticalFractions?: ReadonlyMap<string, number>,
): MarginTrackTick[] {
  if (pageHeight <= 0) return [];

  const eligible = relocatedNotes.filter(
    (r) => r.note.body.trim().length > 0 && r.relocation.status === 'anchored',
  );

  if (eligible.length === 0) return [];

  const withFraction: { id: string; fraction: number }[] = [];
  for (const r of eligible) {
    const measured = measuredVerticalFractions?.get(r.note.id);
    if (measured !== undefined && Number.isFinite(measured)) {
      withFraction.push({
        id: r.note.id,
        fraction: Math.min(0.98, Math.max(0.02, measured)),
      });
      continue;
    }
    const denom = r.canonicalText.length || fallbackCanonicalLength;
    if (denom <= 0) continue;
    withFraction.push({
      id: r.note.id,
      fraction: Math.min(
        0.98,
        Math.max(0.02, r.relocation.startOffset / denom),
      ),
    });
  }

  withFraction.sort((a, b) => a.fraction - b.fraction);

  const ticks: {
    verticalFraction: number;
    noteIds: string[];
    count: number;
  }[] = [];
  for (const item of withFraction) {
    const last = ticks[ticks.length - 1];
    if (
      last &&
      Math.abs(item.fraction - last.verticalFraction) <= mergeThreshold
    ) {
      last.noteIds.push(item.id);
      last.count = last.noteIds.length;
    } else {
      ticks.push({
        verticalFraction: item.fraction,
        noteIds: [item.id],
        count: 1,
      });
    }
  }

  return ticks;
}

/**
 * Group quote and region notes by physicalPage for O(1) per-page lookup.
 */
export function groupNotesByPhysicalPage(
  notes: readonly NoteRecord[],
): ReadonlyMap<number, readonly NoteRecord[]> {
  const grouped = new Map<number, NoteRecord[]>();
  for (const note of notes) {
    if (!('physicalPage' in note.anchor)) continue;
    const list = grouped.get(note.anchor.physicalPage);
    if (list) list.push(note);
    else grouped.set(note.anchor.physicalPage, [note]);
  }
  return grouped;
}

/**
 * Shallow reference equality for two per-page note arrays.
 */
export function arePageNoteListsEqual(
  a: readonly NoteRecord[] | undefined,
  b: readonly NoteRecord[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === 0 && (b?.length ?? 0) === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Compute the set of quote note IDs whose client-side pre-render relocation
 * currently resolves to `needs_reanchor` once page layers have finished loading.
 */
export function computeClientNeedsReanchorIds(
  notes: readonly NoteRecord[],
  nativeLayerByPhysical: ReadonlyMap<number, BookPageLayer>,
  ocrLayerByPhysical: ReadonlyMap<number, BookPageLayer>,
  layersLoaded: boolean,
): ReadonlySet<string> {
  const needs = new Set<string>();
  for (const note of notes) {
    if (note.anchorStatus === 'needs_reanchor') {
      needs.add(note.id);
    }
  }
  if (!layersLoaded) {
    return needs;
  }

  const byPage = new Map<number, NoteRecord[]>();
  for (const note of notes) {
    if (note.anchor.kind !== 'quote') continue;
    const list = byPage.get(note.anchor.physicalPage);
    if (list) list.push(note);
    else byPage.set(note.anchor.physicalPage, [note]);
  }

  for (const [physicalPage, pageNotes] of byPage) {
    const relocated = relocatePageNotes(pageNotes, {
      physicalPage,
      nativeCanonicalText:
        nativeLayerByPhysical.get(physicalPage)?.canonicalText,
      ocrCanonicalText: ocrLayerByPhysical.get(physicalPage)?.canonicalText,
    });
    for (const item of relocated) {
      if (item.relocation.status === 'needs_reanchor') {
        needs.add(item.note.id);
      }
    }
  }
  return needs;
}

/**
 * Sort notes in canonical book-position order matching the server:
 * chapter startPhysicalPage / physicalPage ASC → startOffset ASC → createdAt ASC.
 */
export function sortNotesByBookPosition(
  notes: readonly NoteRecord[],
  chapters: readonly BookChapterSummary[],
): NoteRecord[] {
  const chapterPageById = new Map<string, number>();
  for (const ch of chapters) {
    chapterPageById.set(ch.id, ch.startPhysicalPage);
  }

  const pageKey = (note: NoteRecord): number => {
    if ('physicalPage' in note.anchor) return note.anchor.physicalPage;
    if (note.anchor.kind === 'chapter') {
      return chapterPageById.get(note.anchor.chapterId) ?? 999_999;
    }
    return 999_999;
  };

  const offsetKey = (note: NoteRecord): number =>
    note.anchor.kind === 'quote' ? note.anchor.startOffset : 999_999;

  return [...notes].sort((a, b) => {
    const pageDiff = pageKey(a) - pageKey(b);
    if (pageDiff !== 0) return pageDiff;
    const offsetDiff = offsetKey(a) - offsetKey(b);
    if (offsetDiff !== 0) return offsetDiff;
    return a.createdAt.localeCompare(b.createdAt);
  });
}
