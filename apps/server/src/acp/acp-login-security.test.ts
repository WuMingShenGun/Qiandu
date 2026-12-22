import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACP_API_ROUTES,
  buildAcpLoginCompleteRoute,
  buildAcpLoginStartRoute,
  buildAcpLoginVerifyExistingRoute,
  buildAcpProviderRoute,
  createManualClock,
  type AcpLoginStartResponse,
  type AcpProviderResponse,
  type AcpVerifyExistingResponse,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from '../http/server.ts';

const MOCK_CLI_PATH = resolve(
  fileURLToPath(new URL('../../test/mock-acp-cli.mjs', import.meta.url)),
);

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
const mockHttpServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutableMockWrapper(dir: string, name: string): string {
  const wrapperPath = join(dir, name);
  const script = `#!/bin/sh\nexec "${process.execPath}" "${MOCK_CLI_PATH}" "$@"\n`;
  writeFileSync(wrapperPath, script, { encoding: 'utf8', mode: 0o755 });
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const server = runningServers.pop();
    if (server) {
      await server.stop();
    }
  }
  while (mockHttpServers.length > 0) {
    const srv = mockHttpServers.pop();
    if (srv) {
      await new Promise<void>((res) => srv.close(() => res()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('ACP OAuth login security, redirect_uri validation, auto-callback, TTL cleanup, and verifyExisting permissions', () => {
  it('rejects HTTP loginCommand/loginArgs overrides, honors custom spec.command + preset loginArgs, skips loopback notice URLs, and validates redirect_uri origin & pathname', async () => {
    const temp = makeTempDir('qiandu-oauth-sec-');
    const dataDir = join(temp, 'data');
    const webDistDir = join(temp, 'web');
    const loginArgsLog = join(temp, 'login-args.json');
    const wrapperCmd = makeExecutableMockWrapper(temp, 'custom-agy-bin');

    // Decoy local server to ensure mismatched loopback callbackUrl is NEVER replayed!
    let decoyHits = 0;
    const decoyServer = createServer((_req, res) => {
      decoyHits += 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('decoy-hit');
    });
    mockHttpServers.push(decoyServer);
    await new Promise<void>((res) => decoyServer.listen(0, '127.0.0.1', res));
    const decoyPort = (decoyServer.address() as AddressInfo).port;

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock: createManualClock('2026-12-15T09:00:00.000Z'),
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    // Create provider with custom executable spec.command for agy driver.
    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-custom-cmd',
        driver: 'agy',
        displayName: 'Custom AGY Binary',
        command: wrapperCmd,
        args: ['acp'],
        envRaw: [
          'MOCK_ACP_PRINT_LOOPBACK_NOTICE=1',
          `MOCK_ACP_LOGIN_ARGS_LOG="${loginArgsLog}"`,
        ].join('\n'),
      }),
    });
    expect(createRes.status).toBe(201);

    // 1. Attempting to override loginCommand or loginArgs in HTTP body MUST be rejected (400)!
    const hijackRes = await fetch(
      `${url}${buildAcpLoginStartRoute('agy-custom-cmd')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          loginCommand: '/bin/sh',
          loginArgs: ['-c', 'echo pwned'],
        }),
      },
    );
    expect(hijackRes.status).toBe(400);

    // 2. Starting login with {} derives executable from custom spec.command + preset loginArgs ('login', '--no-browser')
    //    AND skips loopback listener notices (127.0.0.1 / localhost / [::1]) to capture real authUrl!
    const startRes = await fetch(
      `${url}${buildAcpLoginStartRoute('agy-custom-cmd')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as AcpLoginStartResponse;
    expect(started.status).toBe('logging_in');
    expect(started.authUrl).toMatch(
      /^https:\/\/accounts\.example\.test\/oauth\/authorize\?/,
    );

    expect(existsSync(loginArgsLog)).toBe(true);
    const recorded = JSON.parse(readFileSync(loginArgsLog, 'utf8')) as {
      args: string[];
    };
    expect(recorded.args).toEqual(['login', '--no-browser']);

    const capturedAuth = new URL(started.authUrl!);
    const redirectUri = new URL(capturedAuth.searchParams.get('redirect_uri')!);
    const state = capturedAuth.searchParams.get('state')!;

    // 3a. Mismatched loopback port (SSRF to another local port) is REJECTED with 400 and never fetched!
    const wrongPortRes = await fetch(
      `${url}${buildAcpLoginCompleteRoute('agy-custom-cmd')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          sessionId: started.sessionId,
          callbackUrl: `http://127.0.0.1:${decoyPort}${redirectUri.pathname}?code=evil&state=${state}`,
        }),
      },
    );
    expect(wrongPortRes.status).toBe(400);
    expect(decoyHits).toBe(0);

    // 3b. Mismatched pathname on same loopback port is REJECTED with 400!
    const wrongPathRes = await fetch(
      `${url}${buildAcpLoginCompleteRoute('agy-custom-cmd')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          sessionId: started.sessionId,
          callbackUrl: `${redirectUri.origin}/other/endpoint?code=evil&state=${state}`,
        }),
      },
    );
    expect(wrongPathRes.status).toBe(400);

    // 3c. Valid matching origin + pathname succeeds cleanly!
    const okRes = await fetch(
      `${url}${buildAcpLoginCompleteRoute('agy-custom-cmd')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          sessionId: started.sessionId,
          callbackUrl: `${redirectUri.toString()}?code=valid-cb-123&state=${state}`,
        }),
      },
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { ok: boolean; authStatus: string };
    expect(okBody.ok).toBe(true);
    expect(okBody.authStatus).toBe('logged_in');
  });

  it('supports same-machine auto-callback transitioning auth_status to logged_in, tightening permissions, and cleaning up activeSessions', async () => {
    const temp = makeTempDir('qiandu-oauth-auto-');
    const dataDir = join(temp, 'data');
    const webDistDir = join(temp, 'web');
    const wrapperCmd = makeExecutableMockWrapper(temp, 'custom-agy-bin');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock: createManualClock('2026-12-15T10:00:00.000Z'),
      acp: { idleSweepIntervalMs: 0 },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    const createRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-auto',
        driver: 'agy',
        displayName: 'Auto Callback AGY',
        command: wrapperCmd,
        args: ['--acp'],
      }),
    });
    expect(createRes.status).toBe(201);

    const startRes = await fetch(
      `${url}${buildAcpLoginStartRoute('agy-auto')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as AcpLoginStartResponse;
    expect(started.status).toBe('logging_in');
    const redirectUri = new URL(started.authUrl!).searchParams.get(
      'redirect_uri',
    )!;
    const state = new URL(started.authUrl!).searchParams.get('state')!;

    // Simulate local browser hitting CLI loopback callback directly (NO /login/complete call!).
    const browserCbRes = await fetch(
      `${redirectUri}?code=local-browser-777&state=${state}`,
    );
    expect(browserCbRes.status).toBe(200);
    await browserCbRes.text();

    // Wait for async exitPromise listener to transition auth_status -> logged_in.
    let providerStatus = 'logging_in';
    const deadline = Date.now() + 2_000;
    while (providerStatus !== 'logged_in' && Date.now() < deadline) {
      const getRes = await fetch(`${url}${buildAcpProviderRoute('agy-auto')}`);
      const body = (await getRes.json()) as AcpProviderResponse;
      providerStatus = body.provider.authStatus;
      if (providerStatus !== 'logged_in') {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    expect(providerStatus).toBe('logged_in');

    // Managed authHome permissions were tightened to 0700 / 0600!
    const managedDir = join(dataDir, 'secrets', 'acp', 'agy-auto');
    const credFile = join(managedDir, 'credentials.json');
    expect(existsSync(credFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(managedDir).mode & 0o777).toBe(0o700);
      expect(statSync(credFile).mode & 0o777).toBe(0o600);
    }

    // activeSessions was cleaned up (subsequent /login/complete finds no active session).
    const lateCompleteRes = await fetch(
      `${url}${buildAcpLoginCompleteRoute('agy-auto')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          sessionId: started.sessionId,
          code: 'late-code',
        }),
      },
    );
    expect(lateCompleteRes.status).toBe(400);
  });

  it('cleans up abandoned login sessions after TTL and tightens managed authHome permissions during verifyExisting', async () => {
    const temp = makeTempDir('qiandu-oauth-ttl-');
    const dataDir = join(temp, 'data');
    const webDistDir = join(temp, 'web');
    const wrapperCmd = makeExecutableMockWrapper(temp, 'custom-ttl-bin');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock: createManualClock('2026-12-15T11:00:00.000Z'),
      acp: {
        idleSweepIntervalMs: 0,
        loginSessionTtlMs: 150,
      },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-ttl',
        driver: 'agy',
        displayName: 'TTL AGY',
        command: wrapperCmd,
        args: ['acp'],
      }),
    });

    const startRes = await fetch(
      `${url}${buildAcpLoginStartRoute('agy-ttl')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as AcpLoginStartResponse;
    expect(started.status).toBe('logging_in');

    // Wait for TTL expiry -> session cleaned up and auth_status returns to logged_out.
    let status = 'logging_in';
    const deadline = Date.now() + 2_000;
    while (status === 'logging_in' && Date.now() < deadline) {
      const res = await fetch(`${url}${buildAcpProviderRoute('agy-ttl')}`);
      const body = (await res.json()) as AcpProviderResponse;
      status = body.provider.authStatus;
      if (status === 'logging_in') {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    expect(status).toBe('logged_out');

    const expiredCompleteRes = await fetch(
      `${url}${buildAcpLoginCompleteRoute('agy-ttl')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          sessionId: started.sessionId,
          code: 'too-late',
        }),
      },
    );
    expect(expiredCompleteRes.status).toBe(400);

    // Populate managed authHome with loose permissions (0755/0644) -> verifyExisting tightens to 0700/0600!
    const managedDir = join(dataDir, 'secrets', 'acp', 'agy-ttl');
    mkdirSync(managedDir, { recursive: true });
    const credFile = join(managedDir, 'credentials.json');
    writeFileSync(
      credFile,
      JSON.stringify({
        valid: true,
        accountLabel: 'verified-tight@example.test',
      }),
      'utf8',
    );
    if (process.platform !== 'win32') {
      chmodSync(managedDir, 0o755);
      chmodSync(credFile, 0o644);
    }

    const verifyRes = await fetch(
      `${url}${buildAcpLoginVerifyExistingRoute('agy-ttl')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(verifyRes.status).toBe(200);
    const verified = (await verifyRes.json()) as AcpVerifyExistingResponse;
    expect(verified.ok).toBe(true);
    expect(verified.authStatus).toBe('logged_in');
    if (process.platform !== 'win32') {
      expect(statSync(managedDir).mode & 0o777).toBe(0o700);
      expect(statSync(credFile).mode & 0o777).toBe(0o600);
    }
  });
});
