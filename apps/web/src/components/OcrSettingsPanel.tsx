import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  PlugZap,
  ScanText,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import {
  DEFAULT_OCR_ENGINE,
  OCR_ENGINES,
  OCR_ENGINE_LABELS,
  type CapabilitiesResponse,
  type OcrEngineKind,
  type OcrSettingsView,
  type TestOcrConnectionRequest,
  type TestOcrConnectionResponse,
  type UpdateOcrSettingsRequest,
} from '@qiandu/shared';
import { capabilitiesClient } from '../lib/capabilities-client.ts';
import { ocrClient } from '../lib/ocr-client.ts';
import {
  OcrEngineConfigSection,
  type OcrFormDraft,
} from './ocr-settings/OcrEngineConfigSection.tsx';
import { getOcrTroubleshootingHint } from './ocr-settings/ocr-error-hint.ts';
import {
  EMPTY_OCR_DRAFT,
  buildTestOcrPayload,
  buildUpdateOcrPayload,
  draftFromSettings,
} from './ocr-settings/ocr-form-utils.ts';

export function OcrSettingsPanel() {
  const [saved, setSaved] = useState<OcrSettingsView | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilitiesResponse | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<
    'save' | 'test' | 'clear' | null
  >(null);

  const [enabled, setEnabled] = useState(true);
  const [primaryEngine, setPrimaryEngine] =
    useState<OcrEngineKind>(DEFAULT_OCR_ENGINE);
  const [fallbackEngine, setFallbackEngine] = useState<OcrEngineKind | ''>('');
  const [configTab, setConfigTab] = useState<OcrEngineKind>(DEFAULT_OCR_ENGINE);
  const [draft, setDraft] = useState<OcrFormDraft>(EMPTY_OCR_DRAFT);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [testResult, setTestResult] =
    useState<TestOcrConnectionResponse | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      ocrClient.getSettings(controller.signal),
      capabilitiesClient.get({ signal: controller.signal }),
    ]).then(
      ([ocrRes, capsRes]) => {
        if (controller.signal.aborted) return;
        const s = ocrRes.settings;
        setSaved(s);
        setEnabled(s.enabled);
        setPrimaryEngine(s.primaryEngine);
        setFallbackEngine(s.fallbackEngine ?? '');
        setConfigTab(s.primaryEngine);
        setDraft(draftFromSettings(s));
        setCapabilities(capsRes);
        setLoading(false);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setErrorMessage(
          error instanceof Error ? error.message : '加载 OCR 配置失败。',
        );
        setLoading(false);
      },
    );
    return () => {
      controller.abort();
    };
  }, []);

  const updateDraft = <K extends keyof OcrFormDraft>(
    key: K,
    value: OcrFormDraft[K],
  ) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    setNoticeMessage(null);

    let payload: UpdateOcrSettingsRequest;
    try {
      payload = buildUpdateOcrPayload({
        enabled,
        primaryEngine,
        fallbackEngine,
        draft,
      });
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '表单参数校验失败。',
      );
      return;
    }

    setBusyAction('save');
    try {
      const hadPaddleKey = saved?.paddleocr.hasApiKey ?? false;
      const hadMineruKey = saved?.mineru.hasApiKey ?? false;
      const res = await ocrClient.updateSettings(payload);
      capabilitiesClient.invalidate();
      const freshCaps = await capabilitiesClient.get({ force: true });
      setSaved(res.settings);
      setPrimaryEngine(res.settings.primaryEngine);
      setFallbackEngine(res.settings.fallbackEngine ?? '');
      setDraft(draftFromSettings(res.settings));
      setCapabilities(freshCaps);
      const paddleCleared =
        hadPaddleKey &&
        !res.settings.paddleocr.hasApiKey &&
        draft.paddleApiKey.trim().length === 0;
      const mineruCleared =
        hadMineruKey &&
        !res.settings.mineru.hasApiKey &&
        draft.mineruApiKey.trim().length === 0;
      setNoticeMessage(
        paddleCleared || mineruCleared
          ? '服务地址源已切换，为防止密钥泄漏已仅清除变更引擎自身的旧密钥，请重新填写。'
          : 'OCR 配置已保存并立即生效。',
      );
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '保存 OCR 配置失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleClearCloudKey = async (target: 'paddleocr' | 'mineru') => {
    setErrorMessage(null);
    setNoticeMessage(null);
    setBusyAction('clear');
    try {
      const res = await ocrClient.updateSettings(
        target === 'paddleocr'
          ? { paddleocr: { apiKey: null } }
          : { mineru: { apiKey: null } },
      );
      capabilitiesClient.invalidate();
      const freshCaps = await capabilitiesClient.get({ force: true });
      setSaved(res.settings);
      setDraft((prev) => ({
        ...prev,
        ...(target === 'paddleocr'
          ? { paddleApiKey: '' }
          : { mineruApiKey: '' }),
      }));
      setCapabilities(freshCaps);
      setNoticeMessage(`已清除本地保存的 ${OCR_ENGINE_LABELS[target]} 密钥。`);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '清除密钥失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestConnection = async () => {
    setErrorMessage(null);
    setNoticeMessage(null);
    setTestResult(null);

    let payload: TestOcrConnectionRequest;
    try {
      payload = buildTestOcrPayload({ engine: configTab, saved, draft });
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '测试参数校验失败。',
      );
      return;
    }

    setBusyAction('test');
    try {
      const result = await ocrClient.testConnection(payload);
      setTestResult(result);
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : 'OCR 连通性测试请求失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-xs text-[var(--qiandu-muted)]">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        <span>正在加载 OCR 配置…</span>
      </div>
    );
  }

  const ocrCap = capabilities?.features.ocr;
  const testHint =
    testResult && !testResult.ok
      ? getOcrTroubleshootingHint(testResult.errorCategory, testResult.message)
      : null;

  return (
    <div className="space-y-5 font-sans text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ScanText
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h2 className="text-base font-semibold">OCR 扫描识别配置</h2>
        </div>
        {ocrCap && (
          <span className="rounded-full bg-[var(--qiandu-paper)] px-2.5 py-0.5 font-mono text-xs text-[var(--qiandu-muted)]">
            OCR 状态：
            {ocrCap.available ? 'available' : (ocrCap.reason ?? 'unavailable')}
          </span>
        )}
      </div>

      {noticeMessage && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] p-3 text-xs text-[var(--qiandu-ok-text)]"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{noticeMessage}</span>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] p-3 text-xs text-[var(--qiandu-warn-text)]"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      {testResult && (
        <div
          role={testResult.ok ? 'status' : 'alert'}
          className={`flex items-start gap-2 rounded-xl border p-3 text-xs ${
            testResult.ok
              ? 'border-[var(--qiandu-ok-border)] bg-[var(--qiandu-ok-bg)] text-[var(--qiandu-ok-text)]'
              : 'border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] text-[var(--qiandu-warn-text)]'
          }`}
        >
          {testResult.ok ? (
            <CheckCircle2
              className="mt-0.5 h-4 w-4 shrink-0"
              aria-hidden="true"
            />
          ) : (
            <AlertCircle
              className="mt-0.5 h-4 w-4 shrink-0"
              aria-hidden="true"
            />
          )}
          <div className="space-y-0.5">
            <p className="font-medium">
              {testResult.ok
                ? `连通性测试通过（${OCR_ENGINE_LABELS[testResult.engine]}，${testResult.latencyMs}ms）`
                : `连通性测试失败（分类：${testResult.errorCategory ?? 'network'}）`}
            </p>
            <p>{testResult.message}</p>
            {testHint && <p className="opacity-90">{testHint}</p>}
          </div>
        </div>
      )}

      <form
        onSubmit={(event) => void handleSave(event)}
        className="space-y-4 rounded-xl border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-4"
      >
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium">启用扫描页自动 OCR</p>
            <p className="text-xs text-[var(--qiandu-muted)]">
              关闭后扫描页仅保留原版图片阅读；纯本地 OCR 可在隐私书籍与全局 AI
              关闭时继续使用。
            </p>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            {enabled ? '已开启' : '已关闭'}
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">
              主 OCR 引擎（四选一）
            </span>
            <select
              value={primaryEngine}
              onChange={(e) => {
                const next = e.target.value as OcrEngineKind;
                setPrimaryEngine(next);
                setConfigTab(next);
                if (fallbackEngine === next) {
                  setFallbackEngine('');
                }
              }}
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
            >
              {OCR_ENGINES.map((kind) => (
                <option key={kind} value={kind}>
                  {OCR_ENGINE_LABELS[kind]}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-[var(--qiandu-muted)]">
              失败自动回退引擎（连续失败 2 次自动熔断）
            </span>
            <select
              value={fallbackEngine}
              onChange={(e) =>
                setFallbackEngine(e.target.value as OcrEngineKind | '')
              }
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
            >
              <option value="">不启用自动回退</option>
              {OCR_ENGINES.map((kind) => (
                <option
                  key={kind}
                  value={kind}
                  disabled={kind === primaryEngine}
                >
                  {OCR_ENGINE_LABELS[kind]}
                  {kind === primaryEngine ? '（与主引擎相同）' : ''}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {OCR_ENGINES.map((kind) => (
              <button
                key={kind}
                type="button"
                onClick={() => setConfigTab(kind)}
                className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                  configTab === kind
                    ? 'border-[var(--qiandu-accent)] bg-[var(--qiandu-wash)] text-[var(--qiandu-accent)]'
                    : 'border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-muted)] hover:text-[var(--qiandu-ink)]'
                }`}
              >
                {OCR_ENGINE_LABELS[kind]}
              </button>
            ))}
          </div>

          <OcrEngineConfigSection
            engine={configTab}
            saved={saved}
            draft={draft}
            busy={busyAction !== null}
            onChange={updateDraft}
            onClearCloudKey={(target) => void handleClearCloudKey(target)}
          />
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => void handleTestConnection()}
            disabled={busyAction !== null}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] transition hover:bg-[var(--qiandu-wash)] disabled:opacity-50"
          >
            {busyAction === 'test' ? (
              <Loader2
                className="h-3.5 w-3.5 animate-spin"
                aria-hidden="true"
              />
            ) : (
              <PlugZap className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            连通性测试
          </button>

          <button
            type="submit"
            disabled={busyAction !== null}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] transition hover:opacity-90 disabled:opacity-50"
          >
            {busyAction === 'save' && (
              <Loader2
                className="h-3.5 w-3.5 animate-spin"
                aria-hidden="true"
              />
            )}
            保存设置
          </button>
        </div>
      </form>
    </div>
  );
}
