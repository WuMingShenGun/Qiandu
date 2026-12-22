import {
  RETRIEVAL_API_ROUTES,
  buildWebSearchProviderRoute,
  buildWebSearchTestRoute,
  type EmbeddingSettingsRecord,
  type EmbeddingIndexStatusRecord,
  type EmbeddingTestResponse,
  type UpdateEmbeddingSettingsRequest,
  type UpdateWebSearchRequest,
  type WebSearchProviderRecord,
  type WebSearchTestResponse,
  type WebSearchListResponse,
} from '@qiandu/shared';
import { createLibraryClient } from './library-client.ts';
import {
  capabilitiesClient,
  type CapabilitiesClient,
  type FetchLike,
} from './capabilities-client.ts';

export function createRetrievalClient(options?: {
  fetchImpl?: FetchLike;
  capabilities?: CapabilitiesClient;
}) {
  const capabilities = options?.capabilities ?? capabilitiesClient;
  const { requestJson } = createLibraryClient({ ...options, capabilities });
  async function mutation<Result>(
    url: string,
    method: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Result> {
    const result = await requestJson<Result>(url, { method, body, signal });
    capabilities.invalidate();
    await capabilities.get({ force: true, signal }).catch(() => undefined);
    return result;
  }
  return {
    embedding: (signal?: AbortSignal) =>
      requestJson<EmbeddingSettingsRecord>(RETRIEVAL_API_ROUTES.embedding, {
        signal,
      }),
    updateEmbedding: (
      body: UpdateEmbeddingSettingsRequest,
      signal?: AbortSignal,
    ) =>
      mutation<EmbeddingSettingsRecord>(
        RETRIEVAL_API_ROUTES.embedding,
        'PATCH',
        body,
        signal,
      ),
    testEmbedding: (
      body: UpdateEmbeddingSettingsRequest,
      signal?: AbortSignal,
    ) =>
      requestJson<EmbeddingTestResponse>(RETRIEVAL_API_ROUTES.embeddingTest, {
        method: 'POST',
        body,
        signal,
      }),
    status: (signal?: AbortSignal) =>
      requestJson<EmbeddingIndexStatusRecord>(
        RETRIEVAL_API_ROUTES.embeddingStatus,
        { signal },
      ),
    reindex: (signal?: AbortSignal) =>
      requestJson<EmbeddingIndexStatusRecord>(
        RETRIEVAL_API_ROUTES.embeddingReindex,
        { method: 'POST', body: {}, signal },
      ),
    searches: (signal?: AbortSignal) =>
      requestJson<WebSearchListResponse>(RETRIEVAL_API_ROUTES.webSearch, {
        signal,
      }),
    saveSearch: (
      body: UpdateWebSearchRequest,
      id?: string,
      signal?: AbortSignal,
    ) =>
      mutation<WebSearchProviderRecord>(
        id ? buildWebSearchProviderRoute(id) : RETRIEVAL_API_ROUTES.webSearch,
        id ? 'PATCH' : 'POST',
        body,
        signal,
      ),
    testSearch: (id: string, signal?: AbortSignal) =>
      requestJson<WebSearchTestResponse>(buildWebSearchTestRoute(id), {
        method: 'POST',
        body: {},
        signal,
      }),
    deleteSearch: (id: string, signal?: AbortSignal) =>
      mutation<{ deletedId: string }>(
        buildWebSearchProviderRoute(id),
        'DELETE',
        undefined,
        signal,
      ),
  };
}
export const retrievalClient = createRetrievalClient();
