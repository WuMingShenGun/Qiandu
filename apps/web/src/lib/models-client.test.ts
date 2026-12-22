import { describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  MODEL_API_ROUTES,
  createManualClock,
  type CapabilitiesResponse,
} from '@qiandu/shared';
import { ApiClientError } from './auth-client.ts';
import {
  createCapabilitiesClient,
  type FetchLike,
} from './capabilities-client.ts';
import { createModelsClient } from './models-client.ts';

function makeCapabilitiesPayload(
  generatedAt: string,
  modelCount: number,
): CapabilitiesResponse {
  const available = modelCount > 0;
  const reason = available ? null : 'provider_not_configured';
  return {
    generatedAt,
    authMode: 'none',
    aiEnabled: true,
    features: {
      ocr: { available, reason },
      prep: { available, reason },
      checkpoint: { available, reason },
      annotateClassify: { available, reason },
      review: { available, reason },
      freeChat: {
        available,
        reason,
        sub: {
          webSearch: { available, reason },
          noteSearch: { available, reason },
          semanticSearch: { available, reason },
          pageControl: { available, reason },
        },
      },
    },
    models: [],
    limits: {
      dailyNew: 15,
      dailyTotal: 30,
      perBookRatio: 0.75,
      prepMaxParallel: 3,
    },
  };
}

describe('frontend modelsClient', () => {
  it('invalidates the 60s capabilities cache on every provider/model mutation, while read-only probe keeps cache intact', async () => {
    const clock = createManualClock('2026-12-14T21:00:00.000Z');
    let capsCalls = 0;
    let modelCount = 0;

    const fetchImpl: FetchLike = async (input, init) => {
      if (input === API_ROUTES.capabilities) {
        capsCalls += 1;
        return new Response(
          JSON.stringify(
            makeCapabilitiesPayload(clock.toIsoString(), modelCount),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (input === MODEL_API_ROUTES.providers && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            provider: {
              id: 'p1',
              kind: 'http',
              displayName: 'OpenAI',
              defaultProtocol: 'openai-chat',
              baseUrl: 'https://api.openai.com/v1',
              protocolBaseUrls: {},
              hasApiKey: true,
              apiKeyMasked: '****1234',
              preset: 'openai',
              allowFallback: false,
              maxConcurrency: 20,
              enabled: true,
              sortOrder: 0,
              createdAt: clock.toIsoString(),
              updatedAt: clock.toIsoString(),
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (input === MODEL_API_ROUTES.models && init?.method === 'POST') {
        modelCount = 1;
        return new Response(
          JSON.stringify({
            model: {
              id: 'p1/gpt-4o',
              providerId: 'p1',
              providerKind: 'http',
              providerDisplayName: 'Provider 1',
              providerSortOrder: 0,
              modelId: 'gpt-4o',
              displayName: 'GPT-4o',
              protocol: null,
              effectiveProtocol: 'openai-chat',
              tier: 'standard',
              contextWindow: 262_144,
              maxOutput: 65_536,
              inputModalities: ['text'],
              reasoningLevels: ['low', 'medium', 'high'],
              capabilitySource: 'default',
              unitPrice: null,
              enabled: false,
              sortOrder: 0,
              createdAt: clock.toIsoString(),
              updatedAt: clock.toIsoString(),
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        input ===
          `${MODEL_API_ROUTES.models}/${encodeURIComponent('p1/gpt-4o')}/confirm-capabilities` &&
        init?.method === 'POST'
      ) {
        return new Response(
          JSON.stringify({
            model: {
              id: 'p1/gpt-4o',
              providerId: 'p1',
              providerKind: 'http',
              providerDisplayName: 'Provider 1',
              providerSortOrder: 0,
              modelId: 'gpt-4o',
              displayName: 'GPT-4o',
              protocol: null,
              effectiveProtocol: 'openai-chat',
              tier: 'standard',
              contextWindow: 262_144,
              maxOutput: 65_536,
              inputModalities: ['text'],
              reasoningLevels: ['low', 'medium', 'high'],
              capabilitySource: 'manual',
              unitPrice: null,
              enabled: true,
              sortOrder: 0,
              createdAt: clock.toIsoString(),
              updatedAt: clock.toIsoString(),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (input === MODEL_API_ROUTES.modelsProbe && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            modelId: 'gpt-4o',
            results: [],
            possibleTranslationGateway: false,
            warning: null,
            probedAt: clock.toIsoString(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (input === MODEL_API_ROUTES.modelsReorder && init?.method === 'POST') {
        return new Response(JSON.stringify({ models: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const capabilities = createCapabilitiesClient({ clock, fetchImpl });
    const models = createModelsClient({ capabilities, fetchImpl });

    // Prime capabilities cache.
    await capabilities.get();
    expect(capsCalls).toBe(1);

    // Read-only probe does NOT invalidate cache.
    await models.probeModel({ providerId: 'p1', modelId: 'gpt-4o' });
    await capabilities.get();
    expect(capsCalls).toBe(1);

    // Creating a provider invalidates cache immediately.
    await models.createProvider({
      displayName: 'OpenAI',
      defaultProtocol: 'openai-chat',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-key-1234',
    });
    await capabilities.get();
    expect(capsCalls).toBe(2);

    // Creating a model invalidates cache immediately.
    await models.createModel({ providerId: 'p1', modelId: 'gpt-4o' });
    await capabilities.get();
    expect(capsCalls).toBe(3);

    // Confirming capabilities invalidates cache immediately.
    await models.confirmModelCapabilities('p1/gpt-4o', { enable: true });
    await capabilities.get();
    expect(capsCalls).toBe(4);

    // Reordering invalidates cache immediately.
    await models.reorderModels(['p1/gpt-4o']);
    await capabilities.get();
    expect(capsCalls).toBe(5);

    // Read-only upstream listing keeps cache intact.
    await models.listUpstreamModels('p1');
    await capabilities.get();
    expect(capsCalls).toBe(5);

    // Explicit POST sync-capabilities invalidates capabilities cache immediately.
    await models.syncProviderCapabilities('p1');
    await capabilities.get();
    expect(capsCalls).toBe(6);

    // Reordering providers calls POST /v1/providers/reorder and invalidates cache.
    await models.reorderProviders(['p1']);
    await capabilities.get();
    expect(capsCalls).toBe(7);
  });

  it('reads and refreshes the capability catalog and invalidates capabilities after refresh', async () => {
    const clock = createManualClock('2026-12-20T01:00:00.000Z');
    let capsCalls = 0;
    let refreshBody: string | null = null;
    const fetchImpl: FetchLike = async (input, init) => {
      if (input === API_ROUTES.capabilities) {
        capsCalls += 1;
        return new Response(
          JSON.stringify(makeCapabilitiesPayload(clock.toIsoString(), 1)),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (input === MODEL_API_ROUTES.capabilityCatalog) {
        return new Response(
          JSON.stringify({
            version: '1.8.0',
            source: 'bundled',
            updatedAt: '2026-12-03T12:16:54.054Z',
            lastCheckedAt: null,
            modelCount: 613,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (
        input === MODEL_API_ROUTES.capabilityCatalogRefresh &&
        init?.method === 'POST'
      ) {
        refreshBody = String(init.body ?? '');
        return new Response(
          JSON.stringify({
            version: '1.9.0',
            source: 'cached',
            updatedAt: clock.toIsoString(),
            lastCheckedAt: clock.toIsoString(),
            modelCount: 2,
            updated: true,
            previousVersion: '1.8.0',
            currentVersion: '1.9.0',
            recomputedModels: 3,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    };
    const capabilities = createCapabilitiesClient({ clock, fetchImpl });
    const models = createModelsClient({ capabilities, fetchImpl });

    const status = await models.getCapabilityCatalog();
    expect(status).toMatchObject({ version: '1.8.0', source: 'bundled' });
    await capabilities.get();
    expect(capsCalls).toBe(1);

    const refreshed = await models.refreshCapabilityCatalog();
    expect(refreshBody).toBe('{}');
    expect(refreshed).toMatchObject({
      updated: true,
      previousVersion: '1.8.0',
      currentVersion: '1.9.0',
      recomputedModels: 3,
    });
    await capabilities.get();
    expect(capsCalls).toBe(2);
  });

  it('preserves canSwitchModel and requestId on ApiClientError when invokeModel fails with MODEL_UNAVAILABLE', async () => {
    const clock = createManualClock('2026-12-14T21:10:00.000Z');
    const fetchImpl: FetchLike = async (_input, init) => {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
        requestId?: string;
      };
      const isAiOff = parsedBody.requestId === 'req-ai-off';
      return new Response(
        JSON.stringify({
          error: {
            code: 'MODEL_UNAVAILABLE',
            category: 'model_unavailable',
            message: isAiOff
              ? 'Global AI switch is currently disabled (ai_off).'
              : 'Model "gpt-4o" failed on provider "Primary".',
            retryable: false,
            requestId: parsedBody.requestId,
            canSwitchModel: !isAiOff,
          },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      );
    };

    const capabilities = createCapabilitiesClient({ clock, fetchImpl });
    const models = createModelsClient({ capabilities, fetchImpl });

    let switchableErr: unknown;
    try {
      await models.invokeModel({
        requestId: 'req-switch-1',
        model: 'gpt-4o',
        taskType: 'chat',
        messages: [{ role: 'user', content: 'hi' }],
      });
    } catch (error) {
      switchableErr = error;
    }

    expect(switchableErr).toBeInstanceOf(ApiClientError);
    if (switchableErr instanceof ApiClientError) {
      expect(switchableErr.status).toBe(503);
      expect(switchableErr.code).toBe('MODEL_UNAVAILABLE');
      expect(switchableErr.category).toBe('model_unavailable');
      expect(switchableErr.canSwitchModel).toBe(true);
      expect(switchableErr.requestId).toBe('req-switch-1');
    }

    let aiOffErr: unknown;
    try {
      await models.invokeModel({
        requestId: 'req-ai-off',
        model: 'gpt-4o',
        taskType: 'chat',
        messages: [{ role: 'user', content: 'hi' }],
      });
    } catch (error) {
      aiOffErr = error;
    }

    expect(aiOffErr).toBeInstanceOf(ApiClientError);
    if (aiOffErr instanceof ApiClientError) {
      expect(aiOffErr.code).toBe('MODEL_UNAVAILABLE');
      expect(aiOffErr.canSwitchModel).toBe(false);
    }
  });
});
