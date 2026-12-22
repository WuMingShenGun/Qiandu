import { useEffect, useState } from 'react';
import {
  WEB_SEARCH_DEFAULTS,
  type WebSearchProviderRecord,
  type WebSearchPreset,
  type UpdateWebSearchRequest,
} from '@qiandu/shared';
import { retrievalClient } from '../lib/retrieval-client.ts';
import { useServiceRequest } from './retrieval-settings/useServiceRequest.ts';

function draft(preset: WebSearchPreset): UpdateWebSearchRequest {
  return {
    preset,
    ...WEB_SEARCH_DEFAULTS[preset],
    enabled: false,
    isDefault: false,
    enableFetch: false,
    httpMethod: 'POST',
  };
}
export function WebSearchSettingsPanel() {
  const [providers, setProviders] = useState<
    readonly WebSearchProviderRecord[]
  >([]);
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [form, setForm] = useState<UpdateWebSearchRequest>(draft('exa'));
  const [key, setKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { run, write, cancel, busy, writing, message, error, setMessage } =
    useServiceRequest();
  useEffect(() => {
    void run(
      (signal) => retrievalClient.searches(signal),
      (value) => {
        setProviders(value.providers);
        setLoaded(true);
      },
    );
  }, [run]);
  function select(provider?: WebSearchProviderRecord) {
    cancel();
    setSelected(provider?.id ?? null);
    setForm(provider ?? draft('exa'));
    setKey('');
    setClearKey(false);
    setConfirmDelete(false);
  }
  function change(patch: UpdateWebSearchRequest) {
    cancel();
    setConfirmDelete(false);
    setForm((previous) => ({ ...previous, ...patch }));
  }
  const saved = providers.find((provider) => provider.id === selected);
  function payload(): UpdateWebSearchRequest {
    return {
      preset: form.preset,
      displayName: form.displayName,
      baseUrl: form.baseUrl,
      httpMethod: form.httpMethod,
      authHeader: form.authHeader,
      authPrefix: form.authPrefix,
      enabled: form.enabled,
      isDefault: form.isDefault,
      enableFetch: form.enableFetch,
      ...(clearKey
        ? { apiKey: null }
        : key.trim()
          ? { apiKey: key.trim() }
          : {}),
    };
  }
  function refreshList() {
    void run(
      (signal) => retrievalClient.searches(signal),
      (value) => setProviders(value.providers),
      true,
    );
  }
  const save = () =>
    void write(
      () => retrievalClient.saveSearch(payload(), selected ?? undefined),
      (provider) => {
        setProviders((previous) => [
          provider,
          ...previous
            .filter((item) => item.id !== provider.id)
            .map((item) =>
              provider.isDefault && item.isDefault
                ? { ...item, isDefault: false }
                : item,
            ),
        ]);
        setSelected(provider.id);
        setForm(provider);
        setKey('');
        setClearKey(false);
        setConfirmDelete(false);
        setMessage('搜索源已保存。');
        refreshList();
      },
    );
  return (
    <section
      className="retrieval-settings"
      aria-labelledby="web-search-heading"
    >
      <h2 id="web-search-heading">联网搜索</h2>
      <p>
        将检索词发送到你选择的搜索源。公网服务需使用
        HTTPS。默认搜索源停用时使用其他已启用来源，测试会发送固定检索词「潜读」。
      </p>
      {!loaded && error && (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run(
              (signal) => retrievalClient.searches(signal),
              (value) => {
                setProviders(value.providers);
                setLoaded(true);
              },
            )
          }
        >
          重新加载搜索源
        </button>
      )}
      <div className="service-actions">
        {providers.map((provider) => (
          <button
            type="button"
            key={provider.id}
            aria-pressed={selected === provider.id}
            disabled={writing}
            onClick={() => select(provider)}
          >
            {provider.displayName}
            {provider.isDefault ? ' · 默认' : ''}
            {provider.enabled ? ' · 已启用' : ' · 已停用'}
          </button>
        ))}
        <button
          type="button"
          disabled={!loaded || writing}
          onClick={() => select()}
        >
          新增搜索源
        </button>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <fieldset disabled={!loaded || writing}>
          <label>
            预设
            <select
              value={form.preset}
              onChange={(event) => {
                const preset = event.target.value as WebSearchPreset;
                change(draft(preset));
                setKey('');
                setClearKey(true);
              }}
            >
              {Object.entries(WEB_SEARCH_DEFAULTS).map(([preset, value]) => (
                <option key={preset} value={preset}>
                  {value.displayName}
                </option>
              ))}
            </select>
          </label>
          <label>
            名称
            <input
              required
              value={form.displayName ?? ''}
              onChange={(event) => change({ displayName: event.target.value })}
            />
          </label>
          <label>
            服务地址
            <input
              required
              type="url"
              value={form.baseUrl ?? ''}
              onChange={(event) => change({ baseUrl: event.target.value })}
            />
          </label>
          <small>
            {form.preset === 'custom'
              ? '填写完整查询地址。JSON 响应需要 results 数组，每项包含 title、url、snippet。'
              : '填写服务根地址，系统会自动追加搜索路径。'}
          </small>
          {form.preset === 'custom' && (
            <>
              <label>
                请求方法
                <select
                  value={form.httpMethod}
                  onChange={(event) =>
                    change({
                      httpMethod: event.target.value === 'GET' ? 'GET' : 'POST',
                    })
                  }
                >
                  <option value="POST">POST JSON</option>
                  <option value="GET">GET 查询参数</option>
                </select>
              </label>
              <label>
                认证请求头
                <input
                  value={form.authHeader ?? ''}
                  onChange={(event) =>
                    change({ authHeader: event.target.value })
                  }
                />
              </label>
              <label>
                认证前缀
                <input
                  value={form.authPrefix ?? ''}
                  placeholder="例如 Bearer，留空则直接传密钥"
                  onChange={(event) =>
                    change({ authPrefix: event.target.value })
                  }
                />
              </label>
            </>
          )}
          <label>
            API 密钥
            <input
              type="password"
              autoComplete="new-password"
              value={key}
              placeholder={saved?.apiKeyMasked ?? '尚未配置，留空保留原密钥'}
              onChange={(event) => {
                cancel();
                setKey(event.target.value);
                setClearKey(false);
              }}
            />
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={clearKey}
              onChange={(event) => {
                cancel();
                setClearKey(event.target.checked);
                setKey('');
              }}
            />
            清除已存密钥
          </label>
          {form.preset === 'deepseek-search' && (
            <label className="check-row">
              <input
                type="checkbox"
                checked={!!form.enableFetch}
                onChange={(event) =>
                  change({ enableFetch: event.target.checked })
                }
              />
              由潜读服务器直接读取公开网页（最多三页，不跟随跳转，失败时保留搜索摘要）
            </label>
          )}
          <label className="check-row">
            <input
              type="checkbox"
              checked={!!form.enabled}
              onChange={(event) => change({ enabled: event.target.checked })}
            />
            启用此搜索源
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={!!form.isDefault}
              onChange={(event) => change({ isDefault: event.target.checked })}
            />
            设为默认搜索源
          </label>
          <div className="service-actions">
            <button type="submit" disabled={busy}>
              保存搜索源
            </button>
            <button
              type="button"
              disabled={busy || !selected}
              onClick={() => {
                if (selected)
                  void run(
                    (signal) => retrievalClient.testSearch(selected, signal),
                    (result) =>
                      setMessage(
                        `已存配置连接成功，返回 ${result.resultCount} 条结果。`,
                      ),
                  );
              }}
            >
              测试已存配置
            </button>
            <button
              type="button"
              disabled={busy || !selected}
              onClick={() => {
                if (!selected) return;
                if (!confirmDelete) {
                  setConfirmDelete(true);
                  return;
                }
                const deletedId = selected;
                void write(
                  () => retrievalClient.deleteSearch(deletedId),
                  () => {
                    setProviders((previous) =>
                      previous.filter((provider) => provider.id !== deletedId),
                    );
                    setSelected(null);
                    setForm(draft('exa'));
                    setKey('');
                    setClearKey(false);
                    setConfirmDelete(false);
                    setMessage('搜索源已删除。');
                    refreshList();
                  },
                );
              }}
            >
              {confirmDelete ? '确认删除搜索源' : '删除搜索源'}
            </button>
          </div>
        </fieldset>
      </form>
      {busy && <p role="status">正在处理…</p>}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
