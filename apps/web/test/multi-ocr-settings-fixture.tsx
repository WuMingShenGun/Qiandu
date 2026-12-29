import { createRoot } from 'react-dom/client';
import {
  DEFAULT_CAPABILITY_LIMITS,
  type CapabilitiesResponse,
  type OcrEngineKind,
  type OcrSettingsView,
  type ParseJobSummary,
  type TestOcrConnectionResponse,
  type UpdateOcrSettingsRequest,
} from '@qiandu/shared';
import { OcrSettingsPanel } from '../src/components/OcrSettingsPanel.tsx';
import { OcrSummaryCard } from '../src/components/ocr-settings/OcrSummaryCard.tsx';
import { ImportProgressStep } from '../src/components/import-wizard/ImportProgressStep.tsx';
import { capabilitiesClient } from '../src/lib/capabilities-client.ts';
import { ocrClient } from '../src/lib/ocr-client.ts';

declare global {
  interface Window {
    mountSettings: () => void;
    mountSummary: () => void;
    mountProgress: (job: ParseJobSummary) => void;
    __lastSavePayload: UpdateOcrSettingsRequest | null;
    __lastRetryEngine: OcrEngineKind | undefined | null;
  }
}

let state: OcrSettingsView = {
  enabled: true,
  engine: 'paddleocr',
  primaryEngine: 'paddleocr',
  fallbackEngine: null,
  model: 'PP-OCRv6',
  baseUrl: 'https://paddleocr.aistudio-app.com',
  hasApiKey: true,
  apiKeyMasked: '****1111',
  dpi: 200,
  pollIntervalMs: 1000,
  timeoutMs: 120_000,
  paddleocr: {
    model: 'PP-OCRv6',
    baseUrl: 'https://paddleocr.aistudio-app.com',
    hasApiKey: true,
    apiKeyMasked: '****1111',
    pollIntervalMs: 1000,
    timeoutMs: 120_000,
  },
  mineru: {
    baseUrl: 'https://mineru.net',
    hasApiKey: false,
    apiKeyMasked: null,
    modelVersion: 'vlm',
    batchSize: 10,
    pollIntervalMs: 1000,
    timeoutMs: 120_000,
  },
  localPpocr: {
    tier: 'small',
    modelDir: '',
    mirrorUrl: 'https://www.modelscope.cn/models',
  },
  vision: {
    modelId: null,
    dpi: 150,
    concurrency: 2,
  },
  updatedAt: '2026-12-29T05:00:00.000Z',
};

const caps: CapabilitiesResponse = {
  generatedAt: '2026-12-29T05:00:00.000Z',
  authMode: 'none',
  aiEnabled: true,
  models: [],
  limits: DEFAULT_CAPABILITY_LIMITS,
  features: {
    ocr: { available: true, reason: null },
    prep: { available: false, reason: 'provider_not_configured' },
    checkpoint: { available: false, reason: 'provider_not_configured' },
    annotateClassify: { available: false, reason: 'provider_not_configured' },
    review: { available: false, reason: 'provider_not_configured' },
    freeChat: {
      available: false,
      reason: 'provider_not_configured',
      sub: {
        noteSearch: { available: false, reason: 'provider_not_configured' },
        webSearch: { available: false, reason: 'provider_not_configured' },
        semanticSearch: { available: false, reason: 'provider_not_configured' },
        pageControl: { available: false, reason: 'provider_not_configured' },
      },
    },
  },
};

window.__lastSavePayload = null;
window.__lastRetryEngine = null;

ocrClient.getSettings = async () => ({ settings: state });
ocrClient.updateSettings = async (patch) => {
  window.__lastSavePayload = patch;
  state = {
    ...state,
    enabled: patch.enabled ?? state.enabled,
    engine: patch.primaryEngine ?? state.primaryEngine,
    primaryEngine: patch.primaryEngine ?? state.primaryEngine,
    fallbackEngine:
      patch.fallbackEngine !== undefined
        ? patch.fallbackEngine
        : state.fallbackEngine,
    dpi: patch.dpi ?? state.dpi,
    paddleocr: {
      ...state.paddleocr,
      ...(patch.paddleocr
        ? {
            baseUrl: patch.paddleocr.baseUrl ?? state.paddleocr.baseUrl,
            model: patch.paddleocr.model ?? state.paddleocr.model,
            timeoutMs: patch.paddleocr.timeoutMs ?? state.paddleocr.timeoutMs,
            pollIntervalMs:
              patch.paddleocr.pollIntervalMs ?? state.paddleocr.pollIntervalMs,
            ...(patch.paddleocr.apiKey
              ? { hasApiKey: true, apiKeyMasked: '****new1' }
              : {}),
          }
        : {}),
    },
    mineru: {
      ...state.mineru,
      ...(patch.mineru
        ? {
            baseUrl: patch.mineru.baseUrl ?? state.mineru.baseUrl,
            modelVersion:
              patch.mineru.modelVersion ?? state.mineru.modelVersion,
            batchSize: patch.mineru.batchSize ?? state.mineru.batchSize,
            timeoutMs: patch.mineru.timeoutMs ?? state.mineru.timeoutMs,
            pollIntervalMs:
              patch.mineru.pollIntervalMs ?? state.mineru.pollIntervalMs,
            ...(patch.mineru.apiKey
              ? { hasApiKey: true, apiKeyMasked: '****2222' }
              : {}),
          }
        : {}),
    },
  };
  return { settings: state };
};
ocrClient.testConnection = async (): Promise<TestOcrConnectionResponse> => ({
  ok: false,
  engine: 'paddleocr',
  model: 'PP-OCRv6',
  latencyMs: 5000,
  errorCategory: 'upstream',
  message: 'Upstream request timed out after 5000ms',
});
capabilitiesClient.get = async () => caps;
capabilitiesClient.invalidate = () => {};

const root = createRoot(document.querySelector('main')!);

window.mountSettings = () => {
  root.render(<OcrSettingsPanel />);
};

window.mountSummary = () => {
  root.render(<OcrSummaryCard />);
};

window.mountProgress = (job: ParseJobSummary) => {
  root.render(
    <ImportProgressStep
      bookTitle="扫描测试书"
      job={job}
      busy={false}
      onCancel={() => {}}
      onRetry={(overrideEngine) => {
        window.__lastRetryEngine = overrideEngine;
      }}
      onReset={() => {}}
    />,
  );
};
