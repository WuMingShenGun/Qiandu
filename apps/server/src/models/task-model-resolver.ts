import type { DatabaseSync } from 'node:sqlite';
import {
  MODEL_TIERS,
  REASONING_LEVELS,
  type Clock,
  type GatewayTaskType,
  type ModelTier,
  type ReasoningLevel,
  type TierModelDefaultSlot,
  type UpdateTierRoutingDefaultsRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import type { ModelCatalogService } from './catalog-service.ts';
import { ModelServiceError } from './errors.ts';

const taskTiers: Record<GatewayTaskType, ModelTier> = {
  parse: 'fast',
  prep: 'deep',
  learn: 'standard',
  post: 'deep',
  review: 'standard',
  classify: 'fast',
  research: 'fast',
  chat: 'standard',
};
const defaultLevels: Record<ModelTier, ReasoningLevel | null> = {
  fast: 'low',
  standard: 'medium',
  deep: 'high',
  vision: null,
};

function invalid(message: string, requestId?: string): never {
  throw new ModelServiceError({
    requestId,
    statusCode: 400,
    code: 'VALIDATION_ERROR',
    category: 'model_unavailable',
    message,
    canSwitchModel: true,
  });
}

function unavailable(tier: ModelTier, requestId?: string): never {
  throw new ModelServiceError({
    requestId,
    statusCode: 503,
    code: 'MODEL_UNAVAILABLE',
    category: 'model_unavailable',
    reason: tier === 'vision' ? 'model_unavailable' : undefined,
    message:
      tier === 'vision'
        ? '当前没有可用的图片输入模型，请启用支持图片输入的模型。'
        : `The requested model for tier ${tier} is unavailable.`,
    canSwitchModel: true,
  });
}

interface TaskModelInput {
  researchEnhanced?: boolean;
  requestId?: string;
  taskType: GatewayTaskType;
  explicitModelId?: string;
  explicitProviderId?: string;
  explicitReasoningLevel?: ReasoningLevel;
  requiresVision?: boolean;
}

export function createTaskModelResolver({
  db,
  clock,
  catalogService,
}: {
  db: DatabaseSync;
  clock: Clock;
  catalogService: ModelCatalogService;
}) {
  function getTierRoutingDefaults(): TierModelDefaultSlot[] {
    const rows = db
      .prepare(
        `SELECT tier, catalog_model_id AS catalogModelId,
          CASE WHEN explicit_binding = 1 AND catalog_model_id IS NULL
            THEN bound_model_id_snapshot END AS missingBoundModelId,
          CASE WHEN reasoning_level = 'minimum' THEN 'minimal' ELSE reasoning_level END AS reasoningLevel,
          updated_at AS updatedAt
         FROM tier_model_defaults`,
      )
      .all() as Array<Readonly<TierModelDefaultSlot>>;
    return rows.sort(
      (left, right) =>
        MODEL_TIERS.indexOf(left.tier) - MODEL_TIERS.indexOf(right.tier),
    );
  }

  function updateTierRoutingDefaults({
    slots,
  }: UpdateTierRoutingDefaultsRequest) {
    return withImmediateTransaction(db, () => {
      const seen = new Set<ModelTier>();
      for (const { tier, catalogModelId, reasoningLevel } of slots) {
        if (seen.has(tier)) invalid(`Duplicate tier ${tier}.`);
        seen.add(tier);
        if (catalogModelId !== null) {
          const model = catalogService.getModelById(catalogModelId);
          if (
            !model?.enabled ||
            model.capabilitySource === 'default' ||
            !catalogService.getProviderById(model.providerId)?.enabled
          )
            invalid('Bind an enabled model with confirmed capabilities.');
          if (tier === 'vision' && !model.inputModalities.includes('image'))
            invalid('The vision tier requires an image-capable model.');
          if (
            reasoningLevel !== null &&
            !model.reasoningLevels.includes(reasoningLevel)
          )
            invalid('Unsupported reasoning level for this model.');
        }
        db.prepare(
          `UPDATE tier_model_defaults SET catalog_model_id=?, explicit_binding=?,
            bound_model_id_snapshot=?, reasoning_level=?, updated_at=? WHERE tier=?`,
        ).run(
          catalogModelId,
          catalogModelId === null ? 0 : 1,
          catalogModelId,
          reasoningLevel,
          clock.toIsoString(),
          tier,
        );
      }
      return getTierRoutingDefaults();
    });
  }

  function resolveModelForTask({
    researchEnhanced,
    requestId,
    taskType,
    explicitModelId,
    explicitProviderId,
    explicitReasoningLevel,
    requiresVision,
  }: TaskModelInput) {
    const slots = getTierRoutingDefaults();
    function resolveTier(
      tier: ModelTier,
      explicitId?: string,
      providerId?: string,
    ) {
      const slot = slots.find((entry) => entry.tier === tier)!;
      if (!explicitId && slot.missingBoundModelId !== null)
        unavailable(tier, requestId);
      const modelId = explicitId ?? slot.catalogModelId;
      const chain = catalogService.resolveCandidatesForInvocation(
        modelId === null
          ? {
              tier,
              providerId,
              preferImage: taskType === 'research' && requiresVision,
            }
          : { model: modelId, providerId },
      );
      const primary = chain[0];
      if (!primary && modelId === null && requiresVision && tier !== 'vision')
        return { slot, primary: undefined, candidates: [] };
      if (
        !primary ||
        (!explicitId && modelId !== null && primary.model.id !== modelId)
      )
        unavailable(tier, requestId);
      const eligible = primary.provider.summary.allowFallback
        ? chain
        : [primary];
      const candidates = requiresVision
        ? eligible.filter((candidate) =>
            candidate.model.inputModalities.includes('image'),
          )
        : eligible;
      return { slot, primary, candidates };
    }

    let route = resolveTier(
      taskType === 'research' && researchEnhanced
        ? 'standard'
        : taskTiers[taskType],
      explicitModelId,
      explicitProviderId,
    );
    if (requiresVision && !route.candidates.length)
      route = resolveTier('vision');
    const { slot, candidates, primary } = route;
    const { tier } = slot;
    const model = candidates[0]?.model;
    if (!model) unavailable(tier, requestId);
    const levels = model.reasoningLevels;
    if (explicitReasoningLevel && !levels.includes(explicitReasoningLevel))
      invalid(
        `Reasoning level "${explicitReasoningLevel}" is not supported by model "${model.id}".`,
        requestId,
      );
    let reasoningLevel = explicitReasoningLevel;
    if (!reasoningLevel && !explicitModelId) {
      const preferred =
        slot.reasoningLevel && levels.includes(slot.reasoningLevel)
          ? slot.reasoningLevel
          : defaultLevels[tier];
      if (preferred && levels.includes(preferred)) reasoningLevel = preferred;
      else if (preferred && !slot.catalogModelId) {
        const distance = (level: ReasoningLevel) =>
          Math.abs(
            REASONING_LEVELS.indexOf(level) -
              REASONING_LEVELS.indexOf(preferred),
          );
        reasoningLevel = levels.toSorted(
          (left, right) => distance(left) - distance(right),
        )[0];
      }
    }
    return {
      model,
      providerFallbackUsed: primary?.model.id !== model.id,
      reasoningLevel,
      candidates: candidates
        .filter(
          (candidate) =>
            !reasoningLevel ||
            candidate.model.reasoningLevels.includes(reasoningLevel),
        )
        .map((candidate) => ({
          ...candidate,
          visionFallbackUsed: tier === 'vision',
        })),
    };
  }

  return {
    getTierRoutingDefaults,
    updateTierRoutingDefaults,
    resolveModelForTask,
  };
}
