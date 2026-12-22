import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createManualClock } from '@qiandu/shared';
import { CapabilityCatalogUpdateError } from './capability-catalog-errors.ts';
import {
  CAPABILITY_CATALOG_CACHE_RELATIVE_PATH,
  createCapabilityCatalogService,
} from './capability-catalog-service.ts';
import { BUNDLED_CAPABILITY_CATALOG } from './model-capabilities.ts';

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-pi-catalog-'));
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

function providerData(models: Record<string, Record<string, unknown>>): string {
  return JSON.stringify({
    'google-generative-ai': models,
  });
}

interface RegistryStub {
  readonly url: string;
  state: {
    version: string;
    tarball: Buffer;
    manifestStatus: number;
    tarballStatus: number;
  };
  manifestHits: number;
  tarballHits: number;
  holdTarball: Promise<void> | null;
  close(): Promise<void>;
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
  servers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  const stub: RegistryStub = {
    url: baseUrl,
    state,
    manifestHits: 0,
    tarballHits: 0,
    holdTarball: null,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
  return stub;
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  throw new Error('Timed out waiting for condition.');
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      });
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Pi capability catalog hot-update service', () => {
  it('serves the bundled Pi baseline offline with zero network calls', async () => {
    const dataDir = makeTempDir();
    const clock = createManualClock('2026-12-20T00:00:00.000Z');
    let fetchCalls = 0;
    const service = createCapabilityCatalogService({
      dataDir,
      clock,
      autoCheck: false,
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('unexpected fetch');
      },
    });
    try {
      expect(service.getStatus()).toEqual({
        version: BUNDLED_CAPABILITY_CATALOG.version,
        source: 'bundled',
        updatedAt: BUNDLED_CAPABILITY_CATALOG.updatedAt,
        lastCheckedAt: null,
        modelCount: BUNDLED_CAPABILITY_CATALOG.models.size,
      });
      expect(service.getStatus().modelCount).toBeGreaterThan(500);
      expect(service.resolveCapabilities('claude-opus-5-5')).toMatchObject({
        contextWindow: 1_000_000,
        maxOutput: 128_000,
        inputModalities: ['text', 'image'],
      });
      expect(
        service.resolveCapabilities('us.anthropic.gemini-4-carbon'),
      ).toMatchObject({
        contextWindow: 1_048_576,
        maxOutput: 32_768,
      });
      expect(service.resolveCapabilities('gemini-helium')).not.toBeNull();
      expect(
        service.resolveCapabilities('gemini-pro-orchestrator'),
      ).not.toBeNull();
      expect(service.resolveCapabilities('totally-unknown-model')).toBeNull();
      expect(fetchCalls).toBe(0);
    } finally {
      await service.stop();
    }
  });

  it('stream-extracts a registry tarball, writes the cache atomically and invokes recompute', async () => {
    const dataDir = makeTempDir();
    const clock = createManualClock('2026-12-20T01:00:00.000Z');
    const tarball = buildTarGz([
      {
        path: 'package/package.json',
        content: JSON.stringify({
          name: '@earendil-works/pi-ai',
          main: 'evil.js',
        }),
      },
      {
        path: 'package/dist/providers/data/google.json',
        content: providerData({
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
              max: 'max',
            },
          }),
          'chat:gemini-new-codename': modelEntry('gemini-new-codename', {
            contextWindow: 512_000,
            maxTokens: 32_000,
            input: ['text'],
          }),
          'chat:claude-opus-5-5': modelEntry('claude-opus-5-5', {
            contextWindow: 2_500_000,
            maxTokens: 150_000,
          }),
        }),
      },
      {
        path: 'package/dist/providers/data/.manifest.json',
        content: '{"ignored":true}',
      },
    ]);
    const stub = await startRegistryStub({ version: '1.9.0', tarball });
    let recomputeCalls = 0;
    const service = createCapabilityCatalogService({
      dataDir,
      clock,
      registryUrl: stub.url,
      autoCheck: false,
      onCatalogUpdated: () => {
        recomputeCalls += 1;
        return 2;
      },
    });
    try {
      const result = await service.refresh();
      expect(result).toMatchObject({
        updated: true,
        previousVersion: BUNDLED_CAPABILITY_CATALOG.version,
        currentVersion: '1.9.0',
        source: 'cached',
        updatedAt: '2026-12-20T01:00:00.000Z',
        lastCheckedAt: '2026-12-20T01:00:00.000Z',
        modelCount: 3,
        recomputedModels: 2,
      });
      expect(recomputeCalls).toBe(1);
      expect(stub.manifestHits).toBe(1);
      expect(stub.tarballHits).toBe(1);
      expect(service.resolveCapabilities('gemini-4-neon')).toMatchObject({
        contextWindow: 2_000_000,
        maxOutput: 99_999,
        reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      });
      expect(service.resolveCapabilities('gemini-new-codename')).toMatchObject({
        contextWindow: 512_000,
        maxOutput: 32_000,
        inputModalities: ['text'],
        reasoningLevels: ['minimal', 'low', 'medium', 'high'],
      });
      // Cached index wins over the bundled baseline for overlapping ids.
      expect(service.resolveCapabilities('claude-opus-5-5')).toMatchObject({
        contextWindow: 2_500_000,
        maxOutput: 150_000,
      });
      // Models missing from the partial cache still fall back to the bundled baseline.
      expect(service.resolveCapabilities('gemini-2.5-pro')).toMatchObject({
        contextWindow: 1_048_576,
      });

      const cachePath = join(dataDir, CAPABILITY_CATALOG_CACHE_RELATIVE_PATH);
      const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as {
        sourceVersion: string;
        updatedAt: string;
        lastCheckedAt: string;
        models: Record<string, unknown>;
      };
      expect(cached.sourceVersion).toBe('1.9.0');
      expect(cached.updatedAt).toBe('2026-12-20T01:00:00.000Z');
      expect(cached.lastCheckedAt).toBe('2026-12-20T01:00:00.000Z');
      expect(Object.keys(cached.models).sort()).toEqual([
        'claude-opus-5-5',
        'gemini-4-neon',
        'gemini-new-codename',
      ]);
      const cacheDirEntries = readdirSync(join(dataDir, 'cache'));
      expect(cacheDirEntries).toEqual(['pi-model-catalog.json']);

      const repeat = await service.refresh();
      expect(repeat).toMatchObject({
        updated: false,
        previousVersion: '1.9.0',
        currentVersion: '1.9.0',
        recomputedModels: 0,
      });
      expect(recomputeCalls).toBe(1);
      expect(stub.manifestHits).toBe(2);
      expect(stub.tarballHits).toBe(1);
    } finally {
      await service.stop();
    }
  });

  it('preserves the existing cached catalog on corrupt, traversal, empty, HTTP, and network failures', async () => {
    const dataDir = makeTempDir();
    const clock = createManualClock('2026-12-20T02:00:00.000Z');
    const goodTar = buildTarGz([
      {
        path: 'package/dist/providers/data/google.json',
        content: providerData({
          'chat:gemini-4-neon': modelEntry('gemini-4-neon', {
            contextWindow: 1_111_111,
            maxTokens: 11_111,
          }),
        }),
      },
    ]);
    const stub = await startRegistryStub({
      version: '1.9.0',
      tarball: goodTar,
    });
    const service = createCapabilityCatalogService({
      dataDir,
      clock,
      registryUrl: stub.url,
      autoCheck: false,
    });
    try {
      await service.refresh();
      const cachePath = join(dataDir, CAPABILITY_CATALOG_CACHE_RELATIVE_PATH);
      const beforeBytes = readFileSync(cachePath);
      const beforeStatus = service.getStatus();
      expect(beforeStatus.version).toBe('1.9.0');

      const failures: Array<{
        name: string;
        setup: () => void;
        reason: string;
      }> = [
        {
          name: 'corrupt gzip',
          setup: () => {
            stub.state.version = '2.0.0';
            stub.state.manifestStatus = 200;
            stub.state.tarballStatus = 200;
            stub.state.tarball = Buffer.from('not-a-gzip-archive');
          },
          reason: 'corrupt_tarball',
        },
        {
          name: 'invalid model JSON',
          setup: () => {
            stub.state.version = '2.0.1';
            stub.state.tarball = buildTarGz([
              {
                path: 'package/dist/providers/data/google.json',
                content: '{not json',
              },
            ]);
          },
          reason: 'corrupt_tarball',
        },
        {
          name: 'path traversal member',
          setup: () => {
            stub.state.version = '2.0.2';
            stub.state.tarball = buildTarGz([
              {
                path: 'package/../evil.json',
                content: '{}',
              },
            ]);
          },
          reason: 'corrupt_tarball',
        },
        {
          name: 'empty model table',
          setup: () => {
            stub.state.version = '2.0.3';
            stub.state.tarball = buildTarGz([
              {
                path: 'package/dist/providers/data/google.json',
                content: '{}',
              },
            ]);
          },
          reason: 'empty_catalog',
        },
        {
          name: 'non-200 manifest',
          setup: () => {
            stub.state.version = '2.0.4';
            stub.state.manifestStatus = 500;
          },
          reason: 'http_error',
        },
        {
          name: 'non-200 tarball',
          setup: () => {
            stub.state.version = '2.0.5';
            stub.state.manifestStatus = 200;
            stub.state.tarballStatus = 404;
          },
          reason: 'http_error',
        },
      ];

      for (const failure of failures) {
        failure.setup();
        await expect(service.refresh(), failure.name).rejects.toMatchObject({
          name: 'CapabilityCatalogUpdateError',
          reason: failure.reason,
        });
        expect(service.getStatus(), failure.name).toEqual(beforeStatus);
        expect(readFileSync(cachePath), failure.name).toEqual(beforeBytes);
        expect(service.resolveCapabilities('gemini-4-neon')).toMatchObject({
          contextWindow: 1_111_111,
          maxOutput: 11_111,
        });
      }

      // Network failure against an unreachable loopback port.
      await service.stop();
      const unreachable = createCapabilityCatalogService({
        dataDir,
        clock,
        registryUrl: 'http://127.0.0.1:1',
        autoCheck: false,
        requestTimeoutMs: 1_000,
      });
      try {
        await expect(unreachable.refresh()).rejects.toMatchObject({
          reason: 'network_error',
        });
        expect(unreachable.getStatus(), 'network failure').toEqual(
          beforeStatus,
        );
      } finally {
        await unreachable.stop();
      }
    } finally {
      await service.stop();
    }
  });

  it('ignores a corrupt cache file and falls back to the bundled baseline', async () => {
    const dataDir = makeTempDir();
    const clock = createManualClock('2026-12-20T03:00:00.000Z');
    const cachePath = join(dataDir, CAPABILITY_CATALOG_CACHE_RELATIVE_PATH);
    mkdirSync(join(dataDir, 'cache'), { recursive: true });
    writeFileSync(cachePath, '{corrupt json', 'utf8');
    const service = createCapabilityCatalogService({
      dataDir,
      clock,
      autoCheck: false,
    });
    try {
      expect(service.getStatus()).toMatchObject({
        source: 'bundled',
        version: BUNDLED_CAPABILITY_CATALOG.version,
      });
      expect(service.resolveCapabilities('claude-sonnet-5-5')).not.toBeNull();
    } finally {
      await service.stop();
    }
    writeFileSync(
      cachePath,
      JSON.stringify({
        sourceVersion: '1.9.0',
        updatedAt: '2026-12-20T00:00:00.000Z',
        models: { 'gemini-4-neon': { contextWindow: -1 } },
      }),
      'utf8',
    );
    const second = createCapabilityCatalogService({
      dataDir,
      clock,
      autoCheck: false,
    });
    try {
      expect(second.getStatus().source).toBe('bundled');
    } finally {
      await second.stop();
    }
  });

  it('auto-checks in the background when cache is missing or older than 7 days, but not when fresh', async () => {
    const dataDir = makeTempDir();
    const clock = createManualClock('2026-12-20T04:00:00.000Z');
    const tar190 = buildTarGz([
      {
        path: 'package/dist/providers/data/google.json',
        content: providerData({
          'chat:gemini-4-neon': modelEntry('gemini-4-neon', {
            contextWindow: 1_900_000,
            maxTokens: 19_000,
          }),
        }),
      },
    ]);
    const tar200 = buildTarGz([
      {
        path: 'package/dist/providers/data/google.json',
        content: providerData({
          'chat:gemini-4-neon': modelEntry('gemini-4-neon', {
            contextWindow: 2_000_000,
            maxTokens: 20_000,
          }),
        }),
      },
    ]);
    const stub = await startRegistryStub({ version: '1.9.0', tarball: tar190 });
    let recomputed = 0;
    const first = createCapabilityCatalogService({
      dataDir,
      clock,
      registryUrl: stub.url,
      autoCheck: false,
      onCatalogUpdated: () => {
        recomputed += 1;
        return 1;
      },
    });
    try {
      await first.refresh();
      expect(first.getStatus()).toMatchObject({
        source: 'cached',
        version: '1.9.0',
        lastCheckedAt: '2026-12-20T04:00:00.000Z',
      });
      expect(recomputed).toBe(1);
    } finally {
      await first.stop();
    }

    // Fresh cache: advancing only 3 days must NOT trigger a startup check.
    clock.advanceBy(3 * 24 * 60 * 60 * 1000);
    stub.state.version = '2.0.0';
    stub.state.tarball = tar200;
    const hitsBeforeFresh = stub.manifestHits;
    const fresh = createCapabilityCatalogService({
      dataDir,
      clock,
      registryUrl: stub.url,
      autoCheck: false,
    });
    fresh.start();
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    expect(fresh.getStatus().version).toBe('1.9.0');
    expect(stub.manifestHits).toBe(hitsBeforeFresh);
    await fresh.stop();

    // Stale cache: advance past 7 days and start() triggers a background update.
    clock.advanceBy(5 * 24 * 60 * 60 * 1000);
    let backgroundRecomputes = 0;
    const stale = createCapabilityCatalogService({
      dataDir,
      clock,
      registryUrl: stub.url,
      autoCheck: false,
      onCatalogUpdated: () => {
        backgroundRecomputes += 1;
        return 3;
      },
    });
    try {
      stale.start();
      await waitFor(() => stale.getStatus().version === '2.0.0');
      expect(stale.getStatus()).toMatchObject({
        source: 'cached',
        version: '2.0.0',
        lastCheckedAt: clock.toIsoString(),
      });
      expect(stale.resolveCapabilities('gemini-4-neon')).toMatchObject({
        contextWindow: 2_000_000,
        maxOutput: 20_000,
      });
      expect(backgroundRecomputes).toBe(1);
      expect(stub.manifestHits).toBeGreaterThan(hitsBeforeFresh);
    } finally {
      await stale.stop();
    }

    // Missing cache: start() triggers a background populate from the registry.
    const missingDataDir = makeTempDir();
    const missingStub = await startRegistryStub({
      version: '1.9.0',
      tarball: tar190,
    });
    let autoStarted = 0;
    const missing = createCapabilityCatalogService({
      dataDir: missingDataDir,
      clock: createManualClock('2026-12-20T05:00:00.000Z'),
      registryUrl: missingStub.url,
      onCatalogUpdated: () => {
        autoStarted += 1;
        return 0;
      },
    });
    try {
      await waitFor(() => missing.getStatus().version === '1.9.0');
      expect(missing.getStatus().source).toBe('cached');
      expect(autoStarted).toBe(1);
    } finally {
      await missing.stop();
    }
  });

  it('rejects a manual refresh with the upstream error when an in-flight background check fails', async () => {
    const dataDir = makeTempDir();
    const clock = createManualClock('2026-12-20T07:00:00.000Z');
    const tar190 = buildTarGz([
      {
        path: 'package/dist/providers/data/google.json',
        content: providerData({
          'chat:gemini-4-neon': modelEntry('gemini-4-neon', {
            contextWindow: 1_900_000,
            maxTokens: 19_000,
          }),
        }),
      },
    ]);
    const tar200 = buildTarGz([
      {
        path: 'package/dist/providers/data/google.json',
        content: providerData({
          'chat:gemini-4-neon': modelEntry('gemini-4-neon', {
            contextWindow: 2_000_000,
            maxTokens: 20_000,
          }),
        }),
      },
    ]);
    const stub = await startRegistryStub({ version: '1.9.0', tarball: tar190 });
    const seed = createCapabilityCatalogService({
      dataDir,
      clock,
      registryUrl: stub.url,
      autoCheck: false,
    });
    try {
      await seed.refresh();
    } finally {
      await seed.stop();
    }

    const cachePath = join(dataDir, CAPABILITY_CATALOG_CACHE_RELATIVE_PATH);
    const cacheBefore = readFileSync(cachePath);
    clock.advanceBy(8 * 24 * 60 * 60 * 1000);
    stub.state.version = '2.0.0';
    stub.state.tarball = tar200;
    let releaseTarball = (): void => undefined;
    stub.holdTarball = new Promise<void>((resolveHold) => {
      releaseTarball = resolveHold;
    });
    const warnings: string[] = [];
    const service = createCapabilityCatalogService({
      dataDir,
      clock,
      registryUrl: stub.url,
      autoCheck: true,
      logger: {
        warn: (message) => warnings.push(message),
        error: (message) => warnings.push(message),
      },
    });
    try {
      await waitFor(() => stub.tarballHits === 1);
      const statusBeforeFailure = service.getStatus();
      expect(statusBeforeFailure).toMatchObject({
        version: '1.9.0',
        source: 'cached',
      });

      stub.state.tarballStatus = 500;
      const manual = service.refresh();
      releaseTarball();

      await expect(manual).rejects.toMatchObject({
        name: 'CapabilityCatalogUpdateError',
        reason: 'http_error',
        httpStatus: 500,
      });
      expect(service.getStatus()).toEqual(statusBeforeFailure);
      expect(readFileSync(cachePath)).toEqual(cacheBefore);
      expect(service.resolveCapabilities('gemini-4-neon')).toMatchObject({
        contextWindow: 1_900_000,
        maxOutput: 19_000,
      });
      expect(stub.manifestHits).toBeGreaterThanOrEqual(2);
      expect(stub.tarballHits).toBeGreaterThanOrEqual(2);
      expect(
        warnings.some((line) => line.includes('startup check failed')),
      ).toBe(true);
    } finally {
      releaseTarball();
      await service.stop();
    }
  });

  it('rejects non-200 and malformed registry manifests without touching state', async () => {
    const dataDir = makeTempDir();
    const clock = createManualClock('2026-12-20T06:00:00.000Z');
    const badServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: 'not-semver', dist: {} }));
    });
    servers.push(badServer);
    await new Promise<void>((resolveListen, rejectListen) => {
      badServer.once('error', rejectListen);
      badServer.listen(0, '127.0.0.1', () => {
        badServer.off('error', rejectListen);
        resolveListen();
      });
    });
    const address = badServer.address() as AddressInfo;
    const service = createCapabilityCatalogService({
      dataDir,
      clock,
      registryUrl: `http://127.0.0.1:${address.port}`,
      autoCheck: false,
    });
    try {
      await expect(service.refresh()).rejects.toBeInstanceOf(
        CapabilityCatalogUpdateError,
      );
      expect(service.getStatus().source).toBe('bundled');
      expect(service.getStatus().version).toBe(
        BUNDLED_CAPABILITY_CATALOG.version,
      );
    } finally {
      await service.stop();
    }
  });
});
