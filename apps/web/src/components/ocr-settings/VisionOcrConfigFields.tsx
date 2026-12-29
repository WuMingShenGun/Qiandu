import { AlertTriangle } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  MAX_OCR_DPI,
  MAX_VISION_OCR_CONCURRENCY,
  MIN_OCR_DPI,
  MIN_VISION_OCR_CONCURRENCY,
  type ModelCatalogEntry,
  type ModelProviderSummary,
  type TierModelDefaultSlot,
} from '@qiandu/shared';
import { modelsClient } from '../../lib/models-client.ts';
import {
  VISION_CLOUD_COST_PAGE_THRESHOLD,
  resolveVisionModelSummary,
} from './vision-ocr-utils.ts';

const INPUT_CLASS =
  'w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]';

export function VisionCloudCostNotice({
  pendingPages,
}: {
  readonly pendingPages: number;
}) {
  return (
    <div
      role="status"
      data-testid="vision-cloud-cost-warning"
      className="flex items-start gap-2 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-2.5 text-xs text-[var(--qiandu-warn-text)]"
    >
      <AlertTriangle
        className="mt-0.5 h-3.5 w-3.5 shrink-0"
        aria-hidden="true"
      />
      <span>
        当前使用云端视觉模型解析超过 {VISION_CLOUD_COST_PAGE_THRESHOLD}{' '}
        页扫描页（待识别 {pendingPages} 页），可能产生较高的 Token
        费用；全部调用将计入「用量统计」，建议确认费用或改用本地模型。
      </span>
    </div>
  );
}

interface VisionOcrConfigFieldsProps {
  readonly modelId: string;
  readonly dpi: string;
  readonly concurrency: string;
  readonly onChangeModelId: (value: string) => void;
  readonly onChangeDpi: (value: string) => void;
  readonly onChangeConcurrency: (value: string) => void;
}

export function VisionOcrConfigFields({
  modelId,
  dpi,
  concurrency,
  onChangeModelId,
  onChangeDpi,
  onChangeConcurrency,
}: VisionOcrConfigFieldsProps) {
  const [models, setModels] = useState<readonly ModelCatalogEntry[]>([]);
  const [providers, setProviders] = useState<readonly ModelProviderSummary[]>(
    [],
  );
  const [tierDefaults, setTierDefaults] = useState<
    readonly TierModelDefaultSlot[]
  >([]);
  const [catalogLoaded, setCatalogLoaded] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      modelsClient.listModels({ signal: controller.signal }),
      modelsClient.listProviders(controller.signal),
      modelsClient.getTierRoutingDefaults(controller.signal),
    ]).then(
      ([modelsRes, providersRes, defaultsRes]) => {
        if (controller.signal.aborted) return;
        setModels(modelsRes.models);
        setProviders(providersRes.providers);
        setTierDefaults(defaultsRes.slots);
        setCatalogLoaded(true);
      },
      () => {
        if (controller.signal.aborted) return;
        setCatalogLoaded(true);
      },
    );
    return () => {
      controller.abort();
    };
  }, []);

  const summary = useMemo(
    () =>
      resolveVisionModelSummary({
        overrideModelId: modelId,
        models,
        providers,
        tierDefaults,
      }),
    [modelId, models, providers, tierDefaults],
  );

  const defaultLabel = summary.defaultOption
    ? `默认跟随 AI 助手 vision 档位（${summary.defaultOption.model.displayName} · ${summary.defaultOption.isLocal ? '本地' : '云端'}）`
    : '默认跟随 AI 助手 vision 档位（暂未检测到可用图像模型）';

  return (
    <div className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--qiandu-ink)]">
          复用统一 AI 网关（支持 OpenAI Chat / Responses / Anthropic / Gemini /
          Ollama）
        </span>
        {catalogLoaded && summary.selected && (
          <span
            data-testid="vision-ocr-endpoint-badge"
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
              summary.isLocal
                ? 'bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]'
                : 'bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]'
            }`}
          >
            {summary.isLocal
              ? '本地端点 · 豁免原文外发门禁'
              : '云端端点 · 受外发授权与 AI 开关约束'}
          </span>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block space-y-1 sm:col-span-3">
          <span className="text-xs text-[var(--qiandu-muted)]">
            视觉模型选择（仅列出具备 image 输入模态的已启用模型）
          </span>
          <select
            aria-label="视觉模型覆写"
            value={modelId}
            onChange={(e) => onChangeModelId(e.target.value)}
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
          >
            <option value="">{defaultLabel}</option>
            {summary.options.map((opt) => (
              <option key={opt.model.id} value={opt.model.id}>
                {opt.model.displayName}（{opt.provider.displayName} ·{' '}
                {opt.isLocal ? '本地' : '云端'}）
              </option>
            ))}
            {modelId.trim().length > 0 && summary.hasMissingOverride && (
              <option value={modelId}>
                {modelId}（当前不可用或未具备图像输入能力）
              </option>
            )}
          </select>
        </label>

        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            渲染 DPI（{MIN_OCR_DPI}–{MAX_OCR_DPI}，默认 150）
          </span>
          <input
            type="number"
            min={MIN_OCR_DPI}
            max={MAX_OCR_DPI}
            value={dpi}
            onChange={(e) => onChangeDpi(e.target.value)}
            className={INPUT_CLASS}
          />
        </label>

        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            页级并发数（{MIN_VISION_OCR_CONCURRENCY}–
            {MAX_VISION_OCR_CONCURRENCY}，默认 2）
          </span>
          <input
            type="number"
            min={MIN_VISION_OCR_CONCURRENCY}
            max={MAX_VISION_OCR_CONCURRENCY}
            value={concurrency}
            onChange={(e) => onChangeConcurrency(e.target.value)}
            className={INPUT_CLASS}
          />
        </label>

        <div className="flex items-end text-[11px] text-[var(--qiandu-muted)]">
          所有识别调用统一计入「用量统计」（parse 任务类型）。
        </div>
      </div>

      {catalogLoaded && summary.selected && !summary.isLocal && (
        <p className="rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-2.5 py-2 text-[11px] text-[var(--qiandu-warn-text)]">
          费用提示：当前所选为云端视觉模型，解析超过{' '}
          {VISION_CLOUD_COST_PAGE_THRESHOLD} 页扫描页时会触发 Token 费用提醒。
        </p>
      )}

      <div className="space-y-1 border-t border-[var(--qiandu-border)] pt-2 text-[11px] leading-relaxed text-[var(--qiandu-muted)]">
        <p>
          原版视图降级说明：视觉模型不输出逐字像素坐标（wordBoxes
          为空），原版扫描页不渲染透明划词层，但保留完整的区域框选截图笔记；全文搜索、章节识别、重排视图划词与备课全部正常工作。
        </p>
        <p>
          隐私说明：模型接入点指向本机回环或局域网（如
          Ollama）时自动豁免单书原文外发授权与全局 AI
          总开关；外部云端视觉模型严格遵守两者限制。
        </p>
      </div>
    </div>
  );
}
