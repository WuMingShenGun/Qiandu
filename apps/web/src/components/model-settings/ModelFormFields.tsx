import { Check, Plus } from 'lucide-react';
import {
  D9_MODEL_DEFAULTS,
  HTTP_PROTOCOLS,
  INPUT_MODALITIES,
  MODEL_TIERS,
  REASONING_LEVELS,
  type HttpProtocol,
  type InputModality,
  type ModelProviderSummary,
  type ModelTier,
  type ReasoningLevel,
} from '@qiandu/shared';
import { PROTOCOL_LABELS, TIER_LABELS } from './constants.ts';

export interface ModelFormState {
  readonly editingModelCatalogId: string | null;
  readonly confirmingCapabilities: boolean;
  readonly providerId: string;
  readonly modelIdInput: string;
  readonly displayName: string;
  readonly protocolOverride: '' | HttpProtocol;
  readonly tier: ModelTier;
  readonly contextWindow: string;
  readonly maxOutput: string;
  readonly modalities: readonly InputModality[];
  readonly reasoningLevels: readonly ReasoningLevel[];
}

interface ModelFormFieldsProps {
  readonly providerKind: ModelProviderSummary['kind'];
  readonly form: ModelFormState;
  readonly busy: boolean;
  readonly isEditing: boolean;
  readonly submitLabel: string;
  readonly cancelLabel: string;
  readonly onChangeField: <K extends keyof ModelFormState>(
    key: K,
    value: ModelFormState[K],
  ) => void;
  readonly onToggleModality: (mod: InputModality) => void;
  readonly onToggleReasoning: (level: ReasoningLevel) => void;
  readonly onCancel: () => void;
}

export function ModelFormFields({
  providerKind,
  form,
  busy,
  isEditing,
  submitLabel,
  cancelLabel,
  onChangeField,
  onToggleModality,
  onToggleReasoning,
  onCancel,
}: ModelFormFieldsProps) {
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">Model ID</span>
          <input
            type="text"
            value={form.modelIdInput}
            onChange={(e) => onChangeField('modelIdInput', e.target.value)}
            disabled={isEditing}
            required
            placeholder="例如：claude-sonnet-4"
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)] disabled:opacity-60"
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            显示名（可选）
          </span>
          <input
            type="text"
            value={form.displayName}
            onChange={(e) => onChangeField('displayName', e.target.value)}
            placeholder="默认同 Model ID"
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
          />
        </label>
        {providerKind === 'http' && (
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">协议覆盖</span>
            <select
              value={form.protocolOverride}
              onChange={(e) =>
                onChangeField(
                  'protocolOverride',
                  e.target.value as '' | HttpProtocol,
                )
              }
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
            >
              <option value="">跟随接入点默认协议</option>
              {HTTP_PROTOCOLS.map((proto) => (
                <option key={proto} value={proto}>
                  {PROTOCOL_LABELS[proto]}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">模型分层</span>
          <select
            value={form.tier}
            onChange={(e) => onChangeField('tier', e.target.value as ModelTier)}
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
          >
            {MODEL_TIERS.map((tier) => (
              <option key={tier} value={tier}>
                {TIER_LABELS[tier]}
              </option>
            ))}
          </select>
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">
              上下文长度（留空使用默认值）
            </span>
            <input
              type="number"
              min={1}
              value={form.contextWindow}
              onChange={(e) => onChangeField('contextWindow', e.target.value)}
              placeholder={String(D9_MODEL_DEFAULTS.contextWindow)}
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">
              最大输出（留空自动设置）
            </span>
            <input
              type="number"
              min={1}
              value={form.maxOutput}
              onChange={(e) => onChangeField('maxOutput', e.target.value)}
              placeholder={String(D9_MODEL_DEFAULTS.maxOutput)}
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-[var(--qiandu-muted)]">输入模态：</span>
          {INPUT_MODALITIES.map((mod) => (
            <label key={mod} className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={form.modalities.includes(mod)}
                onChange={() => onToggleModality(mod)}
              />
              <span>{mod}</span>
            </label>
          ))}
          <span className="ml-2 text-[var(--qiandu-muted)]">思考档位：</span>
          {REASONING_LEVELS.map((lvl) => (
            <label key={lvl} className="inline-flex items-center gap-1">
              <input
                type="checkbox"
                checked={form.reasoningLevels.includes(lvl)}
                onChange={() => onToggleReasoning(lvl)}
              />
              <span>{lvl}</span>
            </label>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)] disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
          >
            {isEditing ? (
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {submitLabel}
          </button>
        </div>
      </div>
    </>
  );
}
