import { randomUUID } from 'node:crypto';
import {
  WEB_SEARCH_DEFAULTS,
  type WebSearchProviderRecord,
  type UpdateWebSearchRequest,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ModelServiceError } from '../models/errors.ts';
import {
  endpoint,
  invalid,
  serviceKeys,
  validateFields,
  type ServiceDeps,
} from './service-config.ts';

export function parseWebSearch(
  body: Record<string, unknown>,
): UpdateWebSearchRequest {
  validateFields(body, {
    preset: 'string',
    baseUrl: 'string',
    displayName: 'string',
    apiKey: 'nullable',
    authHeader: 'nullable',
    authPrefix: 'nullable',
    httpMethod: 'string',
    enableFetch: 'boolean',
    enabled: 'boolean',
    isDefault: 'boolean',
    sortOrder: 'number',
  });
  if (
    body.preset !== undefined &&
    !Object.hasOwn(WEB_SEARCH_DEFAULTS, String(body.preset))
  )
    invalid();
  if (
    body.httpMethod !== undefined &&
    body.httpMethod !== 'GET' &&
    body.httpMethod !== 'POST'
  )
    invalid();
  if (body.sortOrder !== undefined && !Number.isSafeInteger(body.sortOrder))
    invalid();
  return body;
}

export function createWebProviderStore(deps: ServiceDeps) {
  const { db, clock } = deps;
  function list(): WebSearchProviderRecord[] {
    return db
      .prepare(
        `SELECT id,preset,display_name AS displayName,base_url AS baseUrl,api_key_masked AS apiKeyMasked,
      api_key_encrypted AS apiKeyEncrypted,
      auth_header AS authHeader,auth_prefix AS authPrefix,http_method AS httpMethod,enable_fetch AS enableFetch,
      enabled,is_default AS isDefault,sort_order AS sortOrder,created_at AS createdAt,updated_at AS updatedAt
      FROM web_search_providers ORDER BY sort_order,created_at,rowid`,
      )
      .all()
      .map((row) => {
        const id = String(row.id);
        const encryptedKey = row.apiKeyEncrypted as string | null;
        const canDecryptKey =
          !!encryptedKey && serviceKeys(deps, id).read(encryptedKey).length > 0;
        const { apiKeyEncrypted: _unused, ...rest } = row;
        return {
          ...rest,
          apiKeyMasked: canDecryptKey
            ? (row.apiKeyMasked as string | null)
            : null,
          hasApiKey: canDecryptKey,
          enabled: !!row.enabled,
          enableFetch: !!row.enableFetch,
          isDefault: !!row.isDefault,
        } as unknown as WebSearchProviderRecord;
      });
  }
  function get(id: string) {
    const result = list().find((row) => row.id === id);
    if (!result)
      throw new ModelServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        category: 'network',
        message: '找不到此搜索源。',
      });
    return result;
  }
  function encrypted(id: string) {
    return db
      .prepare('SELECT api_key_encrypted FROM web_search_providers WHERE id=?')
      .get(id)?.api_key_encrypted as string | null;
  }
  function key(id: string) {
    return serviceKeys(deps, id).read(encrypted(id));
  }
  function save(input: UpdateWebSearchRequest, providerId?: string) {
    return withImmediateTransaction(db, () => {
      const id = providerId ?? randomUUID();
      const current = providerId ? get(id) : undefined;
      const preset = input.preset ?? current?.preset ?? invalid();
      const same = current?.preset === preset;
      const defaults = same ? current : WEB_SEARCH_DEFAULTS[preset];
      const baseUrl = endpoint(input.baseUrl ?? defaults.baseUrl);
      const displayName = (input.displayName ?? defaults.displayName).trim();
      const enabled = input.enabled ?? current?.enabled ?? false;
      const isDefault = input.isDefault ?? current?.isDefault ?? false;
      const method = input.httpMethod ?? (same ? current.httpMethod : 'POST');
      const authHeader =
        (input.authHeader === undefined
          ? defaults.authHeader
          : input.authHeader
        )?.trim() || null;
      const authPrefix =
        (input.authPrefix === undefined
          ? defaults.authPrefix
          : input.authPrefix
        )?.trim() || null;
      if (
        !displayName ||
        (authHeader &&
          (!/^[a-zA-Z0-9-]+$/.test(authHeader) ||
            /^(host|content-length|transfer-encoding|connection|content-type|cookie)$/i.test(
              authHeader,
            ))) ||
        (authPrefix && !/^[\w.-]+$/.test(authPrefix))
      )
        invalid();
      if (preset !== 'custom' && method !== 'POST') invalid();
      const secret = serviceKeys(deps, id).update(
        input.apiKey,
        providerId ? encrypted(id) : null,
        same && current.baseUrl === baseUrl,
      );
      if (enabled && !secret.hasApiKey && preset !== 'custom')
        invalid('启用此搜索源前请填写密钥。');
      if (secret.hasApiKey && !authHeader) invalid('请填写认证请求头。');
      const now = clock.toIsoString();
      if (isDefault)
        db.prepare(
          'UPDATE web_search_providers SET is_default=0,updated_at=? WHERE is_default=1',
        ).run(now);
      db.prepare(
        `INSERT INTO web_search_providers(id,preset,display_name,base_url,api_key_encrypted,api_key_masked,auth_header,auth_prefix,http_method,enable_fetch,enabled,is_default,sort_order,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET preset=excluded.preset,display_name=excluded.display_name,
        base_url=excluded.base_url,api_key_encrypted=excluded.api_key_encrypted,api_key_masked=excluded.api_key_masked,
        auth_header=excluded.auth_header,auth_prefix=excluded.auth_prefix,http_method=excluded.http_method,enable_fetch=excluded.enable_fetch,
        enabled=excluded.enabled,is_default=excluded.is_default,sort_order=excluded.sort_order,updated_at=excluded.updated_at`,
      ).run(
        id,
        preset,
        displayName,
        baseUrl,
        secret.apiKeyEncrypted,
        secret.apiKeyMasked,
        authHeader,
        authPrefix,
        method,
        0,
        Number(enabled),
        Number(isDefault),
        input.sortOrder ?? current?.sortOrder ?? 0,
        current?.createdAt ?? now,
        now,
      );
      return get(id);
    });
  }
  function remove(id: string) {
    return withImmediateTransaction(db, () => {
      get(id);
      db.prepare('DELETE FROM web_search_providers WHERE id=?').run(id);
      return { deletedId: id };
    });
  }
  return { list, get, save, remove, key };
}
