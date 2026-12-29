import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from 'node:http';
import {
  createServer as createNetServer,
  type AddressInfo,
  type Server as NetServer,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  startDesktopApp,
  type DesktopAppController,
  type DesktopExitOutcome,
  type DesktopHost,
  type DesktopStartResult,
  type DesktopWindow,
} from './coordinator.ts';
import type { DesktopMenuItem } from './desktop-menu.ts';
import { resolvePortablePaths, type PortablePaths } from './portable-paths.ts';

const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
const DATA_URL_PREFIX = 'data:text/html;charset=utf-8,';

const tempDirs: string[] = [];
const controllers: DesktopAppController[] = [];
const closers: Array<() => Promise<void> | void> = [];
let compiledServerEntry: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function track(controller: DesktopAppController): DesktopAppController {
  controllers.push(controller);
  return controller;
}

function decodeDataUrl(url: string): string {
  expect(url.startsWith(DATA_URL_PREFIX)).toBe(true);
  return decodeURIComponent(url.slice(DATA_URL_PREFIX.length));
}

function ensureCompiledServer(): string {
  if (compiledServerEntry !== undefined) {
    return compiledServerEntry;
  }
  const entry = join(repoRoot, 'apps', 'server', 'dist', 'main.js');
  if (!existsSync(entry)) {
    throw new Error(
      'Missing compiled server at apps/server/dist/main.js. Run `pnpm build` (or `pnpm build:shared && pnpm build:apps`) before running the desktop coordinator tests.',
    );
  }
  compiledServerEntry = entry;
  return entry;
}

function cleanEnv(
  extra: Record<string, string> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('QIANDU_')) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

async function startCatalogStub(): Promise<{
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  const server: HttpServer = createHttpServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"NOT_FOUND"}');
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address() as AddressInfo;
  const close = () =>
    new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    });
  closers.push(close);
  return { url: `http://127.0.0.1:${address.port}`, close };
}

async function reserveFreePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    probe.once('error', rejectListen);
    probe.listen(0, '127.0.0.1', () => resolveListen());
  });
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolveClose, rejectClose) => {
    probe.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
  return port;
}

async function occupyPort(): Promise<{
  readonly port: number;
  readonly server: NetServer;
}> {
  const server = createNetServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  closers.push(
    () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  );
  return { port, server };
}

function processProbeError(pid: number): NodeJS.ErrnoException | undefined {
  try {
    process.kill(pid, 0);
    return undefined;
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
}

function isProcessAlive(pid: number): boolean {
  const error = processProbeError(pid);
  return error === undefined || error.code !== 'ESRCH';
}

function expectProcessGone(pid: number): void {
  expect(processProbeError(pid)?.code).toBe('ESRCH');
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  return predicate();
}

class FakeWindow implements DesktopWindow {
  readonly loadCalls: string[] = [];
  showCount = 0;
  hideCount = 0;
  focusCount = 0;
  restoreCount = 0;
  minimized = false;
  private readonly timeline: string[];
  private readonly closeListeners: Array<
    (event: { preventDefault(): void }) => void
  > = [];
  private readonly closedListeners: Array<() => void> = [];
  private willNavigateHandler?: (url: string) => boolean;
  private windowOpenHandler?: (url: string) => 'allow' | 'deny';

  constructor(timeline: string[]) {
    this.timeline = timeline;
  }

  loadURL(url: string): Promise<void> {
    this.loadCalls.push(url);
    this.timeline.push('window:loadURL');
    return Promise.resolve();
  }

  show(): void {
    this.showCount += 1;
    this.timeline.push('window:show');
  }

  hide(): void {
    this.hideCount += 1;
    this.timeline.push('window:hide');
  }

  focus(): void {
    this.focusCount += 1;
    this.timeline.push('window:focus');
  }

  restore(): void {
    this.restoreCount += 1;
    this.minimized = false;
    this.timeline.push('window:restore');
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  setWindowOpenHandler(handler: (url: string) => 'allow' | 'deny'): void {
    this.windowOpenHandler = handler;
  }

  onWillNavigate(handler: (url: string) => boolean): void {
    this.willNavigateHandler = handler;
  }

  onClose(listener: (event: { preventDefault(): void }) => void): void {
    this.closeListeners.push(listener);
  }

  onClosed(listener: () => void): void {
    this.closedListeners.push(listener);
  }

  simulateClose(): void {
    let prevented = false;
    const event = {
      preventDefault() {
        prevented = true;
      },
    };
    for (const listener of [...this.closeListeners]) {
      listener(event);
    }
    if (!prevented) {
      for (const listener of [...this.closedListeners]) {
        listener();
      }
    }
  }

  attemptNavigate(url: string): boolean {
    if (!this.willNavigateHandler) {
      throw new Error('will-navigate handler was not registered');
    }
    return this.willNavigateHandler(url);
  }

  attemptWindowOpen(url: string): 'allow' | 'deny' {
    if (!this.windowOpenHandler) {
      throw new Error('window open handler was not registered');
    }
    return this.windowOpenHandler(url);
  }
}

interface FakeHostOptions {
  readonly isPackaged?: boolean;
  readonly execPath?: string;
  readonly resourcesPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly devRepoRoot?: string;
  readonly portableRootOverride?: string;
  readonly lockGranted?: boolean;
}

class FakeHost implements DesktopHost {
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly resourcesPath?: string;
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly devRepoRoot?: string;
  readonly portableRootOverride?: string;
  lockGranted: boolean;
  readonly timeline: string[] = [];
  readonly setPathCalls: Array<{ name: string; path: string }> = [];
  readonly windows: FakeWindow[] = [];
  readonly externalUrls: string[] = [];
  readonly exitCodes: number[] = [];
  quitCalls = 0;
  whenReadyCalled = false;
  private readonly secondInstanceListeners: Array<() => void> = [];
  private readonly windowAllClosedListeners: Array<() => void> = [];
  private readonly beforeQuitListeners: Array<
    (event: { preventDefault(): void }) => void
  > = [];

  constructor(options: FakeHostOptions = {}) {
    this.isPackaged = options.isPackaged ?? false;
    this.execPath = options.execPath ?? process.execPath;
    this.resourcesPath = options.resourcesPath;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? {};
    this.devRepoRoot = options.devRepoRoot;
    this.portableRootOverride = options.portableRootOverride;
    this.lockGranted = options.lockGranted ?? true;
  }

  setPath(
    name: 'userData' | 'sessionData' | 'crashDumps' | 'logs',
    path: string,
  ): void {
    this.setPathCalls.push({ name, path });
    this.timeline.push(`setPath:${name}`);
  }

  requestSingleInstanceLock(): boolean {
    this.timeline.push('requestSingleInstanceLock');
    return this.lockGranted;
  }

  onSecondInstance(listener: () => void): void {
    this.secondInstanceListeners.push(listener);
  }

  whenReady(): Promise<void> {
    this.whenReadyCalled = true;
    this.timeline.push('whenReady');
    return Promise.resolve();
  }

  onWindowAllClosed(listener: () => void): void {
    this.windowAllClosedListeners.push(listener);
  }

  onBeforeQuit(listener: (event: { preventDefault(): void }) => void): void {
    this.beforeQuitListeners.push(listener);
  }

  createMainWindow(): DesktopWindow {
    this.timeline.push('createMainWindow');
    const window = new FakeWindow(this.timeline);
    this.windows.push(window);
    return window;
  }

  openExternal(url: string): Promise<void> {
    this.externalUrls.push(url);
    this.timeline.push(`openExternal:${url}`);
    return Promise.resolve();
  }

  quit(): void {
    this.quitCalls += 1;
    this.timeline.push('quit');
  }

  exit(code: number): void {
    this.exitCodes.push(code);
    this.timeline.push(`exit:${code}`);
  }

  lastWindow(): FakeWindow {
    const window = this.windows[this.windows.length - 1];
    if (!window) {
      throw new Error('No main window was created');
    }
    return window;
  }

  emitSecondInstance(): void {
    for (const listener of [...this.secondInstanceListeners]) {
      listener();
    }
  }

  emitWindowAllClosed(): void {
    for (const listener of [...this.windowAllClosedListeners]) {
      listener();
    }
  }

  emitBeforeQuit(event: { preventDefault(): void }): void {
    for (const listener of [...this.beforeQuitListeners]) {
      listener(event);
    }
  }
}

interface SpawnRecord {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdio: unknown;
  readonly windowsHide: boolean;
  readonly detached: boolean;
}

function createSpawnSpy(timeline: string[]): {
  readonly spawnProcess: typeof nodeSpawn;
  readonly count: () => number;
  readonly calls: readonly SpawnRecord[];
} {
  let spawnCount = 0;
  const calls: SpawnRecord[] = [];
  const spawnProcess = ((
    ...args: Parameters<typeof nodeSpawn>
  ): ReturnType<typeof nodeSpawn> => {
    spawnCount += 1;
    timeline.push('spawn');
    const rawArgs = args[1];
    const normalizedArgs = Array.isArray(rawArgs)
      ? rawArgs.map((value) => String(value))
      : [];
    const rawOptions = (args[2] ?? {}) as {
      env?: Record<string, string | undefined>;
      stdio?: unknown;
      windowsHide?: boolean;
      detached?: boolean;
    };
    calls.push({
      file: String(args[0]),
      args: normalizedArgs,
      env: rawOptions.env ?? {},
      stdio: rawOptions.stdio,
      windowsHide: rawOptions.windowsHide === true,
      detached: rawOptions.detached === true,
    });
    return nodeSpawn(...args);
  }) as typeof nodeSpawn;
  return { spawnProcess, count: () => spawnCount, calls };
}

function writeStubScript(dir: string, name: string, content: string): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, content);
  return filePath;
}

function pathsWithServerEntry(
  portableRoot: string,
  serverEntryPath: string,
): PortablePaths {
  return {
    ...resolvePortablePaths({
      isPackaged: false,
      execPath: process.execPath,
      devRepoRoot: repoRoot,
      portableRootOverride: portableRoot,
    }),
    serverEntryPath,
  };
}

afterEach(async () => {
  while (controllers.length > 0) {
    const controller = controllers.pop();
    if (controller) {
      await controller.quit().catch(() => undefined);
    }
  }
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) {
      await Promise.resolve(close()).catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('desktop startup coordinator', () => {
  it('quits a second instance before creating a window or spawning any backend', async () => {
    const portableRoot = makeTempDir('qiandu-desktop-secondary-');
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      lockGranted: false,
      env: cleanEnv(),
    });
    const spawn = createSpawnSpy(host.timeline);

    const result = await startDesktopApp(host, {
      spawnProcess: spawn.spawnProcess,
    });

    expect(result.status).toBe('secondary-instance');
    expect(host.quitCalls).toBe(1);
    expect(host.windows).toHaveLength(0);
    expect(host.whenReadyCalled).toBe(false);
    expect(spawn.count()).toBe(0);
    expect(host.setPathCalls).toContainEqual({
      name: 'userData',
      path: join(portableRoot, 'data', 'electron-user-data'),
    });
    expect(host.setPathCalls).toContainEqual({
      name: 'sessionData',
      path: join(portableRoot, 'data', 'electron-user-data'),
    });
    expect(host.timeline.indexOf('setPath:userData')).toBeLessThan(
      host.timeline.indexOf('requestSingleInstanceLock'),
    );
    expect(host.timeline.indexOf('setPath:sessionData')).toBeLessThan(
      host.timeline.indexOf('requestSingleInstanceLock'),
    );
    expect(host.timeline.indexOf('setPath:sessionData')).toBeLessThan(
      host.timeline.indexOf('quit'),
    );
    expect(existsSync(join(portableRoot, 'data', 'electron-user-data'))).toBe(
      true,
    );
    expect(existsSync(join(portableRoot, 'data', 'logs'))).toBe(true);
    expect(existsSync(join(portableRoot, 'data', 'db'))).toBe(false);
  });

  it('spawns the compiled server on a free preferred port, waits for health, loads the bound URL and exits cleanly when the window closes', async () => {
    const serverEntry = ensureCompiledServer();
    const catalog = await startCatalogStub();
    const portableRoot = makeTempDir('qiandu-desktop-run-');
    const preferredPort = await reserveFreePort();
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      devRepoRoot: repoRoot,
      env: cleanEnv({ QIANDU_PI_CATALOG_REGISTRY_URL: catalog.url }),
    });
    const spawn = createSpawnSpy(host.timeline);
    let result: DesktopStartResult | undefined;
    try {
      result = await startDesktopApp(host, {
        preferredPort,
        readyTimeoutMs: 30_000,
        healthTimeoutMs: 10_000,
        shutdownGraceMs: 8_000,
        spawnProcess: spawn.spawnProcess,
      });
      expect(result.status).toBe('running');
      if (result.status !== 'running') {
        throw new Error(`expected running, got ${result.status}`);
      }
      const app = track(result.app);
      const window = host.lastWindow();

      expect(app.backendPort).toBe(preferredPort);
      expect(app.backendUrl).toBe(`http://127.0.0.1:${preferredPort}`);
      const loadedAppUrl = `http://127.0.0.1:${preferredPort}`;
      expect(window.loadCalls.length).toBeGreaterThanOrEqual(2);
      expect(window.loadCalls[0]).toContain(DATA_URL_PREFIX);
      expect(decodeDataUrl(window.loadCalls[0] ?? '')).toContain('潜读');
      expect(window.loadCalls[window.loadCalls.length - 1]).toBe(loadedAppUrl);
      expect(window.showCount).toBeGreaterThanOrEqual(1);
      expect(spawn.count()).toBe(1);
      const spawnCall = spawn.calls[0];
      expect(spawnCall?.file).toBe(process.execPath);
      expect(spawnCall?.args).toEqual([serverEntry]);
      expect(spawnCall?.windowsHide).toBe(true);
      expect(spawnCall?.stdio).toEqual(['ignore', 'pipe', 'pipe', 'ipc']);
      expect(spawnCall?.detached).toBe(process.platform !== 'win32');
      expect(spawnCall?.env.ELECTRON_RUN_AS_NODE).toBe('1');
      expect(spawnCall?.env.QIANDU_APP_ROOT).toBe(repoRoot);
      expect(spawnCall?.env.QIANDU_DATA_DIR).toBe(join(portableRoot, 'data'));
      expect(spawnCall?.env.QIANDU_WEB_DIST_DIR).toBe(
        join(repoRoot, 'apps', 'web', 'dist'),
      );
      expect(spawnCall?.env.QIANDU_PROMPTS_DIR).toBe(
        join(repoRoot, 'apps', 'server', 'prompts'),
      );
      expect(spawnCall?.env.QIANDU_PDFJS_ASSETS_DIR).toBe(
        join(repoRoot, 'apps', 'web', 'dist', 'pdfjs'),
      );
      expect(spawnCall?.env.QIANDU_PDFTOPPM_PATH).toBeUndefined();
      expect(spawnCall?.env.QIANDU_HOST).toBe('127.0.0.1');
      expect(spawnCall?.env.QIANDU_PORT).toBe(String(preferredPort));
      expect(spawnCall?.env.QIANDU_AUTH_MODE).toBe('none');
      expect(host.timeline.indexOf('createMainWindow')).toBeLessThan(
        host.timeline.indexOf('spawn'),
      );
      expect(host.timeline.indexOf('window:loadURL')).toBeLessThan(
        host.timeline.indexOf('spawn'),
      );
      expect(serverEntry).toContain(join('apps', 'server', 'dist', 'main.js'));

      const healthRes = await fetch(`${loadedAppUrl}/v1/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as {
        status?: unknown;
        authMode?: unknown;
      };
      expect(health.status).toBe('ok');
      expect(health.authMode).toBe('none');

      const dataDir = join(portableRoot, 'data');
      expect(existsSync(join(dataDir, 'db', 'qiandu.sqlite'))).toBe(true);
      expect(existsSync(join(dataDir, 'secrets'))).toBe(true);
      expect(existsSync(join(dataDir, 'books'))).toBe(true);
      expect(existsSync(join(dataDir, 'derived'))).toBe(true);
      expect(existsSync(join(dataDir, 'logs', 'desktop.log'))).toBe(true);
      expect(existsSync(join(dataDir, 'logs', 'server.log'))).toBe(true);
      expect(
        readFileSync(join(dataDir, 'logs', 'server.log'), 'utf8'),
      ).toContain(`[qiandu] listening on ${loadedAppUrl}`);

      const pid = app.backendPid;
      expect(typeof pid).toBe('number');
      if (typeof pid !== 'number') {
        throw new Error('expected backend pid');
      }
      expect(isProcessAlive(pid)).toBe(true);

      window.simulateClose();
      const outcome: DesktopExitOutcome = await app.whenExited();
      expect(outcome).toEqual({
        appExitCode: 0,
        backendExitCode: 0,
        backendSignal: null,
        forcedKill: false,
      });
      expect(host.exitCodes).toEqual([0]);
      expect(await waitUntil(() => !isProcessAlive(pid), 3000)).toBe(true);
      expect(isProcessAlive(pid)).toBe(false);

      const serverLog = readFileSync(
        join(dataDir, 'logs', 'server.log'),
        'utf8',
      );
      expect(serverLog).toContain('[qiandu] received ipc:qiandu:shutdown');
      const desktopLog = readFileSync(
        join(dataDir, 'logs', 'desktop.log'),
        'utf8',
      );
      expect(desktopLog).toContain('[desktop] backend stopped');
      expect(desktopLog).toContain('[desktop] exiting');
    } finally {
      if (result && result.status !== 'secondary-instance') {
        await result.app.quit().catch(() => undefined);
      }
      await catalog.close();
    }
  }, 45_000);

  it('falls back to an ephemeral local port when the preferred port is already occupied', async () => {
    ensureCompiledServer();
    const catalog = await startCatalogStub();
    const occupied = await occupyPort();
    const portableRoot = makeTempDir('qiandu-desktop-fallback-');
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      devRepoRoot: repoRoot,
      env: cleanEnv({ QIANDU_PI_CATALOG_REGISTRY_URL: catalog.url }),
    });
    const spawn = createSpawnSpy(host.timeline);
    let result: DesktopStartResult | undefined;
    try {
      result = await startDesktopApp(host, {
        preferredPort: occupied.port,
        readyTimeoutMs: 30_000,
        healthTimeoutMs: 10_000,
        shutdownGraceMs: 8_000,
        spawnProcess: spawn.spawnProcess,
      });
      expect(result.status).toBe('running');
      if (result.status !== 'running') {
        throw new Error(`expected running, got ${result.status}`);
      }
      const app = track(result.app);
      const window = host.lastWindow();

      expect(spawn.calls).toHaveLength(1);
      expect(spawn.calls[0]?.env.QIANDU_PORT).toBe('0');
      expect(app.backendPort).toBeGreaterThan(0);
      expect(app.backendPort).not.toBe(occupied.port);
      expect(app.backendUrl).toBe(`http://127.0.0.1:${app.backendPort}`);
      expect(window.loadCalls[window.loadCalls.length - 1]).toBe(
        app.backendUrl,
      );
      const healthUrl = `${app.backendUrl}/v1/health`;
      const healthRes = await fetch(healthUrl);
      expect(healthRes.status).toBe(200);
      expect(occupied.server.listening).toBe(true);
      expect(
        existsSync(join(portableRoot, 'data', 'db', 'qiandu.sqlite')),
      ).toBe(true);
    } finally {
      if (result && result.status !== 'secondary-instance') {
        await result.app.quit().catch(() => undefined);
      }
      await catalog.close();
    }
  }, 45_000);

  it('restores and focuses the existing window when a second instance is launched', async () => {
    ensureCompiledServer();
    const catalog = await startCatalogStub();
    const portableRoot = makeTempDir('qiandu-desktop-focus-');
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      devRepoRoot: repoRoot,
      env: cleanEnv({ QIANDU_PI_CATALOG_REGISTRY_URL: catalog.url }),
    });
    let result: DesktopStartResult | undefined;
    try {
      result = await startDesktopApp(host, {
        preferredPort: 0,
        readyTimeoutMs: 30_000,
        healthTimeoutMs: 10_000,
        shutdownGraceMs: 8_000,
      });
      expect(result.status).toBe('running');
      if (result.status !== 'running') {
        throw new Error(`expected running, got ${result.status}`);
      }
      track(result.app);
      const window = host.lastWindow();
      const initialShows = window.showCount;
      const initialFocus = window.focusCount;

      window.minimized = true;
      host.emitSecondInstance();
      expect(window.restoreCount).toBe(1);
      expect(window.showCount).toBe(initialShows + 1);
      expect(window.focusCount).toBe(initialFocus + 1);
      expect(window.minimized).toBe(false);

      window.minimized = false;
      host.emitSecondInstance();
      expect(window.restoreCount).toBe(1);
      expect(window.showCount).toBe(initialShows + 2);
      expect(window.focusCount).toBe(initialFocus + 2);
    } finally {
      if (result && result.status !== 'secondary-instance') {
        await result.app.quit().catch(() => undefined);
      }
      await catalog.close();
    }
  }, 45_000);

  it('keeps same-origin navigation in the window, opens external http links externally and blocks other schemes', async () => {
    ensureCompiledServer();
    const catalog = await startCatalogStub();
    const portableRoot = makeTempDir('qiandu-desktop-nav-');
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      devRepoRoot: repoRoot,
      env: cleanEnv({ QIANDU_PI_CATALOG_REGISTRY_URL: catalog.url }),
    });
    let result: DesktopStartResult | undefined;
    try {
      result = await startDesktopApp(host, {
        preferredPort: 0,
        readyTimeoutMs: 30_000,
        healthTimeoutMs: 10_000,
        shutdownGraceMs: 8_000,
      });
      expect(result.status).toBe('running');
      if (result.status !== 'running') {
        throw new Error(`expected running, got ${result.status}`);
      }
      track(result.app);
      const window = host.lastWindow();
      const appUrl = result.app.backendUrl;
      if (!appUrl) {
        throw new Error('expected backend url');
      }

      expect(window.attemptNavigate(`${appUrl}/#/books/b1/read?page=3`)).toBe(
        true,
      );
      expect(window.attemptNavigate(`${appUrl}/library`)).toBe(true);
      expect(host.externalUrls).toEqual([]);

      const externalHttps = 'https://example.com/reading-notes';
      const externalHttp = 'http://example.org/page';
      expect(window.attemptNavigate(externalHttps)).toBe(false);
      expect(window.attemptNavigate(externalHttp)).toBe(false);
      expect(window.attemptNavigate('file:///etc/passwd')).toBe(false);
      expect(window.attemptNavigate('javascript:alert(1)')).toBe(false);
      expect(window.attemptNavigate('mailto:reader@example.com')).toBe(false);
      expect(host.externalUrls).toEqual([externalHttps, externalHttp]);

      expect(window.attemptWindowOpen('https://example.net/popup')).toBe(
        'deny',
      );
      expect(host.externalUrls).toEqual([
        externalHttps,
        externalHttp,
        'https://example.net/popup',
      ]);
      expect(window.attemptWindowOpen('file:///etc/passwd')).toBe('deny');
      expect(host.externalUrls).toHaveLength(3);

      const sameOriginTarget = `${appUrl}/#/books/b2/read`;
      expect(window.attemptWindowOpen(sameOriginTarget)).toBe('deny');
      expect(window.loadCalls[window.loadCalls.length - 1]).toBe(
        sameOriginTarget,
      );
    } finally {
      if (result && result.status !== 'secondary-instance') {
        await result.app.quit().catch(() => undefined);
      }
      await catalog.close();
    }
  }, 45_000);

  it('shows a copyable diagnostic error page with details and logs path when the backend fails to start', async () => {
    const portableRoot = makeTempDir('qiandu-desktop-fail-');
    const stubDir = makeTempDir('qiandu-desktop-fail-stub-');
    const failingServer = writeStubScript(
      stubDir,
      'failing-backend.mjs',
      [
        "process.stderr.write('fatal <boom> & exit\\n');",
        'process.exit(7);',
      ].join('\n'),
    );
    const paths = pathsWithServerEntry(portableRoot, failingServer);
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      env: cleanEnv(),
    });

    const result = await startDesktopApp(host, {
      paths,
      readyTimeoutMs: 5_000,
      shutdownGraceMs: 500,
    });

    expect(result.status).toBe('startup-failed');
    if (result.status !== 'startup-failed') {
      throw new Error(`expected startup-failed, got ${result.status}`);
    }
    const app = track(result.app);
    expect(result.error.message).toContain('退出码 7');

    const window = host.lastWindow();
    expect(window.loadCalls.length).toBeGreaterThanOrEqual(2);
    expect(window.loadCalls[0]).toContain(DATA_URL_PREFIX);
    const errorPageUrl = window.loadCalls[window.loadCalls.length - 1] ?? '';
    const html = decodeDataUrl(errorPageUrl);
    expect(html).toContain('潜读启动失败');
    expect(html).toContain('fatal &lt;boom&gt; &amp; exit');
    expect(html).not.toContain('<boom>');
    expect(html).toContain(join(portableRoot, 'data', 'logs'));
    expect(html).toContain(join(portableRoot, 'data'));

    const logsDir = join(portableRoot, 'data', 'logs');
    expect(readFileSync(join(logsDir, 'server.log'), 'utf8')).toContain(
      'fatal <boom> & exit',
    );
    expect(readFileSync(join(logsDir, 'desktop.log'), 'utf8')).toContain(
      '[desktop] backend startup failed',
    );

    window.simulateClose();
    const outcome = await app.whenExited();
    expect(outcome.appExitCode).toBe(0);
    expect(host.exitCodes).toEqual([0]);
  }, 20_000);

  it('includes captured backend output in the diagnostic page when the health check fails', async () => {
    const portableRoot = makeTempDir('qiandu-desktop-health-fail-');
    const stubDir = makeTempDir('qiandu-desktop-health-fail-stub-');
    const unhealthyServer = writeStubScript(
      stubDir,
      'unhealthy-backend.mjs',
      [
        "import { createServer } from 'node:http';",
        "process.stderr.write('health stub output <tail>\\n');",
        'const server = createServer((_req, res) => {',
        "  res.writeHead(503, { 'content-type': 'application/json' });",
        '  res.end(JSON.stringify({ error: "UNAVAILABLE" }));',
        '});',
        "server.listen(0, '127.0.0.1', () => {",
        '  const address = server.address();',
        "  const url = 'http://127.0.0.1:' + String(address.port);",
        "  process.send?.({ type: 'qiandu:ready', host: '127.0.0.1', port: address.port, url });",
        '});',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const paths = pathsWithServerEntry(portableRoot, unhealthyServer);
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      env: cleanEnv(),
    });

    const result = await startDesktopApp(host, {
      paths,
      preferredPort: 0,
      readyTimeoutMs: 5_000,
      healthTimeoutMs: 500,
      healthPollIntervalMs: 50,
      shutdownGraceMs: 500,
      forceKillWaitMs: 1_000,
    });

    expect(result.status).toBe('startup-failed');
    if (result.status !== 'startup-failed') {
      throw new Error(`expected startup-failed, got ${result.status}`);
    }
    const app = track(result.app);
    expect(result.error.message).toContain('健康检查失败');
    expect(result.error.message).toContain('HTTP 503');

    const window = host.lastWindow();
    const errorPageUrl = window.loadCalls[window.loadCalls.length - 1] ?? '';
    const html = decodeDataUrl(errorPageUrl);
    expect(html).toContain('潜读启动失败');
    expect(html).toContain('health check failed: HTTP 503');
    expect(html).toContain('health stub output &lt;tail&gt;');
    expect(html).not.toContain('<tail>');

    window.simulateClose();
    const outcome = await app.whenExited();
    expect(outcome.appExitCode).toBe(0);
    expect(host.exitCodes).toEqual([0]);
  }, 20_000);

  it('force kills a stubborn backend process tree when graceful shutdown times out', async () => {
    const portableRoot = makeTempDir('qiandu-desktop-stubborn-');
    const stubDir = makeTempDir('qiandu-desktop-stubborn-stub-');
    const markerPath = join(stubDir, 'shutdown-received.txt');
    const stubbornServer = writeStubScript(
      stubDir,
      'stubborn-backend.mjs',
      [
        "import { createServer } from 'node:http';",
        "import { writeFileSync } from 'node:fs';",
        'const server = createServer((req, res) => {',
        "  if (req.url === '/v1/health') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        '    res.end(JSON.stringify({ status: "ok" }));',
        '    return;',
        '  }',
        '  res.writeHead(200);',
        "  res.end('ok');",
        '});',
        "server.listen(0, '127.0.0.1', () => {",
        '  const address = server.address();',
        "  const url = 'http://127.0.0.1:' + String(address.port);",
        "  process.send?.({ type: 'qiandu:ready', host: '127.0.0.1', port: address.port, url });",
        '});',
        "process.on('message', (message) => {",
        "  if (message && message.type === 'qiandu:shutdown') {",
        "    writeFileSync(process.env.DESKTOP_STUB_MARKER ?? '', 'received');",
        '  }',
        '});',
        "process.on('SIGTERM', () => {});",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const paths = pathsWithServerEntry(portableRoot, stubbornServer);
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      env: cleanEnv({ DESKTOP_STUB_MARKER: markerPath }),
    });

    const result = await startDesktopApp(host, {
      paths,
      preferredPort: 0,
      readyTimeoutMs: 5_000,
      healthTimeoutMs: 3_000,
      shutdownGraceMs: 200,
      forceKillWaitMs: 3_000,
    });
    expect(result.status).toBe('running');
    if (result.status !== 'running') {
      throw new Error(`expected running, got ${result.status}`);
    }
    const app = track(result.app);
    const pid = app.backendPid;
    if (typeof pid !== 'number') {
      throw new Error('expected backend pid');
    }
    expect(isProcessAlive(pid)).toBe(true);

    const window = host.lastWindow();
    window.simulateClose();
    const outcome = await app.whenExited();

    expect(outcome.appExitCode).toBe(0);
    expect(outcome.forcedKill).toBe(true);
    expect(
      outcome.backendExitCode !== 0 || outcome.backendSignal !== null,
    ).toBe(true);
    expect(existsSync(markerPath)).toBe(true);
    expect(readFileSync(markerPath, 'utf8')).toBe('received');
    expect(await waitUntil(() => !isProcessAlive(pid), 3000)).toBe(true);
    expect(isProcessAlive(pid)).toBe(false);
    const desktopLog = readFileSync(
      join(portableRoot, 'data', 'logs', 'desktop.log'),
      'utf8',
    );
    expect(desktopLog).toContain('forcing process tree termination');
  }, 20_000);

  it.skipIf(process.platform === 'win32')(
    'force kills a stubborn backend and its same-group grandchild before exiting',
    async () => {
      const portableRoot = makeTempDir('qiandu-desktop-grandchild-');
      const stubDir = makeTempDir('qiandu-desktop-grandchild-stub-');
      const markerPath = join(stubDir, 'shutdown-received.txt');
      const pidPath = join(stubDir, 'pids.json');
      const stubbornServer = writeStubScript(
        stubDir,
        'stubborn-grandchild-backend.mjs',
        [
          "import { spawn } from 'node:child_process';",
          "import { createServer } from 'node:http';",
          "import { writeFileSync } from 'node:fs';",
          'const server = createServer((req, res) => {',
          "  if (req.url === '/v1/health') {",
          "    res.writeHead(200, { 'content-type': 'application/json' });",
          '    res.end(JSON.stringify({ status: "ok" }));',
          '    return;',
          '  }',
          '  res.writeHead(200);',
          "  res.end('ok');",
          '});',
          'const grandchild = spawn(',
          '  process.execPath,',
          "  ['-e', 'process.on(\"SIGTERM\", () => {}); setInterval(() => {}, 1000);'],",
          "  { stdio: 'ignore' },",
          ');',
          "grandchild.once('spawn', () => {",
          '  writeFileSync(',
          '    process.env.DESKTOP_STUB_PID_FILE ?? "",',
          '    JSON.stringify({ childPid: process.pid, grandchildPid: grandchild.pid }),',
          '  );',
          '});',
          "server.listen(0, '127.0.0.1', () => {",
          '  const address = server.address();',
          "  const url = 'http://127.0.0.1:' + String(address.port);",
          "  process.send?.({ type: 'qiandu:ready', host: '127.0.0.1', port: address.port, url });",
          '});',
          "process.on('message', (message) => {",
          "  if (message && message.type === 'qiandu:shutdown') {",
          "    writeFileSync(process.env.DESKTOP_STUB_MARKER ?? '', 'received');",
          '  }',
          '});',
          "process.on('SIGTERM', () => {});",
          'setInterval(() => {}, 1000);',
        ].join('\n'),
      );
      const paths = pathsWithServerEntry(portableRoot, stubbornServer);
      const host = new FakeHost({
        portableRootOverride: portableRoot,
        env: cleanEnv({
          DESKTOP_STUB_MARKER: markerPath,
          DESKTOP_STUB_PID_FILE: pidPath,
        }),
      });

      let grandchildPid: number | undefined;
      try {
        const result = await startDesktopApp(host, {
          paths,
          preferredPort: 0,
          readyTimeoutMs: 5_000,
          healthTimeoutMs: 3_000,
          shutdownGraceMs: 200,
          forceKillWaitMs: 3_000,
        });
        expect(result.status).toBe('running');
        if (result.status !== 'running') {
          throw new Error(`expected running, got ${result.status}`);
        }
        const app = track(result.app);
        const childPid = app.backendPid;
        if (typeof childPid !== 'number') {
          throw new Error('expected backend pid');
        }
        expect(await waitUntil(() => existsSync(pidPath), 3_000)).toBe(true);
        const recorded = JSON.parse(readFileSync(pidPath, 'utf8')) as {
          childPid: number;
          grandchildPid: number;
        };
        expect(recorded.childPid).toBe(childPid);
        grandchildPid = recorded.grandchildPid;
        expect(isProcessAlive(childPid)).toBe(true);
        expect(isProcessAlive(grandchildPid)).toBe(true);
        const grandchildPgid = Number(
          execFileSync('ps', ['-o', 'pgid=', '-p', String(grandchildPid)], {
            encoding: 'utf8',
          }).trim(),
        );
        expect(grandchildPgid).toBe(childPid);

        const window = host.lastWindow();
        window.simulateClose();
        const outcome = await app.whenExited();

        expect(outcome.appExitCode).toBe(0);
        expect(outcome.forcedKill).toBe(true);
        expect(existsSync(markerPath)).toBe(true);
        expectProcessGone(childPid);
        expectProcessGone(grandchildPid);
      } finally {
        if (grandchildPid !== undefined) {
          try {
            process.kill(grandchildPid, 'SIGKILL');
          } catch {
            // Already gone when the process-group wait succeeded.
          }
        }
      }
    },
    20_000,
  );

  it('defers before-quit until the backend has shut down gracefully', async () => {
    const portableRoot = makeTempDir('qiandu-desktop-beforequit-');
    const stubDir = makeTempDir('qiandu-desktop-beforequit-stub-');
    const minimalServer = writeStubScript(
      stubDir,
      'minimal-backend.mjs',
      [
        "import { createServer } from 'node:http';",
        'const server = createServer((req, res) => {',
        "  res.writeHead(200, { 'content-type': 'application/json' });",
        '  res.end(JSON.stringify({ status: "ok" }));',
        '});',
        "server.listen(0, '127.0.0.1', () => {",
        '  const address = server.address();',
        "  const url = 'http://127.0.0.1:' + String(address.port);",
        "  process.send?.({ type: 'qiandu:ready', host: '127.0.0.1', port: address.port, url });",
        '});',
        "process.on('message', (message) => {",
        "  if (message && message.type === 'qiandu:shutdown') {",
        '    server.close(() => process.exit(0));',
        '    setTimeout(() => process.exit(0), 50).unref();',
        '  }',
        '});',
      ].join('\n'),
    );
    const paths = pathsWithServerEntry(portableRoot, minimalServer);
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      env: cleanEnv(),
    });
    const result = await startDesktopApp(host, {
      paths,
      preferredPort: 0,
      readyTimeoutMs: 5_000,
      shutdownGraceMs: 2_000,
    });
    expect(result.status).toBe('running');
    if (result.status !== 'running') {
      throw new Error(`expected running, got ${result.status}`);
    }
    const app = track(result.app);

    let prevented = false;
    host.emitBeforeQuit({
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
    const outcome = await app.whenExited();
    expect(outcome).toEqual({
      appExitCode: 0,
      backendExitCode: 0,
      backendSignal: null,
      forcedKill: false,
    });
    expect(host.exitCodes).toEqual([0]);
  }, 20_000);

  it('gracefully stops the backend when the application reports all windows closed', async () => {
    const portableRoot = makeTempDir('qiandu-desktop-allclosed-');
    const stubDir = makeTempDir('qiandu-desktop-allclosed-stub-');
    const minimalServer = writeStubScript(
      stubDir,
      'minimal-backend.mjs',
      [
        "import { createServer } from 'node:http';",
        'const server = createServer((req, res) => {',
        "  res.writeHead(200, { 'content-type': 'application/json' });",
        '  res.end(JSON.stringify({ status: "ok" }));',
        '});',
        "server.listen(0, '127.0.0.1', () => {",
        '  const address = server.address();',
        "  const url = 'http://127.0.0.1:' + String(address.port);",
        "  process.send?.({ type: 'qiandu:ready', host: '127.0.0.1', port: address.port, url });",
        '});',
        "process.on('message', (message) => {",
        "  if (message && message.type === 'qiandu:shutdown') {",
        '    server.close(() => process.exit(0));',
        '    setTimeout(() => process.exit(0), 50).unref();',
        '  }',
        '});',
      ].join('\n'),
    );
    const paths = pathsWithServerEntry(portableRoot, minimalServer);
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      env: cleanEnv(),
    });
    const result = await startDesktopApp(host, {
      paths,
      preferredPort: 0,
      readyTimeoutMs: 5_000,
      shutdownGraceMs: 2_000,
    });
    expect(result.status).toBe('running');
    if (result.status !== 'running') {
      throw new Error(`expected running, got ${result.status}`);
    }
    const app = track(result.app);

    host.emitWindowAllClosed();
    const outcome = await app.whenExited();
    expect(outcome).toEqual({
      appExitCode: 0,
      backendExitCode: 0,
      backendSignal: null,
      forcedKill: false,
    });
    expect(host.exitCodes).toEqual([0]);
  }, 20_000);

  it('aborts backend health polling promptly when quit() runs during startup health checks', async () => {
    const portableRoot = makeTempDir('qiandu-desktop-abort-health-');
    const stubDir = makeTempDir('qiandu-desktop-abort-health-stub-');
    const minimalServer = writeStubScript(
      stubDir,
      'slow-health-backend.mjs',
      [
        "process.send?.({ type: 'qiandu:ready', host: '127.0.0.1', port: 45123, url: 'http://127.0.0.1:45123' });",
        "process.on('message', (message) => {",
        "  if (message && message.type === 'qiandu:shutdown') process.exit(0);",
        '});',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const paths = pathsWithServerEntry(portableRoot, minimalServer);
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      env: cleanEnv(),
    });

    let fetchCalls = 0;
    let firstSignal: AbortSignal | null = null;
    let firstFetchStarted!: () => void;
    const fetchStartedPromise = new Promise<void>((resolveStarted) => {
      firstFetchStarted = resolveStarted;
    });

    const fetchImpl: typeof fetch = async (_input, init) => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        firstSignal = init?.signal ?? null;
        firstFetchStarted();
      }
      return new Response(JSON.stringify({ status: 'starting' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    };

    const startPromise = startDesktopApp(host, {
      paths,
      preferredPort: 0,
      readyTimeoutMs: 5_000,
      healthTimeoutMs: 5_000,
      healthPollIntervalMs: 30,
      shutdownGraceMs: 2_000,
      fetchImpl,
    });

    await fetchStartedPromise;
    expect(firstSignal).not.toBeNull();
    host.lastWindow().simulateClose();
    const result = await startPromise;
    expect(result.status).toBe('startup-failed');
    if (result.status !== 'startup-failed') {
      throw new Error(`expected startup-failed, got ${result.status}`);
    }
    const outcome = await result.app.whenExited();
    expect(outcome.appExitCode).toBe(0);
    expect(firstSignal!.aborted).toBe(true);

    const callsAfterQuit = fetchCalls;
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    expect(fetchCalls).toBe(callsAfterQuit);
  }, 15_000);

  it('installs the minimal Chinese native menu, opens data dir, and runs silent background update check after startup', async () => {
    const portableRoot = makeTempDir('qiandu-desktop-menu-');
    const serverPath = ensureCompiledServer();
    const paths = pathsWithServerEntry(portableRoot, serverPath);

    let updateCheckHits = 0;
    const updateServer = createHttpServer((_req, res) => {
      updateCheckHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '0.1.0',
          tag: 'v0.1.0',
          assetName: 'Qiandu-0.1.0-win-x64-portable.zip',
          sha256: 'a'.repeat(64),
          size: 100,
          releaseNotes: '',
          publishedAt: '2026-12-23T00:00:00.000Z',
        }),
      );
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      updateServer.once('error', rejectListen);
      updateServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const updatePort = (updateServer.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((resolveClose) => {
          updateServer.close(() => resolveClose());
          updateServer.closeAllConnections?.();
        }),
    );

    let capturedMenu: readonly DesktopMenuItem[] = [];
    const openedPaths: string[] = [];
    const dialogs: string[] = [];

    const baseHost = new FakeHost({
      portableRootOverride: portableRoot,
      env: cleanEnv({
        QIANDU_UPDATE_URL: `http://127.0.0.1:${updatePort}/latest-win-x64.json`,
      }),
    });
    const host: DesktopHost = {
      isPackaged: baseHost.isPackaged,
      execPath: baseHost.execPath,
      platform: baseHost.platform,
      env: baseHost.env,
      devRepoRoot: baseHost.devRepoRoot,
      portableRootOverride: baseHost.portableRootOverride,
      appVersion: '0.1.0',
      updateFetchImpl: fetch,
      setPath: (name, path) => baseHost.setPath(name, path),
      requestSingleInstanceLock: () => baseHost.requestSingleInstanceLock(),
      onSecondInstance: (listener) => baseHost.onSecondInstance(listener),
      whenReady: () => baseHost.whenReady(),
      onWindowAllClosed: (listener) => baseHost.onWindowAllClosed(listener),
      onBeforeQuit: (listener) => baseHost.onBeforeQuit(listener),
      createMainWindow: () => baseHost.createMainWindow(),
      showMessageBox: async (options) => {
        dialogs.push(options.message);
        return 0;
      },
      openPath: (target) => {
        openedPaths.push(target);
        return '';
      },
      setApplicationMenu: (template) => {
        capturedMenu = template;
      },
      openExternal: (url) => baseHost.openExternal(url),
      quit: () => baseHost.quit(),
      exit: (code) => baseHost.exit(code),
    };

    const result = await startDesktopApp(host, {
      paths,
      preferredPort: 0,
      readyTimeoutMs: 10_000,
      healthTimeoutMs: 5_000,
    });
    expect(result.status).toBe('running');
    if (result.status !== 'running') {
      throw new Error(`expected running, got ${result.status}`);
    }
    track(result.app);

    expect(capturedMenu[0]?.label).toBe('帮助');
    const helpItems = capturedMenu[0]?.submenu ?? [];
    expect(helpItems[0]?.label).toBe('检查更新');
    expect(helpItems[2]?.label).toBe('打开数据目录');
    expect(helpItems[4]?.label).toBe('关于潜读（v0.1.0）');

    helpItems[2]?.click?.();
    expect(openedPaths).toEqual([paths.dataDir]);

    helpItems[4]?.click?.();
    expect(await waitUntil(() => dialogs.length > 0, 2_000)).toBe(true);
    expect(dialogs[0]).toContain('v0.1.0');

    expect(await waitUntil(() => updateCheckHits > 0, 3_000)).toBe(true);

    const outcome = await result.app.quit();
    expect(outcome.appExitCode).toBe(0);
  }, 15_000);

  it('aborts and awaits an in-flight startup update check before quitting', async () => {
    const portableRoot = makeTempDir('qiandu-desktop-quit-updater-');
    const serverPath = ensureCompiledServer();
    const paths = pathsWithServerEntry(portableRoot, serverPath);

    let checkStarted = false;
    let checkAborted = false;
    const updateServer = createHttpServer((req, res) => {
      checkStarted = true;
      req.on('close', () => {
        checkAborted = true;
        res.destroy();
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      updateServer.once('error', rejectListen);
      updateServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const updatePort = (updateServer.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((resolveClose) => {
          updateServer.close(() => resolveClose());
          updateServer.closeAllConnections?.();
        }),
    );

    const baseHost = new FakeHost({
      portableRootOverride: portableRoot,
      env: cleanEnv({
        QIANDU_UPDATE_URL: `http://127.0.0.1:${updatePort}/latest-win-x64.json`,
      }),
    });
    const host: DesktopHost = {
      isPackaged: baseHost.isPackaged,
      execPath: baseHost.execPath,
      platform: baseHost.platform,
      env: baseHost.env,
      devRepoRoot: baseHost.devRepoRoot,
      portableRootOverride: baseHost.portableRootOverride,
      appVersion: '0.1.0',
      updateFetchImpl: fetch,
      setPath: (name, path) => baseHost.setPath(name, path),
      requestSingleInstanceLock: () => baseHost.requestSingleInstanceLock(),
      onSecondInstance: (listener) => baseHost.onSecondInstance(listener),
      whenReady: () => baseHost.whenReady(),
      onWindowAllClosed: (listener) => baseHost.onWindowAllClosed(listener),
      onBeforeQuit: (listener) => baseHost.onBeforeQuit(listener),
      createMainWindow: () => baseHost.createMainWindow(),
      showMessageBox: async () => 0,
      openExternal: (url) => baseHost.openExternal(url),
      quit: () => baseHost.quit(),
      exit: (code) => baseHost.exit(code),
    };

    const result = await startDesktopApp(host, {
      paths,
      preferredPort: 0,
      readyTimeoutMs: 10_000,
      healthTimeoutMs: 5_000,
    });
    expect(result.status).toBe('running');
    if (result.status !== 'running') {
      throw new Error(`expected running, got ${result.status}`);
    }
    track(result.app);

    expect(await waitUntil(() => checkStarted, 3_000)).toBe(true);
    const outcome = await result.app.quit();
    expect(outcome.appExitCode).toBe(0);
    expect(await waitUntil(() => checkAborted, 2_000)).toBe(true);
  }, 15_000);

  it('extends startup wait to 300s during migrating lifecycle heartbeat and restores short timeout after migration_done', async () => {
    vi.useFakeTimers();
    try {
      const { EventEmitter } = await import('node:events');
      const portableRoot = makeTempDir('qiandu-desktop-migrate-timeout-');
      const paths = pathsWithServerEntry(
        portableRoot,
        join(portableRoot, 'fake-server.js'),
      );

      class FakeChild extends EventEmitter {
        stdout = new EventEmitter();
        stderr = new EventEmitter();
        pid = undefined;
        exitCode: number | null = null;
        signalCode: NodeJS.Signals | null = null;
        connected = true;
        send(msg: unknown) {
          if (
            typeof msg === 'object' &&
            msg !== null &&
            (msg as { type?: unknown }).type === 'qiandu:shutdown'
          ) {
            this.exitCode = 0;
            queueMicrotask(() => this.emit('close', 0, null));
          }
          return true;
        }
        kill() {
          this.exitCode = 0;
          this.emit('close', 0, null);
          return true;
        }
      }

      const fakeChild = new FakeChild();
      const host = new FakeHost({ portableRootOverride: portableRoot });

      const startPromise = startDesktopApp(host, {
        paths,
        preferredPort: 0,
        readyTimeoutMs: 30_000,
        healthTimeoutMs: 5_000,
        spawnProcess: (() => fakeChild) as unknown as typeof nodeSpawn,
        fetchImpl: async () =>
          new Response(JSON.stringify({ status: 'ok' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });

      // Allow async preamble (whenReady/presentLoadingPage/isLocalPortAvailable) to attach listener.
      await vi.advanceTimersByTimeAsync(100);

      // Signal migration started.
      fakeChild.emit('message', {
        channel: 'qiandu:lifecycle',
        status: 'migrating',
        fromVersion: 18,
        toVersion: 19,
      });

      // Advance well past the normal 30s timeout — must NOT be killed.
      await vi.advanceTimersByTimeAsync(45_000);
      expect(fakeChild.exitCode).toBeNull();

      // Emit ready at 45s -> startup succeeds cleanly.
      fakeChild.emit('message', {
        type: 'qiandu:ready',
        host: '127.0.0.1',
        port: 41234,
        url: 'http://127.0.0.1:41234',
        authMode: 'none',
        schemaVersion: 19,
      });
      await vi.advanceTimersByTimeAsync(50);

      const result = await startPromise;
      expect(result.status).toBe('running');
      if (result.status === 'running') {
        await result.app.quit();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('distinguishes migrating timeout from normal timeout and restores short timeout after migration_done', async () => {
    vi.useFakeTimers();
    try {
      const { EventEmitter } = await import('node:events');

      const runScenario = async (emitMigrationDone: boolean) => {
        const portableRoot = makeTempDir('qiandu-desktop-migrate-expire-');
        const paths = pathsWithServerEntry(
          portableRoot,
          join(portableRoot, 'fake-server.js'),
        );
        class FakeChild extends EventEmitter {
          stdout = new EventEmitter();
          stderr = new EventEmitter();
          pid = undefined;
          exitCode: number | null = null;
          signalCode: NodeJS.Signals | null = null;
          connected = true;
          send() {
            return true;
          }
          kill() {
            this.exitCode = 0;
            queueMicrotask(() => this.emit('close', 0, null));
            return true;
          }
        }
        const fakeChild = new FakeChild();
        const host = new FakeHost({ portableRootOverride: portableRoot });
        const startPromise = startDesktopApp(host, {
          paths,
          preferredPort: 0,
          readyTimeoutMs: 1_000,
          healthTimeoutMs: 500,
          spawnProcess: (() => fakeChild) as unknown as typeof nodeSpawn,
        });
        await vi.advanceTimersByTimeAsync(50);
        fakeChild.emit('message', {
          channel: 'qiandu:lifecycle',
          status: 'migrating',
          fromVersion: 18,
          toVersion: 19,
        });
        if (emitMigrationDone) {
          fakeChild.emit('message', {
            channel: 'qiandu:lifecycle',
            status: 'migration_done',
            fromVersion: 18,
            toVersion: 19,
          });
          await vi.advanceTimersByTimeAsync(1_100);
        } else {
          await vi.advanceTimersByTimeAsync(300_100);
        }
        // Flush raceWithTimeout after terminateChildAfterFailure kills fakeChild.
        await vi.advanceTimersByTimeAsync(500);
        const res = await startPromise;
        return res;
      };

      const doneRes = await runScenario(true);
      expect(doneRes.status).toBe('startup-failed');
      if (doneRes.status === 'startup-failed') {
        expect(doneRes.error.message).toContain('启动超时');
        expect(doneRes.error.message).not.toContain('迁移');
      }

      const migratingRes = await runScenario(false);
      expect(migratingRes.status).toBe('startup-failed');
      if (migratingRes.status === 'startup-failed') {
        expect(migratingRes.error.message).toContain('迁移');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles persistent qiandu:host-update-action IPC messages after startup and closes without prompting', async () => {
    const { EventEmitter } = await import('node:events');
    const portableRoot = makeTempDir('qiandu-desktop-ipc-actions-');
    const paths = pathsWithServerEntry(
      portableRoot,
      join(portableRoot, 'fake-server.js'),
    );
    const sentMessages: unknown[] = [];

    class FakeChild extends EventEmitter {
      stdout = new EventEmitter();
      stderr = new EventEmitter();
      pid = undefined;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      connected = true;
      send(msg: unknown) {
        sentMessages.push(msg);
        if (
          typeof msg === 'object' &&
          msg !== null &&
          (msg as { type?: unknown }).type === 'qiandu:shutdown'
        ) {
          this.exitCode = 0;
          setImmediate(() => this.emit('close', 0, null));
        }
        return true;
      }
      kill() {
        this.exitCode = 0;
        this.emit('close', 0, null);
        return true;
      }
    }

    const fakeChild = new FakeChild();
    const dialogs: string[] = [];
    const baseHost = new FakeHost({ portableRootOverride: portableRoot });
    const host: DesktopHost = {
      isPackaged: baseHost.isPackaged,
      execPath: baseHost.execPath,
      platform: baseHost.platform,
      env: baseHost.env,
      devRepoRoot: baseHost.devRepoRoot,
      portableRootOverride: baseHost.portableRootOverride,
      appVersion: '0.1.0',
      updateFetchImpl: async () => new Response('nope', { status: 500 }),
      setPath: (name, path) => baseHost.setPath(name, path),
      requestSingleInstanceLock: () => baseHost.requestSingleInstanceLock(),
      onSecondInstance: (listener) => baseHost.onSecondInstance(listener),
      whenReady: () => baseHost.whenReady(),
      onWindowAllClosed: (listener) => baseHost.onWindowAllClosed(listener),
      onBeforeQuit: (listener) => baseHost.onBeforeQuit(listener),
      createMainWindow: () => baseHost.createMainWindow(),
      showMessageBox: async (options) => {
        dialogs.push(options.title);
        return 0;
      },
      openExternal: (url) => baseHost.openExternal(url),
      quit: () => baseHost.quit(),
      exit: (code) => baseHost.exit(code),
    };

    const startPromise = startDesktopApp(host, {
      paths,
      preferredPort: 0,
      readyTimeoutMs: 5_000,
      healthTimeoutMs: 2_000,
      spawnProcess: (() => fakeChild) as unknown as typeof nodeSpawn,
      fetchImpl: async () =>
        new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    await waitUntil(() => fakeChild.listenerCount('message') > 0, 2_000);
    fakeChild.emit('message', {
      type: 'qiandu:ready',
      host: '127.0.0.1',
      port: 41235,
      url: 'http://127.0.0.1:41235',
      authMode: 'none',
      schemaVersion: 18,
    });

    const result = await startPromise;
    expect(result.status).toBe('running');
    if (result.status !== 'running') {
      throw new Error(`expected running, got ${result.status}`);
    }
    track(result.app);

    // Wait for initial state push to child.
    expect(
      sentMessages.some(
        (m) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { channel?: unknown }).channel === 'qiandu:host-update',
      ),
    ).toBe(true);

    // Emit actions AFTER ready (must still be handled by persistent listener).
    // apply_and_restart when nothing is staged must be ignored (no quit).
    fakeChild.emit('message', {
      channel: 'qiandu:host-update-action',
      action: 'apply_and_restart',
    });
    fakeChild.emit('message', {
      channel: 'qiandu:host-update-action',
      action: 'cancel',
    });
    fakeChild.emit('message', {
      channel: 'qiandu:host-update-action',
      action: 'dismiss_error',
    });
    expect(baseHost.exitCodes).toEqual([]);
    expect(dialogs).toEqual([]);

    // Closing window quits immediately with zero close-prompt dialog.
    baseHost.lastWindow().simulateClose();
    const outcome = await result.app.whenExited();
    expect(outcome.appExitCode).toBe(0);
    expect(dialogs).toEqual([]);
  });

  it('pushes pre-staged update state on startup, quits without close prompt, and applies staged update on apply_and_restart IPC action', async () => {
    const { EventEmitter } = await import('node:events');
    const { mkdirSync, readdirSync, writeFileSync } = await import('node:fs');
    const { DesktopUpdater } = await import('./updater.ts');
    const launchSpy = vi
      .spyOn(DesktopUpdater.prototype, 'launchPreparedHelper')
      .mockResolvedValue(undefined);
    try {
      const runWithStaged = async (triggerApplyAction: boolean) => {
        const portableRoot = makeTempDir('qiandu-desktop-staged-ipc-');
        const paths = pathsWithServerEntry(
          portableRoot,
          join(portableRoot, 'fake-server.js'),
        );
        const updaterDir = join(paths.dataDir, 'updater');
        const stagingRoot = join(updaterDir, 'staging', '9.9.9');
        mkdirSync(stagingRoot, { recursive: true });
        writeFileSync(
          join(updaterDir, 'staged.json'),
          JSON.stringify({
            version: '9.9.9',
            tag: 'v9.9.9',
            assetName: 'Qiandu-9.9.9-win-x64-portable.zip',
            sha256: 'a'.repeat(64),
            zipPath: join(updaterDir, 'downloads', 'Qiandu-9.9.9.zip'),
            stagingContainerDir: stagingRoot,
            stagingRoot,
            releasePageUrl: 'https://github.com/example/qiandu/releases/v9.9.9',
            stagedAt: '2026-12-26T08:00:00.000Z',
          }),
        );

        const sentMessages: Array<Record<string, unknown>> = [];
        class FakeChild extends EventEmitter {
          stdout = new EventEmitter();
          stderr = new EventEmitter();
          pid = undefined;
          exitCode: number | null = null;
          signalCode: NodeJS.Signals | null = null;
          connected = true;
          send(msg: unknown) {
            if (typeof msg === 'object' && msg !== null) {
              sentMessages.push(msg as Record<string, unknown>);
              if ((msg as { type?: unknown }).type === 'qiandu:shutdown') {
                this.exitCode = 0;
                setImmediate(() => this.emit('close', 0, null));
              }
            }
            return true;
          }
          kill() {
            this.exitCode = 0;
            this.emit('close', 0, null);
            return true;
          }
        }

        const fakeChild = new FakeChild();
        const dialogs: string[] = [];
        const baseHost = new FakeHost({
          portableRootOverride: portableRoot,
          execPath: join(portableRoot, 'Qiandu.exe'),
        });
        const host: DesktopHost = {
          isPackaged: baseHost.isPackaged,
          execPath: baseHost.execPath,
          platform: baseHost.platform,
          env: baseHost.env,
          devRepoRoot: baseHost.devRepoRoot,
          portableRootOverride: baseHost.portableRootOverride,
          appVersion: '0.1.0',
          updateFetchImpl: async () => new Response('nope', { status: 500 }),
          setPath: (name, path) => baseHost.setPath(name, path),
          requestSingleInstanceLock: () => baseHost.requestSingleInstanceLock(),
          onSecondInstance: (listener) => baseHost.onSecondInstance(listener),
          whenReady: () => baseHost.whenReady(),
          onWindowAllClosed: (listener) => baseHost.onWindowAllClosed(listener),
          onBeforeQuit: (listener) => baseHost.onBeforeQuit(listener),
          createMainWindow: () => baseHost.createMainWindow(),
          showMessageBox: async (options) => {
            dialogs.push(options.title);
            return 0;
          },
          openExternal: (url) => baseHost.openExternal(url),
          quit: () => baseHost.quit(),
          exit: (code) => baseHost.exit(code),
        };

        const startPromise = startDesktopApp(host, {
          paths,
          preferredPort: 0,
          readyTimeoutMs: 5_000,
          healthTimeoutMs: 2_000,
          spawnProcess: (() => fakeChild) as unknown as typeof nodeSpawn,
          fetchImpl: async () =>
            new Response(JSON.stringify({ status: 'ok' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        });
        await waitUntil(() => fakeChild.listenerCount('message') > 0, 2_000);
        fakeChild.emit('message', {
          type: 'qiandu:ready',
          host: '127.0.0.1',
          port: 41236,
          url: 'http://127.0.0.1:41236',
          authMode: 'none',
          schemaVersion: 18,
        });

        const result = await startPromise;
        expect(result.status).toBe('running');
        if (result.status !== 'running') {
          throw new Error(`expected running, got ${result.status}`);
        }
        track(result.app);

        const stateMsg = sentMessages.find(
          (m) => m.channel === 'qiandu:host-update',
        );
        expect(stateMsg?.state).toMatchObject({
          phase: 'staged',
          version: '9.9.9',
        });

        if (triggerApplyAction) {
          fakeChild.emit('message', {
            channel: 'qiandu:host-update-action',
            action: 'apply_and_restart',
          });
        } else {
          baseHost.lastWindow().simulateClose();
        }
        const outcome = await result.app.whenExited();
        expect(outcome.appExitCode).toBe(0);
        expect(dialogs).toEqual([]);
        expect(baseHost.exitCodes).toEqual([0]);
        return updaterDir;
      };

      // Closing window with staged update must NOT prompt or install.
      const closeUpdaterDir = await runWithStaged(false);
      expect(
        readdirSync(closeUpdaterDir).some((f) => f.startsWith('apply-update.')),
      ).toBe(false);
      expect(launchSpy).not.toHaveBeenCalled();

      // apply_and_restart IPC action must quit cleanly and materialize + launch the helper.
      const applyUpdaterDir = await runWithStaged(true);
      expect(
        readdirSync(applyUpdaterDir).some((f) => f.startsWith('apply-update.')),
      ).toBe(true);
      expect(launchSpy).toHaveBeenCalledTimes(1);
    } finally {
      launchSpy.mockRestore();
    }
  });

  it('waits for replace helper startup handshake before stopping backend, and aborts exit cleanly on prepare failure, spawn error, or handshake timeout', async () => {
    const { EventEmitter } = await import('node:events');
    const { mkdirSync, readdirSync, writeFileSync } = await import('node:fs');
    const { DesktopUpdater } = await import('./updater.ts');

    const setupStagedApp = async (options?: {
      handshakeTimeoutMs?: number;
      showDialog?: (
        dialog: Parameters<NonNullable<DesktopHost['showMessageBox']>>[0],
      ) => Promise<number>;
    }) => {
      const portableRoot = makeTempDir('qiandu-desktop-handshake-');
      const paths = pathsWithServerEntry(
        portableRoot,
        join(portableRoot, 'fake-server.js'),
      );
      const updaterDir = join(paths.dataDir, 'updater');
      const stagingRoot = join(updaterDir, 'staging', '9.9.9');
      mkdirSync(stagingRoot, { recursive: true });
      writeFileSync(
        join(updaterDir, 'staged.json'),
        JSON.stringify({
          version: '9.9.9',
          tag: 'v9.9.9',
          assetName: 'Qiandu-9.9.9-win-x64-portable.zip',
          sha256: 'a'.repeat(64),
          zipPath: join(updaterDir, 'downloads', 'Qiandu-9.9.9.zip'),
          stagingContainerDir: stagingRoot,
          stagingRoot,
          releasePageUrl: 'https://github.com/example/qiandu/releases/v9.9.9',
          stagedAt: '2026-12-28T00:00:00.000Z',
        }),
      );

      const timeline: string[] = [];
      const sentMessages: Array<Record<string, unknown>> = [];
      const dialogs: Array<{
        type: string;
        title: string;
        message: string;
        detail?: string;
        buttons: readonly string[];
      }> = [];
      let trayDestroyed = false;

      class FakeChild extends EventEmitter {
        stdout = new EventEmitter();
        stderr = new EventEmitter();
        pid = 55667;
        exitCode: number | null = null;
        signalCode: NodeJS.Signals | null = null;
        connected = true;
        send(msg: unknown) {
          if (typeof msg === 'object' && msg !== null) {
            const rec = msg as Record<string, unknown>;
            sentMessages.push(rec);
            if (rec.type === 'qiandu:shutdown') {
              timeline.push('backend:shutdown');
              this.exitCode = 0;
              setImmediate(() => this.emit('close', 0, null));
            }
          }
          return true;
        }
        kill() {
          this.exitCode = 0;
          this.emit('close', 0, null);
          return true;
        }
      }

      const fakeChild = new FakeChild();
      const baseHost = new FakeHost({
        portableRootOverride: portableRoot,
        execPath: join(portableRoot, 'Qiandu.exe'),
      });
      const host: DesktopHost = {
        isPackaged: baseHost.isPackaged,
        execPath: baseHost.execPath,
        platform: baseHost.platform,
        env: baseHost.env,
        devRepoRoot: baseHost.devRepoRoot,
        portableRootOverride: baseHost.portableRootOverride,
        appVersion: '0.1.0',
        updateFetchImpl: async () => new Response('nope', { status: 500 }),
        setPath: (name, path) => baseHost.setPath(name, path),
        requestSingleInstanceLock: () => baseHost.requestSingleInstanceLock(),
        onSecondInstance: (listener) => baseHost.onSecondInstance(listener),
        whenReady: () => baseHost.whenReady(),
        onWindowAllClosed: (listener) => baseHost.onWindowAllClosed(listener),
        onBeforeQuit: (listener) => baseHost.onBeforeQuit(listener),
        createMainWindow: () => baseHost.createMainWindow(),
        createTray: () => ({
          setContextMenu: () => undefined,
          setToolTip: () => undefined,
          onClick: () => undefined,
          destroy: () => {
            trayDestroyed = true;
            timeline.push('tray:destroy');
          },
        }),
        showMessageBox: (dialogOptions) => {
          dialogs.push(dialogOptions);
          return options?.showDialog?.(dialogOptions) ?? Promise.resolve(0);
        },
        openExternal: (url) => baseHost.openExternal(url),
        quit: () => baseHost.quit(),
        exit: (code) => {
          timeline.push(`host:exit:${code}`);
          baseHost.exit(code);
        },
      };

      const startPromise = startDesktopApp(host, {
        paths,
        preferredPort: 0,
        readyTimeoutMs: 5_000,
        healthTimeoutMs: 2_000,
        ...(options?.handshakeTimeoutMs !== undefined
          ? { handshakeTimeoutMs: options.handshakeTimeoutMs }
          : {}),
        handshakePollIntervalMs: 10,
        spawnProcess: (() => fakeChild) as unknown as typeof nodeSpawn,
        fetchImpl: async () =>
          new Response(JSON.stringify({ status: 'ok' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      await waitUntil(() => fakeChild.listenerCount('message') > 0, 2_000);
      fakeChild.emit('message', {
        type: 'qiandu:ready',
        host: '127.0.0.1',
        port: 41240,
        url: 'http://127.0.0.1:41240',
        authMode: 'none',
        schemaVersion: 22,
      });

      const result = await startPromise;
      expect(result.status).toBe('running');
      if (result.status !== 'running') {
        throw new Error(`expected running, got ${result.status}`);
      }
      track(result.app);

      return {
        app: result.app,
        baseHost,
        updaterDir,
        timeline,
        sentMessages,
        dialogs,
        fakeChild,
        isTrayDestroyed: () => trayDestroyed,
      };
    };

    // Case 1: Normal handshake completes strictly BEFORE backend shutdown, tray destroy, and exit.
    {
      const s = await setupStagedApp();
      const launchSpy = vi
        .spyOn(DesktopUpdater.prototype, 'launchPreparedHelper')
        .mockImplementation(async () => {
          expect(s.timeline).not.toContain('backend:shutdown');
          s.timeline.push('helper:handshake');
        });
      try {
        s.fakeChild.emit('message', {
          channel: 'qiandu:host-update-action',
          action: 'apply_and_restart',
        });
        const outcome = await s.app.whenExited();
        expect(outcome.appExitCode).toBe(0);
        expect(s.timeline.indexOf('helper:handshake')).toBeGreaterThan(-1);
        expect(s.timeline.indexOf('helper:handshake')).toBeLessThan(
          s.timeline.indexOf('backend:shutdown'),
        );
        expect(s.timeline.indexOf('backend:shutdown')).toBeLessThan(
          s.timeline.indexOf('tray:destroy'),
        );
        expect(s.timeline.indexOf('tray:destroy')).toBeLessThan(
          s.timeline.indexOf('host:exit:0'),
        );
        expect(s.dialogs).toEqual([]);
      } finally {
        launchSpy.mockRestore();
      }
    }

    // Case 2: Prepare failure aborts exit, keeps backend & tray alive, emits error IPC, shows native error dialog.
    {
      const s = await setupStagedApp();
      const prepareSpy = vi
        .spyOn(DesktopUpdater.prototype, 'preparePendingInstallHelper')
        .mockImplementationOnce(() => {
          throw new Error('磁盘空间不足');
        });
      try {
        s.fakeChild.emit('message', {
          channel: 'qiandu:host-update-action',
          action: 'apply_and_restart',
        });
        expect(await waitUntil(() => s.dialogs.length === 1, 2_000)).toBe(true);
        expect(s.timeline).not.toContain('backend:shutdown');
        expect(s.isTrayDestroyed()).toBe(false);
        expect(s.baseHost.exitCodes).toEqual([]);
        expect(s.dialogs[0]?.type).toBe('error');
        expect(s.dialogs[0]?.detail).toContain('磁盘空间不足');
        expect(s.dialogs[0]?.detail).toContain(s.updaterDir);
        expect(s.dialogs[0]?.detail).toContain(
          'https://github.com/example/qiandu/releases/v9.9.9',
        );
        const errorStateMsg = [...s.sentMessages]
          .reverse()
          .find(
            (m) =>
              m.channel === 'qiandu:host-update' &&
              (m.state as { phase?: string } | undefined)?.phase === 'error',
          );
        expect(errorStateMsg?.state).toMatchObject({
          phase: 'error',
          version: '9.9.9',
          releasePageUrl: 'https://github.com/example/qiandu/releases/v9.9.9',
        });

        // Subsequent normal quit must work cleanly without trying to install again.
        const outcome = await s.app.quit();
        expect(outcome.appExitCode).toBe(0);
        expect(s.baseHost.exitCodes).toEqual([0]);
      } finally {
        prepareSpy.mockRestore();
      }
    }

    // Case 3: Spawn error aborts exit cleanly and keeps backend alive.
    {
      const s = await setupStagedApp();
      const launchSpy = vi
        .spyOn(DesktopUpdater.prototype, 'launchPreparedHelper')
        .mockRejectedValueOnce(new Error('无法启动更新替换器：ENOENT'));
      try {
        s.fakeChild.emit('message', {
          channel: 'qiandu:host-update-action',
          action: 'apply_and_restart',
        });
        expect(await waitUntil(() => s.dialogs.length === 1, 2_000)).toBe(true);
        expect(s.timeline).not.toContain('backend:shutdown');
        expect(s.baseHost.exitCodes).toEqual([]);
        expect(s.dialogs[0]?.detail).toContain('ENOENT');
        expect(s.dialogs[0]?.detail).toContain(s.updaterDir);
        expect(
          s.sentMessages.some(
            (m) =>
              m.channel === 'qiandu:host-update' &&
              (m.state as { phase?: string } | undefined)?.phase === 'error',
          ),
        ).toBe(true);
      } finally {
        launchSpy.mockRestore();
      }
    }

    // Case 4: Handshake timeout aborts exit, removes stale handshake marker, emits error state, and shows native dialog.
    {
      let releaseDialog!: (choice: number) => void;
      const pendingDialog = new Promise<number>((resolve) => {
        releaseDialog = resolve;
      });
      const s = await setupStagedApp({
        handshakeTimeoutMs: 60,
        showDialog: () => pendingDialog,
      });
      const updaterReplace = await import('./updater-replace.ts');
      const spawnSpy = vi
        .spyOn(updaterReplace, 'spawnReplaceHelper')
        .mockImplementationOnce(() => {
          return Object.assign(new EventEmitter(), {
            exitCode: null,
            signalCode: null,
            kill: vi.fn(),
            unref: vi.fn(),
          }) as unknown as ReturnType<typeof nodeSpawn>;
        });
      try {
        s.fakeChild.emit('message', {
          channel: 'qiandu:host-update-action',
          action: 'apply_and_restart',
        });
        expect(await waitUntil(() => s.dialogs.length === 1, 2_000)).toBe(true);
        expect(s.timeline).not.toContain('backend:shutdown');
        expect(s.baseHost.exitCodes).toEqual([]);
        expect(s.dialogs[0]?.detail).toContain('超时');
        expect(s.dialogs[0]?.detail).toContain(s.updaterDir);
        expect(s.dialogs[0]?.detail).toContain(
          'https://github.com/example/qiandu/releases/v9.9.9',
        );
        expect(existsSync(join(s.updaterDir, 'helper-handshake.json'))).toBe(
          false,
        );
        expect(
          readdirSync(s.updaterDir).some((f) => f.startsWith('apply-update.')),
        ).toBe(true);
        const subsequentQuit = s.app.quit();
        const quitStarted = await waitUntil(
          () => s.timeline.includes('backend:shutdown'),
          500,
        );
        if (!quitStarted) releaseDialog(0);
        expect(quitStarted).toBe(true);
        await subsequentQuit;
        releaseDialog(0);
      } finally {
        spawnSpy.mockRestore();
      }
    }
  });

  it('keeps backend alive and hides window when tray residency toggle is ON, and shuts down cleanly on tray Quit or when toggle is OFF', async () => {
    const portableRoot = makeTempDir('qiandu-tray-portable-');
    const paths = resolvePortablePaths({
      isPackaged: true,
      execPath: join(portableRoot, 'Qiandu.exe'),
      platform: 'linux',
    });

    interface FakeTrayMenuItem {
      label?: string;
      type?: 'normal' | 'separator' | 'checkbox';
      checked?: boolean;
      click?: () => void;
    }

    const { EventEmitter } = await import('node:events');
    const createScenario = async () => {
      const sentIpc: unknown[] = [];
      let menuItems: FakeTrayMenuItem[] = [];
      let trayDestroyed = false;
      let trayClick: (() => void) | null = null;

      class FakeChild extends EventEmitter {
        pid = 99123;
        connected = true;
        exitCode: number | null = null;
        signalCode: NodeJS.Signals | null = null;
        stdout = new EventEmitter();
        stderr = new EventEmitter();
        send(message: unknown) {
          sentIpc.push(message);
          if (
            typeof message === 'object' &&
            message !== null &&
            (message as { type?: string }).type === 'qiandu:shutdown'
          ) {
            this.exitCode = 0;
            this.connected = false;
            setImmediate(() => this.emit('close', 0, null));
          }
          return true;
        }
        kill() {
          this.exitCode = 0;
          this.emit('close', 0, null);
          return true;
        }
      }

      const fakeChild = new FakeChild();
      const baseHost = new FakeHost({
        portableRootOverride: portableRoot,
        execPath: join(portableRoot, 'Qiandu.exe'),
      });
      const host = {
        ...baseHost,
        isPackaged: baseHost.isPackaged,
        execPath: baseHost.execPath,
        platform: baseHost.platform,
        env: baseHost.env,
        devRepoRoot: baseHost.devRepoRoot,
        portableRootOverride: baseHost.portableRootOverride,
        setPath: (
          name: 'userData' | 'sessionData' | 'crashDumps' | 'logs',
          path: string,
        ) => baseHost.setPath(name, path),
        requestSingleInstanceLock: () => baseHost.requestSingleInstanceLock(),
        onSecondInstance: (listener: () => void) =>
          baseHost.onSecondInstance(listener),
        whenReady: () => baseHost.whenReady(),
        onWindowAllClosed: (listener: () => void) =>
          baseHost.onWindowAllClosed(listener),
        onBeforeQuit: (listener: (event: { preventDefault(): void }) => void) =>
          baseHost.onBeforeQuit(listener),
        createMainWindow: () => baseHost.createMainWindow(),
        openExternal: (url: string) => baseHost.openExternal(url),
        quit: () => baseHost.quit(),
        exit: (code: number) => baseHost.exit(code),
        createTray: () => ({
          setContextMenu: (items: readonly FakeTrayMenuItem[]) => {
            menuItems = [...items];
          },
          setToolTip: () => undefined,
          onClick: (listener: () => void) => {
            trayClick = listener;
          },
          destroy: () => {
            trayDestroyed = true;
          },
        }),
      } as DesktopHost;

      const startPromise = startDesktopApp(host, {
        paths,
        preferredPort: 0,
        readyTimeoutMs: 5_000,
        healthTimeoutMs: 2_000,
        spawnProcess: (() => fakeChild) as unknown as typeof nodeSpawn,
        fetchImpl: async () =>
          new Response(JSON.stringify({ status: 'ok' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      await waitUntil(() => fakeChild.listenerCount('message') > 0, 2_000);
      fakeChild.emit('message', {
        type: 'qiandu:ready',
        host: '127.0.0.1',
        port: 41237,
        url: 'http://127.0.0.1:41237',
        authMode: 'none',
        schemaVersion: 22,
      });

      const result = await startPromise;
      expect(result.status).toBe('running');
      if (result.status !== 'running') {
        throw new Error(`expected running, got ${result.status}`);
      }
      track(result.app);

      return {
        app: result.app,
        baseHost,
        sentIpc,
        getMenu: () => menuItems,
        isTrayDestroyed: () => trayDestroyed,
        clickTray: () => trayClick?.(),
      };
    };

    // Session 1: toggle ON -> window close hides window & keeps backend running.
    const s1 = await createScenario();
    const toggleOn = s1
      .getMenu()
      .find((item) => item.label?.includes('关窗时驻留后台托盘'));
    expect(toggleOn).toBeDefined();
    expect(toggleOn?.checked).toBe(false);
    toggleOn?.click?.();
    const win1 = s1.baseHost.lastWindow();
    const showBefore = win1.showCount;
    win1.simulateClose();
    expect(win1.hideCount).toBe(1);
    expect(s1.sentIpc).not.toContainEqual({ type: 'qiandu:shutdown' });
    expect(s1.baseHost.exitCodes).toEqual([]);

    // Clicking tray restores and focuses main window.
    s1.clickTray();
    expect(win1.showCount).toBe(showBefore + 1);
    expect(win1.focusCount).toBeGreaterThanOrEqual(1);

    // Tray Quit stops backend child cleanly and destroys tray.
    const quitItem = s1
      .getMenu()
      .find((item) => item.label?.includes('彻底退出潜读'));
    expect(quitItem).toBeDefined();
    quitItem?.click?.();
    const outcome1 = await s1.app.whenExited();
    expect(outcome1.appExitCode).toBe(0);
    expect(s1.sentIpc).toContainEqual({ type: 'qiandu:shutdown' });
    expect(s1.isTrayDestroyed()).toBe(true);

    // Session 2: persisted ON preference reloads, toggling OFF restores close-to-quit.
    const s2 = await createScenario();
    const persistedToggle = s2
      .getMenu()
      .find((item) => item.label?.includes('关窗时驻留后台托盘'));
    expect(persistedToggle?.checked).toBe(true);
    persistedToggle?.click?.();
    const win2 = s2.baseHost.lastWindow();
    win2.simulateClose();
    const outcome2 = await s2.app.whenExited();
    expect(outcome2.appExitCode).toBe(0);
    expect(win2.hideCount).toBe(0);
    expect(s2.sentIpc).toContainEqual({ type: 'qiandu:shutdown' });
    expect(s2.isTrayDestroyed()).toBe(true);
  });

  it('hot-restarts real backend between loopback none and 0.0.0.0 password with loopback silent pairing and preserves password hash across disable/re-enable', async () => {
    const waitUntilAsync = async (
      predicate: () => Promise<boolean> | boolean,
      timeoutMs: number,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return true;
        await new Promise((resolveWait) => setTimeout(resolveWait, 25));
      }
      return await predicate();
    };
    const portableRoot = makeTempDir('qiandu-desktop-lan-hot-');
    const paths = pathsWithServerEntry(portableRoot, ensureCompiledServer());
    const catalog = await startCatalogStub();
    const host = new FakeHost({
      portableRootOverride: portableRoot,
      env: cleanEnv({ QIANDU_PI_CATALOG_REGISTRY_URL: catalog.url }),
    });
    const startRes = await startDesktopApp(host, {
      paths,
      preferredPort: 0,
      readyTimeoutMs: 25_000,
      healthTimeoutMs: 10_000,
      shutdownGraceMs: 5_000,
    });
    expect(startRes.status).toBe('running');
    if (startRes.status !== 'running') {
      throw new Error(`expected running, got ${startRes.status}`);
    }
    track(startRes.app);

    const win = host.lastWindow();
    const firstUrl = startRes.app.backendUrl!;
    const firstPid = startRes.app.backendPid;
    expect(firstUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // Wait for initial qiandu:host-lan state push to settle.
    expect(
      await waitUntilAsync(async () => {
        const res = await fetch(`${firstUrl}/v1/system/host-lan`);
        if (!res.ok) return false;
        const body = (await res.json()) as {
          state: {
            supported: boolean;
            enabled: boolean;
            requiresPasswordSetup: boolean;
          };
        };
        return body.state.supported === true && body.state.enabled === false;
      }, 5_000),
    ).toBe(true);

    const initLanBody = (await (
      await fetch(`${firstUrl}/v1/system/host-lan`)
    ).json()) as {
      state: {
        supported: boolean;
        enabled: boolean;
        requiresPasswordSetup: boolean;
      };
    };
    expect(initLanBody.state.requiresPasswordSetup).toBe(true);

    // Enable without password on first-time setup must NOT restart and must report lastError.
    const noPwRes = await fetch(`${firstUrl}/v1/system/host-lan/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'enable' }),
    });
    expect(noPwRes.status).toBe(202);
    expect(
      await waitUntilAsync(async () => {
        const res = await fetch(`${firstUrl}/v1/system/host-lan`);
        if (!res.ok) return false;
        const body = (await res.json()) as {
          state: { lastError: string | null };
        };
        return (
          typeof body.state.lastError === 'string' &&
          body.state.lastError.length > 0
        );
      }, 5_000),
    ).toBe(true);
    expect(startRes.app.backendPid).toBe(firstPid);

    // First-time enable with password hot-restarts to 0.0.0.0 + password and loads #pair=<token>.
    const password = 'DesktopLanPassword123!';
    const loadedCountBeforeEnable = win.loadCalls.length;
    const enableRes = await fetch(`${firstUrl}/v1/system/host-lan/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'enable', password }),
    });
    expect(enableRes.status).toBe(202);

    expect(
      await waitUntilAsync(
        () =>
          win.loadCalls.length > loadedCountBeforeEnable &&
          win.loadCalls.at(-1)!.includes('/#pair='),
        20_000,
      ),
    ).toBe(true);
    const lanUrl = startRes.app.backendUrl!;
    const pairLoadedUrl = win.loadCalls.at(-1)!;
    const rawToken = decodeURIComponent(pairLoadedUrl.split('/#pair=')[1]!);
    expect(startRes.app.backendPid).not.toBe(firstPid);

    // Unauthenticated access to protected route is blocked (401).
    const unauthRes = await fetch(`${lanUrl}/v1/system/host-lan`);
    expect(unauthRes.status).toBe(401);

    // desktop-settings.json persists lanAccessEnabled:true and NEVER stores plaintext password.
    const { readFileSync } = await import('node:fs');
    const settingsRaw = readFileSync(
      join(paths.dataDir, 'desktop-settings.json'),
      'utf8',
    );
    expect(settingsRaw).not.toContain(password);
    expect(JSON.parse(settingsRaw)).toMatchObject({ lanAccessEnabled: true });

    // Consume loopback pairing token -> receives HttpOnly session cookie.
    const consumeRes = await fetch(`${lanUrl}/v1/auth/pair-consume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rawToken, deviceLabel: 'Desktop Window' }),
    });
    expect(consumeRes.status).toBe(200);
    const setCookie = consumeRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    const cookiePair = setCookie.split(';')[0]!;

    // Authenticated host-lan state reports enabled:true, requiresPasswordSetup:false.
    const lanStateRes = await fetch(`${lanUrl}/v1/system/host-lan`, {
      headers: { cookie: cookiePair },
    });
    expect(lanStateRes.status).toBe(200);
    const lanStateBody = (await lanStateRes.json()) as {
      state: {
        enabled: boolean;
        requiresPasswordSetup: boolean;
        restarting: boolean;
      };
    };
    expect(lanStateBody.state).toMatchObject({
      enabled: true,
      requiresPasswordSetup: false,
      restarting: false,
    });

    // Disable LAN -> hot-restarts back to 127.0.0.1 + none and preserves password hash!
    const loadedCountBeforeDisable = win.loadCalls.length;
    const disableRes = await fetch(`${lanUrl}/v1/system/host-lan/action`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookiePair,
      },
      body: JSON.stringify({ action: 'disable' }),
    });
    expect(disableRes.status).toBe(202);

    expect(
      await waitUntilAsync(async () => {
        if (win.loadCalls.length <= loadedCountBeforeDisable) return false;
        const url = startRes.app.backendUrl!;
        try {
          const res = await fetch(`${url}/v1/system/host-lan`);
          if (!res.ok) return false;
          const body = (await res.json()) as {
            state: {
              enabled: boolean;
              requiresPasswordSetup: boolean;
              restarting: boolean;
            };
          };
          return !body.state.enabled && !body.state.restarting;
        } catch {
          return false;
        }
      }, 20_000),
    ).toBe(true);

    const disabledUrl = startRes.app.backendUrl!;
    const afterDisableState = (await (
      await fetch(`${disabledUrl}/v1/system/host-lan`)
    ).json()) as {
      state: { enabled: boolean; requiresPasswordSetup: boolean };
    };
    expect(afterDisableState.state.enabled).toBe(false);
    expect(afterDisableState.state.requiresPasswordSetup).toBe(false);

    // Re-enable WITHOUT password reuses persisted password hash and silently pairs again.
    const loadedCountBeforeReenable = win.loadCalls.length;
    const reenableRes = await fetch(
      `${disabledUrl}/v1/system/host-lan/action`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'enable' }),
      },
    );
    expect(reenableRes.status).toBe(202);
    expect(
      await waitUntilAsync(
        () =>
          win.loadCalls.length > loadedCountBeforeReenable &&
          win.loadCalls.at(-1)!.includes('/#pair='),
        20_000,
      ),
    ).toBe(true);
    const reenableUrl = startRes.app.backendUrl!;
    const reenableUnauth = await fetch(`${reenableUrl}/v1/system/host-lan`);
    expect(reenableUnauth.status).toBe(401);

    const exit = await startRes.app.quit();
    expect(exit.appExitCode).toBe(0);
  }, 60_000);

  it('rolls back lanAccessEnabled and surfaces lastError when hot-restart backend spawn fails', async () => {
    const { EventEmitter } = await import('node:events');
    const { existsSync, readFileSync } = await import('node:fs');
    const portableRoot = makeTempDir('qiandu-desktop-lan-rollback-');
    const paths = pathsWithServerEntry(
      portableRoot,
      join(portableRoot, 'fake-server.js'),
    );
    let spawnCount = 0;

    class FakeChild extends EventEmitter {
      stdout = new EventEmitter();
      stderr = new EventEmitter();
      pid = undefined;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      connected = true;
      readonly sent: Record<string, unknown>[] = [];
      send(msg: unknown) {
        if (typeof msg === 'object' && msg !== null) {
          this.sent.push(msg as Record<string, unknown>);
          if ((msg as { type?: unknown }).type === 'qiandu:shutdown') {
            this.exitCode = 0;
            setImmediate(() => this.emit('close', 0, null));
          }
        }
        return true;
      }
      kill() {
        this.exitCode = 0;
        this.emit('close', 0, null);
        return true;
      }
    }

    const children: FakeChild[] = [];
    const spawnFake = (() => {
      spawnCount += 1;
      const child = new FakeChild();
      children.push(child);
      if (spawnCount === 2) {
        // Fail the hot-restart target spawn immediately.
        setImmediate(() => {
          child.exitCode = 1;
          child.emit('close', 1, null);
        });
      } else {
        // Initial launch (1) and rollback launch (3) succeed.
        setImmediate(() => {
          child.emit('message', {
            type: 'qiandu:ready',
            host: '127.0.0.1',
            port: 3799,
            url: 'http://127.0.0.1:3799',
            authMode: 'none',
            schemaVersion: 22,
          });
        });
      }
      return child;
    }) as unknown as typeof nodeSpawn;

    const host = new FakeHost({ portableRootOverride: portableRoot });
    const startRes = await startDesktopApp(host, {
      paths,
      preferredPort: 0,
      readyTimeoutMs: 5_000,
      healthTimeoutMs: 2_000,
      spawnProcess: spawnFake,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('/v1/system/host-lan')) {
          return new Response(
            JSON.stringify({
              state: {
                supported: true,
                enabled: false,
                restarting: false,
                requiresPasswordSetup: false,
                lastError: null,
                updatedAt: '2026-12-29T06:00:00.000Z',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    expect(startRes.status).toBe('running');
    if (startRes.status !== 'running') {
      throw new Error(`expected running, got ${startRes.status}`);
    }
    track(startRes.app);

    children[0]!.emit('message', {
      channel: 'qiandu:host-lan-action',
      action: 'enable',
    });

    await waitUntil(() => children.length >= 3, 5_000);
    await waitUntil(
      () =>
        children[2]!.sent.some(
          (m) =>
            m.channel === 'qiandu:host-lan' &&
            typeof m.state === 'object' &&
            m.state !== null &&
            (m.state as { enabled?: boolean; lastError?: string | null })
              .enabled === false &&
            typeof (m.state as { lastError?: string | null }).lastError ===
              'string',
        ),
      5_000,
    );

    // Settings file was NOT flipped to enabled:true.
    if (existsSync(join(paths.dataDir, 'desktop-settings.json'))) {
      const persisted = JSON.parse(
        readFileSync(join(paths.dataDir, 'desktop-settings.json'), 'utf8'),
      ) as { lanAccessEnabled?: boolean };
      expect(persisted.lanAccessEnabled).not.toBe(true);
    }

    const exit = await startRes.app.quit();
    expect(exit.appExitCode).toBe(0);
  });
});
