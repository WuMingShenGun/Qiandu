import { createHash, randomUUID } from 'node:crypto';
import { Agent } from 'undici';
import { REASONING_LEVELS, type InputModality } from '@qiandu/shared';
import type {
  GatewayMessage,
  GatewayStreamEvent,
  GatewayTaskType,
  HttpProtocol,
  ReasoningLevel,
  TokenUsage,
  UpstreamModelInfo,
} from '@qiandu/shared';
import { APP_VERSION } from '../config.ts';
import type { SecretRedactor } from '../secrets/redaction.ts';
import {
  knownModelCapabilities,
  type ModelCapabilityMetadata,
} from './model-capabilities.ts';
import { isOpenCodeGoBase, OPENCODE_GO_MODELS_URL } from './presets.ts';
import {
  finalizeTokenUsage,
  type PartialObservedUsage,
} from './token-estimator.ts';

export class UpstreamHttpError extends Error {
  readonly httpStatus?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly errorCode: string;

  constructor(options: {
    readonly message: string;
    readonly httpStatus?: number;
    readonly retryable: boolean;
    readonly retryAfterMs?: number;
    readonly errorCode?: string;
  }) {
    super(options.message);
    this.name = 'UpstreamHttpError';
    this.httpStatus = options.httpStatus;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
    this.errorCode = options.errorCode ?? 'UPSTREAM_ERROR';
  }
}

interface HttpProtocolCallOptions {
  readonly conversationId?: string;
  readonly taskType?: GatewayTaskType;
  readonly beforeSend?: () => void;
  readonly protocol: HttpProtocol;
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly modelId: string;
  readonly messages: readonly GatewayMessage[];
  readonly reasoningLevel?: ReasoningLevel;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly redactor: SecretRedactor;
  readonly onEvent?: (event: GatewayStreamEvent) => void;
  readonly strictProtocolCheck?: boolean;
}

interface HttpProtocolCallResult {
  readonly text: string;
  readonly thought: string;
  readonly usage: TokenUsage;
  readonly finishReason?: string;
  readonly httpStatus: number;
}

interface ParsedSseEvent {
  readonly event: string | null;
  readonly data: string;
}

interface WireRequestSpec {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

interface ProtocolStreamState {
  readonly taskType?: GatewayTaskType;
  text: string;
  thought: string;
  finishReason?: string;
  observedUsage: PartialObservedUsage;
  receivedProtocolFrame: boolean;
}

interface HttpProtocolAdapter {
  readonly protocol: HttpProtocol;
  buildRequest(options: HttpProtocolCallOptions): WireRequestSpec;
  handleSseEvent(
    sse: ParsedSseEvent,
    state: ProtocolStreamState,
    emit: (event: GatewayStreamEvent) => void,
    redactor: SecretRedactor,
  ): void;
  handleJsonBody(
    payload: unknown,
    state: ProtocolStreamState,
    emit: (event: GatewayStreamEvent) => void,
    redactor: SecretRedactor,
  ): void;
}

const ANTHROPIC_API_VERSION = '2023-06-01';

const THINKING_BUDGETS: Readonly<Record<ReasoningLevel, number>> = {
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 12288,
  max: 16384,
};

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }
  return undefined;
}

function extractTextFromMessage(message: GatewayMessage): string {
  if (typeof message.content === 'string') {
    return message.content;
  }
  return message.content
    .filter(
      (part): part is { readonly type: 'text'; readonly text: string } =>
        part.type === 'text',
    )
    .map((part) => part.text)
    .join('\n');
}

function parseSseBlock(rawBlock: string): ParsedSseEvent | null {
  const lines = rawBlock.split('\n');
  let eventName: string | null = null;
  const dataLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0 || line.startsWith(':')) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    const valueRaw = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    const value = valueRaw.startsWith(' ') ? valueRaw.slice(1) : valueRaw;

    if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return {
    event: eventName,
    data: dataLines.join('\n'),
  };
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onSse: (sse: ParsedSseEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const flushCompleteBlocks = (): void => {
    buffer = buffer.replace(/\r\n/g, '\n');
    let separatorIdx = buffer.indexOf('\n\n');
    while (separatorIdx !== -1) {
      const block = buffer.slice(0, separatorIdx);
      buffer = buffer.slice(separatorIdx + 2);
      const parsed = parseSseBlock(block);
      if (parsed) {
        onSse(parsed);
      }
      separatorIdx = buffer.indexOf('\n\n');
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        buffer += decoder.decode(value, { stream: true });
        flushCompleteBlocks();
      }
    }
    buffer += decoder.decode();
    flushCompleteBlocks();
    if (buffer.trim().length > 0) {
      const trailing = parseSseBlock(buffer);
      if (trailing) {
        onSse(trailing);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function rejectChatToolCall(): never {
  throw new UpstreamHttpError({
    message: 'HTTP chat response attempted a tool call.',
    retryable: false,
    errorCode: 'HTTP_TOOL_CALL_FORBIDDEN',
  });
}

function extractUpstreamErrorMessage(
  rawText: string,
  status: number,
  redactor: SecretRedactor,
): string {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return `Upstream HTTP ${status}`;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const errObj = asRecord(parsed.error);
    if (errObj && typeof errObj.message === 'string' && errObj.message.trim()) {
      return redactor.redact(
        `Upstream HTTP ${status}: ${errObj.message.trim()}`,
      );
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return redactor.redact(
        `Upstream HTTP ${status}: ${parsed.message.trim()}`,
      );
    }
  } catch {
    // Fall through to truncated raw text.
  }
  return redactor.redact(`Upstream HTTP ${status}: ${trimmed.slice(0, 300)}`);
}

function parseJsonOrThrow(
  raw: string,
  protocol: HttpProtocol,
  redactor: SecretRedactor,
): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const rec = asRecord(parsed);
    if (!rec) {
      throw new Error('Expected JSON object');
    }
    return rec;
  } catch {
    throw new UpstreamHttpError({
      message: redactor.redact(
        `Invalid ${protocol} response frame: ${raw.slice(0, 200)}`,
      ),
      retryable: false,
      errorCode: 'PROTOCOL_PARSE_ERROR',
    });
  }
}

function emitText(
  text: string,
  state: ProtocolStreamState,
  emit: (event: GatewayStreamEvent) => void,
): void {
  if (text.length > 0) {
    state.text += text;
    emit({ type: 'text_delta', text });
  }
}

function emitThought(
  text: string,
  state: ProtocolStreamState,
  emit: (event: GatewayStreamEvent) => void,
): void {
  if (text.length > 0) {
    state.thought += text;
    emit({ type: 'thought_delta', text });
  }
}

const openaiChatAdapter: HttpProtocolAdapter = {
  protocol: 'openai-chat',
  buildRequest(options) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    };
    if (options.apiKey) {
      headers.authorization = `Bearer ${options.apiKey}`;
    }

    const messages = options.messages.map((msg) => {
      if (typeof msg.content === 'string') {
        return { role: msg.role, content: msg.content };
      }
      return {
        role: msg.role,
        content: msg.content.map((part) =>
          part.type === 'text'
            ? { type: 'text', text: part.text }
            : {
                type: 'image_url',
                image_url: {
                  url:
                    part.url ??
                    `data:${part.mimeType};base64,${part.dataBase64 ?? ''}`,
                },
              },
        ),
      };
    });

    const body: Record<string, unknown> = {
      model: options.modelId,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (options.reasoningLevel) {
      body.reasoning_effort = options.reasoningLevel;
    }
    if (options.maxOutputTokens !== undefined) {
      body.max_tokens = options.maxOutputTokens;
    }
    if (options.temperature !== undefined) {
      body.temperature = options.temperature;
    }

    return {
      url: `${trimBaseUrl(options.baseUrl)}/chat/completions`,
      headers,
      body,
    };
  },

  handleSseEvent(sse, state, emit, redactor) {
    const data = sse.data.trim();
    if (data === '' || data === '[DONE]') {
      return;
    }
    const payload = parseJsonOrThrow(data, 'openai-chat', redactor);
    const errObj = asRecord(payload.error);
    if (errObj) {
      throw new UpstreamHttpError({
        message: redactor.redact(
          typeof errObj.message === 'string'
            ? errObj.message
            : 'OpenAI Chat stream returned an error.',
        ),
        retryable: false,
      });
    }

    if (
      payload.object === 'chat.completion' ||
      payload.object === 'chat.completion.chunk'
    ) {
      state.receivedProtocolFrame = true;
    }

    const choices = Array.isArray(payload.choices) ? payload.choices : null;
    if (
      state.taskType === 'chat' &&
      choices?.some((choice) => {
        const frame = asRecord(choice);
        return (
          frame?.finish_reason === 'tool_calls' ||
          frame?.finish_reason === 'function_call' ||
          [asRecord(frame?.delta), asRecord(frame?.message)].some(
            (part) =>
              part?.function_call != null ||
              (Array.isArray(part?.tool_calls) && part.tool_calls.length > 0),
          )
        );
      })
    )
      rejectChatToolCall();
    if (choices && choices.length > 0 && asRecord(choices[0]) !== null) {
      state.receivedProtocolFrame = true;
      const first = asRecord(choices[0]);
      const delta = asRecord(first?.delta);
      const message = asRecord(first?.message);
      const reasoningChunk =
        (typeof delta?.reasoning_content === 'string'
          ? delta.reasoning_content
          : undefined) ??
        (typeof delta?.reasoning === 'string' ? delta.reasoning : undefined) ??
        (typeof message?.reasoning_content === 'string'
          ? message.reasoning_content
          : undefined);
      if (reasoningChunk) {
        emitThought(reasoningChunk, state, emit);
      }
      const contentChunk =
        (typeof delta?.content === 'string' ? delta.content : undefined) ??
        (typeof message?.content === 'string' ? message.content : undefined);
      if (contentChunk) {
        emitText(contentChunk, state, emit);
      }
      if (typeof first?.finish_reason === 'string') {
        state.finishReason = first.finish_reason;
      }
    }

    const usage = asRecord(payload.usage);
    if (usage) {
      if (typeof usage.prompt_tokens === 'number') {
        state.observedUsage.inputTokens = usage.prompt_tokens;
      }
      if (typeof usage.completion_tokens === 'number') {
        state.observedUsage.outputTokens = usage.completion_tokens;
      }
      const promptDetails = asRecord(usage.prompt_tokens_details);
      if (typeof promptDetails?.cached_tokens === 'number') {
        state.observedUsage.cacheHitTokens = promptDetails.cached_tokens;
      } else if (typeof usage.prompt_cache_hit_tokens === 'number') {
        state.observedUsage.cacheHitTokens = usage.prompt_cache_hit_tokens;
      }
      if (typeof promptDetails?.cache_creation_tokens === 'number') {
        state.observedUsage.cacheWriteTokens =
          promptDetails.cache_creation_tokens;
      } else if (typeof usage.prompt_cache_write_tokens === 'number') {
        state.observedUsage.cacheWriteTokens = usage.prompt_cache_write_tokens;
      }
    }
  },

  handleJsonBody(payload, state, emit, redactor) {
    this.handleSseEvent(
      { event: null, data: JSON.stringify(payload) },
      state,
      emit,
      redactor,
    );
  },
};

const OPENAI_RESPONSES_TOOL_ITEM_TYPES = new Set([
  'code_interpreter_call',
  'computer_call',
  'computer_call_output',
  'custom_tool_call',
  'custom_tool_call_output',
  'file_search_call',
  'function_call',
  'function_call_output',
  'image_generation_call',
  'local_shell_call',
  'local_shell_call_output',
  'mcp_approval_request',
  'mcp_approval_response',
  'mcp_list_tools',
  'shell_call',
  'shell_call_output',
  'web_search_call',
]);

function isOpenAiResponsesToolItemType(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    (value.endsWith('_call') || OPENAI_RESPONSES_TOOL_ITEM_TYPES.has(value))
  );
}

function hasOpenAiResponsesToolItem(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasOpenAiResponsesToolItem(item));
  }
  const record = asRecord(value);
  if (!record) {
    return false;
  }
  if (isOpenAiResponsesToolItemType(record.type)) {
    return true;
  }
  return ['item', 'output', 'response', 'content'].some((key) =>
    hasOpenAiResponsesToolItem(record[key]),
  );
}

const OPENAI_RESPONSES_TOOL_EVENT_PREFIXES = [
  'code_interpreter_call',
  'computer_call',
  'computer_call_output',
  'custom_tool_call',
  'custom_tool_call_output',
  'file_search_call',
  'function_call',
  'function_call_output',
  'image_generation_call',
  'local_shell_call',
  'local_shell_call_output',
  'mcp_approval_',
  'mcp_list_tools',
  'shell_call',
  'shell_call_output',
  'web_search_call',
];

function isOpenAiResponsesToolEvent(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    OPENAI_RESPONSES_TOOL_EVENT_PREFIXES.some((prefix) =>
      value.startsWith(`response.${prefix}`),
    )
  );
}

const openaiResponsesAdapter: HttpProtocolAdapter = {
  protocol: 'openai-responses',
  buildRequest(options) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    };
    if (options.apiKey) {
      headers.authorization = `Bearer ${options.apiKey}`;
    }

    const input = options.messages.map((msg) => {
      if (typeof msg.content === 'string') {
        return { role: msg.role, content: msg.content };
      }
      return {
        role: msg.role,
        content: msg.content.map((part) =>
          part.type === 'text'
            ? { type: 'input_text', text: part.text }
            : {
                type: 'input_image',
                image_url:
                  part.url ??
                  `data:${part.mimeType};base64,${part.dataBase64 ?? ''}`,
              },
        ),
      };
    });

    const body: Record<string, unknown> = {
      model: options.modelId,
      input,
      stream: true,
    };
    if (options.reasoningLevel) {
      body.reasoning = { effort: options.reasoningLevel };
    }
    if (options.maxOutputTokens !== undefined) {
      body.max_output_tokens = options.maxOutputTokens;
    }
    if (options.temperature !== undefined) {
      body.temperature = options.temperature;
    }

    return {
      url: `${trimBaseUrl(options.baseUrl)}/responses`,
      headers,
      body,
    };
  },

  handleSseEvent(sse, state, emit, redactor) {
    const data = sse.data.trim();
    if (data === '' || data === '[DONE]') {
      return;
    }
    const payload = parseJsonOrThrow(data, 'openai-responses', redactor);
    const eventType =
      (typeof payload.type === 'string' ? payload.type : null) ?? sse.event;

    if (
      state.taskType === 'chat' &&
      (isOpenAiResponsesToolEvent(eventType) ||
        hasOpenAiResponsesToolItem(payload))
    )
      rejectChatToolCall();

    if (eventType === 'response.output_text.delta') {
      state.receivedProtocolFrame = true;
      if (typeof payload.delta === 'string') {
        emitText(payload.delta, state, emit);
      }
      return;
    }

    if (
      eventType === 'response.reasoning_summary_text.delta' ||
      eventType === 'response.reasoning_text.delta'
    ) {
      state.receivedProtocolFrame = true;
      if (typeof payload.delta === 'string') {
        emitThought(payload.delta, state, emit);
      }
      return;
    }

    if (
      eventType === 'response.completed' ||
      eventType === 'response.incomplete' ||
      eventType === 'response.done'
    ) {
      state.receivedProtocolFrame = true;
      const responseObj = asRecord(payload.response) ?? payload;
      if (typeof responseObj.status === 'string') {
        state.finishReason = responseObj.status;
      }
      const usage = asRecord(responseObj.usage);
      if (usage) {
        if (typeof usage.input_tokens === 'number') {
          state.observedUsage.inputTokens = usage.input_tokens;
        }
        if (typeof usage.output_tokens === 'number') {
          state.observedUsage.outputTokens = usage.output_tokens;
        }
        const details = asRecord(usage.input_tokens_details);
        if (typeof details?.cached_tokens === 'number') {
          state.observedUsage.cacheHitTokens = details.cached_tokens;
        }
        if (typeof details?.cache_creation_tokens === 'number') {
          state.observedUsage.cacheWriteTokens = details.cache_creation_tokens;
        }
      }
      return;
    }

    if (eventType === 'response.failed' || eventType === 'error') {
      const errObj =
        asRecord(asRecord(payload.response)?.error) ??
        asRecord(payload.error) ??
        payload;
      throw new UpstreamHttpError({
        message: redactor.redact(
          typeof errObj.message === 'string'
            ? errObj.message
            : 'OpenAI Responses stream failed.',
        ),
        retryable: false,
      });
    }

    if (typeof eventType === 'string' && eventType.startsWith('response.')) {
      state.receivedProtocolFrame = true;
    }
  },

  handleJsonBody(payload, state, emit, redactor) {
    const rec = asRecord(payload);
    if (!rec) {
      return;
    }
    if (rec.error) {
      const errObj = asRecord(rec.error);
      throw new UpstreamHttpError({
        message: redactor.redact(
          typeof errObj?.message === 'string'
            ? errObj.message
            : 'OpenAI Responses returned an error.',
        ),
        retryable: false,
      });
    }
    if (state.taskType === 'chat' && hasOpenAiResponsesToolItem(rec.output))
      rejectChatToolCall();
    if (rec.object === 'response') {
      state.receivedProtocolFrame = true;
    }

    let extractedTextFromOutput = false;
    if (Array.isArray(rec.output)) {
      state.receivedProtocolFrame = true;
      for (const item of rec.output) {
        const itemRec = asRecord(item);
        const content = Array.isArray(itemRec?.content) ? itemRec.content : [];
        for (const block of content) {
          const blockRec = asRecord(block);
          if (typeof blockRec?.text === 'string' && blockRec.text.length > 0) {
            extractedTextFromOutput = true;
            emitText(blockRec.text, state, emit);
          }
        }
      }
    }
    if (typeof rec.output_text === 'string') {
      state.receivedProtocolFrame = true;
      if (!extractedTextFromOutput) {
        emitText(rec.output_text, state, emit);
      }
    }
    if (typeof rec.status === 'string') {
      state.finishReason = rec.status;
    }
    const usage = asRecord(rec.usage);
    if (usage) {
      if (typeof usage.input_tokens === 'number') {
        state.observedUsage.inputTokens = usage.input_tokens;
      }
      if (typeof usage.output_tokens === 'number') {
        state.observedUsage.outputTokens = usage.output_tokens;
      }
      const details = asRecord(usage.input_tokens_details);
      if (typeof details?.cached_tokens === 'number') {
        state.observedUsage.cacheHitTokens = details.cached_tokens;
      }
      if (typeof details?.cache_creation_tokens === 'number') {
        state.observedUsage.cacheWriteTokens = details.cache_creation_tokens;
      }
    }
  },
};

const ANTHROPIC_TOOL_BLOCK_TYPES = new Set([
  'bash_code_execution_tool_result',
  'computer_use',
  'computer_tool_result',
  'mcp_tool_use',
  'server_tool_result',
  'server_tool_use',
  'text_editor_code_execution_tool_result',
  'tool_result',
  'tool_use',
]);

function isAnthropicToolBlockType(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    (ANTHROPIC_TOOL_BLOCK_TYPES.has(value) ||
      value.endsWith('_tool_use') ||
      value.endsWith('_tool_result') ||
      /^(?:bash|computer|text_editor)_\d{8}$/.test(value))
  );
}

function hasAnthropicToolUse(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasAnthropicToolUse(item));
  }
  const record = asRecord(value);
  if (!record) {
    return false;
  }
  if (
    isAnthropicToolBlockType(record.type) ||
    record.stop_reason === 'tool_use' ||
    (record.type === 'content_block_delta' &&
      asRecord(record.delta)?.type === 'input_json_delta')
  ) {
    return true;
  }
  return ['content', 'content_block', 'message', 'delta'].some((key) =>
    hasAnthropicToolUse(record[key]),
  );
}

const anthropicMessagesAdapter: HttpProtocolAdapter = {
  protocol: 'anthropic-messages',
  buildRequest(options) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': ANTHROPIC_API_VERSION,
    };
    if (options.apiKey) {
      headers['x-api-key'] = options.apiKey;
    }

    const systemParts: string[] = [];
    const messages: Array<Record<string, unknown>> = [];

    for (const msg of options.messages) {
      if (msg.role === 'system') {
        const text = extractTextFromMessage(msg).trim();
        if (text.length > 0) {
          systemParts.push(text);
        }
        continue;
      }
      if (typeof msg.content === 'string') {
        messages.push({ role: msg.role, content: msg.content });
      } else {
        messages.push({
          role: msg.role,
          content: msg.content.map((part) =>
            part.type === 'text'
              ? { type: 'text', text: part.text }
              : part.dataBase64
                ? {
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: part.mimeType,
                      data: part.dataBase64,
                    },
                  }
                : {
                    type: 'image',
                    source: { type: 'url', url: part.url ?? '' },
                  },
          ),
        });
      }
    }

    let maxTokens = options.maxOutputTokens ?? 4096;
    const body: Record<string, unknown> = {
      model: options.modelId,
      messages,
      stream: true,
    };

    if (systemParts.length > 0) {
      body.system = systemParts.join('\n\n');
    }

    if (options.reasoningLevel) {
      // Anthropic requires at least 1024 tokens for enabled thinking.
      const budgetTokens = Math.max(
        1024,
        THINKING_BUDGETS[options.reasoningLevel],
      );
      if (maxTokens <= budgetTokens) {
        maxTokens = budgetTokens + 1024;
      }
      body.thinking = {
        type: 'enabled',
        budget_tokens: budgetTokens,
      };
    } else if (options.temperature !== undefined) {
      body.temperature = options.temperature;
    }

    body.max_tokens = maxTokens;

    return {
      url: `${trimBaseUrl(options.baseUrl)}/messages`,
      headers,
      body,
    };
  },

  handleSseEvent(sse, state, emit, redactor) {
    const data = sse.data.trim();
    if (data === '' || data === '[DONE]') {
      return;
    }
    const payload = parseJsonOrThrow(data, 'anthropic-messages', redactor);
    const eventType =
      (typeof payload.type === 'string' ? payload.type : null) ?? sse.event;

    if (state.taskType === 'chat' && hasAnthropicToolUse(payload))
      rejectChatToolCall();

    if (eventType === 'message_start') {
      state.receivedProtocolFrame = true;
      const usage = asRecord(asRecord(payload.message)?.usage);
      if (usage) {
        if (typeof usage.input_tokens === 'number') {
          state.observedUsage.inputTokens = usage.input_tokens;
        }
        if (typeof usage.output_tokens === 'number') {
          state.observedUsage.outputTokens = usage.output_tokens;
        }
        if (typeof usage.cache_read_input_tokens === 'number') {
          state.observedUsage.cacheHitTokens = usage.cache_read_input_tokens;
        }
        if (typeof usage.cache_creation_input_tokens === 'number') {
          state.observedUsage.cacheWriteTokens =
            usage.cache_creation_input_tokens;
        }
      }
      return;
    }

    if (eventType === 'content_block_delta') {
      state.receivedProtocolFrame = true;
      const delta = asRecord(payload.delta);
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        emitText(delta.text, state, emit);
      } else if (
        delta?.type === 'thinking_delta' &&
        typeof delta.thinking === 'string'
      ) {
        emitThought(delta.thinking, state, emit);
      }
      return;
    }

    if (eventType === 'message_delta') {
      state.receivedProtocolFrame = true;
      const delta = asRecord(payload.delta);
      if (typeof delta?.stop_reason === 'string') {
        state.finishReason = delta.stop_reason;
      }
      const usage = asRecord(payload.usage);
      if (usage) {
        if (typeof usage.output_tokens === 'number') {
          state.observedUsage.outputTokens = usage.output_tokens;
        }
        if (typeof usage.input_tokens === 'number') {
          state.observedUsage.inputTokens = usage.input_tokens;
        }
        if (typeof usage.cache_read_input_tokens === 'number') {
          state.observedUsage.cacheHitTokens = usage.cache_read_input_tokens;
        }
        if (typeof usage.cache_creation_input_tokens === 'number') {
          state.observedUsage.cacheWriteTokens =
            usage.cache_creation_input_tokens;
        }
      }
      return;
    }

    if (
      eventType === 'content_block_start' ||
      eventType === 'content_block_stop' ||
      eventType === 'message_stop'
    ) {
      state.receivedProtocolFrame = true;
      return;
    }

    if (eventType === 'ping') {
      return;
    }

    if (eventType === 'error') {
      const errObj = asRecord(payload.error) ?? payload;
      throw new UpstreamHttpError({
        message: redactor.redact(
          typeof errObj.message === 'string'
            ? errObj.message
            : 'Anthropic Messages stream failed.',
        ),
        retryable: false,
      });
    }
  },

  handleJsonBody(payload, state, emit, redactor) {
    const rec = asRecord(payload);
    if (!rec) {
      return;
    }
    if (rec.type === 'error' || rec.error) {
      const errObj = asRecord(rec.error) ?? rec;
      throw new UpstreamHttpError({
        message: redactor.redact(
          typeof errObj.message === 'string'
            ? errObj.message
            : 'Anthropic Messages returned an error.',
        ),
        retryable: false,
      });
    }
    if (state.taskType === 'chat' && hasAnthropicToolUse(rec))
      rejectChatToolCall();
    if (rec.type === 'message') {
      state.receivedProtocolFrame = true;
    }
    if (Array.isArray(rec.content)) {
      state.receivedProtocolFrame = true;
      for (const block of rec.content) {
        const blockRec = asRecord(block);
        if (
          blockRec?.type === 'thinking' &&
          typeof blockRec.thinking === 'string'
        ) {
          emitThought(blockRec.thinking, state, emit);
        } else if (
          blockRec?.type === 'text' &&
          typeof blockRec.text === 'string'
        ) {
          emitText(blockRec.text, state, emit);
        }
      }
    }
    const usage = asRecord(rec.usage);
    if (usage) {
      if (typeof usage.input_tokens === 'number') {
        state.observedUsage.inputTokens = usage.input_tokens;
      }
      if (typeof usage.output_tokens === 'number') {
        state.observedUsage.outputTokens = usage.output_tokens;
      }
      if (typeof usage.cache_read_input_tokens === 'number') {
        state.observedUsage.cacheHitTokens = usage.cache_read_input_tokens;
      }
      if (typeof usage.cache_creation_input_tokens === 'number') {
        state.observedUsage.cacheWriteTokens =
          usage.cache_creation_input_tokens;
      }
    }
    if (typeof rec.stop_reason === 'string') {
      state.finishReason = rec.stop_reason;
    }
  },
};

function hasGeminiToolCall(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasGeminiToolCall(item));
  }
  const record = asRecord(value);
  if (!record) {
    return false;
  }
  if (
    [
      'codeExecution',
      'executableCode',
      'functionCall',
      'functionResponse',
      'toolCall',
    ].some((key) => record[key] !== undefined)
  ) {
    return true;
  }
  return ['candidates', 'content', 'parts'].some((key) =>
    hasGeminiToolCall(record[key]),
  );
}

const geminiAdapter: HttpProtocolAdapter = {
  protocol: 'gemini',
  buildRequest(options) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    };
    if (options.apiKey) {
      headers['x-goog-api-key'] = options.apiKey;
    }

    const systemParts: string[] = [];
    const contents: Array<Record<string, unknown>> = [];

    for (const msg of options.messages) {
      if (msg.role === 'system') {
        const text = extractTextFromMessage(msg).trim();
        if (text.length > 0) {
          systemParts.push(text);
        }
        continue;
      }
      const geminiRole = msg.role === 'assistant' ? 'model' : 'user';
      const parts =
        typeof msg.content === 'string'
          ? [{ text: msg.content }]
          : msg.content.map((part) =>
              part.type === 'text'
                ? { text: part.text }
                : part.dataBase64
                  ? {
                      inlineData: {
                        mimeType: part.mimeType,
                        data: part.dataBase64,
                      },
                    }
                  : {
                      fileData: {
                        mimeType: part.mimeType,
                        fileUri: part.url ?? '',
                      },
                    },
            );
      contents.push({ role: geminiRole, parts });
    }

    const generationConfig: Record<string, unknown> = {};
    if (options.maxOutputTokens !== undefined) {
      generationConfig.maxOutputTokens = options.maxOutputTokens;
    }
    if (options.temperature !== undefined) {
      generationConfig.temperature = options.temperature;
    }
    if (options.reasoningLevel) {
      generationConfig.thinkingConfig = {
        thinkingBudget: THINKING_BUDGETS[options.reasoningLevel],
        includeThoughts: true,
      };
    }

    const body: Record<string, unknown> = {
      contents,
    };
    if (systemParts.length > 0) {
      body.systemInstruction = {
        parts: [{ text: systemParts.join('\n\n') }],
      };
    }
    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }

    const encodedModel = encodeURIComponent(options.modelId);
    return {
      url: `${trimBaseUrl(options.baseUrl)}/models/${encodedModel}:streamGenerateContent?alt=sse`,
      headers,
      body,
    };
  },

  handleSseEvent(sse, state, emit, redactor) {
    const data = sse.data.trim();
    if (data === '' || data === '[DONE]') {
      return;
    }
    const payload = parseJsonOrThrow(data, 'gemini', redactor);
    const errObj = asRecord(payload.error);
    if (errObj) {
      throw new UpstreamHttpError({
        message: redactor.redact(
          typeof errObj.message === 'string'
            ? errObj.message
            : 'Gemini stream returned an error.',
        ),
        retryable: false,
      });
    }

    const candidates = Array.isArray(payload.candidates)
      ? payload.candidates
      : null;
    if (state.taskType === 'chat' && hasGeminiToolCall(payload))
      rejectChatToolCall();
    if (candidates && candidates.length > 0) {
      state.receivedProtocolFrame = true;
      const first = asRecord(candidates[0]);
      const content = asRecord(first?.content);
      const parts = Array.isArray(content?.parts) ? content.parts : [];
      for (const part of parts) {
        const partRec = asRecord(part);
        if (!partRec || typeof partRec.text !== 'string') {
          continue;
        }
        if (partRec.thought === true) {
          emitThought(partRec.text, state, emit);
        } else {
          emitText(partRec.text, state, emit);
        }
      }
      if (typeof first?.finishReason === 'string') {
        state.finishReason = first.finishReason;
      }
    }

    const usageMeta = asRecord(payload.usageMetadata);
    if (usageMeta) {
      if (
        typeof usageMeta.promptTokenCount === 'number' ||
        typeof usageMeta.candidatesTokenCount === 'number' ||
        typeof usageMeta.thoughtsTokenCount === 'number' ||
        typeof usageMeta.totalTokenCount === 'number'
      ) {
        state.receivedProtocolFrame = true;
      }
      if (typeof usageMeta.promptTokenCount === 'number') {
        state.observedUsage.inputTokens = usageMeta.promptTokenCount;
      }
      const candidatesTokens =
        typeof usageMeta.candidatesTokenCount === 'number'
          ? usageMeta.candidatesTokenCount
          : undefined;
      const thoughtsTokens =
        typeof usageMeta.thoughtsTokenCount === 'number'
          ? usageMeta.thoughtsTokenCount
          : 0;
      if (candidatesTokens !== undefined) {
        state.observedUsage.outputTokens = candidatesTokens + thoughtsTokens;
      } else if (thoughtsTokens > 0) {
        state.observedUsage.outputTokens = thoughtsTokens;
      }
      if (typeof usageMeta.cachedContentTokenCount === 'number') {
        state.observedUsage.cacheHitTokens = usageMeta.cachedContentTokenCount;
      }
    }
  },

  handleJsonBody(payload, state, emit, redactor) {
    if (Array.isArray(payload)) {
      for (const item of payload) {
        this.handleSseEvent(
          { event: null, data: JSON.stringify(item) },
          state,
          emit,
          redactor,
        );
      }
      return;
    }
    this.handleSseEvent(
      { event: null, data: JSON.stringify(payload) },
      state,
      emit,
      redactor,
    );
  },
};

const ADAPTERS: Readonly<Record<HttpProtocol, HttpProtocolAdapter>> = {
  'openai-chat': openaiChatAdapter,
  'openai-responses': openaiResponsesAdapter,
  'anthropic-messages': anthropicMessagesAdapter,
  gemini: geminiAdapter,
};

function getHttpProtocolAdapter(protocol: HttpProtocol): HttpProtocolAdapter {
  return ADAPTERS[protocol];
}

const DEFAULT_DISPATCHER_TIMEOUT_MS = 300_000;
const DISPATCHER_TIMEOUT_MARGIN_MS = 60_000;
const httpDispatchers = new Map<string, Agent>();

export function httpDispatcherTimeouts(options: {
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
}): { readonly headersTimeout: number; readonly bodyTimeout: number } {
  const requested = Math.max(
    options.idleTimeoutMs ?? 0,
    options.hardTimeoutMs ?? 0,
  );
  const timeout = Math.max(
    DEFAULT_DISPATCHER_TIMEOUT_MS,
    requested > 0 ? requested + DISPATCHER_TIMEOUT_MARGIN_MS : 0,
  );
  return { headersTimeout: timeout, bodyTimeout: timeout };
}

function getHttpDispatcher(options: {
  readonly idleTimeoutMs?: number;
  readonly hardTimeoutMs?: number;
}): Agent {
  const { headersTimeout, bodyTimeout } = httpDispatcherTimeouts(options);
  const key = `${headersTimeout}:${bodyTimeout}`;
  let dispatcher = httpDispatchers.get(key);
  if (!dispatcher) {
    dispatcher = new Agent({ headersTimeout, bodyTimeout });
    httpDispatchers.set(key, dispatcher);
  }
  return dispatcher;
}

export async function executeHttpProtocolCall(
  options: HttpProtocolCallOptions,
): Promise<HttpProtocolCallResult> {
  if (options.apiKey) {
    options.redactor.register(options.apiKey);
  }

  const adapter = getHttpProtocolAdapter(options.protocol);
  const spec = adapter.buildRequest(options);
  if (isOpenCodeGoBase(trimBaseUrl(options.baseUrl))) {
    // Go uses conversation affinity for routing. Keep local thread IDs private.
    spec.headers['user-agent'] = 'qiandu/' + APP_VERSION;
    spec.headers['x-opencode-session'] = createHash('sha256')
      .update('qiandu:opencode-go:')
      .update(options.conversationId ?? randomUUID())
      .digest('hex');
  }
  const body = JSON.stringify(spec.body);

  let response: Response;
  options.beforeSend?.();
  try {
    const fetchInit: RequestInit & { dispatcher?: Agent } = {
      method: 'POST',
      headers: spec.headers,
      body,
      signal: options.signal,
      redirect: 'error',
      dispatcher: getHttpDispatcher(options),
    };
    response = await fetch(spec.url, fetchInit);
  } catch (error) {
    if (options.signal?.aborted) {
      throw error;
    }
    const causeMsg =
      error instanceof Error && error.cause instanceof Error
        ? error.cause.message
        : '';
    if (
      /redirect/i.test(causeMsg) ||
      (error instanceof Error && /redirect/i.test(error.message))
    ) {
      throw new UpstreamHttpError({
        message:
          'Upstream HTTP redirect rejected to prevent credential leakage.',
        retryable: false,
        errorCode: 'REDIRECT_BLOCKED',
      });
    }
    throw new UpstreamHttpError({
      message: options.redactor.redactError(error),
      retryable: true,
      errorCode: 'NETWORK_ERROR',
    });
  }

  if (!response.ok) {
    let rawErrText: string;
    try {
      rawErrText = await response.text();
    } catch {
      rawErrText = '';
    }
    const status = response.status;
    const retryable = status === 429 || status >= 500;
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
    throw new UpstreamHttpError({
      httpStatus: status,
      retryable,
      retryAfterMs,
      errorCode: status === 429 ? 'RATE_LIMITED' : `HTTP_${status}`,
      message: extractUpstreamErrorMessage(
        rawErrText,
        status,
        options.redactor,
      ),
    });
  }

  const state: ProtocolStreamState = {
    taskType: options.taskType,
    text: '',
    thought: '',
    observedUsage: {},
    receivedProtocolFrame: false,
  };

  const emit = (event: GatewayStreamEvent): void => {
    options.onEvent?.(event);
  };

  const contentType = (
    response.headers.get('content-type') ?? ''
  ).toLowerCase();

  if (contentType.includes('text/event-stream') && response.body) {
    await consumeSseStream(response.body, (sse) => {
      adapter.handleSseEvent(sse, state, emit, options.redactor);
    });
  } else {
    const rawBody = await response.text();
    const trimmed = rawBody.trim();
    if (trimmed.startsWith('data:') || trimmed.startsWith('event:')) {
      const blocks = trimmed.replace(/\r\n/g, '\n').split('\n\n');
      for (const block of blocks) {
        const parsed = parseSseBlock(block);
        if (parsed) {
          adapter.handleSseEvent(parsed, state, emit, options.redactor);
        }
      }
    } else if (trimmed.length > 0) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(trimmed);
      } catch {
        throw new UpstreamHttpError({
          httpStatus: response.status,
          retryable: false,
          errorCode: 'PROTOCOL_PARSE_ERROR',
          message: options.redactor.redact(
            `Unexpected non-JSON ${options.protocol} response: ${trimmed.slice(0, 200)}`,
          ),
        });
      }
      adapter.handleJsonBody(parsedJson, state, emit, options.redactor);
    }
  }

  if (options.strictProtocolCheck && !state.receivedProtocolFrame) {
    throw new UpstreamHttpError({
      httpStatus: response.status,
      retryable: false,
      errorCode: 'PROTOCOL_MISMATCH',
      message: `Response did not match expected ${options.protocol} wire format.`,
    });
  }

  const usage = finalizeTokenUsage({
    observed: state.observedUsage,
    messages: options.messages,
    outputText: state.text,
    thoughtText: state.thought,
  });

  emit({
    type: 'done',
    usage,
    ...(state.finishReason !== undefined
      ? { finishReason: state.finishReason }
      : {}),
  });

  return {
    text: state.text,
    thought: state.thought,
    usage,
    ...(state.finishReason !== undefined
      ? { finishReason: state.finishReason }
      : {}),
    httpStatus: response.status,
  };
}

const goApis = new Map<string, HttpProtocol>([
  ['chat-completions', 'openai-chat'],
  ['responses', 'openai-responses'],
  ['messages', 'anthropic-messages'],
  ['generate-content', 'gemini'],
]);

function goModelProtocol(item: Record<string, unknown>) {
  const api = asRecord(item.api);
  const recommended =
    typeof item.recommended_api === 'string' ? item.recommended_api : '';
  // An API such as interactions can also offer a compatible fallback.
  const supported = Object.keys(api ?? {}).find((key) => goApis.has(key));
  const protocol =
    goApis.get(recommended) ?? (supported ? goApis.get(supported) : null);
  return api || recommended ? { protocol } : {};
}

function modelMetadata(item: Record<string, unknown>) {
  const limit = asRecord(item.limit);
  const context = limit?.context ?? item.contextWindow;
  const output = limit?.output ?? item.maxOutput;
  const inputs =
    item.input_modalities ??
    item.inputModalities ??
    asRecord(item.modalities)?.input ??
    asRecord(item.architecture)?.input_modalities;
  const modalities = new Set<InputModality>();
  if (Array.isArray(inputs)) {
    for (const mime of inputs) {
      if (typeof mime !== 'string') continue;
      if (mime === 'text') modalities.add('text');
      if (mime === 'image' || mime.startsWith('image/'))
        modalities.add('image');
      if (mime === 'audio' || mime.startsWith('audio/'))
        modalities.add('audio');
      if (mime === 'file' || mime === 'application/pdf') modalities.add('file');
    }
  }
  const reasoning = asRecord(item.capabilities)?.reasoning;
  const effort =
    item.supported_reasoning_efforts ??
    item.reasoning_levels ??
    item.reasoningLevels ??
    (reasoning === false ? [] : asRecord(reasoning)?.effort);
  return {
    ...(typeof context === 'number' &&
      Number.isSafeInteger(context) &&
      context > 0 && { contextWindow: context }),
    ...(typeof output === 'number' &&
      Number.isSafeInteger(output) &&
      output > 0 && { maxOutput: output }),
    ...(modalities.size > 0 && { inputModalities: [...modalities] }),
    ...(Array.isArray(effort) && {
      reasoningLevels: REASONING_LEVELS.filter((level) =>
        effort.includes(level),
      ),
    }),
  };
}

function upstreamCapabilityFields(
  metadata: ModelCapabilityMetadata | null,
): Pick<
  UpstreamModelInfo,
  'contextWindow' | 'maxOutput' | 'inputModalities' | 'reasoningLevels'
> {
  if (!metadata) {
    return {};
  }
  return {
    contextWindow: metadata.contextWindow,
    maxOutput: metadata.maxOutput,
    inputModalities: metadata.inputModalities,
    reasoningLevels: metadata.reasoningLevels,
  };
}

export async function fetchUpstreamModels(options: {
  readonly protocol: HttpProtocol;
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly redactor: SecretRedactor;
  readonly signal?: AbortSignal;
  readonly resolveModelCapabilities?: (
    modelId: string,
  ) => ModelCapabilityMetadata | null;
}): Promise<{
  readonly supported: boolean;
  readonly httpStatus?: number;
  readonly models: readonly UpstreamModelInfo[];
  readonly errorMessage?: string;
}> {
  if (options.apiKey) {
    options.redactor.register(options.apiKey);
  }

  const base = trimBaseUrl(options.baseUrl);
  const headers: Record<string, string> = { accept: 'application/json' };
  const go = isOpenCodeGoBase(base);
  const url = go ? OPENCODE_GO_MODELS_URL : `${base}/models`;

  // The public Go directory needs no inference credentials.
  const apiKey = go ? null : options.apiKey;
  if (options.protocol === 'anthropic-messages' && !go) {
    headers['anthropic-version'] = ANTHROPIC_API_VERSION;
    if (apiKey) headers['x-api-key'] = apiKey;
  } else if (options.protocol === 'gemini' && apiKey) {
    headers['x-goog-api-key'] = apiKey;
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers,
      signal: options.signal,
      redirect: 'error',
    });
  } catch (error) {
    const causeMsg =
      error instanceof Error && error.cause instanceof Error
        ? error.cause.message
        : '';
    if (
      /redirect/i.test(causeMsg) ||
      (error instanceof Error && /redirect/i.test(error.message))
    ) {
      return {
        supported: false,
        models: [],
        errorMessage:
          'Upstream HTTP redirect rejected to prevent credential leakage.',
      };
    }
    return {
      supported: false,
      models: [],
      errorMessage: options.redactor.redactError(error),
    };
  }

  if (
    response.status === 404 ||
    response.status === 405 ||
    response.status === 501
  ) {
    return {
      supported: false,
      httpStatus: response.status,
      models: [],
      errorMessage: `Upstream endpoint ${url} does not support model listing (HTTP ${response.status}).`,
    };
  }

  if (!response.ok) {
    const rawText = await response.text().catch(() => '');
    return {
      supported: false,
      httpStatus: response.status,
      models: [],
      errorMessage: extractUpstreamErrorMessage(
        rawText,
        response.status,
        options.redactor,
      ),
    };
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return {
      supported: false,
      httpStatus: response.status,
      models: [],
      errorMessage: 'Upstream /models returned non-JSON payload.',
    };
  }

  const rec = asRecord(parsed);
  const items = Array.isArray(rec?.data)
    ? rec.data
    : Array.isArray(rec?.models)
      ? rec.models
      : Array.isArray(parsed)
        ? parsed
        : null;

  if (!items) {
    return {
      supported: false,
      httpStatus: response.status,
      models: [],
      errorMessage: 'Upstream /models response shape was not recognized.',
    };
  }

  const models: UpstreamModelInfo[] = [];
  for (const rawItem of items) {
    const item = asRecord(rawItem);
    if (!item) {
      continue;
    }
    const rawId =
      (typeof item.id === 'string' ? item.id : undefined) ??
      (typeof item.name === 'string'
        ? item.name.replace(/^models\//, '')
        : undefined) ??
      (typeof item.model === 'string' ? item.model : undefined);
    if (!rawId || rawId.trim().length === 0) {
      continue;
    }
    const id = rawId.trim();
    const displayName =
      (typeof item.display_name === 'string' && item.display_name.trim()) ||
      (typeof item.displayName === 'string' && item.displayName.trim()) ||
      (typeof item.name === 'string' && item.name.trim()) ||
      id;

    const topProvider = asRecord(item.top_provider);
    const contextWindow =
      typeof item.inputTokenLimit === 'number' && item.inputTokenLimit > 0
        ? Math.round(item.inputTokenLimit)
        : typeof item.context_length === 'number' && item.context_length > 0
          ? Math.round(item.context_length)
          : typeof item.context_window === 'number' && item.context_window > 0
            ? Math.round(item.context_window)
            : undefined;
    const maxOutput =
      typeof item.outputTokenLimit === 'number' && item.outputTokenLimit > 0
        ? Math.round(item.outputTokenLimit)
        : typeof topProvider?.max_completion_tokens === 'number' &&
            topProvider.max_completion_tokens > 0
          ? Math.round(topProvider.max_completion_tokens)
          : typeof item.max_output_tokens === 'number' &&
              item.max_output_tokens > 0
            ? Math.round(item.max_output_tokens)
            : undefined;

    models.push({
      id,
      displayName,
      ...upstreamCapabilityFields(
        (options.resolveModelCapabilities ?? knownModelCapabilities)(id),
      ),
      ...modelMetadata(item),
      ...(go && goModelProtocol(item)),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutput !== undefined ? { maxOutput } : {}),
    });
  }

  return {
    supported: true,
    httpStatus: response.status,
    models,
  };
}
