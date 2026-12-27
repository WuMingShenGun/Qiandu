import type {
  CheckpointStatus,
  LearningSessionRecord,
} from './cognitive-contracts.ts';
import type { ReadingMode } from './library-contracts.ts';
import type { QuoteAnchor } from './note-contracts.ts';
import type { PausePointSnapshot } from './reflective-contracts.ts';

export const COGNITIVE_SESSION_API_ROUTES = {
  progress: '/v1/books/:bookId/progress',
  sessions: '/v1/books/:bookId/sessions',
  active: '/v1/books/:bookId/sessions/active',
  session: '/v1/sessions/:sessionId',
  preReading: '/v1/books/:bookId/chapters/:chapterId/pre-reading',
  bookTakeaways: '/v1/books/:bookId/takeaways',
} as const;

export const buildReadingProgressRoute = (bookId: string) =>
  COGNITIVE_SESSION_API_ROUTES.progress.replace(
    ':bookId',
    encodeURIComponent(bookId),
  );
export const buildLearningSessionsRoute = (bookId: string) =>
  COGNITIVE_SESSION_API_ROUTES.sessions.replace(
    ':bookId',
    encodeURIComponent(bookId),
  );
export const buildActiveSessionRoute = (bookId: string) =>
  COGNITIVE_SESSION_API_ROUTES.active.replace(
    ':bookId',
    encodeURIComponent(bookId),
  );
export const buildLearningSessionRoute = (sessionId: string) =>
  COGNITIVE_SESSION_API_ROUTES.session.replace(
    ':sessionId',
    encodeURIComponent(sessionId),
  );
export const buildPreReadingRoute = (bookId: string, chapterId: string) =>
  COGNITIVE_SESSION_API_ROUTES.preReading
    .replace(':bookId', encodeURIComponent(bookId))
    .replace(':chapterId', encodeURIComponent(chapterId));
export const buildBookTakeawaysRoute = (bookId: string) =>
  COGNITIVE_SESSION_API_ROUTES.bookTakeaways.replace(
    ':bookId',
    encodeURIComponent(bookId),
  );

export const TAKEAWAY_KINDS = [
  'if_then',
  'belief_reversal',
  'synthesis',
  'insight',
] as const;
export type TakeawayKind = (typeof TAKEAWAY_KINDS)[number];

export interface TakeawayPayload {
  readonly schemaVer: 1;
  readonly kind: TakeawayKind;
  readonly title: string;
  readonly body: string;
  readonly source: {
    readonly chapterId: string | null;
    readonly objectIds: readonly string[];
    readonly noteId: string | null;
    readonly anchorPage: number | null;
  };
}

export interface BookTakeawayItem extends TakeawayPayload {
  readonly id: string;
  readonly chapterTitle: string | null;
  readonly createdAt: string;
}

/**
 * Aggregated book takeaways ordered by `createdAt DESC` (tie-broken by `id DESC`).
 */
export interface BookTakeawaysResponse {
  readonly bookId: string;
  readonly items: readonly BookTakeawayItem[];
  readonly countsByKind: Readonly<Record<TakeawayKind, number>>;
}

interface ChapterProgressState {
  chapterGoal: string | null;
  preReadingStatus: 'not_started' | 'completed' | 'skipped';
  checkpointStates: Record<string, CheckpointStatus>;
  postReadingMode?: 'full' | 'fast';
  postReadingStep?: string;
  updatedAt: string;
}

export interface ReadingProgressRecord {
  readonly bookId: string;
  readonly currentPhysicalPage: number;
  readonly currentChapterId: string | null;
  readonly currentUnitId: string | null;
  readonly lastStage: string;
  readonly scrollRatio: number;
  readonly zoom: number;
  readonly chapterStates: Readonly<Record<string, ChapterProgressState>>;
  readonly updatedAt: string;
  readonly pausePoint: PausePointSnapshot | null;
}

export const MAX_VISIBLE_PAGE_RANGES = 20;

export interface VisiblePageRange {
  readonly physicalPage: number;
  readonly topRatio: number;
  readonly bottomRatio: number;
}

export interface ReadingProgressResponse {
  progress: ReadingProgressRecord;
}
export type UpdateReadingProgressRequest = Partial<
  Omit<
    ReadingProgressRecord,
    'bookId' | 'updatedAt' | 'chapterStates' | 'pausePoint'
  >
> & {
  chapterId?: string;
  chapterState?: Partial<Omit<ChapterProgressState, 'updatedAt'>>;
  visiblePageRanges?: readonly VisiblePageRange[];
};

export interface LearningSessionResponse {
  session: LearningSessionRecord | null;
}
export interface StartLearningSessionRequest {
  stage: string;
  chapterId?: string | null;
  mode?: ReadingMode;
  resumePayload?: LearningSessionRecord['resumePayload'];
}
export type UpdateLearningSessionRequest = Partial<
  Omit<StartLearningSessionRequest, 'mode'>
> & { close?: boolean };

interface PreReadingQuestionView {
  questionId: string;
  stem: string;
  coverageObjectIds: readonly string[];
  evidenceAnchors: readonly QuoteAnchor[];
  existingAnswer?: string;
}
export interface PreReadingStateResponse {
  bookId: string;
  chapterId: string;
  bookGoal: string | null;
  chapterGoal: string | null;
  preReadingStatus: ChapterProgressState['preReadingStatus'];
  questions: readonly PreReadingQuestionView[];
}
export interface SubmitPreReadingRequest {
  sessionId?: string;
  chapterGoal?: string | null;
  useBookGoal?: boolean;
  action: 'submit' | 'skip';
  answers?: readonly { questionId: string; answerText: string }[];
  requestId: string;
  localDay?: string;
  tzOffset?: number;
}

export function createGenerationGuard() {
  let generation = 0;
  let currentBook: string;
  let currentChapter: string | null;
  return {
    begin(bookId: string, chapterId: string | null) {
      currentBook = bookId;
      currentChapter = chapterId;
      return { bookId, chapterId, generation: ++generation };
    },
    isCurrent(token: {
      bookId: string;
      chapterId: string | null;
      generation: number;
    }) {
      return (
        token.bookId === currentBook &&
        token.chapterId === currentChapter &&
        token.generation === generation
      );
    },
    invalidate() {
      generation++;
    },
  };
}
