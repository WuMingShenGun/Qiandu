import type {
  ApiErrorCode,
  ErrorCategory,
  OcrEngineKind,
  OcrModel,
  OcrWordBox,
  PdfParagraph,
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
}

export interface OcrRecognizePageInput {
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
  readonly model: OcrModel;
  readonly jobId?: string;
}

export interface OcrTestConnectionResult {
  readonly ok: boolean;
  readonly engine: OcrEngineKind;
  readonly model: OcrModel;
  readonly latencyMs: number;
  readonly message: string;
  readonly errorCategory?: ErrorCategory;
}

export interface OcrEngine {
  readonly kind: OcrEngineKind;
  recognizePage(
    input: OcrRecognizePageInput,
    signal?: AbortSignal,
  ): Promise<OcrRecognizePageResult>;
  testConnection(
    config: OcrRuntimeConfig,
    signal?: AbortSignal,
  ): Promise<OcrTestConnectionResult>;
}
