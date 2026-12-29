import {
  AlertCircle,
  CheckCircle2,
  Download,
  Loader2,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_LOCAL_PPOCR_MIRROR_URL,
  type LocalModelsStatusResponse,
  type LocalPpocrModelSource,
  type LocalPpocrTier,
  type LocalPpocrTierStatus,
} from '@qiandu/shared';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { ocrClient } from '../../lib/ocr-client.ts';

interface LocalPpocrConfigFieldsProps {
  readonly tier: LocalPpocrTier;
  readonly modelDir: string;
  readonly mirrorUrl: string;
  readonly busy: boolean;
  readonly inputClass: string;
  readonly onChangeTier: (tier: LocalPpocrTier) => void;
  readonly onChangeModelDir: (modelDir: string) => void;
  readonly onChangeMirrorUrl: (mirrorUrl: string) => void;
}

const SOURCE_LABELS: Readonly<Record<LocalPpocrModelSource, string>> = {
  bundled: '随包内置',
  derived: '数据目录已下载',
  custom: '自定义目录',
  missing: '未安装',
};

function formatMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 MB';
  }
  const mb = bytes / (1024 * 1024);
  return mb >= 10 ? `${mb.toFixed(0)} MB` : `${mb.toFixed(1)} MB`;
}

function isTierDownloading(tier: LocalPpocrTierStatus): boolean {
  return (
    tier.download.state === 'downloading' || tier.download.state === 'verifying'
  );
}

export function LocalPpocrConfigFields({
  tier,
  modelDir,
  mirrorUrl,
  busy,
  inputClass,
  onChangeTier,
  onChangeModelDir,
  onChangeMirrorUrl,
}: LocalPpocrConfigFieldsProps) {
  const [status, setStatus] = useState<LocalModelsStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionTier, setActionTier] = useState<LocalPpocrTier | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const prevDownloadingRef = useRef(false);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const seq = ++requestSeqRef.current;
    void ocrClient.getLocalModels(controller.signal).then(
      (next) => {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          seq !== requestSeqRef.current
        ) {
          return;
        }
        prevDownloadingRef.current = next.tiers.some(isTierDownloading);
        setStatus(next);
        setErrorMsg(null);
        setLoading(false);
      },
      (error: unknown) => {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          seq !== requestSeqRef.current
        ) {
          return;
        }
        setErrorMsg(
          error instanceof Error ? error.message : '加载本地模型状态失败。',
        );
        setLoading(false);
      },
    );
    return () => controller.abort();
  }, []);

  const anyDownloading = status?.tiers.some(isTierDownloading) ?? false;

  useEffect(() => {
    if (!anyDownloading) return;
    const controller = new AbortController();
    let timerId: number | null = null;
    let active = true;

    const scheduleNext = (): void => {
      if (!active || controller.signal.aborted) return;
      timerId = window.setTimeout(() => {
        void pollOnce();
      }, 500);
    };

    const pollOnce = async (): Promise<void> => {
      if (!active || controller.signal.aborted) return;
      const seq = ++requestSeqRef.current;
      try {
        const next = await ocrClient.getLocalModels(controller.signal);
        if (
          !active ||
          controller.signal.aborted ||
          !mountedRef.current ||
          seq !== requestSeqRef.current
        ) {
          return;
        }
        const stillDownloading = next.tiers.some(isTierDownloading);
        if (prevDownloadingRef.current && !stillDownloading) {
          capabilitiesClient.invalidate();
        }
        prevDownloadingRef.current = stillDownloading;
        setStatus(next);
        setErrorMsg(null);
        if (stillDownloading) {
          scheduleNext();
        }
      } catch (error: unknown) {
        if (
          !active ||
          controller.signal.aborted ||
          !mountedRef.current ||
          seq !== requestSeqRef.current
        ) {
          return;
        }
        setErrorMsg(
          error instanceof Error ? error.message : '加载本地模型状态失败。',
        );
        scheduleNext();
      }
    };

    scheduleNext();
    return () => {
      active = false;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
      controller.abort();
    };
  }, [anyDownloading]);

  const handleDownload = async (targetTier: LocalPpocrTier) => {
    setErrorMsg(null);
    setActionTier(targetTier);
    const seq = ++requestSeqRef.current;
    try {
      const res = await ocrClient.downloadLocalModel({
        tier: targetTier,
        mirrorUrl: mirrorUrl.trim() || DEFAULT_LOCAL_PPOCR_MIRROR_URL,
      });
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      prevDownloadingRef.current = res.status.tiers.some(isTierDownloading);
      setStatus(res.status);
    } catch (error) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setErrorMsg(
        error instanceof Error ? error.message : '启动模型下载失败。',
      );
    } finally {
      if (mountedRef.current) {
        setActionTier(null);
      }
    }
  };

  const handleCancel = async (targetTier: LocalPpocrTier) => {
    setErrorMsg(null);
    setActionTier(targetTier);
    const seq = ++requestSeqRef.current;
    try {
      const next = await ocrClient.cancelLocalModelDownload({
        tier: targetTier,
      });
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      prevDownloadingRef.current = next.tiers.some(isTierDownloading);
      setStatus(next);
    } catch (error) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setErrorMsg(error instanceof Error ? error.message : '取消下载失败。');
    } finally {
      if (mountedRef.current) {
        setActionTier(null);
      }
    }
  };

  const handleDelete = async (targetTier: LocalPpocrTier) => {
    setErrorMsg(null);
    setActionTier(targetTier);
    const seq = ++requestSeqRef.current;
    try {
      const next = await ocrClient.deleteLocalModel(targetTier);
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setStatus(next);
    } catch (error) {
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      setErrorMsg(
        error instanceof Error ? error.message : '删除已下载模型失败。',
      );
    } finally {
      if (mountedRef.current) {
        setActionTier(null);
      }
    }
  };

  return (
    <div className="space-y-3 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-[var(--qiandu-muted)]">
          纯本地 ONNX 推理（零原文外发、无需
          Python）；豁免单书原文外发授权与全局 AI 总开关。
        </p>
        {loading ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--qiandu-paper)] px-2 py-0.5 text-[11px] text-[var(--qiandu-muted)]">
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            检测运行时…
          </span>
        ) : status?.runtimeReady ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--qiandu-ok-bg)] px-2 py-0.5 text-[11px] text-[var(--qiandu-ok-text)]">
            <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
            运行时就绪
            {status.runtimeVersion ? ` (${status.runtimeVersion})` : ''}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--qiandu-warn-bg)] px-2 py-0.5 text-[11px] text-[var(--qiandu-warn-text)]">
            <AlertCircle className="h-3 w-3" aria-hidden="true" />
            未检测到本地运行时
          </span>
        )}
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-2.5 py-2 text-xs text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle
            className="mt-0.5 h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            默认模型档位
          </span>
          <select
            value={tier}
            onChange={(e) => onChangeTier(e.target.value as LocalPpocrTier)}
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
            value={modelDir}
            onChange={(e) => onChangeModelDir(e.target.value)}
            placeholder="留空自动探测内置或数据目录"
            className={inputClass}
          />
        </label>
      </div>

      <label className="block space-y-1">
        <span className="text-xs text-[var(--qiandu-muted)]">
          模型下载镜像地址（默认国内友好源 ModelScope，支持自定义）
        </span>
        <input
          type="url"
          value={mirrorUrl}
          onChange={(e) => onChangeMirrorUrl(e.target.value)}
          placeholder={DEFAULT_LOCAL_PPOCR_MIRROR_URL}
          className={inputClass}
        />
      </label>

      {status && (
        <div className="grid gap-2.5 sm:grid-cols-2">
          {status.tiers.map((item) => {
            const downloading = isTierDownloading(item);
            const isActiveAction = actionTier === item.tier;
            return (
              <div
                key={item.tier}
                data-local-model-tier={item.tier}
                className="space-y-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-xs font-medium">
                    {item.displayName}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <span className="rounded bg-[var(--qiandu-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--qiandu-muted)]">
                      {formatMb(item.totalBytes)}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        item.ready
                          ? 'bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]'
                          : 'bg-[var(--qiandu-surface)] text-[var(--qiandu-muted)]'
                      }`}
                    >
                      {item.ready
                        ? `就绪 · ${SOURCE_LABELS[item.source]}`
                        : '未安装'}
                    </span>
                  </div>
                </div>

                {downloading && (
                  <div className="space-y-1">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--qiandu-surface)]">
                      <div
                        className="h-full bg-[var(--qiandu-accent)] transition-all"
                        style={{
                          width: `${Math.max(2, item.download.percent)}%`,
                        }}
                      />
                    </div>
                    <p className="font-mono text-[10px] text-[var(--qiandu-muted)]">
                      {item.download.state === 'verifying'
                        ? `校验 SHA-256：${item.download.currentFile ?? ''}`
                        : `下载中 ${item.download.percent}% · ${item.download.currentFile ?? ''}`}
                    </p>
                  </div>
                )}

                {!downloading &&
                  item.download.state === 'error' &&
                  item.download.error && (
                    <p className="text-[11px] text-[var(--qiandu-danger-text)]">
                      {item.download.error}
                    </p>
                  )}

                {!downloading && item.download.state === 'canceled' && (
                  <p className="text-[11px] text-[var(--qiandu-muted)]">
                    上次下载已取消。
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-1.5">
                  {downloading ? (
                    <button
                      type="button"
                      disabled={busy || isActiveAction}
                      onClick={() => void handleCancel(item.tier)}
                      className="inline-flex items-center gap-1 rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[11px] font-medium text-[var(--qiandu-ink)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                      取消下载
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busy || isActiveAction}
                      onClick={() => void handleDownload(item.tier)}
                      className="inline-flex items-center gap-1 rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[11px] font-medium text-[var(--qiandu-ink)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
                    >
                      {isActiveAction ? (
                        <Loader2
                          className="h-3 w-3 animate-spin"
                          aria-hidden="true"
                        />
                      ) : (
                        <Download className="h-3 w-3" aria-hidden="true" />
                      )}
                      {item.download.state === 'error' ||
                      item.download.state === 'canceled'
                        ? '重试下载'
                        : item.derivedPresent
                          ? '重新下载'
                          : '一键下载'}
                    </button>
                  )}

                  {!downloading && item.derivedPresent && (
                    <button
                      type="button"
                      disabled={busy || isActiveAction}
                      onClick={() => void handleDelete(item.tier)}
                      className="inline-flex items-center gap-1 rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-[11px] text-[var(--qiandu-danger-text)] hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
                    >
                      <Trash2 className="h-3 w-3" aria-hidden="true" />
                      删除已下载
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
