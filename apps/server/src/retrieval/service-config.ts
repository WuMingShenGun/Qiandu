import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '@qiandu/shared';
import { ModelServiceError } from '../models/errors.ts';
import { SecretDecryptionError, type SecretCipher } from '../secrets/crypto.ts';
import { maskSecretTail4, type SecretRedactor } from '../secrets/redaction.ts';
import { allowedProvider, localEndpoint, requestText } from './outbound.ts';

export interface ServiceDeps {
  db: DatabaseSync;
  clock: Clock;
  cipher: SecretCipher;
  redactor: SecretRedactor;
  logger: { warn(message: string): void };
}

export function invalid(message = '请检查配置字段和取值。'): never {
  throw new ModelServiceError({
    statusCode: 400,
    category: 'network',
    code: 'VALIDATION_ERROR',
    message,
  });
}

export function upstream(message: string): never {
  throw new ModelServiceError({
    statusCode: 502,
    category: 'upstream',
    code: 'UPSTREAM_ERROR',
    message,
    retryable: true,
  });
}

function providerUrl(value: string) {
  const url = URL.parse(value);
  return url && allowedProvider(url) && !url.search && !url.hash ? url : null;
}

export function embeddingConfigured(
  baseUrl: string,
  hasApiKey: boolean,
  isLocal: boolean,
) {
  const url = providerUrl(baseUrl);
  return !!url && (hasApiKey || (isLocal && localEndpoint(url)));
}

export function searchConfigured(
  baseUrl: string,
  hasApiKey: boolean,
  preset: string,
) {
  return !!providerUrl(baseUrl) && (preset === 'custom' || hasApiKey);
}

export function endpoint(value: string) {
  const url = providerUrl(value);
  if (!url)
    invalid(
      '请填写不含凭据、查询串和片段的 HTTPS 地址。仅回环和私网 IP 可使用 HTTP。',
    );
  return url.href.replace(/\/+$/, '');
}

export function validateFields(
  body: Record<string, unknown>,
  fields: Record<string, 'string' | 'number' | 'boolean' | 'nullable'>,
  allowEmpty = false,
) {
  if (!allowEmpty && !Object.keys(body).length) invalid();
  for (const [field, value] of Object.entries(body)) {
    if (!Object.hasOwn(fields, field)) invalid();
    if (fields[field] === 'nullable' && value === null) continue;
    if (
      typeof value !== (fields[field] === 'nullable' ? 'string' : fields[field])
    )
      invalid();
    if (
      typeof value === 'string' &&
      (value.length > 2048 || /[\r\n\0]/.test(value))
    )
      invalid();
  }
}

export function serviceKeys({ cipher }: ServiceDeps, context: string) {
  function read(encrypted: string | null) {
    return encrypted ? cipher.decrypt(encrypted, context) : '';
  }
  function update(
    key: string | null | undefined,
    encrypted: string | null,
    sameEndpoint: boolean,
  ) {
    let previous = '';
    if (sameEndpoint && encrypted) {
      try {
        previous = read(encrypted);
      } catch (error) {
        if (!(error instanceof SecretDecryptionError)) {
          throw error;
        }
        // Cross-machine master.key mismatch: allow saving a fresh key or disabling.
        previous = '';
      }
    }
    const plain = key === undefined ? previous : (key?.trim() ?? '');
    if (plain && !/^[!-~]+$/.test(plain)) invalid('密钥包含无效字符。');
    return {
      apiKeyEncrypted: !plain
        ? null
        : plain === previous
          ? encrypted
          : cipher.encrypt(plain, context),
      apiKeyMasked: plain ? maskSecretTail4(plain) : null,
      hasApiKey: !!plain,
    };
  }
  return { read, update };
}

export async function requestService(
  url: string,
  init: NonNullable<Parameters<typeof requestText>[1]>,
  deps: ServiceDeps,
): Promise<unknown> {
  try {
    return JSON.parse(await requestText(new URL(url), init));
  } catch {
    if (!init.signal?.aborted) deps.logger.warn('检索服务请求失败。');
    upstream('服务请求失败，请检查地址、密钥和服务状态。');
  }
}
