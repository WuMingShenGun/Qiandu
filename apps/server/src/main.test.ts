import { fork, spawn, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  request as httpRequest,
} from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  type HealthResponse,
  type HostUpdateActionResponse,
  type HostUpdateResponse,
} from '@qiandu/shared';
import { LATEST_SCHEMA_VERSION } from './db/migrations.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function startCatalogStub(): Promise<{
  readonly url: string;
  readonly hits: () => number;
  readonly close: () => Promise<void>;
}> {
  let hits = 0;
  const stub = createHttpServer((_req, res) => {
    hits += 1;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"NOT_FOUND"}');
  });
  return new Promise((resolveStub, rejectStub) => {
    stub.once('error', rejectStub);
    stub.listen(0, '127.0.0.1', () => {
      const address = stub.address() as AddressInfo;
      resolveStub({
        url: `http://127.0.0.1:${address.port}`,
        hits: () => hits,
        close: () =>
          new Promise<void>((resolveClose) => {
            stub.close(() => resolveClose());
            stub.closeAllConnections?.();
          }),
      });
    });
  });
}

function waitForIpcType(
  child: ChildProcess,
  type: string,
  readOutput: () => string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolveMsg, rejectMsg) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('close', onClose);
    };
    const onMessage = (message: unknown) => {
      if (
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        (message as { type?: unknown }).type === type
      ) {
        cleanup();
        resolveMsg(message as Record<string, unknown>);
      }
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      rejectMsg(
        new Error(
          `Server child exited before "${type}" IPC message (code=${String(code)}, signal=${String(signal)}). Output:\n${readOutput()}`,
        ),
      );
    };
    const timer = setTimeout(() => {
      cleanup();
      rejectMsg(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for "${type}" IPC message. Output:\n${readOutput()}`,
        ),
      );
    }, timeoutMs);
    child.on('message', onMessage);
    child.once('close', onClose);
  });
}

function waitForClose(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}> {
  const streamsEnded = () =>
    (child.stdout === null || child.stdout.readableEnded) &&
    (child.stderr === null || child.stderr.readableEnded);
  if (
    (child.exitCode !== null || child.signalCode !== null) &&
    streamsEnded()
  ) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolveClose, rejectClose) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off('close', onClose);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      resolveClose({ code, signal });
    };
    const timer = setTimeout(() => {
      cleanup();
      rejectClose(
        new Error(`Timed out after ${timeoutMs}ms waiting for child close.`),
      );
    }, timeoutMs);
    child.once('close', onClose);
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('server entrypoint IPC runtime coordination', () => {
  it('binds a dynamic port, reports ready over IPC, and shuts down gracefully on IPC shutdown despite keep-alive clients', async () => {
    const appRoot = makeTempDir('qiandu-main-app-root-');
    cpSync(
      resolve(import.meta.dirname, '../prompts'),
      join(appRoot, 'prompts'),
      {
        recursive: true,
      },
    );
    const webRoot = join(appRoot, 'apps', 'web', 'dist');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(
      join(webRoot, 'index.html'),
      '<!doctype html><html><body>Qiandu Portable Shell</body></html>',
    );

    const catalogStub = await startCatalogStub();
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('QIANDU_')) delete env[key];
    }
    Object.assign(env, {
      QIANDU_APP_ROOT: appRoot,
      QIANDU_PORT: '0',
      QIANDU_AUTH_MODE: 'none',
      QIANDU_LOG_LEVEL: 'info',
      QIANDU_PI_CATALOG_REGISTRY_URL: catalogStub.url,
    });

    const child = fork(resolve(import.meta.dirname, 'main.ts'), [], {
      env,
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const output = () => `--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`;

    const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
    let stalled: ReturnType<typeof connect> | null = null;
    try {
      const ready = await waitForIpcType(child, 'qiandu:ready', output, 15000);
      const port = ready.port;
      expect(typeof port).toBe('number');
      expect(port as number).toBeGreaterThan(0);
      expect(ready).toMatchObject({
        type: 'qiandu:ready',
        host: '127.0.0.1',
        url: `http://127.0.0.1:${String(port)}`,
        authMode: 'none',
        schemaVersion: LATEST_SCHEMA_VERSION,
      });
      const url = String(ready.url);
      // IPC and stdout are independent channels; wait briefly for stdout to flush.
      await waitForCondition(
        () => stdout.includes(`[qiandu] listening on ${url}`),
        3000,
      );
      expect(stdout).toContain(`[qiandu] listening on ${url}`);

      const catalogDeadline = Date.now() + 3000;
      while (catalogStub.hits() === 0 && Date.now() < catalogDeadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
      }
      expect(catalogStub.hits()).toBeGreaterThan(0);

      const healthRes = await fetch(`${url}${API_ROUTES.health}`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as HealthResponse;
      expect(health.status).toBe('ok');
      expect(health.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(health.authMode).toBe('none');

      const indexRes = await fetch(`${url}/`);
      expect(indexRes.status).toBe(200);
      expect(await indexRes.text()).toContain('Qiandu Portable Shell');

      // Hold an idle keep-alive socket and a stalled active socket while shutting down.
      await new Promise<void>((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port: port as number,
            path: API_ROUTES.health,
            method: 'GET',
            agent,
          },
          (res) => {
            res.resume();
            res.on('end', () => resolveReq());
          },
        );
        req.on('error', rejectReq);
        req.end();
      });
      stalled = connect({ host: '127.0.0.1', port: port as number });
      await new Promise<void>((resolveConn, rejectConn) => {
        stalled!.once('connect', () => resolveConn());
        stalled!.once('error', rejectConn);
      });
      stalled.write('GET / HTTP/1.1\r\nHost: localhost\r\n');

      expect(typeof child.send).toBe('function');
      child.send({ type: 'qiandu:shutdown' });

      // 'close' fires only after stdout/stderr finish flushing.
      const exit = await waitForClose(child, 8000);
      expect(exit.signal).toBeNull();
      expect(exit.code).toBe(0);
      expect(stdout).toContain('[qiandu] received ipc:qiandu:shutdown');
    } finally {
      agent.destroy();
      stalled?.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await catalogStub.close();
    }
  }, 20000);

  it('records an early IPC shutdown sent during startup, skips qiandu:ready, and exits cleanly', async () => {
    const appRoot = makeTempDir('qiandu-main-early-shutdown-');
    cpSync(
      resolve(import.meta.dirname, '../prompts'),
      join(appRoot, 'prompts'),
      {
        recursive: true,
      },
    );
    const webRoot = join(appRoot, 'apps', 'web', 'dist');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(
      join(webRoot, 'index.html'),
      '<!doctype html><html><body>Qiandu Early Shutdown</body></html>',
    );

    const catalogStub = await startCatalogStub();
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('QIANDU_')) delete env[key];
    }
    Object.assign(env, {
      QIANDU_APP_ROOT: appRoot,
      QIANDU_PORT: '0',
      QIANDU_AUTH_MODE: 'none',
      QIANDU_LOG_LEVEL: 'info',
      QIANDU_PI_CATALOG_REGISTRY_URL: catalogStub.url,
    });

    const preloadPath = join(appRoot, 'delay-listen.mjs');
    writeFileSync(
      preloadPath,
      [
        "import http from 'node:http';",
        'const origListen = http.Server.prototype.listen;',
        'let delayed = false;',
        'http.Server.prototype.listen = function (...args) {',
        '  if (!delayed) {',
        '    delayed = true;',
        "    process.stdout.write('[test-preload] listen-delayed\\n');",
        '    setTimeout(() => {',
        '      origListen.apply(this, args);',
        '    }, 200);',
        '    return this;',
        '  }',
        '  return origListen.apply(this, args);',
        '};',
      ].join('\n'),
    );

    const child = fork(resolve(import.meta.dirname, 'main.ts'), [], {
      env,
      execArgv: ['--import', pathToFileURL(preloadPath).href],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '';
    let stderr = '';
    let sawReady = false;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('message', (message: unknown) => {
      if (
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        (message as { type?: unknown }).type === 'qiandu:ready'
      ) {
        sawReady = true;
      }
    });

    try {
      await waitForCondition(
        () => stdout.includes('[test-preload] listen-delayed'),
        5000,
      );
      expect(stdout).toContain('[test-preload] listen-delayed');
      expect(typeof child.send).toBe('function');
      child.send({ type: 'qiandu:shutdown' });

      const exit = await waitForClose(child, 5000);
      expect(exit.signal, stderr).toBeNull();
      expect(exit.code, stderr).toBe(0);
      expect(sawReady).toBe(false);
      expect(stdout).toContain('ipc:qiandu:shutdown');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await catalogStub.close();
    }
  }, 15000);

  it('syncs qiandu:host-update state from parent, emits qiandu:host-update-action back, and drops invalid IPC messages', async () => {
    const appRoot = makeTempDir('qiandu-main-host-update-');
    cpSync(
      resolve(import.meta.dirname, '../prompts'),
      join(appRoot, 'prompts'),
      { recursive: true },
    );
    const webRoot = join(appRoot, 'apps', 'web', 'dist');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(
      join(webRoot, 'index.html'),
      '<!doctype html><html><body>Qiandu Host Update IPC</body></html>',
    );

    const catalogStub = await startCatalogStub();
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('QIANDU_')) delete env[key];
    }
    Object.assign(env, {
      QIANDU_APP_ROOT: appRoot,
      QIANDU_PORT: '0',
      QIANDU_AUTH_MODE: 'none',
      QIANDU_LOG_LEVEL: 'info',
      QIANDU_PI_CATALOG_REGISTRY_URL: catalogStub.url,
    });

    const child = fork(resolve(import.meta.dirname, 'main.ts'), [], {
      env,
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '';
    let stderr = '';
    const lifecycleEvents: Array<Record<string, unknown>> = [];
    const actionEvents: Array<Record<string, unknown>> = [];
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('message', (message: unknown) => {
      if (typeof message === 'object' && message !== null) {
        const rec = message as Record<string, unknown>;
        if (rec.channel === 'qiandu:lifecycle') {
          lifecycleEvents.push(rec);
        } else if (rec.channel === 'qiandu:host-update-action') {
          actionEvents.push(rec);
        }
      }
    });
    const output = () => `--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`;

    try {
      const ready = await waitForIpcType(child, 'qiandu:ready', output, 15000);
      const url = String(ready.url);

      // Fresh database ran migrations and emitted migrating -> migration_done heartbeats.
      expect(lifecycleEvents.map((e) => e.status)).toEqual([
        'migrating',
        'migration_done',
      ]);
      expect(lifecycleEvents[0]?.fromVersion).toBe(0);
      expect(lifecycleEvents[0]?.toVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(lifecycleEvents[1]?.fromVersion).toBe(0);
      expect(lifecycleEvents[1]?.toVersion).toBe(LATEST_SCHEMA_VERSION);

      // Push valid state over IPC.
      child.send({
        channel: 'qiandu:host-update',
        state: {
          phase: 'downloading',
          version: '0.3.0',
          downloadedBytes: 500,
          totalBytes: 1000,
          percent: 50,
          message: '正在下载更新包…',
          releasePageUrl: null,
          updatedAt: '2026-12-26T08:00:00.000Z',
        },
      });

      // Push invalid channel and invalid phase — both must be ignored without overwriting state.
      child.send({
        channel: 'qiandu:unknown',
        state: { phase: 'staged' },
      });
      child.send({
        channel: 'qiandu:host-update',
        state: { phase: 'corrupt_phase', version: '9.9.9' },
      });

      await waitForCondition(
        () =>
          stderr.includes('invalid') ||
          stderr.includes('ignoring') ||
          stdout.includes('ignoring'),
        1500,
      );

      const getRes = await fetch(`${url}${API_ROUTES.systemHostUpdate}`);
      expect(getRes.status).toBe(200);
      const body = (await getRes.json()) as HostUpdateResponse;
      expect(body.state).toMatchObject({
        phase: 'downloading',
        version: '0.3.0',
        downloadedBytes: 500,
        totalBytes: 1000,
        percent: 50,
        message: '正在下载更新包…',
      });

      // POST action triggers child -> parent IPC message.
      const actRes = await fetch(`${url}${API_ROUTES.systemHostUpdateAction}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'cancel' }),
      });
      expect(actRes.status).toBe(202);
      const actBody = (await actRes.json()) as HostUpdateActionResponse;
      expect(actBody).toEqual({ accepted: true });

      await waitForCondition(() => actionEvents.length > 0, 2000);
      expect(actionEvents).toEqual([
        { channel: 'qiandu:host-update-action', action: 'cancel' },
      ]);

      child.send({ type: 'qiandu:shutdown' });
      const exit = await waitForClose(child, 8000);
      expect(exit.code).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await catalogStub.close();
    }
  }, 20000);

  it('exits within 500ms and releases SQLite lock when parent process is killed with SIGKILL', async () => {
    const appRoot = makeTempDir('qiandu-main-orphan-');
    cpSync(
      resolve(import.meta.dirname, '../prompts'),
      join(appRoot, 'prompts'),
      { recursive: true },
    );
    const webRoot = join(appRoot, 'apps', 'web', 'dist');
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(
      join(webRoot, 'index.html'),
      '<!doctype html><html><body>Qiandu Orphan Test</body></html>',
    );
    const dataDir = join(appRoot, 'data');
    const serverMainPath = resolve(import.meta.dirname, 'main.ts');
    const parentScriptPath = join(appRoot, 'parent-wrapper.mjs');
    writeFileSync(
      parentScriptPath,
      [
        "import { fork } from 'node:child_process';",
        `const child = fork(${JSON.stringify(serverMainPath)}, [], {`,
        '  env: process.env,',
        "  stdio: ['ignore', 'ignore', 'ignore', 'ipc'],",
        '});',
        "child.on('message', (msg) => {",
        "  if (msg && msg.type === 'qiandu:ready') {",
        "    process.stdout.write(JSON.stringify({ childPid: child.pid, url: msg.url }) + '\\n');",
        '  }',
        '});',
        'setInterval(() => {}, 10000);',
      ].join('\n'),
    );

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('QIANDU_')) delete env[key];
    }
    Object.assign(env, {
      QIANDU_APP_ROOT: appRoot,
      QIANDU_DATA_DIR: dataDir,
      QIANDU_PORT: '0',
      QIANDU_AUTH_MODE: 'none',
      QIANDU_LOG_LEVEL: 'error',
    });

    const parent = spawn(process.execPath, [parentScriptPath], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let parentStdout = '';
    let childPid: number | null = null;
    parent.stdout?.setEncoding('utf8');
    parent.stdout?.on('data', (chunk: string) => {
      parentStdout += chunk;
    });

    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    try {
      await waitForCondition(() => parentStdout.includes('\n'), 15000);
      const line = parentStdout.trim().split('\n')[0] ?? '';
      const info = JSON.parse(line) as { childPid: number; url: string };
      childPid = info.childPid;
      expect(childPid).toBeGreaterThan(0);
      expect(isAlive(childPid)).toBe(true);

      const parentClosed = new Promise<void>((resolveClose) => {
        parent.once('close', () => resolveClose());
      });
      const killedAt = Date.now();
      parent.kill('SIGKILL');
      await parentClosed;

      // Child must observe ipc:disconnect, close SQLite, and exit within 500ms.
      await waitForCondition(() => !isAlive(childPid!), 500);
      const elapsedMs = Date.now() - killedAt;
      expect(isAlive(childPid)).toBe(false);
      expect(elapsedMs).toBeLessThanOrEqual(500);

      // SQLite database must be immediately writable by a new connection.
      const dbPath = join(dataDir, 'db', 'qiandu.sqlite');
      const verifyDb = new DatabaseSync(dbPath, { timeout: 100 });
      try {
        verifyDb.exec('BEGIN IMMEDIATE;');
        verifyDb.exec('ROLLBACK;');
      } finally {
        verifyDb.close();
      }
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) {
        parent.kill('SIGKILL');
      }
      if (childPid !== null && isAlive(childPid)) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
    }
  }, 20000);
});
