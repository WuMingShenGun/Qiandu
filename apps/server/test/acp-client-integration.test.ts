import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { API_ROUTES, createManualClock } from '@qiandu/shared';
import { createQianduServer, type QianduServer } from '../src/http/server.ts';
import { createAcpClient } from '../../web/src/lib/acp-client.ts';
import { createAuthClient } from '../../web/src/lib/auth-client.ts';
import {
  createCapabilitiesClient,
  type FetchLike,
} from '../../web/src/lib/capabilities-client.ts';
import { createModelsClient } from '../../web/src/lib/models-client.ts';

const MOCK_CLI_PATH = resolve(
  fileURLToPath(new URL('./mock-acp-cli.mjs', import.meta.url)),
);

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

describe('real-HTTP acpClient + capabilitiesClient + modelsClient integration', () => {
  it('completes ACP provider creation, OAuth login, model refresh, unified invoke, and logout with live capability updates', async () => {
    const clock = createManualClock('2026-12-14T23:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-int-acp-data-'),
      webDistDir: makeTempDir('qiandu-int-acp-web-'),
      authMode: 'password',
      ownerPassword: 'acp-client-int-password!',
      clock,
      acp: {
        idleSweepIntervalMs: 0,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=stdin'],
        }),
        resolveUsageInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'usage', '--json'],
        }),
      },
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
    const acp = createAcpClient({
      capabilities,
      fetchImpl: transport.fetchImpl,
    });
    const models = createModelsClient({
      capabilities,
      fetchImpl: transport.fetchImpl,
    });

    await auth.login({ password: 'acp-client-int-password!' });

    const created = await acp.createProvider({
      id: 'agy-web',
      driver: 'agy',
      displayName: 'Web AGY',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      envRaw: 'MOCK_ACP_TRIGGER_GUARDRAILS=1',
    });
    expect(created.provider.envKeys).toEqual(['MOCK_ACP_TRIGGER_GUARDRAILS']);

    const capsBeforeLogin = await capabilities.get();
    expect(capsBeforeLogin.features.freeChat.reason).toBe('acp_auth_required');

    const started = await acp.startLogin('agy-web');
    expect(started.status).toBe('logging_in');
    expect(started.authUrl).toContain('https://accounts.example.test/');

    const completed = await acp.completeLogin('agy-web', {
      sessionId: started.sessionId,
      code: 'web-code-999',
    });
    expect(completed.ok).toBe(true);
    expect(completed.authStatus).toBe('logged_in');

    // Login completion automatically refreshes and persists usage into SQLite,
    // so the default read returns the persisted cached snapshot without spawning again.
    const usage = await acp.getUsage('agy-web');
    expect(usage.providerId).toBe('agy-web');
    expect(usage.status).toBe('ok');
    expect(usage.cached).toBe(true);
    expect(usage.groups.map((group) => group.name)).toEqual([
      'Gemini Models',
      'Claude and GPT models',
    ]);
    expect(usage.groups[0]!.buckets).toEqual([
      {
        window: '5h',
        remainingFraction: 0.82,
        resetTime: '2026-12-19T15:00:00.000Z',
        description: '5 小时滚动窗口',
      },
      {
        window: 'weekly',
        remainingFraction: 0.45,
        resetTime: '2026-12-25T00:00:00.000Z',
        description: '每周配额',
      },
    ]);
    const cachedUsage = await acp.getUsage('agy-web');
    expect(cachedUsage.cached).toBe(true);
    clock.advanceBy(1_000);
    const refreshedUsage = await acp.getUsage('agy-web', { refresh: true });
    expect(refreshedUsage.cached).toBe(false);
    expect(refreshedUsage.fetchedAt).not.toBe(usage.fetchedAt);

    const refreshed = await acp.refreshModels('agy-web');
    expect(refreshed.syncedCatalogModels.length).toBe(8);
    for (const model of refreshed.syncedCatalogModels) {
      const unknown = model.modelId === 'agy-unknown-experimental-model';
      expect(model.capabilitySource).toBe(unknown ? 'default' : 'synced');
      expect(model.enabled).toBe(!unknown);
      await models.confirmModelCapabilities(model.id, { enable: true });
    }

    const capsReady = await capabilities.get();
    expect(capsReady.features.freeChat).toEqual({
      available: true,
      reason: null,
      sub: {
        webSearch: { available: false, reason: 'provider_not_configured' },
        noteSearch: { available: false, reason: 'feature_disabled' },
        semanticSearch: { available: false, reason: 'provider_not_configured' },
        pageControl: { available: true, reason: null },
      },
    });

    const invoked = await models.invokeModel({
      requestId: 'web-acp-invoke-1',
      model: 'agy-web/gemini-2.5-pro',
      reasoningLevel: 'high',
      taskType: 'chat',
      messages: [{ role: 'user', content: 'hello from web client' }],
    });
    expect(invoked.execution.providerKind).toBe('acp');
    expect(invoked.execution.protocol).toBeNull();
    expect(invoked.text).toContain('thought=high');

    await acp.logout('agy-web');
    const capsAfterLogout = await capabilities.get();
    expect(capsAfterLogout.features.freeChat.reason).toBe('acp_auth_required');
    // Logout clears the stale usage snapshot without spawning usage queries; reads
    // return the explicit unrefreshed placeholder instead of stale quota bars.
    const usageAfterLogout = await acp.getUsage('agy-web');
    expect(usageAfterLogout.status).toBe('not_fetched');
    expect(usageAfterLogout.cached).toBe(true);
    expect(usageAfterLogout.fetchedAt).toBeNull();
    expect(usageAfterLogout.groups).toEqual([]);
  });
});
