import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest, Agent as HttpAgent } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  createManualClock,
  type ApiErrorBody,
  type HealthResponse,
} from '@qiandu/shared';
import { loadServerConfig, resolveAppRoot } from '../config.ts';
import { DatabaseDowngradeError, openDatabase } from '../db/database.ts';
import { APP_VERSION } from '../config.ts';
import { LATEST_SCHEMA_VERSION } from '../db/migrations.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe('server config loading', () => {
  it('uses safe defaults and resolves relative paths against appRoot', () => {
    const appRoot = makeTempDir('qiandu-app-root-');
    const config = loadServerConfig({}, appRoot);

    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(3721);
    expect(config.authMode).toBe('password');
    expect(config.dataDir).toBe(join(appRoot, 'data'));
    expect(config.webDistDir).toBe(join(appRoot, 'apps', 'web', 'dist'));
  });

  it('honors QIANDU_* overrides and AUTH_MODE alias, rejecting invalid values', () => {
    const appRoot = makeTempDir('qiandu-app-root-');
    const configured = loadServerConfig(
      {
        QIANDU_HOST: '0.0.0.0',
        QIANDU_PORT: '4123',
        QIANDU_DATA_DIR: 'custom-data',
        AUTH_MODE: 'none',
      },
      appRoot,
    );

    expect(configured.host).toBe('0.0.0.0');
    expect(configured.port).toBe(4123);
    expect(configured.authMode).toBe('none');
    expect(configured.dataDir).toBe(join(appRoot, 'custom-data'));

    expect(() =>
      loadServerConfig({ QIANDU_AUTH_MODE: 'oauth' }, appRoot),
    ).toThrow(/QIANDU_AUTH_MODE/);
    expect(() => loadServerConfig({ QIANDU_PORT: '99999' }, appRoot)).toThrow(
      /QIANDU_PORT/,
    );
  });

  it('resolves QIANDU_APP_ROOT as an explicit override of module-relative root discovery', () => {
    const derivedRoot = makeTempDir('qiandu-app-root-derived-');
    const overrideRoot = makeTempDir('qiandu-app-root-override-');

    const moduleUrl = pathToFileURL(
      join(derivedRoot, 'apps', 'server', 'dist', 'config.js'),
    ).href;
    expect(resolveAppRoot(moduleUrl, {})).toBe(derivedRoot);
    expect(
      resolveAppRoot(moduleUrl, { QIANDU_APP_ROOT: ` ${overrideRoot} ` }),
    ).toBe(overrideRoot);
  });

  it('resolves packaged runtime path overrides and omits absent fields by default', () => {
    const appRoot = makeTempDir('qiandu-app-root-packaged-');
    const defaults = loadServerConfig({}, appRoot);
    expect(defaults.promptsDir).toBeUndefined();
    expect(defaults.pdfjsAssetsDir).toBeUndefined();
    expect(defaults.pdftoppmPath).toBeUndefined();

    const configured = loadServerConfig(
      {
        QIANDU_PROMPTS_DIR: 'assets/prompts',
        QIANDU_PDFJS_ASSETS_DIR: 'assets/pdfjs',
        QIANDU_PDFTOPPM_PATH: 'poppler/bin/pdftoppm',
      },
      appRoot,
    );
    expect(configured.promptsDir).toBe(join(appRoot, 'assets', 'prompts'));
    expect(configured.pdfjsAssetsDir).toBe(join(appRoot, 'assets', 'pdfjs'));
    expect(configured.pdftoppmPath).toBe(
      join(appRoot, 'poppler', 'bin', 'pdftoppm'),
    );

    // Bare command names remain PATH lookups; absolute paths pass through.
    expect(
      loadServerConfig({ QIANDU_PDFTOPPM_PATH: 'pdftoppm' }, appRoot)
        .pdftoppmPath,
    ).toBe('pdftoppm');
    const absoluteBinary = join(appRoot, 'custom', 'pdftoppm-bin');
    expect(
      loadServerConfig({ QIANDU_PDFTOPPM_PATH: absoluteBinary }, appRoot)
        .pdftoppmPath,
    ).toBe(absoluteBinary);
  });

  it('ignores blank runtime path overrides instead of resolving them', () => {
    const appRoot = makeTempDir('qiandu-app-root-blank-');
    const configured = loadServerConfig(
      {
        QIANDU_PROMPTS_DIR: '   ',
        QIANDU_PDFJS_ASSETS_DIR: '',
        QIANDU_PDFTOPPM_PATH: '  ',
      },
      appRoot,
    );
    expect(configured.promptsDir).toBeUndefined();
    expect(configured.pdfjsAssetsDir).toBeUndefined();
    expect(configured.pdftoppmPath).toBeUndefined();
  });
});

describe('single-port same-origin HTTP server', () => {
  it('serves GET /v1/health, static Web shell assets, and structured 404 errors on one port', async () => {
    const dataDirPath = makeTempDir('qiandu-srv-data-');
    const webSandbox = makeTempDir('qiandu-srv-web-');
    const webRoot = join(webSandbox, 'dist');
    const secretSibling = join(webSandbox, 'outside-secret.txt');

    mkdirSync(join(webRoot, 'assets'), { recursive: true });
    writeFileSync(
      join(webRoot, 'index.html'),
      '<!doctype html><html><body><div id="root">Qiandu Shell</div></body></html>',
    );
    writeFileSync(join(webRoot, 'assets', 'app.js'), 'console.log("qiandu");');
    mkdirSync(join(webRoot, 'pdfjs', 'wasm'), { recursive: true });
    writeFileSync(
      join(webRoot, 'pdfjs', 'wasm', 'jbig2.wasm'),
      Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    );
    writeFileSync(join(webRoot, '..notes.txt'), 'leading dots ok');
    writeFileSync(secretSibling, 'TOP_SECRET');
    symlinkSync(secretSibling, join(webRoot, 'leak-link.txt'));

    const clock = createManualClock('2026-12-14T14:30:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: dataDirPath,
      webDistDir: webRoot,
      authMode: 'password',
      clock,
    });
    runningServers.push(server);

    const address = await server.start();
    const baseUrl = address.url;

    const healthRes = await fetch(`${baseUrl}${API_ROUTES.health}`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as HealthResponse;
    expect(health).toEqual({
      status: 'ok',
      service: 'qiandu',
      version: APP_VERSION,
      schemaVersion: LATEST_SCHEMA_VERSION,
      timestamp: '2026-12-14T14:30:00.000Z',
      authMode: 'password',
    });

    // Advancing clock reflects immediately on subsequent health checks.
    clock.advanceBy(5000);
    const healthRes2 = await fetch(`${baseUrl}${API_ROUTES.health}`);
    const health2 = (await healthRes2.json()) as HealthResponse;
    expect(health2.timestamp).toBe('2026-12-14T14:30:05.000Z');

    // Same-origin Web shell root and static JS asset.
    const indexRes = await fetch(`${baseUrl}/`);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get('content-type')).toContain('text/html');
    expect(await indexRes.text()).toContain('Qiandu Shell');

    const assetRes = await fetch(`${baseUrl}/assets/app.js`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toContain('text/javascript');
    expect(assetRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await assetRes.text()).toContain('qiandu');

    const wasmRes = await fetch(`${baseUrl}/pdfjs/wasm/jbig2.wasm`);
    expect(wasmRes.status).toBe(200);
    expect(wasmRes.headers.get('content-type')).toBe('application/wasm');
    expect(wasmRes.headers.get('x-content-type-options')).toBe('nosniff');

    // Unauthenticated unknown API route fails closed with 401 UNAUTHORIZED under password mode.
    const unauthMissingApiRes = await fetch(`${baseUrl}/v1/does-not-exist`);
    expect(unauthMissingApiRes.status).toBe(401);
    const unauthErrBody = (await unauthMissingApiRes.json()) as ApiErrorBody;
    expect(unauthErrBody.error.code).toBe('UNAUTHORIZED');
    expect(unauthErrBody.error.category).toBe('auth');

    // Once authenticated, unknown API route returns structured JSON 404, not HTML.
    const setupRes = await fetch(`${baseUrl}${API_ROUTES.authSetup}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-owner-password!' }),
    });
    expect(setupRes.status).toBe(201);
    const sessionCookie = setupRes.headers.get('set-cookie')!.split(';')[0]!;

    const missingApiRes = await fetch(`${baseUrl}/v1/does-not-exist`, {
      headers: { cookie: sessionCookie },
    });
    expect(missingApiRes.status).toBe(404);
    const errBody = (await missingApiRes.json()) as ApiErrorBody;
    expect(errBody.error.code).toBe('NOT_FOUND');
    expect(errBody.error.category).toBe('network');

    // Raw HTTP traversal attempts cannot escape webDistDir (bypassing fetch URL normalization).
    const traversal = await new Promise<{ statusCode: number; body: string }>(
      (resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: address.host,
            port: address.port,
            path: '/%2e%2e/outside-secret.txt',
            method: 'GET',
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              resolveReq({
                statusCode: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', rejectReq);
        req.end();
      },
    );
    expect(traversal.statusCode).toBe(403);
    expect(traversal.body).not.toContain('TOP_SECRET');

    // Symlink inside webDistDir pointing outside must be rejected.
    const symlinkRes = await fetch(`${baseUrl}/leak-link.txt`);
    expect(symlinkRes.status).toBe(403);
    expect(await symlinkRes.text()).not.toContain('TOP_SECRET');

    // Valid filename starting with ".." inside webDistDir is served cleanly.
    const dotFileRes = await fetch(`${baseUrl}/..notes.txt`);
    expect(dotFileRes.status).toBe(200);
    expect(await dotFileRes.text()).toBe('leading dots ok');

    // Malformed request URL returns 400 without crashing the server.
    const malformed = await new Promise<{ statusCode: number }>(
      (resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: address.host,
            port: address.port,
            path: '//[::1/foo',
            method: 'GET',
          },
          (res) => {
            res.resume();
            res.on('end', () =>
              resolveReq({ statusCode: res.statusCode ?? 0 }),
            );
          },
        );
        req.on('error', rejectReq);
        req.end();
      },
    );
    expect(malformed.statusCode).toBe(400);

    // Server remains healthy after malformed request.
    const postMalformedHealth = await fetch(`${baseUrl}${API_ROUTES.health}`);
    expect(postMalformedHealth.status).toBe(200);
  });

  it('binds port 0 dynamically and releases idle keep-alive and stalled connections during stop()', async () => {
    const dataDirPath = makeTempDir('qiandu-srv-close-data-');
    const webRoot = makeTempDir('qiandu-srv-close-web-');
    writeFileSync(
      join(webRoot, 'index.html'),
      '<!doctype html><title>Qiandu</title>',
    );
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: dataDirPath,
      webDistDir: webRoot,
      authMode: 'none',
      httpCloseGraceMs: 100,
    });
    runningServers.push(server);

    const address = await server.start();
    expect(address.port).toBeGreaterThan(0);
    expect(address.host).toBe('127.0.0.1');
    expect(address.url).toBe(`http://127.0.0.1:${address.port}`);
    expect(server.getAddress()).toEqual(address);

    const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
    let stalled: ReturnType<typeof connect> | null = null;
    try {
      // Retain one idle keep-alive socket via a completed health request.
      await new Promise<void>((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: address.host,
            port: address.port,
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
      // Retain one active socket that never finishes sending its request.
      stalled = connect({ host: address.host, port: address.port });
      await new Promise<void>((resolveConn, rejectConn) => {
        stalled!.once('connect', () => resolveConn());
        stalled!.once('error', rejectConn);
      });
      stalled.write('GET / HTTP/1.1\r\nHost: localhost\r\n');

      const startedAt = Date.now();
      await server.stop();
      expect(Date.now() - startedAt).toBeLessThan(2000);
    } finally {
      agent.destroy();
      stalled?.destroy();
    }
  });

  it('closes idle keep-alive sockets immediately without waiting for httpCloseGraceMs', async () => {
    const dataDirPath = makeTempDir('qiandu-srv-fast-stop-data-');
    const webRoot = makeTempDir('qiandu-srv-fast-stop-web-');
    writeFileSync(
      join(webRoot, 'index.html'),
      '<!doctype html><title>Qiandu</title>',
    );
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: dataDirPath,
      webDistDir: webRoot,
      authMode: 'none',
      httpCloseGraceMs: 2000,
    });
    runningServers.push(server);

    const address = await server.start();
    const res = await fetch(`${address.url}${API_ROUTES.health}`);
    expect(res.status).toBe(200);
    await res.text();

    const startedAt = Date.now();
    await server.stop();
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  it('starts with an explicit promptsDir override when appRoot has no prompts layout', async () => {
    const appRoot = makeTempDir('qiandu-srv-prompts-root-');
    const webRoot = makeTempDir('qiandu-srv-prompts-web-');
    const promptsDir = makeTempDir('qiandu-srv-prompts-custom-');
    cpSync(resolve(import.meta.dirname, '../../prompts'), promptsDir, {
      recursive: true,
    });

    const missingServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-srv-prompts-missing-data-'),
      webDistDir: webRoot,
      authMode: 'none',
      appRoot,
    });
    await expect(missingServer.start()).rejects.toThrow(
      /Prompt directory not found/,
    );
    expect(missingServer.getDatabase()).toBeNull();

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-srv-prompts-data-'),
      webDistDir: webRoot,
      authMode: 'none',
      appRoot,
      promptsDir,
    });
    runningServers.push(server);
    const address = await server.start();
    expect(address.port).toBeGreaterThan(0);
  });

  it('refuses to start when database schema version is higher than supported', async () => {
    const dataDirPath = makeTempDir('qiandu-srv-downgrade-');
    const webRoot = makeTempDir('qiandu-srv-downgrade-web-');
    const clock = createManualClock('2026-12-14T15:00:00.000Z');

    const layout = initializeDataDir(dataDirPath);
    const futureDb = openDatabase({
      dataDir: layout,
      clock,
      migrations: [
        {
          version: 1,
          name: 'v1',
          up(db) {
            db.exec('CREATE TABLE t1 (id TEXT);');
          },
        },
        {
          version: 99,
          name: 'v99_future',
          up(db) {
            db.exec('CREATE TABLE t99 (id TEXT);');
          },
        },
      ],
    });
    futureDb.close();

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: dataDirPath,
      webDistDir: webRoot,
      authMode: 'password',
      clock,
    });

    await expect(server.start()).rejects.toBeInstanceOf(DatabaseDowngradeError);
  });

  it('auto-generates a 0600 master.key on startup, exposes AEAD cipher, and cleans up DB handles on invalid env password', async () => {
    const dataDirPath = makeTempDir('qiandu-srv-master-key-');
    const webRoot = makeTempDir('qiandu-srv-master-web-');
    const clock = createManualClock('2026-12-14T15:30:00.000Z');

    const badServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: dataDirPath,
      webDistDir: webRoot,
      authMode: 'password',
      ownerPassword: 'short',
      clock,
    });
    await expect(badServer.start()).rejects.toThrow(/at least 8/i);
    expect(badServer.getDatabase()).toBeNull();

    const okServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: dataDirPath,
      webDistDir: webRoot,
      authMode: 'password',
      clock,
    });
    runningServers.push(okServer);
    await okServer.start();

    expect(okServer.getMasterKeyMeta()).toEqual({
      source: 'file',
      keyRelativePath: 'secrets/master.key',
    });
    const keyFile = okServer
      .getDataDir()!
      .resolveRelative('secrets', 'master.key').absolutePath;
    if (process.platform !== 'win32') {
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    }
    const cipher = okServer.getSecretCipher()!;
    const sealed = cipher.encrypt('sk-secret-value-123456', 'provider:test');
    expect(cipher.decrypt(sealed, 'provider:test')).toBe(
      'sk-secret-value-123456',
    );
  });
});
