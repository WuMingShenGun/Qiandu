import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  COGNITIVE_API_ROUTES,
  MODEL_API_ROUTES,
  createManualClock,
  type GatewayTaskType,
  type ModelTier,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from '../src/http/server.ts';
import { createAuthClient } from '../../web/src/lib/auth-client.ts';
import {
  createCapabilitiesClient,
  type FetchLike,
} from '../../web/src/lib/capabilities-client.ts';
import { createModelsClient } from '../../web/src/lib/models-client.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSameOriginFetch(baseUrl: string): {
  readonly fetchImpl: FetchLike;
  getCapabilitiesHttpCount(): number;
} {
  let cookiePair: string | null = null;
  let capabilitiesHttpCount = 0;

  const fetchImpl: FetchLike = async (input, init) => {
    if (input === API_ROUTES.capabilities) {
      capabilitiesHttpCount += 1;
    }

    const headers = new Headers(init?.headers);
    if (cookiePair !== null) {
      headers.set('cookie', cookiePair);
    }

    const response = await fetch(`${baseUrl}${input}`, {
      ...init,
      headers,
    });

    const setCookie = response.headers.get('set-cookie');
    if (setCookie) {
      if (setCookie.includes('Max-Age=0')) {
        cookiePair = null;
      } else {
        const match = /qiandu_session=([^;]+)/.exec(setCookie);
        if (match && match[1]) {
          cookiePair = `qiandu_session=${match[1]}`;
        }
      }
    }

    return response;
  };

  return {
    fetchImpl,
    getCapabilitiesHttpCount: () => capabilitiesHttpCount,
  };
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const server = runningServers.pop();
    if (server) {
      await server.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('real-HTTP modelsClient + capabilitiesClient cache invalidation integration', () => {
  it('releases known models and context-confirmed custom models immediately over HTTP', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-auto-models-'),
      webDistDir: makeTempDir('qiandu-auto-models-web-'),
      authMode: 'none',
    });
    runningServers.push(server);
    const { url } = await server.start();
    const transport = createSameOriginFetch(url);
    const capabilities = createCapabilitiesClient({
      fetchImpl: transport.fetchImpl,
    });
    const models = createModelsClient({
      capabilities,
      fetchImpl: transport.fetchImpl,
    });
    await models.createProvider({
      id: 'auto-provider',
      displayName: 'Auto provider',
      defaultProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:11434/v1',
    });
    const known = await models.createModel({
      providerId: 'auto-provider',
      modelId: 'gpt-4o-mini',
    });
    expect(known.model).toMatchObject({
      capabilitySource: 'known',
      enabled: true,
    });
    expect((await capabilities.get()).features.prep).toEqual({
      available: true,
      reason: null,
    });

    const custom = await models.createModel({
      providerId: 'auto-provider',
      modelId: 'custom-reader',
      contextWindow: 32_771,
    });
    expect(custom.model).toMatchObject({
      contextWindow: 32_771,
      maxOutput: 8_192,
      capabilitySource: 'user-confirmed',
      enabled: true,
    });
    expect((await capabilities.get()).models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: known.model.id, available: true }),
        expect.objectContaining({ id: custom.model.id, available: true }),
      ]),
    );
  });

  async function cognitiveFixture() {
    const hits: unknown[] = [];
    const upstream = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        hits.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
      });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    const address = upstream.address();
    if (!address || typeof address === 'string')
      throw new Error('No upstream address');
    const config = {
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-settings-'),
      webDistDir: makeTempDir('qiandu-settings-web-'),
      authMode: 'none' as const,
    };
    const server = createQianduServer(config);
    runningServers.push(server);
    const { url } = await server.start();
    const { fetchImpl } = createSameOriginFetch(url);
    const capabilities = createCapabilitiesClient({ fetchImpl });
    const auth = createAuthClient({ fetchImpl, capabilities });
    const models = createModelsClient({ fetchImpl, capabilities });
    const providerId = 'local';
    await models.createProvider({
      id: providerId,
      displayName: 'Local',
      defaultProtocol: 'openai-chat',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
    });
    async function addModel(modelId: string, tier: ModelTier, sortOrder = 1) {
      const result = await models.createModel({
        providerId,
        modelId,
        tier,
        contextWindow: 4096,
        maxOutput: 1024,
        inputModalities: ['text'],
        reasoningLevels: ['low', 'medium', 'high'],
        sortOrder,
      });
      return result.model.id;
    }
    let sequence = 0;
    const invoke = (taskType: GatewayTaskType, model?: string) =>
      models.invokeModel({
        taskType,
        model,
        messages: [{ role: 'user', content: 'question' }],
        requestId: `request-${++sequence}`,
      });
    async function send(
      path: string,
      method: string,
      body: unknown,
      status: number,
    ) {
      const response = await fetch(url + path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload: unknown = await response.json();
      expect(response.status, JSON.stringify(payload)).toBe(status);
      return payload;
    }
    return {
      config,
      server,
      auth,
      models,
      capabilities,
      addModel,
      invoke,
      send,
      hits,
      upstream,
    };
  }

  it('routes all tasks, honors a shared binding and refuses disabled or deleted slots even with healthy peers', async ({
    onTestFinished,
  }) => {
    const { server, models, hits, addModel, invoke, upstream, send } =
      await cognitiveFixture();
    onTestFinished(() => {
      upstream.close();
    });
    expect(
      (await models.getTierRoutingDefaults()).slots.map((slot) => [
        slot.tier,
        slot.catalogModelId,
        slot.reasoningLevel,
      ]),
    ).toEqual([
      ['fast', null, 'low'],
      ['standard', null, 'medium'],
      ['deep', null, 'high'],
      ['vision', null, null],
    ]);
    const common = await addModel('common', 'standard');
    const unavailable = {
      status: 503,
      code: 'MODEL_UNAVAILABLE',
      canSwitchModel: true,
    };
    await expect(invoke('prep')).rejects.toMatchObject(unavailable);
    expect(hits).toHaveLength(0);
    await addModel('slower', 'deep', 2);
    await addModel('preferred', 'deep', 0);
    await addModel('quick', 'fast');
    for (const task of ['parse', 'research', 'classify'] as const)
      expect((await invoke(task)).execution.modelId).toBe('quick');
    for (const task of ['chat', 'learn', 'review'] as const)
      expect((await invoke(task)).execution.modelId).toBe('common');
    for (const task of ['post', 'prep'] as const)
      expect((await invoke(task)).execution.modelId).toBe('preferred');
    expect(hits[0]).toMatchObject({ reasoning_effort: 'low' });
    expect(hits[3]).toMatchObject({ reasoning_effort: 'medium' });
    expect(hits[6]).toMatchObject({ reasoning_effort: 'high' });
    const slot = {
      tier: 'deep',
      catalogModelId: common,
      reasoningLevel: 'medium',
    } as const;
    const unconfirmed = await models.createModel({
      providerId: 'local',
      modelId: 'pending',
    });
    for (const slots of [
      [],
      [null],
      [slot, slot],
      [{ ...slot, tier: 'unknown' }],
      [{ ...slot, tier: 'vision' }],
      [{ ...slot, catalogModelId: 12 }],
      [{ ...slot, reasoningLevel: 'max' }],
      [
        slot,
        { ...slot, tier: 'standard', catalogModelId: unconfirmed.model.id },
      ],
    ]) {
      expect(
        await send(COGNITIVE_API_ROUTES.routingDefaults, 'PUT', { slots }, 400),
      ).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    }
    expect((await invoke('prep')).execution.modelId).toBe('preferred');
    await models.updateTierRoutingDefaults({
      slots: [slot, { ...slot, tier: 'standard' }],
    });
    expect((await invoke('prep')).execution.catalogModelId).toBe(common);
    expect(hits.at(-1)).toMatchObject({ reasoning_effort: 'medium' });
    expect((await invoke('learn')).execution.catalogModelId).toBe(common);
    expect((await invoke('post', 'quick')).execution.modelId).toBe('quick');
    expect(hits.at(-1)).not.toHaveProperty('reasoning_effort');
    const database = server.getDatabase()!.db;
    const binding = () =>
      database
        .prepare(
          `SELECT catalog_model_id, explicit_binding, bound_model_id_snapshot
       FROM tier_model_defaults WHERE tier='deep'`,
        )
        .get();
    expect(binding()).toEqual({
      catalog_model_id: common,
      explicit_binding: 1,
      bound_model_id_snapshot: common,
    });
    const before = hits.length;
    await models.updateModel(common, { enabled: false });
    await expect(invoke('prep')).rejects.toMatchObject(unavailable);
    await expect(
      models.updateTierRoutingDefaults({ slots: [slot] }),
    ).rejects.toMatchObject({ status: 400 });
    await models.deleteModel(common);
    expect(binding()).toEqual({
      catalog_model_id: null,
      explicit_binding: 1,
      bound_model_id_snapshot: common,
    });
    expect(database.prepare('SELECT * FROM system_meta').all()).toEqual([]);
    await expect(invoke('prep')).rejects.toMatchObject(unavailable);
    await models.createModel({
      id: common,
      providerId: 'local',
      modelId: 'replacement',
      tier: 'standard',
      contextWindow: 4096,
      maxOutput: 1024,
      inputModalities: ['text'],
      reasoningLevels: ['low'],
    });
    await expect(invoke('prep')).rejects.toMatchObject(unavailable);
    expect(hits).toHaveLength(before);
    expect((await models.getTierRoutingDefaults()).slots).toContainEqual(
      expect.objectContaining({
        tier: 'deep',
        catalogModelId: null,
        missingBoundModelId: common,
      }),
    );
    await models.updateTierRoutingDefaults({
      slots: [{ ...slot, reasoningLevel: 'low' }],
    });
    expect((await invoke('prep')).execution.modelId).toBe('replacement');
    await models.updateTierRoutingDefaults({
      slots: [{ ...slot, catalogModelId: null }],
    });
    expect(binding()).toEqual({
      catalog_model_id: null,
      explicit_binding: 0,
      bound_model_id_snapshot: null,
    });
    expect((await invoke('prep')).execution.modelId).toBe('preferred');
  });

  it('clamps unbound default reasoning without downgrading explicit reasoning', async ({
    onTestFinished,
  }) => {
    const { models, hits, upstream, invoke } = await cognitiveFixture();
    onTestFinished(() => {
      upstream.close();
    });
    await models.createModel({
      providerId: 'local',
      modelId: 'limited',
      tier: 'deep',
      contextWindow: 4096,
      maxOutput: 1024,
      inputModalities: ['text'],
      reasoningLevels: ['low'],
    });
    await invoke('prep');
    expect(hits).toMatchObject([{ model: 'limited', reasoning_effort: 'low' }]);
    await expect(
      models.invokeModel({
        taskType: 'prep',
        reasoningLevel: 'high',
        requestId: 'explicit',
        messages: [{ role: 'user', content: 'question' }],
      }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    expect(hits).toHaveLength(1);
  });

  it('checks global and per-book permissions before resolution, replay and outbound requests', async ({
    onTestFinished,
  }) => {
    const { server, auth, addModel, send, hits, upstream } =
      await cognitiveFixture();
    onTestFinished(() => {
      upstream.close();
    });
    const database = server.getDatabase()!.db;
    database.exec(
      `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,created_at,updated_at) VALUES ('test','hash','Test','file.pdf',123,'books/test/file.pdf','now','now')`,
    );
    await addModel('chat', 'standard');
    const request = {
      bookId: 'test',
      taskType: 'chat',
      messages: [{ role: 'user', content: 'sample' }],
      requestId: 'book-request',
    };
    const post = (status: number, fields: Record<string, unknown> = {}) =>
      send(
        MODEL_API_ROUTES.modelsInvoke,
        'POST',
        { ...request, ...fields },
        status,
      );
    await post(200);
    expect(hits.length).toBe(1);
    await post(409, { bookId: undefined });
    database.exec('UPDATE books SET allow_outbound_content=0');
    expect(await post(403)).toMatchObject({
      error: {
        code: 'FORBIDDEN',
        reason: 'book_not_authorized',
        requestId: request.requestId,
      },
    });
    await post(403, { requestId: 'another', model: 'missing' });
    await post(404, { bookId: 'missing' });
    await post(400, { bookId: 123 });
    database.exec("UPDATE books SET deleted_at='now'");
    await post(404);
    await auth.setAiEnabled(false);
    expect(await post(503)).toMatchObject({
      error: {
        code: 'MODEL_UNAVAILABLE',
        reason: 'ai_off',
        requestId: request.requestId,
      },
    });
    expect(await post(503, { bookId: undefined })).toMatchObject({
      error: { reason: 'ai_off', requestId: request.requestId },
    });
    expect(hits.length).toBe(1);
  });

  it('validates settings atomically, refreshes cached capabilities and persists preferences across restarts', async ({
    onTestFinished,
  }) => {
    const { server, auth, config, send, capabilities, upstream } =
      await cognitiveFixture();
    onTestFinished(() => {
      upstream.close();
    });
    const limits = {
      dailyNew: 30,
      dailyTotal: 100,
      perBookRatio: 0.4,
      prepMaxParallel: 8,
    };
    const patch = {
      ...limits,
      timezone: 'Asia/Shanghai',
      targetRetention: 0.9,
      allowAnswerPaste: true,
    };
    expect(await auth.getCognitiveSettings()).toMatchObject({
      timezone: 'UTC',
      allowAnswerPaste: false,
      targetRetention: 0.8,
      prepMaxParallel: 3,
    });
    expect((await capabilities.get()).limits.prepMaxParallel).toBe(3);
    const updated = await auth.updateCognitiveSettings(patch);
    expect(updated).toMatchObject(patch);
    expect((await capabilities.get()).limits).toEqual(limits);
    for (const invalid of [
      {},
      { aiEnabled: true },
      { timezone: 'No/Such' },
      { timezone: '+01:00' },
      { prepMaxParallel: 0 },
      { prepMaxParallel: 9 },
      { prepMaxParallel: 1.5 },
      { allowAnswerPaste: 1 },
      { dailyNew: 4 },
      { dailyTotal: 101 },
      { perBookRatio: 0.6 },
      { targetRetention: 0.91, allowAnswerPaste: false },
    ]) {
      expect(
        await send(COGNITIVE_API_ROUTES.settings, 'PATCH', invalid, 400),
      ).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    }
    expect(await auth.getCognitiveSettings()).toEqual(updated);
    await server.stop();
    const restarted = createQianduServer(config);
    runningServers.push(restarted);
    const { url } = await restarted.start();
    expect(
      await (await fetch(url + COGNITIVE_API_ROUTES.settings)).json(),
    ).toEqual(updated);
  });

  it('immediately reflects provider/model creation, capability confirmation, disable, and delete in GET /v1/capabilities without server restart', async () => {
    const clock = createManualClock('2026-12-14T22:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-int-models-data-'),
      webDistDir: makeTempDir('qiandu-int-models-web-'),
      authMode: 'password',
      ownerPassword: 'models-int-password!',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    const transport = createSameOriginFetch(url);
    const capabilities = createCapabilitiesClient({
      clock,
      fetchImpl: transport.fetchImpl,
    });
    const auth = createAuthClient({
      capabilities,
      fetchImpl: transport.fetchImpl,
    });
    const models = createModelsClient({
      capabilities,
      fetchImpl: transport.fetchImpl,
    });

    await auth.login({ password: 'models-int-password!' });

    // Initial state: provider_not_configured.
    const c1 = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(1);
    expect(c1.features.prep).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });

    await models.createProvider({
      id: 'local-ollama',
      displayName: 'Ollama',
      defaultProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:11434/v1',
    });
    const createdModel = await models.createModel({
      providerId: 'local-ollama',
      modelId: 'qwen3:8b',
    });
    expect(createdModel.model.capabilitySource).toBe('default');
    expect(createdModel.model.enabled).toBe(false);

    const c2 = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(2);
    expect(c2.features.prep).toEqual({
      available: false,
      reason: 'model_unavailable',
    });

    // Confirm capabilities & enable -> immediately invalidates cache; capabilities reports available=true!
    await models.confirmModelCapabilities(createdModel.model.id, {
      enable: true,
    });
    const c3 = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(3);
    expect(c3.features.prep).toEqual({ available: true, reason: null });
    expect(c3.models).toHaveLength(1);
    expect(c3.models[0]!.available).toBe(true);

    // Disable provider -> immediately invalidates cache; capabilities drops back to model_unavailable!
    await models.updateProvider('local-ollama', { enabled: false });
    const c4 = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(4);
    expect(c4.features.prep).toEqual({
      available: false,
      reason: 'model_unavailable',
    });

    // Reorder providers -> immediately invalidates cache!
    await models.createProvider({
      id: 'local-backup',
      displayName: 'Backup Local',
      defaultProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:11435/v1',
    });
    const reordered = await models.reorderProviders([
      'local-backup',
      'local-ollama',
    ]);
    expect(reordered.providers.map((p) => p.id)).toEqual([
      'local-backup',
      'local-ollama',
    ]);
    await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(5);

    // Delete providers -> immediately invalidates cache; capabilities returns provider_not_configured!
    await models.deleteProvider('local-backup');
    await models.deleteProvider('local-ollama');
    const c5 = await capabilities.get();
    expect(transport.getCapabilitiesHttpCount()).toBe(6);
    expect(c5.features.prep).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });
  });
});
