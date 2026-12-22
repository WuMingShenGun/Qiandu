import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  PlugZap,
  ScanText,
  Trash2,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import {
  DEFAULT_OCR_DPI,
  DEFAULT_OCR_ENGINE,
  DEFAULT_OCR_MODEL,
  DEFAULT_PADDLEOCR_BASE_URL,
  MAX_OCR_DPI,
  MIN_OCR_DPI,
  type CapabilitiesResponse,
  type OcrEngineKind,
  type OcrModel,
  type OcrSettingsView,
  type TestOcrConnectionRequest,
  type TestOcrConnectionResponse,
} from '@qiandu/shared';
import { capabilitiesClient } from '../lib/capabilities-client.ts';
import { ocrClient } from '../lib/ocr-client.ts';

const OCR_ENGINE_OPTIONS: ReadonlyArray<{
  readonly value: OcrEngineKind;
  readonly label: string;
  readonly hint: string;
}> = [
  {
    value: 'paddleocr',
    label: 'PaddleOCR（官方异步 v2 API / 自部署兼容）',
    hint: '可插拔 OCR 引擎默认实现；仅填写 API Key 即可使用官方默认服务地址，也可切换至自部署地址。',
  },
];

const OCR_MODEL_OPTIONS: ReadonlyArray<{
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

function normalizeCompareUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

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
  const [engine, setEngine] = useState<OcrEngineKind>(DEFAULT_OCR_ENGINE);
  const [baseUrl, setBaseUrl] = useState<string>(DEFAULT_PADDLEOCR_BASE_URL);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [model, setModel] = useState<OcrModel>(DEFAULT_OCR_MODEL);
  const [dpi, setDpi] = useState(String(DEFAULT_OCR_DPI));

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
        if (controller.signal.aborted) {
          return;
        }
        const s = ocrRes.settings;
        setSaved(s);
        setEnabled(s.enabled);
        setEngine(s.engine);
        setBaseUrl(s.baseUrl || DEFAULT_PADDLEOCR_BASE_URL);
        setModel(s.model);
        setDpi(String(s.dpi));
        setCapabilities(capsRes);
        setLoading(false);
      },
      (error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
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

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);
    setNoticeMessage(null);

    const parsedDpi = Number(dpi);
    if (
      !Number.isInteger(parsedDpi) ||
      parsedDpi < MIN_OCR_DPI ||
      parsedDpi > MAX_OCR_DPI
    ) {
      setErrorMessage(
        `渲染 DPI 须为 ${MIN_OCR_DPI} 到 ${MAX_OCR_DPI} 之间的整数。`,
      );
      return;
    }

    setBusyAction('save');
    try {
      const trimmedKey = apiKeyInput.trim();
      const targetBaseUrl = baseUrl.trim() || DEFAULT_PADDLEOCR_BASE_URL;
      const hadSavedKey = saved?.hasApiKey ?? false;
      const res = await ocrClient.updateSettings({
        enabled,
        engine,
        model,
        baseUrl: targetBaseUrl,
        dpi: parsedDpi,
        ...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
      });
      capabilitiesClient.invalidate();
      const freshCaps = await capabilitiesClient.get({ force: true });
      setSaved(res.settings);
      setEngine(res.settings.engine);
      setBaseUrl(res.settings.baseUrl || DEFAULT_PADDLEOCR_BASE_URL);
      setDpi(String(res.settings.dpi));
      setApiKeyInput('');
      setCapabilities(freshCaps);
      setNoticeMessage(
        hadSavedKey && !res.settings.hasApiKey && trimmedKey.length === 0
          ? '服务地址源已切换，为防止密钥泄漏已自动清除旧 API Key，请重新填写新地址对应的密钥。'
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

  const handleClearKey = async () => {
    setErrorMessage(null);
    setNoticeMessage(null);
    setBusyAction('clear');
    try {
      const res = await ocrClient.updateSettings({ apiKey: null });
      capabilitiesClient.invalidate();
      const freshCaps = await capabilitiesClient.get({ force: true });
      setSaved(res.settings);
      setApiKeyInput('');
      setCapabilities(freshCaps);
      setNoticeMessage('已清除本地保存的 OCR API Key。');
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : '清除 OCR API Key 失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestConnection = async () => {
    setErrorMessage(null);
    setNoticeMessage(null);
    setTestResult(null);

    const trimmedBase = normalizeCompareUrl(
      baseUrl.trim() || DEFAULT_PADDLEOCR_BASE_URL,
    );
    const savedBase = normalizeCompareUrl(
      saved?.baseUrl || DEFAULT_PADDLEOCR_BASE_URL,
    );
    const trimmedKey = apiKeyInput.trim();
    const baseUrlChanged = trimmedBase !== savedBase;

    if (trimmedBase.length === 0) {
      setErrorMessage('请先填写 OCR 服务地址（baseUrl）。');
      return;
    }
    if (baseUrlChanged && trimmedKey.length === 0) {
      setErrorMessage(
        '服务地址与已保存配置不同，出于密钥防泄漏保护，请同时填写对应的 API Key 后再测试。',
      );
      return;
    }

    setBusyAction('test');
    try {
      const payload: TestOcrConnectionRequest = {
        engine,
        model,
        baseUrl: trimmedBase,
        ...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
      };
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

  return (
    <div className="space-y-5 font-sans text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ScanText
            className="h-4 w-4 text-[var(--qiandu-accent)]"
            aria-hidden="true"
          />
          <h2 className="text-base font-semibold">PaddleOCR 扫描识别配置</h2>
        </div>
        {ocrCap && (
          <span className="rounded-full bg-[var(--qiandu-paper)] px-2.5 py-0.5 font-mono text-xs text-[var(--qiandu-muted)]">
            OCR 能力：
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
                ? `连通性测试通过（${testResult.latencyMs}ms）`
                : `连通性测试失败（分类：${testResult.errorCategory ?? 'network'}）`}
            </p>
            <p>{testResult.message}</p>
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
              关闭后扫描页将优雅降级为纯本地阅读（能力码：feature_disabled），原生文字层不受影响。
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

        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            OCR 引擎（可插拔架构）
          </span>
          <select
            value={engine}
            onChange={(e) => setEngine(e.target.value as OcrEngineKind)}
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
          >
            {OCR_ENGINE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <p className="text-[11px] text-[var(--qiandu-muted)]">
            {OCR_ENGINE_OPTIONS.find((opt) => opt.value === engine)?.hint}
          </p>
        </label>

        <label className="block space-y-1">
          <span className="text-xs text-[var(--qiandu-muted)]">
            PaddleOCR 服务地址（baseUrl，默认官方接口，支持自定义覆盖）
          </span>
          <input
            type="url"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder={DEFAULT_PADDLEOCR_BASE_URL}
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
          />
        </label>

        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-[var(--qiandu-muted)]">
              API Key（服务端 AES-256-GCM 加密存储，接口仅返回末 4 位）
            </span>
            <a
              href="https://aistudio.baidu.com/paddleocr"
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-[var(--qiandu-accent)] hover:underline"
            >
              获取 API Key ↗
            </a>
            {saved?.hasApiKey && (
              <div className="flex items-center gap-2">
                <span className="rounded bg-[var(--qiandu-wash)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--qiandu-accent)]">
                  已配置 {saved.apiKeyMasked ?? '****'}
                </span>
                <button
                  type="button"
                  onClick={() => void handleClearKey()}
                  disabled={busyAction !== null}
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
            value={apiKeyInput}
            onChange={(e) => setApiKeyInput(e.target.value)}
            placeholder={
              saved?.hasApiKey
                ? '留空保留当前加密密钥，输入新密钥将覆盖'
                : '输入 PaddleOCR API Key / Access Token'
            }
            autoComplete="off"
            className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block space-y-1 sm:col-span-2">
            <span className="text-xs text-[var(--qiandu-muted)]">识别模型</span>
            <select
              value={model}
              onChange={(e) => setModel(e.target.value as OcrModel)}
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 text-xs outline-none focus:border-[var(--qiandu-accent)]"
            >
              {OCR_MODEL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <p className="text-[11px] text-[var(--qiandu-muted)]">
              {OCR_MODEL_OPTIONS.find((opt) => opt.value === model)?.hint}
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
              value={dpi}
              onChange={(e) => setDpi(e.target.value)}
              className="w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-3 py-1.5 font-mono text-xs outline-none focus:border-[var(--qiandu-accent)]"
            />
          </label>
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
