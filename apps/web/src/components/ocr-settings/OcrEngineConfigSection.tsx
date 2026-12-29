import { ChevronDown, ChevronUp, Trash2 } from 'lucide-react';
import { useState } from 'react';
import {
  DEFAULT_LOCAL_PPOCR_MIRROR_URL,
  DEFAULT_MINERU_BASE_URL,
  DEFAULT_PADDLEOCR_BASE_URL,
  MAX_MINERU_BATCH_SIZE,
  MAX_OCR_DPI,
  MAX_OCR_POLL_INTERVAL_MS,
  MAX_OCR_TIMEOUT_MS,
  MAX_VISION_OCR_CONCURRENCY,
  MINERU_API_KEY_URL,
  MIN_MINERU_BATCH_SIZE,
  MIN_OCR_DPI,
  MIN_OCR_POLL_INTERVAL_MS,
  MIN_OCR_TIMEOUT_MS,
  MIN_VISION_OCR_CONCURRENCY,
  PADDLEOCR_API_KEY_URL,
  type LocalPpocrTier,
  type OcrEngineKind,
  type OcrModel,
  type OcrSettingsView,
} from '@qiandu/shared';

const PADDLE_MODEL_OPTIONS: ReadonlyArray<{
  readonly value: OcrModel;
  readonly label: string;
  readonly hint: string;
}> = [
  {
    value: 'PP-OCRv6',
    label: 'PP-OCRv6（默认快速词框路径）',
    hint: '开启 returnWordBox 词级坐标，适合日常扫描页精读与精准划词定位。',
  },
  {
    value: 'PaddleOCR-VL-1.8',
    label: 'PaddleOCR-VL-1.8（版面增强）',
    hint: '适合多栏文档、公式和表格，支持 Markdown 输出。',
  },
];

export interface OcrFormDraft {
  readonly paddleBaseUrl: string;
  readonly paddleApiKey: string;
  readonly paddleModel: OcrModel;
  readonly paddleDpi: string;
  readonly paddleTimeoutSec: string;
  readonly paddlePollMs: string;
  readonly mineruBaseUrl: string;
  readonly mineruApiKey: string;
  readonly mineruModelVersion: string;
  readonly mineruBatchSize: string;
  readonly mineruTimeoutSec: string;
  readonly mineruPollMs: string;
  readonly localTier: LocalPpocrTier;
  readonly localModelDir: string;
  readonly localMirrorUrl: string;
  readonly visionModelId: string;
  readonly visionDpi: string;
  readonly visionConcurrency: string;
}

interface OcrEngineConfigSectionProps {
  readonly engine: OcrEngineKind;
  readonly saved: OcrSettingsView | null;
  readonly draft: OcrFormDraft;
  readonly busy: boolean;
  readonly onChange: <K extends keyof OcrFormDraft>(
    key: K,
    value: OcrFormDraft[K],
  ) => void;
  readonly onClearCloudKey: (target: 'paddleocr' | 'mineru') => void;
}

const INPUT_CLASS =
  'w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]';

export function OcrEngineConfigSection({
  engine,
  saved,
  draft,
  busy,
  onChange,
  onClearCloudKey,
}: OcrEngineConfigSectionProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false);

  if (engine === 'paddleocr') {
    const minTimeoutSec = Math.max(1, Math.ceil(MIN_OCR_TIMEOUT_MS / 1000));
    const maxTimeoutSec = Math.floor(MAX_OCR_TIMEOUT_MS / 1000);
    return (
      <div className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            PaddleOCR 服务地址（baseUrl，默认官方接口，支持自定义覆盖）
          </span>
          <input
            type="url"
            value={draft.paddleBaseUrl}
            onChange={(e) => onChange('paddleBaseUrl', e.target.value)}
            placeholder={DEFAULT_PADDLEOCR_BASE_URL}
            className={INPUT_CLASS}
          />
        </label>

        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-[var(--qiandu-muted)]">
              API Key（服务端 AES-256-GCM 独立加密，仅返回末 4 位）
            </span>
            <a
              href={PADDLEOCR_API_KEY_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-[var(--qiandu-accent)] hover:underline"
            >
              获取 API Key ↗
            </a>
            {saved?.paddleocr.hasApiKey && (
              <div className="flex items-center gap-2">
                <span className="rounded bg-[var(--qiandu-wash)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--qiandu-accent)]">
                  已配置 {saved.paddleocr.apiKeyMasked ?? '****'}
                </span>
                <button
                  type="button"
                  onClick={() => onClearCloudKey('paddleocr')}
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
            value={draft.paddleApiKey}
            onChange={(e) => onChange('paddleApiKey', e.target.value)}
            placeholder={
              saved?.paddleocr.hasApiKey
                ? '留空保留当前加密密钥，输入新密钥将覆盖'
                : '输入 PaddleOCR API Key / Access Token'
            }
            autoComplete="off"
            className={INPUT_CLASS}
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block space-y-1 sm:col-span-2">
            <span className="text-xs text-[var(--qiandu-muted)]">识别模型</span>
            <select
              value={draft.paddleModel}
              onChange={(e) =>
                onChange('paddleModel', e.target.value as OcrModel)
              }
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
            >
              {PADDLE_MODEL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-[var(--qiandu-muted)]">
              {
                PADDLE_MODEL_OPTIONS.find(
                  (opt) => opt.value === draft.paddleModel,
                )?.hint
              }
            </p>
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">
              光栅化 DPI（{MIN_OCR_DPI}–{MAX_OCR_DPI}）
            </span>
            <input
              type="number"
              min={MIN_OCR_DPI}
              max={MAX_OCR_DPI}
              value={draft.paddleDpi}
              onChange={(e) => onChange('paddleDpi', e.target.value)}
              className={INPUT_CLASS}
            />
          </label>
        </div>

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
                  单页超时时间（秒，{minTimeoutSec}–{maxTimeoutSec}）
                </span>
                <input
                  type="number"
                  min={minTimeoutSec}
                  max={maxTimeoutSec}
                  value={draft.paddleTimeoutSec}
                  onChange={(e) => onChange('paddleTimeoutSec', e.target.value)}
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
                  value={draft.paddlePollMs}
                  onChange={(e) => onChange('paddlePollMs', e.target.value)}
                  className={INPUT_CLASS}
                />
              </label>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (engine === 'mineru') {
    const minTimeoutSec = Math.max(1, Math.ceil(MIN_OCR_TIMEOUT_MS / 1000));
    const maxTimeoutSec = Math.floor(MAX_OCR_TIMEOUT_MS / 1000);
    return (
      <div className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            MinerU 服务地址（baseUrl，默认官方 v4 云端 API）
          </span>
          <input
            type="url"
            value={draft.mineruBaseUrl}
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
                  onClick={() => onClearCloudKey('mineru')}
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
            value={draft.mineruApiKey}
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

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">
              model_version（默认 vlm，支持 pipeline 或自定义）
            </span>
            <input
              type="text"
              value={draft.mineruModelVersion}
              onChange={(e) => onChange('mineruModelVersion', e.target.value)}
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
              value={draft.mineruBatchSize}
              onChange={(e) => onChange('mineruBatchSize', e.target.value)}
              className={INPUT_CLASS}
            />
          </label>
        </div>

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
                  value={draft.mineruTimeoutSec}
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
                  value={draft.mineruPollMs}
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

  if (engine === 'local_ppocr') {
    return (
      <div className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
        <p className="text-xs text-[var(--qiandu-muted)]">
          纯本地 ONNX 推理，零原文外发；可豁免单书原文外发授权与全局 AI 总开关。
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">模型档位</span>
            <select
              value={draft.localTier}
              onChange={(e) =>
                onChange('localTier', e.target.value as LocalPpocrTier)
              }
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
            >
              <option value="small">Small（轻量内置，推荐离线默认）</option>
              <option value="medium">Medium（高精度，按需下载）</option>
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">
              自定义本地模型目录（可选）
            </span>
            <input
              type="text"
              value={draft.localModelDir}
              onChange={(e) => onChange('localModelDir', e.target.value)}
              placeholder="留空自动探测内置或数据目录"
              className={INPUT_CLASS}
            />
          </label>
        </div>
        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            模型下载镜像地址（国内友好默认，可自定义）
          </span>
          <input
            type="url"
            value={draft.localMirrorUrl}
            onChange={(e) => onChange('localMirrorUrl', e.target.value)}
            placeholder={DEFAULT_LOCAL_PPOCR_MIRROR_URL}
            className={INPUT_CLASS}
          />
        </label>
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
      <p className="text-xs text-[var(--qiandu-muted)]">
        复用 AI 助手视觉档位或指定多模态模型。指向本机/局域网端点（如
        Ollama）时豁免原文外发授权；云端视觉模型解析超过 20 页扫描页时请注意
        Token 用量。
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block space-y-1 sm:col-span-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            视觉模型 ID 覆写（可选）
          </span>
          <input
            type="text"
            value={draft.visionModelId}
            onChange={(e) => onChange('visionModelId', e.target.value)}
            placeholder="留空走默认 vision 档位"
            className={INPUT_CLASS}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            渲染 DPI（{MIN_OCR_DPI}–{MAX_OCR_DPI}）
          </span>
          <input
            type="number"
            min={MIN_OCR_DPI}
            max={MAX_OCR_DPI}
            value={draft.visionDpi}
            onChange={(e) => onChange('visionDpi', e.target.value)}
            className={INPUT_CLASS}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            页级并发数（{MIN_VISION_OCR_CONCURRENCY}–
            {MAX_VISION_OCR_CONCURRENCY}）
          </span>
          <input
            type="number"
            min={MIN_VISION_OCR_CONCURRENCY}
            max={MAX_VISION_OCR_CONCURRENCY}
            value={draft.visionConcurrency}
            onChange={(e) => onChange('visionConcurrency', e.target.value)}
            className={INPUT_CLASS}
          />
        </label>
      </div>
    </div>
  );
}
