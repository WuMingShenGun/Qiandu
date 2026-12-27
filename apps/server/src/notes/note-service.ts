import {
  cropUrl,
  validateRegionCropInput,
  type RegionCropService,
} from './region-crop-service.ts';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  canonicalizeAnchorText,
  relocateQuoteAnchor,
  NOTE_CATEGORIES,
  NOTE_UNDO_WINDOW_MS,
  noteSearchSnippets,
  type NotesListResponse,
  type NotesQueryParams,
  type AnchorStatus,
  type ApiErrorCode,
  type BookNotesListResponse,
  type ChapterAnchor,
  type Clock,
  type CreateNoteRequest,
  type DeleteNoteResponse,
  type ErrorCategory,
  type NoteAnchor,
  type NoteAiDraftRecord,
  type NoteCategory,
  type NoteCategorySource,
  type NoteRecord,
  type NoteType,
  type RegionAnchor,
  type QuoteAnchor,
  type ReanchorNoteRequest,
  type RelocationStage,
  type TextLayerType,
  type UndoDeleteNoteResponse,
  type UpdateNoteRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { installNoteIndex } from '../retrieval/local-index.ts';
import { searchLocalNotes } from '../retrieval/hybrid-retrieval.ts';
import type { NoteBackgroundAiService } from './note-background-ai-service.ts';

export class NoteServiceError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly category: ErrorCategory;
  readonly retryable: boolean;

  constructor(options: {
    readonly statusCode: number;
    readonly code: ApiErrorCode;
    readonly message: string;
    readonly category?: ErrorCategory;
    readonly retryable?: boolean;
  }) {
    super(options.message);
    this.name = 'NoteServiceError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.category = options.category ?? 'network';
    this.retryable = options.retryable ?? false;
  }
}

function validationError(message: string): NoteServiceError {
  return new NoteServiceError({
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    message,
    category: 'network',
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const VALID_CATEGORY_SET: ReadonlySet<string> = new Set(NOTE_CATEGORIES);

function validateCategoryValue(raw: unknown): NoteCategory | null {
  if (raw === null) return null;
  if (typeof raw === 'string' && VALID_CATEGORY_SET.has(raw)) {
    return raw as NoteCategory;
  }
  throw validationError(
    `Field "category" must be null or one of: ${NOTE_CATEGORIES.join(', ')}.`,
  );
}

export function validateQuoteAnchorPayload(raw: unknown): QuoteAnchor {
  if (!isPlainRecord(raw)) {
    throw validationError('Field "anchor" must be an object.');
  }
  if (raw['kind'] !== 'quote') {
    throw validationError('Field "anchor.kind" must be "quote".');
  }

  const physicalPage = raw['physicalPage'];
  if (
    typeof physicalPage !== 'number' ||
    !Number.isInteger(physicalPage) ||
    physicalPage < 1
  ) {
    throw validationError(
      'Field "anchor.physicalPage" must be an integer >= 1.',
    );
  }

  const printedPage = raw['printedPage'];
  if (typeof printedPage !== 'string') {
    throw validationError('Field "anchor.printedPage" must be a string.');
  }

  const layerType = raw['layerType'];
  if (layerType !== 'native' && layerType !== 'ocr') {
    throw validationError(
      'Field "anchor.layerType" must be "native" or "ocr".',
    );
  }

  const startOffset = raw['startOffset'];
  if (
    typeof startOffset !== 'number' ||
    !Number.isInteger(startOffset) ||
    startOffset < 0
  ) {
    throw validationError(
      'Field "anchor.startOffset" must be an integer >= 0.',
    );
  }

  const endOffset = raw['endOffset'];
  if (
    typeof endOffset !== 'number' ||
    !Number.isInteger(endOffset) ||
    endOffset <= startOffset
  ) {
    throw validationError(
      'Field "anchor.endOffset" must be an integer > anchor.startOffset.',
    );
  }

  const quote = raw['quote'];
  if (typeof quote !== 'string' || canonicalizeAnchorText(quote).length < 1) {
    throw validationError('Field "anchor.quote" must be a non-empty string.');
  }

  const contextBefore = raw['contextBefore'];
  if (typeof contextBefore !== 'string') {
    throw validationError('Field "anchor.contextBefore" must be a string.');
  }

  const contextAfter = raw['contextAfter'];
  if (typeof contextAfter !== 'string') {
    throw validationError('Field "anchor.contextAfter" must be a string.');
  }

  return {
    kind: 'quote',
    physicalPage,
    printedPage,
    layerType,
    startOffset,
    endOffset,
    quote,
    contextBefore,
    contextAfter,
  };
}

function validateMarginAnchorPayload(
  raw: unknown,
): QuoteAnchor | ChapterAnchor | RegionAnchor {
  if (!isPlainRecord(raw)) {
    throw validationError('Field "anchor" must be an object.');
  }
  const kind = raw['kind'];
  if (kind === 'quote') {
    return validateQuoteAnchorPayload(raw);
  }
  if (kind === 'chapter') {
    const chapterId = raw['chapterId'];
    if (typeof chapterId !== 'string' || chapterId.trim().length === 0) {
      throw validationError(
        'Field "anchor.chapterId" must be a non-empty string.',
      );
    }
    return { kind: 'chapter', chapterId: chapterId.trim() };
  }
  if (kind === 'region') {
    const { physicalPage, regionBox } = validateRegionCropInput(
      raw,
      Number.MAX_SAFE_INTEGER,
    );
    const chapterId = raw.chapterId;
    if (
      chapterId != null &&
      (typeof chapterId !== 'string' || !chapterId.trim())
    )
      throw validationError('Invalid chapterId.');
    return { kind: 'region', physicalPage, regionBox, chapterId };
  }
  throw validationError(
    'Field "anchor.kind" for margin notes must be "quote", "chapter", or "region".',
  );
}

export function validateCreateNotePayload(
  bookId: string,
  raw: unknown,
): CreateNoteRequest {
  if (!isPlainRecord(raw)) {
    throw validationError('Note payload must be a JSON object.');
  }

  const type = raw['type'];
  if (type === 'insight') {
    throw validationError(
      'type=insight is reserved for P2 post-reading dialogs.',
    );
  }
  if (type !== 'margin') {
    throw validationError('Field "type" must be "margin".');
  }

  let body: string | undefined;
  if ('body' in raw && raw['body'] !== undefined) {
    if (typeof raw['body'] !== 'string') {
      throw validationError('Field "body" must be a string.');
    }
    body = raw['body'];
  }

  let category: NoteCategory | null | undefined;
  if ('category' in raw && raw['category'] !== undefined) {
    category = validateCategoryValue(raw['category']);
  }

  const anchor = validateMarginAnchorPayload(raw['anchor']);
  const clientRequestId = raw['clientRequestId'];
  const cropImagePath = raw['cropImagePath'];
  if (
    clientRequestId !== undefined &&
    (typeof clientRequestId !== 'string' ||
      !clientRequestId.trim() ||
      clientRequestId.length > 128)
  ) {
    throw validationError(
      'Field "clientRequestId" must be a string of at most 128 characters.',
    );
  }
  if (
    cropImagePath !== undefined &&
    (anchor.kind !== 'region' ||
      typeof cropImagePath !== 'string' ||
      cropImagePath.length > 1024)
  ) {
    throw validationError(
      'Field "cropImagePath" must be a valid relative path.',
    );
  }

  return {
    bookId,
    type: 'margin',
    ...(body !== undefined ? { body } : {}),
    ...(category !== undefined ? { category } : {}),
    anchor,
    ...(typeof clientRequestId === 'string' ? { clientRequestId } : {}),
    ...(typeof cropImagePath === 'string' ? { cropImagePath } : {}),
  };
}

export function validateUpdateNotePayload(raw: unknown): UpdateNoteRequest {
  if (!isPlainRecord(raw)) {
    throw validationError('Update note payload must be a JSON object.');
  }

  let body: string | undefined;
  if ('body' in raw && raw['body'] !== undefined) {
    if (typeof raw['body'] !== 'string') {
      throw validationError('Field "body" must be a string.');
    }
    body = raw['body'];
  }

  const hasCategory = 'category' in raw && raw['category'] !== undefined;
  const category = hasCategory
    ? validateCategoryValue(raw['category'])
    : undefined;

  return {
    ...(body !== undefined ? { body } : {}),
    ...(hasCategory ? { category } : {}),
  };
}

function constantTimeTokenMatch(
  expected: string | null,
  provided: string,
): boolean {
  if (expected === null) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

interface NoteServiceDeps {
  readonly regions?: RegionCropService;
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly background?: NoteBackgroundAiService;
}

const NOTE_SELECT = `SELECT n.*, d.category AS draft_category, d.title AS draft_title,
  d.summary AS draft_summary, d.citations_json, d.model_display_name, d.vision_used,
  d.created_at AS draft_created_at, d.updated_at AS draft_updated_at
  FROM notes n LEFT JOIN note_ai_drafts d ON d.note_id=n.id AND d.book_id=n.book_id`;

interface NoteRow {
  readonly id: string;
  readonly book_id: string;
  readonly type: NoteType;
  readonly body: string;
  readonly category: NoteCategory | null;
  readonly category_source: NoteCategorySource | null;
  readonly draft_category?: NoteAiDraftRecord['category'] | null;
  readonly draft_title?: string;
  readonly draft_summary?: string;
  readonly citations_json?: string;
  readonly model_display_name?: string | null;
  readonly vision_used?: number;
  readonly draft_created_at?: string;
  readonly draft_updated_at?: string;
  readonly anchor_kind: 'quote' | 'chapter' | 'book' | 'region';
  readonly region_box_json?: string | null;
  readonly crop_image_path?: string | null;
  readonly physical_page: number | null;
  readonly printed_page: string | null;
  readonly layer_type: TextLayerType | null;
  readonly start_offset: number | null;
  readonly end_offset: number | null;
  readonly quote: string | null;
  readonly context_before: string | null;
  readonly context_after: string | null;
  readonly chapter_id: string | null;
  readonly anchor_status: AnchorStatus;
  readonly deleted_at: string | null;
  readonly undo_token: string | null;
  readonly undo_expires_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

function rowToNoteRecord(
  row: NoteRow,
): NoteRecord & Required<Pick<NoteRecord, 'categorySource' | 'aiDraft'>> {
  let anchor: NoteAnchor;
  if (row.anchor_kind === 'quote') {
    anchor = {
      kind: 'quote',
      physicalPage: row.physical_page!,
      printedPage: row.printed_page!,
      layerType: row.layer_type!,
      startOffset: row.start_offset!,
      endOffset: row.end_offset!,
      quote: row.quote!,
      contextBefore: row.context_before ?? '',
      contextAfter: row.context_after ?? '',
    };
  } else if (row.anchor_kind === 'chapter' && row.chapter_id !== null) {
    anchor = { kind: 'chapter', chapterId: row.chapter_id };
  } else if (row.anchor_kind === 'region' && row.physical_page !== null) {
    const regionBox: RegionAnchor['regionBox'] = JSON.parse(
      row.region_box_json!,
    );
    anchor = {
      kind: 'region',
      physicalPage: row.physical_page,
      regionBox,
      ...(row.chapter_id ? { chapterId: row.chapter_id } : {}),
    };
  } else {
    // Degrade cleanly if book_chapters was re-parsed and ON DELETE SET NULL cleared chapter_id
    anchor = { kind: 'book' };
  }

  return {
    id: row.id,
    bookId: row.book_id,
    type: row.type,
    body: row.body,
    category: row.category,
    categorySource: row.category_source ?? (row.category ? 'manual' : null),
    aiDraft: row.draft_category
      ? {
          noteId: row.id,
          bookId: row.book_id,
          category: row.draft_category,
          title: row.draft_title!,
          summary: row.draft_summary!,
          citations: JSON.parse(row.citations_json!),
          modelDisplayName: row.model_display_name ?? null,
          visionUsed: row.vision_used === 1,
          createdAt: row.draft_created_at!,
          updatedAt: row.draft_updated_at!,
        }
      : null,
    anchor,
    regionBox: anchor.kind === 'region' ? anchor.regionBox : null,
    cropImageUrl: row.crop_image_path
      ? cropUrl(row.book_id, row.crop_image_path.split('/').at(-1)!)
      : null,
    anchorStatus: row.anchor_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getPageCanonicalText(
  db: DatabaseSync,
  bookId: string,
  physicalPage: number,
  layerType: TextLayerType,
): string | null {
  const row = db
    .prepare(
      `SELECT canonical_text FROM book_pages
       WHERE book_id = ? AND physical_page = ? AND layer_type = ?`,
    )
    .get(bookId, physicalPage, layerType) as
    { readonly canonical_text: string } | undefined;
  if (!row) return null;
  return canonicalizeAnchorText(row.canonical_text);
}

// Text anchors stay synchronous for existing service callers. Crops require async Poppler I/O.
type TextNoteRequest = CreateNoteRequest & {
  anchor: QuoteAnchor | ChapterAnchor;
};
export interface NoteService {
  readonly regions?: RegionCropService;
  createNote(bookId: string, req: TextNoteRequest): NoteRecord;
  createNote(
    bookId: string,
    req: CreateNoteRequest,
  ): NoteRecord | Promise<NoteRecord>;
  restoreNote(
    noteId: string,
    undoToken: string,
  ): Promise<UndoDeleteNoteResponse>;

  saveInsightInTx(bookId: string, body: string, anchor: NoteAnchor): NoteRecord;
  createNotesBatch(
    bookId: string,
    items: readonly TextNoteRequest[],
  ): NoteRecord[];
  createNotesBatch(
    bookId: string,
    items: readonly CreateNoteRequest[],
  ): NoteRecord[] | Promise<NoteRecord[]>;
  listBookNotes(bookId: string): BookNotesListResponse;
  listNotes(query: NotesQueryParams): NotesListResponse;
  getNote(noteId: string): NoteRecord;
  updateNote(noteId: string, req: UpdateNoteRequest): NoteRecord;
  reanchorNote(noteId: string, req: ReanchorNoteRequest): NoteRecord;
  deleteNote(noteId: string): DeleteNoteResponse;
  undoDeleteNote(noteId: string, undoToken: string): UndoDeleteNoteResponse;
  relocateBookNotes(bookId: string, layerType: TextLayerType): void;
  purgeExpiredUndoRows(): number;
}

export function createNoteService({
  db,
  clock,
  background,
  regions,
}: NoteServiceDeps): NoteService {
  installNoteIndex(db);
  function requireNote(noteId: string): NoteRow {
    const row = db
      .prepare(
        `${NOTE_SELECT}
         INNER JOIN books b ON b.id = n.book_id
         WHERE n.id = ? AND n.deleted_at IS NULL AND b.deleted_at IS NULL`,
      )
      .get(noteId) as unknown as NoteRow | undefined;
    if (!row) {
      throw new NoteServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Note not found: ${noteId}`,
        category: 'network',
      });
    }
    return row;
  }

  function requireBookExists(bookId: string): void {
    const row = db
      .prepare(`SELECT id FROM books WHERE id = ? AND deleted_at IS NULL`)
      .get(bookId) as { id: string } | undefined;
    if (!row) {
      throw new NoteServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Book not found: ${bookId}`,
        category: 'network',
      });
    }
  }

  function requireChapterBelongsToBook(
    chapterId: string,
    bookId: string,
  ): void {
    const row = db
      .prepare(`SELECT id FROM book_chapters WHERE id = ? AND book_id = ?`)
      .get(chapterId, bookId) as { id: string } | undefined;
    if (!row) {
      throw new NoteServiceError({
        statusCode: 422,
        code: 'VALIDATION_ERROR',
        message: `Chapter ${chapterId} does not belong to book ${bookId}`,
        category: 'network',
      });
    }
  }

  function validateAndRelocateQuoteAnchor(
    bookId: string,
    anchor: QuoteAnchor,
  ): {
    canonical: string;
    status: AnchorStatus;
    stage: RelocationStage;
    startOffset: number;
    endOffset: number;
  } {
    const canonical = getPageCanonicalText(
      db,
      bookId,
      anchor.physicalPage,
      anchor.layerType,
    );
    if (canonical === null) {
      throw new NoteServiceError({
        statusCode: 422,
        code: 'VALIDATION_ERROR',
        message: `Page ${anchor.physicalPage} (${anchor.layerType}) not found for book ${bookId}`,
        category: 'network',
      });
    }

    const result = relocateQuoteAnchor({
      anchor: {
        physicalPage: anchor.physicalPage,
        printedPage: anchor.printedPage,
        layerType: anchor.layerType,
        startOffset: anchor.startOffset,
        endOffset: anchor.endOffset,
        quote: anchor.quote,
        contextBefore: anchor.contextBefore,
        contextAfter: anchor.contextAfter,
      },
      pageCanonicalText: canonical,
      pageLayerType: anchor.layerType,
    });

    if (result.status === 'needs_reanchor') {
      throw new NoteServiceError({
        statusCode: 422,
        code: 'ANCHOR_RELOCATE_FAILED',
        message: 'Anchor could not be located in the target page text.',
        category: 'network',
      });
    }

    return {
      canonical,
      status: result.status,
      stage: result.stage,
      startOffset: result.startOffset,
      endOffset: result.endOffset,
    };
  }

  function insertNote(
    id: string,
    bookId: string,
    req: CreateNoteRequest,
    nowIso: string,
  ): NoteRow {
    const anchor = req.anchor;
    const body = req.body?.trim() ?? '';
    const category = req.category ?? null;

    if (anchor.kind === 'quote') {
      // Validates page exists, relocates, and persists the relocated offsets
      const relocated = validateAndRelocateQuoteAnchor(bookId, anchor);

      db.prepare(
        `INSERT INTO notes (
           id, book_id, type, body, category, category_source,
           anchor_kind, physical_page, printed_page, layer_type,
           start_offset, end_offset, quote, context_before, context_after,
           anchor_status, created_at, updated_at
         ) VALUES (?, ?, 'margin', ?, ?, ?, 'quote', ?, ?, ?, ?, ?, ?, ?, ?, 'anchored', ?, ?)`,
      ).run(
        id,
        bookId,
        body,
        category,
        category ? 'manual' : null,
        anchor.physicalPage,
        anchor.printedPage,
        anchor.layerType,
        relocated.startOffset,
        relocated.endOffset,
        anchor.quote,
        anchor.contextBefore,
        anchor.contextAfter,
        nowIso,
        nowIso,
      );
    } else if (anchor.kind === 'region') {
      if (anchor.chapterId)
        requireChapterBelongsToBook(anchor.chapterId, bookId);
      if (!req.cropImagePath || !regions)
        throw validationError('Missing region crop.');
      // Earlier batch entries may have lost their last reference while another page rendered.
      regions.requireFile(bookId, req.cropImagePath.split('/').at(-1)!);
      db.prepare(
        `INSERT INTO notes (id, book_id, type, body, category, category_source,
           anchor_kind, physical_page, chapter_id, region_box_json, crop_image_path,
           anchor_status, created_at, updated_at)
       VALUES (?,?,'margin',?,?,?,'region',?,?,?,?,'anchored',?,?)`,
      ).run(
        id,
        bookId,
        body,
        category,
        category ? 'manual' : null,
        anchor.physicalPage,
        anchor.chapterId ?? null,
        JSON.stringify(anchor.regionBox),
        req.cropImagePath,
        nowIso,
        nowIso,
      );
    } else {
      requireChapterBelongsToBook(anchor.chapterId, bookId);

      db.prepare(
        `INSERT INTO notes (
           id, book_id, type, body, category, category_source,
           anchor_kind, chapter_id,
           anchor_status, created_at, updated_at
         ) VALUES (?, ?, 'margin', ?, ?, ?, 'chapter', ?, 'anchored', ?, ?)`,
      ).run(
        id,
        bookId,
        body,
        category,
        category ? 'manual' : null,
        anchor.chapterId,
        nowIso,
        nowIso,
      );
    }

    if (req.clientRequestId)
      db.prepare('UPDATE notes SET client_request_id=? WHERE id=?').run(
        req.clientRequestId,
        id,
      );
    return db
      .prepare(`SELECT * FROM notes WHERE id = ?`)
      .get(id) as unknown as NoteRow;
  }

  function cleanupUnusedCrops(
    crops: readonly { readonly bookId: string; readonly path: string }[],
  ): void {
    if (!regions || !db.isOpen || crops.length === 0) return;
    for (const crop of crops) {
      regions.removeUnused(crop.bookId, crop.path);
    }
  }

  function purgeExpiredUndoRowsInTx(nowIso: string): {
    readonly count: number;
    readonly crops: readonly {
      readonly bookId: string;
      readonly path: string;
    }[];
  } {
    const crops = db
      .prepare(
        `SELECT book_id AS bookId, crop_image_path AS path
         FROM notes
         WHERE deleted_at IS NOT NULL AND undo_expires_at < ?
           AND anchor_kind = 'region' AND crop_image_path IS NOT NULL`,
      )
      .all(nowIso) as unknown as Array<{ bookId: string; path: string }>;
    const res = db
      .prepare(
        `DELETE FROM notes WHERE deleted_at IS NOT NULL AND undo_expires_at < ?`,
      )
      .run(nowIso);
    return { count: Number(res.changes ?? 0), crops };
  }

  function relocateSingleQuoteRow(
    row: NoteRow,
    pageTextCache?: Map<string, string | null>,
  ): { readonly relocated: boolean; readonly needsReanchor: boolean } {
    if (
      row.anchor_kind !== 'quote' ||
      row.physical_page === null ||
      row.layer_type === null ||
      row.start_offset === null ||
      row.end_offset === null ||
      row.quote === null
    ) {
      return { relocated: false, needsReanchor: false };
    }

    const cacheKey = `${row.book_id}:${row.physical_page}:${row.layer_type}`;
    let canonical: string | null;
    if (pageTextCache && pageTextCache.has(cacheKey)) {
      canonical = pageTextCache.get(cacheKey)!;
    } else {
      canonical = getPageCanonicalText(
        db,
        row.book_id,
        row.physical_page,
        row.layer_type,
      );
      pageTextCache?.set(cacheKey, canonical);
    }

    if (canonical === null) {
      if (row.anchor_status !== 'needs_reanchor') {
        db.prepare(
          `UPDATE notes SET anchor_status = 'needs_reanchor', updated_at = ?
           WHERE id = ?`,
        ).run(clock.toIsoString(), row.id);
      }
      return { relocated: false, needsReanchor: true };
    }

    const result = relocateQuoteAnchor({
      anchor: {
        physicalPage: row.physical_page,
        printedPage: row.printed_page!,
        layerType: row.layer_type,
        startOffset: row.start_offset,
        endOffset: row.end_offset,
        quote: row.quote,
        contextBefore: row.context_before ?? '',
        contextAfter: row.context_after ?? '',
      },
      pageCanonicalText: canonical,
      pageLayerType: row.layer_type,
    });

    if (result.status === 'needs_reanchor') {
      if (row.anchor_status !== 'needs_reanchor') {
        db.prepare(
          `UPDATE notes SET anchor_status = 'needs_reanchor', updated_at = ?
           WHERE id = ?`,
        ).run(clock.toIsoString(), row.id);
      }
      return { relocated: false, needsReanchor: true };
    }

    const changed = result.offsetsChanged || row.anchor_status !== 'anchored';
    if (changed) {
      db.prepare(
        `UPDATE notes
         SET start_offset = ?, end_offset = ?, anchor_status = 'anchored', updated_at = ?
         WHERE id = ?`,
      ).run(result.startOffset, result.endOffset, clock.toIsoString(), row.id);
      return { relocated: true, needsReanchor: false };
    }

    return { relocated: false, needsReanchor: false };
  }

  function runRelocationPass(
    bookId: string,
    layerType?: TextLayerType,
  ): { relocatedCount: number; needsReanchorCount: number } {
    const rows = (layerType !== undefined
      ? db
          .prepare(
            `SELECT * FROM notes
               WHERE book_id = ? AND deleted_at IS NULL
                 AND anchor_kind = 'quote' AND layer_type = ?`,
          )
          .all(bookId, layerType)
      : db
          .prepare(
            `SELECT * FROM notes
               WHERE book_id = ? AND deleted_at IS NULL
                 AND anchor_kind = 'quote'`,
          )
          .all(bookId)) as unknown as NoteRow[];

    const pageTextCache = new Map<string, string | null>();
    let relocatedCount = 0;
    let needsReanchorCount = 0;

    for (const row of rows) {
      const outcome = relocateSingleQuoteRow(row, pageTextCache);
      if (outcome.relocated) relocatedCount += 1;
      if (outcome.needsReanchor) needsReanchorCount += 1;
    }

    return { relocatedCount, needsReanchorCount };
  }

  function matchesRequest(row: NoteRow, req: CreateNoteRequest) {
    const { anchor } = req;
    if (
      row.anchor_kind !== anchor.kind ||
      row.body !== (req.body?.trim() ?? '')
    )
      return false;
    if (row.category_source !== 'ai' && row.category !== (req.category ?? null))
      return false;
    if (anchor.kind === 'quote')
      return (
        row.physical_page === anchor.physicalPage &&
        row.layer_type === anchor.layerType &&
        row.quote === anchor.quote &&
        row.start_offset === anchor.startOffset
      );
    if (row.chapter_id !== (anchor.chapterId ?? null)) return false;
    return (
      anchor.kind === 'chapter' || row.crop_image_path === req.cropImagePath
    );
  }

  function persist(bookId: string, items: readonly CreateNoteRequest[]) {
    const inserted = new Set<string>();
    const notes = withImmediateTransaction(db, () => {
      requireBookExists(bookId);
      return items.map((req) => {
        if (req.clientRequestId) {
          const existing = db
            .prepare('SELECT * FROM notes WHERE client_request_id=?')
            .get(req.clientRequestId) as unknown as NoteRow | undefined;
          if (existing) {
            if (
              existing.book_id !== bookId ||
              existing.deleted_at ||
              !matchesRequest(existing, req)
            )
              throw validationError('Conflicting clientRequestId.');
            return rowToNoteRecord(existing);
          }
        }
        const id = 'note_' + randomBytes(8).toString('hex');
        inserted.add(id);
        return rowToNoteRecord(
          insertNote(id, bookId, req, clock.toIsoString()),
        );
      });
    });
    for (const note of notes)
      if (note.body && inserted.delete(note.id))
        background?.schedule(note.id, bookId);
    return notes;
  }

  async function withCrops(bookId: string, items: CreateNoteRequest[]) {
    if (!regions) throw validationError('Region crops unavailable.');
    const prepared: CreateNoteRequest[] = [];
    try {
      for (const item of items) {
        if (item.anchor.kind !== 'region') {
          prepared.push(item);
          continue;
        }
        if (item.anchor.chapterId)
          requireChapterBelongsToBook(item.anchor.chapterId, bookId);
        const crop = await regions.create(bookId, {
          ...item.anchor,
          cropImagePath: item.cropImagePath,
        });
        prepared.push({ ...item, cropImagePath: crop.cropImagePath });
      }
      return persist(bookId, prepared);
    } catch (error) {
      for (const item of prepared)
        if (item.cropImagePath)
          regions.removeUnused(bookId, item.cropImagePath);
      throw error;
    }
  }
  function createNotesBatch(
    bookId: string,
    items: readonly TextNoteRequest[],
  ): NoteRecord[];
  function createNotesBatch(
    bookId: string,
    items: readonly CreateNoteRequest[],
  ): NoteRecord[] | Promise<NoteRecord[]>;
  function createNotesBatch(
    bookId: string,
    items: readonly CreateNoteRequest[],
  ): NoteRecord[] | Promise<NoteRecord[]> {
    if (!Array.isArray(items) || !items.length)
      throw validationError('Field "items" must be a non-empty array.');
    const validated = items.map((item) =>
      validateCreateNotePayload(bookId, item),
    );
    return validated.some((item) => item.anchor.kind === 'region')
      ? withCrops(bookId, validated)
      : persist(bookId, validated);
  }
  function createNote(bookId: string, req: TextNoteRequest): NoteRecord;
  function createNote(
    bookId: string,
    req: CreateNoteRequest,
  ): NoteRecord | Promise<NoteRecord>;
  function createNote(
    bookId: string,
    req: CreateNoteRequest,
  ): NoteRecord | Promise<NoteRecord> {
    const notes = createNotesBatch(bookId, [req]);
    return notes instanceof Promise
      ? notes.then((items) => items[0]!)
      : notes[0]!;
  }
  function verifyUndo(noteId: string, undoToken: string) {
    const check = withImmediateTransaction(db, () => {
      const row = db
        .prepare(
          `SELECT n.*
               FROM notes n
               INNER JOIN books b ON b.id = n.book_id
               WHERE n.id = ? AND n.deleted_at IS NOT NULL AND b.deleted_at IS NULL`,
        )
        .get(noteId) as unknown as NoteRow | undefined;

      if (!row) {
        return { kind: 'missing' as const };
      }

      const nowMs = clock.now().getTime();
      const expiresMs = row.undo_expires_at
        ? new Date(row.undo_expires_at).getTime()
        : 0;

      if (nowMs > expiresMs) {
        db.prepare(`DELETE FROM notes WHERE id = ?`).run(noteId);
        return { kind: 'expired' as const, row };
      }

      if (!constantTimeTokenMatch(row.undo_token, undoToken)) {
        return { kind: 'forbidden' as const };
      }

      return { kind: 'ok' as const, row };
    });

    if (check.kind === 'missing') {
      throw new NoteServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Deleted note not found: ${noteId}`,
        category: 'network',
      });
    }

    if (check.kind === 'expired') {
      if (
        check.row.anchor_kind === 'region' &&
        check.row.crop_image_path &&
        regions
      ) {
        cleanupUnusedCrops([
          { bookId: check.row.book_id, path: check.row.crop_image_path },
        ]);
      }
      throw new NoteServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        message:
          'The 5-second undo window has expired. The note has been permanently deleted.',
        category: 'network',
      });
    }

    if (check.kind === 'forbidden') {
      throw new NoteServiceError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Invalid undo token.',
        category: 'auth',
      });
    }

    return check.row;
  }
  function undoDeleteNote(noteId: string, undoToken: string) {
    verifyUndo(noteId, undoToken);
    return withImmediateTransaction(db, () => {
      const row = db
        .prepare(
          `SELECT n.*
               FROM notes n
               INNER JOIN books b ON b.id = n.book_id
               WHERE n.id = ? AND n.deleted_at IS NOT NULL AND b.deleted_at IS NULL`,
        )
        .get(noteId) as unknown as NoteRow | undefined;
      if (!row || !constantTimeTokenMatch(row.undo_token, undoToken)) {
        throw new NoteServiceError({
          statusCode: 404,
          code: 'NOT_FOUND',
          message: `Deleted note not found: ${noteId}`,
          category: 'network',
        });
      }
      const nowIso = clock.toIsoString();
      db.prepare(
        `UPDATE notes SET deleted_at=NULL,undo_token=NULL,undo_expires_at=NULL,updated_at=? WHERE id=?`,
      ).run(nowIso, noteId);
      relocateSingleQuoteRow(requireNote(noteId));
      return { note: rowToNoteRecord(requireNote(noteId)) };
    });
  }

  return {
    saveInsightInTx(bookId, body, anchor) {
      if (anchor.kind === 'region')
        throw validationError('Region anchors require a margin note.');
      const text = body.trim();
      if (!text) throw validationError('体悟卡正文不能为空。');
      requireBookExists(bookId);
      const id = `note_${randomBytes(8).toString('hex')}`;
      const nowIso = clock.toIsoString();
      let quoteAnchor: QuoteAnchor | null = null;
      if (anchor.kind === 'quote') {
        const relocated = validateAndRelocateQuoteAnchor(bookId, anchor);
        quoteAnchor = {
          ...anchor,
          startOffset: relocated.startOffset,
          endOffset: relocated.endOffset,
        };
      } else if (anchor.kind === 'chapter')
        requireChapterBelongsToBook(anchor.chapterId, bookId);
      db.prepare(
        `INSERT INTO notes (
          id,book_id,type,body,anchor_kind,physical_page,printed_page,layer_type,
          start_offset,end_offset,quote,context_before,context_after,chapter_id,
          anchor_status,created_at,updated_at
        ) VALUES (?,?,'insight',?,?,?,?,?,?,?,?,?,?,?,'anchored',?,?)`,
      ).run(
        id,
        bookId,
        text,
        anchor.kind,
        quoteAnchor?.physicalPage ?? null,
        quoteAnchor?.printedPage ?? null,
        quoteAnchor?.layerType ?? null,
        quoteAnchor?.startOffset ?? null,
        quoteAnchor?.endOffset ?? null,
        quoteAnchor?.quote ?? null,
        quoteAnchor?.contextBefore ?? null,
        quoteAnchor?.contextAfter ?? null,
        anchor.kind === 'chapter' ? anchor.chapterId : null,
        nowIso,
        nowIso,
      );
      const row = db
        .prepare('SELECT * FROM notes WHERE id=?')
        .get(id) as unknown as NoteRow;
      return rowToNoteRecord(row);
    },
    regions,
    createNote,
    createNotesBatch,

    listNotes(query) {
      const { crops, result } = withImmediateTransaction(db, () => {
        const { bookId, noteKind, category, hasBody, anchorStatus, q } = query;
        if (bookId) requireBookExists(bookId);
        const purged = purgeExpiredUndoRowsInTx(clock.toIsoString());
        const hits = q
          ? searchLocalNotes(db, q, { bookId }, true).map((note) => note.id)
          : null;
        if (hits?.length === 0) {
          return { crops: purged.crops, result: { notes: [] } };
        }
        const filters = ['n.deleted_at IS NULL', 'b.deleted_at IS NULL'];
        const args: (string | number)[] = [];
        if (bookId) {
          filters.push('n.book_id=?');
          args.push(bookId);
        }
        if (hits) {
          filters.push('n.id IN (SELECT value FROM json_each(?))');
          args.push(JSON.stringify(hits));
        }
        if (noteKind) {
          filters.push(
            `CASE WHEN n.type='insight' THEN 'insight' WHEN n.body='' THEN 'highlight' ELSE 'annotation' END=?`,
          );
          args.push(noteKind);
        }
        if (category === 'uncategorized') filters.push('n.category IS NULL');
        else if (category) {
          filters.push('n.category=?');
          args.push(category);
        }
        if (hasBody !== undefined) {
          filters.push("(n.body<>'')=?");
          args.push(Number(hasBody));
        }
        const visible = `JOIN books b ON b.id=n.book_id WHERE ${filters.join(' AND ')}`;
        const candidates = db
          .prepare(
            `SELECT n.* FROM notes n ${visible} AND n.anchor_kind='quote'`,
          )
          .all(...args) as unknown as NoteRow[];
        const pages = new Map<string, string | null>();
        for (const candidate of candidates)
          relocateSingleQuoteRow(candidate, pages);
        if (anchorStatus) args.push(anchorStatus);
        const rows = db
          .prepare(
            `SELECT item.*, c.title AS chapterTitle, c.chapter_index AS chapterIndex,
          c.start_physical_page AS chapterStartPage, library.title AS bookTitle
          FROM (${NOTE_SELECT} ${visible} ${anchorStatus ? 'AND n.anchor_status=?' : ''}) item
          JOIN books library ON library.id=item.book_id
          LEFT JOIN book_chapters c ON c.book_id=item.book_id AND c.id=CASE WHEN item.anchor_kind='quote' OR (item.anchor_kind='region' AND item.chapter_id IS NULL) THEN
            (SELECT ch.id FROM book_chapters ch WHERE ch.book_id=item.book_id AND item.physical_page BETWEEN ch.start_physical_page AND ch.end_physical_page
              ORDER BY ch.level DESC, ch.chapter_index DESC LIMIT 1) ELSE item.chapter_id END
          ORDER BY library.title, item.book_id, c.chapter_index NULLS LAST,
            item.physical_page NULLS LAST, item.start_offset NULLS LAST, item.created_at, item.id`,
          )
          .all(...args) as unknown as (NoteRow & {
          bookTitle: string;
          chapterIndex: number | null;
          chapterTitle: string | null;
          chapterStartPage: number | null;
        })[];
        return {
          crops: purged.crops,
          result: {
            notes: rows.map((row) => ({
              ...rowToNoteRecord(row),
              bookTitle: row.bookTitle,
              chapterIndex: row.chapterIndex,
              chapterTitle: row.chapterTitle,
              chapterStartPage: row.chapterStartPage,
              matchedSnippets: q
                ? noteSearchSnippets(q, row.body, row.quote ?? '')
                : [],
            })),
          },
        };
      });
      cleanupUnusedCrops(crops);
      return result;
    },

    listBookNotes(bookId) {
      const { crops, result } = withImmediateTransaction(db, () => {
        requireBookExists(bookId);
        const nowIso = clock.toIsoString();
        const purged = purgeExpiredUndoRowsInTx(nowIso);
        const { relocatedCount, needsReanchorCount } =
          runRelocationPass(bookId);

        // Sort by chapter order / physical_page ASC NULLS LAST → start_offset ASC NULLS LAST → created_at ASC
        const rows = db
          .prepare(
            `${NOTE_SELECT}
             LEFT JOIN book_chapters c ON c.id = n.chapter_id
             WHERE n.book_id = ? AND n.deleted_at IS NULL
             ORDER BY
               COALESCE(c.start_physical_page, n.physical_page, 999999) ASC,
               COALESCE(n.start_offset, 999999) ASC,
               n.created_at ASC`,
          )
          .all(bookId) as unknown as NoteRow[];

        return {
          crops: purged.crops,
          result: {
            bookId,
            notes: rows.map(rowToNoteRecord),
            relocatedCount,
            needsReanchorCount,
          },
        };
      });
      cleanupUnusedCrops(crops);
      return result;
    },

    getNote(noteId) {
      return withImmediateTransaction(db, () => {
        const row = requireNote(noteId);
        relocateSingleQuoteRow(row);
        return rowToNoteRecord(requireNote(noteId));
      });
    },

    updateNote(noteId, req) {
      const validated = validateUpdateNotePayload(req);
      const { note, bodyChanged, categoryChanged } = withImmediateTransaction(
        db,
        () => {
          const row = requireNote(noteId);
          const nowIso = clock.toIsoString();
          const body = validated.body?.trim() ?? row.body;
          const category =
            validated.category === undefined
              ? row.category
              : validated.category;
          const source =
            validated.category === undefined
              ? row.category_source
              : category
                ? 'manual'
                : null;
          db.prepare(
            `UPDATE notes SET body = ?, category = ?, category_source = ?, updated_at = ? WHERE id = ?`,
          ).run(body, category, source, nowIso, noteId);
          if (row.type === 'margin') {
            if (!body || category !== row.category)
              db.prepare('DELETE FROM note_ai_drafts WHERE note_id=?').run(
                noteId,
              );
            if (!body)
              db.prepare(
                `UPDATE notes SET last_ai_body_snapshot=NULL, last_ai_processed_at=NULL,
              category=CASE WHEN category_source='ai' THEN NULL ELSE category END,
              category_source=CASE WHEN category_source='ai' THEN NULL ELSE category_source END WHERE id=?`,
              ).run(noteId);
          }
          return {
            note: rowToNoteRecord(requireNote(noteId)),
            bodyChanged: body !== row.body,
            categoryChanged: category !== row.category,
          };
        },
      );
      if (note.type === 'margin') {
        if (!note.body) background?.cancel(noteId);
        else if (bodyChanged) background?.schedule(noteId, note.bookId);
        else if (categoryChanged) background?.categoryChanged(noteId);
      }
      return note;
    },

    reanchorNote(noteId, req) {
      const anchor = validateQuoteAnchorPayload(req?.anchor);
      return withImmediateTransaction(db, () => {
        const row = requireNote(noteId);
        if (row.anchor_kind !== 'quote') {
          throw new NoteServiceError({
            statusCode: 422,
            code: 'VALIDATION_ERROR',
            message: 'Only quote-anchored notes can be reanchored.',
            category: 'network',
          });
        }
        const relocated = validateAndRelocateQuoteAnchor(row.book_id, anchor);

        const nowIso = clock.toIsoString();
        db.prepare(
          `UPDATE notes
           SET physical_page = ?, printed_page = ?, layer_type = ?,
               start_offset = ?, end_offset = ?,
               quote = ?, context_before = ?, context_after = ?,
               anchor_status = 'anchored', updated_at = ?
           WHERE id = ?`,
        ).run(
          anchor.physicalPage,
          anchor.printedPage,
          anchor.layerType,
          relocated.startOffset,
          relocated.endOffset,
          anchor.quote,
          anchor.contextBefore,
          anchor.contextAfter,
          nowIso,
          noteId,
        );

        return rowToNoteRecord(requireNote(noteId));
      });
    },

    deleteNote(noteId) {
      const { result } = withImmediateTransaction(db, () => {
        const row = requireNote(noteId);
        const nowIso = clock.toIsoString();
        const undoToken = randomBytes(16).toString('hex');
        const undoExpiresAt = new Date(
          clock.now().getTime() + NOTE_UNDO_WINDOW_MS,
        ).toISOString();

        db.prepare(
          `UPDATE notes
           SET deleted_at = ?, undo_token = ?, undo_expires_at = ?, updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, undoToken, undoExpiresAt, nowIso, noteId);

        db.prepare('DELETE FROM note_ai_drafts WHERE note_id=?').run(noteId);
        return {
          row,
          result: { deletedNoteId: noteId, undoToken, undoExpiresAt },
        };
      });
      background?.cancel(noteId);
      return result;
    },

    async restoreNote(noteId, undoToken) {
      const row = verifyUndo(noteId, undoToken);
      if (row.anchor_kind !== 'region' || !regions)
        return undoDeleteNote(noteId, undoToken);
      const crop = await regions.create(row.book_id, {
        ...rowToNoteRecord(row).anchor,
        cropImagePath: row.crop_image_path ?? undefined,
      });
      try {
        return undoDeleteNote(noteId, undoToken);
      } catch (error) {
        regions.removeUnused(row.book_id, crop.cropImagePath);
        throw error;
      }
    },
    undoDeleteNote,

    relocateBookNotes(bookId, layerType) {
      withImmediateTransaction(db, () => {
        runRelocationPass(bookId, layerType);
      });
    },

    purgeExpiredUndoRows() {
      const purged = withImmediateTransaction(db, () =>
        purgeExpiredUndoRowsInTx(clock.toIsoString()),
      );
      cleanupUnusedCrops(purged.crops);
      return purged.count;
    },
  };
}
