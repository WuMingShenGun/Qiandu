import type { GatewayMessage, TokenUsage } from '@qiandu/shared';

const CJK_REGEX = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;

export function estimateTextTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  const cjkMatches = trimmed.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = Math.max(0, trimmed.length - cjkCount);
  const estimated = Math.ceil(cjkCount * 0.75 + nonCjkCount / 4);
  return Math.max(1, estimated);
}

export function estimateMessagesTokens(
  messages: readonly GatewayMessage[],
): number {
  let total = 0;
  for (const message of messages) {
    total += 4;
    if (typeof message.content === 'string') {
      total += estimateTextTokens(message.content);
    } else {
      for (const part of message.content) {
        if (part.type === 'text') {
          total += estimateTextTokens(part.text);
        } else {
          total += 256;
        }
      }
    }
  }
  return messages.length > 0 ? Math.max(1, total) : 0;
}

export interface PartialObservedUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheHitTokens?: number;
  cacheWriteTokens?: number;
}

export function finalizeTokenUsage(input: {
  readonly observed: PartialObservedUsage;
  readonly messages: readonly GatewayMessage[];
  readonly outputText: string;
  readonly thoughtText: string;
}): TokenUsage {
  const hasRealInput =
    typeof input.observed.inputTokens === 'number' &&
    Number.isFinite(input.observed.inputTokens) &&
    input.observed.inputTokens >= 0;
  const hasRealOutput =
    typeof input.observed.outputTokens === 'number' &&
    Number.isFinite(input.observed.outputTokens) &&
    input.observed.outputTokens >= 0;

  if (hasRealInput && hasRealOutput) {
    return {
      inputTokens: Math.round(input.observed.inputTokens!),
      outputTokens: Math.round(input.observed.outputTokens!),
      cacheHitTokens: Math.max(
        0,
        Math.round(input.observed.cacheHitTokens ?? 0),
      ),
      cacheWriteTokens: Math.max(
        0,
        Math.round(input.observed.cacheWriteTokens ?? 0),
      ),
      usageEstimated: false,
    };
  }

  const combinedOutput = `${input.thoughtText}${input.outputText}`;
  return {
    inputTokens: hasRealInput
      ? Math.round(input.observed.inputTokens!)
      : estimateMessagesTokens(input.messages),
    outputTokens: hasRealOutput
      ? Math.round(input.observed.outputTokens!)
      : estimateTextTokens(combinedOutput),
    cacheHitTokens: Math.max(0, Math.round(input.observed.cacheHitTokens ?? 0)),
    cacheWriteTokens: Math.max(
      0,
      Math.round(input.observed.cacheWriteTokens ?? 0),
    ),
    usageEstimated: true,
  };
}

interface ModelCallBudget {
  readonly inputTokens: number;
  readonly effectiveMaxOutputTokens: number;
}

export function computeModelCallBudget(input: {
  readonly messages: readonly GatewayMessage[];
  readonly contextWindow: number;
  readonly maxOutput: number;
  readonly requestedMaxOutputTokens?: number;
}): ModelCallBudget {
  const inputTokens = estimateMessagesTokens(input.messages);
  const contextWindow = Math.max(1, Math.round(input.contextWindow));
  const maxOutput = Math.max(1, Math.round(input.maxOutput));
  const remainingContext = Math.max(1, contextWindow - inputTokens);
  const requested = input.requestedMaxOutputTokens ?? maxOutput;
  const effectiveMaxOutputTokens = Math.max(
    1,
    Math.min(requested, maxOutput, remainingContext),
  );
  return {
    inputTokens,
    effectiveMaxOutputTokens,
  };
}
