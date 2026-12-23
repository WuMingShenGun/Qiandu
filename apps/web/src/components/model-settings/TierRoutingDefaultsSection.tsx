import { useEffect, useRef, useState } from 'react';
import {
  MODEL_TIERS,
  REASONING_LEVELS,
  type AcpAuthStatus,
  type ModelCatalogEntry,
  type ModelProviderSummary,
  type TierModelDefaultSlot,
  type ModelTier,
  type ReasoningLevel,
} from '@qiandu/shared';
import {
  formatModelOptionLabel,
  sortModelsByProvider,
} from '../shared/model-defaults.ts';
import { reasoningLabels } from '../shared/reasoning-labels.ts';
import { modelsClient } from '../../lib/models-client.ts';

const labels: Record<ModelTier, string> = {
  fast: '快速',
  standard: '标准',
  deep: '深度',
  vision: '视觉',
};
const selectClass =
  'min-w-0 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-2 text-sm disabled:opacity-60';

const acpAuthHintLabels: Partial<Record<AcpAuthStatus, string>> = {
  logged_out: '未登录',
  expired: '登录已过期',
  logging_in: '登录中',
};

export function TierRoutingDefaultsSection({
  models,
  providers,
  acpAuthStatusByProvider,
  disabled,
}: {
  models: readonly ModelCatalogEntry[];
  providers: readonly ModelProviderSummary[];
  acpAuthStatusByProvider?: Readonly<Record<string, AcpAuthStatus>>;
  disabled: boolean;
}) {
  const [slots, setSlots] = useState<readonly TierModelDefaultSlot[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const saveGuard = useRef({ mounted: false, sequence: 0 });
  const providerById = new Map(
    providers.map((provider) => [provider.id, provider]),
  );
  const providerSortOrderById = new Map(
    providers.map((provider) => [provider.id, provider.sortOrder]),
  );
  const enabledModels = sortModelsByProvider(
    models.filter(
      (model) =>
        model.enabled &&
        model.capabilitySource !== 'default' &&
        providerById.get(model.providerId)?.enabled === true,
    ),
    providerSortOrderById,
  );
  const acpAuthHint = (model: ModelCatalogEntry | undefined): string | null => {
    if (!model || model.providerKind !== 'acp') return null;
    const status = acpAuthStatusByProvider?.[model.providerId];
    return status ? (acpAuthHintLabels[status] ?? null) : null;
  };
  useEffect(() => {
    const guard = saveGuard.current;
    guard.mounted = true;
    const controller = new AbortController();
    void modelsClient.getTierRoutingDefaults(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setSlots(result.slots);
      },
      () => {
        if (!controller.signal.aborted)
          setError('加载默认模型失败，请刷新配置。');
      },
    );
    return () => {
      controller.abort();
      guard.mounted = false;
      guard.sequence++;
    };
  }, []);

  async function save(
    tier: ModelTier,
    catalogModelId: string | null,
    reasoningLevel: ReasoningLevel | null,
  ) {
    const guard = saveGuard.current;
    const sequence = ++guard.sequence;
    setSaving(true);
    setError('');
    try {
      const result = await modelsClient.updateTierRoutingDefaults({
        slots: [{ tier, catalogModelId, reasoningLevel }],
      });
      if (guard.mounted && sequence === guard.sequence) setSlots(result.slots);
    } catch (cause) {
      if (!guard.mounted || sequence !== guard.sequence) return;
      setError(cause instanceof Error ? cause.message : '保存默认模型失败。');
    } finally {
      if (guard.mounted && sequence === guard.sequence) setSaving(false);
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
      <h3 className="font-serif text-base font-bold">默认模型</h3>
      <p className="text-xs leading-relaxed text-[var(--qiandu-muted)]">
        可将同一个已启用、已确认能力的模型绑定到多个档位。未绑定时按目录顺序选取同档可用模型。任务模型不支持图片时才使用视觉档。已绑定的模型不可用时，请重新绑定或清除绑定。
      </p>
      {slots.map((slot) => {
        const { tier, catalogModelId, missingBoundModelId, reasoningLevel } =
          slot;
        const available =
          tier === 'vision'
            ? enabledModels.filter((model) =>
                model.inputModalities.includes('image'),
              )
            : enabledModels;
        const selected = available.find((model) => model.id === catalogModelId);
        const missing =
          missingBoundModelId ?? (selected ? null : catalogModelId);
        const levels = selected?.reasoningLevels ?? REASONING_LEVELS;
        const sameTierModels = available.filter((model) => model.tier === tier);
        const hasReadySameTierModel = sameTierModels.some(
          (model) =>
            model.providerKind !== 'acp' ||
            acpAuthStatusByProvider?.[model.providerId] === 'logged_in',
        );
        const effectiveModel =
          selected ??
          (catalogModelId === null && !missing && !hasReadySameTierModel
            ? sameTierModels.find((model) => {
                const hint = acpAuthHint(model);
                return hint === '未登录' || hint === '登录已过期';
              })
            : undefined);
        const selectedAuthHint = acpAuthHint(effectiveModel);
        const showAuthWarning =
          selectedAuthHint === '未登录' || selectedAuthHint === '登录已过期';
        return (
          <div key={tier} className="space-y-1">
            <fieldset
              disabled={disabled || saving}
              className="grid grid-cols-[minmax(0,1fr)_7rem] items-center gap-2 sm:grid-cols-[4rem_minmax(0,1fr)_9rem]"
            >
              <span className="col-span-2 text-sm font-medium sm:col-span-1">
                {labels[tier]}
              </span>
              <select
                aria-label={`${labels[tier]}默认模型`}
                className={selectClass}
                value={
                  missing ? 'missing' : selected ? `model:${selected.id}` : ''
                }
                onChange={(event) => {
                  const model = available.find(
                    (entry) =>
                      `model:${entry.id}` === event.currentTarget.value,
                  );
                  void save(
                    tier,
                    model?.id ?? null,
                    model &&
                      reasoningLevel &&
                      !model.reasoningLevels.includes(reasoningLevel)
                      ? null
                      : reasoningLevel,
                  );
                }}
              >
                <option value="">自动选择同档模型</option>
                {missing && (
                  <option disabled value="missing">
                    不可用 · {missing}
                  </option>
                )}
                {[tier, ...MODEL_TIERS.filter((group) => group !== tier)].map(
                  (group) => {
                    const entries = available.filter(
                      (model) => model.tier === group,
                    );
                    return (
                      entries.length > 0 && (
                        <optgroup
                          key={group}
                          label={
                            group === tier
                              ? `★ ${labels[group]} · 同档`
                              : labels[group]
                          }
                        >
                          {entries.map((model) => {
                            const baseLabel = formatModelOptionLabel(
                              model,
                              providerById.get(model.providerId)?.displayName,
                            );
                            const authHint = acpAuthHint(model);
                            return (
                              <option
                                key={model.id}
                                value={`model:${model.id}`}
                              >
                                {authHint
                                  ? `${baseLabel}（${authHint}）`
                                  : baseLabel}
                              </option>
                            );
                          })}
                        </optgroup>
                      )
                    );
                  },
                )}
              </select>
              <select
                disabled={missing !== null}
                aria-label={`${labels[tier]}思考强度`}
                className={selectClass}
                value={reasoningLevel ?? ''}
                onChange={(event) =>
                  void save(
                    tier,
                    catalogModelId,
                    levels.find(
                      (level) => level === event.currentTarget.value,
                    ) ?? null,
                  )
                }
              >
                <option value="">默认强度</option>
                {levels.map((level) => (
                  <option key={level} value={level}>
                    思考 · {reasoningLabels[level]}
                  </option>
                ))}
              </select>
            </fieldset>
            {showAuthWarning && (
              <p
                role="status"
                className="text-xs text-[var(--qiandu-warn-text)] sm:pl-[4.5rem]"
              >
                {selected ? '所选' : '自动选用的'} ACP 接入点{selectedAuthHint}
                ，请先在下方完成登录或刷新模型。
              </p>
            )}
          </div>
        );
      })}
      {error && (
        <p role="alert" className="text-xs text-[var(--qiandu-warn-text)]">
          {error}
        </p>
      )}
    </section>
  );
}
