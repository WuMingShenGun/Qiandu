import {
  ACP_CHAT_AGENT_NAME,
  DEFAULT_ACP_IDLE_TIMEOUT_MS,
  DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY,
  type AcpDriver,
  type AcpDriverPreset,
} from '@qiandu/shared';

export const BUILTIN_ACP_DRIVER_PRESETS: readonly AcpDriverPreset[] = [
  {
    id: 'agy',
    driver: 'agy',
    displayName: 'Antigravity CLI (agy)',
    command: 'agy',
    args: ['acp', '--agent', ACP_CHAT_AGENT_NAME],
    loginCommand: 'agy',
    loginArgs: ['login', '--no-browser'],
    pureChat: true,
    defaultMaxConcurrency: DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY,
    defaultIdleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    description:
      'Google Antigravity CLI over stdio ACP JSON-RPC 2.0 with toolless qiandu-chat agent isolation.',
  },
] as const;

export function getAcpDriverPreset(driver: AcpDriver): AcpDriverPreset {
  const found = BUILTIN_ACP_DRIVER_PRESETS.find(
    (item) => item.driver === driver,
  );
  if (!found) {
    throw new Error(`Unsupported ACP driver: ${driver}`);
  }
  return found;
}
