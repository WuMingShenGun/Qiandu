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
          const confirmed = await modelsClient.confirmModelCapabilities(
            targetId,
            {
              contextWindow: parsedCtx,
              maxOutput: parsedOut,
              inputModalities,
              reasoningLevels: modelForm.reasoningLevels,
              enable: true,
            },
          );
          let finalModel = confirmed.model;
          if (
            !original ||
            displayName !== original.displayName ||
            protocol !== original.protocol ||
            modelForm.tier !== original.tier
          ) {
            const updated = await modelsClient.updateModel(targetId, {
              displayName,
              protocol,
              tier: modelForm.tier,
            });
            finalModel = updated.model;
          }
          capabilitiesClient.invalidate();
          resetModelForm();
          setNoticeMessage(
            `已确认模型「${finalModel.displayName}」能力参数并启用（capabilitySource → manual）。`,
          );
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
