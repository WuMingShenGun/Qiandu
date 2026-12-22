import { expect, it } from 'vitest';
import { createRetrievalClient } from './retrieval-client.ts';
import { createCapabilitiesClient } from './capabilities-client.ts';
import { ApiClientError } from './auth-client.ts';

it('sends typed settings mutations and refreshes capabilities, preserves HTTP failures', async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const refreshes: number[] = [];
  const capabilities = createCapabilitiesClient({
    fetchImpl: async () => {
      refreshes.push(calls.length);
      return Response.json({
        features: {
          freeChat: {
            sub: {
              semanticSearch: { available: calls.length > 0 },
              webSearch: { available: calls.length === 3 },
            },
          },
        },
      });
    },
  });
  const client = createRetrievalClient({
    capabilities,
    fetchImpl: async (url, init) => {
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: init?.body as string | undefined,
      });
      if (url.endsWith('/test'))
        return Response.json(
          {
            error: {
              code: 'UPSTREAM_ERROR',
              category: 'upstream',
              message: '服务请求失败。',
              retryable: true,
            },
          },
          { status: 502 },
        );
      return Response.json({ enabled: true });
    },
  });
  await capabilities.get();
  expect(
    capabilities.peek()?.features.freeChat.sub.semanticSearch.available,
  ).toBe(false);
  await client.updateEmbedding({
    preset: 'custom',
    baseUrl: 'http://localhost:8080/v1',
    isLocal: true,
  });
  expect(refreshes).toEqual([0, 1]);
  expect(
    capabilities.peek()?.features.freeChat.sub.semanticSearch.available,
  ).toBe(true);
  await client.saveSearch({
    preset: 'exa',
    displayName: 'Exa',
    enabled: false,
  });
  await client.saveSearch({ enabled: true }, 'source');
  expect(capabilities.peek()?.features.freeChat.sub.webSearch.available).toBe(
    true,
  );
  await client.deleteSearch('source');
  expect(capabilities.peek()?.features.freeChat.sub.webSearch.available).toBe(
    false,
  );
  expect(refreshes).toEqual([0, 1, 2, 3, 4]);
  await client.reindex();
  expect(calls.map((call) => [call.url, call.method])).toEqual([
    ['/v1/settings/embedding', 'PATCH'],
    ['/v1/settings/web-search', 'POST'],
    ['/v1/settings/web-search/source', 'PATCH'],
    ['/v1/settings/web-search/source', 'DELETE'],
    ['/v1/settings/embedding/reindex', 'POST'],
  ]);
  expect(JSON.parse(calls[0]!.body!)).toMatchObject({ isLocal: true });
  await expect(client.testEmbedding({ dimensions: 64 })).rejects.toBeInstanceOf(
    ApiClientError,
  );
});
