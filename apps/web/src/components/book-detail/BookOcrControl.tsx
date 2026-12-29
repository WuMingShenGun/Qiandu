import { AlertCircle, CheckCircle2, Loader2, ScanText } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { OCR_ENGINE_LABELS, type OcrEngineKind } from '@qiandu/shared';
import { modelsClient } from '../../lib/models-client.ts';
import { ocrClient } from '../../lib/ocr-client.ts';
import { VisionCloudCostNotice } from '../ocr-settings/VisionOcrConfigFields.tsx';
import {
  resolveVisionModelSummary,
  shouldWarnVisionCloudCost,
} from '../ocr-settings/vision-ocr-utils.ts';

interface BookOcrControlProps {
  readonly bookId: string;
  readonly pageCount: number;
  readonly fileFormat: 'pdf' | 'epub';
  readonly isOffline: boolean;
}

interface ConfirmPreview {
  readonly engine: OcrEngineKind;
  readonly warnCloudCost: boolean;
}

export function BookOcrControl({
  bookId,
  pageCount,
  fileFormat,
  isOffline,
}: BookOcrControlProps) {
  const [preparing, setPreparing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [preview, setPreview] = useState<ConfirmPreview | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  if (fileFormat !== 'pdf' || pageCount <= 0) {
    return null;
  }

  const handlePrepare = async (): Promise<void> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPreparing(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const ocrRes = await ocrClient.getSettings(controller.signal);
      const engine = ocrRes.settings.engine;
      let warnCloudCost = false;
      if (engine === 'vision') {
        const [modelsRes, providersRes, defaultsRes] = await Promise.all([
          modelsClient.listModels({ signal: controller.signal }),
          modelsClient.listProviders(controller.signal),
          modelsClient.getTierRoutingDefaults(controller.signal),
        ]);
        const summary = resolveVisionModelSummary({
          overrideModelId: ocrRes.settings.vision.modelId,
          models: modelsRes.models,
          providers: providersRes.providers,
          tierDefaults: defaultsRes.slots,
        });
        warnCloudCost = shouldWarnVisionCloudCost({
          engine,
          isLocal: summary.isLocal,
          pendingPages: pageCount,
        });
      }
      if (!controller.signal.aborted && mountedRef.current) {
        setPreview({ engine, warnCloudCost });
      }
    } catch (error) {
      if (!controller.signal.aborted && mountedRef.current) {
        setErrorMessage(
          error instanceof Error ? error.message : '读取当前 OCR 配置失败。',
        );
      }
    } finally {
      if (!controller.signal.aborted && mountedRef.current) {
        setPreparing(false);
      }
    }
  };

  const handleConfirmTrigger = async (): Promise<void> => {
    setSubmitting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await ocrClient.triggerBookOcr(bookId);
      if (mountedRef.current) {
        setPreview(null);
        setStatusMessage(
          `已提交整书 OCR 任务（共 ${res.targetPages.length} 页），可在解析进度中查看实时状态。`,
        );
      }
    } catch (error) {
      if (mountedRef.current) {
        setErrorMessage(
          error instanceof Error ? error.message : '提交 OCR 任务失败。',
        );
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  return (
    <section
      aria-label="扫描页 OCR 识别"
      className="space-y-2.5 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[var(--qiandu-ink)]">
          <ScanText
            className="h-4 w-4 text-[var(--qiandu-muted)]"
            aria-hidden="true"
          />
          <span className="font-medium">扫描页批量 OCR 识别</span>
          <span className="text-[var(--qiandu-muted)]">
            （共 {pageCount} 页）
          </span>
        </div>
        {!preview && (
          <button
            type="button"
            disabled={isOffline || preparing || submitting}
            onClick={() => void handlePrepare()}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            {preparing && (
              <Loader2
                className="h-3.5 w-3.5 animate-spin"
                aria-hidden="true"
              />
            )}
            批量触发 OCR
          </button>
        )}
      </div>

      {preview && (
        <div className="space-y-2.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
          <p className="text-[var(--qiandu-ink)]">
            即将使用「{OCR_ENGINE_LABELS[preview.engine]}」对本书共 {pageCount}{' '}
            页执行 OCR 文字识别（仅写入隔离的 OCR 文字层）。
          </p>
          {preview.warnCloudCost && (
            <VisionCloudCostNotice pendingPages={pageCount} />
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => setPreview(null)}
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-3 py-1.5 text-xs text-[var(--qiandu-ink)] disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting || isOffline}
              onClick={() => void handleConfirmTrigger()}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--qiandu-accent)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
            >
              {submitting && (
                <Loader2
                  className="h-3.5 w-3.5 animate-spin"
                  aria-hidden="true"
                />
              )}
              确认开始 OCR
            </button>
          </div>
        </div>
      )}

      {statusMessage && (
        <p className="flex items-start gap-1.5 rounded-lg border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] px-2.5 py-2 text-[var(--qiandu-ok-text)]">
          <CheckCircle2
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{statusMessage}</span>
        </p>
      )}

      {errorMessage && (
        <p
          role="alert"
          className="flex items-start gap-1.5 rounded-lg border border-[var(--qiandu-danger-border)] bg-[var(--qiandu-danger-bg)] px-2.5 py-2 text-[var(--qiandu-danger-text)]"
        >
          <AlertCircle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{errorMessage}</span>
        </p>
      )}
    </section>
  );
}
