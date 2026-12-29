import {
  OCR_ENGINE_LABELS,
  type ApiErrorCode,
  type ErrorCategory,
  type LocalPpocrTier,
  type OcrEngineKind,
  type OcrModel,
  type OcrWordBox,
  type PdfParagraph,
} from '@qiandu/shared';

export class OcrEngineError extends Error {
  readonly category: ErrorCategory;
  readonly code: ApiErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly isAbort: boolean;
  readonly isTimeout: boolean;

  constructor(options: {
    readonly message: string;
    readonly category: ErrorCategory;
    readonly code?: ApiErrorCode;
    readonly retryable?: boolean;
    readonly statusCode?: number;
    readonly isAbort?: boolean;
    readonly isTimeout?: boolean;
  }) {
    super(options.message);
    this.name = 'OcrEngineError';
    this.category = options.category;
    this.code = options.code ?? defaultErrorCodeForCategory(options.category);
    this.retryable = options.retryable ?? false;
    this.statusCode = options.statusCode;
    this.isAbort = options.isAbort ?? false;
    this.isTimeout = options.isTimeout ?? false;
  }
}

function defaultErrorCodeForCategory(category: ErrorCategory): ApiErrorCode {
  switch (category) {
    case 'auth':
      return 'UNAUTHORIZED';
    case 'model_unavailable':
      return 'MODEL_UNAVAILABLE';
    case 'upstream':
      return 'UPSTREAM_ERROR';
    case 'task_failed':
      return 'TASK_FAILED';
    case 'network':
      return 'UPSTREAM_ERROR';
  }
}

export interface OcrRuntimeConfig {
  readonly engine: OcrEngineKind;
  readonly model: OcrModel;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
  readonly dpi?: number;
  readonly modelVersion?: string;
  readonly batchSize?: number;
  readonly tier?: LocalPpocrTier;
  readonly modelDir?: string;
  readonly mirrorUrl?: string;
  readonly modelId?: string | null;
  readonly concurrency?: number;
}

export interface OcrRecognizePageInput {
  readonly bookId?: string;
  readonly imageBytes: Uint8Array;
  readonly mimeType: 'image/png';
  readonly filename: string;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly config: OcrRuntimeConfig;
}

export interface OcrRecognizePageResult {
  readonly canonicalText: string;
  readonly paragraphs: readonly PdfParagraph[];
  readonly wordBoxes: readonly OcrWordBox[];
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly model: string;
  readonly jobId?: string;
}

export interface OcrRecognizeBatchInput {
  readonly pages: readonly OcrRecognizePageInput[];
  readonly config: OcrRuntimeConfig;
}

export type OcrRecognizeBatchItemResult =
  | { readonly ok: true; readonly result: OcrRecognizePageResult }
  | { readonly ok: false; readonly error: OcrEngineError };

export interface OcrTestConnectionResult {
  readonly ok: boolean;
  readonly engine: OcrEngineKind;
  readonly model: string;
  readonly latencyMs: number;
  readonly message: string;
  readonly errorCategory?: ErrorCategory;
}

export interface OcrEngine {
  readonly kind: OcrEngineKind;
  /** Optional readiness hook used by local_ppocr / vision / mineru adapters. */
  isConfigured?(config: OcrRuntimeConfig): boolean;
  recognizePage(
    input: OcrRecognizePageInput,
    signal?: AbortSignal,
  ): Promise<OcrRecognizePageResult>;
  /** Optional batch recognition hook (e.g., MinerU 4.5 presigned multi-page batches). */
  recognizeBatch?(
    input: OcrRecognizeBatchInput,
    signal?: AbortSignal,
  ): Promise<readonly OcrRecognizeBatchItemResult[]>;
  testConnection(
    config: OcrRuntimeConfig,
    signal?: AbortSignal,
  ): Promise<OcrTestConnectionResult>;
}

export type OcrEngineRegistry = Partial<Record<OcrEngineKind, OcrEngine>>;

function createUnavailableOcrEngine(kind: OcrEngineKind): OcrEngine {
  const label = OCR_ENGINE_LABELS[kind];
  const message = `${label} 引擎适配器尚未就绪，请先在「设置 → OCR 设置」中切换其他已就绪引擎。`;
  return {
    kind,
    isConfigured: () => false,
    async recognizePage() {
      throw new OcrEngineError({
        category: 'model_unavailable',
        code: 'MODEL_UNAVAILABLE',
        retryable: false,
        message,
      });
    },
    async testConnection(config) {
      return {
        ok: false,
        engine: kind,
        model:
          config.modelVersion ??
          config.modelId ??
          (kind === 'local_ppocr'
            ? `PP-OCRv6-${config.tier ?? 'small'}`
            : config.model),
        latencyMs: 0,
        errorCategory: 'model_unavailable',
        message,
      };
    },
  };
}

export function resolveOcrEngineAdapter(
  registry: OcrEngineRegistry,
  kind: OcrEngineKind,
): OcrEngine {
  return registry[kind] ?? createUnavailableOcrEngine(kind);
}
