import type { ApiErrorBody } from './contracts.ts';
import type { ReasoningLevel } from './model-contracts.ts';
import type { NoteRecord, QuoteAnchor } from './note-contracts.ts';
import type { JumpCard } from './reflective-contracts.ts';

export const QUIZ_SCOPES = [
  'read_chapters',
  'selected_chapters',
  'full_book',
  'weak_and_questions',
] as const;

export type QuizScope = (typeof QUIZ_SCOPES)[number];

export const QUIZ_LENSES = [
  'fallacy_trap',
  'boundary_failure',
  'cross_chapter_bridge',
  'case_diagnosis',
  'personal_clash',
  'core_skeleton',
] as const;

export type QuizLens = (typeof QUIZ_LENSES)[number];

export type QuizSessionStatus =
  'generating' | 'active' | 'completed' | 'failed';

export const QUIZ_STANCES = ['valid', 'flawed'] as const;

export type QuizStance = (typeof QUIZ_STANCES)[number];

export type QuizGroundedVerdict = 'strong' | 'partial' | 'missed';

export type QuizReasoningVerdict = 'coherent' | 'flawed' | 'unanswered';

export const QUIZ_SYNC_RATINGS = ['again', 'hard', 'good'] as const;

export type QuizSyncRating = (typeof QUIZ_SYNC_RATINGS)[number];

export const QUIZ_API_ROUTES = {
  listOrCreateSessions: '/v1/books/:bookId/quizzes',
  getSession: '/v1/books/:bookId/quizzes/:sessionId',
  gradeItem: '/v1/books/:bookId/quizzes/:sessionId/items/:itemId/grade',
  followupItem: '/v1/books/:bookId/quizzes/:sessionId/items/:itemId/followup',
  syncItemFsrs: '/v1/books/:bookId/quizzes/:sessionId/items/:itemId/sync-fsrs',
  saveItemNote: '/v1/books/:bookId/quizzes/:sessionId/items/:itemId/save-note',
} as const;

export interface QuizFollowupMessage {
  readonly role: 'reader' | 'assistant';
  readonly content: string;
  readonly createdAt: string;
}

interface QuizItemStemView {
  readonly title: string;
  readonly prompt: string;
  readonly requiresStanceChoice: boolean;
}

interface QuizItemRevealedKey {
  readonly hiddenTruthStance: QuizStance | null;
  readonly trapExplanation: string | null;
  readonly referencePoints: readonly string[];
}

export interface QuizItemView {
  readonly id: string;
  readonly quizSessionId: string;
  readonly bookId: string;
  readonly itemIndex: number;
  readonly lens: QuizLens;
  readonly targetObjectIds: readonly string[];
  readonly targetClusterIds: readonly string[];
  readonly sourceNoteId: string | null;
  readonly stem: QuizItemStemView;
  readonly revealedKey: QuizItemRevealedKey | null;
  readonly evidenceAnchors: readonly QuoteAnchor[];
  readonly userStance: QuizStance | null;
  readonly answerText: string | null;
  readonly feedbackMd: string | null;
  readonly thought: string | null;
  readonly groundedVerdict: QuizGroundedVerdict | null;
  readonly reasoningVerdict: QuizReasoningVerdict | null;
  readonly matchedObjectIds: readonly string[];
  readonly weakObjectIds: readonly string[];
  readonly followupPrompt: string | null;
  readonly jumpCards: readonly JumpCard[];
  readonly followupMessages: readonly QuizFollowupMessage[];
  readonly fsrsSyncedAt: string | null;
  readonly savedNoteId: string | null;
  readonly createdAt: string;
  readonly answeredAt: string | null;
}

export interface QuizSessionSummary {
  readonly id: string;
  readonly bookId: string;
  readonly scopeKind: QuizScope;
  readonly allowedChapterIds: readonly string[];
  readonly lenses: readonly QuizLens[];
  readonly itemCount: number;
  readonly answeredCount: number;
  readonly status: QuizSessionStatus;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface QuizSessionListResponse {
  readonly sessions: readonly QuizSessionSummary[];
}

export interface QuizSessionDetailResponse {
  readonly session: QuizSessionSummary;
  readonly items: readonly QuizItemView[];
}

export interface CreateQuizSessionRequest {
  readonly scopeKind: QuizScope;
  readonly selectedChapterIds?: readonly string[];
  readonly includeUnread?: boolean;
  readonly lenses: readonly QuizLens[];
  readonly itemCount: number;
  readonly requestId?: string;
  readonly providerId?: string;
  readonly model?: string;
  readonly reasoningLevel?: ReasoningLevel;
}

export interface GradeQuizItemRequest {
  readonly requestId: string;
  readonly userStance?: QuizStance | null;
  readonly answerText: string;
  readonly providerId?: string;
  readonly model?: string;
  readonly reasoningLevel?: ReasoningLevel;
}

export type QuizGradeStreamEvent =
  | { readonly type: 'thought_delta'; readonly text: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | {
      readonly type: 'verdict';
      readonly item: QuizItemView;
      readonly sessionStatus: QuizSessionStatus;
    }
  | { readonly type: 'canceled'; readonly reason?: string }
  | { readonly type: 'error'; readonly error: ApiErrorBody };

export interface FollowupQuizItemRequest {
  readonly requestId?: string;
  readonly message: string;
  readonly providerId?: string;
  readonly model?: string;
  readonly reasoningLevel?: ReasoningLevel;
}

export type QuizFollowupStreamEvent =
  | { readonly type: 'thought_delta'; readonly text: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | {
      readonly type: 'done';
      readonly item: QuizItemView;
      readonly message: QuizFollowupMessage;
    }
  | { readonly type: 'canceled'; readonly reason?: string }
  | { readonly type: 'error'; readonly error: ApiErrorBody };

export interface SyncQuizItemFsrsRequest {
  readonly objectIds?: readonly string[];
  readonly rating?: QuizSyncRating;
  readonly ratingsByObjectId?: Readonly<Record<string, QuizSyncRating>>;
  readonly localDay?: string;
  readonly tzOffset?: number;
}

export interface SyncQuizItemFsrsResultItem {
  readonly objectId: string;
  readonly finalRating: QuizSyncRating;
  readonly dueAt: string | null;
}

export interface SyncQuizItemFsrsResponse {
  readonly itemId: string;
  readonly alreadySynced: boolean;
  readonly fsrsSyncedAt: string;
  readonly syncedObjectIds: readonly string[];
  readonly results: readonly SyncQuizItemFsrsResultItem[];
}

export interface SaveQuizItemNoteResponse {
  readonly itemId: string;
  readonly alreadySaved: boolean;
  readonly note: NoteRecord;
}
