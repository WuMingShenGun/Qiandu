import type {
  BookQaLanguage,
  BookSourceLanguage,
  KnowledgeObjectRecord,
  LearningSessionRecord,
  PrepRerunStrategy,
  ReviewItemRecord,
} from './cognitive-contracts.ts';
import {
  buildBookRoute,
  type BookChapterSummary,
  type ParseJobSummary,
  type SectionKind,
  type SectionKindSource,
} from './library-contracts.ts';
import type { CheckpointMessageIntent } from './cognitive-checkpoint-contracts.ts';
import type { QuoteAnchor } from './note-contracts.ts';
import type { PrepMode } from './reflective-contracts.ts';

export const COGNITIVE_PREP_API_ROUTES = {
  bookStructure: '/v1/books/:bookId/prep/structure',
  rerunBookPrep: '/v1/books/:bookId/prep/rerun',
  rerunChapterPrep: '/v1/books/:bookId/chapters/:chapterId/prep/rerun',
  chapterSectionKind: '/v1/books/:bookId/chapters/:chapterId/section-kind',
  chapterPrepEnabled: '/v1/books/:bookId/chapters/:chapterId/prep-enabled',
  bookQaLanguage: '/v1/books/:bookId/qa-language',
  bookLearningRecords: '/v1/books/:bookId/learning-records',
} as const;

export const buildBookPrepRoute = (bookId: string) =>
  `${buildBookRoute(bookId)}/prep`;
export const buildBookStructureRoute = (bookId: string) =>
  `${buildBookPrepRoute(bookId)}/structure`;
export const buildBookPrepRerunRoute = (bookId: string) =>
  `${buildBookPrepRoute(bookId)}/rerun`;
export const buildChapterPrepRerunRoute = (bookId: string, chapterId: string) =>
  `${buildBookRoute(bookId)}/chapters/${encodeURIComponent(chapterId)}/prep/rerun`;
export const buildChapterSectionKindRoute = (
  bookId: string,
  chapterId: string,
) =>
  `${buildBookRoute(bookId)}/chapters/${encodeURIComponent(chapterId)}/section-kind`;
export const buildChapterPrepEnabledRoute = (
  bookId: string,
  chapterId: string,
) =>
  `${buildBookRoute(bookId)}/chapters/${encodeURIComponent(chapterId)}/prep-enabled`;
export const buildBookQaLanguageRoute = (bookId: string) =>
  `${buildBookRoute(bookId)}/qa-language`;
export const buildBookLearningRecordsRoute = (bookId: string) =>
  `${buildBookRoute(bookId)}/learning-records`;

export interface PrepRerunRequest {
  strategy: PrepRerunStrategy;
}

export interface UpdateChapterSectionKindRequest {
  sectionKind: SectionKind;
}

export interface ChapterSectionKindResponse {
  chapter: BookChapterSummary;
  job: ParseJobSummary | null;
}

export interface UpdateChapterPrepEnabledRequest {
  readonly prepEnabled: boolean;
}

export interface BookQuotaSnapshot {
  readonly denominator: number;
  readonly perBookRatio: number;
  readonly bookQuota: number;
  readonly activeCount: number;
  readonly pausedCount: number;
  readonly candidateCount: number;
}

export interface ChapterPrepEnabledResponse {
  readonly chapter: BookChapterSummary;
  readonly job: ParseJobSummary | null;
  readonly quota: BookQuotaSnapshot;
}

export interface UpdateBookQaLanguageRequest {
  qaLanguage: BookQaLanguage;
}

export interface BookQaLanguageResponse extends UpdateBookQaLanguageRequest {
  bookId: string;
  sourceLanguage: BookSourceLanguage;
  preparedChaptersInOtherLanguageCount: number;
}

export type OrphanedObject = Pick<
  KnowledgeObjectRecord,
  'id' | 'statement' | 'status' | 'anchors'
>;

export interface ChapterPrepDetails {
  prepMode?: PrepMode;
  qaLanguageUsed: BookQaLanguage | null;
  preparedAt: string | null;
  orphanedObjectCount: number;
  staleClusterCount: number;
  evaluatedObjectCount: number;
  orphanedObjects: readonly OrphanedObject[];
  sectionKind: SectionKind;
  kindSource: SectionKindSource;
  kindConfidence: number;
  kindDisagreement: boolean;
  prepEnabled: boolean;
  prepStartPhysicalPage: number | null;
  prepEndPhysicalPage: number | null;
}

interface RecordLocation {
  chapterId: string | null;
  chapterTitle: string | null;
}

export interface ArchivedCheckpointMessage {
  messageId: string;
  seq: number;
  role: 'user' | 'assistant';
  intent: CheckpointMessageIntent;
  content: string;
  thought: string | null;
  evidenceAnchors: readonly QuoteAnchor[];
  createdAt: string;
}

export interface ArchivedCheckpointThread {
  threadId: string;
  chapterId: string;
  chapterTitle: string | null;
  questionId: string;
  questionStem: string | null;
  title: string;
  seq: number;
  isConfirmed: boolean;
  createdAt: string;
  updatedAt: string;
  messages: readonly ArchivedCheckpointMessage[];
}

export interface BookLearningRecordsResponse {
  archivedCheckpoints: readonly ArchivedCheckpointThread[];
  explanations: readonly (RecordLocation & {
    eventId: string;
    summary: string;
    weakStatements: readonly string[];
  })[];
  bookId: string;
  sessions: readonly (RecordLocation &
    Pick<
      LearningSessionRecord,
      'stage' | 'status' | 'startedAt' | 'closedAt'
    > & {
      sessionId: string;
      eventCount: number;
    })[];
  weakPoints: readonly (RecordLocation &
    Pick<ReviewItemRecord, 'lastVerdict' | 'lastRating' | 'dueAt'> & {
      objectId: string;
      statement: string;
      anchors: readonly QuoteAnchor[];
    })[];
  implementationIntentions: readonly (RecordLocation & {
    eventId: string;
    intentionText: string;
    createdAt: string;
    anchors: readonly QuoteAnchor[];
  })[];
  summary: {
    totalSessions: number;
    totalEvents: number;
    evaluatedCount: number;
    weakCount: number;
    orphanedCount: number;
  };
}
