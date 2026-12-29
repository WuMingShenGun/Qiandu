import { ChevronDown, ChevronUp, Trash2 } from 'lucide-react';
import { useState } from 'react';
import {
  DEFAULT_MINERU_BASE_URL,
  MAX_MINERU_BATCH_SIZE,
  MAX_OCR_POLL_INTERVAL_MS,
  MAX_OCR_TIMEOUT_MS,
  MINERU_API_KEY_URL,
  MIN_MINERU_BATCH_SIZE,
  MIN_OCR_POLL_INTERVAL_MS,
  MIN_OCR_TIMEOUT_MS,
  type OcrSettingsView,
} from '@qiandu/shared';

const INPUT_CLASS =
  'w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]';

const SELECT_CLASS =
  'w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]';

type MinerUModelPreset = 'vlm' | 'pipeline' | 'custom';

function resolvePreset(modelVersion: string): MinerUModelPreset {
  const trimmed = modelVersion.trim();
  if (trimmed === 'vlm') return 'vlm';
  if (trimmed === 'pipeline') return 'pipeline';
  return 'custom';
}

interface MinerUConfigFieldsProps {
  readonly saved: OcrSettingsView | null;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly modelVersion: string;
  readonly batchSize: string;
  readonly timeoutSec: string;
  readonly pollMs: string;
  readonly busy: boolean;
  readonly onChange: (
    field:
      | 'mineruBaseUrl'
      | 'mineruApiKey'
      | 'mineruModelVersion'
      | 'mineruBatchSize'
      | 'mineruTimeoutSec'
      | 'mineruPollMs',
    value: string,
  ) => void;
  readonly onClearKey: () => void;
}

export function MinerUConfigFields({
  saved,
  baseUrl,
  apiKey,
  modelVersion,
  batchSize,
  timeoutSec,
  pollMs,
  busy,
  onChange,
  onClearKey,
}: MinerUConfigFieldsProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [customSelected, setCustomSelected] = useState(
    () => resolvePreset(modelVersion) === 'custom',
  );
  const minTimeoutSec = Math.max(1, Math.ceil(MIN_OCR_TIMEOUT_MS / 1000));
  const maxTimeoutSec = Math.floor(MAX_OCR_TIMEOUT_MS / 1000);
  const preset: MinerUModelPreset = customSelected
    ? 'custom'
    : resolvePreset(modelVersion);

  return (
    <div className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
      <label className="block space-y-1">
        <span className="text-xs text-[var(--qiandu-muted)]">
          MinerU 服务地址（baseUrl，默认官方 v4 云端 API）
        </span>
        <input
          type="url"
          value={baseUrl}
          onChange={(e) => onChange('mineruBaseUrl', e.target.value)}
          placeholder={DEFAULT_MINERU_BASE_URL}
          className={INPUT_CLASS}
        />
      </label>

      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-[var(--qiandu-muted)]">
            API Token（独立加密保存，不与 PaddleOCR 共用或互覆）
          </span>
          <a
            href={MINERU_API_KEY_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-[var(--qiandu-accent)] hover:underline"
          >
            获取 API Key ↗
          </a>
          {saved?.mineru.hasApiKey && (
            <div className="flex items-center gap-2">
              <span className="rounded bg-[var(--qiandu-wash)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--qiandu-accent)]">
                已配置 {saved.mineru.apiKeyMasked ?? '****'}
              </span>
              <button
                type="button"
                onClick={onClearKey}
                disabled={busy}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--qiandu-danger-text)] hover:underline disabled:opacity-50"
              >
                <Trash2 className="h-3 w-3" aria-hidden="true" />
                清除密钥
              </button>
            </div>
          )}
        </div>
        <input
          type="password"
          value={apiKey}
          onChange={(e) => onChange('mineruApiKey', e.target.value)}
          placeholder={
            saved?.mineru.hasApiKey
              ? '留空保留当前加密 Token，输入新 Token 将覆盖'
              : '输入 MinerU API Token'
          }
          autoComplete="off"
          className={INPUT_CLASS}
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            模型版本预设
          </span>
          <select
            value={preset}
            onChange={(e) => {
              const next = e.target.value as MinerUModelPreset;
              if (next === 'custom') {
                setCustomSelected(true);
              } else {
                setCustomSelected(false);
                onChange('mineruModelVersion', next);
              }
            }}
            className={SELECT_CLASS}
          >
            <option value="vlm">vlm（默认推荐）</option>
            <option value="pipeline">pipeline（传统管线）</option>
            <option value="custom">自定义 model_version</option>
          </select>
        </label>

        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            model_version 值
          </span>
          <input
            type="text"
            value={modelVersion}
            onChange={(e) => {
              const val = e.target.value;
              setCustomSelected(resolvePreset(val) === 'custom');
              onChange('mineruModelVersion', val);
            }}
            placeholder="vlm"
            className={INPUT_CLASS}
          />
        </label>

        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            单批提交页数（{MIN_MINERU_BATCH_SIZE}–{MAX_MINERU_BATCH_SIZE}）
          </span>
          <input
            type="number"
            min={MIN_MINERU_BATCH_SIZE}
            max={MAX_MINERU_BATCH_SIZE}
            value={batchSize}
            onChange={(e) => onChange('mineruBatchSize', e.target.value)}
            className={INPUT_CLASS}
          />
        </label>
      </div>

      <p className="text-[11px] text-[var(--qiandu-muted)]">
        仅对缺少原生文字层的扫描页光栅化并按小批次提交，自动拆分超过 200
        页的整本扫描 PDF，不浪费原生文字页额度。
      </p>

      <div className="border-t border-[var(--qiandu-border)] pt-2">
        <button
          type="button"
          onClick={() => setAdvancedOpen((prev) => !prev)}
          className="inline-flex items-center gap-1 text-xs font-medium text-[var(--qiandu-muted)] hover:text-[var(--qiandu-ink)]"
        >
          {advancedOpen ? (
            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          高级设置（超时与轮询间隔）
        </button>
        {advancedOpen && (
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-xs text-[var(--qiandu-muted)]">
                单批超时时间（秒，{minTimeoutSec}–{maxTimeoutSec}）
              </span>
              <input
                type="number"
                min={minTimeoutSec}
                max={maxTimeoutSec}
                value={timeoutSec}
                onChange={(e) => onChange('mineruTimeoutSec', e.target.value)}
                className={INPUT_CLASS}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs text-[var(--qiandu-muted)]">
                轮询间隔（毫秒，{MIN_OCR_POLL_INTERVAL_MS}–
                {MAX_OCR_POLL_INTERVAL_MS}）
              </span>
              <input
                type="number"
                min={MIN_OCR_POLL_INTERVAL_MS}
                max={MAX_OCR_POLL_INTERVAL_MS}
                value={pollMs}
                onChange={(e) => onChange('mineruPollMs', e.target.value)}
                className={INPUT_CLASS}
              />
            </label>
          </div>
        )}
      </div>
    </div>
  );
}
