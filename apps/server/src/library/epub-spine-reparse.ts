import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  relocateQuoteAnchor,
  tokenizeForFts,
  type PdfParagraph,
  type TextLayerType,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import {
  parseEpubBuffer,
  persistExtractedEpubImages,
  type ParsedEpubPage,
} from './epub-parser.ts';

export class EpubSpineReparseError extends Error {
  readonly statusCode: 400 | 404;
  readonly code: 'VALIDATION_ERROR' | 'NOT_FOUND';

  constructor(
    statusCode: 400 | 404,
    code: 'VALIDATION_ERROR' | 'NOT_FOUND',
    message: string,
  ) {
    super(message);
    this.name = 'EpubSpineReparseError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const SHIFT_TEMP = 1_000_000;
const PAGE_BLOCKS_SCHEMA_VER = 1;

function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

interface ShiftAnchorsJsonOptions {
  readonly targetBookId?: string;
}

function shiftJsonNode(
  node: unknown,
  afterPage: number,
  delta: number,
  targetBookId: string | undefined,
): boolean {
  if (Array.isArray(node)) {
    let changed = false;
    for (const item of node) {
      if (shiftJsonNode(item, afterPage, delta, targetBookId)) {
        changed = true;
      }
    }
    return changed;
  }
  if (node === null || typeof node !== 'object') {
    return false;
  }

  const record = node as Record<string, unknown>;
  let changed = false;

  const matchesBook =
    targetBookId === undefined ||
    record['bookId'] === undefined ||
    record['bookId'] === targetBookId;

  if (
    matchesBook &&
    typeof record['physicalPage'] === 'number' &&
    Number.isInteger(record['physicalPage']) &&
    record['physicalPage'] >= afterPage
  ) {
    const oldPage = record['physicalPage'];
    const nextPage = Math.max(1, oldPage + delta);
    if (nextPage !== oldPage) {
      record['physicalPage'] = nextPage;
      if (record['printedPage'] === String(oldPage)) {
        record['printedPage'] = String(nextPage);
      }
      changed = true;
    }
  }

  if (matchesBook) {
    for (const key of ['startPhysicalPage', 'endPhysicalPage', 'anchorPage']) {
      const value = record[key];
      if (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= afterPage
      ) {
        const nextPage = Math.max(1, value + delta);
        if (nextPage !== value) {
          record[key] = nextPage;
          changed = true;
        }
      }
    }
    if (typeof record['targetHashUrl'] === 'string') {
      const nextUrl = record['targetHashUrl'].replace(
        /([?&]page=)(\d+)/g,
        (match, prefix: string, rawPage: string) => {
          const page = Number(rawPage);
          if (!Number.isInteger(page) || page < afterPage) return match;
          return `${prefix}${Math.max(1, page + delta)}`;
        },
      );
      if (nextUrl !== record['targetHashUrl']) {
        record['targetHashUrl'] = nextUrl;
        changed = true;
      }
    }
  }

  for (const value of Object.values(record)) {
    if (value !== null && typeof value === 'object') {
      if (shiftJsonNode(value, afterPage, delta, targetBookId)) {
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Pure helper that shifts every embedded `physicalPage >= afterPage` inside an
 * active JSON anchor / JumpCard / pre-reading map column by `delta`.
 * When `targetBookId` is passed (for cross-book library chat threads), objects
 * carrying a different `bookId` are left untouched.
 */
export function shiftAnchorsJson(
  jsonStr: string | null,
  afterPage: number,
  delta: number,
  options?: ShiftAnchorsJsonOptions,
): string | null {
  if (jsonStr === null || jsonStr.length === 0 || delta === 0) {
    return jsonStr;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    return jsonStr;
  }
  if (!shiftJsonNode(parsed, afterPage, delta, options?.targetBookId)) {
    return jsonStr;
  }
  return JSON.stringify(parsed);
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?`,
      )
      .get(tableName) !== undefined
  );
}

function splitPageForChunks(
  text: string,
  paragraphs: readonly PdfParagraph[],
): Array<{ startOffset: number; endOffset: number; text: string }> {
  const boundaries = new Set(paragraphs.map((p) => p.endOffset));
  const units = [...text.matchAll(/[a-zA-Z0-9]+|\S/gu)];
  const chunks: Array<{
    startOffset: number;
    endOffset: number;
    text: string;
  }> = [];
  for (let first = 0; first < units.length;) {
    let weight = 0;
    let end = first;
    let lastBoundary = first;
    while (end < units.length) {
      const unit = units[end++]!;
      weight += /^[a-zA-Z0-9]/.test(unit[0]) ? 2 : 1;
      if (boundaries.has(unit.index + unit[0].length)) {
        lastBoundary = end;
      }
      if (
        weight >= 650 ||
        (weight >= 450 && boundaries.has(unit.index + unit[0].length))
      ) {
        break;
      }
    }
    if (weight >= 650 && lastBoundary > first) {
      end = lastBoundary;
    }
    const startOffset = units[first]!.index;
    const last = units[end - 1]!;
    const endOffset = last.index + last[0].length;
    chunks.push({
      startOffset,
      endOffset,
      text: text.slice(startOffset, endOffset),
    });
    first = end;
  }
  return chunks;
}

function shiftJsonColumn(
  db: DatabaseSync,
  options: {
    readonly table: string;
    readonly idCol: string;
    readonly jsonCol: string;
    readonly whereSql: string;
    readonly params: readonly (string | number)[];
    readonly afterPage: number;
    readonly delta: number;
    readonly targetBookId?: string;
  },
): void {
  if (!tableExists(db, options.table)) {
    return;
  }
  const rows = db
    .prepare(
      `SELECT ${options.idCol} AS row_id, ${options.jsonCol} AS json_val
       FROM ${options.table}
       WHERE ${options.whereSql}`,
    )
    .all(...options.params) as Array<{
    row_id: string;
    json_val: string | null;
  }>;

  const update = db.prepare(
    `UPDATE ${options.table} SET ${options.jsonCol} = ? WHERE ${options.idCol} = ?`,
  );

  for (const row of rows) {
    const shifted = shiftAnchorsJson(
      row.json_val,
      options.afterPage,
      options.delta,
      options.targetBookId ? { targetBookId: options.targetBookId } : undefined,
    );
    if (shifted !== row.json_val) {
      update.run(shifted, row.row_id);
    }
  }
}

interface SpineNoteRow {
  readonly id: string;
  readonly anchor_kind: string;
  readonly physical_page: number | null;
  readonly layer_type: TextLayerType | null;
  readonly start_offset: number | null;
  readonly end_offset: number | null;
  readonly quote: string | null;
  readonly context_before: string | null;
  readonly context_after: string | null;
}

function reanchorSpineNote(
  note: SpineNoteRow,
  newPages: readonly ParsedEpubPage[],
  oldStart: number,
  newEnd: number,
):
  | {
      readonly status: 'anchored';
      readonly physicalPage: number;
      readonly startOffset: number;
      readonly endOffset: number;
    }
  | {
      readonly status: 'needs_reanchor';
      readonly physicalPage: number;
    } {
  const clampedFallback = Math.max(
    oldStart,
    Math.min(newEnd, note.physical_page ?? oldStart),
  );
  if (
    note.anchor_kind !== 'quote' ||
    !note.quote ||
    note.layer_type === null ||
    note.start_offset === null ||
    note.end_offset === null
  ) {
    return { status: 'needs_reanchor', physicalPage: clampedFallback };
  }

  // Try the clamped original page first, then scan the remaining pages in the reparsed spine.
  const orderedPages = [
    ...newPages.filter((p) => p.physicalPage === clampedFallback),
    ...newPages.filter((p) => p.physicalPage !== clampedFallback),
  ];

  const quoteAnchor = {
    kind: 'quote' as const,
    physicalPage: clampedFallback,
    printedPage: String(clampedFallback),
    layerType: note.layer_type,
    startOffset: note.start_offset,
    endOffset: note.end_offset,
    quote: note.quote,
    contextBefore: note.context_before ?? '',
    contextAfter: note.context_after ?? '',
  };

  for (const page of orderedPages) {
    const relocated = relocateQuoteAnchor({
      anchor: quoteAnchor,
      pageCanonicalText: page.canonicalText,
      pageLayerType: 'native',
    });
    if (relocated.status === 'anchored') {
      return {
        status: 'anchored',
        physicalPage: page.physicalPage,
        startOffset: relocated.startOffset,
        endOffset: relocated.endOffset,
      };
    }
  }

  return { status: 'needs_reanchor', physicalPage: clampedFallback };
}

interface ReparseEpubSpineOptions {
  readonly db: DatabaseSync;
  readonly dataDir: DataDirLayout;
  readonly bookId: string;
  readonly spineItemId: string;
  readonly nowIso: string;
  readonly targetPageChars?: number;
}

interface ReparseEpubSpineResult {
  readonly bookId: string;
  readonly spineItemId: string;
  readonly oldSpineStartPage: number;
  readonly oldSpineEndPage: number;
  readonly oldSpinePageCount: number;
  readonly newSpinePageCount: number;
  readonly delta: number;
  readonly bookPageCount: number;
  readonly reanchoredNotesCount: number;
  readonly needsReanchorCount: number;
}

export function reparseEpubSpine(
  options: ReparseEpubSpineOptions,
): ReparseEpubSpineResult {
  const { db, dataDir, bookId, spineItemId, nowIso, targetPageChars } = options;

  const bookRow = db
    .prepare(
      `SELECT id, file_format, original_pdf_path, page_count
       FROM books
       WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(bookId) as
    | {
        readonly id: string;
        readonly file_format: string;
        readonly original_pdf_path: string;
        readonly page_count: number;
      }
    | undefined;

  if (!bookRow) {
    throw new EpubSpineReparseError(
      404,
      'NOT_FOUND',
      `Book not found: ${bookId}`,
    );
  }
  if (bookRow.file_format !== 'epub') {
    throw new EpubSpineReparseError(
      400,
      'VALIDATION_ERROR',
      'Single-spine reparse is only supported for EPUB books.',
    );
  }

  const spinePageRows = db
    .prepare(
      `SELECT physical_page
       FROM book_pages
       WHERE book_id = ? AND layer_type = 'native' AND spine_item_id = ?
       ORDER BY physical_page ASC`,
    )
    .all(bookId, spineItemId) as Array<{ physical_page: number }>;

  if (spinePageRows.length === 0) {
    throw new EpubSpineReparseError(
      404,
      'NOT_FOUND',
      `EPUB spine item not found for book: ${spineItemId}`,
    );
  }

  let oldStart = spinePageRows[0]!.physical_page;
  let oldEnd = spinePageRows[spinePageRows.length - 1]!.physical_page;
  let oldSpinePageCount = oldEnd - oldStart + 1;
  let afterPage = oldEnd + 1;

  // Read EPUB archive and re-parse target spine outside the write lock.
  const epubRelSegments = bookRow.original_pdf_path
    .slice('books/'.length)
    .split('/');
  const resolvedEpub = dataDir.resolveRelative('books', ...epubRelSegments);
  const epubBytes = readFileSync(resolvedEpub.absolutePath);

  const parsed = parseEpubBuffer(epubBytes, {
    onlySpineItemId: spineItemId,
    startPhysicalPage: oldStart,
    ...(targetPageChars !== undefined ? { targetPageChars } : {}),
  });

  const initialOldStart = oldStart;
  let newPages = parsed.pages;
  let newSpinePageCount = newPages.length;
  let newEnd = oldStart + newSpinePageCount - 1;
  let delta = newSpinePageCount - oldSpinePageCount;
  const existingImagePaths = new Set<string>();
  for (const img of parsed.images) {
    const safeId = `img_${createHash('sha256').update(img.logicalKey).digest('hex').slice(0, 16)}`;
    const resolved = dataDir.resolveRelative(
      'derived',
      'epub-assets',
      bookId,
      `${safeId}.${img.ext}`,
    );
    if (existsSync(resolved.absolutePath)) {
      existingImagePaths.add(resolved.absolutePath);
    }
  }
  const imageRelPaths = persistExtractedEpubImages(
    dataDir,
    bookId,
    parsed.images,
  );
  const newlyWrittenImagePaths = [...imageRelPaths.values()]
    .map((rel) => {
      const segments = rel.split('/');
      return dataDir.resolveRelative('derived', ...segments.slice(1))
        .absolutePath;
    })
    .filter((abs) => !existingImagePaths.has(abs));

  let reanchoredNotesCount = 0;
  let needsReanchorCount = 0;
  let newBookPageCount = bookRow.page_count + delta;

  try {
    withImmediateTransaction(db, () => {
      // Re-read current spine page bounds inside BEGIN IMMEDIATE for concurrency safety.
      const liveBook = db
        .prepare(
          `SELECT page_count FROM books WHERE id = ? AND deleted_at IS NULL`,
        )
        .get(bookId) as { page_count: number } | undefined;
      if (!liveBook) {
        throw new EpubSpineReparseError(
          404,
          'NOT_FOUND',
          `Book not found: ${bookId}`,
        );
      }
      const liveSpineRows = db
        .prepare(
          `SELECT physical_page
           FROM book_pages
           WHERE book_id = ? AND layer_type = 'native' AND spine_item_id = ?
           ORDER BY physical_page ASC`,
        )
        .all(bookId, spineItemId) as Array<{ physical_page: number }>;
      if (liveSpineRows.length === 0) {
        throw new EpubSpineReparseError(
          404,
          'NOT_FOUND',
          `EPUB spine item not found for book: ${spineItemId}`,
        );
      }
      oldStart = liveSpineRows[0]!.physical_page;
      oldEnd = liveSpineRows[liveSpineRows.length - 1]!.physical_page;
      oldSpinePageCount = oldEnd - oldStart + 1;
      afterPage = oldEnd + 1;
      const startShift = oldStart - initialOldStart;
      newPages =
        startShift === 0
          ? parsed.pages
          : parsed.pages.map((p) => {
              const nextPhysical = p.physicalPage + startShift;
              return {
                ...p,
                physicalPage: nextPhysical,
                printedPage:
                  p.printedPage === String(p.physicalPage)
                    ? String(nextPhysical)
                    : p.printedPage,
              };
            });
      newSpinePageCount = newPages.length;
      newEnd = oldStart + newSpinePageCount - 1;
      delta = newSpinePageCount - oldSpinePageCount;
      newBookPageCount = Math.max(1, liveBook.page_count + delta);

      db.exec('PRAGMA defer_foreign_keys = ON;');

      const hasChunks = tableExists(db, 'book_chunks');
      const hasChunksFts = tableExists(db, 'book_chunks_fts');
      const hasChunkEmbeddings = tableExists(db, 'chunk_embeddings');

      const shiftChunksPhase = (
        conditionSql: string,
        conditionParams: readonly (string | number)[],
        deltaValue: number,
        oldPageExpr: string,
      ) => {
        if (!hasChunks) {
          return;
        }
        const rows = db
          .prepare(
            `SELECT id, physical_page, printed_page, layer_type, chunk_index
           FROM book_chunks
           WHERE book_id = ? AND ${conditionSql}`,
          )
          .all(bookId, ...conditionParams) as Array<{
          id: string;
          physical_page: number;
          printed_page: string;
          layer_type: string;
          chunk_index: number;
        }>;
        const updateChunk = db.prepare(
          `UPDATE book_chunks
         SET id = ?, physical_page = ?, printed_page = ?
         WHERE id = ?`,
        );
        const updateFts = hasChunksFts
          ? db.prepare(
              `UPDATE book_chunks_fts SET chunk_id = ? WHERE book_id = ? AND chunk_id = ?`,
            )
          : null;
        const updateEmb = hasChunkEmbeddings
          ? db.prepare(
              `UPDATE chunk_embeddings SET chunk_id = ? WHERE book_id = ? AND chunk_id = ?`,
            )
          : null;

        for (const row of rows) {
          const nextPage = row.physical_page + deltaValue;
          const oldLogicalPage =
            oldPageExpr === 'raw'
              ? row.physical_page
              : row.physical_page - SHIFT_TEMP;
          const expectedOldId = `${bookId}:${row.physical_page}:${row.layer_type}:${row.chunk_index}`;
          const nextId =
            row.id === expectedOldId
              ? `${bookId}:${nextPage}:${row.layer_type}:${row.chunk_index}`
              : row.id;
          const nextPrinted =
            oldPageExpr === 'shifted' &&
            row.printed_page === String(oldLogicalPage)
              ? String(nextPage)
              : row.printed_page;
          updateChunk.run(nextId, nextPage, nextPrinted, row.id);
          if (nextId !== row.id) {
            updateFts?.run(nextId, bookId, row.id);
            updateEmb?.run(nextId, bookId, row.id);
          }
        }
      };

      // Snapshot existing notes within [oldStart, oldEnd] before any shifts run.
      const spineNotes = db
        .prepare(
          `SELECT id, anchor_kind, physical_page, layer_type,
                start_offset, end_offset, quote, context_before, context_after
         FROM notes
         WHERE book_id = ? AND physical_page BETWEEN ? AND ?`,
        )
        .all(bookId, oldStart, oldEnd) as unknown as SpineNoteRow[];

      // Phase 1: shift trailing composite-PK/unique tables above SHIFT_TEMP (+1,000,000)
      // Shift book_chunks FIRST so invalidate_page_UPDATE triggers on book_pages do not wipe trailing chunks/embeddings.
      if (delta !== 0) {
        shiftChunksPhase('physical_page >= ?', [afterPage], SHIFT_TEMP, 'raw');
        db.prepare(
          `UPDATE book_page_blocks
         SET physical_page = physical_page + ?
         WHERE book_id = ? AND physical_page >= ?`,
        ).run(SHIFT_TEMP, bookId, afterPage);
        if (tableExists(db, 'book_page_word_boxes')) {
          db.prepare(
            `UPDATE book_page_word_boxes
           SET physical_page = physical_page + ?
           WHERE book_id = ? AND physical_page >= ?`,
          ).run(SHIFT_TEMP, bookId, afterPage);
        }
        db.prepare(
          `UPDATE book_pages
         SET physical_page = physical_page + ?
         WHERE book_id = ? AND physical_page >= ?`,
        ).run(SHIFT_TEMP, bookId, afterPage);
      }

      // Remove old spine chunks/pages/blocks/word-boxes and spine-scoped media assets.
      if (hasChunks) {
        if (hasChunksFts) {
          db.prepare(
            `DELETE FROM book_chunks_fts
           WHERE book_id = ? AND chunk_id IN (
             SELECT id FROM book_chunks WHERE book_id = ? AND physical_page BETWEEN ? AND ?
           )`,
          ).run(bookId, bookId, oldStart, oldEnd);
        }
        db.prepare(
          `DELETE FROM book_chunks WHERE book_id = ? AND physical_page BETWEEN ? AND ?`,
        ).run(bookId, oldStart, oldEnd);
      }
      if (tableExists(db, 'book_page_word_boxes')) {
        db.prepare(
          `DELETE FROM book_page_word_boxes WHERE book_id = ? AND physical_page BETWEEN ? AND ?`,
        ).run(bookId, oldStart, oldEnd);
      }
      db.prepare(
        `DELETE FROM book_page_blocks WHERE book_id = ? AND physical_page BETWEEN ? AND ?`,
      ).run(bookId, oldStart, oldEnd);
      db.prepare(
        `DELETE FROM book_pages WHERE book_id = ? AND physical_page BETWEEN ? AND ?`,
      ).run(bookId, oldStart, oldEnd);
      db.prepare(
        `DELETE FROM book_media_assets
       WHERE book_id = ?
         AND (
           (asset_kind = 'footnote' AND logical_key LIKE ? ESCAPE '\\')
           OR (asset_kind = 'image' AND physical_page BETWEEN ? AND ?)
         )`,
      ).run(bookId, `${escapeSqlLikePattern(spineItemId)}#%`, oldStart, oldEnd);

      // Shift trailing media assets BEFORE inserting new spine assets to avoid double-shifting.
      if (delta !== 0) {
        db.prepare(
          `UPDATE book_media_assets
         SET physical_page = physical_page + ?
         WHERE book_id = ? AND physical_page >= ?`,
        ).run(delta, bookId, afterPage);
      }

      // Insert replacement virtual pages, blocks, and spine media assets.
      const insertPage = db.prepare(
        `INSERT INTO book_pages (
         book_id, physical_page, layer_type, printed_page,
         canonical_text, paragraphs_json, has_native_text, char_count,
         width, height, has_visual_figures, spine_item_id, extracted_at
       )
       VALUES (?, ?, 'native', ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
      );
      const insertBlock = db.prepare(
        `INSERT INTO book_page_blocks (
         book_id, physical_page, layer_type,
         has_stitched_next_prefix, skipped_head_end_offset,
         blocks_json, schema_ver, updated_at
       )
       VALUES (?, ?, 'native', 0, 0, ?, ?, ?)`,
      );

      for (const page of newPages) {
        insertPage.run(
          bookId,
          page.physicalPage,
          page.printedPage,
          page.canonicalText,
          JSON.stringify(page.paragraphs),
          page.canonicalText.trim().length > 0 ? 1 : 0,
          page.canonicalText.length,
          page.hasVisualFigures ? 1 : 0,
          page.spineItemId,
          nowIso,
        );
        insertBlock.run(
          bookId,
          page.physicalPage,
          JSON.stringify(page.blocks),
          PAGE_BLOCKS_SCHEMA_VER,
          nowIso,
        );
      }

      const upsertAsset = db.prepare(
        `INSERT INTO book_media_assets (
         id, book_id, asset_kind, logical_key, physical_page,
         mime_type, derived_rel_path, alt_or_caption, footnote_text,
         width, height, created_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (book_id, asset_kind, logical_key) DO UPDATE SET
         physical_page = excluded.physical_page,
         mime_type = excluded.mime_type,
         derived_rel_path = excluded.derived_rel_path,
         alt_or_caption = excluded.alt_or_caption,
         footnote_text = excluded.footnote_text,
         width = excluded.width,
         height = excluded.height`,
      );

      const imagePageShift = oldStart - initialOldStart;
      for (const img of parsed.images) {
        upsertAsset.run(
          `asset_${randomBytes(8).toString('hex')}`,
          bookId,
          'image',
          img.logicalKey,
          img.physicalPage + imagePageShift,
          img.mimeType,
          imageRelPaths.get(img.logicalKey) ?? null,
          img.altOrCaption,
          null,
          img.width,
          img.height,
          nowIso,
        );
      }
      for (const fn of parsed.footnotes) {
        upsertAsset.run(
          `asset_${randomBytes(8).toString('hex')}`,
          bookId,
          'footnote',
          fn.logicalKey,
          fn.physicalPage + imagePageShift,
          null,
          null,
          null,
          fn.footnoteText,
          null,
          null,
          nowIso,
        );
      }

      // Phase 2: shift trailing composite-PK/unique tables back down by (-SHIFT_TEMP + delta).
      // Again shift book_chunks BEFORE book_pages to avoid triggering invalidate_page_UPDATE on trailing chunks.
      if (delta !== 0) {
        const shiftBack = -SHIFT_TEMP + delta;
        shiftChunksPhase(
          'physical_page >= ?',
          [SHIFT_TEMP],
          shiftBack,
          'shifted',
        );
        db.prepare(
          `UPDATE book_page_blocks
         SET physical_page = physical_page + ?
         WHERE book_id = ? AND physical_page >= ?`,
        ).run(shiftBack, bookId, SHIFT_TEMP);
        if (tableExists(db, 'book_page_word_boxes')) {
          db.prepare(
            `UPDATE book_page_word_boxes
           SET physical_page = physical_page + ?
           WHERE book_id = ? AND physical_page >= ?`,
          ).run(shiftBack, bookId, SHIFT_TEMP);
        }
        db.prepare(
          `UPDATE book_pages
         SET printed_page = CASE
               WHEN printed_page = CAST(physical_page - ? AS TEXT)
                 THEN CAST(physical_page + ? AS TEXT)
               ELSE printed_page
             END,
             physical_page = physical_page + ?
         WHERE book_id = ? AND physical_page >= ?`,
        ).run(SHIFT_TEMP, shiftBack, shiftBack, bookId, SHIFT_TEMP);

        // Shift trailing scalar page columns (>= afterPage).
        db.prepare(
          `UPDATE notes
         SET printed_page = CASE
               WHEN printed_page = CAST(physical_page AS TEXT)
                 THEN CAST(physical_page + ? AS TEXT)
               ELSE printed_page
             END,
             physical_page = physical_page + ?,
             updated_at = ?
         WHERE book_id = ? AND physical_page >= ?`,
        ).run(delta, delta, nowIso, bookId, afterPage);

        db.prepare(
          `UPDATE book_chapters
         SET start_physical_page = CASE
               WHEN start_physical_page >= ? THEN MAX(1, start_physical_page + ?)
               ELSE start_physical_page
             END,
             end_physical_page = CASE
               WHEN end_physical_page >= ? THEN MAX(1, end_physical_page + ?)
               ELSE end_physical_page
             END,
             start_printed_page = CASE
               WHEN start_physical_page >= ? AND start_printed_page = CAST(start_physical_page AS TEXT)
                 THEN CAST(MAX(1, start_physical_page + ?) AS TEXT)
               ELSE start_printed_page
             END,
             end_printed_page = CASE
               WHEN end_physical_page >= ? AND end_printed_page = CAST(end_physical_page AS TEXT)
                 THEN CAST(MAX(1, end_physical_page + ?) AS TEXT)
               ELSE end_printed_page
             END,
             prep_start_physical_page = CASE
               WHEN prep_start_physical_page IS NOT NULL AND prep_start_physical_page >= ?
                 THEN MAX(1, prep_start_physical_page + ?)
               ELSE prep_start_physical_page
             END,
             prep_end_physical_page = CASE
               WHEN prep_end_physical_page IS NOT NULL AND prep_end_physical_page >= ?
                 THEN MAX(
                   COALESCE(
                     CASE
                       WHEN prep_start_physical_page >= ? THEN MAX(1, prep_start_physical_page + ?)
                       ELSE prep_start_physical_page
                     END,
                     1
                   ),
                   prep_end_physical_page + ?
                 )
               ELSE prep_end_physical_page
             END
         WHERE book_id = ?`,
        ).run(
          afterPage,
          delta,
          oldEnd,
          delta,
          afterPage,
          delta,
          oldEnd,
          delta,
          afterPage,
          delta,
          oldEnd,
          afterPage,
          delta,
          delta,
          bookId,
        );

        if (tableExists(db, 'reading_units')) {
          db.prepare(
            `UPDATE reading_units
           SET start_physical_page = CASE
                 WHEN start_physical_page >= ? THEN MAX(1, start_physical_page + ?)
                 ELSE start_physical_page
               END,
               end_physical_page = CASE
                 WHEN end_physical_page >= ? THEN MAX(1, end_physical_page + ?)
                 ELSE end_physical_page
               END
           WHERE book_id = ?`,
          ).run(afterPage, delta, oldEnd, delta, bookId);
        }

        if (tableExists(db, 'reading_progress')) {
          db.prepare(
            `UPDATE reading_progress
           SET current_physical_page = MIN(
                 ?,
                 MAX(1, CASE
                   WHEN current_physical_page >= ? THEN current_physical_page + ?
                   ELSE current_physical_page
                 END)
               ),
               updated_at = ?
           WHERE book_id = ?`,
          ).run(newBookPageCount, afterPage, delta, nowIso, bookId);
        }

        db.prepare(
          `UPDATE books SET page_count = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
        ).run(newBookPageCount, nowIso, bookId);

        // Shift embedded JSON anchor / JumpCard columns across all active tables.
        shiftJsonColumn(db, {
          table: 'reading_units',
          idCol: 'id',
          jsonCol: 'start_anchor_json',
          whereSql: 'book_id = ?',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'reading_units',
          idCol: 'id',
          jsonCol: 'end_anchor_json',
          whereSql: 'book_id = ?',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'knowledge_objects',
          idCol: 'id',
          jsonCol: 'anchors_json',
          whereSql: 'book_id = ?',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'knowledge_edges',
          idCol: 'id',
          jsonCol: 'evidence_anchor_json',
          whereSql: 'book_id = ?',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'argument_clusters',
          idCol: 'id',
          jsonCol: 'anchors_json',
          whereSql: 'book_id = ?',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'questions',
          idCol: 'id',
          jsonCol: 'evidence_anchors_json',
          whereSql: 'book_id = ?',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'chapter_prep_states',
          idCol: 'chapter_id',
          jsonCol: 'pre_reading_map_json',
          whereSql: 'book_id = ? AND pre_reading_map_json IS NOT NULL',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'chapter_prep_states',
          idCol: 'chapter_id',
          jsonCol: 'companion_lesson_json',
          whereSql: 'book_id = ? AND companion_lesson_json IS NOT NULL',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'companion_messages',
          idCol: 'id',
          jsonCol: 'structured_payload_json',
          whereSql:
            'thread_id IN (SELECT id FROM companion_threads WHERE book_id = ?)',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'companion_messages',
          idCol: 'id',
          jsonCol: 'cursor_snapshot_json',
          whereSql:
            'thread_id IN (SELECT id FROM companion_threads WHERE book_id = ?)',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'checkpoint_messages',
          idCol: 'id',
          jsonCol: 'evidence_anchors_json',
          whereSql: 'book_id = ?',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'quiz_items',
          idCol: 'id',
          jsonCol: 'evidence_anchors_json',
          whereSql: 'book_id = ?',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'quiz_items',
          idCol: 'id',
          jsonCol: 'jump_cards_json',
          whereSql: 'book_id = ?',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'chat_messages',
          idCol: 'id',
          jsonCol: 'jump_cards_json',
          whereSql:
            'thread_id IN (SELECT id FROM chat_threads WHERE book_id = ?)',
          params: [bookId],
          afterPage,
          delta,
        });
        shiftJsonColumn(db, {
          table: 'chat_messages',
          idCol: 'id',
          jsonCol: 'citations_json',
          whereSql:
            'thread_id IN (SELECT id FROM chat_threads WHERE book_id = ?)',
          params: [bookId],
          afterPage,
          delta,
        });
        // Library-scoped threads (book_id IS NULL): only shift items matching this bookId.
        shiftJsonColumn(db, {
          table: 'chat_messages',
          idCol: 'id',
          jsonCol: 'jump_cards_json',
          whereSql:
            'thread_id IN (SELECT id FROM chat_threads WHERE book_id IS NULL)',
          params: [],
          afterPage,
          delta,
          targetBookId: bookId,
        });
        shiftJsonColumn(db, {
          table: 'chat_messages',
          idCol: 'id',
          jsonCol: 'citations_json',
          whereSql:
            'thread_id IN (SELECT id FROM chat_threads WHERE book_id IS NULL)',
          params: [],
          afterPage,
          delta,
          targetBookId: bookId,
        });
      }

      // Re-anchor spine-internal notes using shared 4-stage anchor-engine.
      const updateAnchoredNote = db.prepare(
        `UPDATE notes
       SET physical_page = ?, printed_page = ?, start_offset = ?, end_offset = ?,
           anchor_status = 'anchored', updated_at = ?
       WHERE id = ?`,
      );
      const updateNeedsReanchorNote = db.prepare(
        `UPDATE notes
       SET physical_page = ?, printed_page = ?, anchor_status = 'needs_reanchor',
           updated_at = ?
       WHERE id = ?`,
      );

      for (const note of spineNotes) {
        if (note.anchor_kind === 'quote') {
          const result = reanchorSpineNote(note, newPages, oldStart, newEnd);
          if (result.status === 'anchored') {
            updateAnchoredNote.run(
              result.physicalPage,
              String(result.physicalPage),
              result.startOffset,
              result.endOffset,
              nowIso,
              note.id,
            );
            reanchoredNotesCount += 1;
          } else {
            updateNeedsReanchorNote.run(
              result.physicalPage,
              String(result.physicalPage),
              nowIso,
              note.id,
            );
            needsReanchorCount += 1;
          }
        } else if (note.physical_page !== null && note.physical_page > newEnd) {
          db.prepare(
            `UPDATE notes
           SET physical_page = ?, printed_page = ?, updated_at = ?
           WHERE id = ?`,
          ).run(newEnd, String(newEnd), nowIso, note.id);
        }
      }

      // Rebuild chunks + FTS entries for the reparsed spine pages.
      if (hasChunks) {
        const insertChunk = db.prepare(
          `INSERT INTO book_chunks (
           id, book_id, chapter_id, physical_page, printed_page, layer_type,
           chunk_index, start_offset, end_offset, text, content_hash, created_at
         )
         VALUES (?, ?, ?, ?, ?, 'native', ?, ?, ?, ?, ?, ?)`,
        );
        const insertChunkFts = hasChunksFts
          ? db.prepare(
              `INSERT INTO book_chunks_fts (chunk_id, book_id, tokens) VALUES (?, ?, ?)`,
            )
          : null;
        const findChapter = db.prepare(
          `SELECT id FROM book_chapters
         WHERE book_id = ? AND ? BETWEEN start_physical_page AND end_physical_page
         ORDER BY level DESC, chapter_index DESC LIMIT 1`,
        );

        for (const page of newPages) {
          if (page.canonicalText.trim().length === 0) {
            continue;
          }
          const chapterRow = findChapter.get(bookId, page.physicalPage) as
            { id: string } | undefined;
          const chunks = splitPageForChunks(
            page.canonicalText,
            page.paragraphs,
          );
          chunks.forEach((chunk, index) => {
            const chunkId = `${bookId}:${page.physicalPage}:native:${index}`;
            insertChunk.run(
              chunkId,
              bookId,
              chapterRow?.id ?? null,
              page.physicalPage,
              page.printedPage,
              index,
              chunk.startOffset,
              chunk.endOffset,
              chunk.text,
              createHash('sha256').update(chunk.text).digest('hex'),
              nowIso,
            );
            insertChunkFts?.run(chunkId, bookId, tokenizeForFts(chunk.text));
          });
        }
      }
    });
  } catch (err) {
    for (const absPath of newlyWrittenImagePaths) {
      try {
        unlinkSync(absPath);
      } catch {
        // Ignore cleanup failure for already-removed temp/new image files.
      }
    }
    throw err;
  }

  return {
    bookId,
    spineItemId,
    oldSpineStartPage: oldStart,
    oldSpineEndPage: oldEnd,
    oldSpinePageCount,
    newSpinePageCount,
    delta,
    bookPageCount: newBookPageCount,
    reanchoredNotesCount,
    needsReanchorCount,
  };
}
