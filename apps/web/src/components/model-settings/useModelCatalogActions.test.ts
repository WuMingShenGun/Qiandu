import { describe, expect, it } from 'vitest';
import type { ModelCatalogEntry } from '@qiandu/shared';
import { confirmAndUpdateModel } from './useModelCatalogActions.ts';

function sampleModel(
  overrides: Partial<ModelCatalogEntry> = {},
): ModelCatalogEntry {
  return {
    id: 'prov-1/custom-model',
    providerId: 'prov-1',
    providerKind: 'http',
    providerDisplayName: 'Provider 1',
    providerSortOrder: 0,
    modelId: 'custom-model',
    displayName: 'Custom Model',
    protocol: 'openai-chat',
    effectiveProtocol: 'openai-chat',
    tier: 'standard',
    contextWindow: 128_000,
    maxOutput: 8_192,
    inputModalities: ['text'],
    reasoningLevels: ['low', 'medium', 'high'],
    capabilitySource: 'default',
    unitPrice: null,
    enabled: false,
    sortOrder: 0,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

describe('confirmAndUpdateModel partial-failure recovery', () => {
  it('invalidates capabilities, awaits refreshAll, and returns a recovery error when updateModel fails after confirm succeeds', async () => {
    const events: string[] = [];
    const original = sampleModel();
    const confirmedModel = sampleModel({
      capabilitySource: 'manual',
      enabled: true,
    });

    const result = await confirmAndUpdateModel(
      {
        targetId: original.id,
        original,
        displayName: 'Renamed Model',
        protocol: original.protocol,
        tier: 'deep',
        contextWindow: 200_000,
        maxOutput: 16_384,
        inputModalities: ['text'],
        reasoningLevels: ['low', 'medium', 'high'],
      },
      {
        confirmModelCapabilities: async () => {
          events.push('confirm');
          return { model: confirmedModel };
        },
        updateModel: async () => {
          events.push('update');
          throw new Error('500 internal failure');
        },
        invalidateCapabilities: () => {
          events.push('invalidate');
        },
        refreshAll: async () => {
          events.push('refresh-start');
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
          events.push('refresh-done');
        },
      },
    );

    expect(result.ok).toBe(false);
    expect(result.model).toBe(confirmedModel);
    expect(result.message).toContain('能力参数已确认并启用');
    expect(result.message).toContain('更新模型信息失败');
    expect(result.message).toContain('500 internal failure');
    expect(events).toEqual([
      'confirm',
      'update',
      'invalidate',
      'refresh-start',
      'refresh-done',
    ]);
  });

  it('preserves the partial-failure recovery error even when refreshAll throws', async () => {
    const original = sampleModel();
    const confirmedModel = sampleModel({
      capabilitySource: 'manual',
      enabled: true,
    });
    let invalidated = false;

    const result = await confirmAndUpdateModel(
      {
        targetId: original.id,
        original,
        displayName: 'Renamed Model',
        protocol: original.protocol,
        tier: original.tier,
        contextWindow: original.contextWindow,
        maxOutput: original.maxOutput,
        inputModalities: original.inputModalities,
        reasoningLevels: original.reasoningLevels,
      },
      {
        confirmModelCapabilities: async () => ({ model: confirmedModel }),
        updateModel: async () => {
          throw new Error('update timeout');
        },
        invalidateCapabilities: () => {
          invalidated = true;
        },
        refreshAll: async () => {
          throw new Error('refresh failed');
        },
      },
    );

    expect(invalidated).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('update timeout');
    expect(result.message).not.toContain('refresh failed');
  });

  it('skips updateModel when metadata is unchanged and returns success notice', async () => {
    const original = sampleModel();
    const confirmedModel = sampleModel({
      capabilitySource: 'manual',
      enabled: true,
    });
    let updateCalled = false;
    let invalidated = false;

    const result = await confirmAndUpdateModel(
      {
        targetId: original.id,
        original,
        displayName: original.displayName,
        protocol: original.protocol,
        tier: original.tier,
        contextWindow: 200_000,
        maxOutput: 16_384,
        inputModalities: ['text'],
        reasoningLevels: ['low', 'medium', 'high'],
      },
      {
        confirmModelCapabilities: async () => ({ model: confirmedModel }),
        updateModel: async () => {
          updateCalled = true;
          return { model: confirmedModel };
        },
        invalidateCapabilities: () => {
          invalidated = true;
        },
        refreshAll: () => undefined,
      },
    );

    expect(updateCalled).toBe(false);
    expect(invalidated).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.message).toContain('已确认模型');
  });
});
