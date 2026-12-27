import type { FsrsRating } from './cognitive-contracts.ts';
import type { FsrsCardState } from './fsrs-domain.ts';
import type {
  BookChapterSummary,
  BookSummary,
  SemanticBlock,
  TextLayerType,
} from './library-contracts.ts';
import type {
  NoteCategory,
  NoteRecord,
  QuoteAnchor,
} from './note-contracts.ts';

export const OFFLINE_API_ROUTES = {
  bookOfflinePack: '/v1/books/:bookId/offline-pack',
  reviewOfflineSnapshot: '/v1/review/offline-snapshot',
  replayOfflineQueue: '/v1/offline/replay',
} as const;

export const OFFLINE_SNAPSHOT_DEFAULT_LIMIT = 50 as const;
export const OFFLINE_SNAPSHOT_MAX_LIMIT = 100 as const;
export const OFFLINE_REPLAY_MAX_ITEMS = 100 as const;

export function buildBookOfflinePackRoute(bookId: string): string {
  return `/v1/books/${encodeURIComponent(bookId)}/offline-pack`;
}

export function buildReviewOfflineSnapshotRoute(limit?: number): string {
  if (limit === undefined) {
    return OFFLINE_API_ROUTES.reviewOfflineSnapshot;
  }
  return `${OFFLINE_API_ROUTES.reviewOfflineSnapshot}?limit=${encodeURIComponent(String(limit))}`;
}

export interface OfflinePackPageBlock {
  readonly physicalPage: number;
  readonly layerType: TextLayerType;
  readonly printedPage: string;
  readonly canonicalText: string;
  readonly hasVisualFigures: boolean;
  readonly hasStitchedNextPrefix: boolean;
  readonly skippedHeadEndOffset: number;
  readonly blocks: readonly SemanticBlock[];
}

export interface BookOfflinePackResponse {
  readonly book: BookSummary;
  readonly chapters: readonly BookChapterSummary[];
  readonly pageBlocks: readonly OfflinePackPageBlock[];
  readonly footnotes: Readonly<Record<string, string>>;
  readonly notes: readonly NoteRecord[];
  readonly packedAt: string;
}

export interface ReviewOfflineSnapshotItem {
  readonly objectId: string;
  readonly bookId: string;
  readonly bookTitle: string;
  readonly chapterId: string | null;
  readonly chapterTitle: string | null;
  readonly statement: string;
  readonly currentStateVersion: number;
  readonly currentLastReview: string | null;
  readonly fsrsState: FsrsCardState;
  readonly questionStem: string;
  readonly answerPoints: readonly {
    readonly objectId: string;
    readonly text: string;
  }[];
  readonly evidenceAnchors: readonly QuoteAnchor[];
}

export interface ReviewOfflineSnapshotResponse {
  readonly items: readonly ReviewOfflineSnapshotItem[];
  readonly snapshotAt: string;
}

type OfflineCreateNoteAnchor =
  | {
      readonly kind: 'quote';
      readonly physicalPage: number;
      readonly layerType: TextLayerType;
      readonly startOffset: number;
      readonly endOffset: number;
      readonly quote: string;
      readonly contextBefore: string;
      readonly contextAfter: string;
      readonly printedPage?: string;
    }
  | {
      readonly kind: 'chapter';
      readonly chapterId?: string | null;
      readonly physicalPage?: number | null;
    }
  | {
      readonly kind: 'book';
      readonly physicalPage?: number | null;
    };

export interface OfflineCreateNoteAction {
  readonly actionType: 'create_note';
  readonly requestId: string;
  readonly noteId: string;
  readonly bookId: string;
  readonly chapterId: string | null;
  readonly type: 'highlight' | 'margin';
  readonly category?: NoteCategory;
  readonly body: string;
  readonly anchor: OfflineCreateNoteAnchor;
  readonly createdAt: string;
}

export interface OfflineMentalReviewAction {
  readonly actionType: 'mental_review';
  readonly requestId: string;
  readonly objectId: string;
  readonly bookId: string;
  readonly chapterId: string | null;
  readonly expectedStateVersion: number;
  readonly rating: FsrsRating;
  readonly offlineReviewedAt: string;
  readonly localDay: string;
  readonly tzOffsetMinutes: number;
  readonly questionSnapshotJson?: string;
}

export type OfflineReplayAction =
  OfflineCreateNoteAction | OfflineMentalReviewAction;

export interface OfflineReplayRequest {
  readonly items: readonly OfflineReplayAction[];
}

export type OfflineReplayItemResult =
  | {
      readonly requestId: string;
      readonly actionType: 'create_note';
      readonly itemStatus:
        'duplicate_ack' | 'missing_skipped' | 'applied' | 'applied_reanchor';
      readonly noteId?: string;
    }
  | {
      readonly requestId: string;
      readonly actionType: 'mental_review';
      readonly itemStatus:
        'duplicate_ack' | 'missing_skipped' | 'applied' | 'superseded_ack';
    };

export interface OfflineReplayResponse {
  readonly results: readonly OfflineReplayItemResult[];
}
