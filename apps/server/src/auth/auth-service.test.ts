import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createManualClock } from '@qiandu/shared';
import { openDatabase, type QianduDatabase } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { AuthServiceError, createAuthService } from './auth-service.ts';
import { hashPassword } from './password.ts';

const tempDirs: string[] = [];
const openDbs: QianduDatabase[] = [];

function setupAuthDb(authMode: 'password' | 'none' = 'password') {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-auth-svc-'));
  tempDirs.push(dir);
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-14T08:00:00.000Z');
  const handle = openDatabase({ dataDir, clock });
  openDbs.push(handle);
  const auth = createAuthService({
    db: handle.db,
    clock,
    authMode,
  });
  return { db: handle.db, clock, auth };
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('AuthService concurrency, race safety, and mode guards', () => {
  it('atomically accumulates 5 concurrent failed logins into a 15-minute lockout', async () => {
    const { auth } = setupAuthDb('password');
    await auth.setupOwner({ password: 'correct-password-1!' });

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, idx) =>
        auth.login({ password: `concurrent-wrong-${idx}` }),
      ),
    );
    for (const result of results) {
      expect(result.status).toBe('rejected');
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(
        AuthServiceError,
      );
      expect(
        ((result as PromiseRejectedResult).reason as AuthServiceError)
          .statusCode,
      ).toBe(401);
    }

    // 6th attempt must immediately be locked out (429 RATE_LIMITED).
    await expect(
      auth.login({ password: 'correct-password-1!' }),
    ).rejects.toMatchObject({
      statusCode: 429,
      code: 'RATE_LIMITED',
      retryAfterSeconds: 900,
    });
  });

  it('rejects an in-flight login whose password was rotated while Argon2 verification was running', async () => {
    const { db, auth } = setupAuthDb('password');
    await auth.setupOwner({ password: 'old-password-1!' });
    const rotatedHash = await hashPassword('new-password-2!');

    // Kick off login with old password (yields while libuv runs Argon2id).
    const inflightLogin = auth.login({ password: 'old-password-1!' });

    // Synchronously commit a password rotation (as resetPasswordWithToken/changePassword would)
    // and revoke prior sessions before inflightLogin resumes.
    db.prepare(
      'UPDATE owner_credential SET password_hash = ?, updated_at = ? WHERE id = 1',
    ).run(rotatedHash, '2026-12-14T08:00:01.000Z');
    db.prepare(
      'UPDATE auth_sessions SET revoked_at = ? WHERE revoked_at IS NULL',
    ).run('2026-12-14T08:00:01.000Z');

    await expect(inflightLogin).rejects.toMatchObject({
      statusCode: 401,
      code: 'UNAUTHORIZED',
    });

    // No stale session may have been created.
    expect(auth.listSessions(null)).toHaveLength(0);
  });

  it('rejects an in-flight changePassword whose password was rotated concurrently', async () => {
    const { db, auth } = setupAuthDb('password');
    const session = await auth.setupOwner({ password: 'old-password-1!' });
    const rotatedHash = await hashPassword('reset-password-2!');

    const inflightChange = auth.changePassword({
      currentPassword: 'old-password-1!',
      newPassword: 'stale-change-password-3!',
      currentSessionId: session.sessionId,
    });

    // Password rotated concurrently before changePassword commits.
    db.prepare(
      'UPDATE owner_credential SET password_hash = ?, updated_at = ? WHERE id = 1',
    ).run(rotatedHash, '2026-12-14T08:00:02.000Z');

    await expect(inflightChange).rejects.toMatchObject({
      statusCode: 401,
      code: 'UNAUTHORIZED',
    });

    // The concurrent rotation must remain intact.
    await expect(
      auth.login({ password: 'reset-password-2!' }),
    ).resolves.toMatchObject({ username: 'owner' });
    await expect(
      auth.login({ password: 'stale-change-password-3!' }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  it('rejects createPasswordResetToken and resetPasswordWithToken when AUTH_MODE=none', async () => {
    const { auth } = setupAuthDb('none');

    expect(() => auth.createPasswordResetToken()).toThrow(AuthServiceError);
    try {
      auth.createPasswordResetToken();
    } catch (error) {
      expect((error as AuthServiceError).statusCode).toBe(403);
      expect((error as AuthServiceError).code).toBe('FORBIDDEN');
    }

    await expect(
      auth.resetPasswordWithToken({
        token: 'any-token',
        newPassword: 'new-password-1!',
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'FORBIDDEN',
    });
  });
});
