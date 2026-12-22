import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  createManualClock,
  type ApiErrorBody,
  type AuthActionResponse,
  type AuthSessionsResponse,
  type AuthStatusResponse,
} from '@qiandu/shared';
import { isLoopbackHost } from './host-safety.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe('single-owner authentication (AUTH_MODE=password)', () => {
  it('supports first-boot setup once, hashes session tokens in SQLite, enforces auth on /v1/*, and sets Secure only on HTTPS/X-Forwarded-Proto', async () => {
    const dataDir = makeTempDir('qiandu-auth-data-');
    const webDistDir = makeTempDir('qiandu-auth-web-');
    const clock = createManualClock('2026-12-14T08:00:00.000Z');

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

    // Empty DB reports initialized=false, authenticated=false.
    const statusRes = await fetch(`${url}${API_ROUTES.authStatus}`);
    expect(statusRes.status).toBe(200);
    expect((await statusRes.json()) as AuthStatusResponse).toEqual({
      authMode: 'password',
      initialized: false,
      authenticated: false,
    });

    // Protected business routes reject unauthenticated calls with 401 category='auth'.
    const unauthSessions = await fetch(`${url}${API_ROUTES.authSessions}`);
    expect(unauthSessions.status).toBe(401);
    const unauthErr = (await unauthSessions.json()) as ApiErrorBody;
    expect(unauthErr.error.code).toBe('UNAUTHORIZED');
    expect(unauthErr.error.category).toBe('auth');

    // Setup over plain HTTP sets HttpOnly, SameSite=Lax, Path=/ WITHOUT Secure.
    const setupRes = await fetch(`${url}${API_ROUTES.authSetup}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0 (Macintosh) Safari/605.1',
      },
      body: JSON.stringify({
        username: 'reader',
        password: 'strong-owner-password-1!',
      }),
    });
    expect(setupRes.status).toBe(201);
    const setupBody = (await setupRes.json()) as AuthActionResponse;
    expect(setupBody).toEqual({
      ok: true,
      authenticated: true,
      username: 'reader',
    });

    const cookie = extractSessionCookie(setupRes);
    expect(cookie.rawHeader).toContain('HttpOnly');
    expect(cookie.rawHeader).toContain('SameSite=Lax');
    expect(cookie.rawHeader).toContain('Path=/');
    expect(cookie.rawHeader).not.toContain('Secure');

    // Session token stored in SQLite is strictly SHA-256 hashed, never plaintext.
    const db = server.getDatabase()!.db;
    const storedSession = db
      .prepare('SELECT token_hash FROM auth_sessions')
      .get() as { token_hash: string } | undefined;
    expect(storedSession).toBeDefined();
    expect(storedSession!.token_hash).not.toBe(cookie.token);
    expect(storedSession!.token_hash).toMatch(/^[0-9a-f]{64}$/);

    // Authenticated status reports initialized=true, authenticated=true, username.
    const authedStatus = await fetch(`${url}${API_ROUTES.authStatus}`, {
      headers: { cookie: cookie.cookiePair },
    });
    expect(authedStatus.status).toBe(200);
    expect((await authedStatus.json()) as AuthStatusResponse).toEqual({
      authMode: 'password',
      initialized: true,
      authenticated: true,
      username: 'reader',
    });

    // Second setup attempt must be forbidden once initialized.
    const secondSetup = await fetch(`${url}${API_ROUTES.authSetup}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'another-password-2!' }),
    });
    expect(secondSetup.status).toBe(403);
    const secondErr = (await secondSetup.json()) as ApiErrorBody;
    expect(secondErr.error.code).toBe('FORBIDDEN');
    expect(secondErr.error.category).toBe('auth');

    // Login behind an HTTPS reverse proxy (X-Forwarded-Proto: https) sets Secure flag.
    const httpsLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({ password: 'strong-owner-password-1!' }),
    });
    expect(httpsLogin.status).toBe(200);
    const httpsCookie = extractSessionCookie(httpsLogin);
    expect(httpsCookie.rawHeader).toContain('HttpOnly');
    expect(httpsCookie.rawHeader).toContain('SameSite=Lax');
    expect(httpsCookie.rawHeader).toContain('Path=/');
    expect(httpsCookie.rawHeader).toContain('Secure');
  });

  it('seeds owner from env on empty DB without overwriting existing credentials across restarts', async () => {
    const dataDir = makeTempDir('qiandu-env-seed-data-');
    const webDistDir = makeTempDir('qiandu-env-seed-web-');
    const clock = createManualClock('2026-12-14T08:00:00.000Z');

    const firstServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerUsername: 'alice',
      ownerPassword: 'env-seeded-password-1!',
      clock,
    });
    runningServers.push(firstServer);
    const firstAddr = await firstServer.start();

    const status = (await (
      await fetch(`${firstAddr.url}${API_ROUTES.authStatus}`)
    ).json()) as AuthStatusResponse;
    expect(status).toEqual({
      authMode: 'password',
      initialized: true,
      authenticated: false,
    });

    const loginOk = await fetch(`${firstAddr.url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'alice',
        password: 'env-seeded-password-1!',
      }),
    });
    expect(loginOk.status).toBe(200);
    await firstServer.stop();

    // Restarting with a different env password must NOT overwrite existing owner.
    const secondServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerUsername: 'bob',
      ownerPassword: 'different-password-2!',
      clock,
    });
    runningServers.push(secondServer);
    const secondAddr = await secondServer.start();

    const rejectedNewEnv = await fetch(
      `${secondAddr.url}${API_ROUTES.authLogin}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'different-password-2!' }),
      },
    );
    expect(rejectedNewEnv.status).toBe(401);

    const originalStillWorks = await fetch(
      `${secondAddr.url}${API_ROUTES.authLogin}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'env-seeded-password-1!' }),
      },
    );
    expect(originalStillWorks.status).toBe(200);
  });

  it('enforces 5-attempt brute-force lockout for 15 minutes and unlocks cleanly via ManualClock', async () => {
    const dataDir = makeTempDir('qiandu-lockout-data-');
    const webDistDir = makeTempDir('qiandu-lockout-web-');
    const clock = createManualClock('2026-12-14T09:00:00.000Z');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerPassword: 'correct-owner-password!',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${url}${API_ROUTES.authLogin}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: `wrong-password-${i}` }),
      });
      expect(res.status).toBe(401);
    }

    // Even with the right password, attempt 6 during lockout returns 429 RATE_LIMITED.
    const locked = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'correct-owner-password!' }),
    });
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBe(900);
    const lockedBody = (await locked.json()) as ApiErrorBody;
    expect(lockedBody.error.code).toBe('RATE_LIMITED');
    expect(lockedBody.error.category).toBe('auth');
    expect(lockedBody.error.retryable).toBe(true);
    expect(lockedBody.error.retryAfterSeconds).toBe(900);
    expect(lockedBody.error.lockedUntil).toBe('2026-12-14T09:15:00.000Z');

    // Still locked at 14m59s.
    clock.advanceBy(15 * 60 * 1000 - 1000);
    const almostDone = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'correct-owner-password!' }),
    });
    expect(almostDone.status).toBe(429);
    const almostBody = (await almostDone.json()) as ApiErrorBody;
    expect(almostBody.error.retryAfterSeconds).toBe(1);

    // At exactly 15m, lockout clears and login succeeds & resets failure count.
    clock.advanceBy(1000);
    const unlocked = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'correct-owner-password!' }),
    });
    expect(unlocked.status).toBe(200);

    // A single subsequent wrong login returns 401 (not 429), proving counter reset.
    const singleWrong = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-after-reset!' }),
    });
    expect(singleWrong.status).toBe(401);
  });

  it('supports session listing without token leaks, per-session revocation, logout, session expiry, and password change', async () => {
    const dataDir = makeTempDir('qiandu-sessions-data-');
    const webDistDir = makeTempDir('qiandu-sessions-web-');
    const clock = createManualClock('2026-12-14T11:00:00.000Z');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerPassword: 'start-password-1!',
      sessionTtlMs: 60 * 60 * 1000, // 1 hour
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    const loginA = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/135.0',
      },
      body: JSON.stringify({ password: 'start-password-1!' }),
    });
    const cookieA = extractSessionCookie(loginA);

    clock.advanceBy(10_000);
    const loginB = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1',
      },
      body: JSON.stringify({
        password: 'start-password-1!',
        deviceLabel: 'Reading iPad',
      }),
    });
    const cookieB = extractSessionCookie(loginB);

    clock.advanceBy(10_000);
    const loginC = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        password: 'start-password-1!',
        deviceLabel: 'Workstation',
      }),
    });
    const cookieC = extractSessionCookie(loginC);

    // List active sessions from A's perspective.
    const listRes = await fetch(`${url}${API_ROUTES.authSessions}`, {
      headers: { cookie: cookieA.cookiePair },
    });
    expect(listRes.status).toBe(200);
    const rawListText = await listRes.text();
    expect(rawListText).not.toContain(cookieA.token);
    expect(rawListText).not.toContain(cookieB.token);
    expect(rawListText).not.toContain('token_hash');
    expect(rawListText).not.toContain('tokenHash');

    const { sessions } = JSON.parse(rawListText) as AuthSessionsResponse;
    expect(sessions).toHaveLength(3);
    const sessionA = sessions.find((s) => s.isCurrent);
    const sessionB = sessions.find((s) => s.deviceLabel === 'Reading iPad');
    const sessionC = sessions.find((s) => s.deviceLabel === 'Workstation');
    expect(sessionA?.deviceLabel).toBe('Firefox on Linux');
    expect(sessionB?.isCurrent).toBe(false);
    expect(sessionC?.isCurrent).toBe(false);

    // Revoke session B specifically from A.
    const revokeB = await fetch(
      `${url}${API_ROUTES.authSessions}/${encodeURIComponent(sessionB!.id)}`,
      {
        method: 'DELETE',
        headers: { cookie: cookieA.cookiePair },
      },
    );
    expect(revokeB.status).toBe(200);

    // Session B is immediately invalid; session A and C remain active.
    expect(
      (
        await fetch(`${url}${API_ROUTES.authSessions}`, {
          headers: { cookie: cookieB.cookiePair },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${url}${API_ROUTES.authSessions}`, {
          headers: { cookie: cookieC.cookiePair },
        })
      ).status,
    ).toBe(200);

    // Change password rejects wrong current password.
    const badChange = await fetch(`${url}${API_ROUTES.authChangePassword}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookieA.cookiePair,
      },
      body: JSON.stringify({
        currentPassword: 'wrong-current-password!',
        newPassword: 'updated-password-2!',
      }),
    });
    expect(badChange.status).toBe(401);

    // Change password with revokeOtherSessions revokes C while keeping A alive.
    const goodChange = await fetch(`${url}${API_ROUTES.authChangePassword}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookieA.cookiePair,
      },
      body: JSON.stringify({
        currentPassword: 'start-password-1!',
        newPassword: 'updated-password-2!',
        revokeOtherSessions: true,
      }),
    });
    expect(goodChange.status).toBe(200);
    expect((await goodChange.json()) as AuthActionResponse).toEqual({
      ok: true,
      authenticated: true,
      revokedSessionCount: 1,
    });

    expect(
      (
        await fetch(`${url}${API_ROUTES.authSessions}`, {
          headers: { cookie: cookieC.cookiePair },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${url}${API_ROUTES.authSessions}`, {
          headers: { cookie: cookieA.cookiePair },
        })
      ).status,
    ).toBe(200);

    // Logout revokes A and clears cookie.
    const logoutRes = await fetch(`${url}${API_ROUTES.authLogout}`, {
      method: 'POST',
      headers: { cookie: cookieA.cookiePair },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(
      (
        await fetch(`${url}${API_ROUTES.authSessions}`, {
          headers: { cookie: cookieA.cookiePair },
        })
      ).status,
    ).toBe(401);

    // New password works, and session expires deterministically after sessionTtlMs.
    const freshLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'updated-password-2!' }),
    });
    expect(freshLogin.status).toBe(200);
    const freshCookie = extractSessionCookie(freshLogin);

    clock.advanceBy(60 * 60 * 1000);
    expect(
      (
        await fetch(`${url}${API_ROUTES.authSessions}`, {
          headers: { cookie: freshCookie.cookiePair },
        })
      ).status,
    ).toBe(401);
  });
});

describe('AUTH_MODE=none, non-loopback warning, and log/error secret redaction', () => {
  it('allows immediate access under AUTH_MODE=none and emits prominent security warning on non-loopback hosts only', async () => {
    const loopbackWarnings: string[] = [];
    const loopbackServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-none-loopback-'),
      webDistDir: makeTempDir('qiandu-none-loopback-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T12:00:00.000Z'),
      logger: {
        warn: (msg) => loopbackWarnings.push(msg),
        error: () => {},
      },
    });
    runningServers.push(loopbackServer);
    const loopbackAddr = await loopbackServer.start();

    expect(loopbackWarnings).toEqual([]);

    const status = (await (
      await fetch(`${loopbackAddr.url}${API_ROUTES.authStatus}`)
    ).json()) as AuthStatusResponse;
    expect(status).toEqual({
      authMode: 'none',
      initialized: true,
      authenticated: true,
    });

    // Protected routes are directly accessible without login under AUTH_MODE=none.
    const sessionsRes = await fetch(
      `${loopbackAddr.url}${API_ROUTES.authSessions}`,
    );
    expect(sessionsRes.status).toBe(200);

    // Non-loopback host (0.0.0.0) triggers prominent security warning.
    const exposedWarnings: string[] = [];
    const exposedServer = createQianduServer({
      host: '0.0.0.0',
      port: 0,
      dataDir: makeTempDir('qiandu-none-exposed-'),
      webDistDir: makeTempDir('qiandu-none-exposed-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T12:00:00.000Z'),
      logger: {
        warn: (msg) => exposedWarnings.push(msg),
        error: () => {},
      },
    });
    runningServers.push(exposedServer);
    await exposedServer.start();

    expect(exposedWarnings).toHaveLength(1);
    expect(exposedWarnings[0]).toMatch(/SECURITY WARNING/i);
    expect(exposedWarnings[0]).toContain('AUTH_MODE=none');
    expect(exposedWarnings[0]).toContain('0.0.0.0');

    // Host loopback classifier edge checks (RFC 5737 TEST-NET-3 IP used for public non-loopback).
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('::')).toBe(false);
    expect(isLoopbackHost('203.0.113.10')).toBe(false);
  });

  it('redacts secret patterns and registered secrets from both error and success JSON responses (including base64url masterKey)', async () => {
    const dataDir = makeTempDir('qiandu-redact-http-');
    const webDistDir = makeTempDir('qiandu-redact-web-');
    const secretVal = 'custom-secret-value-xyz9988';
    const rawMasterKeyHex = '0123456789abcdef'.repeat(4);
    const masterKeyBase64Url = Buffer.from(rawMasterKeyHex, 'hex').toString(
      'base64url',
    );

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      masterKey: rawMasterKeyHex,
      ownerPassword: 'redaction-test-password!',
      clock: createManualClock('2026-12-14T12:30:00.000Z'),
      extraRedactedSecrets: [secretVal],
    });
    runningServers.push(server);
    const { url } = await server.start();

    // Log in with a deviceLabel containing secrets to verify sendJson scrubs success payloads too.
    const loginRes = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        password: 'redaction-test-password!',
        deviceLabel: `Dev ${masterKeyBase64Url} ${secretVal}`,
      }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractSessionCookie(loginRes);

    const sessionsRes = await fetch(`${url}${API_ROUTES.authSessions}`, {
      headers: { cookie: cookie.cookiePair },
    });
    expect(sessionsRes.status).toBe(200);
    const sessionsText = await sessionsRes.text();
    expect(sessionsText).not.toContain(masterKeyBase64Url);
    expect(sessionsText).not.toContain(secretVal);
    expect(sessionsText).toContain('[REDACTED]');
    expect(() => JSON.parse(sessionsText)).not.toThrow();

    // Unknown route containing an sk-* secret and a registered secret must be redacted in 404 error body.
    const leakAttempt = await fetch(
      `${url}/v1/unknown/sk-proj-secret1234567890/${secretVal}`,
      { headers: { cookie: cookie.cookiePair } },
    );
    expect(leakAttempt.status).toBe(404);
    const bodyText = await leakAttempt.text();
    expect(bodyText).not.toContain('sk-proj-secret1234567890');
    expect(bodyText).not.toContain(secretVal);
    expect(bodyText).toContain('[REDACTED]');
  });

  it('enforces same-origin CSRF checks, application/json Content-Type on JSON mutations, and RFC 7239 Forwarded proto=https cookies', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-csrf-data-'),
      webDistDir: makeTempDir('qiandu-csrf-web-'),
      authMode: 'password',
      ownerPassword: 'csrf-guard-password-1!',
      clock: createManualClock('2026-12-14T13:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    // Non-JSON Content-Type on JSON mutating endpoint is rejected with 415.
    const textLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ password: 'csrf-guard-password-1!' }),
    });
    expect(textLogin.status).toBe(415);
    const textErr = (await textLogin.json()) as ApiErrorBody;
    expect(textErr.error.code).toBe('VALIDATION_ERROR');

    const formLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'password=csrf-guard-password-1!',
    });
    expect(formLogin.status).toBe(415);

    // Cross-site Origin mismatch is rejected with 403 FORBIDDEN.
    const crossOriginLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ password: 'csrf-guard-password-1!' }),
    });
    expect(crossOriginLogin.status).toBe(403);
    const crossOriginErr = (await crossOriginLogin.json()) as ApiErrorBody;
    expect(crossOriginErr.error.code).toBe('FORBIDDEN');
    expect(crossOriginErr.error.category).toBe('auth');

    // Sec-Fetch-Site: cross-site is rejected with 403 FORBIDDEN.
    const crossSiteLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ password: 'csrf-guard-password-1!' }),
    });
    expect(crossSiteLogin.status).toBe(403);

    // Same-origin browser request succeeds cleanly.
    const sameOriginLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        origin: url,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ password: 'csrf-guard-password-1!' }),
    });
    expect(sameOriginLogin.status).toBe(200);
    const cookie = extractSessionCookie(sameOriginLogin);
    expect(cookie.rawHeader).not.toContain('Secure');

    // Cross-site logout or AI toggle using valid cookie is blocked by CSRF guard.
    const crossLogout = await fetch(`${url}${API_ROUTES.authLogout}`, {
      method: 'POST',
      headers: {
        cookie: cookie.cookiePair,
        origin: 'https://evil.example.com',
      },
    });
    expect(crossLogout.status).toBe(403);

    const crossToggle = await fetch(`${url}${API_ROUTES.settingsAiEnabled}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        cookie: cookie.cookiePair,
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ aiEnabled: false }),
    });
    expect(crossToggle.status).toBe(403);

    // RFC 7239 Forwarded: proto=https sets Secure cookie (including quoted uppercase, multi-hop & matching reverse-proxy Origin).
    const forwardedHttps = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        forwarded:
          'for=203.0.113.10;PROTO="HTTPS";host=reader.example.com, for=198.51.100.2;proto=http',
        origin: 'https://reader.example.com',
      },
      body: JSON.stringify({ password: 'csrf-guard-password-1!' }),
    });
    expect(forwardedHttps.status).toBe(200);
    expect(extractSessionCookie(forwardedHttps).rawHeader).toContain('Secure');

    // Null Origin is rejected with 403 FORBIDDEN.
    const nullOriginLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'null',
      },
      body: JSON.stringify({ password: 'csrf-guard-password-1!' }),
    });
    expect(nullOriginLogin.status).toBe(403);

    // Cross-site Referer fallback (when Origin is absent) is rejected with 403 FORBIDDEN.
    const crossRefererLogout = await fetch(`${url}${API_ROUTES.authLogout}`, {
      method: 'POST',
      headers: {
        cookie: cookie.cookiePair,
        referer: 'https://evil.example.com/attack.html',
      },
    });
    expect(crossRefererLogout.status).toBe(403);

    // Same-origin Referer (when Origin is absent) succeeds cleanly.
    const sameOriginRefererToggle = await fetch(
      `${url}${API_ROUTES.settingsAiEnabled}`,
      {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          cookie: cookie.cookiePair,
          referer: `${url}/#/settings/access`,
        },
        body: JSON.stringify({ aiEnabled: true }),
      },
    );
    expect(sameOriginRefererToggle.status).toBe(200);

    // RFC 7239 Forwarded: proto=http (client-facing hop) does NOT set Secure.
    const forwardedHttp = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        forwarded: 'for=203.0.113.10;proto=http, for=198.51.100.2;proto=https',
      },
      body: JSON.stringify({ password: 'csrf-guard-password-1!' }),
    });
    expect(forwardedHttp.status).toBe(200);
    expect(extractSessionCookie(forwardedHttp).rawHeader).not.toContain(
      'Secure',
    );
  });
});
