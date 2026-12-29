import type { ErrorCategory } from './contracts.ts';
import type { ParseJobSummary } from './library-contracts.ts';

export const OCR_ENGINES = [
  'local_ppocr',
  'paddleocr',
  'mineru',
  'vision',
] as const;
export type OcrEngineKind = (typeof OCR_ENGINES)[number];

export const OCR_ENGINE_LABELS: Readonly<Record<OcrEngineKind, string>> = {
  local_ppocr: '本地 PP-OCRv6',
  paddleocr: 'PaddleOCR',
  mineru: 'MinerU 4.5',
  vision: '视觉模型 OCR',
};

export const OCR_MODELS = ['PP-OCRv6', 'PaddleOCR-VL-1.8'] as const;
export type OcrModel = (typeof OCR_MODELS)[number];

export const LOCAL_PPOCR_TIERS = ['small', 'medium'] as const;
export type LocalPpocrTier = (typeof LOCAL_PPOCR_TIERS)[number];

export const DEFAULT_OCR_ENGINE: OcrEngineKind = 'paddleocr';
export const DEFAULT_OCR_MODEL: OcrModel = 'PP-OCRv6';
export const DEFAULT_PADDLEOCR_BASE_URL = 'https://paddleocr.aistudio-app.com';
export const DEFAULT_MINERU_BASE_URL = 'https://mineru.net';
export const DEFAULT_MINERU_MODEL_VERSION = 'vlm';
export const DEFAULT_MINERU_BATCH_SIZE = 10;
export const MIN_MINERU_BATCH_SIZE = 1;
export const MAX_MINERU_BATCH_SIZE = 50;
export const DEFAULT_LOCAL_PPOCR_TIER: LocalPpocrTier = 'small';
export const DEFAULT_LOCAL_PPOCR_MIRROR_URL =
  'https://www.modelscope.cn/models';
export const DEFAULT_VISION_OCR_DPI = 150;
export const DEFAULT_VISION_OCR_CONCURRENCY = 2;
export const MIN_VISION_OCR_CONCURRENCY = 1;
export const MAX_VISION_OCR_CONCURRENCY = 5;
export const DEFAULT_OCR_DPI = 200;
export const MIN_OCR_DPI = 72;
export const MAX_OCR_DPI = 600;
export const DEFAULT_OCR_POLL_INTERVAL_MS = 1000;
export const MIN_OCR_POLL_INTERVAL_MS = 20;
export const MAX_OCR_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_OCR_TIMEOUT_MS = 120_000;
export const MIN_OCR_TIMEOUT_MS = 100;
export const MAX_OCR_TIMEOUT_MS = 600_000;

export const MINERU_API_KEY_URL = 'https://mineru.net/apiManage/token';
export const PADDLEOCR_API_KEY_URL = 'https://aistudio.baidu.com/paddleocr';

export const OCR_API_ROUTES = {
  settings: '/v1/ocr/settings',
  test: '/v1/ocr/test',
  localModels: '/v1/ocr/local-models',
  localModelsDownload: '/v1/ocr/local-models/download',
  localModelsCancel: '/v1/ocr/local-models/cancel',
} as const;

export function buildBookOcrRoute(bookId: string): string {
  return `/v1/books/${encodeURIComponent(bookId)}/ocr`;
}

export function buildLocalModelTierRoute(tier: LocalPpocrTier): string {
  return `/v1/ocr/local-models/${encodeURIComponent(tier)}`;
}

export interface OcrWordBox {
  readonly index: number;
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  /** Normalized [0..1] top-left X coordinate relative to page width. */
  readonly x: number;
  /** Normalized [0..1] top-left Y coordinate relative to page height. */
  readonly y: number;
  /** Normalized [0..1] width relative to page width. */
  readonly width: number;
  /** Normalized [0..1] height relative to page height. */
  readonly height: number;
  /** Optional normalized 4-point polygon [[x, y], ...] in [0..1] page ratios. */
  readonly polygon?: readonly (readonly [number, number])[];
  readonly confidence?: number;
}

export interface OcrSettingsView {
  readonly enabled: boolean;
  readonly engine: OcrEngineKind;
  readonly primaryEngine: OcrEngineKind;
  readonly fallbackEngine: OcrEngineKind | null;
  readonly model: OcrModel;
  readonly baseUrl: string;
  readonly hasApiKey: boolean;
  readonly apiKeyMasked: string | null;
  readonly dpi: number;
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
  readonly paddleocr: {
    readonly model: OcrModel;
    readonly baseUrl: string;
    readonly hasApiKey: boolean;
    readonly apiKeyMasked: string | null;
    readonly pollIntervalMs: number;
    readonly timeoutMs: number;
  };
  readonly mineru: {
    readonly baseUrl: string;
    readonly hasApiKey: boolean;
    readonly apiKeyMasked: string | null;
    readonly modelVersion: string;
    readonly batchSize: number;
    readonly pollIntervalMs: number;
    readonly timeoutMs: number;
  };
  readonly localPpocr: {
    readonly tier: LocalPpocrTier;
    readonly modelDir: string;
    readonly mirrorUrl: string;
  };
  readonly vision: {
    readonly modelId: string | null;
    readonly dpi: number;
    readonly concurrency: number;
  };
  readonly updatedAt: string;
}

export interface OcrSettingsResponse {
  readonly settings: OcrSettingsView;
}

export interface UpdateOcrSettingsRequest {
  readonly enabled?: boolean;
  readonly engine?: OcrEngineKind;
  readonly primaryEngine?: OcrEngineKind;
  readonly fallbackEngine?: OcrEngineKind | null;
  readonly model?: OcrModel;
  readonly baseUrl?: string;
  /**
   * Omit (`undefined`) to preserve the stored API key.
   * Pass a non-empty string to replace it, or `null` / `""` to clear it.
   */
  readonly apiKey?: string | null;
  readonly dpi?: number;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly paddleocr?: {
    readonly model?: OcrModel;
    readonly baseUrl?: string;
    readonly apiKey?: string | null;
    readonly pollIntervalMs?: number;
    readonly timeoutMs?: number;
  };
  readonly mineru?: {
    readonly baseUrl?: string;
    readonly apiKey?: string | null;
    readonly modelVersion?: string;
    readonly batchSize?: number;
    readonly pollIntervalMs?: number;
    readonly timeoutMs?: number;
  };
  readonly localPpocr?: {
    readonly tier?: LocalPpocrTier;
    readonly modelDir?: string;
    readonly mirrorUrl?: string;
  };
  readonly vision?: {
    readonly modelId?: string | null;
    readonly dpi?: number;
    readonly concurrency?: number;
  };
}

export interface TestOcrConnectionRequest {
  readonly engine?: OcrEngineKind;
  readonly model?: OcrModel;
  readonly modelVersion?: string;
  readonly tier?: LocalPpocrTier;
  readonly modelDir?: string;
  readonly modelId?: string | null;
  readonly concurrency?: number;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
}

export interface TestOcrConnectionResponse {
  readonly ok: boolean;
  readonly engine: OcrEngineKind;
  readonly model: string;
  readonly latencyMs: number;
  readonly message: string;
  readonly errorCategory?: ErrorCategory;
}

export interface TriggerBookOcrRequest {
  readonly pages?: readonly number[];
}

export interface TriggerBookOcrResponse {
  readonly bookId: string;
  readonly targetPages: readonly number[];
  readonly job: ParseJobSummary;
}

export type LocalPpocrModelSource =
  'custom' | 'derived' | 'bundled' | 'missing';

type LocalPpocrDownloadState =
  'idle' | 'downloading' | 'verifying' | 'completed' | 'canceled' | 'error';

export interface LocalPpocrDownloadStatus {
  readonly state: LocalPpocrDownloadState;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly percent: number;
  readonly currentFile: string | null;
  readonly error: string | null;
  readonly updatedAt: string | null;
}

export interface LocalPpocrTierStatus {
  readonly tier: LocalPpocrTier;
  readonly displayName: string;
  readonly ready: boolean;
  readonly source: LocalPpocrModelSource;
  readonly activeDir: string | null;
  readonly derivedPresent: boolean;
  readonly bundledPresent: boolean;
  readonly totalBytes: number;
  readonly installedBytes: number;
  readonly download: LocalPpocrDownloadStatus;
}

export interface LocalModelsStatusResponse {
  readonly runtimeReady: boolean;
  readonly runtimePath: string | null;
  readonly runtimeVersion: string | null;
  readonly defaultMirrorUrl: string;
  readonly tiers: readonly LocalPpocrTierStatus[];
}

export interface DownloadLocalModelRequest {
  readonly tier: LocalPpocrTier;
  readonly mirrorUrl?: string;
}

export interface LocalModelDownloadResponse {
  readonly tier: LocalPpocrTier;
  readonly download: LocalPpocrDownloadStatus;
  readonly status: LocalModelsStatusResponse;
}

export interface CancelLocalModelDownloadRequest {
  readonly tier?: LocalPpocrTier;
}
