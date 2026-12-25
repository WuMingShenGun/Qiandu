import { describe, expect, it } from 'vitest';
import type {
  CapabilitiesResponse,
  ModelCatalogEntry,
  ModelTier,
  ReasoningLevel,
  TierModelDefaultSlot,
} from '@qiandu/shared';
import {
  chooseModel,
  chooseReasoning,
  resolveModelSelector,
  usableModels,
} from './model-defaults.ts';

function model(
  overrides: Partial<ModelCatalogEntry> & { readonly id: string },
): ModelCatalogEntry {
  return {
    providerId: 'prov-1',
    providerKind: 'http',
    providerDisplayName: 'Provider One',
    providerSortOrder: 0,
    modelId: overrides.id,
    displayName: overrides.id,
    protocol: 'openai-chat',
    effectiveProtocol: 'openai-chat',
    tier: 'standard',
    contextWindow: 128_000,
    maxOutput: 8_192,
    inputModalities: ['text'],
    reasoningLevels: ['low', 'medium', 'high'],
    capabilitySource: 'manual',
    unitPrice: null,
    enabled: true,
    sortOrder: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function capabilities(
  entries: readonly ModelCatalogEntry[],
  unavailable: readonly string[] = [],
): Pick<CapabilitiesResponse, 'models'> {
  return {
    models: entries.map((entry) => ({
      id: entry.id,
      providerId: entry.providerId,
      providerKind: entry.providerKind,
      tier: entry.tier,
      displayName: entry.displayName,
      available: !unavailable.includes(entry.id),
      reason: unavailable.includes(entry.id) ? 'model_unavailable' : null,
    })),
  };
}

function slot(
  tier: ModelTier,
  catalogModelId: string | null,
  reasoningLevel: ReasoningLevel | null = null,
  missingBoundModelId: string | null = null,
): TierModelDefaultSlot {
  return {
    tier,
    catalogModelId,
    missingBoundModelId,
    reasoningLevel,
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

const helium = model({
  id: 'helium',
  displayName: 'Gemini Helium',
  tier: 'standard',
});
const depth = model({
  id: 'depth',
  displayName: 'Gemini Depth',
  tier: 'deep',
});
const defaultSlots = [
  slot('standard', helium.id, 'medium'),
  slot('deep', depth.id, 'high'),
];
const defaultModels = [helium, depth];

describe('shared default model and reasoning resolution', () => {
  it('filters usable enabled models consistently with server availability', () => {
    const disabled = model({ id: 'disabled', enabled: false });
    const unverified = model({
      id: 'unverified',
      capabilitySource: 'default',
    });
    const unavailable = model({ id: 'unavailable' });
    const catalog = [helium, disabled, unverified, unavailable];
    const caps = capabilities(catalog, ['unavailable']);
    expect(usableModels(catalog, caps).map((entry) => entry.id)).toEqual([
      'helium',
    ]);
    expect(usableModels(catalog, null)).toEqual([]);
  });

  it('maps checkpoint, post-reading and dialogue scenes to their backend tiers', () => {
    const learn = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: defaultSlots,
      models: defaultModels,
    });
    expect(learn.effectiveModel?.id).toBe('helium');
    expect(learn.defaultModelLabel).toBe(
      'Gemini Helium（默认） · Provider One',
    );
    expect(learn.defaultReasoningLabel).toBe('推理 · 默认（中）');
    expect(learn.reasoningLevels).toEqual(['low', 'medium', 'high']);
    expect(learn.reasoningLevel).toBeUndefined();
    expect(learn.request).toEqual({});

    const post = resolveModelSelector({
      task: 'post',
      choice: {},
      slots: defaultSlots,
      models: defaultModels,
    });
    expect(post.effectiveModel?.id).toBe('depth');
    expect(post.defaultModelLabel).toBe('Gemini Depth（默认） · Provider One');
    expect(post.defaultReasoningLabel).toBe('推理 · 默认（高）');

    const chat = resolveModelSelector({
      task: 'chat',
      choice: {},
      slots: defaultSlots,
      models: defaultModels,
    });
    expect(chat.effectiveModel?.id).toBe('helium');
    expect(chat.defaultReasoningLabel).toBe('推理 · 默认（中）');
  });

  it('prefers the configured slot reasoning level when the model supports it', () => {
    const resolved = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: [slot('standard', helium.id, 'high')],
      models: defaultModels,
    });
    expect(resolved.defaultReasoningLabel).toBe('推理 · 默认（高）');
  });

  it('falls back to the first usable same-tier model and closest level when unbound', () => {
    const first = model({
      id: 'auto-first',
      displayName: 'Auto First',
      tier: 'standard',
      reasoningLevels: ['low', 'max'],
    });
    const second = model({
      id: 'auto-second',
      displayName: 'Auto Second',
      tier: 'standard',
    });
    const resolved = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: [slot('standard', null, null)],
      models: [depth, first, second],
    });
    expect(resolved.effectiveModel?.id).toBe('auto-first');
    expect(resolved.reasoningLevels).toEqual(['low', 'max']);
    expect(resolved.defaultReasoningLabel).toBe('推理 · 默认（低）');

    const preferred = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: [slot('standard', null, 'max')],
      models: [first],
    });
    expect(preferred.defaultReasoningLabel).toBe('推理 · 默认（最高）');
  });

  it('handles models without reasoning levels and missing default models with clear placeholders', () => {
    const plain = model({
      id: 'plain',
      displayName: 'Plain Model',
      tier: 'standard',
      reasoningLevels: [],
    });
    const noLevels = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: [slot('standard', plain.id, 'medium')],
      models: [plain],
    });
    expect(noLevels.effectiveModel?.id).toBe('plain');
    expect(noLevels.reasoningLevels).toEqual([]);
    expect(noLevels.defaultReasoningLabel).toBe('推理 · 默认');

    const missingBinding = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: [slot('standard', null, 'medium', 'deleted-model')],
      models: [helium],
    });
    expect(missingBinding.effectiveModel).toBeUndefined();
    expect(missingBinding.reasoningLevels).toEqual([]);
    expect(missingBinding.defaultModelLabel).toBe('默认 · 默认模型不可用');
    expect(missingBinding.defaultReasoningLabel).toBe('推理 · 默认');

    const boundUnavailable = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: [slot('standard', 'disabled-model', 'medium')],
      models: [helium],
    });
    expect(boundUnavailable.effectiveModel).toBeUndefined();
    expect(boundUnavailable.defaultModelLabel).toBe('默认 · 默认模型不可用');

    const noCandidate = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: [slot('standard', null, 'medium')],
      models: [depth],
    });
    expect(noCandidate.effectiveModel).toBeUndefined();
    expect(noCandidate.defaultModelLabel).toBe('默认 · 暂无可用默认模型');

    const boundUnsupported = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: [slot('standard', 'narrow', 'max')],
      models: [
        model({
          id: 'narrow',
          tier: 'standard',
          reasoningLevels: ['low', 'high'],
        }),
      ],
    });
    expect(boundUnsupported.effectiveModel?.id).toBe('narrow');
    expect(boundUnsupported.reasoningLevels).toEqual(['low', 'high']);
    expect(boundUnsupported.defaultReasoningLabel).toBe('推理 · 默认');
  });

  it('does not guess a default model or reasoning override while routing defaults are unresolved', () => {
    const unresolved = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: null,
      models: defaultModels,
    });
    expect(unresolved.effectiveModel).toBeUndefined();
    expect(unresolved.reasoningLevels).toEqual([]);
    expect(unresolved.reasoningLevel).toBeUndefined();
    expect(unresolved.defaultModelLabel).toBe('默认 · 暂无可用默认模型');
    expect(unresolved.defaultReasoningLabel).toBe('推理 · 默认');
    expect(unresolved.request).toEqual({});

    const persistedOverride = resolveModelSelector({
      task: 'learn',
      choice: { reasoningLevel: 'high' },
      slots: null,
      models: defaultModels,
    });
    expect(persistedOverride.reasoningLevel).toBeUndefined();
    expect(persistedOverride.request).toEqual({});
    expect(
      chooseReasoning({
        task: 'learn',
        choice: {},
        level: 'high',
        slots: null,
        models: defaultModels,
      }),
    ).toEqual({});

    const explicit = resolveModelSelector({
      task: 'learn',
      choice: { model: 'depth', reasoningLevel: 'high' },
      slots: null,
      models: defaultModels,
    });
    expect(explicit.effectiveModel?.id).toBe('depth');
    expect(explicit.reasoningLevels).toEqual(['low', 'medium', 'high']);
    expect(explicit.reasoningLevel).toBe('high');
    expect(explicit.defaultModelLabel).toBe('默认 · 暂无可用默认模型');
    expect(explicit.request).toEqual({
      model: 'depth',
      reasoningLevel: 'high',
    });
    expect(
      chooseModel({
        task: 'learn',
        choice: { reasoningLevel: 'high' },
        value: 'depth',
        slots: null,
        models: defaultModels,
      }),
    ).toEqual({ model: 'depth', reasoningLevel: 'high' });
  });

  it('sanitizes explicit model and reasoning selections without falling back to defaults', () => {
    const explicit = model({
      id: 'explicit',
      displayName: 'Explicit Model',
      tier: 'standard',
      reasoningLevels: ['high', 'max'],
    });
    const models = [helium, explicit];
    const clamped = resolveModelSelector({
      task: 'learn',
      choice: { model: 'explicit', reasoningLevel: 'medium' },
      slots: defaultSlots,
      models,
    });
    expect(clamped.effectiveModel?.id).toBe('explicit');
    expect(clamped.reasoningLevels).toEqual(['high', 'max']);
    expect(clamped.reasoningLevel).toBeUndefined();
    expect(clamped.defaultReasoningLabel).toBe('推理 · 默认');
    expect(clamped.defaultModelLabel).toBe(
      'Gemini Helium（默认） · Provider One',
    );
    expect(clamped.request).toEqual({ model: 'explicit' });

    const kept = resolveModelSelector({
      task: 'learn',
      choice: { model: 'explicit', reasoningLevel: 'max' },
      slots: defaultSlots,
      models,
    });
    expect(kept.reasoningLevel).toBe('max');
    expect(kept.request).toEqual({
      model: 'explicit',
      reasoningLevel: 'max',
    });

    const missing = resolveModelSelector({
      task: 'learn',
      choice: { model: 'gone', reasoningLevel: 'max' },
      slots: defaultSlots,
      models,
    });
    expect(missing.unavailable).toBe(true);
    expect(missing.effectiveModel).toBeUndefined();
    expect(missing.reasoningLevels).toEqual([]);
    expect(missing.request).toEqual({ model: 'gone' });

    const staleDefault = resolveModelSelector({
      task: 'learn',
      choice: { reasoningLevel: 'max' },
      slots: [slot('standard', helium.id, 'medium')],
      models,
    });
    expect(staleDefault.reasoningLevel).toBeUndefined();
    expect(staleDefault.request).toEqual({});

    const validDefault = resolveModelSelector({
      task: 'learn',
      choice: { reasoningLevel: 'high' },
      slots: defaultSlots,
      models,
    });
    expect(validDefault.effectiveModel?.id).toBe('helium');
    expect(validDefault.reasoningLevel).toBe('high');
    expect(validDefault.request).toEqual({ reasoningLevel: 'high' });
  });

  it('keeps or resets reasoning safely when switching models', () => {
    const explicit = model({
      id: 'explicit',
      tier: 'standard',
      reasoningLevels: ['high', 'max'],
    });
    const models = [helium, explicit];
    expect(
      chooseModel({
        task: 'learn',
        choice: { reasoningLevel: 'medium' },
        value: 'explicit',
        slots: defaultSlots,
        models,
      }),
    ).toEqual({ model: 'explicit' });
    expect(
      chooseModel({
        task: 'learn',
        choice: { reasoningLevel: 'high' },
        value: 'explicit',
        slots: defaultSlots,
        models,
      }),
    ).toEqual({ model: 'explicit', reasoningLevel: 'high' });
    expect(
      chooseModel({
        task: 'learn',
        choice: { model: 'explicit', reasoningLevel: 'high' },
        value: '',
        slots: defaultSlots,
        models,
      }),
    ).toEqual({ reasoningLevel: 'high' });
    expect(
      chooseModel({
        task: 'learn',
        choice: { model: 'explicit', reasoningLevel: 'max' },
        value: '',
        slots: defaultSlots,
        models,
      }),
    ).toEqual({});
  });

  it('persists reasoning-only override while keeping the resolved default model', () => {
    expect(
      chooseReasoning({
        task: 'learn',
        choice: {},
        level: 'high',
        slots: defaultSlots,
        models: defaultModels,
      }),
    ).toEqual({ reasoningLevel: 'high' });
    expect(
      chooseReasoning({
        task: 'learn',
        choice: { reasoningLevel: 'high' },
        level: undefined,
        slots: defaultSlots,
        models: defaultModels,
      }),
    ).toEqual({});
    expect(
      chooseReasoning({
        task: 'post',
        choice: {},
        level: 'xhigh',
        slots: [slot('deep', depth.id, 'high')],
        models: [depth],
      }),
    ).toEqual({});
    expect(
      chooseReasoning({
        task: 'learn',
        choice: { model: 'explicit' },
        level: 'max',
        slots: defaultSlots,
        models: [
          helium,
          model({ id: 'explicit', reasoningLevels: ['high', 'max'] }),
        ],
      }),
    ).toEqual({ model: 'explicit', reasoningLevel: 'max' });
  });

  it('aggregates usable models and unbound auto-selection by provider priority then model priority', () => {
    const betaFirst = model({
      id: 'beta-1',
      providerId: 'prov-beta',
      providerDisplayName: 'Beta Cloud',
      providerSortOrder: 1,
      displayName: 'Beta One',
      tier: 'standard',
      sortOrder: 0,
    });
    const alphaSecond = model({
      id: 'alpha-2',
      providerId: 'prov-alpha',
      providerDisplayName: 'Alpha Studio',
      providerSortOrder: 0,
      displayName: 'Alpha Two',
      tier: 'standard',
      sortOrder: 3,
    });
    const betaSecond = model({
      id: 'beta-2',
      providerId: 'prov-beta',
      providerDisplayName: 'Beta Cloud',
      providerSortOrder: 1,
      displayName: 'Beta Two',
      tier: 'standard',
      sortOrder: 2,
    });
    const alphaFirst = model({
      id: 'alpha-1',
      providerId: 'prov-alpha',
      providerDisplayName: 'Alpha Studio',
      providerSortOrder: 0,
      displayName: 'Alpha One',
      tier: 'standard',
      sortOrder: 1,
    });
    const interleaved = [betaFirst, alphaSecond, betaSecond, alphaFirst];
    const sorted = usableModels(interleaved, capabilities(interleaved));
    expect(sorted.map((entry) => entry.id)).toEqual([
      'alpha-1',
      'alpha-2',
      'beta-1',
      'beta-2',
    ]);

    const resolved = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: [slot('standard', null, null)],
      models: interleaved,
    });
    expect(resolved.effectiveModel?.id).toBe('alpha-1');
    expect(resolved.defaultModelLabel).toBe('Alpha One（默认） · Alpha Studio');
  });
});
