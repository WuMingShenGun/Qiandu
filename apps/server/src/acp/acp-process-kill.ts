import { spawn, type ChildProcess } from 'node:child_process';

const DEFAULT_TERMINATE_GRACE_MS = 1_500;

export function getDetachedSpawnOption(): boolean {
  return process.platform !== 'win32';
}

export function sendProcessTreeSignal(
  child: ChildProcess,
  signal: 'SIGTERM' | 'SIGKILL',
): void {
  const pid = child.pid;
  if (process.platform === 'win32') {
    if (pid !== undefined && pid > 0) {
      try {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('error', () => {
          try {
            child.kill(signal);
          } catch {
            // Ignore already exited.
          }
        });
        return;
      } catch {
        // Fall through to direct child.kill below.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Ignore already exited.
    }
    return;
  }

  if (pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ESRCH') {
        return;
      }
    }
  }

  try {
    child.kill(signal);
  } catch {
    // Ignore already exited.
  }
}

export async function terminateProcessTree(options: {
  readonly child: ChildProcess;
  readonly exitPromise: Promise<unknown>;
  readonly isAlive: () => boolean;
  readonly graceMs?: number;
}): Promise<void> {
  const { child, exitPromise, isAlive } = options;
  const graceMs = options.graceMs ?? DEFAULT_TERMINATE_GRACE_MS;

  try {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.end();
    }
  } catch {
    // Ignore stdin close errors.
  }

  if (isAlive()) {
    sendProcessTreeSignal(child, 'SIGTERM');
  }

  let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  await Promise.race([
    exitPromise,
    new Promise<void>((resolveWait) => {
      forceKillTimer = setTimeout(() => {
        timedOut = true;
        resolveWait();
      }, graceMs);
      forceKillTimer.unref();
    }),
  ]);
  if (forceKillTimer !== null) {
    clearTimeout(forceKillTimer);
  }

  if (timedOut || isAlive()) {
    sendProcessTreeSignal(child, 'SIGKILL');
  }

  await exitPromise;

  // On POSIX, ensure any lingering grandchild in the detached process group is terminated
  // and wait briefly for the kernel to finish tearing down the process group.
  if (
    process.platform !== 'win32' &&
    child.pid !== undefined &&
    child.pid > 0
  ) {
    const pgid = child.pid;
    const isGroupAlive = (): boolean => {
      try {
        process.kill(-pgid, 0);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        return code !== 'ESRCH';
      }
    };

    if (isGroupAlive()) {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {
        // ESRCH: entire process group exited between check and kill.
      }
      const deadline = Date.now() + Math.min(Math.max(graceMs, 250), 1_000);
      while (isGroupAlive() && Date.now() < deadline) {
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, 10);
          timer.unref();
        });
      }
    }
  }
}
