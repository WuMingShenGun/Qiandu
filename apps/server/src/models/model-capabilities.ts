import type { InputModality, ModelTier, ReasoningLevel } from '@qiandu/shared';
import { normalizeModelId } from './model-id-normalize.ts';
import type {
  ModelCapabilityCatalogSnapshot,
  ModelCapabilityMetadata,
} from './model-capability-types.ts';
import {
  PI_CAPABILITY_BASELINE_ROWS,
  PI_CAPABILITY_BASELINE_UPDATED_AT,
  PI_CAPABILITY_BASELINE_VERSION,
} from './pi-capability-baseline.ts';

export type {
  ModelCapabilityCatalogSnapshot,
  ModelCapabilityCostHint,
  ModelCapabilityMetadata,
} from './model-capability-types.ts';
export { normalizeModelId } from './model-id-normalize.ts';

const TEXT_AND_IMAGE: readonly InputModality[] = ['text', 'image'];

function parseBaselineReasoningLevels(raw: string): readonly ReasoningLevel[] {
  if (raw.length === 0) {
    return [];
  }
  return raw.split(',') as ReasoningLevel[];
}

function buildBundledModelsMap(): ReadonlyMap<string, ModelCapabilityMetadata> {
  const models = new Map<string, ModelCapabilityMetadata>();
  for (const row of PI_CAPABILITY_BASELINE_ROWS) {
    const [
      id,
      contextWindow,
      maxOutput,
      supportsImage,
      reasoningLevels,
      family,
      costInput,
      costOutput,
    ] = row;
    const costHint =
      costInput !== null || costOutput !== null
        ? {
            ...(costInput !== null ? { inputPerMillion: costInput } : {}),
            ...(costOutput !== null ? { outputPerMillion: costOutput } : {}),
          }
        : undefined;
    models.set(id, {
      contextWindow,
      maxOutput,
      inputModalities: supportsImage ? TEXT_AND_IMAGE : ['text'],
      reasoningLevels: parseBaselineReasoningLevels(reasoningLevels),
      family,
      ...(costHint ? { costHint } : {}),
    });
  }
  return models;
}

const BUNDLED_PI_CAPABILITY_MODELS: ReadonlyMap<
  string,
  ModelCapabilityMetadata
> = buildBundledModelsMap();

export const BUNDLED_CAPABILITY_CATALOG: ModelCapabilityCatalogSnapshot = {
  source: 'bundled',
  version: PI_CAPABILITY_BASELINE_VERSION,
  updatedAt: PI_CAPABILITY_BASELINE_UPDATED_AT,
  lastCheckedAt: null,
  models: BUNDLED_PI_CAPABILITY_MODELS,
};

function capability(
  contextWindow: number,
  maxOutput: number,
  inputModalities: readonly InputModality[],
  reasoningLevels: readonly ReasoningLevel[],
  family: string,
): ModelCapabilityMetadata {
  return {
    contextWindow,
    maxOutput,
    inputModalities,
    reasoningLevels,
    family,
  };
}

const AGY_FALLBACK_MODELS: ReadonlyMap<string, ModelCapabilityMetadata> =
  new Map<string, ModelCapabilityMetadata>([
    [
      'gemini-helium',
      capability(
        1_048_576,
        65_536,
        TEXT_AND_IMAGE,
        ['low', 'medium', 'high'],
        'gemini',
      ),
    ],
    [
      'gemini-pro-orchestrator',
      capability(
        1_048_576,
        65_536,
        TEXT_AND_IMAGE,
        ['low', 'medium', 'high', 'xhigh'],
        'gemini',
      ),
    ],
    [
      'gemini-pro-orchestrator-neon',
      capability(
        1_048_576,
        65_536,
        TEXT_AND_IMAGE,
        ['low', 'medium', 'high', 'xhigh'],
        'gemini',
      ),
    ],
  ]);

const LEGACY_FALLBACK_MODELS: ReadonlyMap<string, ModelCapabilityMetadata> =
  new Map<string, ModelCapabilityMetadata>([
    [
      'minimax-m4',
      capability(
        1_000_000,
        262_144,
        TEXT_AND_IMAGE,
        ['low', 'medium', 'high', 'xhigh', 'max'],
        'minimax',
      ),
    ],
  ]);

const MODEL_ID_ALIASES: ReadonlyMap<string, string> = new Map([
  ['gemini-pro', 'gemini-2-5-pro'],
]);

function candidateModelIds(normalized: string): readonly string[] {
  const candidates = new Set<string>([normalized]);
  const alias = MODEL_ID_ALIASES.get(normalized);
  if (alias) {
    candidates.add(alias);
  }
  if (normalized.startsWith('chatgpt-')) {
    candidates.add(normalized.slice('chatgpt-'.length));
  }
  return [...candidates];
}

function lookupLegacyFamily(
  normalized: string,
): ModelCapabilityMetadata | null {
  if (normalized === 'minimax-m4') {
    return LEGACY_FALLBACK_MODELS.get('minimax-m4') ?? null;
  }

  if (/^gpt-4o(?:-mini)?(?:-.+)?$/.test(normalized)) {
    const target = normalized.includes('-mini') ? 'gpt-4o-mini' : 'gpt-4o';
    return BUNDLED_PI_CAPABILITY_MODELS.get(target) ?? null;
  }

  if (/^chatgpt-4o(?:-.+)?$/.test(normalized)) {
    const target = normalized.includes('-mini') ? 'gpt-4o-mini' : 'gpt-4o';
    return BUNDLED_PI_CAPABILITY_MODELS.get(target) ?? null;
  }

  const claudeVersioned =
    /^claude-(?:opus|sonnet|haiku|fable)-(\d+)(?:-|$)/.exec(normalized);
  if (claudeVersioned) {
    const major = Number(claudeVersioned[1]);
    if (major >= 5) {
      return capability(
        1_000_000,
        128_000,
        TEXT_AND_IMAGE,
        ['low', 'medium', 'high', 'xhigh', 'max'],
        'claude',
      );
    }
    return capability(200_000, 8_192, TEXT_AND_IMAGE, [], 'claude');
  }
  if (/^claude-3(?:-[57])?-(?:opus|sonnet|haiku)(?:-|$)/.test(normalized)) {
    return capability(200_000, 8_192, TEXT_AND_IMAGE, [], 'claude');
  }

  if (/^gemini-(?:1-5|2-0)-[a-z0-9-]+$/.test(normalized)) {
    return capability(1_000_000, 8_192, TEXT_AND_IMAGE, [], 'gemini');
  }
  if (
    normalized === 'gemini-helium' ||
    normalized.startsWith('gemini-helium-')
  ) {
    return AGY_FALLBACK_MODELS.get('gemini-helium') ?? null;
  }
  if (normalized === 'gemini-pro-orchestrator-neon') {
    return AGY_FALLBACK_MODELS.get('gemini-pro-orchestrator-neon') ?? null;
  }
  if (
    normalized === 'gemini-pro-orchestrator' ||
    normalized.startsWith('gemini-pro-orchestrator-')
  ) {
    return AGY_FALLBACK_MODELS.get('gemini-pro-orchestrator') ?? null;
  }
  if (
    /^gemini-\d+(?:-\d+)?-(?:pro|flash|ultra|nano|neon|carbon|hydrogen|argon)(?:-|$)/.test(
      normalized,
    )
  ) {
    return capability(
      1_048_576,
      65_536,
      TEXT_AND_IMAGE,
      ['low', 'medium', 'high', 'xhigh'],
      'gemini',
    );
  }

  return null;
}

function lookupInModels(
  modelId: string,
  models: ReadonlyMap<string, ModelCapabilityMetadata> | undefined,
): ModelCapabilityMetadata | null {
  const normalized = normalizeModelId(modelId);
  if (!normalized || !models) {
    return null;
  }
  for (const candidate of candidateModelIds(normalized)) {
    const found = models.get(candidate);
    if (found) {
      return found;
    }
  }
  return null;
}

/**
 * Resolves model capabilities through the three-layer source chain:
 * active hot-update cache (when supplied) > bundled Pi baseline > AGY/legacy fallback.
 */
export function resolveModelCapabilities(
  modelId: string,
  catalog?: ModelCapabilityCatalogSnapshot,
): ModelCapabilityMetadata | null {
  const normalized = normalizeModelId(modelId);
  if (!normalized) {
    return null;
  }

  const fromActive = lookupInModels(normalized, catalog?.models);
  if (fromActive) {
    return fromActive;
  }
  const fromBundled = lookupInModels(normalized, BUNDLED_PI_CAPABILITY_MODELS);
  if (fromBundled) {
    return fromBundled;
  }

  for (const candidate of candidateModelIds(normalized)) {
    const exactFallback =
      AGY_FALLBACK_MODELS.get(candidate) ??
      LEGACY_FALLBACK_MODELS.get(candidate);
    if (exactFallback) {
      return exactFallback;
    }
  }
  return lookupLegacyFamily(normalized);
}

/**
 * Backwards-compatible stateless lookup against the bundled baseline and
 * local fallbacks (no runtime hot-update cache).
 */
export function knownModelCapabilities(
  modelId: string,
): ModelCapabilityMetadata | null {
  return resolveModelCapabilities(modelId);
}

const DEEP_TIER_FAMILY_TOKENS = new Set(['neon', 'opus', 'orchestrator']);
const FAST_TIER_FAMILY_TOKENS = new Set(['helium', 'flash', 'haiku']);

/**
 * Infers a reasonable initial catalog tier for a newly discovered model from
 * its normalized family tokens: `neon`/`opus`/`orchestrator` map to `deep`,
 * `helium`/`flash`/`haiku` to `fast`, and all other families (including
 * `carbon`/`hydrogen`/`sonnet`) stay conservative at `standard`.
 */
export function inferInitialModelTier(modelId: string): ModelTier {
  const tokens = normalizeModelId(modelId)
    .split(/[-_.:]+/)
    .filter((token) => token.length > 0);
  if (tokens.some((token) => DEEP_TIER_FAMILY_TOKENS.has(token))) {
    return 'deep';
  }
  if (tokens.some((token) => FAST_TIER_FAMILY_TOKENS.has(token))) {
    return 'fast';
  }
  return 'standard';
}
