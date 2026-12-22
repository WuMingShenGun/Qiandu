import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  createManualClock,
  type ApiErrorBody,
  type AuthActionResponse,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from '../http/server.ts';
import { runResetPasswordTokenCli } from './reset-password.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getCookiePair(res: Response): string {
  const header = res.headers.get('set-cookie');
  expect(header).toBeTruthy();
  const match = /qiandu_session=([^;]+)/.exec(header!);
  expect(match).toBeTruthy();
  return `qiandu_session=${match![1]!}`;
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

describe('server-side CLI 15-minute password reset token', () => {
  it('generates a hashed one-time reset token via CLI, clears lockout, rejects reuse/expiry, and revokes ALL sessions', async () => {
    const dataDir = makeTempDir('qiandu-cli-reset-data-');
    const webDistDir = makeTempDir('qiandu-cli-reset-web-');
    const clock = createManualClock('2026-12-14T10:00:00.000Z');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerUsername: 'owner',
      ownerPassword: 'initial-password-1!',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    // Create two independent active sessions on two devices.
    const loginA = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        password: 'initial-password-1!',
        deviceLabel: 'Laptop',
      }),
    });
    expect(loginA.status).toBe(200);
    const cookieA = getCookiePair(loginA);

    const loginB = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        password: 'initial-password-1!',
        deviceLabel: 'Tablet',
      }),
    });
    expect(loginB.status).toBe(200);
    const cookieB = getCookiePair(loginB);

    // Trigger 5 consecutive failed logins to lock out the account.
    for (let i = 0; i < 5; i += 1) {
      const bad = await fetch(`${url}${API_ROUTES.authLogin}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: `wrong-attempt-${i}` }),
      });
      expect(bad.status).toBe(401);
    }

    const lockedLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'initial-password-1!' }),
    });
    expect(lockedLogin.status).toBe(429);

    // Issue token #1 via CLI and let it expire after 15 minutes.
    const cliLines1: string[] = [];
    const expiredResult = runResetPasswordTokenCli({
      env: { QIANDU_DATA_DIR: dataDir },
      clock,
      stdout: (line) => cliLines1.push(line),
    });
    expect(cliLines1.join('\n')).toContain(expiredResult.token);

    // Verify token is stored hashed in SQLite, never plaintext.
    const storedTokenRow = server
      .getDatabase()!
      .db.prepare('SELECT token_hash FROM password_reset_tokens')
      .get() as { token_hash: string } | undefined;
    expect(storedTokenRow).toBeDefined();
    expect(storedTokenRow!.token_hash).not.toBe(expiredResult.token);
    expect(storedTokenRow!.token_hash).toMatch(/^[0-9a-f]{64}$/);

    // Advance 15 minutes -> token #1 expires and is rejected.
    clock.advanceBy(15 * 60 * 1000);
    const expiredReset = await fetch(`${url}${API_ROUTES.authResetPassword}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: expiredResult.token,
        newPassword: 'fresh-password-2!',
      }),
    });
    expect(expiredReset.status).toBe(401);
    const expiredErr = (await expiredReset.json()) as ApiErrorBody;
    expect(expiredErr.error.code).toBe('UNAUTHORIZED');
    expect(expiredErr.error.category).toBe('auth');

    // Trigger lockout again, then issue fresh token #2 via CLI and reset within 15 minutes.
    for (let i = 0; i < 5; i += 1) {
      await fetch(`${url}${API_ROUTES.authLogin}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: `wrong-again-${i}` }),
      });
    }
    const stillLocked = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'initial-password-1!' }),
    });
    expect(stillLocked.status).toBe(429);

    const cliLines2: string[] = [];
    const activeResult = runResetPasswordTokenCli({
      env: { QIANDU_DATA_DIR: dataDir },
      clock,
      stdout: (line) => cliLines2.push(line),
    });
    expect(cliLines2.join('\n')).toContain(activeResult.token);

    // Valid reset succeeds within 15 minutes.
    clock.advanceBy(5 * 60 * 1000);
    const resetRes = await fetch(`${url}${API_ROUTES.authResetPassword}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({
        token: activeResult.token,
        newPassword: 'recovered-password-3!',
      }),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as AuthActionResponse;
    expect(resetBody).toEqual({
      ok: true,
      authenticated: false,
      revokedSessionCount: 2,
    });

    // Reusing the same token immediately fails.
    const reuseRes = await fetch(`${url}${API_ROUTES.authResetPassword}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: activeResult.token,
        newPassword: 'another-password-4!',
      }),
    });
    expect(reuseRes.status).toBe(401);

    // ALL prior sessions across all devices are immediately revoked.
    expect(
      (
        await fetch(`${url}${API_ROUTES.authSessions}`, {
          headers: { cookie: cookieA },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${url}${API_ROUTES.authSessions}`, {
          headers: { cookie: cookieB },
        })
      ).status,
    ).toBe(401);

    // Old password fails; new password succeeds immediately (lockout cleared!).
    const oldLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'initial-password-1!' }),
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await fetch(`${url}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'recovered-password-3!' }),
    });
    expect(newLogin.status).toBe(200);
  });

  it('honors QIANDU_APP_ROOT when resolving the default app root', () => {
    const appRoot = makeTempDir('qiandu-cli-app-root-');
    const issued = runResetPasswordTokenCli({
      env: { QIANDU_APP_ROOT: ` ${appRoot} ` },
      clock: createManualClock('2026-12-14T11:00:00.000Z'),
      stdout: () => {},
    });
    expect(issued.token).toBeTruthy();
    expect(existsSync(join(appRoot, 'data', 'db', 'qiandu.sqlite'))).toBe(true);
  });

  it('rejects CLI token issuance and HTTP reset-password when AUTH_MODE=none', async () => {
    const dataDir = makeTempDir('qiandu-cli-none-data-');
    const webDistDir = makeTempDir('qiandu-cli-none-web-');
    const clock = createManualClock('2026-12-14T10:30:00.000Z');

    expect(() =>
      runResetPasswordTokenCli({
        env: { QIANDU_DATA_DIR: dataDir, QIANDU_AUTH_MODE: 'none' },
        clock,
        stdout: () => {},
      }),
    ).toThrow(/AUTH_MODE=none/);

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    const resetRes = await fetch(`${url}${API_ROUTES.authResetPassword}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: 'some-token',
        newPassword: 'new-password-1!',
      }),
    });
    expect(resetRes.status).toBe(403);
    const errBody = (await resetRes.json()) as ApiErrorBody;
    expect(errBody.error.code).toBe('FORBIDDEN');
    expect(errBody.error.category).toBe('auth');
  });
});
