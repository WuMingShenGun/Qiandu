import { useState, type FormEvent } from 'react';
import type {
  InputModality,
  ModelCatalogEntry,
  ModelTier,
  ReasoningLevel,
  UpstreamModelInfo,
} from '@qiandu/shared';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { modelsClient } from '../../lib/models-client.ts';
import { UNVERIFIED_MODEL_HINT } from './constants.ts';
import type { ModelFormState } from './ModelFormFields.tsx';

function createInitialModelForm(providerId = ''): ModelFormState {
  return {
    editingModelCatalogId: null,
    confirmingCapabilities: false,
    providerId,
    modelIdInput: '',
    displayName: '',
    protocolOverride: '',
    tier: 'standard',
    contextWindow: '',
    maxOutput: '',
    modalities: ['text'],
    reasoningLevels: ['low', 'medium', 'high'],
  };
}

function createModelEditForm(
  model: ModelCatalogEntry,
  confirmingCapabilities: boolean,
): ModelFormState {
  return {
    editingModelCatalogId: model.id,
    confirmingCapabilities,
    providerId: model.providerId,
    modelIdInput: model.modelId,
    displayName: model.displayName,
    protocolOverride: model.protocol ?? '',
    tier: model.tier,
    contextWindow: String(model.contextWindow),
    maxOutput: String(model.maxOutput),
    modalities: [...model.inputModalities],
    reasoningLevels: [...model.reasoningLevels],
  };
}

interface ConfirmAndUpdateDeps {
  readonly confirmModelCapabilities: typeof modelsClient.confirmModelCapabilities;
  readonly updateModel: typeof modelsClient.updateModel;
  readonly invalidateCapabilities: () => void;
  readonly refreshAll: () => void | Promise<void>;
}

interface ConfirmAndUpdateResult {
  readonly ok: boolean;
  readonly model: ModelCatalogEntry;
  readonly message: string;
}

export async function confirmAndUpdateModel(
  input: {
    readonly targetId: string;
    readonly original: ModelCatalogEntry | undefined;
    readonly displayName: string;
    readonly protocol: ModelCatalogEntry['protocol'];
    readonly tier: ModelTier;
    readonly contextWindow: number | undefined;
    readonly maxOutput: number | undefined;
    readonly inputModalities: readonly InputModality[];
    readonly reasoningLevels: readonly ReasoningLevel[];
  },
  deps: ConfirmAndUpdateDeps = {
    confirmModelCapabilities: (id, body) =>
      modelsClient.confirmModelCapabilities(id, body),
    updateModel: (id, body) => modelsClient.updateModel(id, body),
    invalidateCapabilities: () => capabilitiesClient.invalidate(),
    refreshAll: () => undefined,
  },
): Promise<ConfirmAndUpdateResult> {
  const { original } = input;
  const confirmed = await deps.confirmModelCapabilities(input.targetId, {
    contextWindow: input.contextWindow,
    maxOutput: input.maxOutput,
    inputModalities: input.inputModalities,
    reasoningLevels: input.reasoningLevels,
    enable: true,
  });
  let finalModel = confirmed.model;
  if (
    !original ||
    input.displayName !== original.displayName ||
    input.protocol !== original.protocol ||
    input.tier !== original.tier
  ) {
    try {
      const updated = await deps.updateModel(input.targetId, {
        displayName: input.displayName,
        protocol: input.protocol,
        tier: input.tier,
      });
      finalModel = updated.model;
    } catch (updateError) {
      deps.invalidateCapabilities();
      try {
        await deps.refreshAll();
      } catch {
        // Keep the partial-failure recovery error visible even if refresh fails.
      }
      const detail =
        updateError instanceof Error ? updateError.message : '未知错误';
      return {
        ok: false,
        model: confirmed.model,
        message: `模型「${confirmed.model.displayName}」的能力参数已确认并启用，但更新模型信息失败：${detail}。请刷新列表或重新编辑保存。`,
      };
    }
  }
  deps.invalidateCapabilities();
  return {
    ok: true,
    model: finalModel,
    message: `已确认模型「${finalModel.displayName}」能力参数并启用（capabilitySource → manual）。`,
  };
}

interface UseModelCatalogActionsOptions {
  readonly models: readonly ModelCatalogEntry[];
  readonly setModels: (next: readonly ModelCatalogEntry[]) => void;
  readonly setBusyAction: (action: string | null) => void;
  readonly setErrorMessage: (message: string | null) => void;
  readonly setNoticeMessage: (message: string | null) => void;
  readonly refreshAll: () => void | Promise<void>;
}

export function useModelCatalogActions(options: UseModelCatalogActionsOptions) {
  const {
    models,
    setModels,
    setBusyAction,
    setErrorMessage,
    setNoticeMessage,
    refreshAll,
  } = options;

  const [modelForm, setModelForm] = useState<ModelFormState>(() =>
    createInitialModelForm(),
  );
  const [addFormOpen, setAddFormOpen] = useState(false);

  const resetModelForm = (providerId: string | null = modelForm.providerId) => {
    setModelForm(createInitialModelForm(providerId ?? ''));
    setAddFormOpen(false);
  };

  const openAddForm = (providerId: string) => {
    setModelForm(createInitialModelForm(providerId));
    setAddFormOpen(true);
    setNoticeMessage(null);
    setErrorMessage(null);
  };

  const startEditModel = (model: ModelCatalogEntry) => {
    setAddFormOpen(false);
    setModelForm(createModelEditForm(model, false));
    setNoticeMessage(null);
    setErrorMessage(null);
  };

  const startConfirmCapabilities = (model: ModelCatalogEntry) => {
    setAddFormOpen(false);
    setModelForm(createModelEditForm(model, true));
    setNoticeMessage(null);
    setErrorMessage(null);
  };

  const pickDiscoveredModel = (providerId: string, item: UpstreamModelInfo) => {
    const defaults = createInitialModelForm(providerId);
    setModelForm({
      ...defaults,
      modelIdInput: item.id,
      displayName: item.displayName,
      protocolOverride: item.protocol ?? '',
      modalities: item.inputModalities ?? defaults.modalities,
      reasoningLevels: item.reasoningLevels ?? defaults.reasoningLevels,
      contextWindow: item.contextWindow ? String(item.contextWindow) : '',
      maxOutput: item.maxOutput ? String(item.maxOutput) : '',
    });
    setAddFormOpen(true);
    setNoticeMessage(null);
    setErrorMessage(null);
  };

  const handleSaveModel = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    setNoticeMessage(null);

    if (!modelForm.editingModelCatalogId && !modelForm.providerId) {
      setErrorMessage('请先创建并选择一个模型接入点。');
      return;
    }

    const parsedCtx =
      modelForm.contextWindow.trim().length > 0
        ? Number(modelForm.contextWindow.trim())
        : undefined;
    const parsedOut =
      modelForm.maxOutput.trim().length > 0
        ? Number(modelForm.maxOutput.trim())
        : undefined;
    const inputModalities: readonly InputModality[] =
      modelForm.modalities.length > 0 ? modelForm.modalities : ['text'];
    const protocol =
      modelForm.protocolOverride === '' ? null : modelForm.protocolOverride;
    const displayName =
      modelForm.displayName.trim() || modelForm.modelIdInput.trim();

    setBusyAction('save-model');
    try {
      if (modelForm.editingModelCatalogId) {
        const targetId = modelForm.editingModelCatalogId;
        if (modelForm.confirmingCapabilities) {
          const original = models.find((item) => item.id === targetId);
          const result = await confirmAndUpdateModel(
            {
              targetId,
              original,
              displayName,
              protocol,
              tier: modelForm.tier,
              contextWindow: parsedCtx,
              maxOutput: parsedOut,
              inputModalities,
              reasoningLevels: modelForm.reasoningLevels,
            },
            {
              confirmModelCapabilities: (id, body) =>
                modelsClient.confirmModelCapabilities(id, body),
              updateModel: (id, body) => modelsClient.updateModel(id, body),
              invalidateCapabilities: () => capabilitiesClient.invalidate(),
              refreshAll,
            },
          );
          if (!result.ok) {
            setErrorMessage(result.message);
            return;
          }
          resetModelForm();
          setNoticeMessage(result.message);
        } else {
          const res = await modelsClient.updateModel(targetId, {
            displayName,
            protocol,
            tier: modelForm.tier,
            contextWindow: parsedCtx,
            maxOutput: parsedOut,
            inputModalities,
            reasoningLevels: modelForm.reasoningLevels,
          });
          capabilitiesClient.invalidate();
          resetModelForm();
          setNoticeMessage(`已更新模型「${res.model.displayName}」。`);
        }
      } else {
        const res = await modelsClient.createModel({
          providerId: modelForm.providerId,
          modelId: modelForm.modelIdInput.trim(),
          displayName: modelForm.displayName.trim() || undefined,
          protocol,
          tier: modelForm.tier,
          contextWindow: parsedCtx,
          maxOutput: parsedOut,
          inputModalities,
          reasoningLevels: modelForm.reasoningLevels,
        });
        capabilitiesClient.invalidate();
        resetModelForm();
        setNoticeMessage(
          res.model.capabilitySource === 'default'
            ? `已添加模型「${res.model.displayName}」。${UNVERIFIED_MODEL_HINT}。`
            : `已添加模型「${res.model.displayName}」并立即生效。`,
        );
      }
      refreshAll();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '保存模型配置失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleModel = async (model: ModelCatalogEntry) => {
    setBusyAction(`toggle-model:${model.id}`);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      await modelsClient.updateModel(model.id, { enabled: !model.enabled });
      capabilitiesClient.invalidate();
      setNoticeMessage(
        model.enabled
          ? `已停用模型「${model.displayName}」。`
          : `已启用模型「${model.displayName}」。`,
      );
      refreshAll();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '切换模型状态失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleMoveModel = async (
    providerId: string,
    index: number,
    delta: -1 | 1,
  ) => {
    const providerModels = models.filter(
      (model) => model.providerId === providerId,
    );
    const model = providerModels[index];
    const target = providerModels[index + delta];
    if (!model || !target) return;
    const orderedIds = models.map((item) => item.id);
    const sourceIndex = orderedIds.indexOf(model.id);
    const targetIndex = orderedIds.indexOf(target.id);
    [orderedIds[sourceIndex], orderedIds[targetIndex]] = [target.id, model.id];
    setBusyAction('reorder-models');
    setErrorMessage(null);
    try {
      const res = await modelsClient.reorderModels(orderedIds);
      setModels(res.models);
      capabilitiesClient.invalidate();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '调整模型排序失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteModel = async (model: ModelCatalogEntry) => {
    setBusyAction(`del-model:${model.id}`);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      await modelsClient.deleteModel(model.id);
      if (modelForm.editingModelCatalogId === model.id) resetModelForm();
      capabilitiesClient.invalidate();
      setNoticeMessage(`已删除模型「${model.displayName}」。`);
      refreshAll();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '删除模型失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const toggleModality = (mod: InputModality) => {
    setModelForm((prev) => ({
      ...prev,
      modalities: prev.modalities.includes(mod)
        ? prev.modalities.filter((item) => item !== mod)
        : [...prev.modalities, mod],
    }));
  };

  const toggleReasoning = (lvl: ReasoningLevel) => {
    setModelForm((prev) => ({
      ...prev,
      reasoningLevels: prev.reasoningLevels.includes(lvl)
        ? prev.reasoningLevels.filter((item) => item !== lvl)
        : [...prev.reasoningLevels, lvl],
    }));
  };

  return {
    modelForm,
    addFormOpen,
    setModelForm,
    resetModelForm,
    openAddForm,
    startEditModel,
    startConfirmCapabilities,
    pickDiscoveredModel,
    handleSaveModel,
    handleToggleModel,
    handleMoveModel,
    handleDeleteModel,
    toggleModality,
    toggleReasoning,
  };
}
