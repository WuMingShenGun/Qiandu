import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  AUTH_PAIRING_API_ROUTES,
  PAIRING_SESSION_TTL_MS,
  PAIRING_TOKEN_TTL_MS,
  createManualClock,
  type ApiErrorBody,
  type AuthActionResponse,
  type CreatePairTokenResponse,
} from '@qiandu/shared';
import { createAuthService } from '../auth/auth-service.ts';
import { createCapabilitiesService } from '../capabilities/capabilities-service.ts';
import { openDatabase } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createApiRouter } from './api-router.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function extractSessionCookie(res: Response): {
  rawHeader: string;
  cookiePair: string;
  token: string;
} {
  const setCookie = res.headers.get('set-cookie');
  expect(setCookie).toBeTruthy();
  const match = /qiandu_session=([^;]+)/.exec(setCookie!);
  expect(match).toBeTruthy();
  return {
    rawHeader: setCookie!,
    cookiePair: `qiandu_session=${match![1]!}`,
    token: match![1]!,
  };
}

function createFakeReq(options: {
  readonly method: string;
  readonly url: string;
  readonly remoteAddress: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}): IncomingMessage {
  const payload =
    options.body === undefined ? '' : JSON.stringify(options.body);
  const stream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  const req = Object.assign(stream, {
    method: options.method,
    url: options.url,
    headers: {
      host: '203.0.113.10:3721',
      ...(payload
        ? {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(payload, 'utf8')),
          }
        : {}),
      ...(options.headers ?? {}),
    },
    socket: {
      remoteAddress: options.remoteAddress,
      encrypted: false,
    },
  });
  return req as unknown as IncomingMessage;
}

function createCaptureRes(): { res: ServerResponse } {
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead() {
      res.headersSent = true;
      return res;
    },
    end() {
      res.writableEnded = true;
      return res;
    },
  };
  return { res: res as unknown as ServerResponse };
}

function postHttpsJson(options: {
  readonly port: number;
  readonly path: string;
  readonly caPem: string;
  readonly body: unknown;
}): Promise<{ status: number; setCookie: string; body: unknown }> {
  const serialized = JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: 'POST',
        ca: options.caPem,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(serialized),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const setCookieHeader = res.headers['set-cookie'];
          const setCookie = Array.isArray(setCookieHeader)
            ? setCookieHeader.join(', ')
            : (setCookieHeader ?? '');
          resolve({
            status: res.statusCode ?? 0,
            setCookie,
            body: text ? (JSON.parse(text) as unknown) : null,
          });
        });
      },
    );
    req.on('error', reject);
    req.write(serialized);
    req.end();
  });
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

describe('D86 non-loopback password gate and 60s device pairing tokens', () => {
  it('refuses to start when AUTH_MODE=none is bound to a non-loopback host', async () => {
    const server = createQianduServer({
      host: '0.0.0.0',
      port: 0,
      dataDir: makeTempDir('qiandu-d86-none-lan-'),
      webDistDir: makeTempDir('qiandu-d86-none-lan-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-27T12:00:00.000Z'),
    });
    runningServers.push(server);
    await expect(server.start()).rejects.toThrow(/AUTH_MODE=none|password/i);
  });

  it('blocks non-loopback requests with 403 while owner password setup is required, ignoring spoofed X-Forwarded-For', async () => {
    const dataDir = initializeDataDir(makeTempDir('qiandu-d86-setup-guard-'));
    const clock = createManualClock('2026-12-27T12:00:00.000Z');
    const dbHandle = openDatabase({ dataDir, clock });
    const auth = createAuthService({
      db: dbHandle.db,
      clock,
      authMode: 'password',
    });
    const capabilities = createCapabilitiesService({
      db: dbHandle.db,
      clock,
      authMode: 'password',
    });

    try {
      let lastStatus = 200;
      let lastPayload: unknown = null;
      const router = createApiRouter({
        appVersion: '0.6.0',
        authMode: 'password',
        clock,
        getSchemaVersion: () => 22,
        getAuthService: () => auth,
        getCapabilitiesService: () => capabilities,
        respond: {
          sendJson(_res, statusCode, payload) {
            lastStatus = statusCode;
            lastPayload = payload;
          },
          sendError(_res, statusCode, body) {
            lastStatus = statusCode;
            lastPayload = body;
          },
        },
      });

      // Remote LAN IP tries /v1/auth/setup with spoofed X-Forwarded-For: 127.0.0.1
      const remoteSetupReq = createFakeReq({
        method: 'POST',
        url: API_ROUTES.authSetup,
        remoteAddress: '203.0.113.42',
        headers: { 'x-forwarded-for': '127.0.0.1' },
        body: { password: 'attacker-password-123' },
      });
      await router(
        remoteSetupReq,
        createCaptureRes().res,
        'POST',
        API_ROUTES.authSetup,
        new URLSearchParams(),
        false,
      );
      expect(lastStatus).toBe(403);
      expect((lastPayload as ApiErrorBody).error.code).toBe('FORBIDDEN');

      // Remote LAN IP hitting another endpoint while uninitialized is also blocked
      const remoteStatusReq = createFakeReq({
        method: 'GET',
        url: API_ROUTES.authStatus,
        remoteAddress: '203.0.113.42',
      });
      await router(
        remoteStatusReq,
        createCaptureRes().res,
        'GET',
        API_ROUTES.authStatus,
        new URLSearchParams(),
        false,
      );
      expect(lastStatus).toBe(403);
      expect((lastPayload as ApiErrorBody).error.code).toBe('FORBIDDEN');

      // Loopback succeeds in initializing owner password
      const localSetupReq = createFakeReq({
        method: 'POST',
        url: API_ROUTES.authSetup,
        remoteAddress: '127.0.0.1',
        headers: { host: '127.0.0.1:3721' },
        body: { password: 'owner-secure-password-123' },
      });
      await router(
        localSetupReq,
        createCaptureRes().res,
        'POST',
        API_ROUTES.authSetup,
        new URLSearchParams(),
        false,
      );
      expect(lastStatus).toBe(201);
      expect((lastPayload as AuthActionResponse).authenticated).toBe(true);

      // Once initialized, remote client can check auth status normally
      const remoteStatusAfter = createFakeReq({
        method: 'GET',
        url: API_ROUTES.authStatus,
        remoteAddress: '203.0.113.42',
      });
      await router(
        remoteStatusAfter,
        createCaptureRes().res,
        'GET',
        API_ROUTES.authStatus,
        new URLSearchParams(),
        false,
      );
      expect(lastStatus).toBe(200);
    } finally {
      dbHandle.close();
    }
  });

  it('enforces full 60s single-use SHA-256 pairing token lifecycle with 90-day sessions, atomic replay protection, and HTTPS Secure cookie', async () => {
    const dataDir = makeTempDir('qiandu-d86-pair-data-');
    const webDistDir = makeTempDir('qiandu-d86-pair-web-');
    const clock = createManualClock('2026-12-27T12:00:00.000Z');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      clock,
    });
    runningServers.push(server);
    const { url, port } = await server.start();

    // 1. Unauthenticated pair-token request returns 401.
    const unauthRes = await fetch(
      `${url}${AUTH_PAIRING_API_ROUTES.pairToken}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetOrigin: url,
          tlsMode: 'lan_http_online_only',
        }),
      },
    );
    expect(unauthRes.status).toBe(401);

    // Setup owner session.
    const setupRes = await fetch(`${url}${API_ROUTES.authSetup}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'owner-password-12345' }),
    });
    expect(setupRes.status).toBe(201);
    const ownerCookie = extractSessionCookie(setupRes).cookiePair;

    // 2. Authenticated owner creates pairing token -> stores SHA-256 hash only.
    const issueNowMs = clock.nowMs();
    const issueRes = await fetch(`${url}${AUTH_PAIRING_API_ROUTES.pairToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: ownerCookie,
      },
      body: JSON.stringify({
        targetOrigin: url,
        tlsMode: 'lan_http_online_only',
      }),
    });
    expect(issueRes.status).toBe(200);
    const issued = (await issueRes.json()) as CreatePairTokenResponse;
    expect(issued.pairingId).toBeTruthy();
    expect(issued.rawToken.length).toBeGreaterThanOrEqual(32);
    expect(issued.pairingUrl).toBe(`${url}/#pair=${issued.rawToken}`);
    expect(issued.tlsMode).toBe('lan_http_online_only');
    expect(issued.expiresAtMs).toBe(issueNowMs + PAIRING_TOKEN_TTL_MS);

    const db = server.getDatabase()!.db;
    const storedRow = db
      .prepare(
        'SELECT token_hash, expires_at_ms, consumed_at_ms, consumed_session_id FROM auth_pairing_tokens WHERE id = ?',
      )
      .get(issued.pairingId) as {
      token_hash: string;
      expires_at_ms: number;
      consumed_at_ms: number | null;
      consumed_session_id: string | null;
    };
    expect(storedRow.token_hash).not.toBe(issued.rawToken);
    expect(storedRow.token_hash).toBe(sha256Hex(issued.rawToken));
    expect(storedRow.expires_at_ms).toBe(issueNowMs + 60_000);
    expect(storedRow.consumed_at_ms).toBeNull();

    // 3. Consume within 60s returns 200 + 90-day HttpOnly session cookie.
    const consumeRes = await fetch(
      `${url}${AUTH_PAIRING_API_ROUTES.pairConsume}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rawToken: issued.rawToken,
          deviceLabel: 'iPhone Safari',
        }),
      },
    );
    expect(consumeRes.status).toBe(200);
    const consumedBody = (await consumeRes.json()) as AuthActionResponse;
    expect(consumedBody.ok).toBe(true);
    expect(consumedBody.authenticated).toBe(true);
    const phoneCookie = extractSessionCookie(consumeRes);
    expect(phoneCookie.rawHeader).toContain('HttpOnly');
    expect(phoneCookie.rawHeader).toContain('SameSite=Lax');
    expect(phoneCookie.rawHeader).not.toContain('Secure');

    const phoneSessionRow = db
      .prepare(
        'SELECT id, expires_at_ms, device_label FROM auth_sessions WHERE token_hash = ?',
      )
      .get(sha256Hex(decodeURIComponent(phoneCookie.token))) as {
      id: string;
      expires_at_ms: number;
      device_label: string;
    };
    expect(phoneSessionRow.expires_at_ms).toBe(
      issueNowMs + PAIRING_SESSION_TTL_MS,
    );
    expect(phoneSessionRow.device_label).toBe('iPhone Safari');

    // 4. Immediate replay returns 401.
    const replayRes = await fetch(
      `${url}${AUTH_PAIRING_API_ROUTES.pairConsume}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rawToken: issued.rawToken }),
      },
    );
    expect(replayRes.status).toBe(401);

    // 5. Concurrent double-consume allows exactly one 200 and rejects the other with 401.
    const httpsOrigin = `https://127.0.0.1:${port}`;
    const secondIssueRes = await fetch(
      `${url}${AUTH_PAIRING_API_ROUTES.pairToken}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: ownerCookie,
        },
        body: JSON.stringify({
          targetOrigin: httpsOrigin,
          tlsMode: 'local_ca_https',
        }),
      },
    );
    expect(secondIssueRes.status).toBe(200);
    const secondIssued =
      (await secondIssueRes.json()) as CreatePairTokenResponse;
    const caRes = await fetch(`${url}/v1/system/local-ca.crt`);
    const caPem = await caRes.text();

    const [c1, c2] = await Promise.all([
      postHttpsJson({
        port,
        path: AUTH_PAIRING_API_ROUTES.pairConsume,
        caPem,
        body: { rawToken: secondIssued.rawToken },
      }),
      postHttpsJson({
        port,
        path: AUTH_PAIRING_API_ROUTES.pairConsume,
        caPem,
        body: { rawToken: secondIssued.rawToken },
      }),
    ]);
    const statuses = [c1.status, c2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);
    const winner = c1.status === 200 ? c1 : c2;
    expect(winner.setCookie).toContain('HttpOnly');
    expect(winner.setCookie).toContain('SameSite=Lax');
    expect(winner.setCookie).toContain('Secure');

    // 6. Expired token (+61_000ms) returns 401.
    const thirdIssueRes = await fetch(
      `${url}${AUTH_PAIRING_API_ROUTES.pairToken}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: ownerCookie,
        },
        body: JSON.stringify({
          targetOrigin: url,
          tlsMode: 'lan_http_online_only',
        }),
      },
    );
    const thirdIssued = (await thirdIssueRes.json()) as CreatePairTokenResponse;
    clock.advanceBy(61_000);
    const expiredRes = await fetch(
      `${url}${AUTH_PAIRING_API_ROUTES.pairConsume}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rawToken: thirdIssued.rawToken }),
      },
    );
    expect(expiredRes.status).toBe(401);
  });

  it('rate-limits repeated invalid pair-consume attempts without locking out owner password login', async () => {
    const dataDir = makeTempDir('qiandu-d86-pair-rl-');
    const webDistDir = makeTempDir('qiandu-d86-pair-rl-web-');
    const clock = createManualClock('2026-12-27T12:00:00.000Z');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    await fetch(`${url}${API_ROUTES.authSetup}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'owner-password-12345' }),
    });

    let lastStatus = 0;
    for (let i = 0; i < 12; i += 1) {
      const res = await fetch(`${url}${AUTH_PAIRING_API_ROUTES.pairConsume}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          rawToken: `invalid-token-${i}-padding-padding`,
        }),
      });
      lastStatus = res.status;
      if (lastStatus === 429) {
        break;
      }
    }
    expect(lastStatus).toBe(429);

    // Owner password login is completely unaffected by pairing limiter.
    const loginRes = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'owner-password-12345' }),
    });
    expect(loginRes.status).toBe(200);
  });
});
