import type { BookTakeawayItem } from './cognitive-session-contracts.ts';
import type { BookFileFormat, ReadingMode } from './library-contracts.ts';
import type { AnchorStatus, NoteCategory, NoteType } from './note-contracts.ts';

export const EXPORT_API_ROUTES = {
  exportBookMarkdown: '/v1/books/:bookId/export/markdown',
  exportBookJson: '/v1/books/:bookId/export/json',
  exportLibraryBundle: '/v1/export/library.zip',
} as const;

export function buildBookExportMarkdownRoute(
  bookId: string,
  bundle?: 'zip' | 'md',
): string {
  const base = `/v1/books/${encodeURIComponent(bookId)}/export/markdown`;
  return bundle ? `${base}?bundle=${bundle}` : base;
}

export function buildBookExportJsonRoute(bookId: string): string {
  return `/v1/books/${encodeURIComponent(bookId)}/export/json`;
}

interface ExportedBookMetadata {
  readonly id: string;
  readonly title: string;
  readonly originalFilename: string;
  readonly readingMode: ReadingMode;
  readonly cognitiveArchetype: string;
  readonly subGenre: string;
  readonly fileFormat: BookFileFormat;
  readonly pageCount: number;
  readonly pageOffset: number | null;
  readonly readingGoal: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface ExportedChapterRecord {
  readonly id: string;
  readonly chapterIndex: number;
  readonly title: string;
  readonly level: number;
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly startPrintedPage: string;
  readonly endPrintedPage: string;
  readonly sectionKind: string;
  readonly prepEnabled: boolean;
}

interface ExportedNoteAiDraft {
  readonly category: 'question' | 'disagree';
  readonly title: string;
  readonly summary: string;
  readonly modelDisplayName: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface ExportedNoteRecord {
  readonly id: string;
  readonly type: NoteType;
  readonly body: string;
  readonly category: NoteCategory | null;
  readonly anchorKind: 'quote' | 'chapter' | 'book' | 'region';
  readonly anchorStatus: AnchorStatus;
  readonly chapterId: string | null;
  readonly physicalPage: number | null;
  readonly printedPage: string | null;
  readonly startOffset: number | null;
  readonly endOffset: number | null;
  readonly quote: string | null;
  readonly regionBox: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  } | null;
  readonly assetPath: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly aiDraft: ExportedNoteAiDraft | null;
}

interface ExportedKnowledgeCluster {
  readonly id: string;
  readonly chapterId: string;
  readonly clusterSeq: number;
  readonly claim: string;
  readonly importance: number;
  readonly childObjectIds: readonly string[];
  readonly stale: boolean;
  readonly isOrphaned: boolean;
  readonly coverageRatio: number | null;
}

interface ExportedKnowledgeObject {
  readonly id: string;
  readonly chapterId: string | null;
  readonly chapterSeq: number;
  readonly objectType: 'claim' | 'concept' | 'relation';
  readonly statement: string;
  readonly status: string;
  readonly importance: number;
  readonly isOrphaned: boolean;
}

interface ExportedKnowledgeEdge {
  readonly id: string;
  readonly layer: 'l1' | 'l2';
  readonly sourceId: string;
  readonly targetId: string;
  readonly edgeType: string;
}

interface ExportedReviewState {
  readonly knowledgeObjectId: string;
  readonly status: string;
  readonly dueAt: string | null;
  readonly postponedUntilAt: string | null;
  readonly lastVerdict: string | null;
  readonly lastRating: string | null;
  readonly retrievability: number | null;
  readonly masteryScore: number | null;
  readonly masteryColor: string;
  readonly needsRelearn: boolean;
  readonly exempt: boolean;
  readonly isStabilized: boolean;
  readonly consecutiveEasy: number;
  readonly updatedAt: string | null;
}

interface ExportedBookSynthesis {
  readonly id: string;
  readonly scopeKind: 'book' | 'part';
  readonly partChapterId: string | null;
  readonly status: 'active' | 'completed';
  readonly bridgeAttemptText: string | null;
  readonly bridgeFeedbackMd: string | null;
  readonly savedNoteId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BookExportJsonResponse {
  readonly schemaVer: 1;
  readonly exportedAt: string;
  readonly book: ExportedBookMetadata;
  readonly chapters: readonly ExportedChapterRecord[];
  readonly takeaways: readonly BookTakeawayItem[];
  readonly notes: readonly ExportedNoteRecord[];
  readonly knowledgeStructure: {
    readonly clusters: readonly ExportedKnowledgeCluster[];
    readonly objects: readonly ExportedKnowledgeObject[];
    readonly edges: readonly ExportedKnowledgeEdge[];
  };
  readonly reviewStates: readonly ExportedReviewState[];
  readonly syntheses: readonly ExportedBookSynthesis[];
}

export interface LibraryExportJson {
  readonly schemaVer: 1;
  readonly exportedAt: string;
  readonly bookCount: number;
  readonly books: readonly BookExportJsonResponse[];
}
