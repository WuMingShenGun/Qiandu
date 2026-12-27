import type { ApiErrorBody } from './contracts.ts';
import type { ReasoningLevel } from './model-contracts.ts';

export const SYNTHESIS_API_ROUTES = {
  list: '/v1/books/:bookId/syntheses',
  create: '/v1/books/:bookId/syntheses',
  grade: '/v1/books/:bookId/syntheses/:synthesisId/grade',
  complete: '/v1/books/:bookId/syntheses/:synthesisId/complete',
} as const;

export function buildBookSynthesesRoute(bookId: string): string {
  return SYNTHESIS_API_ROUTES.list.replace(
    ':bookId',
    encodeURIComponent(bookId),
  );
}

export function buildBookSynthesisGradeRoute(
  bookId: string,
  synthesisId: string,
): string {
  return SYNTHESIS_API_ROUTES.grade
    .replace(':bookId', encodeURIComponent(bookId))
    .replace(':synthesisId', encodeURIComponent(synthesisId));
}

export function buildBookSynthesisCompleteRoute(
  bookId: string,
  synthesisId: string,
): string {
  return SYNTHESIS_API_ROUTES.complete
    .replace(':bookId', encodeURIComponent(bookId))
    .replace(':synthesisId', encodeURIComponent(synthesisId));
}

export type SynthesisScopeKind = 'book' | 'part';
export type SynthesisStatus = 'active' | 'completed';
type SynthesisTensionVerdict = 'strong' | 'partial' | 'missed';

export interface SynthesisAnchor {
  readonly physicalPage: number;
  readonly quote: string;
}

export interface SynthesisSkeletonNode {
  readonly nodeKey: string;
  readonly chapterId: string;
  readonly chapterTitle: string;
  readonly clusterIds: readonly string[];
  readonly visibleSummary: string;
  readonly isBlindBox: boolean;
  readonly hiddenBridgeAnswer: string | null;
  readonly evidenceAnchors: readonly SynthesisAnchor[];
}

export interface SynthesisTensionQuestion {
  readonly questionKey: string;
  readonly prompt: string;
  readonly involvedClusterIds: readonly string[];
  readonly referencePoints: readonly string[];
  readonly evidenceAnchors: readonly SynthesisAnchor[];
  readonly answerText?: string | null;
  readonly verdict?: SynthesisTensionVerdict | null;
}

export interface SynthesisScopeSummary {
  readonly scopeKind: SynthesisScopeKind;
  readonly partChapterId: string | null;
  readonly title: string;
  readonly unlocked: boolean;
  readonly allCompleted: boolean;
  readonly canStartManually: boolean;
  readonly completedChapterCount: number;
  readonly preparedChapterCount: number;
  readonly totalChapterCount: number;
  readonly readRatio: number;
  readonly activeSynthesisId: string | null;
  readonly completedSynthesisId: string | null;
}

export interface BookSynthesisRecord {
  readonly id: string;
  readonly bookId: string;
  readonly scopeKind: SynthesisScopeKind;
  readonly partChapterId: string | null;
  readonly title: string;
  readonly overviewPremise: string;
  readonly skeletonNodes: readonly SynthesisSkeletonNode[];
  readonly bridgeAttemptText: string | null;
  readonly bridgePass: boolean | null;
  readonly bridgeFeedbackMd: string | null;
  readonly bridgeThought: string | null;
  readonly tensionQuestions: readonly SynthesisTensionQuestion[];
  readonly distilledTakeawayTitle: string | null;
  readonly distilledTakeawayBody: string | null;
  readonly evidenceAnchors: readonly SynthesisAnchor[];
  readonly savedNoteId: string | null;
  readonly status: SynthesisStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BookSynthesesListResponse {
  readonly bookId: string;
  readonly scopes: readonly SynthesisScopeSummary[];
  readonly syntheses: readonly BookSynthesisRecord[];
}

export interface CreateBookSynthesisRequest {
  readonly scopeKind: SynthesisScopeKind;
  readonly partChapterId?: string | null;
  readonly requestId?: string;
  readonly model?: string;
  readonly providerId?: string;
  readonly reasoningLevel?: ReasoningLevel;
}

export interface BookSynthesisResponse {
  readonly synthesis: BookSynthesisRecord;
}

export interface SynthesisTensionAnswerInput {
  readonly questionKey: string;
  readonly answerText: string;
}

export interface GradeBookSynthesisRequest {
  readonly bridgeAttemptText: string;
  readonly tensionAnswers: readonly SynthesisTensionAnswerInput[];
  readonly requestId: string;
  readonly model?: string;
  readonly providerId?: string;
  readonly reasoningLevel?: ReasoningLevel;
}

export type BookSynthesisStreamEvent =
  | { readonly type: 'thought_delta'; readonly text: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'status'; readonly message: string }
  | { readonly type: 'done'; readonly synthesis: BookSynthesisRecord }
  | { readonly type: 'canceled'; readonly reason?: string }
  | { readonly type: 'error'; readonly error: ApiErrorBody };

export interface CompleteBookSynthesisRequest {
  readonly title?: string;
  readonly body?: string;
}

export interface CompleteBookSynthesisResponse {
  readonly synthesis: BookSynthesisRecord;
  readonly noteId: string;
  readonly takeawayEventId: string;
}
