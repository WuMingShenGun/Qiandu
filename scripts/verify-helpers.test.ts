import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acquireHostVerifyLock,
  DEFAULT_HOST_LOCK_TIMEOUT_MS,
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

function getDeadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''], {
    encoding: 'utf8',
    env: {},
  });
  expect(child.status).toBe(0);
  expect(typeof child.pid).toBe('number');
  return child.pid!;
}

describe('acquireHostVerifyLock', () => {
  it('creates a lock file with metadata and token, and removes it on release', async () => {
    const { root, lockPath } = createTempGitRepo();
    const handle = await acquireHostVerifyLock({ root, mode: 'core' });

    expect(existsSync(lockPath)).toBe(true);
    const payload = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      pid: number;
      token: string;
      mode: string;
      root: string;
      acquiredAt: string;
    };
    expect(payload.pid).toBe(process.pid);
    expect(typeof payload.token).toBe('string');
    expect(payload.token.length).toBeGreaterThan(0);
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
    const deadPid = getDeadPid();
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        token: randomUUID(),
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
        token: string;
        mode: string;
      };
      expect(payload.pid).toBe(process.pid);
      expect(payload.token.length).toBeGreaterThan(0);
      expect(payload.mode).toBe('fast');
    } finally {
      handle.release();
    }
    expect(existsSync(lockPath)).toBe(false);
  });

  it('serializes two concurrent waiters racing to reclaim a dead lock', async () => {
    const { root, lockPath } = createTempGitRepo();
    const deadPid = getDeadPid();
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: deadPid,
        token: randomUUID(),
        mode: 'full',
        root: '/dead-sibling',
        acquiredAt: '2026-01-01T00:00:00.000Z',
      }),
    );

    const events: string[] = [];
    let activeHolders = 0;
    let maxConcurrentHolders = 0;

    const runWaiter = async (name: string) => {
      const handle = await acquireHostVerifyLock({
        root,
        mode: name,
        pollMs: 15,
        timeoutMs: 5_000,
        log: () => {},
      });
      activeHolders += 1;
      maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
      events.push(`acquire:${name}`);
      await new Promise((r) => setTimeout(r, 80));
      events.push(`release:${name}`);
      activeHolders -= 1;
      handle.release();
    };

    await Promise.all([runWaiter('waiter-a'), runWaiter('waiter-b')]);

    expect(maxConcurrentHolders).toBe(1);
    expect(events).toHaveLength(4);
    expect(events[0]?.startsWith('acquire:')).toBe(true);
    const first = events[0]!.slice('acquire:'.length);
    const second = first === 'waiter-a' ? 'waiter-b' : 'waiter-a';
    expect(events).toEqual([
      `acquire:${first}`,
      `release:${first}`,
      `acquire:${second}`,
      `release:${second}`,
    ]);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });

  it('does not reclaim a live lock on transient EBUSY/EPERM/EACCES read errors', async () => {
    const { root, lockPath } = createTempGitRepo();
    const livePayload = {
      pid: process.pid,
      token: randomUUID(),
      mode: 'full',
      root: '/sibling-worktree',
      acquiredAt: new Date().toISOString(),
    };
    writeFileSync(lockPath, JSON.stringify(livePayload));

    const realFs = await import('node:fs');
    const codes = ['EBUSY', 'EPERM', 'EACCES'] as const;
    let remainingFaults = codes.length;

    vi.resetModules();
    vi.doMock('node:fs', () => ({
      ...realFs,
      readFileSync: (...args: Parameters<typeof realFs.readFileSync>) => {
        if (args[0] === lockPath && remainingFaults > 0) {
          const code = codes[codes.length - remainingFaults]!;
          remainingFaults -= 1;
          const error = Object.assign(new Error(`simulated ${code}`), { code });
          throw error;
        }
        return realFs.readFileSync(...args);
      },
    }));

    const logs: string[] = [];
    try {
      const { acquireHostVerifyLock: acquireWithBusyFs } =
        await import('./lib/verify-helpers.ts');
      const releaseTimer = setTimeout(() => {
        rmSync(lockPath, { force: true });
      }, 180);
      try {
        const handle = await acquireWithBusyFs({
          root,
          mode: 'core',
          pollMs: 15,
          timeoutMs: 5_000,
          log: (msg) => logs.push(msg),
        });
        handle.release();
      } finally {
        clearTimeout(releaseTimer);
      }
      expect(remainingFaults).toBe(0);
      expect(logs.some((msg) => msg.includes('corrupt/unreadable'))).toBe(
        false,
      );
      expect(logs.some((msg) => msg.includes('Reclaiming stale'))).toBe(false);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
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

  it('does not delete a replacement lock owned by another token on release', async () => {
    const { root, lockPath } = createTempGitRepo();
    const handle = await acquireHostVerifyLock({ root, mode: 'core' });
    const foreignPayload = {
      pid: process.pid,
      token: randomUUID(),
      mode: 'other',
      root: '/other-worktree',
      acquiredAt: new Date().toISOString(),
    };
    writeFileSync(lockPath, JSON.stringify(foreignPayload));

    handle.release();
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(foreignPayload);
  });

  it('waits for a live PID to release the lock and then acquires it', async () => {
    const { root, lockPath } = createTempGitRepo();
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: randomUUID(),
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

  it('throws on timeoutMs expiry without deleting the live lock', async () => {
    const { root, lockPath } = createTempGitRepo();
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: randomUUID(),
        mode: 'full',
        root: '/sibling-worktree',
        acquiredAt: new Date().toISOString(),
      }),
    );

    await expect(
      acquireHostVerifyLock({
        root,
        mode: 'core',
        pollMs: 15,
        timeoutMs: 50,
        log: () => {},
      }),
    ).rejects.toThrow(/Timed out after 50ms/);
    expect(existsSync(lockPath)).toBe(true);
  });

  it('cancels waiting cleanly when AbortSignal fires without deleting the live lock', async () => {
    const { root, lockPath } = createTempGitRepo();
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: randomUUID(),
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

  it('defaults host lock timeout to 40 minutes', () => {
    expect(DEFAULT_HOST_LOCK_TIMEOUT_MS).toBe(40 * 60_000);
  });

  it('refreshes updatedAt via heartbeat and stops the timer cleanly on release', async () => {
    const { root, lockPath } = createTempGitRepo();
    const handle = await acquireHostVerifyLock({
      root,
      mode: 'core',
      heartbeatMs: 20,
    });
    const initial = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      acquiredAt: string;
      updatedAt: string;
    };
    expect(initial.updatedAt).toBe(initial.acquiredAt);

    const deadline = Date.now() + 2_000;
    let refreshed = initial.updatedAt;
    while (refreshed === initial.acquiredAt && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
      const current = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        updatedAt: string;
      };
      refreshed = current.updatedAt;
    }
    expect(Date.parse(refreshed)).toBeGreaterThan(
      Date.parse(initial.acquiredAt),
    );

    handle.release();
    expect(existsSync(lockPath)).toBe(false);

    // Replace lock file after release and confirm released heartbeat never touches it.
    const foreign = {
      pid: process.pid,
      token: randomUUID(),
      mode: 'other',
      root: '/other-worktree',
      acquiredAt: '2026-01-01T00:00:00.000Z',
    };
    writeFileSync(lockPath, JSON.stringify(foreign));
    await new Promise((r) => setTimeout(r, 60));
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(foreign);
  });

  it('emits periodic wait-progress logs with holder details and opt-out hint', async () => {
    const { root, lockPath } = createTempGitRepo();
    const nowIso = new Date().toISOString();
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: randomUUID(),
        mode: 'full',
        root: '/sibling-worktree',
        acquiredAt: nowIso,
        updatedAt: nowIso,
      }),
    );
    const logs: string[] = [];
    const releaseTimer = setTimeout(() => {
      rmSync(lockPath, { force: true });
    }, 120);

    try {
      const handle = await acquireHostVerifyLock({
        root,
        mode: 'core',
        pollMs: 15,
        timeoutMs: 5_000,
        waitLogIntervalMs: 35,
        log: (msg) => logs.push(msg),
      });
      handle.release();
    } finally {
      clearTimeout(releaseTimer);
    }

    expect(
      logs.filter((msg) => msg.includes('Waiting for sibling worktree')),
    ).toHaveLength(1);
    const progressLogs = logs.filter((msg) =>
      msg.includes(
        '[verify] Still waiting for cross-worktree lock held by PID',
      ),
    );
    expect(progressLogs.length).toBeGreaterThanOrEqual(1);
    expect(progressLogs[0]).toContain(
      `(full in /sibling-worktree, elapsed 0m0s, last heartbeat `,
    );
    expect(progressLogs[0]).toContain(
      'set QIANDU_VERIFY_NO_HOST_LOCK=1 for lightweight targeted checks',
    );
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

  it('escapes colons and commas in the annotation title property (e.g. build:shared)', () => {
    const annotation = formatGitHubErrorAnnotation(
      'build:shared,v2',
      new Error('compile failed'),
    );
    expect(annotation).toBe(
      '::error title=verify (build%3Ashared%2Cv2)::compile failed',
    );
  });

  it('falls back to "Verification failed" for empty or whitespace errors', () => {
    expect(formatGitHubErrorAnnotation('core', new Error('   \n  '))).toBe(
      '::error title=verify (core)::Verification failed',
    );
    expect(
      formatGitHubErrorAnnotation('core', new VerifyCommandError('  ', '\n\t')),
    ).toBe('::error title=verify (core)::Verification failed');
  });

  it('omits leading %0A when VerifyCommandError has an empty header', () => {
    const annotation = formatGitHubErrorAnnotation(
      'core',
      new VerifyCommandError('', '\nfirst detail\nsecond detail\n'),
    );
    expect(annotation).toBe(
      '::error title=verify (core)::first detail%0Asecond detail',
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

  it('does not split UTF-16 surrogate pairs when truncating', () => {
    const output = '😀'.repeat(1600);
    const annotation = formatGitHubErrorAnnotation(
      'core',
      new VerifyCommandError('emoji fail', output),
    );
    const body = annotation.slice('::error title=verify (core)::'.length);
    const decoded = body.replaceAll('%0A', '\n');
    expect(decoded.includes('\uFFFD')).toBe(false);
    expect(decoded).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(decoded).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('handles plain Error instances with ANSI and escaping', () => {
    const annotation = formatGitHubErrorAnnotation(
      'fast',
      new Error('\u001b[33m50% bad\u001b[0m\r\nsecond'),
    );
    expect(annotation).toBe('::error title=verify (fast)::50%25 bad%0Asecond');
  });
});
