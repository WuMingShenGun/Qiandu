import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  createManualClock,
  type HostUpdateActionResponse,
  type HostUpdateResponse,
} from '@qiandu/shared';
import { openDatabase, type DatabaseMigration } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  createHostUpdateStore,
  parseHostUpdateStateMessage,
} from '../system/host-update-store.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeServerEnv() {
  const dataDir = makeTempDir('qiandu-host-update-data-');
  const webDistDir = makeTempDir('qiandu-host-update-web-');
  const promptsDir = resolve(import.meta.dirname, '../../prompts');
  const appRoot = makeTempDir('qiandu-host-update-root-');
  cpSync(promptsDir, join(appRoot, 'prompts'), { recursive: true });
  return { dataDir, webDistDir, promptsDir, appRoot };
}

async function startTestServer(
  options: Partial<Parameters<typeof createQianduServer>[0]> = {},
): Promise<QianduServer> {
  const env = makeServerEnv();
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: env.dataDir,
    webDistDir: env.webDistDir,
    promptsDir: env.promptsDir,
    appRoot: env.appRoot,
    authMode: 'none',
    clock: createManualClock('2026-12-26T08:00:00.000Z'),
    capabilityCatalog: { autoCheck: false },
    ...options,
  });
  await server.start();
  runningServers.push(server);
  return server;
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

describe('host-update-store', () => {
  it('defaults to idle and validates parent-to-child IPC messages', () => {
    const store = createHostUpdateStore();
    expect(store.get()).toMatchObject({
      phase: 'idle',
      version: null,
      downloadedBytes: 0,
      totalBytes: 0,
      percent: null,
      message: null,
      releasePageUrl: null,
    });

    expect(parseHostUpdateStateMessage(null)).toBeNull();
    expect(parseHostUpdateStateMessage({ type: 'qiandu:shutdown' })).toBeNull();
    expect(
      parseHostUpdateStateMessage({
        channel: 'qiandu:other',
        state: { phase: 'downloading' },
      }),
    ).toBeNull();
    expect(
      parseHostUpdateStateMessage({
        channel: 'qiandu:host-update',
        state: { phase: 'bogus' },
      }),
    ).toBeNull();

    const parsed = parseHostUpdateStateMessage({
      channel: 'qiandu:host-update',
      state: {
        phase: 'error',
        version: '0.3.0',
        downloadedBytes: 12,
        totalBytes: 100,
        percent: 12,
        message: '下载校验失败',
        releasePageUrl: 'javascript:alert(1)',
        updatedAt: '2026-12-26T08:00:00.000Z',
      },
    });
    expect(parsed).not.toBeNull();
    // Unsafe URLs must be stripped.
    expect(parsed?.releasePageUrl).toBeNull();
    expect(parsed?.message).toBe('下载校验失败');

    const safeParsed = parseHostUpdateStateMessage({
      channel: 'qiandu:host-update',
      state: {
        phase: 'error',
        version: '0.3.0',
        releasePageUrl: 'https://github.com/example/qiandu/releases/tag/v0.3.0',
      },
    });
    expect(safeParsed?.releasePageUrl).toBe(
      'https://github.com/example/qiandu/releases/tag/v0.3.0',
    );
  });
});

describe('host-update HTTP endpoints', () => {
  it('gates GET and POST behind password authentication', async () => {
    const server = await startTestServer({
      authMode: 'password',
      ownerPassword: 'correct-horse-battery-staple',
    });
    const baseUrl = server.getAddress()!.url;

    const unauthGet = await fetch(`${baseUrl}${API_ROUTES.systemHostUpdate}`);
    expect(unauthGet.status).toBe(401);

    const unauthPost = await fetch(
      `${baseUrl}${API_ROUTES.systemHostUpdateAction}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'cancel' }),
      },
    );
    expect(unauthPost.status).toBe(401);

    const loginRes = await fetch(`${baseUrl}${API_ROUTES.authLogin}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'correct-horse-battery-staple' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

    const authGet = await fetch(`${baseUrl}${API_ROUTES.systemHostUpdate}`, {
      headers: { cookie },
    });
    expect(authGet.status).toBe(200);
    const getBody = (await authGet.json()) as HostUpdateResponse;
    expect(getBody.state.phase).toBe('idle');

    // No IPC listener attached in standalone HTTP server -> 200 { accepted: false }.
    const authPost = await fetch(
      `${baseUrl}${API_ROUTES.systemHostUpdateAction}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ action: 'cancel' }),
      },
    );
    expect(authPost.status).toBe(200);
    const postBody = (await authPost.json()) as HostUpdateActionResponse;
    expect(postBody).toEqual({ accepted: false });
  });

  it('returns store state, forwards valid actions with 202 when listener attached, and rejects writes/invalid bodies', async () => {
    const store = createHostUpdateStore();
    const receivedActions: string[] = [];
    store.onAction((action) => {
      receivedActions.push(action);
    });
    store.set({
      phase: 'downloading',
      version: '0.3.0',
      downloadedBytes: 370,
      totalBytes: 1000,
      percent: 37,
      message: '正在下载更新包…',
    });

    const server = await startTestServer({ hostUpdateStore: store });
    const baseUrl = server.getAddress()!.url;

    const getRes = await fetch(`${baseUrl}${API_ROUTES.systemHostUpdate}`);
    expect(getRes.status).toBe(200);
    const payload = (await getRes.json()) as HostUpdateResponse;
    expect(payload.state).toMatchObject({
      phase: 'downloading',
      version: '0.3.0',
      downloadedBytes: 370,
      totalBytes: 1000,
      percent: 37,
      message: '正在下载更新包…',
    });

    // No HTTP write allowed on state endpoint.
    const putRes = await fetch(`${baseUrl}${API_ROUTES.systemHostUpdate}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phase: 'staged' }),
    });
    expect(putRes.status).toBe(405);

    // Invalid action -> 400.
    const badAction = await fetch(
      `${baseUrl}${API_ROUTES.systemHostUpdateAction}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'delete_everything' }),
      },
    );
    expect(badAction.status).toBe(400);

    // Extra field -> 400.
    const extraField = await fetch(
      `${baseUrl}${API_ROUTES.systemHostUpdateAction}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'cancel', phase: 'idle' }),
      },
    );
    expect(extraField.status).toBe(400);

    // Valid action with IPC listener -> 202 { accepted: true }.
    const okAction = await fetch(
      `${baseUrl}${API_ROUTES.systemHostUpdateAction}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'cancel' }),
      },
    );
    expect(okAction.status).toBe(202);
    expect(await okAction.json()).toEqual({ accepted: true });
    expect(receivedActions).toEqual(['cancel']);
  });
});

describe('openDatabase migration hooks', () => {
  it('invokes beforeMigrations before snapshot and afterMigrations after success, swallowing hook errors', () => {
    const dir = makeTempDir('qiandu-db-hooks-');
    const dataDir = initializeDataDir(dir);
    const clock = createManualClock('2026-12-26T08:00:00.000Z');
    const events: string[] = [];

    const v1: DatabaseMigration = {
      version: 1,
      name: 'create_t1',
      up(db: DatabaseSync) {
        events.push('up:1');
        db.exec('CREATE TABLE t1 (id INTEGER PRIMARY KEY) STRICT;');
      },
    };
    const v2: DatabaseMigration = {
      version: 2,
      name: 'create_t2',
      up(db: DatabaseSync) {
        events.push('up:2');
        db.exec('CREATE TABLE t2 (id INTEGER PRIMARY KEY) STRICT;');
      },
    };

    const first = openDatabase({
      dataDir,
      clock,
      migrations: [v1],
      hooks: {
        beforeMigrations(info) {
          events.push(`before:${info.fromVersion}->${info.toVersion}`);
          throw new Error('ignored before error');
        },
        afterMigrations(info) {
          events.push(`after:${info.fromVersion}->${info.toVersion}`);
          throw new Error('ignored after error');
        },
      },
    });
    expect(first.schemaVersion).toBe(1);
    first.close();
    expect(events).toEqual(['before:0->1', 'up:1', 'after:0->1']);

    // Reopen with no pending migrations: hooks must NOT fire.
    events.length = 0;
    const noop = openDatabase({
      dataDir,
      clock,
      migrations: [v1],
      hooks: {
        beforeMigrations: () => events.push('before'),
        afterMigrations: () => events.push('after'),
      },
    });
    noop.close();
    expect(events).toEqual([]);

    // Upgrade existing DB from v1 to v2: beforeMigrations runs BEFORE snapshot exists.
    events.length = 0;
    let snapshotCountDuringBefore = -1;
    const upgraded = openDatabase({
      dataDir,
      clock,
      migrations: [v1, v2],
      hooks: {
        beforeMigrations(info) {
          const snapDir = dataDir.resolveRelative('db', 'snapshots');
          snapshotCountDuringBefore = existsSync(snapDir.absolutePath) ? 1 : 0;
          events.push(`before:${info.fromVersion}->${info.toVersion}`);
        },
        afterMigrations(info) {
          events.push(`after:${info.fromVersion}->${info.toVersion}`);
        },
      },
    });
    expect(upgraded.snapshotPaths).toHaveLength(1);
    expect(snapshotCountDuringBefore).toBe(0);
    expect(events).toEqual(['before:1->2', 'up:2', 'after:1->2']);
    upgraded.close();
  });
});
