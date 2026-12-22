import { Plus } from 'lucide-react';
import type { FormEvent } from 'react';
import { type AcpDriver, type AcpDriverPreset } from '@qiandu/shared';

export interface AcpFormState {
  readonly editingId: string | null;
  readonly driver: AcpDriver;
  readonly displayName: string;
  readonly command: string;
  readonly argsText: string;
  readonly authHome: string;
  readonly maxConcurrency: string;
  readonly allowFallback: boolean;
  readonly envRaw: string;
  readonly clearEnv: boolean;
}

interface AcpProviderFormProps {
  readonly submitLabel?: string;
  readonly presets: readonly AcpDriverPreset[];
  readonly form: AcpFormState;
  readonly busy: boolean;
  readonly onApplyPreset: (preset: AcpDriverPreset) => void;
  readonly onChangeField: <K extends keyof AcpFormState>(
    key: K,
    value: AcpFormState[K],
  ) => void;
  readonly onToggleClearEnv: (checked: boolean) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export function AcpProviderForm({
  submitLabel,
  presets,
  form,
  busy,
  onApplyPreset,
  onChangeField,
  onToggleClearEnv,
  onSubmit,
}: AcpProviderFormProps) {
  return (
    <>
      <div className="flex flex-wrap gap-1.5">
        {presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            disabled={busy}
            onClick={() => onApplyPreset(preset)}
            className="rounded-md border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-1 text-xs font-medium text-[var(--qiandu-ink)] hover:border-[var(--qiandu-accent)] disabled:opacity-50"
          >
            + {preset.displayName}
          </button>
        ))}
      </div>

      <form
        onSubmit={onSubmit}
        className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3"
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">名称</span>
            <input
              type="text"
              required
              value={form.displayName}
              onChange={(e) => onChangeField('displayName', e.target.value)}
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">
              最大并发（默认 4）
            </span>
            <input
              type="number"
              min={1}
              value={form.maxConcurrency}
              onChange={(e) => onChangeField('maxConcurrency', e.target.value)}
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">CLI 命令</span>
            <input
              type="text"
              required
              value={form.command}
              onChange={(e) => onChangeField('command', e.target.value)}
              placeholder="例如：agy"
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">
              启动参数（空格分隔）
            </span>
            <input
              type="text"
              value={form.argsText}
              onChange={(e) => onChangeField('argsText', e.target.value)}
              placeholder="acp --agent qiandu-chat"
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">
              凭据目录（留空隔离于 data/secrets/acp/）
            </span>
            <input
              type="text"
              value={form.authHome}
              onChange={(e) => onChangeField('authHome', e.target.value)}
              placeholder="可选：挂载的宿主机凭据目录"
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>
        </div>

        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            acp.env 进程隔离环境变量（加密落盘，保存后界面仅展示键名 chip；支持
            KEY= 删除继承变量）
          </span>
          <textarea
            rows={3}
            value={form.envRaw}
            onChange={(e) => {
              onChangeField('envRaw', e.target.value);
              onChangeField('clearEnv', false);
            }}
            placeholder={
              '# 示例（仅覆盖该 ACP 子进程）\nHTTP_PROXY=http://127.0.0.1:7890\nNO_PROXY=127.0.0.1,localhost'
            }
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
          />
        </label>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={form.allowFallback}
                onChange={(e) =>
                  onChangeField('allowFallback', e.target.checked)
                }
              />
              <span>允许同模型跨接入点兜底</span>
            </label>
            {form.editingId && (
              <label className="inline-flex items-center gap-1.5 text-[var(--qiandu-warn-text)]">
                <input
                  type="checkbox"
                  checked={form.clearEnv}
                  onChange={(e) => onToggleClearEnv(e.target.checked)}
                />
                <span>清空已保存的 acp.env</span>
              </label>
            )}
          </div>

          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] hover:opacity-90 disabled:opacity-50"
          >
            {!submitLabel && (
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {submitLabel ??
              (form.editingId ? '保存 ACP 配置' : '新增 ACP 接入点')}
          </button>
        </div>
      </form>
    </>
  );
}
