import {
  DEFAULT_LOCAL_PPOCR_MIRROR_URL,
  DEFAULT_LOCAL_PPOCR_TIER,
  DEFAULT_MINERU_BASE_URL,
  DEFAULT_MINERU_BATCH_SIZE,
  DEFAULT_MINERU_MODEL_VERSION,
  DEFAULT_OCR_DPI,
  DEFAULT_OCR_MODEL,
  DEFAULT_OCR_POLL_INTERVAL_MS,
  DEFAULT_OCR_TIMEOUT_MS,
  DEFAULT_PADDLEOCR_BASE_URL,
  DEFAULT_VISION_OCR_CONCURRENCY,
  DEFAULT_VISION_OCR_DPI,
  MAX_MINERU_BATCH_SIZE,
  MAX_OCR_DPI,
  MAX_OCR_POLL_INTERVAL_MS,
  MAX_OCR_TIMEOUT_MS,
  MAX_VISION_OCR_CONCURRENCY,
  MIN_MINERU_BATCH_SIZE,
  MIN_OCR_DPI,
  MIN_OCR_POLL_INTERVAL_MS,
  MIN_OCR_TIMEOUT_MS,
  MIN_VISION_OCR_CONCURRENCY,
  type OcrEngineKind,
  type OcrSettingsView,
  type TestOcrConnectionRequest,
  type UpdateOcrSettingsRequest,
} from '@qiandu/shared';
import type { OcrFormDraft } from './OcrEngineConfigSection.tsx';

function normalizeCompareUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function draftFromSettings(s: OcrSettingsView): OcrFormDraft {
  return {
    paddleBaseUrl: s.paddleocr.baseUrl || DEFAULT_PADDLEOCR_BASE_URL,
    paddleApiKey: '',
    paddleModel: s.paddleocr.model || DEFAULT_OCR_MODEL,
    paddleDpi: String(s.dpi || DEFAULT_OCR_DPI),
    paddleTimeoutSec: String(
      Math.max(1, Math.round(s.paddleocr.timeoutMs / 1000)),
    ),
    paddlePollMs: String(s.paddleocr.pollIntervalMs),
    mineruBaseUrl: s.mineru.baseUrl || DEFAULT_MINERU_BASE_URL,
    mineruApiKey: '',
    mineruModelVersion: s.mineru.modelVersion || DEFAULT_MINERU_MODEL_VERSION,
    mineruBatchSize: String(s.mineru.batchSize),
    mineruTimeoutSec: String(
      Math.max(1, Math.round(s.mineru.timeoutMs / 1000)),
    ),
    mineruPollMs: String(s.mineru.pollIntervalMs),
    localTier: s.localPpocr.tier || DEFAULT_LOCAL_PPOCR_TIER,
    localModelDir: s.localPpocr.modelDir ?? '',
    localMirrorUrl: s.localPpocr.mirrorUrl || DEFAULT_LOCAL_PPOCR_MIRROR_URL,
    visionModelId: s.vision.modelId ?? '',
    visionDpi: String(s.vision.dpi || DEFAULT_VISION_OCR_DPI),
    visionConcurrency: String(
      s.vision.concurrency || DEFAULT_VISION_OCR_CONCURRENCY,
    ),
  };
}

export const EMPTY_OCR_DRAFT: OcrFormDraft = {
  paddleBaseUrl: DEFAULT_PADDLEOCR_BASE_URL,
  paddleApiKey: '',
  paddleModel: DEFAULT_OCR_MODEL,
  paddleDpi: String(DEFAULT_OCR_DPI),
  paddleTimeoutSec: String(Math.round(DEFAULT_OCR_TIMEOUT_MS / 1000)),
  paddlePollMs: String(DEFAULT_OCR_POLL_INTERVAL_MS),
  mineruBaseUrl: DEFAULT_MINERU_BASE_URL,
  mineruApiKey: '',
  mineruModelVersion: DEFAULT_MINERU_MODEL_VERSION,
  mineruBatchSize: String(DEFAULT_MINERU_BATCH_SIZE),
  mineruTimeoutSec: String(Math.round(DEFAULT_OCR_TIMEOUT_MS / 1000)),
  mineruPollMs: String(DEFAULT_OCR_POLL_INTERVAL_MS),
  localTier: DEFAULT_LOCAL_PPOCR_TIER,
  localModelDir: '',
  localMirrorUrl: DEFAULT_LOCAL_PPOCR_MIRROR_URL,
  visionModelId: '',
  visionDpi: String(DEFAULT_VISION_OCR_DPI),
  visionConcurrency: String(DEFAULT_VISION_OCR_CONCURRENCY),
};

function parseIntInRange(
  raw: string,
  label: string,
  min: number,
  max: number,
): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label}须为 ${min} 到 ${max} 之间的整数。`);
  }
  return n;
}

export function buildUpdateOcrPayload(params: {
  readonly enabled: boolean;
  readonly primaryEngine: OcrEngineKind;
  readonly fallbackEngine: OcrEngineKind | '';
  readonly draft: OcrFormDraft;
}): UpdateOcrSettingsRequest {
  const { enabled, primaryEngine, fallbackEngine, draft } = params;
  if (fallbackEngine !== '' && fallbackEngine === primaryEngine) {
    throw new Error('回退 OCR 引擎不能与主引擎相同。');
  }
  const minTimeoutSec = Math.max(1, Math.ceil(MIN_OCR_TIMEOUT_MS / 1000));
  const maxTimeoutSec = Math.floor(MAX_OCR_TIMEOUT_MS / 1000);
  const paddleKey = draft.paddleApiKey.trim();
  const mineruKey = draft.mineruApiKey.trim();

  return {
    enabled,
    primaryEngine,
    fallbackEngine: fallbackEngine === '' ? null : fallbackEngine,
    dpi: parseIntInRange(
      draft.paddleDpi,
      '光栅化 DPI',
      MIN_OCR_DPI,
      MAX_OCR_DPI,
    ),
    paddleocr: {
      model: draft.paddleModel,
      baseUrl: draft.paddleBaseUrl.trim() || DEFAULT_PADDLEOCR_BASE_URL,
      pollIntervalMs: parseIntInRange(
        draft.paddlePollMs,
        'PaddleOCR 轮询间隔',
        MIN_OCR_POLL_INTERVAL_MS,
        MAX_OCR_POLL_INTERVAL_MS,
      ),
      timeoutMs:
        parseIntInRange(
          draft.paddleTimeoutSec,
          'PaddleOCR 超时时间',
          minTimeoutSec,
          maxTimeoutSec,
        ) * 1000,
      ...(paddleKey.length > 0 ? { apiKey: paddleKey } : {}),
    },
    mineru: {
      baseUrl: draft.mineruBaseUrl.trim() || DEFAULT_MINERU_BASE_URL,
      modelVersion:
        draft.mineruModelVersion.trim() || DEFAULT_MINERU_MODEL_VERSION,
      batchSize: parseIntInRange(
        draft.mineruBatchSize,
        'MinerU 单批页数',
        MIN_MINERU_BATCH_SIZE,
        MAX_MINERU_BATCH_SIZE,
      ),
      pollIntervalMs: parseIntInRange(
        draft.mineruPollMs,
        'MinerU 轮询间隔',
        MIN_OCR_POLL_INTERVAL_MS,
        MAX_OCR_POLL_INTERVAL_MS,
      ),
      timeoutMs:
        parseIntInRange(
          draft.mineruTimeoutSec,
          'MinerU 超时时间',
          minTimeoutSec,
          maxTimeoutSec,
        ) * 1000,
      ...(mineruKey.length > 0 ? { apiKey: mineruKey } : {}),
    },
    localPpocr: {
      tier: draft.localTier,
      modelDir: draft.localModelDir.trim(),
      mirrorUrl: draft.localMirrorUrl.trim() || DEFAULT_LOCAL_PPOCR_MIRROR_URL,
    },
    vision: {
      modelId: draft.visionModelId.trim() || null,
      dpi: parseIntInRange(
        draft.visionDpi,
        '视觉模型渲染 DPI',
        MIN_OCR_DPI,
        MAX_OCR_DPI,
      ),
      concurrency: parseIntInRange(
        draft.visionConcurrency,
        '视觉模型页级并发数',
        MIN_VISION_OCR_CONCURRENCY,
        MAX_VISION_OCR_CONCURRENCY,
      ),
    },
  };
}

export function buildTestOcrPayload(params: {
  readonly engine: OcrEngineKind;
  readonly saved: OcrSettingsView | null;
  readonly draft: OcrFormDraft;
}): TestOcrConnectionRequest {
  const { engine, saved, draft } = params;
  if (engine === 'paddleocr') {
    const trimmedBase = normalizeCompareUrl(
      draft.paddleBaseUrl.trim() || DEFAULT_PADDLEOCR_BASE_URL,
    );
    const savedBase = normalizeCompareUrl(
      saved?.paddleocr.baseUrl || DEFAULT_PADDLEOCR_BASE_URL,
    );
    const trimmedKey = draft.paddleApiKey.trim();
    if (trimmedBase !== savedBase && trimmedKey.length === 0) {
      throw new Error(
        'PaddleOCR 服务地址与已保存配置不同，出于密钥防泄漏保护，请同时填写对应 API Key 后再测试。',
      );
    }
    return {
      engine: 'paddleocr',
      model: draft.paddleModel,
      baseUrl: trimmedBase,
      ...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
    };
  }
  if (engine === 'mineru') {
    const trimmedBase = normalizeCompareUrl(
      draft.mineruBaseUrl.trim() || DEFAULT_MINERU_BASE_URL,
    );
    const savedBase = normalizeCompareUrl(
      saved?.mineru.baseUrl || DEFAULT_MINERU_BASE_URL,
    );
    const trimmedKey = draft.mineruApiKey.trim();
    if (trimmedBase !== savedBase && trimmedKey.length === 0) {
      throw new Error(
        'MinerU 服务地址与已保存配置不同，出于密钥防泄漏保护，请同时填写对应 Token 后再测试。',
      );
    }
    return {
      engine: 'mineru',
      modelVersion:
        draft.mineruModelVersion.trim() || DEFAULT_MINERU_MODEL_VERSION,
      baseUrl: trimmedBase,
      ...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
    };
  }
  if (engine === 'local_ppocr') {
    return {
      engine: 'local_ppocr',
      tier: draft.localTier,
      modelDir: draft.localModelDir.trim(),
    };
  }
  return {
    engine: 'vision',
    modelId: draft.visionModelId.trim() || null,
  };
}
