import type { NormalizedRegionBox } from './note-contracts.ts';
import type { OcrEngineKind, OcrWordBox } from './ocr-contracts.ts';
import type { BookCropMargins } from './pdf-crop-domain.ts';

export const READING_MODES = ['cognitive', 'reflective'] as const;
export type ReadingMode = (typeof READING_MODES)[number];

export const PREP_STRATEGIES = ['progressive', 'full_book'] as const;
export type PrepStrategy = (typeof PREP_STRATEGIES)[number];

export const COGNITIVE_ARCHETYPES = [
  'system_tech',
  'argument_history',
  'methodology',
  'conceptual_theory',
  'general',
] as const;
export type CognitiveArchetype = (typeof COGNITIVE_ARCHETYPES)[number];

export const REFLECTIVE_SUB_GENRES = [
  'biography',
  'memoir',
  'philosophy',
  'literature',
  'undecided',
] as const;
export type ReflectiveSubGenre = (typeof REFLECTIVE_SUB_GENRES)[number];

export type BookImportStatus =
  'uploading' | 'parsing' | 'parse_failed' | 'parse_canceled' | 'readable';

export const TEXT_LAYER_TYPES = ['native', 'ocr'] as const;
export type TextLayerType = (typeof TEXT_LAYER_TYPES)[number];

export type ChapterSource = 'outline' | 'heuristic' | 'fallback';

export type ChapterDetectionMethod =
  'outline' | 'toc' | 'heuristic' | 'ai' | 'fallback';

export const SECTION_KINDS = [
  'content',
  'front_matter',
  'back_matter',
  'toc',
] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

export const SECTION_KIND_SOURCES = ['rule', 'ai', 'user'] as const;
export type SectionKindSource = (typeof SECTION_KIND_SOURCES)[number];

export type JobStatus =
  'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'retrying';

export type ParseStage =
  'upload' | 'parse' | 'ocr' | 'chapterize' | 'prep' | 'qc';

export type BookFileFormat = 'pdf' | 'epub';

export const PREFERRED_RENDER_MODES = ['auto', 'canvas', 'reflow'] as const;
export type PreferredRenderMode = (typeof PREFERRED_RENDER_MODES)[number];

export const PAGE_BLOCKS_LAYER_MODES = ['auto', 'native', 'ocr'] as const;
export type PageBlocksLayerMode = (typeof PAGE_BLOCKS_LAYER_MODES)[number];

export const MAX_PAGE_BLOCKS_WINDOW_SPAN = 20 as const;

export type AsyncJobType = 'pdf_parse' | 'epub_parse' | 'ocr' | 'prep' | 'qc';

export function isBookParseJobType(jobType: AsyncJobType): boolean {
  return jobType === 'pdf_parse' || jobType === 'epub_parse';
}

export interface SpanPiece {
  readonly renderedStart: number;
  readonly renderedEnd: number;
  readonly physicalPage: number;
  readonly rawStartOffset: number;
  readonly rawEndOffset: number;
}

export interface PreSplitSentence {
  readonly sentenceId: string;
  readonly renderedStart: number;
  readonly renderedEnd: number;
  readonly physicalPage: number;
}

export type SemanticBlock =
  | {
      kind: 'heading';
      blockId: string;
      level: 1 | 2 | 3 | 4;
      text: string;
      pieces: readonly SpanPiece[];
      sentences: readonly PreSplitSentence[];
    }
  | {
      kind: 'paragraph' | 'blockquote';
      blockId: string;
      text: string;
      pieces: readonly SpanPiece[];
      sentences: readonly PreSplitSentence[];
      footnoteRefs?: readonly {
        logicalKey: string;
        renderedOffset: number;
        label: string;
      }[];
    }
  | {
      kind: 'code';
      blockId: string;
      language: string | null;
      text: string;
      pieces: readonly SpanPiece[];
    }
  | {
      kind: 'list';
      blockId: string;
      ordered: boolean;
      items: readonly {
        text: string;
        pieces: readonly SpanPiece[];
        sentences: readonly PreSplitSentence[];
      }[];
    }
  | {
      kind: 'figure';
      blockId: string;
      assetLogicalKey: string | null;
      physicalPage: number;
      regionBox: NormalizedRegionBox | null;
      caption: string | null;
    }
  | {
      kind: 'table';
      blockId: string;
      rows: readonly (readonly string[])[];
      pieces: readonly SpanPiece[];
    }
  | { kind: 'divider'; blockId: string };

const SOFT_DELETE_RETENTION_DAYS = 7 as const;
export const SOFT_DELETE_RETENTION_MS =
  SOFT_DELETE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export const LIBRARY_API_ROUTES = {
  books: '/v1/books',
  booksUpload: '/v1/books/upload',
  booksTrash: '/v1/books/trash',
  booksPurgeExpired: '/v1/books/purge-expired',
  bookPageBlocks: '/v1/books/:id/page-blocks',
  bookMediaAssets: '/v1/books/:id/media-assets',
  bookMediaAssetFile: '/v1/books/:id/media-assets/:assetId/file',
  bookEpubReparseSpine: '/v1/books/:id/epub/reparse-spine',
  jobs: '/v1/jobs',
} as const;

export function buildBookRoute(bookId: string): string {
  return `${LIBRARY_API_ROUTES.books}/${encodeURIComponent(bookId)}`;
}

export function buildBookPdfRoute(bookId: string): string {
  return `${buildBookRoute(bookId)}/pdf`;
}

export function buildBookPagesRoute(
  bookId: string,
  layer: TextLayerType = 'native',
): string {
  return `${buildBookRoute(bookId)}/pages?layer=${encodeURIComponent(layer)}`;
}

export function buildBookPageBlocksRoute(
  bookId: string,
  options: {
    readonly from: number;
    readonly to: number;
    readonly layer?: PageBlocksLayerMode;
  },
): string {
  const base = `${buildBookRoute(bookId)}/page-blocks?from=${encodeURIComponent(String(options.from))}&to=${encodeURIComponent(String(options.to))}`;
  return options.layer !== undefined
    ? `${base}&layer=${encodeURIComponent(options.layer)}`
    : base;
}

export function buildBookMediaAssetsRoute(
  bookId: string,
  options?: { readonly from?: number; readonly to?: number },
): string {
  const base = `${buildBookRoute(bookId)}/media-assets`;
  const parts: string[] = [];
  if (options?.from !== undefined) {
    parts.push(`from=${encodeURIComponent(String(options.from))}`);
  }
  if (options?.to !== undefined) {
    parts.push(`to=${encodeURIComponent(String(options.to))}`);
  }
  return parts.length > 0 ? `${base}?${parts.join('&')}` : base;
}

export function buildBookMediaAssetFileRoute(
  bookId: string,
  assetId: string,
): string {
  return `${buildBookRoute(bookId)}/media-assets/${encodeURIComponent(assetId)}/file`;
}

export function buildBookEpubReparseSpineRoute(bookId: string): string {
  return `${buildBookRoute(bookId)}/epub/reparse-spine`;
}

export function buildBookChaptersRoute(bookId: string): string {
  return `${buildBookRoute(bookId)}/chapters`;
}

export function buildBookChaptersRedetectRoute(bookId: string): string {
  return `${buildBookChaptersRoute(bookId)}/redetect`;
}

export function buildBookChaptersReclassifyRoute(bookId: string): string {
  return `${buildBookChaptersRoute(bookId)}/reclassify`;
}

export function buildBookChaptersMergeRoute(bookId: string): string {
  return `${buildBookChaptersRoute(bookId)}/merge`;
}

export function buildBookCropMarginsRecomputeRoute(bookId: string): string {
  return `${buildBookRoute(bookId)}/crop-margins/recompute`;
}

export function buildBookRestoreRoute(bookId: string): string {
  return `${buildBookRoute(bookId)}/restore`;
}

export function buildBookTrashRoute(bookId: string): string {
  return `${LIBRARY_API_ROUTES.booksTrash}/${encodeURIComponent(bookId)}`;
}

export function buildJobRoute(jobId: string): string {
  return `${LIBRARY_API_ROUTES.jobs}/${encodeURIComponent(jobId)}`;
}

export function buildJobEventsRoute(jobId: string): string {
  return `${buildJobRoute(jobId)}/events`;
}

export function buildJobRetryRoute(jobId: string): string {
  return `${buildJobRoute(jobId)}/retry`;
}

export function buildJobCancelRoute(jobId: string): string {
  return `${buildJobRoute(jobId)}/cancel`;
}

export interface BookSummary {
  readonly id: string;
  readonly fileHash: string;
  readonly title: string;
  readonly originalFilename: string;
  readonly fileSizeBytes: number;
  readonly originalPdfPath: string;
  readonly fileFormat: BookFileFormat;
  readonly preferredRenderMode: PreferredRenderMode;
  readonly readingMode: ReadingMode;
  readonly prepStrategy: PrepStrategy;
  readonly cognitiveArchetype: CognitiveArchetype;
  readonly archetypeConfirmed: boolean;
  readonly subGenre: ReflectiveSubGenre;
  readonly allowOutboundContent: boolean;
  readonly readingGoal: string | null;
  readonly pageCount: number;
  readonly pageOffset: number | null;
  readonly cropMargins: BookCropMargins | null;
  readonly importStatus: BookImportStatus;
  readonly deletedAt: string | null;
  readonly purgeAfter: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PdfParagraph {
  readonly index: number;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly yTop: number;
  readonly yBottom: number;
  readonly fontSize: number;
  readonly lineCount: number;
}

export interface BookPageLayer {
  readonly bookId: string;
  readonly physicalPage: number;
  readonly layerType: TextLayerType;
  readonly printedPage: string;
  readonly canonicalText: string;
  readonly paragraphs: readonly PdfParagraph[];
  readonly hasNativeText: boolean;
  readonly charCount: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly extractedAt: string;
  readonly wordBoxes?: readonly OcrWordBox[];
}

export interface BookChapterSummary {
  readonly id: string;
  readonly bookId: string;
  readonly chapterIndex: number;
  readonly title: string;
  readonly level: number;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly startPrintedPage: string;
  readonly endPrintedPage: string;
  readonly source: ChapterSource;
  readonly confidence: number;
  readonly createdAt: string;
  readonly sectionKind: SectionKind;
  readonly kindSource: SectionKindSource;
  readonly kindConfidence: number;
  readonly kindDisagreement: boolean;
  readonly prepEnabled: boolean;
  readonly prepStartPhysicalPage: number | null;
  readonly prepEndPhysicalPage: number | null;
}

export interface ParseJobSummary {
  readonly id: string;
  readonly jobType: AsyncJobType;
  readonly bookId: string;
  readonly status: JobStatus;
  readonly stage: ParseStage;
  readonly progressPercent: number;
  readonly processedPages: number;
  readonly totalPages: number;
  readonly attempt: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly ocrEngine?: OcrEngineKind | null;
  readonly ocrFallbackFrom?: OcrEngineKind | null;
  readonly ocrPendingPages?: number;
}

export interface RetryJobRequest {
  readonly overrideOcrEngine?: OcrEngineKind;
}

export interface ParseJobSsePayload {
  readonly type: 'snapshot' | 'update';
  readonly job: ParseJobSummary;
  readonly timestamp: string;
}

export interface UploadBookResponse {
  readonly deduplicated: boolean;
  readonly restoredFromTrash: boolean;
  readonly message: string;
  readonly book: BookSummary;
  readonly job: ParseJobSummary | null;
}

export interface UpdateBookMetadataRequest {
  readonly title?: string;
  readonly readingMode?: ReadingMode;
  readonly prepStrategy?: PrepStrategy;
  readonly cognitiveArchetype?: CognitiveArchetype;
  readonly subGenre?: ReflectiveSubGenre;
  readonly allowOutboundContent?: boolean;
  readonly readingGoal?: string | null;
  readonly pageOffset?: number | null;
  readonly preferredRenderMode?: PreferredRenderMode;
}

export interface BookDetailResponse {
  readonly book: BookSummary;
  readonly chapters: readonly BookChapterSummary[];
  readonly latestJob: ParseJobSummary | null;
  readonly chapterMaintenance: {
    readonly hasActiveJob: boolean;
    readonly hasExistingPrep: boolean;
    readonly hasRealLearningHistory: boolean;
    readonly chapters: readonly {
      readonly chapterId: string;
      readonly hasPrep: boolean;
      readonly hasRealLearningHistory: boolean;
    }[];
  };
}

export interface BooksListResponse {
  readonly books: readonly BookSummary[];
}

export interface BookPagesResponse {
  readonly bookId: string;
  readonly layerType: TextLayerType;
  readonly pages: readonly BookPageLayer[];
}

export interface PageBlocksEntry {
  readonly physicalPage: number;
  readonly layerType: TextLayerType;
  readonly hasVisualFigures: boolean;
  readonly hasStitchedNextPrefix: boolean;
  readonly skippedHeadEndOffset: number;
  readonly blocks: readonly SemanticBlock[];
}

export interface GetBookPageBlocksResponse {
  readonly bookId: string;
  readonly totalPages: number;
  readonly fromPage: number;
  readonly toPage: number;
  readonly pages: readonly PageBlocksEntry[];
}

export interface BookImageAssetSummary {
  readonly id: string;
  readonly assetKind: 'image';
  readonly logicalKey: string;
  readonly physicalPage: number;
  readonly mimeType: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly altOrCaption: string | null;
  readonly fileUrl: string;
}

export interface BookFootnoteAssetSummary {
  readonly id: string;
  readonly assetKind: 'footnote';
  readonly logicalKey: string;
  readonly physicalPage: number;
  readonly footnoteText: string;
}

export interface BookMediaAssetsResponse {
  readonly bookId: string;
  readonly images: readonly BookImageAssetSummary[];
  readonly footnotes: readonly BookFootnoteAssetSummary[];
}

export interface ReparseEpubSpineRequest {
  readonly spineItemId: string;
  readonly targetPageChars?: number;
}

export interface ReparseEpubSpineResponse {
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

export interface BookChaptersResponse {
  readonly bookId: string;
  readonly chapters: readonly BookChapterSummary[];
}

export interface MergeChaptersRequest {
  readonly chapterIds: readonly string[];
  readonly title?: string;
  readonly clearExistingPrep?: boolean;
  readonly clearLearningHistory?: boolean;
}

export interface MergeChaptersResponse {
  readonly bookId: string;
  readonly mergedChapter: BookChapterSummary;
  readonly chapters: readonly BookChapterSummary[];
  readonly clearedExistingPrep: boolean;
  readonly clearedLearningHistory: boolean;
  readonly reboundNotesCount: number;
}

export type ChapterGranularity = 'auto' | 'level1' | 'level2';

export interface RedetectChaptersRequest {
  readonly clearExistingPrep?: boolean;
  readonly clearLearningHistory?: boolean;
  readonly granularity?: ChapterGranularity;
}

export interface RedetectChaptersResponse {
  readonly bookId: string;
  readonly chapters: readonly BookChapterSummary[];
  readonly detectionMethod: ChapterDetectionMethod;
  readonly clearedExistingPrep: boolean;
  readonly clearedLearningHistory: boolean;
  readonly aiReviewStatus: 'applied' | 'fallback' | 'skipped';
}

export interface ReclassifyChaptersResponse {
  readonly bookId: string;
  readonly chapters: readonly BookChapterSummary[];
  readonly changedCount: number;
  readonly preservedUserCount: number;
  readonly aiReviewStatus: 'applied' | 'fallback' | 'skipped';
}

export interface SoftDeleteBookResponse {
  readonly book: BookSummary;
  readonly deletedAt: string;
  readonly purgeAfter: string;
}

export interface RestoreBookResponse {
  readonly book: BookSummary;
}

export interface ClearTrashRequest {
  readonly books: readonly {
    readonly id: string;
    readonly deletedAt: string;
  }[];
}

export interface ClearTrashResponse extends PurgeExpiredBooksResponse {
  readonly failedBookIds: readonly string[];
  readonly skippedBookIds: readonly string[];
}

export interface PurgeExpiredBooksResponse {
  readonly purgedBookIds: readonly string[];
  readonly purgedCount: number;
  readonly verifiedZeroResidue: boolean;
}

export interface JobResponse {
  readonly job: ParseJobSummary;
  readonly completedCheckpoints: number;
}

export function isTerminalJobStatus(status: JobStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'canceled';
}
