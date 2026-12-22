import { Layers, Plus, Server } from 'lucide-react';
import type { FormEvent } from 'react';
import {
  HTTP_PROTOCOLS,
  type HttpProtocol,
  type HttpProviderPreset,
} from '@qiandu/shared';
import { PROTOCOL_LABELS } from './constants.ts';

export interface ProviderFormState {
  readonly editingProviderId: string | null;
  readonly displayName: string;
  readonly defaultProtocol: HttpProtocol;
  readonly baseUrl: string;
  readonly protocolUrls: Readonly<Record<HttpProtocol, string>>;
  readonly apiKey: string;
  readonly clearApiKey: boolean;
  readonly allowFallback: boolean;
  readonly maxConcurrency: string;
}

interface ProviderFormSectionProps {
  readonly submitLabel?: string;
  readonly presets: readonly HttpProviderPreset[];
  readonly form: ProviderFormState;
  readonly busy: boolean;
  readonly onApplyPreset: (preset: HttpProviderPreset) => void;
  readonly onCancelEdit: () => void;
  readonly onChangeField: <K extends keyof ProviderFormState>(
    key: K,
    value: ProviderFormState[K],
  ) => void;
  readonly onChangeProtocolUrl: (protocol: HttpProtocol, value: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export function ProviderFormSection({
  submitLabel,
  presets,
  form,
  busy,
  onApplyPreset,
  onCancelEdit,
  onChangeField,
  onChangeProtocolUrl,
  onSubmit,
}: ProviderFormSectionProps) {
  return (
    <>
      <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="flex items-center gap-2">
          <Layers
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h3 className="text-sm font-medium">
            内置接入点预设（可自由编辑与删除）
          </h3>
        </div>
        <div className="flex flex-wrap gap-2">
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => onApplyPreset(preset)}
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1 text-xs font-medium text-[var(--qiandu-ink)] transition hover:border-[var(--qiandu-accent)] hover:bg-[var(--qiandu-wash)]"
            >
              + {preset.displayName}
            </button>
          ))}
        </div>
      </section>

      <section className="space-y-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Server
              className="h-4 w-4 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
            <h3 className="text-sm font-medium">
              {form.editingProviderId
                ? `编辑接入点（${form.editingProviderId}）`
                : '新增 HTTP 模型接入点'}
            </h3>
          </div>

          <button
            type="button"
            onClick={onCancelEdit}
            className="text-xs text-[var(--qiandu-muted)] underline"
          >
            {form.editingProviderId ? '取消编辑' : '取消'}
          </button>
        </div>

        <form onSubmit={onSubmit} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-xs text-[var(--qiandu-muted)]">
                显示名称
              </span>
              <input
                type="text"
                value={form.displayName}
                onChange={(e) => onChangeField('displayName', e.target.value)}
                required
                placeholder="例如：OpenCode Go / DeepSeek"
                className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs text-[var(--qiandu-muted)]">
                默认协议
              </span>
              <select
                value={form.defaultProtocol}
                onChange={(e) =>
                  onChangeField(
                    'defaultProtocol',
                    e.target.value as HttpProtocol,
                  )
                }
                className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
              >
                {HTTP_PROTOCOLS.map((proto) => (
                  <option key={proto} value={proto}>
                    {PROTOCOL_LABELS[proto]}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1 sm:col-span-2">
              <span className="text-xs text-[var(--qiandu-muted)]">
                Base URL
              </span>
              <input
                type="url"
                value={form.baseUrl}
                onChange={(e) => onChangeField('baseUrl', e.target.value)}
                required
                placeholder="https://api.openai.com/v1"
                className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs text-[var(--qiandu-muted)]">
                API Key（仅加密保存，界面只显示尾 4 位；本地 Ollama 可留空）
              </span>
              <input
                type="password"
                value={form.apiKey}
                onChange={(e) => {
                  onChangeField('apiKey', e.target.value);
                  if (e.target.value.trim().length > 0) {
                    onChangeField('clearApiKey', false);
                  }
                }}
                autoComplete="off"
                placeholder={
                  form.editingProviderId ? '留空保持原有密钥不变' : 'sk-...'
                }
                className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
              />
              {form.editingProviderId && (
                <label className="mt-1 inline-flex items-center gap-1.5 text-[11px] text-[var(--qiandu-muted)]">
                  <input
                    type="checkbox"
                    checked={form.clearApiKey}
                    onChange={(e) => {
                      onChangeField('clearApiKey', e.target.checked);
                      if (e.target.checked) {
                        onChangeField('apiKey', '');
                      }
                    }}
                  />
                  清空已保存的 API Key
                </label>
              )}
            </label>

            <label className="block space-y-1">
              <span className="text-xs text-[var(--qiandu-muted)]">
                单接入点最大并发数
              </span>
              <input
                type="number"
                min={1}
                value={form.maxConcurrency}
                onChange={(e) =>
                  onChangeField('maxConcurrency', e.target.value)
                }
                className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
              />
            </label>
          </div>

          <details className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-2 text-xs">
            <summary className="cursor-pointer font-medium text-[var(--qiandu-muted)]">
              高级：按协议覆盖 Base URL（protocolBaseUrls，可选）
            </summary>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {HTTP_PROTOCOLS.map((proto) => (
                <label key={proto} className="block space-y-1">
                  <span className="text-[11px] text-[var(--qiandu-muted)]">
                    {PROTOCOL_LABELS[proto]}
                  </span>
                  <input
                    type="text"
                    value={form.protocolUrls[proto]}
                    onChange={(e) => onChangeProtocolUrl(proto, e.target.value)}
                    placeholder="/anthropic/v1 或完整 URL"
                    className="w-full rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1 font-mono text-[11px] outline-none focus:border-[var(--qiandu-accent)]"
                  />
                </label>
              ))}
            </div>
          </details>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2 text-xs text-[var(--qiandu-muted)]">
              <input
                type="checkbox"
                checked={form.allowFallback}
                onChange={(e) =>
                  onChangeField('allowFallback', e.target.checked)
                }
              />
              允许同逻辑模型故障时自动切换至其他已启用接入点（allowFallback）
            </label>

            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
            >
              {!submitLabel && (
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {submitLabel ??
                (form.editingProviderId ? '保存修改' : '保存接入点')}
            </button>
          </div>
        </form>
      </section>
    </>
  );
}
