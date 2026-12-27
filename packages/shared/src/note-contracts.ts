/**
 * Note domain types, constants, requests/responses, and route builders.
 */

import type { TextLayerType } from './library-contracts.ts';
import type {
  NoteAiDraftRecord,
  NoteCategorySource,
} from './reflective-contracts.ts';

// ─── Constants ────────────────────────────────────────────────────────────────

export type NoteType = 'margin' | 'insight';

export const NOTE_CATEGORIES = [
  'thought',
  'question',
  'disagree',
  'connection',
] as const;
export type NoteCategory = (typeof NOTE_CATEGORIES)[number];

export const ANCHOR_STATUSES = ['anchored', 'needs_reanchor'] as const;
export type AnchorStatus = (typeof ANCHOR_STATUSES)[number];

export type RelocationStage =
  'exact_offset' | 'context' | 'quote' | 'chapter' | 'book' | 'failed';

export const NOTE_UNDO_WINDOW_MS = 5_000;

// ─── Anchor discriminated union ───────────────────────────────────────────────

export interface QuoteAnchor {
  readonly kind: 'quote';
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly layerType: TextLayerType;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly quote: string;
  readonly contextBefore: string;
  readonly contextAfter: string;
}

export interface ChapterAnchor {
  readonly kind: 'chapter';
  readonly chapterId: string;
}

export interface NormalizedRegionBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface RegionCropRequest {
  readonly regionBox: NormalizedRegionBox;
}

export interface RegionCropResponse {
  readonly cropId: string;
  readonly cropImagePath: string;
  readonly cropImageUrl: string;
  readonly widthPx: number;
  readonly heightPx: number;
}

export interface RegionVisualQueryRequest extends RegionCropRequest {
  readonly physicalPage: number;
  readonly cropImagePath?: string;
  readonly prompt?: string;
}

export interface RegionAnchor {
  readonly kind: 'region';
  readonly physicalPage: number;
  readonly chapterId?: string | null;
  readonly regionBox: NormalizedRegionBox;
}

interface BookAnchor {
  readonly kind: 'book';
}

export type NoteAnchor =
  QuoteAnchor | ChapterAnchor | BookAnchor | RegionAnchor;

// ─── NoteRecord ───────────────────────────────────────────────────────────────

export interface NoteRecord {
  readonly id: string;
  readonly bookId: string;
  readonly type: NoteType;
  /** Empty string means highlight (划线); non-empty means annotation (批注). */
  readonly body: string;
  readonly category: NoteCategory | null;
  readonly categorySource?: NoteCategorySource | null;
  readonly aiDraft?: NoteAiDraftRecord | null;
  readonly anchor: NoteAnchor;
  readonly regionBox: NormalizedRegionBox | null;
  readonly cropImageUrl: string | null;
  readonly anchorStatus: AnchorStatus;
  readonly relocationStage?: RelocationStage;
  readonly createdAt: string;
  readonly updatedAt: string;
}

// ─── Requests & Responses ─────────────────────────────────────────────────────

export interface CreateNoteRequest {
  readonly bookId: string;
  readonly type: 'margin';
  readonly body?: string;
  readonly category?: NoteCategory | null;
  readonly anchor: QuoteAnchor | ChapterAnchor | RegionAnchor;
  readonly clientRequestId?: string;
  readonly cropImagePath?: string;
}

export interface CreateNotesBatchRequest {
  readonly items: readonly CreateNoteRequest[];
}

export interface CreateNotesResponse {
  readonly notes: NoteRecord[];
  /** Convenience: the first (or only) note. */
  readonly note: NoteRecord;
  readonly wasSplit: boolean;
}

export interface UpdateNoteRequest {
  readonly body?: string;
  readonly category?: NoteCategory | null;
}

export interface ReanchorNoteRequest {
  readonly anchor: QuoteAnchor;
}

export interface DeleteNoteResponse {
  readonly deletedNoteId: string;
  readonly undoToken: string;
  readonly undoExpiresAt: string;
}

export interface UndoDeleteNoteRequest {
  readonly undoToken: string;
}

export interface UndoDeleteNoteResponse {
  readonly note: NoteRecord;
}

export interface BookNotesListResponse {
  readonly bookId: string;
  readonly notes: NoteRecord[];
  readonly relocatedCount: number;
  readonly needsReanchorCount: number;
}

// ─── Route constants & builders ───────────────────────────────────────────────

export const NOTE_API_ROUTES = {
  notes: '/v1/notes',
  bookNotes: '/v1/books/:bookId/notes',
  note: '/v1/notes/:noteId',
  noteReanchor: '/v1/notes/:noteId/reanchor',
  noteUndoDelete: '/v1/notes/:noteId/undo-delete',
  cropRegionImage: '/v1/books/:bookId/pages/:physicalPage/region-crop',
  getCropImage: '/v1/books/:bookId/crops/:cropFile',
  queryRegionVisual: '/v1/books/:bookId/region-visual-query',
} as const;

export function buildBookNotesRoute(bookId: string): string {
  return `/v1/books/${encodeURIComponent(bookId)}/notes`;
}

export function buildNotesRoute(
  query?: import('./reflective-contracts.ts').NotesQueryParams,
): string {
  const params: string[] = [];
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== '') {
      params.push(
        `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`,
      );
    }
  }
  return `${NOTE_API_ROUTES.notes}${params.length ? `?${params.join('&')}` : ''}`;
}

export function buildNoteRoute(noteId: string): string {
  return `/v1/notes/${encodeURIComponent(noteId)}`;
}

export function buildNoteReanchorRoute(noteId: string): string {
  return `/v1/notes/${encodeURIComponent(noteId)}/reanchor`;
}

export function buildNoteUndoDeleteRoute(noteId: string): string {
  return `/v1/notes/${encodeURIComponent(noteId)}/undo-delete`;
}
