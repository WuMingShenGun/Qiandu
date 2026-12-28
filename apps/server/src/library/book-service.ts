import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  COGNITIVE_ARCHETYPES,
  MAX_PAGE_OFFSET,
  MIN_PAGE_OFFSET,
  PREFERRED_RENDER_MODES,
  PREP_STRATEGIES,
  READING_MODES,
  REFLECTIVE_SUB_GENRES,
  SOFT_DELETE_RETENTION_MS,
  TEXT_LAYER_TYPES,
  buildBookMediaAssetFileRoute,
  parseBookCropMarginsJson,
  type ApiErrorCode,
  type ApiErrorBody,
  type ChapterConflictReason,
  type BookChapterSummary,
  type BookCropMargins,
  type BookDetailResponse,
  type BookFileFormat,
  type BookFootnoteAssetSummary,
  type BookImageAssetSummary,
  type BookImportStatus,
  type BookMediaAssetsResponse,
  type BookPageLayer,
  type BookSummary,
  type ChapterSource,
  type Clock,
  type CognitiveArchetype,
  type ErrorCategory,
  type GetBookPageBlocksResponse,
  type PageBlocksLayerMode,
  type ParseJobSummary,
  type PreferredRenderMode,
  type PrepStrategy,
  type OcrWordBox,
  type PdfParagraph,
  type ClearTrashRequest,
  type ClearTrashResponse,
  type PurgeExpiredBooksResponse,
  type ReadingMode,
  type ReflectiveSubGenre,
  type RestoreBookResponse,
  type SoftDeleteBookResponse,
  type TextLayerType,
  type UpdateBookMetadataRequest,
  type UploadBookResponse,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import type { DataDirLayout, ResolvedDataPath } from '../storage/data-dir.ts';
import type {
  PrepChapter,
  SectionKind,
  SectionKindSource,
} from './section-classifier.ts';
import { computeBookCropMargins } from './pdf-crop-analyzer.ts';
import { getBookPageBlocksWindow } from './pdf-reflow-builder.ts';
import { getChapterMaintenanceSummary } from './chapter-maintenance.ts';
import {
  EpubSpineReparseError,
  reparseEpubSpine,
} from './epub-spine-reparse.ts';
import {
  EpubArchiveError,
  assertValidEpubArchive,
  isZipMagicHeader,
  openSafeZipBuffer,
} from './safe-zip-reader.ts';

const PDF_MAGIC_BYTES = Buffer.from('%PDF-', 'ascii');
const ALLOWED_PDF_MIME_TYPES = new Set([
  'application/pdf',
  'application/x-pdf',
  'application/octet-stream',
]);
const ALLOWED_EPUB_MIME_TYPES = new Set([
  'application/epub+zip',
  'application/octet-stream',
]);

export class LibraryServiceError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly category: ErrorCategory;
  readonly retryable: boolean;
  readonly reason?: ApiErrorBody['error']['reason'] | ChapterConflictReason;

  constructor(options: {
    readonly statusCode: number;
    readonly code: ApiErrorCode;
    readonly message: string;
    readonly category?: ErrorCategory;
    readonly retryable?: boolean;
    readonly reason?: ApiErrorBody['error']['reason'] | ChapterConflictReason;
  }) {
    super(options.message);
    this.name = 'LibraryServiceError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.category = options.category ?? 'network';
    this.retryable = options.retryable ?? false;
    this.reason = options.reason;
  }
}

interface BookRow {
  readonly id: string;
  readonly file_hash: string;
  readonly title: string;
  readonly original_filename: string;
  readonly file_size_bytes: number;
  readonly original_pdf_path: string;
  readonly file_format: BookFileFormat;
  readonly preferred_render_mode: PreferredRenderMode;
  readonly reading_mode: ReadingMode;
  readonly prep_strategy: PrepStrategy;
  readonly cognitive_archetype: CognitiveArchetype;
  readonly archetype_confirmed: number;
  readonly sub_genre: ReflectiveSubGenre;
  readonly allow_outbound_content: number;
  readonly reading_goal: string | null;
  readonly page_count: number;
  readonly page_offset: number | null;
  readonly crop_margins_json: string | null;
  readonly import_status: BookImportStatus;
  readonly deleted_at: string | null;
  readonly purge_after: string | null;
  readonly purge_after_ms: number | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface BookPageRow {
  readonly book_id: string;
  readonly physical_page: number;
  readonly layer_type: TextLayerType;
  readonly printed_page: string;
  readonly canonical_text: string;
  readonly paragraphs_json: string;
  readonly has_native_text: number;
  readonly char_count: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly extracted_at: string;
  readonly word_boxes_json?: string | null;
}

interface BookChapterRow {
  readonly id: string;
  readonly book_id: string;
  readonly chapter_index: number;
  readonly title: string;
  readonly level: number;
  readonly start_physical_page: number;
  readonly end_physical_page: number;
  readonly start_printed_page: string;
  readonly end_printed_page: string;
  readonly source: ChapterSource;
  readonly confidence: number;
  readonly created_at: string;
  readonly section_kind: SectionKind;
  readonly kind_source: SectionKindSource;
  readonly kind_confidence: number;
  readonly kind_disagreement: number;
  readonly prep_enabled: number;
  readonly prep_start_physical_page: number | null;
  readonly prep_end_physical_page: number | null;
}

export interface UploadBookInput {
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly mimeType?: string | null;
  readonly title?: string;
  readonly readingMode?: ReadingMode;
  readonly prepStrategy?: PrepStrategy;
  readonly subGenre?: ReflectiveSubGenre;
  readonly allowOutboundContent?: boolean;
  readonly readingGoal?: string | null;
}

interface BookServiceHooks {
  readonly onBookUploaded?: (bookId: string) => ParseJobSummary;
  readonly onBeforeBookDelete?: (bookId: string) => void;
  readonly onFindLatestJob?: (bookId: string) => ParseJobSummary | null;
}

interface BookServiceOptions extends BookServiceHooks {
  readonly db: DatabaseSync;
  readonly dataDir: DataDirLayout;
  readonly clock: Clock;
  readonly removeDirectory?: (dirPath: string) => void;
  readonly pdfjsAssetsDir?: string;
}

function mapBookRow(row: BookRow): BookSummary {
  return {
    id: row.id,
    fileHash: row.file_hash,
    title: row.title,
    originalFilename: row.original_filename,
    fileSizeBytes: row.file_size_bytes,
    originalPdfPath: row.original_pdf_path,
    fileFormat: row.file_format,
    preferredRenderMode: row.preferred_render_mode,
    readingMode: row.reading_mode,
    prepStrategy: row.prep_strategy,
    cognitiveArchetype: row.cognitive_archetype,
    archetypeConfirmed: row.archetype_confirmed === 1,
    subGenre: row.sub_genre,
    allowOutboundContent: row.allow_outbound_content === 1,
    readingGoal: row.reading_goal,
    pageCount: row.page_count,
    pageOffset: row.page_offset ?? null,
    cropMargins: parseBookCropMarginsJson(row.crop_margins_json),
    importStatus: row.import_status,
    deletedAt: row.deleted_at,
    purgeAfter: row.purge_after,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPageRow(row: BookPageRow): BookPageLayer {
  let paragraphs: readonly PdfParagraph[] = [];
  try {
    const parsed = JSON.parse(row.paragraphs_json) as unknown;
    if (Array.isArray(parsed)) {
      paragraphs = parsed as readonly PdfParagraph[];
    }
  } catch {
    paragraphs = [];
  }

  let wordBoxes: readonly OcrWordBox[] | undefined;
  if (row.layer_type === 'ocr') {
    wordBoxes = [];
    if (
      typeof row.word_boxes_json === 'string' &&
      row.word_boxes_json.length > 0
    ) {
      try {
        const parsedBoxes = JSON.parse(row.word_boxes_json) as unknown;
        if (Array.isArray(parsedBoxes)) {
          wordBoxes = parsedBoxes as readonly OcrWordBox[];
        }
      } catch {
        wordBoxes = [];
      }
    }
  }

  return {
    bookId: row.book_id,
    physicalPage: row.physical_page,
    layerType: row.layer_type,
    printedPage: row.printed_page,
    canonicalText: row.canonical_text,
    paragraphs,
    hasNativeText: row.has_native_text === 1,
    charCount: row.char_count,
    width: row.width,
    height: row.height,
    extractedAt: row.extracted_at,
    ...(wordBoxes !== undefined ? { wordBoxes } : {}),
  };
}

function mapChapterRow(row: BookChapterRow): BookChapterSummary {
  return {
    id: row.id,
    bookId: row.book_id,
    chapterIndex: row.chapter_index,
    title: row.title,
    level: row.level,
    startPhysicalPage: row.start_physical_page,
    endPhysicalPage: row.end_physical_page,
    startPrintedPage: row.start_printed_page,
    endPrintedPage: row.end_printed_page,
    source: row.source,
    confidence: row.confidence,
    createdAt: row.created_at,
    sectionKind: row.section_kind,
    kindSource: row.kind_source,
    kindConfidence: row.kind_confidence,
    kindDisagreement: row.kind_disagreement === 1,
    prepEnabled: row.prep_enabled === 1,
    prepStartPhysicalPage: row.prep_start_physical_page,
    prepEndPhysicalPage: row.prep_end_physical_page,
  };
}

function isCognitiveArchetype(value: unknown): value is CognitiveArchetype {
  return (
    typeof value === 'string' &&
    (COGNITIVE_ARCHETYPES as readonly string[]).includes(value)
  );
}

function isPreferredRenderMode(value: unknown): value is PreferredRenderMode {
  return (
    typeof value === 'string' &&
    (PREFERRED_RENDER_MODES as readonly string[]).includes(value)
  );
}

function isPrepStrategy(value: unknown): value is PrepStrategy {
  return (
    typeof value === 'string' &&
    (PREP_STRATEGIES as readonly string[]).includes(value)
  );
}

function isReadingMode(value: unknown): value is ReadingMode {
  return (
    typeof value === 'string' &&
    (READING_MODES as readonly string[]).includes(value)
  );
}

function isSubGenre(value: unknown): value is ReflectiveSubGenre {
  return (
    typeof value === 'string' &&
    (REFLECTIVE_SUB_GENRES as readonly string[]).includes(value)
  );
}

function isTextLayerType(value: unknown): value is TextLayerType {
  return (
    typeof value === 'string' &&
    (TEXT_LAYER_TYPES as readonly string[]).includes(value)
  );
}

function sanitizeFilename(rawName: string): string {
  const clean = basename(rawName.trim()).replace(/[\r\n\0]/g, '');
  return clean.length > 0 ? clean : 'document.pdf';
}

function deriveDefaultTitle(filename: string): string {
  const withoutExt = filename.replace(/\.(?:pdf|epub)$/i, '').trim();
  return withoutExt.length > 0 ? withoutExt : '未命名书籍';
}

function detectUploadFormat(input: UploadBookInput): BookFileFormat {
  const filename = sanitizeFilename(input.filename);
  const ext = extname(filename).toLowerCase();
  const normalizedMime = input.mimeType?.split(';')[0]?.trim().toLowerCase();

  if (ext === '.epub') {
    return 'epub';
  }
  if (ext === '.pdf') {
    return 'pdf';
  }
  if (ext !== '') {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Unsupported file extension "${ext}". Qiandu only accepts PDF and EPUB files.`,
    });
  }
  if (normalizedMime === 'application/epub+zip') {
    return 'epub';
  }
  if (
    (!normalizedMime || normalizedMime === 'application/octet-stream') &&
    isZipMagicHeader(input.bytes)
  ) {
    return 'epub';
  }
  return 'pdf';
}

function validateEpubUpload(input: UploadBookInput): void {
  const normalizedMime = input.mimeType?.split(';')[0]?.trim().toLowerCase();
  if (
    normalizedMime &&
    normalizedMime.length > 0 &&
    !ALLOWED_EPUB_MIME_TYPES.has(normalizedMime)
  ) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Unsupported MIME type "${normalizedMime}". Expected application/epub+zip for EPUB files.`,
    });
  }

  if (!isZipMagicHeader(input.bytes)) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message:
        'Invalid EPUB header: uploaded file does not start with PK\\x03\\x04 magic bytes.',
    });
  }

  try {
    const reader = openSafeZipBuffer(input.bytes);
    assertValidEpubArchive(reader);
  } catch (err) {
    if (err instanceof EpubArchiveError) {
      throw new LibraryServiceError({
        statusCode: err.statusCode,
        code: 'VALIDATION_ERROR',
        message: err.message,
      });
    }
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid or corrupted EPUB archive.',
    });
  }
}

function validatePdfUpload(input: UploadBookInput): void {
  const filename = sanitizeFilename(input.filename);
  const ext = extname(filename).toLowerCase();
  if (ext !== '' && ext !== '.pdf') {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Unsupported file extension "${ext}". Qiandu only accepts PDF and EPUB files.`,
    });
  }

  const normalizedMime = input.mimeType?.split(';')[0]?.trim().toLowerCase();
  if (
    normalizedMime &&
    normalizedMime.length > 0 &&
    !ALLOWED_PDF_MIME_TYPES.has(normalizedMime)
  ) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: `Unsupported MIME type "${normalizedMime}". Qiandu only accepts PDF and EPUB files.`,
    });
  }

  if (input.bytes.byteLength < PDF_MAGIC_BYTES.byteLength) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Uploaded file is empty or too small to be a valid PDF.',
    });
  }

  const header = Buffer.from(
    input.bytes.buffer,
    input.bytes.byteOffset,
    PDF_MAGIC_BYTES.byteLength,
  );
  if (!header.equals(PDF_MAGIC_BYTES)) {
    throw new LibraryServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message:
        'Invalid PDF header: uploaded file does not start with %PDF- magic bytes.',
    });
  }
}

function unlockPermissionsRecursively(targetPath: string): void {
  if (process.platform === 'win32') {
    return;
  }
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(targetPath);
  } catch {
    return;
  }
  // Never follow or chmod symbolic links (protects targets outside dataDir).
  if (stats.isSymbolicLink()) {
    return;
  }
  if (stats.isDirectory()) {
    // Unlock directory BEFORE listing children so read-only/0o000 dirs can be traversed.
    chmodSync(targetPath, 0o700);
    const entries = readdirSync(targetPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const childPath = join(targetPath, entry.name);
      unlockPermissionsRecursively(childPath);
    }
    return;
  }
  chmodSync(targetPath, 0o600);
}

function removeDirectorySafely(dirPath: string): void {
  if (!existsSync(dirPath)) {
    return;
  }
  unlockPermissionsRecursively(dirPath);
  rmSync(dirPath, { recursive: true, force: true });
}

export function createBookService(options: BookServiceOptions) {
  const { db, dataDir, clock } = options;
  const removeDirectory = options.removeDirectory ?? removeDirectorySafely;

  let onBookUploadedHook = options.onBookUploaded;
  let onBeforeBookDeleteHook = options.onBeforeBookDelete;
  let onFindLatestJobHook = options.onFindLatestJob;

  function setHooks(hooks: BookServiceHooks): void {
    onBookUploadedHook = hooks.onBookUploaded;
    onBeforeBookDeleteHook = hooks.onBeforeBookDelete;
    onFindLatestJobHook = hooks.onFindLatestJob;
  }

  function readBookRowById(bookId: string): BookRow {
    const row = db.prepare('SELECT * FROM books WHERE id = ?').get(bookId) as
      BookRow | undefined;
    if (!row) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Book not found: ${bookId}`,
      });
    }
    return row;
  }

  function findLatestJobForBook(bookId: string): ParseJobSummary | null {
    return onFindLatestJobHook ? onFindLatestJobHook(bookId) : null;
  }

  function hasTable(tableName: string): boolean {
    const row = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(tableName);
    return row !== undefined;
  }

  const sourceReference = `EXISTS (SELECT 1 FROM json_each(model_meta_json,'$.sources.bookIds') WHERE value=:bookId)
    OR EXISTS (SELECT 1 FROM json_each(model_meta_json,'$.sources.noteBookIds') WHERE value=:bookId)
    OR EXISTS (SELECT 1 FROM json_each(model_meta_json,'$.sources.noteIds') ref JOIN notes n ON n.id=ref.value WHERE n.book_id=:bookId)
    OR EXISTS (SELECT 1 FROM json_each(jump_cards_json) WHERE json_extract(value,'$.bookId')=:bookId)`;

  function purgeChatSources(bookId: string) {
    if (!hasTable('chat_messages')) return;
    db.prepare(
      `UPDATE chat_messages SET content='引用的书籍已永久删除',thought=NULL,jump_cards_json='[]',web_sources_json='[]',citations_json='[]',model_meta_json=NULL
      WHERE role='assistant' AND (${sourceReference})`,
    ).run({ bookId });
    db.prepare('DELETE FROM chat_threads WHERE book_id=?').run(bookId);
    if (
      db
        .prepare(`SELECT 1 FROM chat_messages WHERE ${sourceReference} LIMIT 1`)
        .get({ bookId })
    )
      throw new Error('Chat source cleanup failed.');
  }

  function assertZeroResidue(bookId: string): void {
    const tableChecks: ReadonlyArray<{
      readonly table: string;
      readonly column: string;
      readonly optional?: boolean;
    }> = [
      { table: 'books', column: 'id' },
      { table: 'book_pages', column: 'book_id' },
      { table: 'book_page_blocks', column: 'book_id', optional: true },
      { table: 'book_media_assets', column: 'book_id', optional: true },
      { table: 'book_page_word_boxes', column: 'book_id', optional: true },
      { table: 'book_chapters', column: 'book_id' },
      { table: 'async_jobs', column: 'book_id' },
      { table: 'ocr_job_targets', column: 'book_id', optional: true },
      { table: 'parse_checkpoints', column: 'book_id' },
      { table: 'notes', column: 'book_id', optional: true },
      { table: 'chapter_prep_states', column: 'book_id' },
      { table: 'reading_units', column: 'book_id' },
      { table: 'knowledge_objects', column: 'book_id' },
      { table: 'knowledge_edges', column: 'book_id' },
      { table: 'argument_clusters', column: 'book_id' },
      { table: 'questions', column: 'book_id' },
      { table: 'review_items', column: 'book_id' },
      { table: 'review_logs', column: 'book_id' },
      { table: 'review_leases', column: 'book_id', optional: true },
      { table: 'review_reservations', column: 'book_id', optional: true },
      { table: 'review_deferrals', column: 'book_id', optional: true },
      { table: 'learning_sessions', column: 'book_id' },
      { table: 'learning_events', column: 'book_id' },
      { table: 'checkpoint_threads', column: 'book_id', optional: true },
      { table: 'checkpoint_messages', column: 'book_id', optional: true },
      { table: 'reading_progress', column: 'book_id' },
      { table: 'note_ai_drafts', column: 'book_id', optional: true },
      { table: 'book_chunks', column: 'book_id', optional: true },
      { table: 'chunk_embeddings', column: 'book_id', optional: true },
      { table: 'note_embeddings', column: 'book_id', optional: true },
      { table: 'chat_threads', column: 'book_id', optional: true },
      { table: 'book_syntheses', column: 'book_id', optional: true },
      { table: 'graph_corrections', column: 'book_id', optional: true },
      { table: 'quiz_sessions', column: 'book_id', optional: true },
      { table: 'quiz_items', column: 'book_id', optional: true },
      { table: 'book_chunks_fts', column: 'book_id', optional: true },
      { table: 'notes_fts', column: 'book_id', optional: true },
    ];

    for (const check of tableChecks) {
      if (check.optional && !hasTable(check.table)) {
        continue;
      }
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM ${check.table} WHERE ${check.column} = ?`,
        )
        .get(bookId) as { cnt: number };
      if (row.cnt !== 0) {
        throw new Error(
          `Zero-residue assertion failed: ${row.cnt} row(s) remain in "${check.table}" for book "${bookId}".`,
        );
      }
    }

    const bookZoneDir = dataDir.resolveRelative('books', bookId).absolutePath;
    const derivedZoneDir = dataDir.resolveRelative(
      'derived',
      bookId,
    ).absolutePath;
    const cropsZoneDir = dataDir.resolveRelative(
      'derived',
      'crops',
      bookId,
    ).absolutePath;
    const epubAssetsZoneDir = dataDir.resolveRelative(
      'derived',
      'epub-assets',
      bookId,
    ).absolutePath;

    if (existsSync(bookZoneDir)) {
      throw new Error(
        `Zero-residue assertion failed: directory still exists at books/${bookId}.`,
      );
    }
    if (existsSync(derivedZoneDir)) {
      throw new Error(
        `Zero-residue assertion failed: directory still exists at derived/${bookId}.`,
      );
    }
    if (existsSync(cropsZoneDir)) {
      throw new Error(
        `Zero-residue assertion failed: directory still exists at derived/crops/${bookId}.`,
      );
    }
    if (existsSync(epubAssetsZoneDir)) {
      throw new Error(
        `Zero-residue assertion failed: directory still exists at derived/epub-assets/${bookId}.`,
      );
    }
  }

  function hardPurgeBookById(bookId: string): void {
    onBeforeBookDeleteHook?.(bookId);

    const bookZoneDir = dataDir.resolveRelative('books', bookId).absolutePath;
    const derivedZoneDir = dataDir.resolveRelative(
      'derived',
      bookId,
    ).absolutePath;

    // Remove disk artifacts BEFORE dropping the DB record so any disk cleanup
    // error surfaces cleanly while keeping the expired row retryable (zero silent orphans).
    removeDirectory(bookZoneDir);
    removeDirectory(derivedZoneDir);
    const crops = dataDir.resolveRelative(
      'derived',
      'crops',
      bookId,
    ).absolutePath;
    removeDirectory(crops);
    if (existsSync(crops))
      throw new LibraryServiceError({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message:
          'Failed to remove book crops. Database record retained for retry.',
      });

    const epubAssets = dataDir.resolveRelative(
      'derived',
      'epub-assets',
      bookId,
    ).absolutePath;
    removeDirectory(epubAssets);
    if (existsSync(epubAssets))
      throw new LibraryServiceError({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message:
          'Failed to remove EPUB media assets. Database record retained for retry.',
      });

    if (existsSync(bookZoneDir)) {
      throw new LibraryServiceError({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: `Failed to remove book directory at books/${bookId}; database record retained for retry.`,
      });
    }
    if (existsSync(derivedZoneDir)) {
      throw new LibraryServiceError({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: `Failed to remove derived directory at derived/${bookId}; database record retained for retry.`,
      });
    }

    withImmediateTransaction(db, () => {
      purgeChatSources(bookId);
      for (const table of ['book_chunks_fts', 'notes_fts']) {
        if (hasTable(table))
          db.prepare(`DELETE FROM ${table} WHERE book_id = ?`).run(bookId);
      }
      db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    });

    assertZeroResidue(bookId);
  }

  function restoreFromTrash(bookId: string, input?: UploadBookInput) {
    const nowIso = clock.toIsoString();
    return withImmediateTransaction(db, () => {
      const existing = readBookRowById(bookId);
      if (existing.deleted_at === null) {
        if (input)
          return {
            restoredFromTrash: false,
            book: mapBookRow(existing),
            job: findLatestJobForBook(bookId),
          };
        throw new LibraryServiceError({
          statusCode: 404,
          code: 'NOT_FOUND',
          message: `Soft-deleted book not found in trash: ${bookId}`,
        });
      }
      if (
        existing.purge_after_ms !== null &&
        clock.nowMs() >= existing.purge_after_ms
      ) {
        throw new LibraryServiceError({
          statusCode: 410,
          code: 'NOT_FOUND',
          message: 'Book restore window (7 days) has expired.',
        });
      }
      if (input) {
        // Explicitly apply any provided upload settings when restoring from trash,
        // and preserve existing privacy settings when omitted (never silently re-enabling outbound).
        const restoredTitle =
          typeof input.title === 'string' && input.title.trim().length > 0
            ? input.title.trim()
            : existing.title;
        const restoredReadingMode = input.readingMode ?? existing.reading_mode;
        const restoredSubGenre = input.subGenre ?? existing.sub_genre;
        const restoredAllowOutbound =
          input.allowOutboundContent !== undefined
            ? input.allowOutboundContent
            : existing.allow_outbound_content === 1;
        const restoredReadingGoal =
          typeof input.readingGoal === 'string' &&
          input.readingGoal.trim().length > 0
            ? input.readingGoal.trim()
            : existing.reading_goal;

        db.prepare(
          `UPDATE books
           SET deleted_at = NULL,
               purge_after = NULL,
               purge_after_ms = NULL,
               title = ?,
               entry_card_cache_json=CASE WHEN sub_genre!=? THEN NULL ELSE entry_card_cache_json END,
               entry_card_dismissed=CASE WHEN sub_genre!=? THEN 0 ELSE entry_card_dismissed END,
               reading_mode = ?,
               sub_genre = ?,
               allow_outbound_content = ?,
               reading_goal = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          restoredTitle,
          restoredSubGenre,
          restoredSubGenre,
          restoredReadingMode,
          restoredSubGenre,
          restoredAllowOutbound ? 1 : 0,
          restoredReadingGoal,
          nowIso,
          existing.id,
        );
      } else {
        db.prepare(
          'UPDATE books SET deleted_at=NULL,purge_after=NULL,purge_after_ms=NULL,updated_at=? WHERE id=?',
        ).run(nowIso, bookId);
      }
      const job = enqueueRecoveryIfNeeded(bookId);
      return { restoredFromTrash: true, book: getBook(bookId), job };
    });
  }

  function enqueueRecoveryIfNeeded(bookId: string) {
    const interruptedRecovery = db
      .prepare(
        `SELECT 1 FROM parse_checkpoints p JOIN async_jobs j ON j.id=p.job_id
           WHERE p.book_id=? AND p.stage='upload' AND p.item_key='original'
             AND j.status IN ('failed','canceled')
             AND (json_extract(p.payload_json,'$.textlessRecovery')=1 OR EXISTS (
               SELECT 1 FROM async_jobs previous WHERE previous.book_id=j.book_id
               AND previous.job_type IN ('pdf_parse','epub_parse') AND previous.status='succeeded' AND previous.id<>j.id
             ))`,
      )
      .get(bookId);
    const hasText = db
      .prepare(
        "SELECT 1 FROM book_pages WHERE book_id=? AND canonical_text<>'' LIMIT 1",
      )
      .get(bookId);
    if ((hasText && !interruptedRecovery) || !onBookUploadedHook)
      return findLatestJobForBook(bookId);
    db.prepare(
      "DELETE FROM parse_checkpoints WHERE book_id=? AND stage IN ('parse','chapterize')",
    ).run(bookId);
    const job = onBookUploadedHook(bookId);
    db.prepare(
      "UPDATE parse_checkpoints SET payload_json=? WHERE book_id=? AND stage='upload' AND item_key='original'",
    ).run(JSON.stringify({ textlessRecovery: true }), bookId);
    return job;
  }

  /**
   * Uploads and registers a PDF strictly after PDF-only validation & SHA-256 dedup:
   * - Active duplicate -> returns `{ deduplicated: true, restoredFromTrash: false, message: '这本书已在书库', book, job }`.
   * - Soft-deleted duplicate still inside the 7-day undo window -> restores it cleanly to the bookshelf
   *   and returns `{ deduplicated: true, restoredFromTrash: true, ... }` without duplicating storage.
   * - Soft-deleted duplicate past its 7-day window -> hard-purges the expired record with zero residue
   *   and registers the newly uploaded PDF cleanly.
   */
  function uploadBook(input: UploadBookInput): {
    readonly created: boolean;
    readonly result: UploadBookResponse;
  } {
    const fileFormat = detectUploadFormat(input);
    if (fileFormat === 'epub') {
      validateEpubUpload(input);
    } else {
      validatePdfUpload(input);
    }

    const filename = sanitizeFilename(input.filename);
    const readingMode = input.readingMode ?? 'cognitive';
    const rawPrepStrategy = input.prepStrategy;
    if (rawPrepStrategy !== undefined && !isPrepStrategy(rawPrepStrategy)) {
      throw new LibraryServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Field "prepStrategy" must be "progressive" or "full_book".',
      });
    }
    const prepStrategy: PrepStrategy =
      readingMode === 'cognitive'
        ? (rawPrepStrategy ?? 'progressive')
        : 'progressive';
    const subGenre = input.subGenre ?? 'undecided';
    const allowOutboundContent = input.allowOutboundContent ?? true;
    const readingGoal =
      typeof input.readingGoal === 'string' &&
      input.readingGoal.trim().length > 0
        ? input.readingGoal.trim()
        : null;

    if (!isReadingMode(readingMode)) {
      throw new LibraryServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: `Invalid readingMode: ${String(readingMode)}`,
      });
    }
    if (!isSubGenre(subGenre)) {
      throw new LibraryServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: `Invalid subGenre: ${String(subGenre)}`,
      });
    }

    const fileHash = createHash('sha256').update(input.bytes).digest('hex');

    const existing = db
      .prepare('SELECT * FROM books WHERE file_hash = ?')
      .get(fileHash) as BookRow | undefined;

    if (existing) {
      if (existing.deleted_at === null) {
        return {
          created: false,
          result: {
            deduplicated: true,
            restoredFromTrash: false,
            message: '这本书已在书库',
            book: mapBookRow(existing),
            job: findLatestJobForBook(existing.id),
          },
        };
      }

      if (
        existing.purge_after_ms !== null &&
        clock.nowMs() >= existing.purge_after_ms
      ) {
        hardPurgeBookById(existing.id);
      } else {
        const result = restoreFromTrash(existing.id, input);
        return {
          created: false,
          result: {
            ...result,
            deduplicated: true,
            message: result.restoredFromTrash
              ? '这本书曾在回收站中，已为你恢复到书库'
              : '这本书已在书库',
          },
        };
      }
    }

    const bookId = `book_${randomBytes(8).toString('hex')}`;
    const title =
      typeof input.title === 'string' && input.title.trim().length > 0
        ? input.title.trim()
        : deriveDefaultTitle(filename);

    const originalFilenameOnDisk =
      fileFormat === 'epub' ? 'original.epub' : 'original.pdf';
    const preferredRenderMode: PreferredRenderMode =
      fileFormat === 'epub' ? 'reflow' : 'auto';
    const bookDir = dataDir.resolveRelative('books', bookId);
    const originalFile = dataDir.resolveRelative(
      'books',
      bookId,
      originalFilenameOnDisk,
    );
    mkdirSync(bookDir.absolutePath, { recursive: true });
    writeFileSync(originalFile.absolutePath, input.bytes);
    if (process.platform !== 'win32') {
      chmodSync(originalFile.absolutePath, 0o444);
    }

    const nowIso = clock.toIsoString();
    try {
      db.prepare(
        `INSERT INTO books (
           id, file_hash, title, original_filename, file_size_bytes,
           original_pdf_path, file_format, preferred_render_mode,
           reading_mode, prep_strategy, sub_genre, allow_outbound_content,
           reading_goal, page_count, import_status, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'uploading', ?, ?)`,
      ).run(
        bookId,
        fileHash,
        title,
        filename,
        input.bytes.byteLength,
        originalFile.relativePath,
        fileFormat,
        preferredRenderMode,
        readingMode,
        prepStrategy,
        subGenre,
        allowOutboundContent ? 1 : 0,
        readingGoal,
        nowIso,
        nowIso,
      );
    } catch (error) {
      removeDirectorySafely(bookDir.absolutePath);
      throw error;
    }

    let job: ParseJobSummary | null = null;
    if (onBookUploadedHook) {
      job = onBookUploadedHook(bookId);
    }

    const registered = readBookRowById(bookId);

    return {
      created: true,
      result: {
        deduplicated: false,
        restoredFromTrash: false,
        message:
          fileFormat === 'epub'
            ? '已接收 EPUB 并加入后台解析队列'
            : '已接收 PDF 并加入后台解析队列',
        book: mapBookRow(registered),
        job,
      },
    };
  }

  function listBooks(listOptions?: {
    readonly includeDeleted?: boolean;
  }): readonly BookSummary[] {
    const sql = listOptions?.includeDeleted
      ? 'SELECT * FROM books ORDER BY updated_at DESC, rowid DESC'
      : 'SELECT * FROM books WHERE deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC';
    const rows = db.prepare(sql).all() as unknown as BookRow[];
    return rows.map(mapBookRow);
  }

  function listTrashBooks(): readonly BookSummary[] {
    const nowMs = clock.nowMs();
    const rows = db
      .prepare(
        `SELECT * FROM books
         WHERE deleted_at IS NOT NULL
           AND (purge_after_ms IS NULL OR purge_after_ms > ?)
         ORDER BY deleted_at DESC, rowid DESC`,
      )
      .all(nowMs) as unknown as BookRow[];
    return rows.map(mapBookRow);
  }

  function getActiveBookRow(bookId: string): BookRow {
    const row = db
      .prepare('SELECT * FROM books WHERE id = ? AND deleted_at IS NULL')
      .get(bookId) as BookRow | undefined;
    if (!row) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Book not found: ${bookId}`,
      });
    }
    return row;
  }

  function getBook(bookId: string): BookSummary {
    return mapBookRow(getActiveBookRow(bookId));
  }

  function getBookDetail(bookId: string): BookDetailResponse {
    const book = getBook(bookId);
    const chapters = getBookChapters(bookId);
    const latestJob = findLatestJobForBook(bookId);
    return {
      book,
      chapters,
      latestJob,
      chapterMaintenance: getChapterMaintenanceSummary(db, bookId),
    };
  }

  function getBookPages(
    bookId: string,
    layerType: TextLayerType = 'native',
  ): readonly BookPageLayer[] {
    getActiveBookRow(bookId);
    if (!isTextLayerType(layerType)) {
      throw new LibraryServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: `Invalid text layer type: ${String(layerType)}`,
      });
    }
    if (layerType === 'ocr' && hasTable('book_page_word_boxes')) {
      const rows = db
        .prepare(
          `SELECT bp.book_id, bp.physical_page, bp.layer_type, bp.printed_page,
                  bp.canonical_text, bp.paragraphs_json, bp.has_native_text,
                  bp.char_count, bp.width, bp.height, bp.extracted_at,
                  wb.word_boxes_json
           FROM book_pages bp
           LEFT JOIN book_page_word_boxes wb
             ON wb.book_id = bp.book_id
            AND wb.physical_page = bp.physical_page
            AND wb.layer_type = bp.layer_type
           WHERE bp.book_id = ? AND bp.layer_type = 'ocr'
           ORDER BY bp.physical_page ASC`,
        )
        .all(bookId) as unknown as BookPageRow[];
      return rows.map(mapPageRow);
    }

    const rows = db
      .prepare(
        `SELECT book_id, physical_page, layer_type, printed_page, canonical_text,
                paragraphs_json, has_native_text, char_count, width, height, extracted_at
         FROM book_pages
         WHERE book_id = ? AND layer_type = ?
         ORDER BY physical_page ASC`,
      )
      .all(bookId, layerType) as unknown as BookPageRow[];
    return rows.map(mapPageRow);
  }

  function getBookChapters(bookId: string): readonly BookChapterSummary[] {
    getActiveBookRow(bookId);
    const rows = db
      .prepare(
        `SELECT id, book_id, chapter_index, title, level,
                start_physical_page, end_physical_page,
                start_printed_page, end_printed_page,
                source, confidence, created_at,
                section_kind, kind_source, kind_confidence, kind_disagreement,
                prep_enabled, prep_start_physical_page, prep_end_physical_page
         FROM book_chapters
         WHERE book_id = ?
         ORDER BY chapter_index ASC`,
      )
      .all(bookId) as unknown as BookChapterRow[];
    return rows.map(mapChapterRow);
  }

  function getPrepHapters(bookId: string): readonly PrepChapter[] {
    return getBookChapters(bookId);
  }

  function updateBookMetadata(
    bookId: string,
    patch: UpdateBookMetadataRequest,
    onUpdate?: (previous: BookSummary, updated: BookSummary) => void,
  ): BookSummary {
    return withImmediateTransaction(db, () => {
      const previous = getBook(bookId);
      const updated = applyBookMetadata(bookId, patch);
      onUpdate?.(previous, updated);
      return updated;
    });
  }
  function applyBookMetadata(
    bookId: string,
    patch: UpdateBookMetadataRequest,
  ): BookSummary {
    const current = getActiveBookRow(bookId);

    let nextTitle = current.title;
    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string' || patch.title.trim().length === 0) {
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Field "title" must be a non-empty string.',
        });
      }
      nextTitle = patch.title.trim();
    }

    let nextMode: ReadingMode = current.reading_mode;
    if (patch.readingMode !== undefined) {
      if (!isReadingMode(patch.readingMode)) {
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Field "readingMode" must be "cognitive" or "reflective".',
        });
      }
      nextMode = patch.readingMode;
    }

    let nextPrepStrategy: PrepStrategy = current.prep_strategy;
    if (patch.prepStrategy !== undefined) {
      if (!isPrepStrategy(patch.prepStrategy)) {
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Field "prepStrategy" must be "progressive" or "full_book".',
        });
      }
      if (nextMode !== 'cognitive') {
        throw new LibraryServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          message: '体悟模式固定使用渐进备课，不支持切换备课策略。',
        });
      }
      nextPrepStrategy = patch.prepStrategy;
    } else if (nextMode !== 'cognitive') {
      nextPrepStrategy = 'progressive';
    }

    let nextSubGenre: ReflectiveSubGenre = current.sub_genre;
    if (patch.subGenre !== undefined) {
      if (!isSubGenre(patch.subGenre)) {
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: `Invalid subGenre: ${String(patch.subGenre)}`,
        });
      }
      nextSubGenre = patch.subGenre;
    }

    let nextArchetype: CognitiveArchetype = current.cognitive_archetype;
    let nextArchetypeConfirmed = current.archetype_confirmed;
    if (patch.cognitiveArchetype !== undefined) {
      if (!isCognitiveArchetype(patch.cognitiveArchetype)) {
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: `Invalid cognitiveArchetype: ${String(patch.cognitiveArchetype)}`,
        });
      }
      if (nextMode !== 'cognitive') {
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: '体悟模式不支持设置认知体裁。',
        });
      }
      nextArchetype = patch.cognitiveArchetype;
      nextArchetypeConfirmed = 1;
    }

    let nextAllowOutbound = current.allow_outbound_content === 1;
    if (patch.allowOutboundContent !== undefined) {
      if (typeof patch.allowOutboundContent !== 'boolean') {
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Field "allowOutboundContent" must be a boolean.',
        });
      }
      nextAllowOutbound = patch.allowOutboundContent;
    }

    let nextGoal = current.reading_goal;
    if (patch.readingGoal !== undefined) {
      if (patch.readingGoal === null) {
        nextGoal = null;
      } else if (typeof patch.readingGoal === 'string') {
        const trimmed = patch.readingGoal.trim();
        nextGoal = trimmed.length > 0 ? trimmed : null;
      } else {
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Field "readingGoal" must be a string or null.',
        });
      }
    }

    let nextPageOffset = current.page_offset ?? null;
    if (patch.pageOffset !== undefined) {
      if (patch.pageOffset === null) {
        nextPageOffset = null;
      } else if (
        typeof patch.pageOffset === 'number' &&
        Number.isInteger(patch.pageOffset) &&
        patch.pageOffset >= MIN_PAGE_OFFSET &&
        patch.pageOffset <= MAX_PAGE_OFFSET
      ) {
        nextPageOffset = patch.pageOffset;
      } else {
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: `Field "pageOffset" must be an integer between ${MIN_PAGE_OFFSET} and ${MAX_PAGE_OFFSET}, or null.`,
        });
      }
    }

    let nextPreferredRenderMode: PreferredRenderMode =
      current.preferred_render_mode;
    if (patch.preferredRenderMode !== undefined) {
      if (!isPreferredRenderMode(patch.preferredRenderMode)) {
        throw new LibraryServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: `Field "preferredRenderMode" must be one of ${PREFERRED_RENDER_MODES.join(', ')}.`,
        });
      }
      nextPreferredRenderMode = patch.preferredRenderMode;
    }

    const updatedAt = clock.toIsoString();
    db.prepare(
      `UPDATE books
       SET title = ?,
           entry_card_cache_json=CASE WHEN sub_genre!=? THEN NULL
             WHEN ? AND json_extract(entry_card_cache_json,'$.token') IS NOT NULL THEN
               CASE WHEN json_extract(entry_card_cache_json,'$.attempted')=1 THEN json_remove(entry_card_cache_json,'$.token') ELSE NULL END
             ELSE entry_card_cache_json END,
           entry_card_dismissed=CASE WHEN sub_genre!=? THEN 0 ELSE entry_card_dismissed END,
           reading_mode = ?,
           prep_strategy = ?,
           cognitive_archetype = ?,
           archetype_confirmed = ?,
           sub_genre = ?,
           allow_outbound_content = ?,
           reading_goal = ?,
           page_offset = ?,
           preferred_render_mode = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      nextTitle,
      nextSubGenre,
      Number(!nextAllowOutbound || nextMode !== 'reflective'),
      nextSubGenre,
      nextMode,
      nextPrepStrategy,
      nextArchetype,
      nextArchetypeConfirmed,
      nextSubGenre,
      nextAllowOutbound ? 1 : 0,
      nextGoal,
      nextPageOffset,
      nextPreferredRenderMode,
      updatedAt,
      bookId,
    );

    return getBook(bookId);
  }

  function softDeleteBook(bookId: string): SoftDeleteBookResponse {
    getActiveBookRow(bookId);
    onBeforeBookDeleteHook?.(bookId);

    const deletedAtMs = clock.nowMs();
    const deletedAt = clock.toIsoString();
    const purgeAfterMs = deletedAtMs + SOFT_DELETE_RETENTION_MS;
    const purgeAfter = new Date(purgeAfterMs).toISOString();

    db.prepare(
      `UPDATE books
       SET deleted_at = ?,
           purge_after = ?,
           purge_after_ms = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(deletedAt, purgeAfter, purgeAfterMs, deletedAt, bookId);

    const row = readBookRowById(bookId);

    return {
      book: mapBookRow(row),
      deletedAt,
      purgeAfter,
    };
  }

  function restoreBook(bookId: string): RestoreBookResponse {
    return { book: restoreFromTrash(bookId).book };
  }

  function purgeTrashBook(bookId: string): PurgeExpiredBooksResponse {
    const book = db
      .prepare('SELECT * FROM books WHERE id = ? AND deleted_at IS NOT NULL')
      .get(bookId) as BookRow | undefined;
    if (!book) {
      if (db.prepare('SELECT 1 FROM books WHERE id = ?').get(bookId)) {
        throw new LibraryServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          message: 'Only books in the trash can be permanently deleted.',
        });
      }
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Book not found.',
      });
    }
    hardPurgeBookById(bookId);
    return {
      purgedBookIds: [bookId],
      purgedCount: 1,
      verifiedZeroResidue: true,
    };
  }

  function purgeTrashBooks({ books }: ClearTrashRequest): ClearTrashResponse {
    const matches = db.prepare(
      'SELECT 1 FROM books WHERE id = ? AND deleted_at = ?',
    );
    const purgedBookIds: string[] = [];
    const failedBookIds: string[] = [];
    const skippedBookIds: string[] = [];
    for (const { id, deletedAt } of books) {
      if (!matches.get(id, deletedAt)) {
        skippedBookIds.push(id);
        continue;
      }
      try {
        hardPurgeBookById(id);
        purgedBookIds.push(id);
      } catch {
        failedBookIds.push(id);
      }
    }
    return {
      purgedBookIds,
      purgedCount: purgedBookIds.length,
      failedBookIds,
      skippedBookIds,
      verifiedZeroResidue: failedBookIds.length === 0,
    };
  }

  function purgeExpiredBooks(): PurgeExpiredBooksResponse {
    const hasBooksTable = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'books'",
      )
      .get();
    if (!hasBooksTable) {
      return {
        purgedBookIds: [],
        purgedCount: 0,
        verifiedZeroResidue: true,
      };
    }

    const nowMs = clock.nowMs();
    const expiredRows = db
      .prepare(
        `SELECT id FROM books
         WHERE deleted_at IS NOT NULL
           AND purge_after_ms IS NOT NULL
           AND purge_after_ms <= ?`,
      )
      .all(nowMs) as unknown as Array<{ readonly id: string }>;

    const purgedBookIds: string[] = [];
    for (const row of expiredRows) {
      hardPurgeBookById(row.id);
      purgedBookIds.push(row.id);
    }

    return {
      purgedBookIds,
      purgedCount: purgedBookIds.length,
      verifiedZeroResidue: true,
    };
  }

  function resolveActiveBookPdfPath(bookId: string): ResolvedDataPath {
    const row = getActiveBookRow(bookId);
    const segments = row.original_pdf_path.split('/');
    if (segments[0] !== 'books' || segments.length < 2) {
      throw new LibraryServiceError({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: `Corrupted relative PDF path for book: ${bookId}`,
      });
    }
    const resolved = dataDir.resolveRelative('books', ...segments.slice(1));
    if (!existsSync(resolved.absolutePath)) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Original PDF file missing for book: ${bookId}`,
      });
    }
    return resolved;
  }

  function readActiveBookPdfBytes(bookId: string): Uint8Array {
    const resolved = resolveActiveBookPdfPath(bookId);
    const buf = readFileSync(resolved.absolutePath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  function saveBookCropMargins(
    bookId: string,
    cropMargins: BookCropMargins,
  ): BookSummary {
    getActiveBookRow(bookId);
    const updatedAt = clock.toIsoString();
    db.prepare(
      `UPDATE books
       SET crop_margins_json = ?,
           updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`,
    ).run(JSON.stringify(cropMargins), updatedAt, bookId);
    return getBook(bookId);
  }

  async function recomputeBookCropMargins(
    bookId: string,
  ): Promise<BookCropMargins> {
    const row = getActiveBookRow(bookId);
    if (row.file_format === 'epub') {
      throw new LibraryServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Crop margin computation is only supported for PDF books.',
      });
    }
    const pdfBytes = readActiveBookPdfBytes(bookId);
    const computed = await computeBookCropMargins({
      db,
      bookId,
      pdfBytes,
      totalPages: row.page_count,
      computedAt: clock.toIsoString(),
      pdfjsAssetsDir: options.pdfjsAssetsDir,
    });
    // Re-check book is still active after async PDF extraction before persisting
    const stillActive = db
      .prepare('SELECT id FROM books WHERE id = ? AND deleted_at IS NULL')
      .get(bookId);
    if (stillActive) {
      saveBookCropMargins(bookId, computed);
    }
    return computed;
  }

  function getBookPageBlocks(
    bookId: string,
    query: {
      readonly from: number;
      readonly to: number;
      readonly layer?: PageBlocksLayerMode;
    },
  ): GetBookPageBlocksResponse {
    getActiveBookRow(bookId);
    return getBookPageBlocksWindow(db, bookId, {
      from: query.from,
      to: query.to,
      layer: query.layer,
      updatedAt: clock.toIsoString(),
    });
  }

  function getBookMediaAssets(
    bookId: string,
    query?: { readonly from?: number; readonly to?: number },
  ): BookMediaAssetsResponse {
    getActiveBookRow(bookId);
    const params: Array<string | number> = [bookId];
    let rangeClause = '';
    if (query?.from !== undefined) {
      rangeClause += ' AND physical_page >= ?';
      params.push(query.from);
    }
    if (query?.to !== undefined) {
      rangeClause += ' AND physical_page <= ?';
      params.push(query.to);
    }

    const rows = db
      .prepare(
        `SELECT id, asset_kind, logical_key, physical_page, mime_type,
                derived_rel_path, alt_or_caption, footnote_text, width, height
         FROM book_media_assets
         WHERE book_id = ?${rangeClause}
         ORDER BY physical_page ASC, id ASC`,
      )
      .all(...params) as unknown as Array<{
      readonly id: string;
      readonly asset_kind: 'image' | 'footnote';
      readonly logical_key: string;
      readonly physical_page: number;
      readonly mime_type: string | null;
      readonly derived_rel_path: string | null;
      readonly alt_or_caption: string | null;
      readonly footnote_text: string | null;
      readonly width: number | null;
      readonly height: number | null;
    }>;

    const images: BookImageAssetSummary[] = [];
    const footnotes: BookFootnoteAssetSummary[] = [];

    for (const row of rows) {
      if (row.asset_kind === 'image') {
        images.push({
          id: row.id,
          assetKind: 'image',
          logicalKey: row.logical_key,
          physicalPage: row.physical_page,
          mimeType: row.mime_type ?? 'application/octet-stream',
          width: row.width,
          height: row.height,
          altOrCaption: row.alt_or_caption,
          fileUrl: buildBookMediaAssetFileRoute(bookId, row.id),
        });
      } else {
        footnotes.push({
          id: row.id,
          assetKind: 'footnote',
          logicalKey: row.logical_key,
          physicalPage: row.physical_page,
          footnoteText: row.footnote_text ?? '',
        });
      }
    }

    return { bookId, images, footnotes };
  }

  function resolveBookMediaAssetFile(
    bookId: string,
    assetId: string,
  ): { readonly absolutePath: string; readonly mimeType: string } {
    getActiveBookRow(bookId);
    const row = db
      .prepare(
        `SELECT asset_kind, mime_type, derived_rel_path
         FROM book_media_assets
         WHERE book_id = ? AND id = ?`,
      )
      .get(bookId, assetId) as
      | {
          readonly asset_kind: 'image' | 'footnote';
          readonly mime_type: string | null;
          readonly derived_rel_path: string | null;
        }
      | undefined;

    if (!row || row.asset_kind !== 'image' || !row.derived_rel_path) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Media asset not found: ${assetId}`,
      });
    }

    const expectedPrefix = `derived/epub-assets/${bookId}/`;
    if (!row.derived_rel_path.startsWith(expectedPrefix)) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Media asset path is invalid.',
      });
    }

    const fileSegments = row.derived_rel_path
      .slice('derived/'.length)
      .split('/');
    let resolved: ResolvedDataPath;
    try {
      resolved = dataDir.resolveRelative('derived', ...fileSegments);
    } catch {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Media asset path is invalid.',
      });
    }

    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(resolved.absolutePath);
    } catch {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Media asset file missing: ${assetId}`,
      });
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Media asset file is not accessible.',
      });
    }

    return {
      absolutePath: resolved.absolutePath,
      mimeType: row.mime_type ?? 'application/octet-stream',
    };
  }

  function reparseBookEpubSpine(
    bookId: string,
    spineItemId: string,
    targetPageChars?: number,
  ) {
    try {
      return reparseEpubSpine({
        db,
        dataDir,
        bookId,
        spineItemId,
        nowIso: clock.toIsoString(),
        ...(targetPageChars !== undefined ? { targetPageChars } : {}),
      });
    } catch (error) {
      if (error instanceof EpubSpineReparseError) {
        throw new LibraryServiceError({
          statusCode: error.statusCode,
          code: error.code,
          message: error.message,
        });
      }
      if (error instanceof EpubArchiveError) {
        throw new LibraryServiceError({
          statusCode: error.statusCode,
          code: error.code,
          message: error.message,
        });
      }
      throw error;
    }
  }

  return {
    setHooks,
    uploadBook,
    listBooks,
    listTrashBooks,
    getBook,
    getBookDetail,
    getBookPages,
    getBookPageBlocks,
    getBookMediaAssets,
    resolveBookMediaAssetFile,
    reparseBookEpubSpine,
    getBookChapters,
    getPrepHapters,
    updateBookMetadata,
    saveBookCropMargins,
    recomputeBookCropMargins,
    softDeleteBook,
    restoreBook,
    purgeTrashBook,
    purgeTrashBooks,
    purgeExpiredBooks,
    resolveActiveBookPdfPath,
    readActiveBookPdfBytes,
  };
}

export type BookService = ReturnType<typeof createBookService>;
