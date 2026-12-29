import { RotateCcw, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  OCR_ENGINES,
  OCR_ENGINE_LABELS,
  type AsyncJobType,
  type OcrEngineKind,
  type ParseJobSummary,
  type ParseStage,
} from '@qiandu/shared';
import { modelsClient } from '../../lib/models-client.ts';
import { ocrClient } from '../../lib/ocr-client.ts';
import { VisionCloudCostNotice } from '../ocr-settings/VisionOcrConfigFields.tsx';
import {
  VISION_CLOUD_COST_PAGE_THRESHOLD,
  resolveVisionModelSummary,
  shouldWarnVisionCloudCost,
} from '../ocr-settings/vision-ocr-utils.ts';

const JOB_TYPE_LABELS: Readonly<Record<AsyncJobType, string>> = {
  pdf_parse: '解析 PDF',
  epub_parse: '解析电子书 (EPUB)',
  ocr: 'OCR 识别',
  prep: '章节备课',
  qc: '质量检查',
};

const STAGE_LABELS: Readonly<Record<ParseStage, string>> = {
  upload: '文件校验与建档',
  parse: '逐页提取原生文字层与印刷页码',
  ocr: '正在识别扫描页文字',
  chapterize: '目录与章节切分',
  prep: '章节备课',
  qc: '质量检查',
};

function getStageLabel(job: ParseJobSummary | null): string {
  if (!job) return '排队中';
  if (job.jobType === 'epub_parse' && job.stage === 'parse') {
    return '按章节提取重排正文与媒体资源';
  }
  if (job.stage === 'ocr') {
    const engineLabel = job.ocrEngine
      ? OCR_ENGINE_LABELS[job.ocrEngine]
      : '当前引擎';
    if (job.ocrFallbackFrom && job.ocrEngine) {
      return `正在识别扫描页文字（已自动回退至 ${engineLabel}）`;
    }
    return `正在识别扫描页文字（当前引擎：${engineLabel}）`;
  }
  return STAGE_LABELS[job.stage];
}

interface ImportProgressStepProps {
  readonly bookTitle: string;
  readonly job: ParseJobSummary | null;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onRetry: (overrideOcrEngine?: OcrEngineKind) => void;
  readonly onReset: () => void;
}

export function ImportProgressStep({
  bookTitle,
  job,
  busy,
  onCancel,
  onRetry,
  onReset,
}: ImportProgressStepProps) {
  const [overrideEngine, setOverrideEngine] = useState<OcrEngineKind | ''>('');
  const [cloudWarningKey, setCloudWarningKey] = useState<string | null>(null);

  const activeJobId = job?.id ?? null;
  const activeOcrEngine = job?.ocrEngine ?? null;
  const activePendingOcrPages =
    job !== null
      ? (job.ocrPendingPages ??
        (job.jobType === 'ocr'
          ? Math.max(0, job.totalPages - job.processedPages)
          : 0))
      : 0;
  const shouldCheckVisionCost =
    job !== null &&
    job.stage === 'ocr' &&
    activeOcrEngine === 'vision' &&
    activePendingOcrPages > VISION_CLOUD_COST_PAGE_THRESHOLD;
  const activeCostKey =
    shouldCheckVisionCost && activeJobId !== null && activeOcrEngine !== null
      ? `${activeJobId}:${activeOcrEngine}:${activePendingOcrPages}`
      : null;
  const visionCloudWarning =
    activeCostKey !== null && cloudWarningKey === activeCostKey;

  useEffect(() => {
    if (!activeCostKey || activeOcrEngine === null) {
      return;
    }
    const controller = new AbortController();
    void Promise.all([
      ocrClient.getSettings(controller.signal),
      modelsClient.listModels({ signal: controller.signal }),
      modelsClient.listProviders(controller.signal),
      modelsClient.getTierRoutingDefaults(controller.signal),
    ]).then(
      ([ocrRes, modelsRes, providersRes, defaultsRes]) => {
        if (controller.signal.aborted) return;
        const summary = resolveVisionModelSummary({
          overrideModelId: ocrRes.settings.vision.modelId,
          models: modelsRes.models,
          providers: providersRes.providers,
          tierDefaults: defaultsRes.slots,
        });
        setCloudWarningKey(
          shouldWarnVisionCloudCost({
            engine: activeOcrEngine,
            isLocal: summary.isLocal,
            pendingPages: activePendingOcrPages,
          })
            ? activeCostKey
            : null,
        );
      },
      () => {
        if (controller.signal.aborted) return;
        setCloudWarningKey(null);
      },
    );
    return () => {
      controller.abort();
    };
  }, [activeCostKey, activeOcrEngine, activePendingOcrPages]);
  const isActive =
    job !== null &&
    (job.status === 'queued' ||
      job.status === 'running' ||
      job.status === 'retrying');
  const isRetryable =
    job !== null && (job.status === 'failed' || job.status === 'canceled');

  return (
    <section className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium">正在解析《{bookTitle}》</h3>
          <p className="text-xs text-[var(--qiandu-muted)]">
            {job ? `${JOB_TYPE_LABELS[job.jobType]} · ` : ''}
            切换页面或重启服务不会丢失已完成页的断点进度，返回本页将自动续接实时进度。
          </p>
        </div>
        <span className="font-mono text-xs font-semibold text-[var(--qiandu-accent)]">
          {job?.progressPercent ?? 0}%
        </span>
      </div>

      <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--qiandu-border)]">
        <div
          className="h-full bg-[var(--qiandu-accent)] transition-all"
          style={{ width: `${job?.progressPercent ?? 0}%` }}
        />
      </div>

      <dl className="grid grid-cols-3 gap-2 text-xs">
        <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
          <dt className="text-[var(--qiandu-muted)]">当前阶段</dt>
          <dd className="mt-0.5 font-medium">{getStageLabel(job)}</dd>
        </div>
        <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
          <dt className="text-[var(--qiandu-muted)]">任务状态</dt>
          <dd className="mt-0.5 font-mono font-medium">
            {job?.status ?? 'queued'}
          </dd>
        </div>
        <div className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2.5 py-2">
          <dt className="text-[var(--qiandu-muted)]">页数进度</dt>
          <dd className="mt-0.5 font-mono font-medium">
            {job ? `${job.processedPages} / ${job.totalPages || '?'}` : '0 / ?'}
          </dd>
        </div>
      </dl>

      {visionCloudWarning && (
        <VisionCloudCostNotice pendingPages={activePendingOcrPages} />
      )}

      {job?.ocrFallbackFrom && job.ocrEngine && (
        <p className="rounded-lg border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] p-2.5 text-xs text-[var(--qiandu-ok-text)]">
          已自动回退：{OCR_ENGINE_LABELS[job.ocrFallbackFrom]} →{' '}
          {OCR_ENGINE_LABELS[job.ocrEngine]}
        </p>
      )}

      {job?.errorMessage && (
        <p className="rounded-lg border border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] p-2.5 text-xs text-[var(--qiandu-danger-text)]">
          解析失败：{job.errorMessage}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {isActive && (
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs text-[var(--qiandu-danger-text)] transition hover:bg-[var(--qiandu-danger-bg)] disabled:opacity-50"
          >
            <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
            取消解析
          </button>
        )}
        {isRetryable && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={onReset}
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs text-[var(--qiandu-ink)] disabled:opacity-50"
            >
              重新选择书籍
            </button>
            <label className="inline-flex items-center gap-1.5 text-xs text-[var(--qiandu-muted)]">
              <span>本次临时切换引擎</span>
              <select
                value={overrideEngine}
                disabled={busy}
                onChange={(e) =>
                  setOverrideEngine(e.target.value as OcrEngineKind | '')
                }
                className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-xs text-[var(--qiandu-ink)] outline-none focus:border-[var(--qiandu-accent)] disabled:opacity-50"
              >
                <option value="">保持默认主引擎</option>
                {OCR_ENGINES.map((kind) => (
                  <option key={kind} value={kind}>
                    {OCR_ENGINE_LABELS[kind]}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() => onRetry(overrideEngine || undefined)}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--qiandu-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              {overrideEngine ? '使用所选引擎从断点继续' : '从断点继续解析'}
            </button>
          </>
        )}
      </div>
    </section>
  );
}
