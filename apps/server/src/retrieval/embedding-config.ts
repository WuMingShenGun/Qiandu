import {
  isLoopbackEndpoint,
  ZHIPU_EMBEDDING,
  type EmbeddingSettingsRecord,
  type UpdateEmbeddingSettingsRequest,
  type EmbeddingTestResponse,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { digest } from './local-index.ts';
import {
  endpoint,
  invalid,
  requestService,
  serviceKeys,
  upstream,
  validateFields,
  type ServiceDeps,
} from './service-config.ts';
import { localEndpoint } from './outbound.ts';

export function parseEmbeddingSettings(
  body: Record<string, unknown>,
  test = false,
): UpdateEmbeddingSettingsRequest {
  validateFields(
    body,
    {
      enabled: 'boolean',
      preset: 'string',
      baseUrl: 'string',
      modelId: 'string',
      dimensions: 'number',
      apiKey: 'nullable',
      isLocal: 'boolean',
    },
    test,
  );
  if (
    body.preset !== undefined &&
    body.preset !== 'custom' &&
    body.preset !== 'zhipu-embedding-3'
  )
    invalid();
  return body;
}

type EmbeddingConfig = EmbeddingSettingsRecord & {
  apiKeyEncrypted: string | null;
};
export function fingerprint(config: EmbeddingConfig) {
  return digest(
    JSON.stringify([
      config.preset,
      config.baseUrl,
      config.modelId,
      config.dimensions,
      config.isLocal,
      config.enabled,
      config.apiKeyEncrypted,
    ]),
  );
}

export function createEmbeddingConfig(deps: ServiceDeps) {
  const { db, clock } = deps;
  const keys = serviceKeys(deps, 'embedding');
  function read(): EmbeddingConfig {
    const row = db
      .prepare('SELECT * FROM embedding_settings WHERE id=1')
      .get()!;
    const encryptedKey = row.api_key_encrypted as string | null;
    const canDecryptKey = !!encryptedKey && keys.read(encryptedKey).length > 0;
    return {
      enabled: row.enabled === 1,
      preset: row.preset === 'custom' ? 'custom' : 'zhipu-embedding-3',
      baseUrl: String(row.base_url),
      modelId: String(row.model_id),
      dimensions: Number(row.dimensions),
      apiKeyEncrypted: encryptedKey,
      apiKeyMasked: canDecryptKey
        ? (row.api_key_masked as string | null)
        : null,
      hasApiKey: canDecryptKey,
      isLocal: row.is_local === 1,
      updatedAt: String(row.updated_at),
    };
  }
  function settings(): EmbeddingSettingsRecord {
    const {
      enabled,
      preset,
      baseUrl,
      modelId,
      dimensions,
      isLocal,
      hasApiKey,
      apiKeyMasked,
      updatedAt,
    } = read();
    return {
      enabled,
      preset,
      baseUrl,
      modelId,
      dimensions,
      isLocal,
      hasApiKey,
      apiKeyMasked,
      updatedAt,
    };
  }
  function resolve(
    input: UpdateEmbeddingSettingsRequest,
    current = read(),
  ): EmbeddingConfig {
    const preset = input.preset ?? current.preset;
    const changed = preset !== current.preset;
    const defaults = changed ? ZHIPU_EMBEDDING : current;
    const baseUrl = endpoint(input.baseUrl ?? defaults.baseUrl);
    const modelId = (input.modelId ?? defaults.modelId).trim();
    const dimensions = input.dimensions ?? defaults.dimensions;
    const isLocal =
      input.isLocal ??
      (changed || baseUrl !== current.baseUrl
        ? isLoopbackEndpoint(baseUrl)
        : current.isLocal);
    if (
      !modelId ||
      !Number.isInteger(dimensions) ||
      dimensions < 64 ||
      dimensions > 8192
    )
      invalid('请填写模型 ID 和 64 至 8192 之间的整数维度。');
    if (
      preset === 'zhipu-embedding-3' &&
      (isLocal ||
        baseUrl !== ZHIPU_EMBEDDING.baseUrl ||
        modelId !== ZHIPU_EMBEDDING.modelId)
    )
      invalid('自定义服务请切换预设。');
    const secret = keys.update(
      input.apiKey,
      current.apiKeyEncrypted,
      !changed && current.baseUrl === baseUrl,
    );
    const enabled = input.enabled ?? current.enabled;
    if (
      enabled &&
      !(isLocal && localEndpoint(new URL(baseUrl))) &&
      !secret.hasApiKey
    )
      invalid('启用云端向量服务前请填写密钥。');
    return {
      enabled,
      preset,
      baseUrl,
      modelId,
      dimensions,
      isLocal,
      ...secret,
      updatedAt: clock.toIsoString(),
    };
  }
  function update(input: UpdateEmbeddingSettingsRequest) {
    const changed = withImmediateTransaction(db, () => {
      const current = read();
      const next = resolve(input, current);
      db.prepare(
        `UPDATE embedding_settings SET enabled=?,preset=?,base_url=?,model_id=?,dimensions=?,api_key_encrypted=?,api_key_masked=?,is_local=?,updated_at=? WHERE id=1`,
      ).run(
        Number(next.enabled),
        next.preset,
        next.baseUrl,
        next.modelId,
        next.dimensions,
        next.apiKeyEncrypted,
        next.apiKeyMasked,
        Number(next.isLocal),
        next.updatedAt,
      );
      return fingerprint(current) !== fingerprint(next);
    });
    return { changed, settings: settings() };
  }
  async function embed(
    config: EmbeddingConfig,
    input: string,
    signal?: AbortSignal,
    current?: () => boolean,
  ): Promise<number[]> {
    const key = keys.read(config.apiKeyEncrypted);
    const payload = (await requestService(
      `${config.baseUrl}/embeddings`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({
          model: config.modelId,
          dimensions: config.dimensions,
          input,
        }),
        signal,
        current,
      },
      deps,
    )) as { data?: { embedding?: unknown }[] } | null;
    const values = payload?.data?.[0]?.embedding;
    if (
      !Array.isArray(values) ||
      values.length !== config.dimensions ||
      !values.every(
        (value) =>
          typeof value === 'number' && Number.isFinite(Math.fround(value)),
      ) ||
      !values.some((value) => Math.fround(value) !== 0)
    ) {
      deps.logger.warn('向量接口返回无效向量。');
      upstream(`向量必须包含 ${config.dimensions} 个有限数值，且不能全为零。`);
    }
    return values;
  }
  async function test(
    input: UpdateEmbeddingSettingsRequest,
  ): Promise<EmbeddingTestResponse> {
    const config = resolve(input);
    if (
      !(config.isLocal && localEndpoint(new URL(config.baseUrl))) &&
      !config.hasApiKey
    )
      invalid('请填写密钥。');
    const vector = await embed(config, '连接测试');
    return { ok: true, dimensions: vector.length };
  }
  return { read, settings, update, test, embed };
}
