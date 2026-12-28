import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireHostVerifyLock,
  formatGitHubErrorAnnotation,
  VerifyCommandError,
} from './lib/verify-helpers.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempGitRepo(): { root: string; lockPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-verify-helpers-'));
  tempDirs.push(root);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  const init = spawnSync('git', ['init', '--quiet'], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
  expect(init.status, init.stderr).toBe(0);
  return { root, lockPath: join(root, '.git', 'qiandu-verify-host.lock') };
}

describe('acquireHostVerifyLock', () => {
  it('creates a lock file with metadata and removes it on release', async () => {
    const { root, lockPath } = createTempGitRepo();
    const handle = await acquireHostVerifyLock({ root, mode: 'core' });

    expect(existsSync(lockPath)).toBe(true);
    const payload = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      pid: number;
      mode: string;
      root: string;
      acquiredAt: string;
    };
    expect(payload.pid).toBe(process.pid);
    expect(payload.mode).toBe('core');
    expect(payload.root).toBe(root);
    expect(Number.isNaN(Date.parse(payload.acquiredAt))).toBe(false);

    handle.release();
    expect(existsSync(lockPath)).toBe(false);
    // Double release is a safe no-op.
    handle.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('reclaims a stale lock left by a dead PID', async () => {
    const { root, lockPath } = createTempGitRepo();
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999,
        mode: 'full',
        root: '/nonexistent-sibling',
        acquiredAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    const logs: string[] = [];
    const handle = await acquireHostVerifyLock({
      root,
      mode: 'fast',
      log: (msg) => logs.push(msg),
    });

    try {
      expect(logs.some((msg) => msg.includes('Reclaiming stale'))).toBe(true);
      const payload = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        pid: number;
        mode: string;
      };
      expect(payload.pid).toBe(process.pid);
      expect(payload.mode).toBe('fast');
    } finally {
      handle.release();
    }
    expect(existsSync(lockPath)).toBe(false);
  });

  it('reclaims a corrupt lock after waiting briefly once', async () => {
    const { root, lockPath } = createTempGitRepo();
    writeFileSync(lockPath, '{not-json');
    const logs: string[] = [];
    const handle = await acquireHostVerifyLock({
      root,
      mode: 'core',
      pollMs: 20,
      log: (msg) => logs.push(msg),
    });

    try {
      expect(logs.some((msg) => msg.includes('corrupt/unreadable'))).toBe(true);
      const payload = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        pid: number;
      };
      expect(payload.pid).toBe(process.pid);
    } finally {
      handle.release();
    }
  });

  it('waits for a live PID to release the lock and then acquires it', async () => {
    const { root, lockPath } = createTempGitRepo();
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        mode: 'full',
        root: '/sibling-worktree',
        acquiredAt: new Date().toISOString(),
      }),
    );
    const logs: string[] = [];
    const releaseTimer = setTimeout(() => {
      rmSync(lockPath, { force: true });
    }, 80);

    try {
      const handle = await acquireHostVerifyLock({
        root,
        mode: 'core',
        pollMs: 20,
        timeoutMs: 5_000,
        log: (msg) => logs.push(msg),
      });
      try {
        expect(
          logs.filter((msg) => msg.includes('Waiting for sibling worktree')),
        ).toHaveLength(1);
        const payload = JSON.parse(readFileSync(lockPath, 'utf8')) as {
          pid: number;
          mode: string;
        };
        expect(payload.pid).toBe(process.pid);
        expect(payload.mode).toBe('core');
      } finally {
        handle.release();
      }
    } finally {
      clearTimeout(releaseTimer);
    }
  });

  it('cancels waiting cleanly when AbortSignal fires without deleting the live lock', async () => {
    const { root, lockPath } = createTempGitRepo();
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        mode: 'worker',
        root: '/sibling-worktree',
        acquiredAt: new Date().toISOString(),
      }),
    );
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 50);

    try {
      await expect(
        acquireHostVerifyLock({
          root,
          mode: 'core',
          pollMs: 25,
          timeoutMs: 10_000,
          signal: controller.signal,
          log: () => {},
        }),
      ).rejects.toThrow(/aborted/i);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      clearTimeout(abortTimer);
    }
  });
});

describe('formatGitHubErrorAnnotation', () => {
  it('strips ANSI escapes, escapes %, CR, and LF, and keeps the last meaningful lines', () => {
    const lines = [
      '\u001b[31mFAIL\u001b[0m first error line',
      '',
      '  second line with 100% value\r',
      '   ',
      'final summary line',
    ];
    const error = new VerifyCommandError(
      'pnpm failed (1)',
      lines.join('\n') + '\n',
    );
    const annotation = formatGitHubErrorAnnotation('core', error);

    expect(annotation).toBe(
      '::error title=verify (core)::pnpm failed (1)%0AFAIL first error line%0A  second line with 100%25 value%0Afinal summary line',
    );
  });

  it('extracts at most the last 20 meaningful lines and caps message length around 1500 chars', () => {
    const output = Array.from(
      { length: 40 },
      (_, i) => `line-${i + 1}: ${'x'.repeat(120)}`,
    ).join('\n');
    const error = new VerifyCommandError('vitest failed (1)', output);
    const annotation = formatGitHubErrorAnnotation('full', error);

    expect(annotation.startsWith('::error title=verify (full)::')).toBe(true);
    const escapedBody = annotation.slice(
      '::error title=verify (full)::'.length,
    );
    const decoded = escapedBody
      .replaceAll('%0A', '\n')
      .replaceAll('%0D', '\r')
      .replaceAll('%25', '%');
    expect(decoded.length).toBeLessThanOrEqual(1500);
    expect(decoded).toContain('vitest failed (1)');
    expect(decoded).toContain('line-40:');
    expect(decoded).not.toContain('line-1:');
  });

  it('handles plain Error instances with ANSI and escaping', () => {
    const annotation = formatGitHubErrorAnnotation(
      'fast',
      new Error('\u001b[33m50% bad\u001b[0m\r\nsecond'),
    );
    expect(annotation).toBe('::error title=verify (fast)::50%25 bad%0Asecond');
  });
});
