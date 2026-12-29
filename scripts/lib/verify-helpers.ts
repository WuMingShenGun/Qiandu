import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  linkSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { stripQianduEnv } from './child-env.ts';

const DEFAULT_HOST_LOCK_POLL_MS = 500;
export const DEFAULT_HOST_LOCK_TIMEOUT_MS = 40 * 60_000;
const DEFAULT_HOST_LOCK_HEARTBEAT_MS = 15_000;
const DEFAULT_HOST_LOCK_WAIT_LOG_INTERVAL_MS = 30_000;
const RECLAIM_MUTEX_STALE_MS = 5_000;
const MAX_ANNOTATION_MESSAGE_CHARS = 1500;
const MAX_ANNOTATION_TAIL_LINES = 20;

interface HostLockPayload {
  readonly pid: number;
  readonly token: string;
  readonly mode: string;
  readonly root: string;
  readonly acquiredAt: string;
  readonly updatedAt?: string;
}

type LockReadState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'corrupt' }
  | { readonly kind: 'ok'; readonly payload: HostLockPayload };

interface HostVerifyLockOptions {
  readonly root: string;
  readonly mode: string;
  readonly signal?: AbortSignal;
  readonly pollMs?: number;
  readonly timeoutMs?: number;
  readonly heartbeatMs?: number;
  readonly waitLogIntervalMs?: number;
  readonly log?: (message: string) => void;
}

export interface HostVerifyLockHandle {
  release(): void;
}

export class VerifyCommandError extends Error {
  readonly capturedOutput: string;

  constructor(message: string, capturedOutput: string) {
    super(message);
    this.name = 'VerifyCommandError';
    this.capturedOutput = capturedOutput;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ESRCH';
  }
}

export function resolveGitCommonDir(root: string): string | undefined {
  const result = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: root,
    encoding: 'utf8',
    env: stripQianduEnv(),
  });
  if (result.error || result.status !== 0) return undefined;
  const common = result.stdout.trim();
  return common ? resolve(root, common) : undefined;
}

function readLockState(lockPath: string): LockReadState {
  let raw: string;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { kind: 'missing' };
    }
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
      return { kind: 'busy' };
    }
    return { kind: 'corrupt' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      typeof parsed.token !== 'string' ||
      parsed.token.length === 0 ||
      typeof parsed.mode !== 'string' ||
      typeof parsed.root !== 'string' ||
      typeof parsed.acquiredAt !== 'string' ||
      (parsed.updatedAt !== undefined && typeof parsed.updatedAt !== 'string')
    ) {
      return { kind: 'corrupt' };
    }
    return {
      kind: 'ok',
      payload: {
        pid: parsed.pid,
        token: parsed.token,
        mode: parsed.mode,
        root: parsed.root,
        acquiredAt: parsed.acquiredAt,
        ...(parsed.updatedAt !== undefined
          ? { updatedAt: parsed.updatedAt }
          : {}),
      },
    };
  } catch {
    return { kind: 'corrupt' };
  }
}

function tryAcquireReclaimMutex(reclaimPath: string): boolean {
  try {
    writeFileSync(reclaimPath, `${process.pid}\n`, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      return false;
    }
  }
  try {
    const stats = statSync(reclaimPath);
    if (Date.now() - stats.mtimeMs > RECLAIM_MUTEX_STALE_MS) {
      rmSync(reclaimPath, { force: true });
      writeFileSync(reclaimPath, `${process.pid}\n`, { flag: 'wx' });
      return true;
    }
  } catch {
    // Another waiter may have created or removed the reclaim mutex concurrently.
  }
  return false;
}

function withReclaimMutex(reclaimPath: string, action: () => void): boolean {
  if (!tryAcquireReclaimMutex(reclaimPath)) {
    return false;
  }
  try {
    action();
  } finally {
    try {
      rmSync(reclaimPath, { force: true });
    } catch {
      // Ignore best-effort reclaim mutex cleanup failure.
    }
  }
  return true;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolveSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m${seconds}s`;
}

function createReleaseHandle(
  lockPath: string,
  token: string,
  heartbeatMs: number,
): HostVerifyLockHandle {
  let released = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stopHeartbeat = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  if (heartbeatMs > 0) {
    timer = setInterval(() => {
      if (released) {
        stopHeartbeat();
        return;
      }
      const state = readLockState(lockPath);
      if (state.kind === 'busy') {
        return;
      }
      if (
        state.kind !== 'ok' ||
        state.payload.pid !== process.pid ||
        state.payload.token !== token
      ) {
        stopHeartbeat();
        return;
      }
      const nextPayload: HostLockPayload = {
        ...state.payload,
        updatedAt: new Date().toISOString(),
      };
      const tmpPath = `${lockPath}.${process.pid}.${token}.hb.tmp`;
      try {
        writeFileSync(tmpPath, JSON.stringify(nextPayload));
        renameSync(tmpPath, lockPath);
      } catch {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // Ignore best-effort heartbeat temp cleanup failure.
        }
      }
    }, heartbeatMs);
    timer.unref();
  }

  return {
    release() {
      if (released) return;
      released = true;
      stopHeartbeat();
      try {
        const state = readLockState(lockPath);
        if (
          state.kind === 'ok' &&
          state.payload.pid === process.pid &&
          state.payload.token === token
        ) {
          rmSync(lockPath, { force: true });
        }
      } catch {
        // Best-effort unlock: never mask a verification error on cleanup.
      }
    },
  };
}

export async function acquireHostVerifyLock(
  options: HostVerifyLockOptions,
): Promise<HostVerifyLockHandle> {
  const {
    root,
    mode,
    signal,
    pollMs = DEFAULT_HOST_LOCK_POLL_MS,
    timeoutMs = DEFAULT_HOST_LOCK_TIMEOUT_MS,
    heartbeatMs = DEFAULT_HOST_LOCK_HEARTBEAT_MS,
    waitLogIntervalMs = DEFAULT_HOST_LOCK_WAIT_LOG_INTERVAL_MS,
    log = (message: string) => console.info(message),
  } = options;
  const commonDir = resolveGitCommonDir(root);
  if (!commonDir) {
    return { release() {} };
  }
  const lockPath = resolve(commonDir, 'qiandu-verify-host.lock');
  const reclaimPath = `${lockPath}.reclaim`;
  const waitStartedAt = Date.now();
  const deadline = waitStartedAt + timeoutMs;
  let loggedWait = false;
  let lastWaitLogAt = 0;
  let sawCorruptOnce = false;

  while (true) {
    if (signal?.aborted) {
      throw new Error(
        'Verification aborted while waiting for cross-worktree lock.',
      );
    }
    const token = randomUUID();
    const nowIso = new Date().toISOString();
    const payload: HostLockPayload = {
      pid: process.pid,
      token,
      mode,
      root,
      acquiredAt: nowIso,
      updatedAt: nowIso,
    };
    const tmpPath = `${lockPath}.${process.pid}.${token}.tmp`;
    let acquired = false;
    try {
      writeFileSync(tmpPath, JSON.stringify(payload));
      linkSync(tmpPath, lockPath);
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore temp cleanup failure on Windows or already-removed file.
      }
    }
    if (acquired) {
      return createReleaseHandle(lockPath, token, heartbeatMs);
    }

    const state = readLockState(lockPath);
    if (state.kind === 'missing') {
      sawCorruptOnce = false;
      continue;
    }

    if (state.kind === 'busy') {
      sawCorruptOnce = false;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for cross-worktree lock ${lockPath} (temporarily busy/inaccessible).`,
        );
      }
      const ok = await sleepAbortable(
        Math.min(pollMs, 50, remainingMs),
        signal,
      );
      if (!ok) {
        throw new Error(
          'Verification aborted while waiting for cross-worktree lock.',
        );
      }
      continue;
    }

    if (state.kind === 'corrupt') {
      if (!sawCorruptOnce) {
        sawCorruptOnce = true;
        const ok = await sleepAbortable(Math.min(pollMs, 50), signal);
        if (!ok) {
          throw new Error(
            'Verification aborted while waiting for cross-worktree lock.',
          );
        }
        continue;
      }
      const reclaimed = withReclaimMutex(reclaimPath, () => {
        const recheck = readLockState(lockPath);
        if (recheck.kind === 'corrupt') {
          log(
            `[verify] Reclaiming stale cross-worktree lock (corrupt/unreadable): ${lockPath}`,
          );
          try {
            rmSync(lockPath, { force: true });
          } catch {
            // Retry on next poll if Windows temporarily denies unlink.
          }
        }
      });
      if (reclaimed) {
        sawCorruptOnce = false;
        continue;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for cross-worktree lock ${lockPath} (corrupt/unreadable).`,
        );
      }
      const ok = await sleepAbortable(
        Math.min(pollMs, 25, remainingMs),
        signal,
      );
      if (!ok) {
        throw new Error(
          'Verification aborted while waiting for cross-worktree lock.',
        );
      }
      continue;
    }

    const existing = state.payload;
    if (!isProcessAlive(existing.pid)) {
      const reclaimed = withReclaimMutex(reclaimPath, () => {
        const recheck = readLockState(lockPath);
        if (
          recheck.kind === 'ok' &&
          recheck.payload.pid === existing.pid &&
          recheck.payload.token === existing.token &&
          !isProcessAlive(recheck.payload.pid)
        ) {
          log(
            `[verify] Reclaiming stale cross-worktree lock (dead PID ${recheck.payload.pid}, mode=${recheck.payload.mode}): ${lockPath}`,
          );
          try {
            rmSync(lockPath, { force: true });
          } catch {
            // Retry on next poll if Windows temporarily denies unlink.
          }
        }
      });
      sawCorruptOnce = false;
      if (reclaimed) {
        continue;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for cross-worktree lock ${lockPath} (stale PID ${existing.pid}, mode=${existing.mode}).`,
        );
      }
      const ok = await sleepAbortable(
        Math.min(pollMs, 25, remainingMs),
        signal,
      );
      if (!ok) {
        throw new Error(
          'Verification aborted while waiting for cross-worktree lock.',
        );
      }
      continue;
    }

    sawCorruptOnce = false;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for cross-worktree lock ${lockPath} (held by PID ${existing.pid}, mode=${existing.mode}).`,
      );
    }
    const now = Date.now();
    if (!loggedWait) {
      loggedWait = true;
      lastWaitLogAt = now;
      log(
        `[verify] Waiting for sibling worktree verification (PID ${existing.pid}, mode=${existing.mode})`,
      );
    } else if (
      waitLogIntervalMs > 0 &&
      now - lastWaitLogAt >= waitLogIntervalMs
    ) {
      lastWaitLogAt = now;
      const heartbeatTime = Date.parse(
        existing.updatedAt ?? existing.acquiredAt,
      );
      const heartbeatAge = Number.isNaN(heartbeatTime)
        ? 'unknown'
        : `${Math.max(0, Math.floor((now - heartbeatTime) / 1000))}s`;
      log(
        `[verify] Still waiting for cross-worktree lock held by PID ${existing.pid} (${existing.mode} in ${existing.root}, elapsed ${formatElapsed(now - waitStartedAt)}, last heartbeat ${heartbeatAge} ago); set QIANDU_VERIFY_NO_HOST_LOCK=1 for lightweight targeted checks`,
      );
    }
    const ok = await sleepAbortable(Math.min(pollMs, remainingMs), signal);
    if (!ok) {
      throw new Error(
        'Verification aborted while waiting for cross-worktree lock.',
      );
    }
  }
}

function escapeGitHubAnnotationData(value: string): string {
  return value
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
}

function escapeGitHubAnnotationProperty(value: string): string {
  return escapeGitHubAnnotationData(value)
    .replaceAll(':', '%3A')
    .replaceAll(',', '%2C');
}

function truncateHead(value: string, maxCodePoints: number): string {
  const chars = Array.from(value);
  return chars.length <= maxCodePoints
    ? value
    : chars.slice(0, maxCodePoints).join('');
}

function truncateTail(value: string, maxCodePoints: number): string {
  const chars = Array.from(value);
  return chars.length <= maxCodePoints
    ? value
    : chars.slice(-maxCodePoints).join('');
}

function lastMeaningfulLines(raw: string): string {
  const lines = stripVTControlCharacters(raw)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  return lines.slice(-MAX_ANNOTATION_TAIL_LINES).join('\n');
}

export function formatGitHubErrorAnnotation(
  mode: string,
  error: unknown,
): string {
  let message: string;
  if (error instanceof VerifyCommandError) {
    const header = stripVTControlCharacters(error.message).trim();
    const tail = lastMeaningfulLines(error.capturedOutput);
    if (!header && !tail) {
      message = 'Verification failed';
    } else if (!header) {
      message =
        Array.from(tail).length <= MAX_ANNOTATION_MESSAGE_CHARS
          ? tail
          : '...' + truncateTail(tail, MAX_ANNOTATION_MESSAGE_CHARS - 3);
    } else if (!tail) {
      message = truncateHead(header, MAX_ANNOTATION_MESSAGE_CHARS);
    } else {
      const combined = `${header}\n${tail}`;
      if (Array.from(combined).length <= MAX_ANNOTATION_MESSAGE_CHARS) {
        message = combined;
      } else {
        const budget =
          MAX_ANNOTATION_MESSAGE_CHARS - Array.from(header).length - 4;
        message =
          budget > 0
            ? `${header}\n...${truncateTail(tail, budget)}`
            : truncateHead(header, MAX_ANNOTATION_MESSAGE_CHARS);
      }
    }
  } else {
    const raw = error instanceof Error ? error.message : String(error);
    const tail = lastMeaningfulLines(raw);
    if (!tail) {
      message = 'Verification failed';
    } else {
      message =
        Array.from(tail).length <= MAX_ANNOTATION_MESSAGE_CHARS
          ? tail
          : '...' + truncateTail(tail, MAX_ANNOTATION_MESSAGE_CHARS - 3);
    }
  }
  const safeMode = escapeGitHubAnnotationProperty(mode);
  return `::error title=verify (${safeMode})::${escapeGitHubAnnotationData(message)}`;
}
