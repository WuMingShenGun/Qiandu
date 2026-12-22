import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACP_API_ROUTES,
  DEFAULT_ACP_IDLE_TIMEOUT_MS,
  MODEL_API_ROUTES,
  buildAcpLoginStartRoute,
  buildAcpProviderRoute,
  buildAcpTestRoute,
  createManualClock,
  type AcpProviderResponse,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from '../http/server.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { executeAcpModelCall } from './acp-adapter.ts';
import { parseAcpEnv } from './acp-env.ts';
import { AcpJsonRpcError } from './acp-jsonrpc.ts';
import { createAcpLoginRunner } from './acp-login-runner.ts';
import {
  createAcpProcessManager,
  type AcpProviderRuntimeSpec,
} from './acp-process-manager.ts';
import { resolveAuthHome } from './acp-workspace.ts';

const MOCK_CLI_PATH = resolve(
  fileURLToPath(new URL('../../test/mock-acp-cli.mjs', import.meta.url)),
);

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
const activeManagers: Array<{ shutdownAll(): Promise<void> }> = [];
const activeRunners: Array<{ shutdown(): Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForFile(path: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8').trim();
      if (content.length > 0) {
        return content;
      }
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for file: ${path}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (activeRunners.length > 0) {
    const runner = activeRunners.pop();
    if (runner) {
      await runner.shutdown();
    }
  }
  while (activeManagers.length > 0) {
    const mgr = activeManagers.pop();
    if (mgr) {
      await mgr.shutdownAll();
    }
  }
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

describe('ACP process-tree cleanup, lifecycle serialization, stderr close handling, validation, and cross-router hygiene', () => {
  it('kills entire POSIX process trees (including grandchildren) for ACP and login child processes on shutdown', async () => {
    const temp = makeTempDir('qiandu-proc-tree-');
    const dataDir = initializeDataDir(join(temp, 'data'));
    const acpGrandchildFile = join(temp, 'acp-gc.pid');
    const loginGrandchildFile = join(temp, 'login-gc.pid');
    const redactor = createSecretRedactor();
    const clock = createManualClock('2026-12-15T12:00:00.000Z');

    const acpSpec: AcpProviderRuntimeSpec = {
      providerId: 'agy-tree',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-tree' }),
      parsedEnv: parseAcpEnv(
        `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_SPAWN_GRANDCHILD_PID_FILE="${acpGrandchildFile}"`,
      ),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const manager = createAcpProcessManager({
      dataDir,
      clock,
      redactor,
      idleSweepIntervalMs: 0,
      killGraceMs: 250,
      resolveSpec: (id) => (id === 'agy-tree' ? acpSpec : null),
    });
    activeManagers.push(manager);

    const acquired = await manager.acquireProcess('agy-tree');
    const childPid = acquired.process.client.pid!;
    acquired.release();

    const acpGrandchildPid = Number(await waitForFile(acpGrandchildFile));
    expect(isPidAlive(childPid)).toBe(true);
    expect(isPidAlive(acpGrandchildPid)).toBe(true);

    await manager.shutdownAll();
    expect(isPidAlive(childPid)).toBe(false);
    expect(isPidAlive(acpGrandchildPid)).toBe(false);

    // Login runner also spawns in its own process group and awaits exit on shutdown().
    const loginSpec: AcpProviderRuntimeSpec = {
      ...acpSpec,
      providerId: 'agy-login-tree',
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-login-tree' }),
      parsedEnv: parseAcpEnv(
        `MOCK_ACP_SPAWN_GRANDCHILD_PID_FILE="${loginGrandchildFile}"`,
      ),
    };
    const runner = createAcpLoginRunner({
      dataDir,
      redactor,
      killGraceMs: 250,
      resolveLoginInvocation: () => ({
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'login', '--mode=callback'],
      }),
    });
    activeRunners.push(runner);

    const started = await runner.start(loginSpec);
    expect(started.kind).toBe('awaiting_completion');
    const loginGrandchildPid = Number(await waitForFile(loginGrandchildFile));
    expect(isPidAlive(loginGrandchildPid)).toBe(true);

    await runner.shutdown();
    expect(isPidAlive(loginGrandchildPid)).toBe(false);
  });

  it('serializes per-provider lifecycle: re-checks after outdated stop, coalesces concurrent crash rebuilds & forceFresh, and prevents Caller A abort from canceling Caller B startup', async () => {
    const temp = makeTempDir('qiandu-lifecycle-lock-');
    const dataDir = initializeDataDir(join(temp, 'data'));
    const crashOnceFile = join(temp, 'crash-concurrent.flag');
    const redactor = createSecretRedactor();
    const clock = createManualClock('2026-12-15T13:00:00.000Z');

    // 1. Aborting Caller A during slow initialize MUST NOT cancel shared startup needed by Caller B!
    const slowInitSpec: AcpProviderRuntimeSpec = {
      providerId: 'agy-slow-init',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-slow-init' }),
      parsedEnv: parseAcpEnv('MOCK_ACP_NO_AUTH=1\nMOCK_ACP_INIT_DELAY_MS=220'),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    // 2. Concurrent outdated config change re-check: must not spawn duplicate or leak overwritten process.
    let envTag = 'v1';
    const makeConfigSpec = (): AcpProviderRuntimeSpec => ({
      providerId: 'agy-config-race',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-config-race' }),
      parsedEnv: parseAcpEnv(`MOCK_ACP_NO_AUTH=1\nCONFIG_VER=${envTag}`),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    });

    // 3. Concurrent crash rebuild coalescing.
    const crashSpec: AcpProviderRuntimeSpec = {
      providerId: 'agy-crash-race',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-crash-race' }),
      parsedEnv: parseAcpEnv(
        `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_CRASH_ONCE_FILE="${crashOnceFile}"`,
      ),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const manager = createAcpProcessManager({
      dataDir,
      clock,
      redactor,
      idleSweepIntervalMs: 0,
      resolveSpec: (id) => {
        if (id === 'agy-slow-init') return slowInitSpec;
        if (id === 'agy-config-race') return makeConfigSpec();
        if (id === 'agy-crash-race') return crashSpec;
        return null;
      },
    });
    activeManagers.push(manager);

    // Scenario 1: Caller A aborts while Caller B awaits the same startup.
    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const callA = manager.acquireProcess('agy-slow-init', {
      signal: ctrlA.signal,
    });
    const callB = manager.acquireProcess('agy-slow-init', {
      signal: ctrlB.signal,
    });
    setTimeout(() => ctrlA.abort(new Error('caller A canceled')), 30);

    await expect(callA).rejects.toThrow();
    const acquiredB = await callB;
    expect(acquiredB.process.client.isAlive()).toBe(true);
    expect(manager.getProcessInfo('agy-slow-init')!.spawnCount).toBe(1);
    acquiredB.release();

    // Scenario 2: Outdated config stop + concurrent acquire re-checks active entry (zero leaked processes).
    const initial = await manager.acquireProcess('agy-config-race');
    const oldPid = initial.process.client.pid!;
    initial.release();

    envTag = 'v2';
    const [acq1, acq2] = await Promise.all([
      manager.acquireProcess('agy-config-race'),
      manager.acquireProcess('agy-config-race'),
    ]);
    expect(acq1.process.client.pid).toBe(acq2.process.client.pid);
    expect(acq1.process.client.pid).not.toBe(oldPid);
    expect(manager.getProcessInfo('agy-config-race')!.spawnCount).toBe(2);
    expect(isPidAlive(oldPid)).toBe(false);
    acq1.release();
    acq2.release();

    // Scenario 3a: Concurrent direct forceFresh callers coalesce onto one fresh restart!
    const beforeFreshPid = manager.getProcessInfo('agy-config-race')!.pid!;
    const [fresh1, fresh2] = await Promise.all([
      manager.acquireProcess('agy-config-race', { forceFresh: true }),
      manager.acquireProcess('agy-config-race', { forceFresh: true }),
    ]);
    expect(fresh1.process.client.pid).toBe(fresh2.process.client.pid);
    expect(fresh1.process.client.pid).not.toBe(beforeFreshPid);
    expect(manager.getProcessInfo('agy-config-race')!.spawnCount).toBe(3);
    fresh1.release();
    fresh2.release();

    // Scenario 3b: Concurrent crash rebuild callers in executeAcpModelCall coalesce onto ONE restart!
    const [res1, res2] = await Promise.all([
      executeAcpModelCall({
        processManager: manager,
        providerId: 'agy-crash-race',
        modelId: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'crash-call-1' }],
      }),
      executeAcpModelCall({
        processManager: manager,
        providerId: 'agy-crash-race',
        modelId: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'crash-call-2' }],
      }),
    ]);
    expect(res1.text).toContain('echo=crash-call-1');
    expect(res2.text).toContain('echo=crash-call-2');
    expect(manager.getProcessInfo('agy-crash-race')!.spawnCount).toBe(2);
  });

  it('collects full stderrTail on close event to classify auth errors accurately on abrupt exit', async () => {
    const temp = makeTempDir('qiandu-stderr-close-');
    const dataDir = initializeDataDir(join(temp, 'data'));
    const redactor = createSecretRedactor();
    const clock = createManualClock('2026-12-15T14:00:00.000Z');
    const authErrors: string[] = [];

    const spec: AcpProviderRuntimeSpec = {
      providerId: 'agy-stderr-auth',
      driver: 'agy',
      command: process.execPath,
      args: [MOCK_CLI_PATH, 'acp'],
      authHome: resolveAuthHome({ dataDir, providerId: 'agy-stderr-auth' }),
      parsedEnv: parseAcpEnv('MOCK_ACP_NO_AUTH=1\nMOCK_ACP_EXIT_STDERR_AUTH=1'),
      pureChat: true,
      idleTimeoutMs: DEFAULT_ACP_IDLE_TIMEOUT_MS,
    };

    const manager = createAcpProcessManager({
      dataDir,
      clock,
      redactor,
      idleSweepIntervalMs: 0,
      resolveSpec: (id) => (id === 'agy-stderr-auth' ? spec : null),
      onAuthError: (id) => authErrors.push(id),
    });
    activeManagers.push(manager);

    let caught: unknown;
    try {
      await executeAcpModelCall({
        processManager: manager,
        providerId: 'agy-stderr-auth',
        modelId: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'hello' }],
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AcpJsonRpcError);
    if (caught instanceof AcpJsonRpcError) {
      expect(caught.isProcessExit).toBe(true);
      expect(caught.isAuthRequired).toBe(true);
      expect(caught.message).toContain('AUTH_REQUIRED');
    }
    expect(authErrors).toContain('agy-stderr-auth');
  });

  it('enforces pureChat=true read-only, strictly validates providerId & relative authHome, and hardens cross-router PATCH/DELETE and failed startup cleanup', async () => {
    const temp = makeTempDir('qiandu-hygiene-');
    const dataDir = join(temp, 'data');
    const webDistDir = join(temp, 'web');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock: createManualClock('2026-12-15T15:00:00.000Z'),
      acp: {
        idleSweepIntervalMs: 0,
        resolveLoginInvocation: () => ({
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'login', '--mode=callback'],
        }),
      },
    });
    runningServers.push(server);
    const { url, port } = await server.start();
    const jsonHeaders = { 'content-type': 'application/json' };

    // 1. Failed startup (EADDRINUSE on already-bound port) cleans up ACP runtime state & timers.
    const collidingServer = createQianduServer({
      host: '127.0.0.1',
      port,
      dataDir: join(temp, 'data-collide'),
      webDistDir,
      authMode: 'none',
      acp: { idleSweepIntervalMs: 50 },
    });
    await expect(collidingServer.start()).rejects.toThrow();
    expect(collidingServer.getAcpProcessManager()).toBeNull();
    expect(collidingServer.getDatabase()).toBeNull();

    // 2. Reject pureChat: false on create.
    const badPureChatCreate = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-not-pure',
        driver: 'agy',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        pureChat: false,
      }),
    });
    expect(badPureChatCreate.status).toBe(400);

    // 3. Reject invalid providerIds (., .., /, \, \0, leading punctuation, >64 chars).
    for (const badId of [
      '.',
      '..',
      '../escape',
      'foo/bar',
      'foo\\bar',
      'foo\0bar',
      '-leading-dash',
      '_leading-underscore',
      'bad space',
      'a'.repeat(65),
    ]) {
      const res = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          id: badId,
          driver: 'agy',
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'acp'],
        }),
      });
      expect(res.status, `providerId "${badId}" should be rejected`).toBe(400);
    }

    // 4. Reject relative authHome outside secrets/acp/<providerId> (other data zones or another provider).
    for (const badAuthHome of [
      'db',
      'books',
      'secrets/master.key',
      'secrets/acp/other-provider',
      'secrets/acp/agy-ok/../other-provider',
      join(dataDir, 'secrets', 'acp', 'other-provider'),
      join(dataDir, 'db'),
    ]) {
      const res = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          id: 'agy-ok',
          driver: 'agy',
          command: process.execPath,
          args: [MOCK_CLI_PATH, 'acp'],
          authHome: badAuthHome,
        }),
      });
      expect(res.status, `authHome "${badAuthHome}" should be rejected`).toBe(
        400,
      );
    }

    // Valid relative authHome pointing strictly to secrets/acp/<providerId> is accepted!
    const validCreate = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'agy-ok',
        driver: 'agy',
        displayName: 'AGY OK',
        command: process.execPath,
        args: [MOCK_CLI_PATH, 'acp'],
        authHome: 'secrets/acp/agy-ok',
        envRaw: 'MOCK_ACP_NO_AUTH=1',
      }),
    });
    expect(validCreate.status).toBe(201);
    const createdProvider = (await validCreate.json()) as AcpProviderResponse;
    expect(createdProvider.provider.pureChat).toBe(true);

    // 5. Reject pureChat: false on PATCH /v1/acp/providers/:id.
    const badPureChatPatch = await fetch(
      `${url}${buildAcpProviderRoute('agy-ok')}`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ pureChat: false }),
      },
    );
    expect(badPureChatPatch.status).toBe(400);

    // 6. Reject HTTP-only field mutations via PATCH /v1/providers/:acpId!
    for (const httpMutation of [
      { baseUrl: 'https://api.example.com/v1' },
      { defaultProtocol: 'openai-chat' },
      { protocolBaseUrls: { gemini: '/google/v1beta' } },
      { apiKey: 'sk-should-reject' },
      { preset: 'openai' },
    ]) {
      const patchHttpRes = await fetch(
        `${url}${MODEL_API_ROUTES.providers}/agy-ok`,
        {
          method: 'PATCH',
          headers: jsonHeaders,
          body: JSON.stringify(httpMutation),
        },
      );
      expect(patchHttpRes.status).toBe(400);
    }

    // Shared field PATCH via /v1/providers/:acpId still succeeds!
    const sharedPatchRes = await fetch(
      `${url}${MODEL_API_ROUTES.providers}/agy-ok`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ displayName: 'AGY Renamed' }),
      },
    );
    expect(sharedPatchRes.status).toBe(200);

    // 7. DELETE /v1/providers/:acpId cleans up ACP child process, active login session, AND managed credentials!
    // Spawn ACP child via test ping.
    const pingRes = await fetch(`${url}${buildAcpTestRoute('agy-ok')}`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({}),
    });
    expect(pingRes.status).toBe(200);
    const acpPid = server
      .getAcpProcessManager()!
      .getProcessInfo('agy-ok')!.pid!;
    expect(isPidAlive(acpPid)).toBe(true);

    // Create a managed credential file AND start a live login session with a grandchild PID file.
    const credFile = join(
      dataDir,
      'secrets',
      'acp',
      'agy-ok',
      'credentials.json',
    );
    const loginGcFile = join(temp, 'delete-login-gc.pid');
    await fetch(`${url}${buildAcpProviderRoute('agy-ok')}`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({
        envRaw: `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_SPAWN_GRANDCHILD_PID_FILE="${loginGcFile}"`,
      }),
    });
    const loginStartRes = await fetch(
      `${url}${buildAcpLoginStartRoute('agy-ok')}`,
      {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(loginStartRes.status).toBe(200);
    const loginGcPid = Number(await waitForFile(loginGcFile));
    expect(isPidAlive(loginGcPid)).toBe(true);

    writeFileSync(credFile, '{"valid":true}', 'utf8');
    expect(existsSync(credFile)).toBe(true);
    const acpPidAfterPatch = server
      .getAcpProcessManager()!
      .getProcessInfo('agy-ok')!.pid!;

    // Delete via generic /v1/providers/:acpId route!
    const delRes = await fetch(`${url}${MODEL_API_ROUTES.providers}/agy-ok`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);

    expect(isPidAlive(acpPidAfterPatch)).toBe(false);
    expect(isPidAlive(loginGcPid)).toBe(false);
    expect(existsSync(credFile)).toBe(false);
  });
});
