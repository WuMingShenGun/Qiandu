import { AlertCircle, CheckCircle2, Cpu, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type {
  AcpAuthStatus,
  AcpProviderSummary,
  CapabilityCatalogResponse,
  HttpProviderPreset,
  ModelCatalogEntry,
  ModelProviderSummary,
} from '@qiandu/shared';
import { modelsClient } from '../../lib/models-client.ts';
import { EmbeddingSettingsPanel } from '../EmbeddingSettingsPanel.tsx';
import { OcrSummaryCard } from '../ocr-settings/OcrSummaryCard.tsx';
import { WebSearchSettingsPanel } from '../WebSearchSettingsPanel.tsx';
import { AcpProviderSection } from './AcpProviderSection.tsx';
import { CapabilityCatalogSection } from './CapabilityCatalogSection.tsx';
import { ModelCatalogSection } from './ModelCatalogSection.tsx';
import { TierRoutingDefaultsSection } from './TierRoutingDefaultsSection.tsx';
import { ProviderFormSection } from './ProviderFormSection.tsx';
import { ProviderListSection } from './ProviderListSection.tsx';
import { useModelCatalogActions } from './useModelCatalogActions.ts';
import { useProviderActions } from './useProviderActions.ts';

export function ModelSettingsPanel() {
  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'AI 助手';
    return () => {
      document.title = previousTitle;
    };
  }, []);

  return (
    <div className="space-y-6">
      <AiConnectionSettings />
      <EmbeddingSettingsPanel />
      <WebSearchSettingsPanel />
      <OcrSummaryCard />
    </div>
  );
}

function AiConnectionSettings() {
  const [presets, setPresets] = useState<readonly HttpProviderPreset[]>([]);
  const [providers, setProviders] = useState<readonly ModelProviderSummary[]>(
    [],
  );
  const [models, setModels] = useState<readonly ModelCatalogEntry[]>([]);
  const [catalogStatus, setCatalogStatus] =
    useState<CapabilityCatalogResponse | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [editor, setEditor] = useState<'http' | 'acp' | null>(null);
  const [acpFormVersion, setAcpFormVersion] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const refreshAll = useCallback(() => {
    setLoading(true);
    setReloadTick((tick) => tick + 1);
  }, []);

  const providerActions = useProviderActions({
    providers,
    onClose: () => setEditor(null),
    setProviders,
    setBusyAction,
    setErrorMessage,
    setNoticeMessage,
    refreshAll,
  });

  const modelActions = useModelCatalogActions({
    models,
    setModels,
    setBusyAction,
    setErrorMessage,
    setNoticeMessage,
    refreshAll,
  });

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [acpAuthStatusByProvider, setAcpAuthStatusByProvider] = useState<
    Readonly<Record<string, AcpAuthStatus>>
  >({});
  const handleAcpProvidersChange = useCallback(
    (next: readonly AcpProviderSummary[]) => {
      const map: Record<string, AcpAuthStatus> = {};
      for (const provider of next) {
        map[provider.id] = provider.authStatus;
      }
      setAcpAuthStatusByProvider(map);
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    const catalogRequest = modelsClient
      .getCapabilityCatalog(controller.signal)
      .then(
        (status) => ({ status, error: null as string | null }),
        (error: unknown) => ({
          status: null as CapabilityCatalogResponse | null,
          error:
            error instanceof Error ? error.message : '读取模型能力库状态失败。',
        }),
      );

    void Promise.all([
      modelsClient.listPresets(controller.signal),
      modelsClient.listProviders(controller.signal),
      modelsClient.listModels({ signal: controller.signal }),
      catalogRequest,
    ]).then(
      ([presetsRes, providersRes, modelsRes, catalogRes]) => {
        if (controller.signal.aborted) {
          return;
        }
        setPresets(presetsRes.presets);
        setProviders(providersRes.providers);
        setModels(modelsRes.models);
        setCatalogStatus(catalogRes.status);
        setCatalogError(catalogRes.error);
        setLoading(false);
      },
      (error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setErrorMessage(
          error instanceof Error ? error.message : '加载 AI 助手配置失败。',
        );
        setLoading(false);
      },
    );

    return () => {
      controller.abort();
    };
  }, [reloadTick]);

  const handleRefreshCapabilityCatalog = async () => {
    setErrorMessage(null);
    setNoticeMessage(null);
    setCatalogError(null);
    setBusyAction('refresh-capability-catalog');
    try {
      const result = await modelsClient.refreshCapabilityCatalog();
      setCatalogStatus({
        version: result.version,
        source: result.source,
        updatedAt: result.updatedAt,
        lastCheckedAt: result.lastCheckedAt,
        modelCount: result.modelCount,
      });
      setNoticeMessage(
        result.updated
          ? `模型能力库已更新：v${result.previousVersion} → v${result.currentVersion}，已重算 ${result.recomputedModels} 个模型。`
          : `模型能力库已是最新版本（v${result.currentVersion}）。`,
      );
      refreshAll();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : '更新模型能力库失败。';
      setCatalogError(message);
    } finally {
      setBusyAction(null);
    }
  };

  const busy = loading || busyAction !== null;
  const modelCountByProvider: Record<string, number> = {};
  for (const model of models) {
    modelCountByProvider[model.providerId] =
      (modelCountByProvider[model.providerId] ?? 0) + 1;
  }
  const renderCatalog = (provider: ModelProviderSummary) => (
    <ModelCatalogSection
      provider={provider}
      available={models.filter(
        (entry) =>
          entry.enabled &&
          entry.capabilitySource !== 'default' &&
          providers.some((p) => p.id === entry.providerId && p.enabled),
      )}
      models={models.filter((model) => model.providerId === provider.id)}
      form={modelActions.modelForm}
      addFormOpen={modelActions.addFormOpen}
      busy={busy}
      onChangeField={(key, value) =>
        modelActions.setModelForm((prev) => ({ ...prev, [key]: value }))
      }
      onToggleModality={modelActions.toggleModality}
      onToggleReasoning={modelActions.toggleReasoning}
      onOpenAddForm={() => modelActions.openAddForm(provider.id)}
      onCancelEdit={() => modelActions.resetModelForm(provider.id)}
      onSubmit={(e) => void modelActions.handleSaveModel(e)}
      onMoveModel={(idx, delta) =>
        void modelActions.handleMoveModel(provider.id, idx, delta)
      }
      onEditModel={modelActions.startEditModel}
      onConfirmCapabilities={modelActions.startConfirmCapabilities}
      onToggleModel={(m) => void modelActions.handleToggleModel(m)}
      onDeleteModel={(m) => void modelActions.handleDeleteModel(m)}
    />
  );

  return (
    <div className="space-y-6 font-sans text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Cpu
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h2 className="font-serif text-lg font-bold">AI 助手</h2>
          <span className="rounded-full bg-[var(--qiandu-paper)] px-2.5 py-0.5 font-mono text-xs text-[var(--qiandu-muted)]">
            HTTP 四协议 + ACP 托管网关 · 凭据加密存储
          </span>
        </div>

        <button
          type="button"
          onClick={refreshAll}
          disabled={loading || busyAction !== null}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          刷新配置
        </button>
      </div>

      {noticeMessage && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] p-3 text-xs text-[var(--qiandu-ok-text)]"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{noticeMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-xs text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      <CapabilityCatalogSection
        status={catalogStatus}
        refreshing={busyAction === 'refresh-capability-catalog'}
        busy={busy}
        errorMessage={catalogError}
        onRefresh={() => void handleRefreshCapabilityCatalog()}
      />

      <TierRoutingDefaultsSection
        key={reloadTick}
        models={models}
        providers={providers}
        acpAuthStatusByProvider={acpAuthStatusByProvider}
        disabled={loading || busyAction !== null}
      />

      <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="mr-auto font-serif text-base font-bold">
            AI 供应商管理
          </h3>
          <button
            type="button"
            className="rounded-lg bg-[var(--qiandu-accent)] px-3 py-2 text-xs text-[var(--qiandu-contrast)]"
            disabled={loading || busyAction !== null}
            onClick={() => {
              providerActions.resetProviderForm();
              setEditor('http');
            }}
          >
            添加 HTTP 接入点
          </button>
          <button
            type="button"
            className="rounded-lg border border-[var(--qiandu-border)] px-3 py-2 text-xs"
            disabled={loading || busyAction !== null}
            onClick={() => {
              setAcpFormVersion((version) => version + 1);
              setEditor('acp');
            }}
          >
            添加 ACP 接入点
          </button>
        </div>
        {editor === 'http' && (
          <ProviderFormSection
            presets={presets}
            form={providerActions.providerForm}
            busy={busy}
            onApplyPreset={providerActions.applyPresetToForm}
            onCancelEdit={() => setEditor(null)}
            onChangeField={(key, value) =>
              providerActions.setProviderForm((prev) => ({
                ...prev,
                [key]: value,
              }))
            }
            onChangeProtocolUrl={(protocol, value) =>
              providerActions.setProviderForm((prev) => ({
                ...prev,
                protocolUrls: { ...prev.protocolUrls, [protocol]: value },
              }))
            }
            onSubmit={(e) => void providerActions.handleSaveProvider(e)}
          />
        )}

        <ProviderListSection
          providers={providers}
          modelCountByProvider={modelCountByProvider}
          acpList={(renderHttp) => (
            <AcpProviderSection
              formVersion={acpFormVersion}
              ordered={providers}
              expandedId={expandedId}
              onExpand={(id) => {
                setExpandedId(id);
                modelActions.resetModelForm(id);
              }}
              renderCatalog={renderCatalog}
              modelCountByProvider={modelCountByProvider}
              onMove={(index, delta) =>
                void providerActions.handleMoveProvider(index, delta)
              }
              renderHttp={renderHttp}
              showForm={editor === 'acp'}
              onEdit={() => setEditor('acp')}
              onClose={() => setEditor(null)}
              reloadTick={reloadTick}
              busy={busy}
              onBusyChange={setBusyAction}
              onNotice={setNoticeMessage}
              onError={setErrorMessage}
              onCatalogChanged={refreshAll}
              onAcpProvidersChange={handleAcpProvidersChange}
            />
          )}
          loading={loading}
          busy={busy}
          testResults={providerActions.providerTestResults}
          upstreamModelsByProvider={providerActions.upstreamModelsByProvider}
          onMoveProvider={(idx, delta) =>
            void providerActions.handleMoveProvider(idx, delta)
          }
          onTestProvider={(p) => void providerActions.handleTestProvider(p)}
          onSyncCapabilities={(p) =>
            void providerActions.handleSyncCapabilities(p)
          }
          onEditProvider={(p) => {
            providerActions.startEditProvider(p);
            setEditor('http');
          }}
          onToggleProvider={(p) => void providerActions.handleToggleProvider(p)}
          onDeleteProvider={(p) => void providerActions.handleDeleteProvider(p)}
          expandedId={expandedId}
          onExpand={(id) => {
            setExpandedId(id);
            modelActions.resetModelForm(id);
          }}
          renderCatalog={renderCatalog}
          onPickDiscoveredModel={(id, item) => {
            setExpandedId(id);
            modelActions.pickDiscoveredModel(id, item);
          }}
        />
      </section>
    </div>
  );
}
