import { useState, type FormEvent } from 'react';
import type {
  InputModality,
  ModelCatalogEntry,
  ReasoningLevel,
  UpstreamModelInfo,
} from '@qiandu/shared';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { modelsClient } from '../../lib/models-client.ts';
import { UNVERIFIED_MODEL_HINT } from './constants.ts';
import type { ModelFormState } from './ModelCatalogSection.tsx';

function createInitialModelForm(providerId = ''): ModelFormState {
  return {
    editingModelCatalogId: null,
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

interface UseModelCatalogActionsOptions {
  readonly models: readonly ModelCatalogEntry[];
  readonly setModels: (next: readonly ModelCatalogEntry[]) => void;
  readonly setBusyAction: (action: string | null) => void;
  readonly setErrorMessage: (message: string | null) => void;
  readonly setNoticeMessage: (message: string | null) => void;
  readonly refreshAll: () => void;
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

  const resetModelForm = (providerId: string | null = modelForm.providerId) => {
    setModelForm(createInitialModelForm(providerId ?? ''));
  };

  const startEditModel = (model: ModelCatalogEntry) => {
    setModelForm({
      editingModelCatalogId: model.id,
      providerId: model.providerId,
      modelIdInput: model.modelId,
      displayName: model.displayName,
      protocolOverride: model.protocol ?? '',
      tier: model.tier,
      contextWindow: String(model.contextWindow),
      maxOutput: String(model.maxOutput),
      modalities: [...model.inputModalities],
      reasoningLevels: [...model.reasoningLevels],
    });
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

    setBusyAction('save-model');
    try {
      if (modelForm.editingModelCatalogId) {
        const res = await modelsClient.updateModel(
          modelForm.editingModelCatalogId,
          {
            displayName:
              modelForm.displayName.trim() || modelForm.modelIdInput.trim(),
            protocol:
              modelForm.protocolOverride === ''
                ? null
                : modelForm.protocolOverride,
            tier: modelForm.tier,
            contextWindow: parsedCtx,
            maxOutput: parsedOut,
            inputModalities:
              modelForm.modalities.length > 0 ? modelForm.modalities : ['text'],
            reasoningLevels: modelForm.reasoningLevels,
          },
        );
        capabilitiesClient.invalidate();
        resetModelForm();
        setNoticeMessage(`已更新模型「${res.model.displayName}」。`);
      } else {
        const res = await modelsClient.createModel({
          providerId: modelForm.providerId,
          modelId: modelForm.modelIdInput.trim(),
          displayName: modelForm.displayName.trim() || undefined,
          protocol:
            modelForm.protocolOverride === ''
              ? null
              : modelForm.protocolOverride,
          tier: modelForm.tier,
          contextWindow: parsedCtx,
          maxOutput: parsedOut,
          inputModalities:
            modelForm.modalities.length > 0 ? modelForm.modalities : ['text'],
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

  const handleConfirmCapabilities = async (model: ModelCatalogEntry) => {
    setBusyAction(`confirm:${model.id}`);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      await modelsClient.confirmModelCapabilities(model.id, { enable: true });
      capabilitiesClient.invalidate();
      setNoticeMessage(
        `已确认模型「${model.displayName}」能力参数并启用（capabilitySource → manual）。`,
      );
      refreshAll();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '确认模型参数失败。',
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
    setModelForm,
    resetModelForm,
    startEditModel,
    pickDiscoveredModel,
    handleSaveModel,
    handleConfirmCapabilities,
    handleToggleModel,
    handleMoveModel,
    handleDeleteModel,
    toggleModality,
    toggleReasoning,
  };
}
