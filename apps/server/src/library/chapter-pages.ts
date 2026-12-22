import type { DatabaseSync } from 'node:sqlite';
import type { PdfParagraph, TextLayerType } from '@qiandu/shared';

export interface ChapterPage {
  physicalPage: number;
  printedPage: string;
  canonicalText: string;
  layerType: TextLayerType;
  paragraphs: PdfParagraph[];
}

export function loadChapterPages(
  db: DatabaseSync,
  bookId: string,
  start = 1,
  end = Number.MAX_SAFE_INTEGER,
): ChapterPage[] {
  const pages = new Map<number, ChapterPage>();
  for (const row of db
    .prepare(
      `SELECT physical_page, printed_page, canonical_text, layer_type, has_native_text, paragraphs_json
    FROM book_pages WHERE book_id=? AND physical_page BETWEEN ? AND ? ORDER BY physical_page, layer_type`,
    )
    .iterate(bookId, start, end)) {
    const physicalPage = Number(row.physical_page);
    const layerType = row.layer_type === 'native' ? 'native' : 'ocr';
    const canonicalText =
      layerType === 'native' && !row.has_native_text
        ? ''
        : String(row.canonical_text);
    if (
      pages.get(physicalPage)?.canonicalText.trim() ||
      (layerType === 'ocr' && !canonicalText.trim())
    )
      continue;
    pages.set(physicalPage, {
      physicalPage,
      printedPage: String(row.printed_page),
      canonicalText,
      layerType,
      paragraphs: canonicalText.trim()
        ? JSON.parse(String(row.paragraphs_json))
        : [],
    });
  }
  return [...pages.values()];
}
