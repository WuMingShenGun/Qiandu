import type { HttpProtocol, ModelTier } from '@qiandu/shared';
import { ApiClientError } from '../../lib/auth-client.ts';

export const UNVERIFIED_MODEL_HINT = '该模型参数尚未验证，请先确认上下文长度';

export const PROTOCOL_LABELS: Readonly<Record<HttpProtocol, string>> = {
  'openai-chat': 'OpenAI Chat',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  gemini: 'Google Gemini',
};

export const TIER_LABELS: Readonly<Record<ModelTier, string>> = {
  fast: '快速模型',
  standard: '标准模型',
  deep: '深度模型',
  vision: '图片处理模型',
};

export function createEmptyProtocolUrls(): Record<HttpProtocol, string> {
  return {
    'openai-chat': '',
    'openai-responses': '',
    'anthropic-messages': '',
    gemini: '',
  };
}

export function computeReorderedIds(
  ids: readonly string[],
  index: number,
  delta: -1 | 1,
): string[] | null {
  const target = index + delta;
  if (index < 0 || index >= ids.length || target < 0 || target >= ids.length) {
    return null;
  }
  const ordered = [...ids];
  const [moved] = ordered.splice(index, 1);
  if (moved === undefined) {
    return null;
  }
  ordered.splice(target, 0, moved);
  return ordered;
}

export function isSwitchableModelUnavailableError(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    error.code === 'MODEL_UNAVAILABLE' &&
    error.canSwitchModel !== false
  );
}

export function matchesModelKeywords(
  query: string,
  fields: readonly string[],
): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const keywords = trimmed.split(/\s+/);
  const haystack = fields.join(' ').toLowerCase();
  return keywords.every((keyword) => haystack.includes(keyword));
}
