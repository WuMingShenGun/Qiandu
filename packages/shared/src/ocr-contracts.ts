import type { ErrorCategory } from './contracts.ts';
import type { ParseJobSummary } from './library-contracts.ts';

export const OCR_ENGINES = ['paddleocr'] as const;
export type OcrEngineKind = (typeof OCR_ENGINES)[number];

export const OCR_MODELS = ['PP-OCRv6', 'PaddleOCR-VL-1.8'] as const;
export type OcrModel = (typeof OCR_MODELS)[number];

export const DEFAULT_OCR_ENGINE: OcrEngineKind = 'paddleocr';
export const DEFAULT_OCR_MODEL: OcrModel = 'PP-OCRv6';
export const DEFAULT_PADDLEOCR_BASE_URL = 'https://paddleocr.aistudio-app.com';
export const DEFAULT_OCR_DPI = 200;
export const MIN_OCR_DPI = 72;
export const MAX_OCR_DPI = 600;
export const DEFAULT_OCR_POLL_INTERVAL_MS = 1000;
export const MIN_OCR_POLL_INTERVAL_MS = 20;
export const MAX_OCR_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_OCR_TIMEOUT_MS = 120_000;
export const MIN_OCR_TIMEOUT_MS = 100;
export const MAX_OCR_TIMEOUT_MS = 600_000;

export const OCR_API_ROUTES = {
  settings: '/v1/ocr/settings',
  test: '/v1/ocr/test',
} as const;

export function buildBookOcrRoute(bookId: string): string {
  return `/v1/books/${encodeURIComponent(bookId)}/ocr`;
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
  readonly model: OcrModel;
  readonly baseUrl: string;
  readonly hasApiKey: boolean;
  readonly apiKeyMasked: string | null;
  readonly dpi: number;
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
  readonly updatedAt: string;
}

export interface OcrSettingsResponse {
  readonly settings: OcrSettingsView;
}

export interface UpdateOcrSettingsRequest {
  readonly enabled?: boolean;
  readonly engine?: OcrEngineKind;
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
}

export interface TestOcrConnectionRequest {
  readonly engine?: OcrEngineKind;
  readonly model?: OcrModel;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
}

export interface TestOcrConnectionResponse {
  readonly ok: boolean;
  readonly engine: OcrEngineKind;
  readonly model: OcrModel;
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
