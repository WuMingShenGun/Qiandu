import {
  DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY,
  DEFAULT_HTTP_PROVIDER_MAX_CONCURRENCY,
  type AcpDriverPreset,
  type AcpProviderSummary,
  type HttpProviderPreset,
  type ModelProviderSummary,
} from '@qiandu/shared';
import { acpClient } from '../../lib/acp-client.ts';
import { modelsClient } from '../../lib/models-client.ts';
import type { AcpFormState } from './AcpProviderForm.tsx';
import { createEmptyProtocolUrls } from './constants.ts';
import type { ProviderFormState } from './ProviderFormSection.tsx';

export function httpForm(
  source?: HttpProviderPreset | ModelProviderSummary,
): ProviderFormState {
  const provider = source && 'enabled' in source ? source : undefined;
  return {
    editingProviderId: provider?.id ?? null,
    displayName: source?.displayName ?? '',
    defaultProtocol: source?.defaultProtocol ?? 'openai-chat',
    baseUrl: source?.baseUrl ?? '',
    protocolUrls: { ...createEmptyProtocolUrls(), ...source?.protocolBaseUrls },
    apiKey: '',
    clearApiKey: false,
    allowFallback: provider?.allowFallback ?? false,
    maxConcurrency: String(
      provider?.maxConcurrency ?? DEFAULT_HTTP_PROVIDER_MAX_CONCURRENCY,
    ),
  };
}

export function acpForm(
  source?: AcpDriverPreset | AcpProviderSummary,
): AcpFormState {
  const provider = source && 'enabled' in source ? source : undefined;
  return {
    editingId: provider?.id ?? null,
    driver: source?.driver ?? 'agy',
    displayName: source?.displayName ?? '',
    command: source?.command ?? '',
    argsText: source?.args.join(' ') ?? '',
    authHome: provider?.authHomeExternal ? provider.authHome : '',
    maxConcurrency: String(
      source && 'defaultMaxConcurrency' in source
        ? source.defaultMaxConcurrency
        : (provider?.maxConcurrency ?? DEFAULT_ACP_PROVIDER_MAX_CONCURRENCY),
    ),
    allowFallback: provider?.allowFallback ?? false,
    envRaw: '',
    clearEnv: false,
  };
}

function concurrency(raw: string) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1)
    throw new Error('最大并发数必须是大于 0 的整数。');
  return value;
}

export function saveHttpForm(form: ProviderFormState, preset: string | null) {
  const apiKey = form.apiKey.trim();
  const values = {
    displayName: form.displayName.trim(),
    defaultProtocol: form.defaultProtocol,
    baseUrl: form.baseUrl.trim(),
    protocolBaseUrls: Object.fromEntries(
      Object.entries(form.protocolUrls)
        .map(([protocol, url]) => [protocol, url.trim()])
        .filter(([, url]) => url),
    ),
    allowFallback: form.allowFallback,
    maxConcurrency: concurrency(form.maxConcurrency),
    ...(apiKey ? { apiKey } : {}),
  };
  return form.editingProviderId
    ? modelsClient.updateProvider(form.editingProviderId, {
        ...values,
        ...(form.clearApiKey ? { apiKey: null } : {}),
      })
    : modelsClient.createProvider({ ...values, preset });
}

export function saveAcpForm(form: AcpFormState) {
  const authHome = form.authHome.trim();
  const values = {
    displayName: form.displayName.trim(),
    command: form.command.trim(),
    args: form.argsText.trim().split(/\s+/).filter(Boolean),
    maxConcurrency: concurrency(form.maxConcurrency),
    allowFallback: form.allowFallback,
    ...(form.envRaw.trim() ? { envRaw: form.envRaw } : {}),
  };
  return form.editingId
    ? acpClient.updateProvider(form.editingId, {
        ...values,
        authHome: authHome || null,
        ...(form.clearEnv ? { envRaw: null } : {}),
      })
    : acpClient.createProvider({
        ...values,
        driver: form.driver,
        displayName: values.displayName || undefined,
        ...(authHome ? { authHome } : {}),
      });
}
