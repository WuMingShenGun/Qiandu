import { useEffect, useState } from 'react';
import {
  isLoopbackEndpoint,
  ZHIPU_EMBEDDING,
  type EmbeddingSettingsRecord,
  type EmbeddingIndexStatusRecord,
  type UpdateEmbeddingSettingsRequest,
} from '@qiandu/shared';
import { retrievalClient } from '../lib/retrieval-client.ts';
import { useServiceRequest } from './retrieval-settings/useServiceRequest.ts';

const statusLabels = {
  idle: '尚未建立向量索引',
  running: '正在建立索引',
  completed: '索引已就绪',
  failed: '重建失败，检索自动使用本地全文搜索',
};
export function EmbeddingSettingsPanel() {
  const [saved, setSaved] = useState<EmbeddingSettingsRecord | null>(null);
  const [form, setForm] = useState<UpdateEmbeddingSettingsRequest>({
    preset: 'zhipu-embedding-3',
    ...ZHIPU_EMBEDDING,
    enabled: false,
  });
  const [key, setKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [status, setStatus] = useState<EmbeddingIndexStatusRecord | null>(null);
  const [refresh, setRefresh] = useState(0);
  const { run, write, cancel, busy, writing, message, error, setMessage } =
    useServiceRequest();
  useEffect(() => {
    void run(
      (signal) => retrievalClient.embedding(signal),
      (value) => {
        setSaved(value);
        setForm(value);
      },
    );
  }, [run]);
  useEffect(() => {
    const controller = new AbortController();
    let sequence = 0;
    const load = () => {
      const request = ++sequence;
      void retrievalClient.status(controller.signal).then(
        (value) => {
          if (!controller.signal.aborted && sequence === request)
            setStatus(value);
        },
        () => undefined,
      );
    };
    load();
    const timer = setInterval(load, 1500);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [refresh]);
  function change(patch: UpdateEmbeddingSettingsRequest) {
    cancel();
    setForm((previous) => ({ ...previous, ...patch }));
  }
  function apply(value: EmbeddingSettingsRecord) {
    setSaved(value);
    setForm(value);
    setKey('');
    setClearKey(false);
    setRefresh((previous) => previous + 1);
    setMessage('向量配置已保存。');
  }
  const payload = {
    enabled: form.enabled,
    preset: form.preset,
    baseUrl: form.baseUrl,
    modelId: form.modelId,
    dimensions: form.dimensions,
    isLocal: form.isLocal,
    ...(clearKey ? { apiKey: null } : key.trim() ? { apiKey: key.trim() } : {}),
  };
  const custom = form.preset === 'custom';
  return (
    <section className="retrieval-settings" aria-labelledby="embedding-heading">
      <h2 id="embedding-heading">向量语义检索</h2>
      <p>
        在本机 SQLite
        中保存向量，结合全文搜索召回原文和笔记。云端仅处理已授权的原文，AI
        笔记检索另受全局笔记读取开关控制。
      </p>
      {!saved && error && (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void run(
              (signal) => retrievalClient.embedding(signal),
              (value) => {
                setSaved(value);
                setForm(value);
              },
            )
          }
        >
          重新加载配置
        </button>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void write(() => retrievalClient.updateEmbedding(payload), apply);
        }}
      >
        <fieldset disabled={!saved || writing}>
          <label>
            预设
            <select
              value={form.preset}
              onChange={(event) => {
                const preset =
                  event.target.value === 'custom'
                    ? 'custom'
                    : 'zhipu-embedding-3';
                change({
                  preset,
                  ...(preset === 'custom'
                    ? {
                        baseUrl: 'http://localhost:11434/v1',
                        modelId: '',
                        dimensions: 1024,
                        isLocal: true,
                      }
                    : ZHIPU_EMBEDDING),
                });
                setKey('');
                setClearKey(true);
              }}
            >
              <option value="zhipu-embedding-3">智谱 embedding-3</option>
              <option value="custom">自定义 OpenAI-compatible</option>
            </select>
          </label>
          <label>
            服务地址
            <input
              required
              type="url"
              value={form.baseUrl ?? ''}
              readOnly={!custom}
              onChange={(event) =>
                change({
                  baseUrl: event.target.value,
                  isLocal: isLoopbackEndpoint(event.target.value),
                })
              }
            />
          </label>
          <label>
            模型 ID
            <input
              required
              value={form.modelId ?? ''}
              readOnly={!custom}
              onChange={(event) => change({ modelId: event.target.value })}
            />
          </label>
          <label>
            向量维度
            <input
              required
              type="number"
              min={64}
              max={8192}
              step={1}
              value={form.dimensions ?? 1024}
              onChange={(event) =>
                change({ dimensions: Number(event.target.value) })
              }
            />
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={!!form.isLocal}
              disabled={!custom}
              onChange={(event) => change({ isLocal: event.target.checked })}
            />
            本地或私有服务
          </label>
          <small>
            仅对信任的回环地址或私网 IP
            勾选。服务器确认连接后才允许处理未授权原文，其他地址按云端处理并要求
            HTTPS。
          </small>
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
          <label className="check-row">
            <input
              type="checkbox"
              checked={!!form.enabled}
              onChange={(event) => change({ enabled: event.target.checked })}
            />
            启用向量检索
          </label>
          <div className="service-actions">
            <button type="submit" disabled={busy}>
              保存配置
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void run(
                  (signal) => retrievalClient.testEmbedding(payload, signal),
                  (value) =>
                    setMessage(
                      `连接成功，实际向量维度为 ${value.dimensions}。`,
                    ),
                )
              }
            >
              测试连接
            </button>
            <button
              type="button"
              disabled={
                busy ||
                !saved?.enabled ||
                !status?.canReindex ||
                status.status === 'running'
              }
              onClick={() =>
                void write(
                  () => retrievalClient.reindex(),
                  (result) => {
                    setStatus(result);
                    setRefresh((previous) => previous + 1);
                    setMessage(
                      result.status === 'running'
                        ? '已开始增量重建，期间使用本地全文搜索。'
                        : '当前运行策略未接受重建请求，索引状态与计数已重置。',
                    );
                  },
                )
              }
            >
              重建索引
            </button>
          </div>
        </fieldset>
      </form>
      {busy && <p role="status">正在处理…</p>}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
      {status && (
        <div className="index-status">
          <strong>{statusLabels[status.status]}</strong>
          <p>
            原文 {status.indexedChunks} / {status.totalChunks} 块 · 笔记{' '}
            {status.indexedNotes} / {status.totalNotes} 条
          </p>
          {status.status === 'running' && (
            <progress
              value={status.indexedChunks + status.indexedNotes}
              max={Math.max(1, status.totalChunks + status.totalNotes)}
            />
          )}{' '}
          {status.lastError && <p role="alert">{status.lastError}</p>}
        </div>
      )}
    </section>
  );
}
