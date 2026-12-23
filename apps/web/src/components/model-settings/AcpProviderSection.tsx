import { ArrowUp, ArrowDown, Terminal } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import {
  DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY,
  type AcpDriverPreset,
  type AcpLoginStartResponse,
  type AcpProviderSummary,
  type AcpTestResponse,
  type ModelProviderSummary,
} from '@qiandu/shared';
import { acpClient } from '../../lib/acp-client.ts';
import { acpForm, saveAcpForm } from './provider-forms.ts';
import { AcpAccountPoolSection } from './AcpAccountPoolSection.tsx';
import { AcpProviderCard } from './AcpProviderCard.tsx';
import { AcpProviderForm, type AcpFormState } from './AcpProviderForm.tsx';
import { AcpSingleProviderGuidance } from './AcpSingleProviderGuidance.tsx';
import { ManageModelsButton } from './ManageModelsButton.tsx';

interface AcpProviderSectionProps {
  readonly formVersion: number;
  readonly ordered: readonly ModelProviderSummary[];
  readonly expandedId: string | null;
  readonly onExpand: (id: string | null) => void;
  readonly renderHttp: (
    provider: ModelProviderSummary,
    index: number,
  ) => React.ReactNode;
  readonly renderCatalog: (provider: ModelProviderSummary) => React.ReactNode;
  readonly modelCountByProvider?: Readonly<Record<string, number>>;
  readonly onMove: (index: number, delta: -1 | 1) => void;
  readonly showForm: boolean;
  readonly onEdit: () => void;
  readonly onClose: () => void;
  readonly reloadTick: number;
  readonly busy: boolean;
  readonly onBusyChange: (action: string | null) => void;
  readonly onNotice: (message: string | null) => void;
  readonly onError: (message: string | null) => void;
  readonly onCatalogChanged: () => void;
  readonly onAcpProvidersChange?: (
    providers: readonly AcpProviderSummary[],
  ) => void;
}

function createInitialForm(): AcpFormState {
  return {
    editingId: null,
    driver: 'agy',
    displayName: 'Antigravity CLI (agy)',
    command: 'agy',
    argsText: 'acp --agent qiandu-chat',
    authHome: '',
    maxConcurrency: String(DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY),
    allowFallback: false,
    envRaw: '',
    clearEnv: false,
  };
}

export function AcpProviderSection({
  formVersion,
  renderHttp,
  ordered,
  expandedId,
  onExpand,
  renderCatalog,
  modelCountByProvider = {},
  onMove,
  showForm,
  onEdit,
  onClose,
  reloadTick,
  busy,
  onBusyChange,
  onNotice,
  onError,
  onCatalogChanged,
  onAcpProvidersChange,
}: AcpProviderSectionProps) {
  const [presets, setPresets] = useState<readonly AcpDriverPreset[]>([]);
  const [providers, setProviders] = useState<readonly AcpProviderSummary[]>([]);
  const [formState, setFormState] = useState<{
    version: number;
    form: AcpFormState;
  }>(() => ({ version: formVersion, form: createInitialForm() }));
  const form =
    formState.version === formVersion ? formState.form : createInitialForm();
  const setForm: React.Dispatch<React.SetStateAction<AcpFormState>> = (
    action,
  ) => {
    setFormState((previous) => {
      const current =
        previous.version === formVersion ? previous.form : createInitialForm();
      return {
        version: formVersion,
        form: typeof action === 'function' ? action(current) : action,
      };
    });
  };
  const [loginSessions, setLoginSessions] = useState<
    Record<string, AcpLoginStartResponse>
  >({});
  const [callbackInputs, setCallbackInputs] = useState<Record<string, string>>(
    {},
  );
  const [verifyPaths, setVerifyPaths] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<
    Record<string, AcpTestResponse>
  >({});
  const [localReload, setLocalReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      acpClient.listPresets(controller.signal),
      acpClient.listProviders(controller.signal),
    ]).then(
      ([presetsRes, providersRes]) => {
        if (controller.signal.aborted) {
          return;
        }
        setPresets(presetsRes.presets);
        setProviders(providersRes.providers);
        onAcpProvidersChange?.(providersRes.providers);
      },
      (err: unknown) => {
        if (!controller.signal.aborted) {
          onError(err instanceof Error ? err.message : '加载 ACP 接入点失败。');
        }
      },
    );
    return () => controller.abort();
  }, [reloadTick, localReload, onError, onAcpProvidersChange]);

  const reloadAcp = () => {
    setLocalReload((n) => n + 1);
    onCatalogChanged();
  };

  const applyPreset = (preset: AcpDriverPreset) => {
    setForm(acpForm(preset));
    onError(null);
    onNotice(`已填充 ACP 驱动预设「${preset.displayName}」。`);
  };

  const startEdit = (provider: AcpProviderSummary) => {
    onEdit();
    setForm(acpForm(provider));
    onError(null);
    onNotice(null);
  };

  const runAction = async (
    key: string,
    fn: () => Promise<void>,
    fallbackError: string,
  ) => {
    onBusyChange(key);
    onError(null);
    onNotice(null);
    try {
      await fn();
    } catch (err) {
      onError(err instanceof Error ? err.message : fallbackError);
    } finally {
      onBusyChange(null);
    }
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await runAction(
      'acp-save',
      async () => {
        await saveAcpForm(form);
        if (form.editingId) {
          onNotice(
            `已更新 ACP 接入点「${form.displayName.trim()}」（若 acp.env 变更已触发平滑重启）。`,
          );
        } else {
          onNotice(`已新增 ACP 接入点「${form.displayName.trim()}」。`);
        }
        setForm(createInitialForm());
        onClose();
        reloadAcp();
      },
      '保存 ACP 接入点失败。',
    );
  };

  return (
    <>
      {showForm && (
        <section className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Terminal
                className="h-4 w-4 text-[var(--qiandu-accent)]"
                aria-hidden="true"
              />
              <div>
                <h3 className="text-sm font-medium">
                  ACP 本地子进程托管接入点（{providers.length}）
                </h3>
                <p className="text-xs text-[var(--qiandu-muted)]">
                  仅支持 Antigravity CLI（agy）；纯聊天零工具隔离（qiandu-chat ·
                  -32601）、惰性启动、15 分钟空闲回收与默认并发 4。
                </p>
              </div>
            </div>
            {
              <button
                type="button"
                onClick={() => {
                  setForm(createInitialForm());
                  onClose();
                }}
                className="text-xs text-[var(--qiandu-muted)] underline"
              >
                取消编辑
              </button>
            }
          </div>

          {form.editingId === null && providers.length > 0 ? (
            <AcpSingleProviderGuidance
              providerName={providers[0]?.displayName}
              onDismiss={() => {
                setForm(createInitialForm());
                onClose();
              }}
            />
          ) : (
            <AcpProviderForm
              presets={presets}
              form={form}
              busy={busy}
              onApplyPreset={applyPreset}
              onChangeField={(key, value) =>
                setForm((prev) => ({ ...prev, [key]: value }))
              }
              onToggleClearEnv={(checked) =>
                setForm((prev) => ({
                  ...prev,
                  clearEnv: checked,
                  envRaw: checked ? '' : prev.envRaw,
                }))
              }
              onSubmit={(e) => void handleSave(e)}
            />
          )}
        </section>
      )}
      {ordered.map((summary, index) => {
        if (summary.kind === 'http') return renderHttp(summary, index);
        const provider = providers.find((item) => item.id === summary.id);
        if (!provider) return null;
        return (
          <AcpProviderCard
            controls={
              <>
                <button
                  type="button"
                  disabled={busy || index === 0}
                  aria-label={`上移接入点 ${provider.displayName}`}
                  onClick={() => onMove(index, -1)}
                >
                  <ArrowUp size={16} />
                </button>
                <button
                  type="button"
                  disabled={busy || index === ordered.length - 1}
                  aria-label={`下移接入点 ${provider.displayName}`}
                  onClick={() => onMove(index, 1)}
                >
                  <ArrowDown size={16} />
                </button>
              </>
            }
            catalog={
              <>
                <ManageModelsButton
                  providerName={provider.displayName}
                  modelCount={modelCountByProvider[provider.id] ?? 0}
                  expanded={expandedId === provider.id}
                  disabled={busy}
                  onToggle={() =>
                    onExpand(expandedId === provider.id ? null : provider.id)
                  }
                />
                {expandedId === provider.id && renderCatalog(summary)}
              </>
            }
            accountPool={
              <AcpAccountPoolSection
                provider={provider}
                busy={busy}
                reloadToken={reloadTick + localReload}
                onBusyChange={onBusyChange}
                onNotice={onNotice}
                onError={onError}
                onReloadProvider={reloadAcp}
              />
            }
            key={provider.id}
            provider={provider}
            busy={busy}
            activeLogin={loginSessions[provider.id]}
            callbackInput={callbackInputs[provider.id] ?? ''}
            verifyPath={verifyPaths[provider.id] ?? ''}
            testResult={testResults[provider.id]}
            onChangeCallbackInput={(val) =>
              setCallbackInputs((prev) => ({ ...prev, [provider.id]: val }))
            }
            onChangeVerifyPath={(val) =>
              setVerifyPaths((prev) => ({ ...prev, [provider.id]: val }))
            }
            onStartLogin={() =>
              void runAction(
                `acp-login:${provider.id}`,
                async () => {
                  const res = await acpClient.startLogin(provider.id);
                  setLoginSessions((prev) => ({
                    ...prev,
                    [provider.id]: res,
                  }));
                  onNotice(res.message);
                  reloadAcp();
                },
                '启动 OAuth 登录失败。',
              )
            }
            onCompleteLogin={() =>
              void runAction(
                `acp-complete:${provider.id}`,
                async () => {
                  const raw = (callbackInputs[provider.id] ?? '').trim();
                  const isUrl = /^https?:\/\//i.test(raw);
                  const res = await acpClient.completeLogin(provider.id, {
                    sessionId: loginSessions[provider.id]?.sessionId,
                    ...(isUrl ? { callbackUrl: raw } : { code: raw }),
                  });
                  if (res.ok) {
                    setLoginSessions((prev) => {
                      const next = { ...prev };
                      delete next[provider.id];
                      return next;
                    });
                    setCallbackInputs((prev) => ({
                      ...prev,
                      [provider.id]: '',
                    }));
                    onNotice(res.message);
                  } else {
                    onError(res.message);
                  }
                  reloadAcp();
                },
                '提交登录回调失败。',
              )
            }
            onVerifyExisting={() =>
              void runAction(
                `acp-verify:${provider.id}`,
                async () => {
                  const customPath = verifyPaths[provider.id]?.trim();
                  const res = await acpClient.verifyExisting(
                    provider.id,
                    customPath ? { authHome: customPath } : {},
                  );
                  if (res.ok) {
                    onNotice(
                      `凭据校验通过（${res.latencyMs}ms）：${res.message}`,
                    );
                  } else {
                    onError(`凭据校验未通过：${res.message}`);
                  }
                  reloadAcp();
                },
                '校验已有凭据失败。',
              )
            }
            onLogout={() =>
              void runAction(
                `acp-logout:${provider.id}`,
                async () => {
                  const res = await acpClient.logout(provider.id);
                  setLoginSessions((prev) => {
                    const next = { ...prev };
                    delete next[provider.id];
                    return next;
                  });
                  onNotice(res.message);
                  reloadAcp();
                },
                '退出登录失败。',
              )
            }
            onTest={() =>
              void runAction(
                `acp-test:${provider.id}`,
                async () => {
                  const res = await acpClient.testProvider(provider.id);
                  setTestResults((prev) => ({ ...prev, [provider.id]: res }));
                  reloadAcp();
                },
                'ACP 连通性测试失败。',
              )
            }
            onRefreshModels={() =>
              void runAction(
                `acp-refresh:${provider.id}`,
                async () => {
                  const res = await acpClient.refreshModels(provider.id);
                  onNotice(
                    `已同步 ${res.syncedCatalogModels.length} 个 ACP 模型至目录（${res.configOptionsSupported ? 'configOptions 解耦' : '变体折叠'}）。`,
                  );
                  reloadAcp();
                },
                '刷新 ACP 模型失败。',
              )
            }
            onEdit={() => startEdit(provider)}
            onToggle={() =>
              void runAction(
                `acp-toggle:${provider.id}`,
                async () => {
                  await acpClient.updateProvider(provider.id, {
                    enabled: !provider.enabled,
                  });
                  reloadAcp();
                },
                '切换 ACP 状态失败。',
              )
            }
            onDelete={() =>
              void runAction(
                `acp-del:${provider.id}`,
                async () => {
                  await acpClient.deleteProvider(provider.id);
                  onNotice(`已删除 ACP 接入点「${provider.displayName}」。`);
                  reloadAcp();
                },
                '删除 ACP 接入点失败。',
              )
            }
          />
        );
      })}
    </>
  );
}
