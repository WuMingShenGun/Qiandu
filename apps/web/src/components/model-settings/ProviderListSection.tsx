import { useState } from 'react';
import { ArrowDown, ArrowUp, KeyRound, Loader2, Trash2 } from 'lucide-react';
import type { ModelProviderSummary, UpstreamModelInfo } from '@qiandu/shared';
import { ManageModelsButton } from './ManageModelsButton.tsx';

export interface ProviderTestResultBanner {
  readonly ok: boolean;
  readonly message: string;
  readonly latencyMs: number;
}

interface ProviderListSectionProps {
  readonly acpList: (
    renderHttp: (
      provider: ModelProviderSummary,
      index: number,
    ) => React.ReactNode,
  ) => React.ReactNode;
  readonly expandedId: string | null;
  readonly onExpand: (id: string | null) => void;
  readonly renderCatalog: (provider: ModelProviderSummary) => React.ReactNode;
  readonly modelCountByProvider?: Readonly<Record<string, number>>;
  readonly providers: readonly ModelProviderSummary[];
  readonly loading: boolean;
  readonly busy: boolean;
  readonly testResults: Readonly<Record<string, ProviderTestResultBanner>>;
  readonly upstreamModelsByProvider: Readonly<
    Record<string, readonly UpstreamModelInfo[]>
  >;
  readonly onMoveProvider: (index: number, delta: -1 | 1) => void;
  readonly onTestProvider: (provider: ModelProviderSummary) => void;
  readonly onSyncCapabilities: (provider: ModelProviderSummary) => void;
  readonly onEditProvider: (provider: ModelProviderSummary) => void;
  readonly onToggleProvider: (provider: ModelProviderSummary) => void;
  readonly onDeleteProvider: (provider: ModelProviderSummary) => void;
  readonly onPickDiscoveredModel: (
    providerId: string,
    item: UpstreamModelInfo,
  ) => void;
}

export function ProviderListSection({
  acpList,
  expandedId,
  onExpand,
  renderCatalog,
  modelCountByProvider = {},
  providers,
  loading,
  busy,
  testResults,
  upstreamModelsByProvider,
  onMoveProvider,
  onTestProvider,
  onSyncCapabilities,
  onEditProvider,
  onToggleProvider,
  onDeleteProvider,
  onPickDiscoveredModel,
}: ProviderListSectionProps) {
  return (
    <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">
          已配置的模型接入点（{providers.length}）
        </h3>
        <span className="text-[11px] text-[var(--qiandu-muted)]">
          同逻辑模型调用与故障兜底按此处接入点优先级顺序执行
        </span>
      </div>

      {loading && !providers.length ? (
        <div className="flex items-center gap-2 text-xs text-[var(--qiandu-muted)]">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          <span>正在加载接入点…</span>
        </div>
      ) : (
        providers.length === 0 && (
          <p className="text-xs text-[var(--qiandu-muted)]">
            尚未配置模型接入点。
          </p>
        )
      )}
      <ul className="space-y-2">
        {acpList((provider, index) => {
          const testRes = testResults[provider.id];
          const discovered = upstreamModelsByProvider[provider.id];
          return (
            <li
              key={provider.id}
              className="space-y-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-2.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-[var(--qiandu-ink)]">
                      {provider.displayName}
                    </span>
                    <span className="rounded bg-[var(--qiandu-paper)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--qiandu-muted)]">
                      HTTP · {provider.defaultProtocol}
                    </span>
                    <span className="inline-flex items-center gap-1 rounded bg-[var(--qiandu-paper)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--qiandu-muted)]">
                      <KeyRound className="h-3 w-3" aria-hidden="true" />
                      {provider.hasApiKey
                        ? (provider.apiKeyMasked ?? '****')
                        : '无密钥'}
                    </span>
                    {provider.allowFallback && (
                      <span className="rounded bg-[var(--qiandu-ok-bg)] px-1.5 py-0.5 text-[10px] text-[var(--qiandu-ok-text)]">
                        允许同模型兜底
                      </span>
                    )}
                  </div>
                  <p className="font-mono text-[11px] text-[var(--qiandu-muted)]">
                    {provider.baseUrl} · 并发上限 {provider.maxConcurrency}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onMoveProvider(index, -1)}
                    disabled={index === 0 || busy}
                    aria-label={`上移接入点 ${provider.displayName}`}
                    className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-1 hover:bg-[var(--qiandu-wash)] disabled:opacity-40"
                  >
                    <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onMoveProvider(index, 1)}
                    disabled={index === providers.length - 1 || busy}
                    aria-label={`下移接入点 ${provider.displayName}`}
                    className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-1 hover:bg-[var(--qiandu-wash)] disabled:opacity-40"
                  >
                    <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onTestProvider(provider)}
                    disabled={busy}
                    className="rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
                  >
                    测试连接
                  </button>
                  <button
                    type="button"
                    onClick={() => onSyncCapabilities(provider)}
                    disabled={busy}
                    className="rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
                  >
                    拉取并同步能力
                  </button>
                  <button
                    type="button"
                    onClick={() => onEditProvider(provider)}
                    disabled={busy}
                    className="rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[11px] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    onClick={() => onToggleProvider(provider)}
                    disabled={busy}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium disabled:opacity-50 ${
                      provider.enabled
                        ? 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]'
                        : 'border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] text-[var(--qiandu-muted)]'
                    }`}
                  >
                    {provider.enabled ? '已启用' : '已停用'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteProvider(provider)}
                    disabled={busy}
                    aria-label={`删除接入点 ${provider.displayName}`}
                    className="inline-flex items-center rounded-md border border-[var(--qiandu-border)] px-2 py-1 text-[var(--qiandu-danger-text)] hover:bg-[var(--qiandu-danger-bg)] disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {testRes && (
                <p
                  className={`rounded-md px-2.5 py-1 text-[11px] ${
                    testRes.ok
                      ? 'bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]'
                      : 'bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]'
                  }`}
                >
                  {testRes.ok ? '连通成功' : '连通失败'}（{testRes.latencyMs}
                  ms）：
                  {testRes.message}
                </p>
              )}

              {discovered && discovered.length > 0 && (
                <DiscoveredModels
                  models={discovered}
                  providerName={provider.displayName}
                  busy={busy}
                  onPick={(item) => onPickDiscoveredModel(provider.id, item)}
                />
              )}
              <ManageModelsButton
                providerName={provider.displayName}
                modelCount={modelCountByProvider[provider.id] ?? 0}
                expanded={expandedId === provider.id}
                disabled={busy}
                onToggle={() =>
                  onExpand(expandedId === provider.id ? null : provider.id)
                }
              />
              {expandedId === provider.id && renderCatalog(provider)}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function DiscoveredModels({
  models,
  providerName,
  busy,
  onPick,
}: {
  models: readonly UpstreamModelInfo[];
  providerName: string;
  busy: boolean;
  onPick: (item: UpstreamModelInfo) => void;
}) {
  const [query, setQuery] = useState('');
  const keywords = query.toLowerCase().trim().split(/\s+/);
  const matches = models.filter(({ id, displayName }) => {
    const label = (id + ' ' + displayName).toLowerCase();
    return keywords.every((keyword) => label.includes(keyword));
  });
  return (
    <div className="space-y-1 pt-1">
      <div className="flex items-center gap-2">
        <input
          type="search"
          aria-label={`筛选 ${providerName} 的模型`}
          placeholder="按模型 ID 或名称筛选"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="min-w-0 flex-1 rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1 text-xs focus:border-[var(--qiandu-accent)]"
        />
        <span role="status" className="text-xs tabular-nums">
          {matches.length} / {models.length}
        </span>
        {query && (
          <button
            type="button"
            className="text-xs text-[var(--qiandu-accent)]"
            onClick={() => setQuery('')}
          >
            清空
          </button>
        )}
      </div>
      {matches.length === 0 && <p className="text-xs">没有匹配的模型</p>}
      <div className="flex max-h-56 flex-wrap gap-1 overflow-y-auto pt-1">
        {matches.map((item) => (
          <button
            key={item.id}
            type="button"
            disabled={busy || item.protocol === null}
            onClick={() => onPick(item)}
            className="rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-0.5 break-all font-mono text-[10px] hover:border-[var(--qiandu-accent)]"
          >
            {item.protocol === null
              ? item.id + '（暂不支持该协议）'
              : '+ ' + item.id}
          </button>
        ))}
      </div>
    </div>
  );
}
