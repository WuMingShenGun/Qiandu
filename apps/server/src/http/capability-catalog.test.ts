import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MODEL_API_ROUTES,
  createManualClock,
  type ApiErrorBody,
  type CapabilityCatalogRefreshResponse,
  type CapabilityCatalogResponse,
  type ModelResponse,
  type ModelsListResponse,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
const stubServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTarString(
  buffer: Buffer,
  offset: number,
  length: number,
  value: string,
): void {
  buffer.write(
    value,
    offset,
    Math.min(length - 1, Buffer.byteLength(value)),
    'utf8',
  );
}

function buildTarGz(
  files: ReadonlyArray<{ path: string; content: string }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const file of files) {
    const header = Buffer.alloc(512);
    writeTarString(header, 0, 100, file.path);
    writeTarString(header, 100, 8, '0000644');
    writeTarString(header, 108, 8, '0000000');
    writeTarString(header, 116, 8, '0000000');
    const content = Buffer.from(file.content, 'utf8');
    const size = content.length.toString(8).padStart(11, '0');
    header.write(`${size}\0`, 124, 12, 'ascii');
    writeTarString(header, 136, 12, '00000000000');
    header.fill(0x20, 148, 156);
    header[156] = '0'.charCodeAt(0);
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    if (content.length > 0) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512);
      content.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function modelEntry(
  id: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    name: id,
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    cost: { input: 2, output: 8 },
    type: 'chat',
    ...overrides,
  };
}

function providerTar(models: Record<string, Record<string, unknown>>): Buffer {
  return buildTarGz([
    {
      path: 'package/dist/providers/data/models.json',
      content: JSON.stringify({
        'google-generative-ai': models,
      }),
    },
  ]);
}

interface RegistryStub {
  url: string;
  state: {
    version: string;
    tarball: Buffer;
    manifestStatus: number;
    tarballStatus: number;
  };
  manifestHits: number;
  tarballHits: number;
  holdTarball: Promise<void> | null;
}

async function startRegistryStub(initial: {
  version: string;
  tarball: Buffer;
}): Promise<RegistryStub> {
  const state = {
    ...initial,
    manifestStatus: 200,
    tarballStatus: 200,
  };
  let baseUrl = '';
  const stub: RegistryStub = {
    url: '',
    state,
    manifestHits: 0,
    tarballHits: 0,
    holdTarball: null,
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (
        pathname === '/@earendil-works%2Fpi-ai/latest' ||
        pathname === '/@earendil-works/pi-ai/latest'
      ) {
        stub.manifestHits += 1;
        if (state.manifestStatus !== 200) {
          res.writeHead(state.manifestStatus, {
            'content-type': 'application/json',
          });
          res.end(JSON.stringify({ error: 'manifest failure' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: '@earendil-works/pi-ai',
            version: state.version,
            dist: { tarball: `${baseUrl}/tarball-${state.version}.tgz` },
          }),
        );
        return;
      }
      if (pathname.startsWith('/tarball-') && pathname.endsWith('.tgz')) {
        stub.tarballHits += 1;
        if (stub.holdTarball) {
          await stub.holdTarball;
        }
        if (state.tarballStatus !== 200) {
          res.writeHead(state.tarballStatus);
          res.end('tarball failure');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(state.tarball);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    })();
  });
  stubServers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  stub.url = baseUrl;
  return stub;
}

async function waitFor(
  condition: () => Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
  throw new Error('Timed out waiting for condition.');
}

function startTestServer(
  overrides: Partial<Parameters<typeof createQianduServer>[0]>,
): QianduServer {
  const dataDir = overrides.dataDir ?? makeTempDir('qiandu-catalog-http-data-');
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir: makeTempDir('qiandu-catalog-http-web-'),
    authMode: 'none',
    ...overrides,
    dataDir,
  });
  runningServers.push(server);
  return server;
}

async function requestJson<T>(
  url: string,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const response = await fetch(`${url}${path}`, {
    method,
    headers:
      body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = (await response.json()) as T;
  return { status: response.status, body: payload };
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const server = runningServers.pop();
    if (server) {
      await server.stop().catch(() => undefined);
    }
  }
  while (stubServers.length > 0) {
    const stub = stubServers.pop();
    if (stub) {
      await new Promise<void>((resolveClose) => {
        stub.closeAllConnections?.();
        stub.close(() => resolveClose());
      });
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('capability catalog HTTP API and hot-update integration', () => {
  it('serves the offline baseline and matches Pi models for HTTP creation', async () => {
    const server = startTestServer({
      dataDir: makeTempDir('qiandu-catalog-offline-'),
      clock: createManualClock('2026-12-20T00:00:00.000Z'),
    });
    const { url } = await server.start();

    const status = await requestJson<CapabilityCatalogResponse>(
      url,
      MODEL_API_ROUTES.capabilityCatalog,
    );
    expect(status.status).toBe(200);
    expect(status.body).toEqual({
      version: '1.8.0',
      source: 'bundled',
      updatedAt: expect.any(String),
      lastCheckedAt: null,
      modelCount: expect.any(Number),
    });
    expect(status.body.modelCount).toBeGreaterThan(500);

    await requestJson(url, MODEL_API_ROUTES.providers, 'POST', {
      id: 'offline-http',
      displayName: 'Offline HTTP',
      defaultProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:9/v1',
    });

    const created = await requestJson<ModelResponse>(
      url,
      MODEL_API_ROUTES.models,
      'POST',
      {
        providerId: 'offline-http',
        modelId: 'us.anthropic.claude-opus-5-5',
      },
    );
    expect(created.status).toBe(201);
    expect(created.body.model).toMatchObject({
      capabilitySource: 'known',
      enabled: true,
      contextWindow: 1_000_000,
      maxOutput: 128_000,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    });

    for (const [modelId, expected] of [
      ['google/gemini-4-neon', { contextWindow: 1_048_576, maxOutput: 65_536 }],
      ['gemini-helium', { contextWindow: 1_048_576, maxOutput: 65_536 }],
      [
        'gemini-pro-orchestrator-neon',
        { contextWindow: 1_048_576, maxOutput: 65_536 },
      ],
    ] as const) {
      const response = await requestJson<ModelResponse>(
        url,
        MODEL_API_ROUTES.models,
        'POST',
        { providerId: 'offline-http', modelId },
      );
      expect(response.status, modelId).toBe(201);
      expect(response.body.model, modelId).toMatchObject({
        capabilitySource: 'known',
        enabled: true,
        ...expected,
        inputModalities: ['text', 'image'],
      });
    }
  });

  it('refreshes from the registry, recomputes non-manual models, preserves manual, and reports errors cleanly', async () => {
    const tarball = providerTar({
      'chat:gemini-4-neon': modelEntry('gemini-4-neon', {
        contextWindow: 2_000_000,
        maxTokens: 99_999,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: 'low',
          medium: 'medium',
          high: 'high',
          xhigh: 'xhigh',
          max: null,
        },
      }),
      'chat:brand-new-capability': modelEntry('brand-new-capability', {
        contextWindow: 500_000,
        maxTokens: 12_000,
      }),
    });
    const stub = await startRegistryStub({ version: '1.9.0', tarball });
    const clock = createManualClock('2026-12-20T01:00:00.000Z');
    const server = startTestServer({
      dataDir: makeTempDir('qiandu-catalog-refresh-'),
      clock,
      capabilityCatalog: { registryUrl: stub.url, autoCheck: false },
    });
    const { url } = await server.start();
    await requestJson(url, MODEL_API_ROUTES.providers, 'POST', {
      id: 'prov',
      displayName: 'Provider',
      defaultProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:9/v1',
    });

    // Non-manual unknown model: currently default/disabled; should be recomputed.
    const autoCreate = await requestJson<ModelResponse>(
      url,
      MODEL_API_ROUTES.models,
      'POST',
      { providerId: 'prov', modelId: 'brand-new-capability' },
    );
    expect(autoCreate.status).toBe(201);
    expect(autoCreate.body.model).toMatchObject({
      capabilitySource: 'default',
      enabled: false,
      contextWindow: 262_144,
    });
    const autoId = autoCreate.body.model.id;

    // Manual model sharing a refreshed model id must never be overwritten.
    const manualCreate = await requestJson<ModelResponse>(
      url,
      MODEL_API_ROUTES.models,
      'POST',
      { providerId: 'prov', modelId: 'gemini-4-neon' },
    );
    const manualId = manualCreate.body.model.id;
    const confirm = await requestJson<ModelResponse>(
      url,
      `${MODEL_API_ROUTES.models}/${encodeURIComponent(manualId)}/confirm-capabilities`,
      'POST',
      {
        contextWindow: 123_456,
        maxOutput: 4_321,
        inputModalities: ['text'],
        reasoningLevels: ['low'],
        enable: true,
      },
    );
    expect(confirm.status).toBe(200);
    expect(confirm.body.model.capabilitySource).toBe('manual');

    const refreshed = await requestJson<CapabilityCatalogRefreshResponse>(
      url,
      MODEL_API_ROUTES.capabilityCatalogRefresh,
      'POST',
      {},
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toMatchObject({
      updated: true,
      previousVersion: '1.8.0',
      currentVersion: '1.9.0',
      source: 'cached',
      updatedAt: '2026-12-20T01:00:00.000Z',
      lastCheckedAt: '2026-12-20T01:00:00.000Z',
      modelCount: 2,
      recomputedModels: 1,
    });

    const models = await requestJson<ModelsListResponse>(
      url,
      MODEL_API_ROUTES.models,
    );
    const autoModel = models.body.models.find((model) => model.id === autoId)!;
    expect(autoModel).toMatchObject({
      capabilitySource: 'synced',
      contextWindow: 500_000,
      maxOutput: 12_000,
      inputModalities: ['text', 'image'],
      reasoningLevels: ['minimal', 'low', 'medium', 'high'],
      enabled: false,
    });
    const manualModel = models.body.models.find(
      (model) => model.id === manualId,
    )!;
    expect(manualModel).toMatchObject({
      capabilitySource: 'manual',
      contextWindow: 123_456,
      maxOutput: 4_321,
      inputModalities: ['text'],
      reasoningLevels: ['low'],
      enabled: true,
    });

    const status = await requestJson<CapabilityCatalogResponse>(
      url,
      MODEL_API_ROUTES.capabilityCatalog,
    );
    expect(status.body).toEqual({
      version: '1.9.0',
      source: 'cached',
      updatedAt: '2026-12-20T01:00:00.000Z',
      lastCheckedAt: '2026-12-20T01:00:00.000Z',
      modelCount: 2,
    });

    const repeat = await requestJson<CapabilityCatalogRefreshResponse>(
      url,
      MODEL_API_ROUTES.capabilityCatalogRefresh,
      'POST',
      {},
    );
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({
      updated: false,
      previousVersion: '1.9.0',
      currentVersion: '1.9.0',
      recomputedModels: 0,
    });
    expect(stub.tarballHits).toBe(1);

    // Non-empty body is rejected with 400 VALIDATION_ERROR before any network work.
    const invalidBody = await requestJson<ApiErrorBody>(
      url,
      MODEL_API_ROUTES.capabilityCatalogRefresh,
      'POST',
      { unexpected: true },
    );
    expect(invalidBody.status).toBe(400);
    expect(invalidBody.body.error.code).toBe('VALIDATION_ERROR');

    // Corrupt next release preserves active version and reports clear 502 error.
    stub.state.version = '2.0.0';
    stub.state.tarball = Buffer.from('broken tarball');
    const failed = await requestJson<ApiErrorBody>(
      url,
      MODEL_API_ROUTES.capabilityCatalogRefresh,
      'POST',
      {},
    );
    expect(failed.status).toBe(502);
    expect(failed.body.error).toMatchObject({
      code: 'UPSTREAM_ERROR',
      category: 'upstream',
      retryable: true,
      message: expect.stringContaining(
        'Model capability catalog update failed',
      ),
    });
    const afterFailure = await requestJson<CapabilityCatalogResponse>(
      url,
      MODEL_API_ROUTES.capabilityCatalog,
    );
    expect(afterFailure.body).toMatchObject({
      version: '1.9.0',
      source: 'cached',
    });
    const modelsAfterFailure = await requestJson<ModelsListResponse>(
      url,
      MODEL_API_ROUTES.models,
    );
    expect(
      modelsAfterFailure.body.models.find((model) => model.id === autoId),
    ).toMatchObject({
      contextWindow: 500_000,
      maxOutput: 12_000,
    });
  });

  it('does not block startup while checking a stale cache in the background and applies the update', async () => {
    const dataDir = makeTempDir('qiandu-catalog-startup-');
    const cacheDir = join(dataDir, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, 'pi-model-catalog.json'),
      JSON.stringify({
        sourceVersion: '1.8.5',
        updatedAt: '2026-12-10T00:00:00.000Z',
        lastCheckedAt: '2026-12-10T00:00:00.000Z',
        models: {
          'gemini-4-neon': {
            contextWindow: 1_048_576,
            maxOutput: 65_536,
            inputModalities: ['text', 'image'],
            reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
          },
        },
      }),
      'utf8',
    );
    let releaseTarball = (): void => undefined;
    const hold = new Promise<void>((resolveHold) => {
      releaseTarball = resolveHold;
    });
    const stub = await startRegistryStub({
      version: '1.9.0',
      tarball: providerTar({
        'chat:startup-new-model': modelEntry('startup-new-model', {
          contextWindow: 333_333,
          maxTokens: 33_333,
        }),
      }),
    });
    stub.holdTarball = hold;
    const clock = createManualClock('2026-12-20T02:00:00.000Z');
    const server = startTestServer({
      dataDir,
      clock,
      capabilityCatalog: { registryUrl: stub.url, autoCheck: true },
    });
    const { url } = await server.start();
    expect(url).toContain('http://127.0.0.1:');

    // Server is usable immediately while background tarball download is held.
    const beforeRelease = await requestJson<CapabilityCatalogResponse>(
      url,
      MODEL_API_ROUTES.capabilityCatalog,
    );
    expect(beforeRelease.status).toBe(200);
    expect(beforeRelease.body.version).toBe('1.8.5');
    expect(stub.manifestHits).toBeGreaterThan(0);

    releaseTarball();
    await waitFor(async () => {
      const status = await requestJson<CapabilityCatalogResponse>(
        url,
        MODEL_API_ROUTES.capabilityCatalog,
      );
      return status.body.version === '1.9.0' && status.body.source === 'cached';
    });
    const after = await requestJson<CapabilityCatalogResponse>(
      url,
      MODEL_API_ROUTES.capabilityCatalog,
    );
    expect(after.body).toMatchObject({
      version: '1.9.0',
      source: 'cached',
      lastCheckedAt: '2026-12-20T02:00:00.000Z',
      modelCount: 1,
    });

    // Hot-updated catalog is immediately used by HTTP model creation.
    await requestJson(url, MODEL_API_ROUTES.providers, 'POST', {
      id: 'startup-prov',
      displayName: 'Startup Provider',
      defaultProtocol: 'openai-chat',
      baseUrl: 'http://127.0.0.1:9/v1',
    });
    const created = await requestJson<ModelResponse>(
      url,
      MODEL_API_ROUTES.models,
      'POST',
      { providerId: 'startup-prov', modelId: 'startup-new-model' },
    );
    expect(created.status).toBe(201);
    expect(created.body.model).toMatchObject({
      capabilitySource: 'known',
      enabled: true,
      contextWindow: 333_333,
      maxOutput: 33_333,
    });
  });

  it('returns 502 UPSTREAM_ERROR and preserves cache when a manual refresh overlaps a failing background check', async () => {
    const dataDir = makeTempDir('qiandu-catalog-overlap-');
    const cacheDir = join(dataDir, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    const cachePath = join(cacheDir, 'pi-model-catalog.json');
    writeFileSync(
      cachePath,
      JSON.stringify({
        sourceVersion: '1.8.5',
        updatedAt: '2026-12-10T00:00:00.000Z',
        lastCheckedAt: '2026-12-10T00:00:00.000Z',
        models: {
          'gemini-4-neon': {
            contextWindow: 1_048_576,
            maxOutput: 65_536,
            inputModalities: ['text', 'image'],
            reasoningLevels: ['low', 'medium', 'high', 'xhigh'],
          },
        },
      }),
      'utf8',
    );
    const cacheBefore = readFileSync(cachePath);
    let releaseTarball = (): void => undefined;
    const hold = new Promise<void>((resolveHold) => {
      releaseTarball = resolveHold;
    });
    const stub = await startRegistryStub({
      version: '1.9.0',
      tarball: providerTar({
        'chat:overlap-new-model': modelEntry('overlap-new-model', {
          contextWindow: 333_333,
          maxTokens: 33_333,
        }),
      }),
    });
    stub.holdTarball = hold;
    const clock = createManualClock('2026-12-20T08:00:00.000Z');
    const server = startTestServer({
      dataDir,
      clock,
      capabilityCatalog: { registryUrl: stub.url, autoCheck: true },
    });
    const { url } = await server.start();
    let manualRefresh: Promise<{ status: number; body: ApiErrorBody }> | null =
      null;
    try {
      await waitFor(async () => stub.tarballHits >= 1);

      const statusBefore = await requestJson<CapabilityCatalogResponse>(
        url,
        MODEL_API_ROUTES.capabilityCatalog,
      );
      expect(statusBefore.status).toBe(200);
      expect(statusBefore.body).toMatchObject({
        version: '1.8.5',
        source: 'cached',
      });

      stub.state.tarballStatus = 500;
      manualRefresh = requestJson<ApiErrorBody>(
        url,
        MODEL_API_ROUTES.capabilityCatalogRefresh,
        'POST',
        {},
      );
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      releaseTarball();
      const failed = await manualRefresh;
      expect(failed.status).toBe(502);
      expect(failed.body.error).toMatchObject({
        code: 'UPSTREAM_ERROR',
        category: 'upstream',
        retryable: true,
        message: expect.stringContaining(
          'Model capability catalog update failed',
        ),
      });
      expect(stub.manifestHits).toBeGreaterThanOrEqual(2);
      expect(stub.tarballHits).toBeGreaterThanOrEqual(2);

      const statusAfter = await requestJson<CapabilityCatalogResponse>(
        url,
        MODEL_API_ROUTES.capabilityCatalog,
      );
      expect(statusAfter.status).toBe(200);
      expect(statusAfter.body).toEqual(statusBefore.body);
      expect(readFileSync(cachePath)).toEqual(cacheBefore);
    } finally {
      releaseTarball();
      if (manualRefresh) {
        await manualRefresh.catch(() => undefined);
      }
    }
  });
});
