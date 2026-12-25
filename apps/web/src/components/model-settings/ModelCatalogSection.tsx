import { AlertTriangle, ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type {
  InputModality,
  ModelCatalogEntry,
  ModelProviderSummary,
  ReasoningLevel,
} from '@qiandu/shared';
import {
  TIER_LABELS,
  UNVERIFIED_MODEL_HINT,
  matchesModelKeywords,
} from './constants.ts';
import { ModelFormFields, type ModelFormState } from './ModelFormFields.tsx';
import { ModelProbe } from './ModelProbe.tsx';
import { ModelTrial } from './ModelTrial.tsx';

interface ModelCatalogSectionProps {
  readonly provider: ModelProviderSummary;
  readonly available: readonly ModelCatalogEntry[];
  readonly models: readonly ModelCatalogEntry[];
  readonly form: ModelFormState;
  readonly addFormOpen: boolean;
  readonly busy: boolean;
  readonly onChangeField: <K extends keyof ModelFormState>(
    key: K,
    value: ModelFormState[K],
  ) => void;
  readonly onToggleModality: (mod: InputModality) => void;
  readonly onToggleReasoning: (level: ReasoningLevel) => void;
  readonly onOpenAddForm: () => void;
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
  addFormOpen,
  busy,
  onChangeField,
  onToggleModality,
  onToggleReasoning,
  onOpenAddForm,
  onCancelEdit,
  onSubmit,
  onMoveModel,
  onEditModel,
  onConfirmCapabilities,
  onToggleModel,
  onDeleteModel,
}: ModelCatalogSectionProps) {
  const [filterQuery, setFilterQuery] = useState('');
  const showTopAddForm = addFormOpen && form.editingModelCatalogId === null;
  const isFiltering = filterQuery.trim().length > 0;
  const visibleModels = models
    .map((model, originalIndex) => ({ model, originalIndex }))
    .filter(({ model }) =>
      matchesModelKeywords(filterQuery, [
        model.id,
        model.modelId,
        model.displayName,
      ]),
    );

  return (
    <section
      aria-label={`${provider.displayName} 的模型`}
      className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">已添加的模型（{models.length}）</h3>
        {showTopAddForm ? (
          <button
            type="button"
            disabled={busy}
            aria-expanded={true}
            onClick={onCancelEdit}
            className="text-xs text-[var(--qiandu-muted)] underline hover:text-[var(--qiandu-ink)] disabled:opacity-50"
          >
            收起添加表单
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            aria-expanded={false}
            onClick={onOpenAddForm}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-accent)]/40 bg-[var(--qiandu-tint)] px-2.5 py-1 text-xs font-medium text-[var(--qiandu-accent)] transition hover:border-[var(--qiandu-accent)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            + 添加模型
          </button>
        )}
      </div>

      {showTopAddForm && (
        <form
          aria-label={`添加模型 ${provider.displayName}`}
          onSubmit={onSubmit}
          className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3"
        >
          <ModelFormFields
            providerKind={provider.kind}
            form={form}
            busy={busy}
            isEditing={false}
            submitLabel="添加模型"
            cancelLabel="取消"
            onChangeField={onChangeField}
            onToggleModality={onToggleModality}
            onToggleReasoning={onToggleReasoning}
            onCancel={onCancelEdit}
          />
        </form>
      )}

      {models.length === 0 ? (
        <p className="text-xs text-[var(--qiandu-muted)]">暂无已配置模型。</p>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <input
              type="search"
              aria-label={`筛选 ${provider.displayName} 已添加的模型`}
              placeholder="按模型 ID 或名称筛选"
              value={filterQuery}
              onChange={(event) => setFilterQuery(event.target.value)}
              className="min-w-0 flex-1 rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-xs focus:border-[var(--qiandu-accent)]"
            />
            <span role="status" className="text-xs tabular-nums">
              {visibleModels.length} / {models.length}
            </span>
            {filterQuery && (
              <button
                type="button"
                className="text-xs text-[var(--qiandu-accent)]"
                onClick={() => setFilterQuery('')}
              >
                清空
              </button>
            )}
          </div>
          {visibleModels.length === 0 ? (
            <p className="text-xs text-[var(--qiandu-muted)]">没有匹配的模型</p>
          ) : (
            <ul className="space-y-2">
              {visibleModels.map(({ model, originalIndex }) => {
                const isDefaultUnverified =
                  model.capabilitySource === 'default';
                const isEditingThis = form.editingModelCatalogId === model.id;
                const isConfirmingThis =
                  isEditingThis && form.confirmingCapabilities;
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
                          {model.id} · ctx{' '}
                          {model.contextWindow.toLocaleString()} / out{' '}
                          {model.maxOutput.toLocaleString()} · 模态{' '}
                          {model.inputModalities.join(',')}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onMoveModel(originalIndex, -1)}
                          disabled={isFiltering || originalIndex === 0 || busy}
                          title={isFiltering ? '筛选时暂不支持排序' : undefined}
                          aria-label={`上移 ${model.displayName}`}
                          className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-1 hover:bg-[var(--qiandu-wash)] disabled:opacity-40"
                        >
                          <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onMoveModel(originalIndex, 1)}
                          disabled={
                            isFiltering ||
                            originalIndex === models.length - 1 ||
                            busy
                          }
                          title={isFiltering ? '筛选时暂不支持排序' : undefined}
                          aria-label={`下移 ${model.displayName}`}
                          className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-1 hover:bg-[var(--qiandu-wash)] disabled:opacity-40"
                        >
                          <ArrowDown
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                        </button>
                        <button
                          type="button"
                          aria-expanded={isEditingThis && !isConfirmingThis}
                          onClick={() =>
                            isEditingThis && !isConfirmingThis
                              ? onCancelEdit()
                              : onEditModel(model)
                          }
                          disabled={busy}
                          className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
                        >
                          编辑
                        </button>
                        {isDefaultUnverified && (
                          <button
                            type="button"
                            aria-expanded={isConfirmingThis}
                            onClick={() =>
                              isConfirmingThis
                                ? onCancelEdit()
                                : onConfirmCapabilities(model)
                            }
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
                      <ModelTrial
                        model={model}
                        available={available}
                        busy={busy}
                      />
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

                    {isEditingThis && (
                      <form
                        aria-label={`编辑模型 ${model.displayName}`}
                        onSubmit={onSubmit}
                        className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-[var(--qiandu-ink)]">
                            {isConfirmingThis
                              ? `确认模型参数并启用（${model.modelId}）`
                              : `编辑模型（${model.modelId}）`}
                          </span>
                        </div>
                        <ModelFormFields
                          providerKind={provider.kind}
                          form={form}
                          busy={busy}
                          isEditing
                          submitLabel={
                            isConfirmingThis ? '确认并启用' : '保存模型修改'
                          }
                          cancelLabel="取消编辑"
                          onChangeField={onChangeField}
                          onToggleModality={onToggleModality}
                          onToggleReasoning={onToggleReasoning}
                          onCancel={onCancelEdit}
                        />
                      </form>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
