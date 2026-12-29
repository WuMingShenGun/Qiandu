import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  AUTH_PAIRING_API_ROUTES,
  createManualClock,
  type HostLanActionRequest,
  type HostLanActionResponse,
  type HostLanResponse,
} from '@qiandu/shared';
import {
  createHostLanStore,
  parseHostLanStateMessage,
} from '../system/host-lan-store.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeServerEnv() {
  const dataDir = makeTempDir('qiandu-host-lan-data-');
  const webDistDir = makeTempDir('qiandu-host-lan-web-');
  const promptsDir = resolve(import.meta.dirname, '../../prompts');
  const appRoot = makeTempDir('qiandu-host-lan-root-');
  cpSync(promptsDir, join(appRoot, 'prompts'), { recursive: true });
  return { dataDir, webDistDir, promptsDir, appRoot };
}

async function startTestServer(
  options: Partial<Parameters<typeof createQianduServer>[0]> = {},
): Promise<{
  server: QianduServer;
  dataDir: string;
  webDistDir: string;
  promptsDir: string;
  appRoot: string;
}> {
  const env = makeServerEnv();
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: env.dataDir,
    webDistDir: env.webDistDir,
    promptsDir: env.promptsDir,
    appRoot: env.appRoot,
    authMode: 'none',
    clock: createManualClock('2026-12-29T06:00:00.000Z'),
    capabilityCatalog: { autoCheck: false },
    ...options,
  });
  await server.start();
  runningServers.push(server);
  return { server, ...env };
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

describe('host-lan-store', () => {
  it('defaults to unsupported/disabled and validates IPC state messages', () => {
    const store = createHostLanStore();
    expect(store.get()).toMatchObject({
      supported: false,
      enabled: false,
      restarting: false,
      requiresPasswordSetup: false,
      lastError: null,
    });

    expect(parseHostLanStateMessage(null)).toBeNull();
    expect(
      parseHostLanStateMessage({
        channel: 'qiandu:other',
        state: { supported: true },
      }),
    ).toBeNull();
    expect(
      parseHostLanStateMessage({
        channel: 'qiandu:host-lan',
        state: { supported: 'yes' },
      }),
    ).toBeNull();

    const parsed = parseHostLanStateMessage({
      channel: 'qiandu:host-lan',
      state: {
        supported: true,
        enabled: false,
        restarting: true,
        requiresPasswordSetup: true,
        lastError: '  重启失败  ',
        updatedAt: '2026-12-29T06:00:00.000Z',
      },
    });
    expect(parsed).toEqual({
      supported: true,
      enabled: false,
      restarting: true,
      requiresPasswordSetup: true,
      lastError: '重启失败',
      updatedAt: '2026-12-29T06:00:00.000Z',
    });
  });
});

describe('host-lan HTTP relay endpoints', () => {
  it('returns supported:false and accepted:false when running standalone without IPC host', async () => {
    const { server } = await startTestServer();
    const baseUrl = server.getAddress()!.url;

    const getRes = await fetch(`${baseUrl}${API_ROUTES.systemHostLan}`);
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as HostLanResponse;
    expect(getBody.state.supported).toBe(false);
    expect(getBody.state.enabled).toBe(false);
    expect(getBody.state.restarting).toBe(false);
    expect(getBody.state.requiresPasswordSetup).toBe(false);

    const postRes = await fetch(`${baseUrl}${API_ROUTES.systemHostLanAction}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'enable' }),
    });
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as HostLanActionResponse;
    expect(postBody).toEqual({ accepted: false });

    const putRes = await fetch(`${baseUrl}${API_ROUTES.systemHostLan}`, {
      method: 'PUT',
    });
    expect(putRes.status).toBe(405);
  });

  it('rejects malformed actions and extra fields with 400 VALIDATION_ERROR', async () => {
    const { server } = await startTestServer();
    const baseUrl = server.getAddress()!.url;

    for (const badBody of [
      {},
      { action: 'bogus' },
      { action: 'disable', password: 'Password123!' },
      { action: 'enable', password: 'short' },
      { action: 'enable', extra: true },
    ]) {
      const res = await fetch(`${baseUrl}${API_ROUTES.systemHostLanAction}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(badBody),
      });
      expect(res.status).toBe(400);
    }
  });

  it('relays validated actions to attached IPC listener and computes requiresPasswordSetup from owner_credential even in AUTH_MODE=none', async () => {
    const logs: string[] = [];
    const store = createHostLanStore();
    store.set({
      supported: true,
      enabled: false,
      restarting: false,
      requiresPasswordSetup: false,
      lastError: null,
    });
    const received: HostLanActionRequest[] = [];
    store.onAction((req) => {
      received.push(req);
    });

    const { server, dataDir, webDistDir, promptsDir, appRoot } =
      await startTestServer({
        hostLanStore: store,
        logger: {
          debug: (m) => logs.push(m),
          info: (m) => logs.push(m),
          warn: (m) => logs.push(m),
          error: (m) => logs.push(m),
        },
      });
    const baseUrl = server.getAddress()!.url;

    // No owner_credential exists yet even though authMode is 'none'.
    const initialRes = await fetch(`${baseUrl}${API_ROUTES.systemHostLan}`);
    expect(initialRes.status).toBe(200);
    const initialBody = (await initialRes.json()) as HostLanResponse;
    expect(initialBody.state.supported).toBe(true);
    expect(initialBody.state.requiresPasswordSetup).toBe(true);

    const password = 'SuperSecretLanPassword123!';
    const actionRes = await fetch(
      `${baseUrl}${API_ROUTES.systemHostLanAction}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'enable', password }),
      },
    );
    expect(actionRes.status).toBe(202);
    expect(await actionRes.json()).toEqual({ accepted: true });
    expect(received).toEqual([{ action: 'enable', password }]);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain(password);

    // Seed owner credential in password mode on the same dataDir, then reopen in none mode.
    await server.stop();
    runningServers.pop();

    const pwServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      promptsDir,
      appRoot,
      authMode: 'password',
      ownerPassword: password,
      clock: createManualClock('2026-12-29T06:01:00.000Z'),
      capabilityCatalog: { autoCheck: false },
    });
    await pwServer.start();
    await pwServer.stop();

    const reopenedStore = createHostLanStore();
    reopenedStore.set({
      supported: true,
      enabled: false,
      restarting: false,
      requiresPasswordSetup: true,
      lastError: null,
    });
    const reopened = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      promptsDir,
      appRoot,
      authMode: 'none',
      hostLanStore: reopenedStore,
      clock: createManualClock('2026-12-29T06:02:00.000Z'),
      capabilityCatalog: { autoCheck: false },
    });
    await reopened.start();
    runningServers.push(reopened);

    const afterRes = await fetch(
      `${reopened.getAddress()!.url}${API_ROUTES.systemHostLan}`,
    );
    expect(afterRes.status).toBe(200);
    const afterBody = (await afterRes.json()) as HostLanResponse;
    expect(afterBody.state.requiresPasswordSetup).toBe(false);
  });

  it('requires owner auth under AUTH_MODE=password for host-lan endpoints', async () => {
    const { server } = await startTestServer({
      authMode: 'password',
      ownerPassword: 'OwnerPassword123!',
    });
    const baseUrl = server.getAddress()!.url;

    const getRes = await fetch(`${baseUrl}${API_ROUTES.systemHostLan}`);
    expect(getRes.status).toBe(401);

    const postRes = await fetch(`${baseUrl}${API_ROUTES.systemHostLanAction}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'disable' }),
    });
    expect(postRes.status).toBe(401);
  });
});

describe('loopback-only silent pairing token', () => {
  it('enforces single-use, TTL expiry, and strict loopback-only consumption', async () => {
    const clock = createManualClock('2026-12-29T06:00:00.000Z');
    const { server } = await startTestServer({
      authMode: 'password',
      ownerPassword: 'OwnerPassword123!',
      clock,
    });
    const auth = server.getAuthService();
    expect(auth).not.toBeNull();
    expect(auth!.hasOwnerCredential()).toBe(true);

    const minted = auth!.createLoopbackPairingToken();
    expect(minted.rawToken.length).toBeGreaterThan(20);
    expect(minted.expiresAtMs).toBeGreaterThan(clock.nowMs());

    // Non-loopback consumption must fail with 403 and keep token unconsumed.
    const lanIp = ['203', '0', '113', '25'].join('.');
    expect(() =>
      auth!.consumePairingToken({
        rawToken: minted.rawToken,
        ip: lanIp,
        isLoopback: false,
      }),
    ).toThrow(/loopback/i);

    // Loopback HTTP POST /v1/auth/pair-consume succeeds once and sets HttpOnly session cookie.
    const baseUrl = server.getAddress()!.url;
    const consumeRes = await fetch(
      `${baseUrl}${AUTH_PAIRING_API_ROUTES.pairConsume}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rawToken: minted.rawToken,
          deviceLabel: 'Desktop Window',
        }),
      },
    );
    expect(consumeRes.status).toBe(200);
    const setCookie = consumeRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('qiandu_session=');
    expect(setCookie).toContain('HttpOnly');

    // Replay fails with 401.
    const replayRes = await fetch(
      `${baseUrl}${AUTH_PAIRING_API_ROUTES.pairConsume}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rawToken: minted.rawToken }),
      },
    );
    expect(replayRes.status).toBe(401);

    // Expired token fails with 401.
    const expiring = auth!.createLoopbackPairingToken();
    clock.advanceBy(120_000);
    const expiredRes = await fetch(
      `${baseUrl}${AUTH_PAIRING_API_ROUTES.pairConsume}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rawToken: expiring.rawToken }),
      },
    );
    expect(expiredRes.status).toBe(401);
  });
});
