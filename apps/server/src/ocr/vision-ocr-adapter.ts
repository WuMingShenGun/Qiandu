import { randomUUID } from 'node:crypto';
import type { PdfParagraph } from '@qiandu/shared';
import { loadPromptTemplate } from '../cognitive/prompt-registry.ts';
import type {
  ModelCatalogService,
  ResolvedModelCandidate,
} from '../models/catalog-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { UpstreamHttpError } from '../models/http-adapters.ts';
import {
  OcrEngineError,
  type OcrEngine,
  type OcrRecognizePageInput,
  type OcrRecognizePageResult,
  type OcrRuntimeConfig,
  type OcrTestConnectionResult,
} from './ocr-engine.ts';

// Minimal valid 1x1 white PNG (67 bytes) for vision OCR connectivity probes.
const CONNECTIVITY_PROBE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC',
  'base64',
).toString('base64');

const VISION_OCR_SUB_TASK = 'vision-ocr-transcribe.v1';

interface VisionOcrAdapterOptions {
  readonly gateway: ModelGatewayService;
  readonly catalogService: ModelCatalogService;
  readonly appRoot: string;
  readonly promptsDir?: string;
}

function resolveVisionCandidate(
  deps: Pick<VisionOcrAdapterOptions, 'gateway' | 'catalogService'>,
  explicitModelId: string | null | undefined,
): ResolvedModelCandidate | null {
  const trimmed = explicitModelId?.trim() ?? '';
  if (trimmed.length > 0) {
    const candidates = deps.catalogService.resolveCandidatesForInvocation({
      model: trimmed,
    });
    const match = candidates.find((candidate) =>
      candidate.model.inputModalities.includes('image'),
    );
    return match ?? null;
  }

  // Explicitly inspect `vision` tier slot first (never fall through `fast` tier).
  const slots = deps.gateway.resolver.getTierRoutingDefaults();
  const visionSlot = slots.find((slot) => slot.tier === 'vision');
  if (visionSlot && visionSlot.missingBoundModelId !== null) {
    return null;
  }
  if (visionSlot?.catalogModelId) {
    const candidates = deps.catalogService.resolveCandidatesForInvocation({
      model: visionSlot.catalogModelId,
    });
    const match = candidates.find((candidate) =>
      candidate.model.inputModalities.includes('image'),
    );
    return match ?? null;
  }

  // Unbound vision tier: match the first enabled image-capable model.
  const candidates = deps.catalogService.resolveCandidatesForInvocation({
    tier: 'vision',
  });
  return (
    candidates.find((candidate) =>
      candidate.model.inputModalities.includes('image'),
    ) ?? null
  );
}

function buildParagraphsFromPlainText(rawText: string): {
  readonly canonicalText: string;
  readonly paragraphs: readonly PdfParagraph[];
} {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (normalized.length === 0) {
    return { canonicalText: '', paragraphs: [] };
  }

  const blocks = normalized
    .split(/\n[ \t]*\n+/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  if (blocks.length === 0) {
    return { canonicalText: '', paragraphs: [] };
  }

  const paragraphs: PdfParagraph[] = [];
  const parts: string[] = [];
  let cursor = 0;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (i > 0) {
      parts.push('\n\n');
      cursor += 2;
    }
    const startOffset = cursor;
    parts.push(block);
    cursor += block.length;
    const endOffset = cursor;
    const lineCount = block.split('\n').length;
    paragraphs.push({
      index: i,
      text: block,
      startOffset,
      endOffset,
      yTop: i / blocks.length,
      yBottom: (i + 1) / blocks.length,
      fontSize: 12,
      lineCount,
    });
  }

  return {
    canonicalText: parts.join(''),
    paragraphs,
  };
}

function mapVisionError(error: unknown, signal?: AbortSignal): OcrEngineError {
  if (error instanceof OcrEngineError) {
    return error;
  }

  if (signal?.aborted) {
    return new OcrEngineError({
      category: 'task_failed',
      code: 'TASK_FAILED',
      retryable: false,
      isAbort: true,
      message: '视觉模型 OCR 任务已取消。',
    });
  }

  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : '视觉模型 OCR 调用失败。';
  const lower = message.toLowerCase();

  if (error instanceof ModelServiceError) {
    const upstream = (error.upstreamCode ?? '').toUpperCase();
    if (error.statusCode === 499 || upstream === 'CANCELED') {
      return new OcrEngineError({
        category: 'task_failed',
        code: 'TASK_FAILED',
        retryable: false,
        isAbort: true,
        message,
      });
    }
    if (
      error.statusCode === 401 ||
      error.statusCode === 403 ||
      error.code === 'UNAUTHORIZED' ||
      error.code === 'FORBIDDEN' ||
      upstream === 'UNAUTHORIZED' ||
      upstream === 'FORBIDDEN' ||
      lower.includes('http 401') ||
      lower.includes('http 403') ||
      lower.includes('401 ') ||
      lower.includes('403 ') ||
      lower.includes('invalid api key') ||
      lower.includes('unauthorized')
    ) {
      return new OcrEngineError({
        category: 'auth',
        code: 'UNAUTHORIZED',
        statusCode:
          error.statusCode === 401 || error.statusCode === 403
            ? error.statusCode
            : 401,
        retryable: false,
        message,
      });
    }
    if (
      upstream === 'RATE_LIMITED' ||
      error.code === 'RATE_LIMITED' ||
      error.statusCode === 429 ||
      lower.includes('http 429') ||
      lower.includes('429 ') ||
      lower.includes('rate limit')
    ) {
      return new OcrEngineError({
        category: 'upstream',
        code: 'RATE_LIMITED',
        statusCode: 429,
        retryable: true,
        message,
      });
    }
    if (
      upstream === 'TIMEOUT' ||
      upstream === 'IDLE_TIMEOUT' ||
      upstream === 'HARD_TIMEOUT' ||
      lower.includes('timed out') ||
      lower.includes('timeout')
    ) {
      return new OcrEngineError({
        category: 'upstream',
        code: 'UPSTREAM_ERROR',
        retryable: true,
        isTimeout: true,
        message,
      });
    }
    if (error.reason === 'ai_off' || error.reason === 'book_not_authorized') {
      return new OcrEngineError({
        category: 'model_unavailable',
        code: 'FORBIDDEN',
        retryable: false,
        message,
      });
    }
    if (
      error.code === 'MODEL_UNAVAILABLE' &&
      (error.retryable ||
        upstream.length > 0 ||
        lower.includes('failed on provider'))
    ) {
      return new OcrEngineError({
        category: 'upstream',
        code: 'UPSTREAM_ERROR',
        retryable: true,
        message,
      });
    }
    return new OcrEngineError({
      category: error.category,
      code: error.code,
      statusCode: error.statusCode,
      retryable: error.retryable,
      message,
    });
  }

  if (error instanceof UpstreamHttpError) {
    const codeUpper = error.errorCode.toUpperCase();
    if (codeUpper === 'UNAUTHORIZED' || codeUpper === 'FORBIDDEN') {
      return new OcrEngineError({
        category: 'auth',
        code: 'UNAUTHORIZED',
        retryable: false,
        message,
      });
    }
    if (codeUpper === 'RATE_LIMITED') {
      return new OcrEngineError({
        category: 'upstream',
        code: 'RATE_LIMITED',
        statusCode: 429,
        retryable: true,
        message,
      });
    }
    if (
      codeUpper === 'TIMEOUT' ||
      codeUpper === 'IDLE_TIMEOUT' ||
      codeUpper === 'HARD_TIMEOUT'
    ) {
      return new OcrEngineError({
        category: 'upstream',
        code: 'UPSTREAM_ERROR',
        retryable: true,
        isTimeout: true,
        message,
      });
    }
    return new OcrEngineError({
      category: 'upstream',
      code: 'UPSTREAM_ERROR',
      retryable: error.retryable,
      message,
    });
  }

  return new OcrEngineError({
    category: 'network',
    code: 'UPSTREAM_ERROR',
    retryable: true,
    message,
  });
}

export function createVisionOcrAdapter(
  options: VisionOcrAdapterOptions,
): OcrEngine {
  const { gateway, catalogService, appRoot, promptsDir } = options;

  return {
    kind: 'vision',

    isConfigured(config: OcrRuntimeConfig): boolean {
      return (
        resolveVisionCandidate({ gateway, catalogService }, config.modelId) !==
        null
      );
    },

    async recognizePage(
      input: OcrRecognizePageInput,
      signal?: AbortSignal,
    ): Promise<OcrRecognizePageResult> {
      const candidate = resolveVisionCandidate(
        { gateway, catalogService },
        input.config.modelId,
      );
      if (!candidate) {
        throw new OcrEngineError({
          category: 'model_unavailable',
          code: 'MODEL_UNAVAILABLE',
          retryable: false,
          message: input.config.modelId
            ? `指定的视觉模型「${input.config.modelId}」不存在、未启用或不支持图像输入。`
            : '当前没有可用的图像输入模型，请在「AI 助手」中配置并启用 vision 档位的多模态模型。',
        });
      }

      const systemPrompt = loadPromptTemplate(
        appRoot,
        'vision-ocr-transcribe',
        promptsDir,
      );
      const imageBase64 = Buffer.from(input.imageBytes).toString('base64');

      try {
        const response = await gateway.invoke(
          {
            requestId: `vocr-${randomUUID()}`,
            taskType: 'parse',
            model: candidate.model.id,
            providerId: candidate.provider.summary.id,
            requiresVision: true,
            ...(input.bookId ? { bookId: input.bookId } : {}),
            stream: false,
            messages: [
              { role: 'system', content: systemPrompt },
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: 'Transcribe all visible text on this scanned page.',
                  },
                  {
                    type: 'image',
                    mimeType: input.mimeType,
                    dataBase64: imageBase64,
                  },
                ],
              },
            ],
          },
          {
            subTask: VISION_OCR_SUB_TASK,
            ephemeral: true,
            allowLocalEndpointBypassAiGate: true,
            signal,
          },
        );

        const { canonicalText, paragraphs } = buildParagraphsFromPlainText(
          response.text,
        );
        return {
          canonicalText,
          paragraphs,
          wordBoxes: [],
          pageWidth: input.imageWidth,
          pageHeight: input.imageHeight,
          model: response.execution.modelId,
        };
      } catch (error) {
        throw mapVisionError(error, signal);
      }
    },

    async testConnection(
      config: OcrRuntimeConfig,
      signal?: AbortSignal,
    ): Promise<OcrTestConnectionResult> {
      const startedAt = Date.now();
      const candidate = resolveVisionCandidate(
        { gateway, catalogService },
        config.modelId,
      );
      if (!candidate) {
        return {
          ok: false,
          engine: 'vision',
          model: config.modelId?.trim() || 'vision',
          latencyMs: Math.max(0, Date.now() - startedAt),
          errorCategory: 'model_unavailable',
          message: config.modelId
            ? `指定的视觉模型「${config.modelId}」不存在、未启用或不支持图像输入。`
            : '当前没有可用的图像输入模型，请在「AI 助手」中配置并启用 vision 档位的多模态模型。',
        };
      }

      try {
        const systemPrompt = loadPromptTemplate(
          appRoot,
          'vision-ocr-transcribe',
          promptsDir,
        );
        const response = await gateway.invoke(
          {
            requestId: `vocr-test-${randomUUID()}`,
            taskType: 'parse',
            model: candidate.model.id,
            providerId: candidate.provider.summary.id,
            requiresVision: true,
            stream: false,
            maxOutputTokens: 64,
            messages: [
              { role: 'system', content: systemPrompt },
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: 'Connectivity check: return empty output if blank.',
                  },
                  {
                    type: 'image',
                    mimeType: 'image/png',
                    dataBase64: CONNECTIVITY_PROBE_PNG,
                  },
                ],
              },
            ],
          },
          {
            subTask: VISION_OCR_SUB_TASK,
            ephemeral: true,
            singleAttempt: true,
            allowLocalEndpointBypassAiGate: true,
            signal,
          },
        );
        return {
          ok: true,
          engine: 'vision',
          model: response.execution.modelId,
          latencyMs: Math.max(0, Date.now() - startedAt),
          message: `视觉模型「${response.execution.modelId}」图像转写连通性测试通过。`,
        };
      } catch (error) {
        const mapped = mapVisionError(error, signal);
        return {
          ok: false,
          engine: 'vision',
          model: candidate.model.modelId,
          latencyMs: Math.max(0, Date.now() - startedAt),
          errorCategory: mapped.category,
          message: mapped.message,
        };
      }
    },
  };
}
