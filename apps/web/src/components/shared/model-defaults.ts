import {
  REASONING_LEVELS,
  type CapabilitiesResponse,
  type GatewayTaskType,
  type ModelCatalogEntry,
  type ModelTier,
  type ReasoningLevel,
  type TierModelDefaultSlot,
} from '@qiandu/shared';
import { reasoningLabels } from './reasoning-labels.ts';

/** Mirrors taskTiers in apps/server/src/models/task-model-resolver.ts. */
const TASK_TIERS: Readonly<Record<GatewayTaskType, ModelTier>> = {
  parse: 'fast',
  prep: 'deep',
  learn: 'standard',
  post: 'deep',
  review: 'standard',
  classify: 'fast',
  research: 'fast',
  chat: 'standard',
};

/** Mirrors defaultLevels in apps/server/src/models/task-model-resolver.ts. */
const TIER_DEFAULT_REASONING: Readonly<
  Record<ModelTier, ReasoningLevel | null>
> = {
  fast: 'low',
  standard: 'medium',
  deep: 'high',
  vision: null,
};

export type ModelChoice = {
  readonly model?: string;
  readonly reasoningLevel?: ReasoningLevel;
};

/** `null` means routing defaults have not loaded (or failed to load). */
type TierRoutingSlots = readonly TierModelDefaultSlot[] | null;

const DEFAULT_MODEL_UNAVAILABLE_LABEL = '默认 · 默认模型不可用';
const NO_DEFAULT_MODEL_LABEL = '默认 · 暂无可用默认模型';
const DEFAULT_REASONING_LABEL = '推理 · 默认';

export function resolveProviderName(
  model: Pick<ModelCatalogEntry, 'providerId' | 'providerDisplayName'>,
  providerDisplayNameOverride?: string,
): string {
  return (
    providerDisplayNameOverride?.trim() ||
    model.providerDisplayName.trim() ||
    model.providerId
  );
}

export function formatModelOptionLabel(
  model: Pick<
    ModelCatalogEntry,
    'providerId' | 'providerDisplayName' | 'displayName'
  >,
  providerDisplayNameOverride?: string,
): string {
  const providerName = resolveProviderName(model, providerDisplayNameOverride);
  return `${model.displayName} · ${providerName}`;
}

export function sortModelsByProvider(
  models: readonly ModelCatalogEntry[],
  providerSortOrderById?: ReadonlyMap<string, number>,
): readonly ModelCatalogEntry[] {
  const providerOrder = (model: ModelCatalogEntry) =>
    providerSortOrderById?.get(model.providerId) ?? model.providerSortOrder;
  return models.toSorted(
    (left, right) =>
      providerOrder(left) - providerOrder(right) ||
      left.sortOrder - right.sortOrder,
  );
}

export function usableModels(
  catalog: readonly ModelCatalogEntry[],
  capabilities: Pick<CapabilitiesResponse, 'models'> | null | undefined,
): readonly ModelCatalogEntry[] {
  return sortModelsByProvider(
    catalog.filter(
      (model) =>
        model.enabled &&
        model.capabilitySource !== 'default' &&
        !!capabilities?.models.some(
          (entry) => entry.id === model.id && entry.available,
        ),
    ),
  );
}

function closestReasoningLevel(
  levels: readonly ReasoningLevel[],
  preferred: ReasoningLevel,
): ReasoningLevel | undefined {
  const preferredIndex = REASONING_LEVELS.indexOf(preferred);
  const distance = (level: ReasoningLevel) =>
    Math.abs(REASONING_LEVELS.indexOf(level) - preferredIndex);
  return [...levels].sort((left, right) => distance(left) - distance(right))[0];
}

function defaultReasoningLabel(level: ReasoningLevel | undefined) {
  return level
    ? `推理 · 默认（${reasoningLabels[level]}）`
    : DEFAULT_REASONING_LABEL;
}

interface TierDefaultResolution {
  readonly model?: ModelCatalogEntry;
  readonly reasoningLevel?: ReasoningLevel;
  readonly label: string;
  readonly reasoningLabel: string;
}

function resolveTierDefault({
  tier,
  slots,
  models,
}: {
  readonly tier: ModelTier;
  readonly slots: TierRoutingSlots;
  readonly models: readonly ModelCatalogEntry[];
}): TierDefaultResolution {
  const unresolved = slots === null;
  const slot = unresolved
    ? undefined
    : slots.find((entry) => entry.tier === tier);
  const boundId = slot?.catalogModelId ?? null;
  const missingBinding = slot?.missingBoundModelId != null;
  let model: ModelCatalogEntry | undefined;
  if (!unresolved && !missingBinding) {
    model =
      boundId !== null
        ? models.find((entry) => entry.id === boundId)
        : sortModelsByProvider(models).find((entry) => entry.tier === tier);
  }
  let reasoningLevel: ReasoningLevel | undefined;
  if (model) {
    const levels = model.reasoningLevels;
    const preferred =
      slot?.reasoningLevel && levels.includes(slot.reasoningLevel)
        ? slot.reasoningLevel
        : TIER_DEFAULT_REASONING[tier];
    if (preferred && levels.includes(preferred)) {
      reasoningLevel = preferred;
    } else if (preferred && boundId === null) {
      reasoningLevel = closestReasoningLevel(levels, preferred);
    }
  }
  const label = model
    ? `${model.displayName}（默认） · ${resolveProviderName(model)}`
    : boundId !== null || missingBinding
      ? DEFAULT_MODEL_UNAVAILABLE_LABEL
      : NO_DEFAULT_MODEL_LABEL;
  return {
    model,
    reasoningLevel,
    label,
    reasoningLabel: defaultReasoningLabel(reasoningLevel),
  };
}

export interface ModelSelectorResolution {
  readonly effectiveModel?: ModelCatalogEntry;
  readonly reasoningLevels: readonly ReasoningLevel[];
  readonly reasoningLevel?: ReasoningLevel;
  readonly unavailable: boolean;
  readonly defaultModelLabel: string;
  readonly defaultReasoningLabel: string;
  readonly request: ModelChoice;
}

export function resolveModelSelector({
  task,
  choice,
  slots,
  models,
}: {
  readonly task: GatewayTaskType;
  readonly choice: ModelChoice;
  readonly slots: TierRoutingSlots;
  readonly models: readonly ModelCatalogEntry[];
}): ModelSelectorResolution {
  const tier = TASK_TIERS[task];
  const fallback = resolveTierDefault({ tier, slots, models });
  const explicitId = choice.model || undefined;
  if (explicitId) {
    const selected = models.find((entry) => entry.id === explicitId);
    const reasoningLevels = selected?.reasoningLevels ?? [];
    const reasoningLevel =
      choice.reasoningLevel && reasoningLevels.includes(choice.reasoningLevel)
        ? choice.reasoningLevel
        : undefined;
    return {
      effectiveModel: selected,
      reasoningLevels,
      reasoningLevel,
      unavailable: !selected,
      defaultModelLabel: fallback.label,
      defaultReasoningLabel: DEFAULT_REASONING_LABEL,
      request: {
        model: explicitId,
        ...(reasoningLevel ? { reasoningLevel } : {}),
      },
    };
  }
  const reasoningLevels = fallback.model?.reasoningLevels ?? [];
  const reasoningLevel =
    choice.reasoningLevel && reasoningLevels.includes(choice.reasoningLevel)
      ? choice.reasoningLevel
      : undefined;
  return {
    effectiveModel: fallback.model,
    reasoningLevels,
    reasoningLevel,
    unavailable: false,
    defaultModelLabel: fallback.label,
    defaultReasoningLabel: fallback.reasoningLabel,
    request: reasoningLevel ? { reasoningLevel } : {},
  };
}

export function chooseModel({
  task,
  choice,
  value,
  slots,
  models,
}: {
  readonly task: GatewayTaskType;
  readonly choice: ModelChoice;
  readonly value: string;
  readonly slots: TierRoutingSlots;
  readonly models: readonly ModelCatalogEntry[];
}): ModelChoice {
  return resolveModelSelector({
    task,
    choice: {
      model: value || undefined,
      reasoningLevel: choice.reasoningLevel,
    },
    slots,
    models,
  }).request;
}

export function chooseReasoning({
  task,
  choice,
  level,
  slots,
  models,
}: {
  readonly task: GatewayTaskType;
  readonly choice: ModelChoice;
  readonly level: ReasoningLevel | undefined;
  readonly slots: TierRoutingSlots;
  readonly models: readonly ModelCatalogEntry[];
}): ModelChoice {
  return resolveModelSelector({
    task,
    choice: { model: choice.model || undefined, reasoningLevel: level },
    slots,
    models,
  }).request;
}
