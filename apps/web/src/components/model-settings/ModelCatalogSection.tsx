import { ModelTrial } from './ModelTrial.tsx';
import { ModelProbe } from './ModelProbe.tsx';
import { AlertTriangle, ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import type { FormEvent } from 'react';
import {
  D9_MODEL_DEFAULTS,
  HTTP_PROTOCOLS,
  INPUT_MODALITIES,
  MODEL_TIERS,
  REASONING_LEVELS,
  type HttpProtocol,
  type InputModality,
  type ModelCatalogEntry,
  type ModelProviderSummary,
  type ModelTier,
  type ReasoningLevel,
} from '@qiandu/shared';
import {
  PROTOCOL_LABELS,
  TIER_LABELS,
  UNVERIFIED_MODEL_HINT,
} from './constants.ts';

export interface ModelFormState {
  readonly editingModelCatalogId: string | null;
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

interface ModelCatalogSectionProps {
  readonly provider: ModelProviderSummary;
  readonly available: readonly ModelCatalogEntry[];
  readonly models: readonly ModelCatalogEntry[];
  readonly form: ModelFormState;
  readonly busy: boolean;
  readonly onChangeField: <K extends keyof ModelFormState>(
    key: K,
    value: ModelFormState[K],
  ) => void;
  readonly onToggleModality: (mod: InputModality) => void;
  readonly onToggleReasoning: (level: ReasoningLevel) => void;
  readonly onCancelEdit: () => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly onMoveModel: (index: number, delta: -1 | 1) => void;
  readonly onEditModel: (model: ModelCatalogEntry) => void;
  readonly onConfirmCapabilities: (model: ModelCatalogEntry) => void;
  readonly onToggleModel: (model: ModelCatalogEntry) => void;
  readonly onDeleteModel: (model: ModelCatalogEntry) => void;
}

export function ModelCatalogSection({
  provider,
  available,
  models,
  form,
  busy,
  onChangeField,
  onToggleModality,
  onToggleReasoning,
  onCancelEdit,
  onSubmit,
  onMoveModel,
  onEditModel,
  onConfirmCapabilities,
  onToggleModel,
  onDeleteModel,
}: ModelCatalogSectionProps) {
  return (
    <section
      aria-label={`${provider.displayName} 的模型`}
      className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">
          {form.editingModelCatalogId
            ? `编辑模型（${form.editingModelCatalogId}）`
            : `已添加的模型（${models.length}）`}
        </h3>
        {form.editingModelCatalogId && (
          <button
            type="button"
            onClick={() => onCancelEdit()}
            className="text-xs text-[var(--qiandu-muted)] underline"
          >
            取消编辑
          </button>
        )}
      </div>

      <form
        onSubmit={onSubmit}
        className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3"
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">Model ID</span>
            <input
              type="text"
              value={form.modelIdInput}
              onChange={(e) => onChangeField('modelIdInput', e.target.value)}
              disabled={form.editingModelCatalogId !== null}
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
          {provider.kind === 'http' && (
            <label className="block space-y-1">
              <span className="text-xs text-[var(--qiandu-muted)]">
                协议覆盖
              </span>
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
          )}{' '}
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">模型分层</span>
            <select
              value={form.tier}
              onChange={(e) =>
                onChangeField('tier', e.target.value as ModelTier)
              }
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

          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {form.editingModelCatalogId ? '保存模型修改' : '添加模型'}
          </button>
        </div>
      </form>

      {models.length === 0 ? (
        <p className="text-xs text-[var(--qiandu-muted)]">暂无已配置模型。</p>
      ) : (
        <ul className="space-y-2">
          {models.map((model, index) => {
            const isDefaultUnverified = model.capabilitySource === 'default';
            return (
              <li
                key={model.id}
                className={`space-y-2 rounded-lg border px-3 py-2.5 text-xs ${
                  isDefaultUnverified
                    ? 'border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)]'
                    : 'border-[var(--qiandu-border)] bg-[var(--qiandu-surface)]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-[var(--qiandu-ink)]">
                        {model.displayName}
                      </span>
                      <span className="rounded bg-[var(--qiandu-paper)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--qiandu-muted)]">
                        {model.effectiveProtocol ?? model.providerKind}
                      </span>
                      <span className="rounded bg-[var(--qiandu-paper)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--qiandu-muted)]">
                        {TIER_LABELS[model.tier]}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                          isDefaultUnverified
                            ? 'bg-[var(--qiandu-warn-border)] text-[var(--qiandu-warn-text)]'
                            : 'bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]'
                        }`}
                      >
                        {model.capabilitySource}
                      </span>
                    </div>
                    <p className="font-mono text-[11px] text-[var(--qiandu-muted)]">
                      {model.id} · ctx {model.contextWindow.toLocaleString()} /
                      out {model.maxOutput.toLocaleString()} · 模态{' '}
                      {model.inputModalities.join(',')}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onMoveModel(index, -1)}
                      disabled={index === 0 || busy}
                      aria-label={`上移 ${model.displayName}`}
                      className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-1 hover:bg-[var(--qiandu-wash)] disabled:opacity-40"
                    >
                      <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onMoveModel(index, 1)}
                      disabled={index === models.length - 1 || busy}
                      aria-label={`下移 ${model.displayName}`}
                      className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-1 hover:bg-[var(--qiandu-wash)] disabled:opacity-40"
                    >
                      <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onEditModel(model)}
                      disabled={busy}
                      className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
                    >
                      编辑
                    </button>
                    {isDefaultUnverified && (
                      <button
                        type="button"
                        onClick={() => onConfirmCapabilities(model)}
                        disabled={busy}
                        className="rounded-md bg-[var(--qiandu-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
                      >
                        确认参数
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onToggleModel(model)}
                      disabled={isDefaultUnverified || busy}
                      title={
                        isDefaultUnverified
                          ? '需先点击「确认参数」后才能启用'
                          : undefined
                      }
                      className={`rounded-md px-2 py-1 text-[11px] font-medium disabled:opacity-50 ${
                        model.enabled
                          ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                          : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-muted)]'
                      }`}
                    >
                      {model.enabled ? '已启用' : '已停用'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteModel(model)}
                      disabled={busy}
                      aria-label={`删除模型 ${model.displayName}`}
                      className="inline-flex items-center rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[var(--qiandu-danger-text)] hover:bg-[var(--qiandu-danger-bg)] disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-start gap-2">
                  {model.providerKind === 'http' && (
                    <ModelProbe model={model} busy={busy} />
                  )}
                  <ModelTrial model={model} available={available} busy={busy} />
                </div>
                {isDefaultUnverified && (
                  <div className="flex items-center gap-1.5 text-[11px] text-[var(--qiandu-warn-text)]">
                    <AlertTriangle
                      className="h-3.5 w-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{UNVERIFIED_MODEL_HINT}</span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
