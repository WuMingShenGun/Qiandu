import { AlertTriangle } from 'lucide-react';
import { useState } from 'react';
import type { ModelCatalogEntry, ProtocolProbeResponse } from '@qiandu/shared';
import { modelsClient } from '../../lib/models-client.ts';
import { PROTOCOL_LABELS } from './constants.ts';

export function ModelProbe({
  model,
  busy,
}: {
  model: ModelCatalogEntry;
  busy: boolean;
}) {
  const [probeResult, setProbeResult] = useState<ProtocolProbeResponse | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function probe() {
    setPending(true);
    setError('');
    setProbeResult(null);
    try {
      setProbeResult(
        await modelsClient.probeModel({
          providerId: model.providerId,
          modelId: model.modelId,
        }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '协议探测失败。');
    } finally {
      setPending(false);
    }
  }
  return (
    <div>
      <button
        type="button"
        disabled={pending || busy}
        onClick={() => void probe()}
        className="rounded-md border border-[var(--qiandu-border)] px-2 py-1 hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
      >
        {pending ? '探测中…' : '探测协议'}
      </button>
      {error && <p role="alert">{error}</p>}
      {probeResult && (
        <div className="space-y-2 pt-1">
          {probeResult.possibleTranslationGateway && probeResult.warning && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-2.5 text-xs text-[var(--qiandu-warn-text)]"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0"
                aria-hidden="true"
              />
              <span>{probeResult.warning}</span>
            </div>
          )}

          <ul className="grid gap-2 sm:grid-cols-2">
            {probeResult.results.map((item) => (
              <li
                key={item.protocol}
                className="flex flex-col justify-between gap-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-2.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">
                    {PROTOCOL_LABELS[item.protocol]}
                  </span>
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                      item.ok
                        ? 'bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]'
                        : 'bg-[var(--qiandu-danger-bg)] text-[var(--qiandu-danger-text)]'
                    }`}
                  >
                    {item.ok
                      ? `OK · ${item.latencyMs}ms`
                      : `FAIL · ${item.latencyMs}ms`}
                  </span>
                </div>
                {item.errorMessage && (
                  <p className="font-mono text-[11px] text-[var(--qiandu-muted)]">
                    {item.errorMessage}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
