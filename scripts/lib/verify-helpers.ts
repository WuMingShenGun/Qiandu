import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { stripQianduEnv } from './child-env.ts';

const DEFAULT_HOST_LOCK_POLL_MS = 500;
const DEFAULT_HOST_LOCK_TIMEOUT_MS = 20 * 60_000;
const MAX_ANNOTATION_MESSAGE_CHARS = 1500;
const MAX_ANNOTATION_TAIL_LINES = 20;

interface HostLockPayload {
  readonly pid: number;
  readonly mode: string;
  readonly root: string;
  readonly acquiredAt: string;
}

interface HostVerifyLockOptions {
  readonly root: string;
  readonly mode: string;
  readonly signal?: AbortSignal;
  readonly pollMs?: number;
  readonly timeoutMs?: number;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function resolveGitCommonDir(root: string): string | undefined {
  const result = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: root,
    encoding: 'utf8',
    env: stripQianduEnv(),
  });
  if (result.error || result.status !== 0) return undefined;
  const common = result.stdout.trim();
  return common ? resolve(root, common) : undefined;
}

function readLockPayload(lockPath: string): HostLockPayload | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, 'utf8'));
    if (
      !isRecord(parsed) ||
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      typeof parsed.mode !== 'string' ||
      typeof parsed.root !== 'string' ||
      typeof parsed.acquiredAt !== 'string'
    ) {
      return undefined;
    }
    return {
      pid: parsed.pid,
      mode: parsed.mode,
      root: parsed.root,
      acquiredAt: parsed.acquiredAt,
    };
  } catch {
    return undefined;
  }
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

function createReleaseHandle(lockPath: string): HostVerifyLockHandle {
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      const current = readLockPayload(lockPath);
      if (!current || current.pid === process.pid) {
        rmSync(lockPath, { force: true });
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
    log = (message: string) => console.info(message),
  } = options;
  const commonDir = resolveGitCommonDir(root);
  if (!commonDir) {
    return { release() {} };
  }
  const lockPath = resolve(commonDir, 'qiandu-verify-host.lock');
  const deadline = Date.now() + timeoutMs;
  let loggedWait = false;
  let sawCorruptOnce = false;

  while (true) {
    if (signal?.aborted) {
      throw new Error(
        'Verification aborted while waiting for cross-worktree lock.',
      );
    }
    const payload: HostLockPayload = {
      pid: process.pid,
      mode,
      root,
      acquiredAt: new Date().toISOString(),
    };
    try {
      writeFileSync(lockPath, JSON.stringify(payload), { flag: 'wx' });
      return createReleaseHandle(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const existing = readLockPayload(lockPath);
    if (!existing) {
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
      log(
        `[verify] Reclaiming stale cross-worktree lock (corrupt/unreadable): ${lockPath}`,
      );
      rmSync(lockPath, { force: true });
      sawCorruptOnce = false;
      continue;
    }

    if (!isProcessAlive(existing.pid)) {
      log(
        `[verify] Reclaiming stale cross-worktree lock (dead PID ${existing.pid}, mode=${existing.mode}): ${lockPath}`,
      );
      rmSync(lockPath, { force: true });
      sawCorruptOnce = false;
      continue;
    }

    sawCorruptOnce = false;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for cross-worktree lock ${lockPath} (held by PID ${existing.pid}, mode=${existing.mode}).`,
      );
    }
    if (!loggedWait) {
      loggedWait = true;
      log(
        `[verify] Waiting for sibling worktree verification (PID ${existing.pid}, mode=${existing.mode})`,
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
    if (!tail) {
      message = header;
    } else {
      const combined = `${header}\n${tail}`;
      if (combined.length <= MAX_ANNOTATION_MESSAGE_CHARS) {
        message = combined;
      } else {
        const budget = MAX_ANNOTATION_MESSAGE_CHARS - header.length - 4;
        message =
          budget > 0
            ? `${header}\n...${tail.slice(-budget)}`
            : header.slice(0, MAX_ANNOTATION_MESSAGE_CHARS);
      }
    }
  } else {
    const raw = error instanceof Error ? error.message : String(error);
    const tail = lastMeaningfulLines(raw);
    message =
      tail.length <= MAX_ANNOTATION_MESSAGE_CHARS
        ? tail
        : '...' + tail.slice(-(MAX_ANNOTATION_MESSAGE_CHARS - 3));
  }
  const safeMode = escapeGitHubAnnotationData(mode);
  return `::error title=verify (${safeMode})::${escapeGitHubAnnotationData(message)}`;
}
