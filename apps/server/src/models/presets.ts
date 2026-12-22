import type { HttpProviderPreset, ProtocolBaseUrls } from '@qiandu/shared';

// Go publishes one directory for all of its protocol-specific inference APIs.
const goOrigin = 'https://opencode.ai';
const goRoot = goOrigin + '/inference/go';
const goOpenAI = goRoot + '/openai/v1';
const goProtocols = {
  'openai-chat': goOpenAI,
  'openai-responses': goOpenAI,
  'anthropic-messages': goRoot + '/anthropic/v1',
  gemini: goRoot + '/google/v1beta',
} satisfies ProtocolBaseUrls;

export const OPENCODE_GO_MODELS_URL = goRoot + '/v1/models';
export function isOpenCodeGoBase(base: string) {
  return Object.values(goProtocols).includes(base) || base === goRoot + '/v1';
}

// Older forms persisted both the preset base and its per-protocol overrides.
// Match only the obsolete official addresses, preserving edited endpoints.
const legacyGoUrls = new Map(
  Object.values(goProtocols).map((url) => [url.replace(goRoot, goOrigin), url]),
);

export function resolvePresetUrls(
  preset: string | null,
  baseUrl: string | null,
  protocolBaseUrls: ProtocolBaseUrls,
) {
  if (!baseUrl || (preset !== 'opencode-go' && !legacyGoUrls.has(baseUrl))) {
    return { baseUrl, protocolBaseUrls };
  }
  return {
    baseUrl: legacyGoUrls.get(baseUrl) ?? baseUrl,
    protocolBaseUrls: Object.fromEntries(
      Object.entries(protocolBaseUrls).map(([protocol, url]) => [
        protocol,
        legacyGoUrls.get(url) ?? url,
      ]),
    ),
  };
}

export const BUILTIN_HTTP_PROVIDER_PRESETS: readonly HttpProviderPreset[] = [
  {
    id: 'opencode-go',
    displayName: 'OpenCode Go',
    kind: 'http',
    defaultProtocol: 'openai-chat',
    baseUrl: goOpenAI,
    protocolBaseUrls: goProtocols,
    requiresApiKey: true,
    description:
      '多协议统一网关，按模型自动切换 OpenAI / Anthropic / Gemini 路径。',
  },
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    kind: 'http',
    defaultProtocol: 'openai-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    requiresApiKey: true,
    description: 'DeepSeek 官方 API（OpenAI Chat 兼容协议）。',
  },
  {
    id: 'openai',
    displayName: 'OpenAI',
    kind: 'http',
    defaultProtocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    requiresApiKey: true,
    description: 'OpenAI 官方 API（支持 Responses 与 Chat Completions）。',
  },
  {
    id: 'anthropic',
    displayName: 'Anthropic',
    kind: 'http',
    defaultProtocol: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com/v1',
    requiresApiKey: true,
    description: 'Anthropic Claude 原生 Messages API。',
  },
  {
    id: 'gemini',
    displayName: 'Google Gemini',
    kind: 'http',
    defaultProtocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    requiresApiKey: true,
    description: 'Google Gemini 原生 streamGenerateContent API。',
  },
  {
    id: 'openrouter',
    displayName: 'OpenRouter',
    kind: 'http',
    defaultProtocol: 'openai-chat',
    baseUrl: 'https://openrouter.ai/api/v1',
    requiresApiKey: true,
    description: 'OpenRouter 多模型聚合入口（OpenAI Chat 协议）。',
  },
  {
    id: 'new-api',
    displayName: 'New API (自建中转)',
    kind: 'http',
    defaultProtocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:3000/v1',
    requiresApiKey: true,
    description:
      '个人自建 New API / One API 中转服务模板，可自由修改地址与协议。',
  },
  {
    id: 'ollama',
    displayName: 'Ollama (本地)',
    kind: 'http',
    defaultProtocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    requiresApiKey: false,
    description: '本地 Ollama 服务（无需 API Key）。',
  },
] as const;

export function getHttpProviderPreset(
  presetId: string,
): HttpProviderPreset | undefined {
  return BUILTIN_HTTP_PROVIDER_PRESETS.find((preset) => preset.id === presetId);
}
