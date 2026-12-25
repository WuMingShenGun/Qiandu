import type { NoteCategory, NoteRecord } from './note-contracts.ts';
import type { ReflectiveSubGenre, TextLayerType } from './library-contracts.ts';
import type { ModelExecutionMeta, ReasoningLevel } from './model-contracts.ts';
import { buildBookRoute } from './library-contracts.ts';

export const REFLECTIVE_PREP_API_ROUTES = {
  inferSubGenre: '/v1/books/:bookId/infer-sub-genre',
  entryCard: '/v1/books/:bookId/reflective/entry-card',
  dismissEntryCard: '/v1/books/:bookId/reflective/entry-card/dismiss',
} as const;
export const buildInferSubGenreRoute = (bookId: string) =>
  `${buildBookRoute(bookId)}/infer-sub-genre`;
export const buildEntryCardRoute = (bookId: string) =>
  `${buildBookRoute(bookId)}/reflective/entry-card`;
export const buildDismissEntryCardRoute = (bookId: string) =>
  `${buildEntryCardRoute(bookId)}/dismiss`;
export interface InferSubGenreResponse {
  bookId: string;
  subGenre: ReflectiveSubGenre;
  source: 'rules' | 'model';
}
export interface EntryCardResponse {
  entryCard: ReflectiveEntryCardRecord | null;
}
export interface DismissEntryCardRequest {
  subGenre: ReflectiveSubGenre;
}

export const PRIVACY_SETTINGS_API_ROUTES = {
  privacySettings: '/v1/settings/privacy',
} as const;
export type PrepMode = 'full' | 'structure_only';
export type NoteCategorySource = 'manual' | 'ai';
type ReflectiveIntentPreset =
  | 'immersion'
  | 'emotional_resonance'
  | 'understand_characters'
  | 'personal_reflection';
export const REFLECTIVE_INTENT_LABELS: Readonly<
  Record<ReflectiveIntentPreset, string>
> = {
  immersion: '沉浸阅读',
  emotional_resonance: '情感共鸣',
  understand_characters: '理解人物',
  personal_reflection: '个人反思',
};
export const CHAT_API_ROUTES = {
  selectionQuery: '/v1/books/:bookId/selection-query',
  forkFreeChat: '/v1/chat/threads/:threadId/fork-free-chat',
  threads: '/v1/chat/threads',
  thread: '/v1/chat/threads/:threadId',
  messages: '/v1/chat/threads/:threadId/messages',
  cancel: '/v1/chat/threads/:threadId/cancel',
  saveInsight: '/v1/chat/threads/:threadId/save-insight',
  reflectiveDialogue: '/v1/books/:bookId/reflective/dialogue',
} as const;
export const buildChatThreadRoute = (threadId: string) =>
  `/v1/chat/threads/${encodeURIComponent(threadId)}`;
export const buildChatMessagesRoute = (threadId: string) =>
  `${buildChatThreadRoute(threadId)}/messages`;
export const buildSelectionQueryRoute = (bookId: string) =>
  `${buildBookRoute(bookId)}/selection-query`;
export const buildForkFreeChatRoute = (threadId: string) =>
  `${buildChatThreadRoute(threadId)}/fork-free-chat`;
export const buildChatCancelRoute = (threadId: string) =>
  `${buildChatThreadRoute(threadId)}/cancel`;
export const buildSaveInsightRoute = (threadId: string) =>
  `${buildChatThreadRoute(threadId)}/save-insight`;
export const buildReflectiveDialogueRoute = (bookId: string) =>
  `${buildBookRoute(bookId)}/reflective/dialogue`;

export interface ReflectiveEntryCardRecord {
  readonly bookId: string;
  readonly subGenre: ReflectiveSubGenre;
  readonly facts: readonly string[];
  readonly documentFacts?: {
    readonly physicalPages: number;
    readonly textLayerPages: number;
  };
  readonly readingGoal: string | null;
  readonly chapterCount: number;
  readonly pageCount: number;
  readonly dismissed: boolean;
  readonly cached: boolean;
  readonly generatedAt: string | null;
}
export interface PausePointSnapshot {
  readonly chapterId: string | null;
  readonly chapterTitle: string | null;
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly layerType: TextLayerType | null;
  readonly paragraphIndex: number | null;
  readonly firstSentence: string;
  readonly startOffset: number | null;
  readonly endOffset: number | null;
  readonly capturedAt: string;
}
export interface ReflectiveDialogueRequest {
  readonly chapterId?: string;
}
export interface ReflectiveDialogueContext {
  readonly bookId: string;
  readonly chapterId?: string;
}
export interface ReflectiveDialogueResponse {
  readonly isEmptyState: boolean;
  readonly openingText: string;
  readonly thread: ChatThreadRecord | null;
  readonly openingMessage: ChatMessageRecord | null;
}
export interface CreateChatThreadRequest {
  readonly kind: Exclude<ChatThreadKind, 'selection_query'>;
  readonly bookId?: string | null;
  readonly chapterId?: string | null;
  readonly title?: string;
  readonly scope?: ChatScope;
}
export interface ChatTurnRequest {
  readonly requestId: string;
  readonly content: string;
  readonly model?: string;
  readonly providerId?: string;
  readonly reasoningLevel?: ReasoningLevel;
}
export interface SelectionContext {
  readonly content: string;
  readonly physicalPage: number;
}
export interface SelectionQueryRequest
  extends ChatTurnRequest, SelectionContext {}
export interface SendChatMessageRequest extends ChatTurnRequest {
  readonly physicalPage?: number;
  readonly scope?: ChatScope;
  readonly useNoteSearch?: boolean;
  readonly useWebSearch?: boolean;
}
export interface SaveInsightRequest {
  readonly messageId: string;
  readonly body?: string;
}
export interface SaveInsightResponse {
  readonly note: NoteRecord;
}
export type ChatStreamEvent =
  | { readonly type: 'web_search'; readonly queries: readonly string[] }
  | { readonly type: 'thought_delta'; readonly text: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'done'; readonly message: ChatMessageRecord }
  | { readonly type: 'canceled'; readonly requestId: string }
  | {
      readonly type: 'error';
      readonly requestId: string;
      readonly message: string;
      readonly retryable: boolean;
    };
export interface NoteAiDraftCitation {
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly quote: string;
  readonly chapterId?: string | null;
  readonly chapterTitle?: string | null;
}
export interface NoteAiDraftRecord {
  readonly noteId: string;
  readonly bookId: string;
  readonly category: 'question' | 'disagree';
  readonly title: string;
  readonly summary: string;
  readonly citations: readonly NoteAiDraftCitation[];
  readonly modelDisplayName: string | null;
  readonly visionUsed: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export type EnrichedNoteRecord = NoteRecord & {
  readonly bookTitle: string;
  readonly chapterStartPage: number | null;
  readonly chapterTitle: string | null;
  readonly chapterIndex: number | null;
  readonly matchedSnippets?: readonly string[];
  readonly categorySource: NoteCategorySource | null;
  readonly aiDraft: NoteAiDraftRecord | null;
};
export interface NotesListResponse {
  readonly notes: EnrichedNoteRecord[];
}
export type NoteKindFilter = 'highlight' | 'annotation' | 'insight';
export interface NotesQueryParams {
  readonly bookId?: string;
  readonly noteKind?: NoteKindFilter;
  readonly category?: NoteCategory | 'uncategorized';
  readonly hasBody?: boolean;
  readonly anchorStatus?: 'anchored' | 'needs_reanchor';
  readonly q?: string;
}
type EmbeddingPreset = 'zhipu-embedding-3' | 'custom';
export interface EmbeddingSettingsRecord {
  readonly enabled: boolean;
  readonly preset: EmbeddingPreset;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly dimensions: number;
  readonly hasApiKey: boolean;
  readonly apiKeyMasked: string | null;
  readonly isLocal: boolean;
  readonly updatedAt: string;
}
export interface EmbeddingIndexStatusRecord {
  readonly canReindex: boolean;
  readonly status: 'idle' | 'running' | 'completed' | 'failed';
  readonly configFingerprint: string;
  readonly indexedChunks: number;
  readonly totalChunks: number;
  readonly indexedNotes: number;
  readonly totalNotes: number;
  readonly lastError: string | null;
  readonly updatedAt: string;
}
export type WebSearchPreset = 'exa' | 'deepseek-search' | 'custom';
export interface WebSearchProviderRecord {
  readonly id: string;
  readonly preset: WebSearchPreset;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly hasApiKey: boolean;
  readonly apiKeyMasked: string | null;
  readonly authHeader: string | null;
  readonly authPrefix: string | null;
  readonly httpMethod: 'GET' | 'POST';
  readonly enableFetch: boolean;
  readonly enabled: boolean;
  readonly isDefault: boolean;
  readonly sortOrder: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}
type ChatThreadKind = 'free_chat' | 'selection_query' | 'reflective_dialogue';
export type ChatScope = 'book' | 'library';
type ChatMessageRole = 'user' | 'assistant' | 'system';
type ReflectiveTraceSource =
  'annotation' | 'highlight' | 'pause_point' | 'none';
export interface ReflectiveOpeningTrace {
  readonly source: ReflectiveTraceSource;
  readonly noteId?: string | null;
  readonly chapterId?: string | null;
  readonly chapterTitle?: string | null;
  readonly physicalPage?: number | null;
  readonly printedPage?: string | null;
  readonly layerType?: TextLayerType | null;
  readonly startOffset?: number | null;
  readonly endOffset?: number | null;
  readonly quote?: string | null;
  readonly noteBody?: string | null;
  readonly contextBefore?: string | null;
  readonly contextAfter?: string | null;
  readonly anchorKind?: 'quote' | 'chapter' | 'book' | null;
}
export interface JumpCard {
  readonly id: string;
  readonly marker: string;
  readonly kind: 'book_chunk' | 'note';
  readonly bookId: string;
  readonly bookTitle: string;
  readonly chapterId: string | null;
  readonly chapterTitle: string | null;
  readonly physicalPage: number | null;
  readonly printedPage: string | null;
  readonly noteId?: string | null;
  readonly excerpt: string;
  readonly targetHashUrl: string;
}
export interface WebSourceCitation {
  readonly id: string;
  readonly marker: string;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly providerName?: string;
}
export interface ChatThreadRecord {
  readonly id: string;
  readonly kind: ChatThreadKind;
  readonly bookId: string | null;
  readonly chapterId: string | null;
  readonly title: string;
  readonly scope: ChatScope;
  readonly modelId: string | null;
  readonly reasoningLevel: ReasoningLevel | null;
  readonly locked: boolean;
  readonly selectionContext?: SelectionContext | null;
  readonly openingTrace: ReflectiveOpeningTrace | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface ChatMessageRecord {
  readonly requestOptions?: Omit<
    SendChatMessageRequest,
    'requestId' | 'content'
  >;
  readonly id: string;
  readonly threadId: string;
  readonly role: ChatMessageRole;
  readonly content: string;
  readonly thought?: string | null;
  readonly citations: readonly NoteAiDraftCitation[];
  readonly jumpCards: readonly JumpCard[];
  readonly webSources: readonly WebSourceCitation[];
  readonly webSearchQueries?: readonly string[];
  readonly modelMeta?: ModelExecutionMeta | null;
  readonly usage?: import('./model-contracts.ts').TokenUsage | null;
  readonly requestId?: string | null;
  readonly createdAt: string;
}
export interface PrivacyReadingSettings {
  readonly allowAiReadNotes: boolean;
  readonly autoClassifyNotes: boolean;
  readonly researchEnhancedMode: boolean;
  readonly updatedAt: string;
}
export type UpdatePrivacyReadingSettingsRequest = Partial<
  Pick<
    PrivacyReadingSettings,
    'allowAiReadNotes' | 'autoClassifyNotes' | 'researchEnhancedMode'
  >
>;
