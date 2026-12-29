import { ArrowRight, ScanText } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  OCR_ENGINE_LABELS,
  type CapabilitiesResponse,
  type OcrSettingsView,
} from '@qiandu/shared';
import { capabilitiesClient } from '../../lib/capabilities-client.ts';
import { ocrClient } from '../../lib/ocr-client.ts';

export function OcrSummaryCard() {
  const [settings, setSettings] = useState<OcrSettingsView | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(
    null,
  );

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      ocrClient.getSettings(controller.signal),
      capabilitiesClient.get({ signal: controller.signal }),
    ]).then(
      ([ocrRes, capsRes]) => {
        if (controller.signal.aborted) return;
        setSettings(ocrRes.settings);
        setCapabilities(capsRes);
      },
      () => {
        // Keep summary card unobtrusive when offline or unauthenticated.
      },
    );
    return () => {
      controller.abort();
    };
  }, []);

  const ocrCap = capabilities?.features.ocr;
  const primaryLabel = settings
    ? OCR_ENGINE_LABELS[settings.primaryEngine]
    : '加载中…';
  const fallbackLabel = settings?.fallbackEngine
    ? OCR_ENGINE_LABELS[settings.fallbackEngine]
    : '未设置';

  return (
    <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4 font-sans text-sm">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <ScanText
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h3 className="font-serif text-base font-bold">扫描页 OCR 设置</h3>
          {ocrCap && (
            <span className="rounded-full bg-[var(--qiandu-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--qiandu-muted)]">
              {ocrCap.available ? '已就绪' : (ocrCap.reason ?? '不可用')}
            </span>
          )}
        </div>
        <p className="text-xs text-[var(--qiandu-muted)]">
          当前主引擎：{primaryLabel} · 自动回退：{fallbackLabel}
          {settings && !settings.enabled ? '（已关闭自动 OCR）' : ''}
        </p>
      </div>
      <a
        href="#/settings/ocr"
        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)]"
      >
        前往 OCR 设置
        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
      </a>
    </section>
  );
}
