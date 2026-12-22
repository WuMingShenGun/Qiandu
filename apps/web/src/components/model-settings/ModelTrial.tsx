import { AlertCircle, ArrowLeftRight } from 'lucide-react';
import { useState } from 'react';
import type { ModelCatalogEntry, ModelInvokeResponse } from '@qiandu/shared';
import { modelsClient } from '../../lib/models-client.ts';
import { isSwitchableModelUnavailableError } from './constants.ts';

interface ModelUnavailableBannerProps {
  readonly error: unknown;
  readonly alternativeModels: readonly ModelCatalogEntry[];
  readonly onSwitchModel: (modelCatalogId: string) => void;
}

export function ModelUnavailableBanner({
  error,
  alternativeModels,
  onSwitchModel,
}: ModelUnavailableBannerProps) {
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const canSwitch = isSwitchableModelUnavailableError(error);
  const message =
    error instanceof Error ? error.message : '模型调用失败，当前模型不可用。';

  return (
    <div
      role="alert"
      className="space-y-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-xs text-[var(--qiandu-warn-text)]"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-2">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{message}</span>
        </div>

        {canSwitch && (
          <button
            type="button"
            onClick={() => setSwitcherOpen((open) => !open)}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--qiandu-accent)] px-2.5 py-1 text-[11px] font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
            换一个模型
          </button>
        )}
      </div>

      {canSwitch && switcherOpen && (
        <div className="space-y-1.5 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-surface)] p-2.5">
          {alternativeModels.length > 0 ? (
            <>
              <p className="text-[11px] text-[var(--qiandu-muted)]">
                选择其他已启用的模型重新发起调用（系统不会静默替换逻辑模型）：
              </p>
              <div className="flex flex-wrap gap-1.5">
                {alternativeModels.map((candidate) => (
                  <button
                    key={candidate.id}
                    type="button"
                    onClick={() => {
                      onSwitchModel(candidate.id);
                      setSwitcherOpen(false);
                    }}
                    className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1 font-mono text-[11px] text-[var(--qiandu-ink)] hover:border-[var(--qiandu-accent)]"
                  >
                    {candidate.displayName} ({candidate.id})
                  </button>
                ))}
              </div>
            </>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--qiandu-muted)]">
              <span>
                暂无其他已启用的模型，请在「已添加的模型」中启用或添加模型。
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ModelTrial({
  model,
  available,
  busy,
}: {
  model: ModelCatalogEntry;
  available: readonly ModelCatalogEntry[];
  busy: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [prompt, setPrompt] = useState('ping');
  const [lastTarget, setLastTarget] = useState(model.id);
  const [invokeError, setInvokeError] = useState<unknown>(null);
  const [invokeResult, setInvokeResult] = useState<ModelInvokeResponse | null>(
    null,
  );

  async function invoke(targetModel: string) {
    setPending(true);
    setLastTarget(targetModel);
    setInvokeError(null);
    setInvokeResult(null);
    try {
      const requestId =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `invoke-${Date.now()}`;
      const res = await modelsClient.invokeModel({
        requestId,
        model: targetModel,
        taskType: 'chat',
        messages: [{ role: 'user', content: prompt.trim() }],
        maxOutputTokens: 128,
      });
      setInvokeResult(res);
    } catch (error) {
      setInvokeError(error);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={
            busy ||
            pending ||
            !prompt.trim() ||
            !available.some((entry) => entry.id === model.id)
          }
          onClick={() => void invoke(model.id)}
          className="rounded-md border border-[var(--qiandu-border)] px-2 py-1 hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
        >
          {pending ? '调用中…' : '试调用'}
        </button>
        <input
          aria-label={`${model.displayName} 测试消息`}
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          className="min-w-0 rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2 py-1"
        />
      </div>
      {invokeError !== null && (
        <ModelUnavailableBanner
          error={invokeError}
          alternativeModels={available.filter(
            (entry) => entry.id !== lastTarget,
          )}
          onSwitchModel={(id) => void invoke(id)}
        />
      )}

      {invokeResult && (
        <div className="space-y-1 rounded-lg border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] p-3 text-xs text-[var(--qiandu-ok-text)]">
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
            <span>
              {invokeResult.execution.providerName} ·{' '}
              {invokeResult.execution.modelId} ·{' '}
              {invokeResult.execution.protocol ??
                invokeResult.execution.providerKind ??
                'acp'}
              {invokeResult.execution.fallbackUsed ? ' (fallback)' : ''}
            </span>
            <span>
              {invokeResult.latencyMs}ms · in {invokeResult.usage.inputTokens} /
              out {invokeResult.usage.outputTokens}
            </span>
          </div>
          <p className="whitespace-pre-wrap text-[var(--qiandu-ink)]">
            {invokeResult.text}
          </p>
        </div>
      )}
    </div>
  );
}
