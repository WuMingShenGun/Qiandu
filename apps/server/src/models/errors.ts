import type {
  ApiErrorCode,
  CapabilityReasonCode,
  ErrorCategory,
} from '@qiandu/shared';

interface ModelServiceErrorOptions {
  readonly reason?: CapabilityReasonCode | 'vision_required';
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly category: ErrorCategory;
  readonly message: string;
  readonly retryable?: boolean;
  readonly canSwitchModel?: boolean;
  readonly requestId?: string;
  readonly upstreamCode?: string;
  readonly retryAfterSeconds?: number;
}

export class ModelServiceError extends Error {
  readonly upstreamCode?: string;
  readonly reason?: CapabilityReasonCode | 'vision_required';
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly category: ErrorCategory;
  readonly retryable: boolean;
  readonly canSwitchModel?: boolean;
  readonly requestId?: string;
  readonly retryAfterSeconds?: number;

  constructor(options: ModelServiceErrorOptions) {
    super(options.message);
    this.name = 'ModelServiceError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.reason = options.reason;
    this.category = options.category;
    this.retryable = options.retryable ?? false;
    this.canSwitchModel = options.canSwitchModel;
    this.requestId = options.requestId;
    this.upstreamCode = options.upstreamCode;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export class ChatOnlyViolationError extends ModelServiceError {
  constructor(requestId: string) {
    super({
      statusCode: 503,
      code: 'MODEL_UNAVAILABLE',
      category: 'model_unavailable',
      message: 'ACP chat-only guardrail violation.',
      requestId,
    });
  }
}
