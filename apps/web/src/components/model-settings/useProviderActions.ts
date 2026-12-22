import { useState, type FormEvent } from 'react';
import type {
  HttpProviderPreset,
  ModelProviderSummary,
  UpstreamModelInfo,
} from '@qiandu/shared';
import { httpForm, saveHttpForm } from './provider-forms.ts';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { modelsClient } from '../../lib/models-client.ts';
import { computeReorderedIds } from './constants.ts';
import type { ProviderFormState } from './ProviderFormSection.tsx';
import type { ProviderTestResultBanner } from './ProviderListSection.tsx';

interface UseProviderActionsOptions {
  readonly providers: readonly ModelProviderSummary[];
  readonly setProviders: (next: readonly ModelProviderSummary[]) => void;
  readonly setBusyAction: (action: string | null) => void;
  readonly setErrorMessage: (message: string | null) => void;
  readonly setNoticeMessage: (message: string | null) => void;
  readonly onClose: () => void;
  readonly refreshAll: () => void;
}

export function useProviderActions(options: UseProviderActionsOptions) {
  const {
    providers,
    setProviders,
    setBusyAction,
    setErrorMessage,
    setNoticeMessage,
    refreshAll,
  } = options;

  const [providerPreset, setProviderPreset] = useState('');
  const [providerForm, setProviderForm] = useState<ProviderFormState>(httpForm);
  const [providerTestResults, setProviderTestResults] = useState<
    Record<string, ProviderTestResultBanner>
  >({});
  const [upstreamModelsByProvider, setUpstreamModelsByProvider] = useState<
    Record<string, readonly UpstreamModelInfo[]>
  >({});

  const resetProviderForm = () => {
    setProviderPreset('');
    setProviderForm(httpForm());
  };

  const applyPresetToForm = (preset: HttpProviderPreset) => {
    setProviderPreset(preset.id);
    setProviderForm(httpForm(preset));
    setNoticeMessage(`已填充预设「${preset.displayName}」，可自由修改后保存。`);
    setErrorMessage(null);
  };

  const startEditProvider = (provider: ModelProviderSummary) => {
    setProviderPreset(provider.preset ?? '');
    setProviderForm(httpForm(provider));
    setNoticeMessage(null);
    setErrorMessage(null);
  };

  const handleSaveProvider = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    setNoticeMessage(null);

    setBusyAction('save-provider');
    try {
      await saveHttpForm(providerForm, providerPreset || null);
      const action = providerForm.editingProviderId ? '更新' : '新增';
      setNoticeMessage(
        `已${action}接入点「${providerForm.displayName.trim()}」。`,
      );
      capabilitiesClient.invalidate();
      resetProviderForm();
      options.onClose();
      refreshAll();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '保存模型接入点失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleMoveProvider = async (index: number, delta: -1 | 1) => {
    const orderedIds = computeReorderedIds(
      providers.map((p) => p.id),
      index,
      delta,
    );
    if (!orderedIds) {
      return;
    }
    setBusyAction('reorder-providers');
    setErrorMessage(null);
    try {
      const res = await modelsClient.reorderProviders(orderedIds);
      setProviders(res.providers);
      capabilitiesClient.invalidate();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '调整接入点优先级失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleProvider = async (provider: ModelProviderSummary) => {
    setBusyAction(`toggle-prov:${provider.id}`);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      await modelsClient.updateProvider(provider.id, {
        enabled: !provider.enabled,
      });
      capabilitiesClient.invalidate();
      setNoticeMessage(
        provider.enabled
          ? `已禁用接入点「${provider.displayName}」。`
          : `已启用接入点「${provider.displayName}」。`,
      );
      refreshAll();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '切换接入点状态失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteProvider = async (provider: ModelProviderSummary) => {
    setBusyAction(`del-prov:${provider.id}`);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      await modelsClient.deleteProvider(provider.id);
      capabilitiesClient.invalidate();
      setNoticeMessage(`已删除接入点「${provider.displayName}」。`);
      if (providerForm.editingProviderId === provider.id) {
        resetProviderForm();
        options.onClose();
      }
      refreshAll();
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '删除接入点失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestProvider = async (provider: ModelProviderSummary) => {
    setBusyAction(`test-prov:${provider.id}`);
    setErrorMessage(null);
    try {
      const result = await modelsClient.testProvider(provider.id);
      setProviderTestResults((prev) => ({
        ...prev,
        [provider.id]: {
          ok: result.ok,
          message: result.message,
          latencyMs: result.latencyMs,
        },
      }));
    } catch (error) {
      setProviderTestResults((prev) => ({
        ...prev,
        [provider.id]: {
          ok: false,
          message: error instanceof Error ? error.message : '连通性测试失败。',
          latencyMs: 0,
        },
      }));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncCapabilities = async (provider: ModelProviderSummary) => {
    setBusyAction(`sync:${provider.id}`);
    setErrorMessage(null);
    setNoticeMessage(null);
    try {
      const res = await modelsClient.syncProviderCapabilities(provider.id);
      if (!res.supported) {
        setErrorMessage(res.errorMessage ?? '该接入点不支持拉取上游模型列表。');
      } else {
        setUpstreamModelsByProvider((prev) => ({
          ...prev,
          [provider.id]: res.models,
        }));
        setNoticeMessage(
          `从「${provider.displayName}」获取到 ${res.models.length} 个上游模型，同步更新了 ${res.updatedCount} 个目录模型能力。`,
        );
        capabilitiesClient.invalidate();
        refreshAll();
      }
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '拉取并同步能力失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  return {
    providerForm,
    setProviderForm,
    providerTestResults,
    upstreamModelsByProvider,
    resetProviderForm,
    applyPresetToForm,
    startEditProvider,
    handleSaveProvider,
    handleMoveProvider,
    handleToggleProvider,
    handleDeleteProvider,
    handleTestProvider,
    handleSyncCapabilities,
  };
}
