import { describe, expect, it } from 'vitest';
import type { ModelCatalogEntry, ModelProviderSummary } from '@qiandu/shared';
import {
  resolveVisionModelSummary,
  shouldWarnVisionCloudCost,
} from './vision-ocr-utils.ts';

describe('vision-ocr-utils', () => {
  it('prefers exact catalog id over modelId match deterministically', () => {
    const providers: ModelProviderSummary[] = [
      {
        id: 'prov-cloud',
        kind: 'http',
        displayName: 'Cloud',
        defaultProtocol: 'openai-chat',
        baseUrl: 'https://api.example.com/v1',
        protocolBaseUrls: {},
        preset: 'openai',
        hasApiKey: true,
        apiKeyMasked: '****1234',
        allowFallback: false,
        maxConcurrency: 2,
        sortOrder: 0,
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'prov-local',
        kind: 'http',
        displayName: 'Local Ollama',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:11434/v1',
        protocolBaseUrls: {},
        preset: 'ollama',
        hasApiKey: false,
        apiKeyMasked: null,
        allowFallback: false,
        maxConcurrency: 2,
        sortOrder: 1,
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const models: ModelCatalogEntry[] = [
      {
        id: 'shared-model-name',
        providerId: 'prov-local',
        providerKind: 'http',
        providerDisplayName: 'Local Ollama',
        providerSortOrder: 1,
        modelId: 'qwen-vl',
        displayName: 'Local exact id',
        protocol: null,
        effectiveProtocol: 'openai-chat',
        tier: 'vision',
        contextWindow: 8192,
        maxOutput: 2048,
        inputModalities: ['text', 'image'],
        reasoningLevels: [],
        capabilitySource: 'manual',
        unitPrice: null,
        sortOrder: 0,
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'cat-cloud',
        providerId: 'prov-cloud',
        providerKind: 'http',
        providerDisplayName: 'Cloud',
        providerSortOrder: 0,
        modelId: 'shared-model-name',
        displayName: 'Cloud modelId match',
        protocol: null,
        effectiveProtocol: 'openai-chat',
        tier: 'vision',
        contextWindow: 128000,
        maxOutput: 4096,
        inputModalities: ['text', 'image'],
        reasoningLevels: [],
        capabilitySource: 'manual',
        unitPrice: null,
        sortOrder: 0,
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    const summary = resolveVisionModelSummary({
      overrideModelId: 'shared-model-name',
      models,
      providers,
      tierDefaults: [],
    });
    expect(summary.selected?.model.id).toBe('shared-model-name');
    expect(summary.isLocal).toBe(true);
  });

  it('warns only for non-local vision engine exceeding 20 pending scanned pages', () => {
    expect(
      shouldWarnVisionCloudCost({
        engine: 'vision',
        isLocal: false,
        pendingPages: 20,
      }),
    ).toBe(false);
    expect(
      shouldWarnVisionCloudCost({
        engine: 'vision',
        isLocal: false,
        pendingPages: 21,
      }),
    ).toBe(true);
    expect(
      shouldWarnVisionCloudCost({
        engine: 'vision',
        isLocal: true,
        pendingPages: 50,
      }),
    ).toBe(false);
  });
});
