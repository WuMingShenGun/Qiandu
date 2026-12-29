import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  PAIRING_SESSION_TTL_MS,
  PAIRING_TLS_MODES,
  PAIRING_TOKEN_TTL_MS,
  type ApiErrorCode,
  type AuthMode,
  type AuthSessionSummary,
  type AuthStatusResponse,
  type Clock,
  type CreatePairTokenResponse,
  type PairingTlsMode,
} from '@qiandu/shared';
import { deriveDeviceLabel } from '../http/cookies.ts';
import {
  hashPassword,
  validatePasswordPolicy,
  verifyPassword,
} from './password.ts';

const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_OWNER_USERNAME = 'owner';
const PAIRING_RATE_LIMIT_MAX_FAILURES = 10;
const PAIRING_RATE_LIMIT_WINDOW_MS = 60 * 1000;

export class AuthServiceError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly lockedUntil?: string;

  constructor(options: {
    readonly statusCode: number;
    readonly code: ApiErrorCode;
    readonly message: string;
    readonly retryable?: boolean;
    readonly retryAfterSeconds?: number;
    readonly lockedUntil?: string;
  }) {
    super(options.message);
    this.name = 'AuthServiceError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.lockedUntil = options.lockedUntil;
  }
}

export interface AuthenticatedSession {
  readonly sessionId: string;
  readonly deviceLabel: string;
  readonly userAgent: string | null;
  readonly ip: string | null;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly expiresAt: string;
}

interface CreatedSession {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly username: string;
  readonly expiresAt: string;
  readonly maxAgeSeconds: number;
}

interface AuthServiceOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly authMode: AuthMode;
  readonly sessionTtlMs?: number;
}

interface OwnerRow {
  readonly id: number;
  readonly username: string;
  readonly password_hash: string;
  readonly failed_attempts: number;
  readonly locked_until_ms: number | null;
}

interface SessionRow {
  readonly id: string;
  readonly device_label: string;
  readonly user_agent: string | null;
  readonly ip: string | null;
  readonly created_at: string;
  readonly last_seen_at: string;
  readonly expires_at: string;
  readonly expires_at_ms: number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK;');
    }
    throw error;
  }
}

function isLocked(owner: OwnerRow, nowMs: number): boolean {
  return owner.locked_until_ms !== null && owner.locked_until_ms > nowMs;
}

function createLockoutError(
  lockedUntilMs: number,
  nowMs: number,
): AuthServiceError {
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((lockedUntilMs - nowMs) / 1000),
  );
  return new AuthServiceError({
    statusCode: 429,
    code: 'RATE_LIMITED',
    message: `Too many failed login attempts. Try again in ${retryAfterSeconds} seconds.`,
    retryable: true,
    retryAfterSeconds,
    lockedUntil: new Date(lockedUntilMs).toISOString(),
  });
}

function normalizeUsername(raw: unknown): string {
  if (typeof raw !== 'string') {
    return DEFAULT_OWNER_USERNAME;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return DEFAULT_OWNER_USERNAME;
  }
  if (trimmed.length > 64) {
    throw new AuthServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Username must be at most 64 characters long.',
    });
  }
  return trimmed;
}

function assertValidPassword(password: unknown): asserts password is string {
  const error = validatePasswordPolicy(password);
  if (error !== null) {
    throw new AuthServiceError({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: error,
    });
  }
}

export function createAuthService(options: AuthServiceOptions) {
  const { db, clock, authMode } = options;
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const PAIRING_RATE_LIMIT_MAX_TRACKED_IPS = 1024;
  const pairingFailuresByIp = new Map<string, number[]>();
  const loopbackPairingTokens = new Map<
    string,
    { readonly expiresAtMs: number }
  >();

  function pruneLoopbackPairingTokens(nowMs: number): void {
    for (const [tokenHash, entry] of loopbackPairingTokens.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        loopbackPairingTokens.delete(tokenHash);
      }
    }
  }

  function getPairingRateLimitKey(ip: string | null | undefined): string {
    return ip && ip.trim().length > 0 ? ip.trim() : '__unknown__';
  }

  function prunePairingFailures(key: string, nowMs: number): number[] {
    const cutoff = nowMs - PAIRING_RATE_LIMIT_WINDOW_MS;
    const existing = pairingFailuresByIp.get(key);
    if (!existing) {
      return [];
    }
    const fresh = existing.filter((ts) => ts > cutoff);
    if (fresh.length === 0) {
      pairingFailuresByIp.delete(key);
    } else {
      pairingFailuresByIp.set(key, fresh);
    }
    return fresh;
  }

  function assertPairingNotRateLimited(
    ip: string | null | undefined,
    nowMs: number,
  ): void {
    const key = getPairingRateLimitKey(ip);
    const failures = prunePairingFailures(key, nowMs);
    if (failures.length >= PAIRING_RATE_LIMIT_MAX_FAILURES) {
      const oldest = failures[0]!;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + PAIRING_RATE_LIMIT_WINDOW_MS - nowMs) / 1000),
      );
      throw new AuthServiceError({
        statusCode: 429,
        code: 'RATE_LIMITED',
        message: `Too many invalid pairing attempts. Try again in ${retryAfterSeconds} seconds.`,
        retryable: true,
        retryAfterSeconds,
      });
    }
  }

  function recordPairingFailure(
    ip: string | null | undefined,
    nowMs: number,
  ): void {
    const key = getPairingRateLimitKey(ip);
    const failures = prunePairingFailures(key, nowMs);
    failures.push(nowMs);
    // Refresh insertion order for LRU-like eviction when map exceeds cap.
    pairingFailuresByIp.delete(key);
    pairingFailuresByIp.set(key, failures);
    if (pairingFailuresByIp.size > PAIRING_RATE_LIMIT_MAX_TRACKED_IPS) {
      const cutoff = nowMs - PAIRING_RATE_LIMIT_WINDOW_MS;
      for (const [trackedKey, timestamps] of pairingFailuresByIp.entries()) {
        if (timestamps.every((ts) => ts <= cutoff)) {
          pairingFailuresByIp.delete(trackedKey);
        }
      }
      while (pairingFailuresByIp.size > PAIRING_RATE_LIMIT_MAX_TRACKED_IPS) {
        const oldestKey = pairingFailuresByIp.keys().next().value;
        if (oldestKey === undefined) break;
        pairingFailuresByIp.delete(oldestKey);
      }
    }
  }

  function getOwnerRow(): OwnerRow | undefined {
    return db
      .prepare(
        'SELECT id, username, password_hash, failed_attempts, locked_until_ms FROM owner_credential WHERE id = 1',
      )
      .get() as OwnerRow | undefined;
  }

  function insertSession(meta: {
    readonly sessionId?: string;
    readonly deviceLabel?: string;
    readonly userAgent?: string | null;
    readonly ip?: string | null;
    readonly username: string;
    readonly ttlMs?: number;
  }): CreatedSession {
    const nowMs = clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const effectiveTtlMs = meta.ttlMs ?? sessionTtlMs;
    const expiresAtMs = nowMs + effectiveTtlMs;
    const expiresAt = new Date(expiresAtMs).toISOString();

    const sessionId = meta.sessionId ?? randomUUID();
    const sessionToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(sessionToken);
    const userAgent = meta.userAgent ? meta.userAgent.slice(0, 256) : null;
    const deviceLabel = deriveDeviceLabel(meta.deviceLabel, userAgent);

    db.prepare(
      `INSERT INTO auth_sessions
        (id, token_hash, device_label, user_agent, ip, created_at, last_seen_at, expires_at, expires_at_ms, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      sessionId,
      tokenHash,
      deviceLabel,
      userAgent,
      meta.ip ?? null,
      nowIso,
      nowIso,
      expiresAt,
      expiresAtMs,
    );

    return {
      sessionId,
      sessionToken,
      username: meta.username,
      expiresAt,
      maxAgeSeconds: Math.floor(effectiveTtlMs / 1000),
    };
  }

  function authenticateSession(
    sessionToken: string | undefined,
    opts?: { readonly touchLastSeen?: boolean },
  ): AuthenticatedSession | null {
    if (!sessionToken) {
      return null;
    }

    const tokenHash = sha256Hex(sessionToken);
    const nowMs = clock.nowMs();
    const row = db
      .prepare(
        `SELECT id, device_label, user_agent, ip, created_at, last_seen_at, expires_at, expires_at_ms
         FROM auth_sessions
         WHERE token_hash = ? AND revoked_at IS NULL AND expires_at_ms > ?`,
      )
      .get(tokenHash, nowMs) as SessionRow | undefined;

    if (!row) {
      return null;
    }

    let lastSeenAt = row.last_seen_at;
    if (opts?.touchLastSeen !== false) {
      lastSeenAt = new Date(nowMs).toISOString();
      db.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?').run(
        lastSeenAt,
        row.id,
      );
    }

    return {
      sessionId: row.id,
      deviceLabel: row.device_label,
      userAgent: row.user_agent,
      ip: row.ip,
      createdAt: row.created_at,
      lastSeenAt,
      expiresAt: row.expires_at,
    };
  }

  async function seedOwnerFromEnvIfEmpty(input: {
    readonly password: string;
    readonly username?: string;
  }): Promise<boolean> {
    if (authMode !== 'password') {
      return false;
    }
    if (getOwnerRow() !== undefined) {
      return false;
    }

    assertValidPassword(input.password);
    const username = normalizeUsername(input.username);
    const passwordHash = await hashPassword(input.password);
    const nowIso = clock.toIsoString();

    return withImmediateTransaction(db, () => {
      if (getOwnerRow() !== undefined) {
        return false;
      }
      db.prepare(
        `INSERT INTO owner_credential
          (id, username, password_hash, failed_attempts, locked_until_ms, created_at, updated_at)
         VALUES (1, ?, ?, 0, NULL, ?, ?)`,
      ).run(username, passwordHash, nowIso, nowIso);
      return true;
    });
  }

  function getStatus(sessionToken: string | undefined): AuthStatusResponse {
    if (authMode === 'none') {
      return {
        authMode: 'none',
        initialized: true,
        authenticated: true,
      };
    }

    const owner = getOwnerRow();
    if (!owner) {
      return {
        authMode: 'password',
        initialized: false,
        authenticated: false,
      };
    }

    const session = authenticateSession(sessionToken, { touchLastSeen: false });
    if (!session) {
      return {
        authMode: 'password',
        initialized: true,
        authenticated: false,
      };
    }

    return {
      authMode: 'password',
      initialized: true,
      authenticated: true,
      username: owner.username,
    };
  }

  async function setupOwner(input: {
    readonly password: unknown;
    readonly username?: unknown;
    readonly deviceLabel?: string;
    readonly userAgent?: string | null;
    readonly ip?: string | null;
  }): Promise<CreatedSession> {
    if (authMode !== 'password') {
      throw new AuthServiceError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Owner setup is disabled when AUTH_MODE=none.',
      });
    }

    if (getOwnerRow() !== undefined) {
      throw new AuthServiceError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Owner credential is already initialized.',
      });
    }

    assertValidPassword(input.password);
    const username = normalizeUsername(input.username);
    const passwordHash = await hashPassword(input.password);
    const nowIso = clock.toIsoString();

    return withImmediateTransaction(db, () => {
      if (getOwnerRow() !== undefined) {
        throw new AuthServiceError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Owner credential is already initialized.',
        });
      }

      db.prepare(
        `INSERT INTO owner_credential
          (id, username, password_hash, failed_attempts, locked_until_ms, created_at, updated_at)
         VALUES (1, ?, ?, 0, NULL, ?, ?)`,
      ).run(username, passwordHash, nowIso, nowIso);

      return insertSession({
        username,
        deviceLabel: input.deviceLabel,
        userAgent: input.userAgent,
        ip: input.ip,
      });
    });
  }

  async function login(input: {
    readonly password: unknown;
    readonly username?: unknown;
    readonly deviceLabel?: string;
    readonly userAgent?: string | null;
    readonly ip?: string | null;
  }): Promise<CreatedSession> {
    if (authMode !== 'password') {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Password login is not required when AUTH_MODE=none.',
      });
    }

    if (typeof input.password !== 'string' || input.password.length === 0) {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Password is required.',
      });
    }

    const owner = getOwnerRow();
    if (!owner) {
      throw new AuthServiceError({
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Owner credential has not been initialized yet.',
      });
    }

    const preVerifyNowMs = clock.nowMs();
    if (isLocked(owner, preVerifyNowMs)) {
      throw createLockoutError(owner.locked_until_ms!, preVerifyNowMs);
    }

    const verifiedHash = owner.password_hash;
    const suppliedUsername =
      typeof input.username === 'string' && input.username.trim().length > 0
        ? input.username.trim()
        : undefined;
    const usernameMatches =
      suppliedUsername === undefined || suppliedUsername === owner.username;
    const passwordMatches = await verifyPassword(input.password, verifiedHash);

    if (!usernameMatches || !passwordMatches) {
      let lockedUntilMsToThrow: number | null = null;
      let lockedNowMs = 0;

      withImmediateTransaction(db, () => {
        const freshOwner = getOwnerRow();
        if (!freshOwner || freshOwner.password_hash !== verifiedHash) {
          return;
        }
        const nowMs = clock.nowMs();
        if (isLocked(freshOwner, nowMs)) {
          lockedUntilMsToThrow = freshOwner.locked_until_ms!;
          lockedNowMs = nowMs;
          return;
        }

        const lockoutExpired =
          freshOwner.locked_until_ms !== null &&
          freshOwner.locked_until_ms <= nowMs;
        const baseFailedAttempts = lockoutExpired
          ? 0
          : freshOwner.failed_attempts;
        const nextFailedAttempts = baseFailedAttempts + 1;
        const lockedUntilMs =
          nextFailedAttempts >= MAX_FAILED_LOGIN_ATTEMPTS
            ? nowMs + LOCKOUT_DURATION_MS
            : null;

        db.prepare(
          `UPDATE owner_credential
           SET failed_attempts = ?, locked_until_ms = ?, updated_at = ?
           WHERE id = 1`,
        ).run(nextFailedAttempts, lockedUntilMs, new Date(nowMs).toISOString());
      });

      if (lockedUntilMsToThrow !== null) {
        throw createLockoutError(lockedUntilMsToThrow, lockedNowMs);
      }

      throw new AuthServiceError({
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Invalid credentials.',
      });
    }

    return withImmediateTransaction(db, () => {
      const freshOwner = getOwnerRow();
      const nowMs = clock.nowMs();
      if (!freshOwner || freshOwner.password_hash !== verifiedHash) {
        throw new AuthServiceError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Invalid credentials.',
        });
      }
      if (isLocked(freshOwner, nowMs)) {
        throw createLockoutError(freshOwner.locked_until_ms!, nowMs);
      }

      db.prepare(
        `UPDATE owner_credential
         SET failed_attempts = 0, locked_until_ms = NULL, updated_at = ?
         WHERE id = 1`,
      ).run(new Date(nowMs).toISOString());

      return insertSession({
        username: freshOwner.username,
        deviceLabel: input.deviceLabel,
        userAgent: input.userAgent,
        ip: input.ip,
      });
    });
  }

  function logout(sessionToken: string | undefined): boolean {
    if (!sessionToken) {
      return false;
    }
    const tokenHash = sha256Hex(sessionToken);
    const result = db
      .prepare(
        'UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      )
      .run(clock.toIsoString(), tokenHash);
    return Number(result.changes) > 0;
  }

  function listSessions(currentSessionId: string | null): AuthSessionSummary[] {
    const nowMs = clock.nowMs();
    const rows = db
      .prepare(
        `SELECT id, device_label, user_agent, ip, created_at, last_seen_at, expires_at, expires_at_ms
         FROM auth_sessions
         WHERE revoked_at IS NULL AND expires_at_ms > ?
         ORDER BY last_seen_at DESC, created_at DESC`,
      )
      .all(nowMs) as unknown as SessionRow[];

    return rows.map((row) => ({
      id: row.id,
      deviceLabel: row.device_label,
      userAgent: row.user_agent,
      ip: row.ip,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      expiresAt: row.expires_at,
      isCurrent: currentSessionId !== null && row.id === currentSessionId,
    }));
  }

  function revokeSession(sessionId: string): boolean {
    const result = db
      .prepare(
        'UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      )
      .run(clock.toIsoString(), sessionId);
    return Number(result.changes) > 0;
  }

  async function changePassword(input: {
    readonly currentPassword: unknown;
    readonly newPassword: unknown;
    readonly currentSessionId: string | null;
    readonly revokeOtherSessions?: boolean;
  }): Promise<{ readonly revokedSessionCount: number }> {
    if (authMode !== 'password') {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Password management is unavailable when AUTH_MODE=none.',
      });
    }

    const owner = getOwnerRow();
    if (!owner) {
      throw new AuthServiceError({
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Owner credential has not been initialized yet.',
      });
    }

    if (
      typeof input.currentPassword !== 'string' ||
      input.currentPassword.length === 0
    ) {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Current password is required.',
      });
    }

    assertValidPassword(input.newPassword);

    const verifiedHash = owner.password_hash;
    const currentMatches = await verifyPassword(
      input.currentPassword,
      verifiedHash,
    );
    if (!currentMatches) {
      throw new AuthServiceError({
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Current password is incorrect.',
      });
    }

    const nextHash = await hashPassword(input.newPassword);

    return withImmediateTransaction(db, () => {
      const freshOwner = getOwnerRow();
      if (!freshOwner || freshOwner.password_hash !== verifiedHash) {
        throw new AuthServiceError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Current password is incorrect.',
        });
      }

      const nowIso = clock.toIsoString();
      db.prepare(
        `UPDATE owner_credential
         SET password_hash = ?, failed_attempts = 0, locked_until_ms = NULL, updated_at = ?
         WHERE id = 1`,
      ).run(nextHash, nowIso);

      let revokedSessionCount = 0;
      if (input.revokeOtherSessions) {
        const res =
          input.currentSessionId !== null
            ? db
                .prepare(
                  'UPDATE auth_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND id <> ?',
                )
                .run(nowIso, input.currentSessionId)
            : db
                .prepare(
                  'UPDATE auth_sessions SET revoked_at = ? WHERE revoked_at IS NULL',
                )
                .run(nowIso);
        revokedSessionCount = Number(res.changes);
      }

      return { revokedSessionCount };
    });
  }

  function createPasswordResetToken(): {
    readonly id: string;
    readonly token: string;
    readonly expiresAt: string;
  } {
    if (authMode !== 'password') {
      throw new AuthServiceError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Password reset tokens are disabled when AUTH_MODE=none.',
      });
    }

    const nowMs = clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + RESET_TOKEN_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();

    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);

    db.prepare(
      `INSERT INTO password_reset_tokens
        (id, token_hash, created_at, expires_at, expires_at_ms, used_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    ).run(id, tokenHash, nowIso, expiresAt, expiresAtMs);

    return { id, token, expiresAt };
  }

  async function resetPasswordWithToken(input: {
    readonly token: unknown;
    readonly newPassword: unknown;
  }): Promise<{ readonly revokedSessionCount: number }> {
    if (authMode !== 'password') {
      throw new AuthServiceError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Password reset is disabled when AUTH_MODE=none.',
      });
    }

    if (typeof input.token !== 'string' || input.token.trim().length === 0) {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Reset token is required.',
      });
    }
    assertValidPassword(input.newPassword);

    const tokenHash = sha256Hex(input.token.trim());
    const precheckNowMs = clock.nowMs();
    const candidate = db
      .prepare(
        `SELECT id FROM password_reset_tokens
         WHERE token_hash = ? AND used_at IS NULL AND expires_at_ms > ?`,
      )
      .get(tokenHash, precheckNowMs);

    if (!candidate) {
      throw new AuthServiceError({
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Password reset token is invalid, expired, or already used.',
      });
    }

    const nextHash = await hashPassword(input.newPassword);

    return withImmediateTransaction(db, () => {
      const nowMs = clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const consumeResult = db
        .prepare(
          `UPDATE password_reset_tokens
           SET used_at = ?
           WHERE token_hash = ? AND used_at IS NULL AND expires_at_ms > ?`,
        )
        .run(nowIso, tokenHash, nowMs);

      if (Number(consumeResult.changes) === 0) {
        throw new AuthServiceError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Password reset token is invalid, expired, or already used.',
        });
      }

      // Invalidate any other outstanding unused reset tokens as well.
      db.prepare(
        'UPDATE password_reset_tokens SET used_at = ? WHERE used_at IS NULL',
      ).run(nowIso);

      const owner = getOwnerRow();
      if (owner) {
        db.prepare(
          `UPDATE owner_credential
           SET password_hash = ?, failed_attempts = 0, locked_until_ms = NULL, updated_at = ?
           WHERE id = 1`,
        ).run(nextHash, nowIso);
      } else {
        db.prepare(
          `INSERT INTO owner_credential
            (id, username, password_hash, failed_attempts, locked_until_ms, created_at, updated_at)
           VALUES (1, ?, ?, 0, NULL, ?, ?)`,
        ).run(DEFAULT_OWNER_USERNAME, nextHash, nowIso, nowIso);
      }

      const revokeResult = db
        .prepare(
          'UPDATE auth_sessions SET revoked_at = ? WHERE revoked_at IS NULL',
        )
        .run(nowIso);

      return { revokedSessionCount: Number(revokeResult.changes) };
    });
  }

  function validatePairingTokenInput(input: {
    readonly targetOrigin: unknown;
    readonly tlsMode: unknown;
  }): { readonly normalizedOrigin: string; readonly tlsMode: PairingTlsMode } {
    if (
      typeof input.tlsMode !== 'string' ||
      !(PAIRING_TLS_MODES as readonly string[]).includes(input.tlsMode)
    ) {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Invalid tlsMode for pairing token.',
      });
    }
    const tlsMode = input.tlsMode as PairingTlsMode;

    if (
      typeof input.targetOrigin !== 'string' ||
      input.targetOrigin.trim().length === 0
    ) {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'targetOrigin is required.',
      });
    }

    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(input.targetOrigin.trim());
    } catch {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'targetOrigin must be a valid http or https URL.',
      });
    }
    if (
      parsedOrigin.protocol !== 'http:' &&
      parsedOrigin.protocol !== 'https:'
    ) {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'targetOrigin must use http or https protocol.',
      });
    }
    if (
      (tlsMode === 'external_https' || tlsMode === 'local_ca_https') &&
      parsedOrigin.protocol !== 'https:'
    ) {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: `tlsMode "${tlsMode}" requires an https targetOrigin.`,
      });
    }
    if (
      tlsMode === 'lan_http_online_only' &&
      parsedOrigin.protocol !== 'http:'
    ) {
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message:
          'tlsMode "lan_http_online_only" requires an http targetOrigin.',
      });
    }

    return { normalizedOrigin: parsedOrigin.origin, tlsMode };
  }

  function createPairingToken(input: {
    readonly targetOrigin: unknown;
    readonly tlsMode: unknown;
  }): CreatePairTokenResponse {
    const { normalizedOrigin, tlsMode } = validatePairingTokenInput(input);
    const nowMs = clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + PAIRING_TOKEN_TTL_MS;
    const pairingId = randomUUID();
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);

    db.prepare(
      `INSERT INTO auth_pairing_tokens
        (id, token_hash, target_origin, tls_mode, created_at, expires_at_ms, consumed_at_ms, consumed_session_id)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(pairingId, tokenHash, normalizedOrigin, tlsMode, nowIso, expiresAtMs);

    return {
      pairingId,
      rawToken,
      pairingUrl: `${normalizedOrigin}/#pair=${rawToken}`,
      tlsMode,
      expiresAtMs,
    };
  }

  function hasOwnerCredential(): boolean {
    return getOwnerRow() !== undefined;
  }

  function createLoopbackPairingToken(): {
    readonly rawToken: string;
    readonly expiresAtMs: number;
  } {
    const nowMs = clock.nowMs();
    pruneLoopbackPairingTokens(nowMs);
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const expiresAtMs = nowMs + PAIRING_TOKEN_TTL_MS;
    loopbackPairingTokens.set(tokenHash, { expiresAtMs });
    return { rawToken, expiresAtMs };
  }

  function consumePairingToken(input: {
    readonly rawToken: unknown;
    readonly deviceLabel?: string;
    readonly userAgent?: string | null;
    readonly ip?: string | null;
    readonly isLoopback?: boolean;
  }): CreatedSession {
    const nowMs = clock.nowMs();
    assertPairingNotRateLimited(input.ip, nowMs);

    if (
      typeof input.rawToken !== 'string' ||
      input.rawToken.trim().length === 0
    ) {
      recordPairingFailure(input.ip, nowMs);
      throw new AuthServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Pairing token is required.',
      });
    }

    const tokenHash = sha256Hex(input.rawToken.trim());
    const loopbackEntry = loopbackPairingTokens.get(tokenHash);
    if (loopbackEntry !== undefined) {
      if (input.isLoopback !== true) {
        recordPairingFailure(input.ip, nowMs);
        throw new AuthServiceError({
          statusCode: 403,
          code: 'FORBIDDEN',
          message:
            'Loopback pairing token can only be consumed from local loopback.',
        });
      }
      // Atomic single-use removal before issuing session.
      loopbackPairingTokens.delete(tokenHash);
      if (loopbackEntry.expiresAtMs <= nowMs) {
        recordPairingFailure(input.ip, nowMs);
        throw new AuthServiceError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Pairing token is invalid, expired, or already used.',
        });
      }
      const owner = getOwnerRow();
      if (authMode === 'password' && !owner) {
        throw new AuthServiceError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Owner credential has not been initialized yet.',
        });
      }
      return insertSession({
        username: owner?.username ?? DEFAULT_OWNER_USERNAME,
        deviceLabel: input.deviceLabel ?? 'Desktop Window',
        userAgent: input.userAgent,
        ip: input.ip,
        ttlMs: PAIRING_SESSION_TTL_MS,
      });
    }
    try {
      return withImmediateTransaction(db, () => {
        const txNowMs = clock.nowMs();
        const owner = getOwnerRow();
        if (authMode === 'password' && !owner) {
          throw new AuthServiceError({
            statusCode: 401,
            code: 'UNAUTHORIZED',
            message: 'Owner credential has not been initialized yet.',
          });
        }

        const sessionId = randomUUID();
        const consumeResult = db
          .prepare(
            `UPDATE auth_pairing_tokens
             SET consumed_at_ms = ?, consumed_session_id = ?
             WHERE token_hash = ? AND consumed_at_ms IS NULL AND expires_at_ms > ?`,
          )
          .run(txNowMs, sessionId, tokenHash, txNowMs);

        if (Number(consumeResult.changes) !== 1) {
          throw new AuthServiceError({
            statusCode: 401,
            code: 'UNAUTHORIZED',
            message: 'Pairing token is invalid, expired, or already used.',
          });
        }

        return insertSession({
          sessionId,
          username: owner?.username ?? DEFAULT_OWNER_USERNAME,
          deviceLabel: input.deviceLabel ?? 'Paired Device',
          userAgent: input.userAgent,
          ip: input.ip,
          ttlMs: PAIRING_SESSION_TTL_MS,
        });
      });
    } catch (error) {
      if (error instanceof AuthServiceError && error.statusCode === 401) {
        recordPairingFailure(input.ip, nowMs);
      }
      throw error;
    }
  }

  return {
    authenticateSession,
    seedOwnerFromEnvIfEmpty,
    getStatus,
    setupOwner,
    login,
    logout,
    listSessions,
    revokeSession,
    changePassword,
    createPasswordResetToken,
    resetPasswordWithToken,
    validatePairingTokenInput,
    createPairingToken,
    hasOwnerCredential,
    createLoopbackPairingToken,
    consumePairingToken,
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
