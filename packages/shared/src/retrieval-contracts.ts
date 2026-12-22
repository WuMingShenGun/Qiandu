import type {
  EmbeddingSettingsRecord,
  WebSearchProviderRecord,
} from './reflective-contracts.ts';

export const RETRIEVAL_API_ROUTES = {
  embedding: '/v1/settings/embedding',
  embeddingTest: '/v1/settings/embedding/test',
  embeddingReindex: '/v1/settings/embedding/reindex',
  embeddingStatus: '/v1/settings/embedding/status',
  webSearch: '/v1/settings/web-search',
} as const;

export function buildWebSearchProviderRoute(id: string) {
  return `${RETRIEVAL_API_ROUTES.webSearch}/${encodeURIComponent(id)}`;
}
export function buildWebSearchTestRoute(id: string) {
  return `${buildWebSearchProviderRoute(id)}/test`;
}

export const ZHIPU_EMBEDDING = {
  baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  modelId: 'embedding-3',
  dimensions: 1024,
  isLocal: false,
} as const;
export function isLoopbackEndpoint(baseUrl: string) {
  return /^https?:\/\/(?:localhost|127(?:\.\d+){3}|\[::1\])(?::\d+)?(?:\/|$)/i.test(
    baseUrl,
  );
}

type ServiceUpdate<RecordType> = Partial<
  Omit<
    RecordType,
    'id' | 'apiKeyMasked' | 'hasApiKey' | 'updatedAt' | 'createdAt'
  >
> & { readonly apiKey?: string | null };
export type UpdateEmbeddingSettingsRequest =
  ServiceUpdate<EmbeddingSettingsRecord>;
export type UpdateWebSearchRequest = ServiceUpdate<WebSearchProviderRecord>;
export type CreateWebSearchRequest = UpdateWebSearchRequest &
  Pick<WebSearchProviderRecord, 'preset'>;
export interface EmbeddingTestResponse {
  readonly ok: true;
  readonly dimensions: number;
}
export interface WebSearchTestResponse {
  readonly ok: true;
  readonly resultCount: number;
}
export const WEB_SEARCH_DEFAULTS = {
  exa: {
    displayName: 'Exa',
    baseUrl: 'https://api.exa.ai',
    authHeader: 'x-api-key',
    authPrefix: '',
  },
  'deepseek-search': {
    displayName: 'DeepSeek Search',
    baseUrl: 'https://api.deepseek.com',
    authHeader: 'Authorization',
    authPrefix: 'Bearer',
  },
  custom: {
    displayName: '自定义搜索',
    baseUrl: '',
    authHeader: 'Authorization',
    authPrefix: 'Bearer',
  },
} as const;
export type WebSearchListResponse = {
  readonly providers: readonly WebSearchProviderRecord[];
};
