import type { ApiErrorCode, ErrorCategory } from './contracts.ts';

export const PROVIDER_KINDS = ['http', 'acp'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const HTTP_PROTOCOLS = [
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'gemini',
] as const;
export type HttpProtocol = (typeof HTTP_PROTOCOLS)[number];

export const MODEL_TIERS = ['fast', 'standard', 'deep', 'vision'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export const INPUT_MODALITIES = ['text', 'image', 'audio', 'file'] as const;
export type InputModality = (typeof INPUT_MODALITIES)[number];

export const REASONING_LEVELS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export const CAPABILITY_SOURCES = [
  'manual',
  'synced',
  'default',
  'known',
  'user-confirmed',
] as const;
export type CapabilitySource = (typeof CAPABILITY_SOURCES)[number];

export const GATEWAY_TASK_TYPES = [
  'parse',
  'prep',
  'learn',
  'post',
  'review',
  'classify',
  'research',
  'chat',
] as const;
export type GatewayTaskType = (typeof GATEWAY_TASK_TYPES)[number];

export const FOREGROUND_TASK_TYPES: readonly GatewayTaskType[] = [
  'post',
  'chat',
  'learn',
  'review',
] as const;

export const USAGE_LOG_STATUSES = ['succeeded', 'failed', 'canceled'] as const;
export type UsageLogStatus = (typeof USAGE_LOG_STATUSES)[number];

export const D9_MODEL_DEFAULTS = {
  contextWindow: 262_144,
  maxOutput: 65_536,
  inputModalities: ['text'] as readonly InputModality[],
  reasoningLevels: ['low', 'medium', 'high'] as readonly ReasoningLevel[],
} as const;

export const DEFAULT_HTTP_PROVIDER_MAX_CONCURRENCY = 20;
export const DEFAULT_TASK_TYPE_MAX_CONCURRENCY = 6;
export const DEFAULT_MODEL_CALL_TIMEOUT_MS = 120_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
export const DEFAULT_PROBE_MAX_OUTPUT_TOKENS = 8;

export const MODEL_API_ROUTES = {
  presets: '/v1/models/presets',
  providers: '/v1/providers',
  providersReorder: '/v1/providers/reorder',
  models: '/v1/models',
  modelsReorder: '/v1/models/reorder',
  modelsProbe: '/v1/models/probe',
  modelsInvoke: '/v1/models/invoke',
  capabilityCatalog: '/v1/models/capability-catalog',
  capabilityCatalogRefresh: '/v1/models/capability-catalog/refresh',
  usageLogs: '/v1/usage/logs',
  usageAnalytics: '/v1/usage/analytics',
  usageExportCsv: '/v1/usage/export.csv',
} as const;

type CapabilityCatalogSource = 'cached' | 'bundled';

export interface CapabilityCatalogResponse {
  readonly version: string;
  readonly source: CapabilityCatalogSource;
  readonly updatedAt: string;
  readonly lastCheckedAt: string | null;
  readonly modelCount: number;
}

export interface CapabilityCatalogRefreshResponse extends CapabilityCatalogResponse {
  readonly updated: boolean;
  readonly previousVersion: string;
  readonly currentVersion: string;
  readonly recomputedModels: number;
}

export type ProtocolBaseUrls = Partial<Record<HttpProtocol, string>>;

export interface HttpProviderPreset {
  readonly id: string;
  readonly displayName: string;
  readonly kind: 'http';
  readonly defaultProtocol: HttpProtocol;
  readonly baseUrl: string;
  readonly protocolBaseUrls?: ProtocolBaseUrls;
  readonly requiresApiKey: boolean;
  readonly description: string;
}

export interface ModelPresetsResponse {
  readonly presets: readonly HttpProviderPreset[];
}

export interface ModelProviderSummary {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly displayName: string;
  readonly defaultProtocol: HttpProtocol | null;
  readonly baseUrl: string | null;
  readonly protocolBaseUrls: ProtocolBaseUrls;
  readonly hasApiKey: boolean;
  readonly apiKeyMasked: string | null;
  readonly preset: string | null;
  readonly allowFallback: boolean;
  readonly maxConcurrency: number;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProvidersListResponse {
  readonly providers: readonly ModelProviderSummary[];
}

export interface ProviderResponse {
  readonly provider: ModelProviderSummary;
}

export interface CreateProviderRequest {
  readonly id?: string;
  readonly kind?: ProviderKind;
  readonly displayName: string;
  readonly defaultProtocol: HttpProtocol;
  readonly baseUrl: string;
  readonly protocolBaseUrls?: ProtocolBaseUrls;
  readonly apiKey?: string;
  readonly preset?: string | null;
  readonly allowFallback?: boolean;
  readonly maxConcurrency?: number;
  readonly enabled?: boolean;
  readonly sortOrder?: number;
}

export interface UpdateProviderRequest {
  readonly displayName?: string;
  readonly defaultProtocol?: HttpProtocol;
  readonly baseUrl?: string;
  readonly protocolBaseUrls?: ProtocolBaseUrls;
  readonly apiKey?: string | null;
  readonly preset?: string | null;
  readonly allowFallback?: boolean;
  readonly maxConcurrency?: number;
  readonly enabled?: boolean;
  readonly sortOrder?: number;
}

export interface ProviderTestRequest {
  readonly modelId?: string;
  readonly timeoutMs?: number;
}

export interface ProviderTestResponse {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly httpStatus?: number;
  readonly message: string;
  readonly modelCount?: number;
}

export interface UpstreamModelInfo {
  readonly id: string;
  readonly displayName: string;
  /** A listed model with no compatible inference API has a null protocol. */
  readonly protocol?: HttpProtocol | null;
  readonly contextWindow?: number;
  readonly maxOutput?: number;
  readonly inputModalities?: readonly InputModality[];
  readonly reasoningLevels?: readonly ReasoningLevel[];
}

export interface UpstreamModelsResponse {
  readonly providerId: string;
  readonly supported: boolean;
  readonly models: readonly UpstreamModelInfo[];
  readonly errorMessage?: string;
}

export interface SyncProviderCapabilitiesResponse extends UpstreamModelsResponse {
  readonly updatedCount: number;
}

export interface ModelUnitPrice {
  readonly inputPerMillion?: number;
  readonly outputPerMillion?: number;
  readonly cacheReadPerMillion?: number;
  readonly cacheWritePerMillion?: number;
  readonly currency?: string;
}

export interface ModelCatalogEntry {
  readonly id: string;
  readonly providerId: string;
  readonly providerKind: ProviderKind;
  readonly providerDisplayName: string;
  readonly providerSortOrder: number;
  readonly modelId: string;
  readonly displayName: string;
  readonly protocol: HttpProtocol | null;
  readonly effectiveProtocol: HttpProtocol | null;
  readonly tier: ModelTier;
  readonly contextWindow: number;
  readonly maxOutput: number;
  readonly inputModalities: readonly InputModality[];
  readonly reasoningLevels: readonly ReasoningLevel[];
  readonly capabilitySource: CapabilitySource;
  readonly unitPrice: ModelUnitPrice | null;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ModelsListResponse {
  readonly models: readonly ModelCatalogEntry[];
}

export interface ModelResponse {
  readonly model: ModelCatalogEntry;
}

export interface CreateModelRequest {
  readonly id?: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName?: string;
  readonly protocol?: HttpProtocol | null;
  readonly tier?: ModelTier;
  readonly contextWindow?: number;
  readonly maxOutput?: number;
  readonly inputModalities?: readonly InputModality[];
  readonly reasoningLevels?: readonly ReasoningLevel[];
  readonly capabilitySource?: CapabilitySource;
  readonly unitPrice?: ModelUnitPrice | null;
  readonly enabled?: boolean;
  readonly sortOrder?: number;
}

export interface UpdateModelRequest {
  readonly displayName?: string;
  readonly protocol?: HttpProtocol | null;
  readonly tier?: ModelTier;
  readonly contextWindow?: number;
  readonly maxOutput?: number;
  readonly inputModalities?: readonly InputModality[];
  readonly reasoningLevels?: readonly ReasoningLevel[];
  readonly capabilitySource?: CapabilitySource;
  readonly unitPrice?: ModelUnitPrice | null;
  readonly enabled?: boolean;
  readonly sortOrder?: number;
}

export interface ConfirmModelCapabilitiesRequest {
  readonly contextWindow?: number;
  readonly maxOutput?: number;
  readonly inputModalities?: readonly InputModality[];
  readonly reasoningLevels?: readonly ReasoningLevel[];
  readonly enable?: boolean;
}

export interface ReorderProvidersRequest {
  readonly orderedIds: readonly string[];
}

export interface ReorderModelsRequest {
  readonly orderedIds: readonly string[];
}

export interface ProtocolProbeRequest {
  readonly providerId?: string;
  readonly modelId: string;
  readonly baseUrl?: string;
  readonly protocolBaseUrls?: ProtocolBaseUrls;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
}

export interface ProtocolProbeItem {
  readonly protocol: HttpProtocol;
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly httpStatus?: number;
  readonly errorMessage?: string;
}

export interface ProtocolProbeResponse {
  readonly modelId: string;
  readonly results: readonly ProtocolProbeItem[];
  readonly possibleTranslationGateway: boolean;
  readonly warning: string | null;
  readonly probedAt: string;
}

export type GatewayMessagePart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image';
      readonly mimeType: string;
      readonly dataBase64?: string;
      readonly url?: string;
    };

export interface GatewayMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string | readonly GatewayMessagePart[];
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheWriteTokens: number;
  readonly usageEstimated: boolean;
}

export interface ModelExecutionMeta {
  readonly reasoningLevel?: ReasoningLevel;
  readonly providerId: string;
  readonly providerName: string;
  readonly providerKind?: ProviderKind;
  readonly modelId: string;
  readonly catalogModelId: string;
  readonly protocol: HttpProtocol | null;
  readonly fallbackUsed: boolean;
  readonly visionFallbackUsed?: boolean;
}

export interface ModelInvokeRequest {
  readonly model?: string;
  readonly bookId?: string;
  readonly providerId?: string;
  readonly reasoningLevel?: ReasoningLevel;
  readonly taskType: GatewayTaskType;
  readonly messages: readonly GatewayMessage[];
  readonly requestId: string;
  readonly requiresVision?: boolean;
  readonly stream?: boolean;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
}

export interface ModelInvokeResponse {
  readonly requestId: string;
  readonly text: string;
  readonly thought: string;
  readonly usage: TokenUsage;
  readonly execution: ModelExecutionMeta;
  readonly latencyMs: number;
  readonly idempotentReplay: boolean;
}

export type GatewayStreamEvent =
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'thought_delta'; readonly text: string }
  | {
      readonly type: 'done';
      readonly usage: TokenUsage;
      readonly finishReason?: string;
      readonly execution?: ModelExecutionMeta;
    }
  | {
      readonly type: 'error';
      readonly code: ApiErrorCode;
      readonly category: ErrorCategory;
      readonly message: string;
      readonly retryable: boolean;
      readonly canSwitchModel?: boolean;
    };

export interface ModelUsageLogEntry {
  readonly id: string;
  readonly requestId: string | null;
  readonly bookId: string | null;
  readonly subTask: string | null;
  readonly providerId: string;
  readonly modelId: string;
  readonly protocol: HttpProtocol | null;
  readonly taskType: GatewayTaskType;
  readonly status: UsageLogStatus;
  readonly latencyMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheWriteTokens: number;
  readonly usageEstimated: boolean;
  readonly errorCode: string | null;
  readonly errorDetailRedacted: string | null;
  readonly createdAt: string;
}

export interface UsageLogsResponse {
  readonly logs: readonly ModelUsageLogEntry[];
}

export const USAGE_ANALYTICS_DIMENSIONS = [
  'day',
  'provider',
  'model',
  'task_type',
  'book',
] as const;
export type UsageAnalyticsDimension =
  (typeof USAGE_ANALYTICS_DIMENSIONS)[number];

export interface UsageAnalyticsQuery {
  readonly dimension: UsageAnalyticsDimension;
  readonly from?: string;
  readonly to?: string;
  readonly providerId?: string;
  readonly bookId?: string;
  readonly taskType?: GatewayTaskType;
  readonly tzOffsetMinutes?: number;
}

export interface UsageCurrencyCost {
  readonly currency: string;
  readonly amount: number;
  readonly pricedCallCount: number;
}

export interface UsageAnalyticsBucket {
  readonly key: string;
  readonly label: string;
  readonly totalCalls: number;
  readonly succeededCalls: number;
  readonly failedCalls: number;
  readonly canceledCalls: number;
  readonly estimatedUsageCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheWriteTokens: number;
  /** cacheHitTokens / (inputTokens + cacheHitTokens + cacheWriteTokens); null when denominator is 0. */
  readonly cacheHitRate: number | null;
  /** succeededCalls / (succeededCalls + failedCalls) (excludes canceled calls); null when denominator is 0. */
  readonly successRate: number | null;
  readonly avgLatencyMs: number | null;
  readonly referenceCosts: readonly UsageCurrencyCost[];
}

export interface UsageAnalyticsResponse {
  readonly dimension: UsageAnalyticsDimension;
  readonly totals: Omit<UsageAnalyticsBucket, 'key' | 'label'>;
  readonly buckets: readonly UsageAnalyticsBucket[];
}
