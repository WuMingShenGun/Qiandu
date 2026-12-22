import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface BrowserErrorEvent {
  readonly kind: 'console.error' | 'pageerror' | 'static.http';
  readonly message: string;
  readonly timestamp: string;
}

interface BrowserWarningEvent {
  readonly message: string;
  readonly timestamp: string;
}

interface CdpResponse {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: number; readonly message?: string };
}

interface LoadEventWaiter {
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

interface LaunchOptions {
  readonly width?: number;
  readonly height?: number;
  readonly launchTimeoutMs?: number;
}

interface LaunchedBrowserProcess {
  readonly proc: ChildProcess;
  readonly userDataDir: string;
  readonly browserWsUrl: string;
  readonly debugOrigin: string;
}

const STANDARD_CHROMIUM_PATHS = [
  '/snap/bin/chromium',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
] as const;

const PATH_CANDIDATES = [
  'chromium',
  'chromium-browser',
  'google-chrome',
] as const;

export function detectChromiumBinary(): string {
  const envBin = process.env.QIANDU_CHROMIUM_BIN?.trim();
  if (envBin) {
    if (!existsSync(envBin)) {
      throw new Error(
        `QIANDU_CHROMIUM_BIN points to a missing executable: ${envBin}`,
      );
    }
    return envBin;
  }

  for (const name of PATH_CANDIDATES) {
    const res = spawnSync('which', [name], { encoding: 'utf8' });
    const found =
      res.status === 0 ? res.stdout.trim().split('\n')[0]?.trim() : '';
    if (found && existsSync(found)) {
      return found;
    }
  }

  for (const candidate of STANDARD_CHROMIUM_PATHS) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    'Unable to locate Chromium binary. Install chromium/google-chrome or set QIANDU_CHROMIUM_BIN.',
  );
}

function formatRemoteObject(obj: Record<string, unknown>): string {
  if (typeof obj.description === 'string' && obj.description.length > 0) {
    return obj.description;
  }
  if ('value' in obj && obj.value !== undefined) {
    return typeof obj.value === 'string'
      ? obj.value
      : JSON.stringify(obj.value);
  }
  return typeof obj.type === 'string' ? `[${obj.type}]` : '[object]';
}

function killProcessGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && typeof proc.pid === 'number') {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // Fallback to killing child directly if process group does not exist.
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Ignore if process already exited.
  }
}

function isProcessRunning(proc: ChildProcess): boolean {
  return proc.exitCode === null && proc.signalCode === null;
}

function waitForProcessExit(
  proc: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (!isProcessRunning(proc)) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolveExit) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolveExit(true);
    };
    const timer = setTimeout(() => {
      proc.off('exit', onExit);
      resolveExit(!isProcessRunning(proc));
    }, timeoutMs);
    proc.once('exit', onExit);
  });
}

interface ActiveBrowserEntry {
  readonly proc: ChildProcess;
  readonly userDataDir: string;
}

const activeBrowsers = new Set<ActiveBrowserEntry>();
let cleanupHandlersInstalled = false;

function cleanupActiveBrowsersSync(): void {
  for (const entry of [...activeBrowsers]) {
    activeBrowsers.delete(entry);
    if (isProcessRunning(entry.proc)) {
      killProcessGroup(entry.proc, 'SIGKILL');
    }
    try {
      rmSync(entry.userDataDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup during abrupt process exit.
    }
  }
}

function installBrowserCleanupHandlers(): void {
  if (cleanupHandlersInstalled) return;
  cleanupHandlersInstalled = true;
  process.on('exit', cleanupActiveBrowsersSync);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      cleanupActiveBrowsersSync();
      // Preserve host runner shutdown hooks when present; otherwise terminate cleanly.
      if (process.listenerCount(signal) <= 1) {
        process.exit(signal === 'SIGINT' ? 130 : 143);
      }
    });
  }
}

function registerActiveBrowser(
  proc: ChildProcess,
  userDataDir: string,
): ActiveBrowserEntry {
  installBrowserCleanupHandlers();
  const entry: ActiveBrowserEntry = { proc, userDataDir };
  activeBrowsers.add(entry);
  proc.once('exit', () => {
    activeBrowsers.delete(entry);
  });
  return entry;
}

async function terminateBrowserProcess(
  proc: ChildProcess,
  userDataDir: string,
  force = false,
): Promise<void> {
  for (const entry of activeBrowsers) {
    if (entry.proc === proc) {
      activeBrowsers.delete(entry);
      break;
    }
  }
  if (isProcessRunning(proc)) {
    if (force) {
      killProcessGroup(proc, 'SIGKILL');
      await waitForProcessExit(proc, 1_500);
    } else {
      killProcessGroup(proc, 'SIGTERM');
      const exitedGracefully = await waitForProcessExit(proc, 3_000);
      if (!exitedGracefully && isProcessRunning(proc)) {
        killProcessGroup(proc, 'SIGKILL');
        await waitForProcessExit(proc, 1_500);
      }
    }
  }
  rmSync(userDataDir, { recursive: true, force: true });
}

async function launchBrowserProcess(
  options?: LaunchOptions,
): Promise<LaunchedBrowserProcess> {
  const chromiumBin = detectChromiumBinary();
  const userDataDir = mkdtempSync(join(tmpdir(), 'qiandu-e2e-chrome-'));
  const width = options?.width ?? 1440;
  const height = options?.height ?? 900;
  const timeoutMs = options?.launchTimeoutMs ?? 20_000;

  let proc: ChildProcess | null = null;

  try {
    proc = spawn(
      chromiumBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-background-networking',
        '--disable-default-apps',
        '--disable-extensions',
        '--disable-sync',
        '--metrics-recording-only',
        '--mute-audio',
        '--no-first-run',
        `--window-size=${width},${height}`,
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) => !name.startsWith('QIANDU_'),
          ),
        ),
        detached: process.platform !== 'win32',
      },
    );
    const child = proc;
    registerActiveBrowser(child, userDataDir);

    const browserWsUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let stderrBuf = '';
      const cleanupListeners = (): void => {
        clearTimeout(timer);
        child.stderr?.off('data', onData);
        child.off('error', onError);
        child.off('exit', onExit);
      };

      const timer = setTimeout(() => {
        cleanupListeners();
        killProcessGroup(child, 'SIGKILL');
        rejectUrl(
          new Error(
            `Timed out waiting for Chromium DevTools endpoint. Stderr:\n${stderrBuf}`,
          ),
        );
      }, timeoutMs);

      const onData = (chunk: Buffer | string) => {
        stderrBuf += chunk.toString();
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match && match[1]) {
          cleanupListeners();
          // Drain stderr continuously so >64 KiB output can never deadlock Chromium.
          child.stderr?.resume();
          resolveUrl(match[1]);
        }
      };

      const onError = (err: Error) => {
        cleanupListeners();
        rejectUrl(err);
      };

      const onExit = (code: number | null) => {
        cleanupListeners();
        rejectUrl(
          new Error(
            `Chromium exited early (code=${String(code)}). Stderr:\n${stderrBuf}`,
          ),
        );
      };

      child.stderr?.on('data', onData);
      child.once('error', onError);
      child.once('exit', onExit);
    });

    return {
      proc: child,
      userDataDir,
      browserWsUrl,
      debugOrigin: new URL(browserWsUrl).origin.replace(/^ws:/, 'http:'),
    };
  } catch (error) {
    if (proc) {
      await terminateBrowserProcess(proc, userDataDir, true);
    } else {
      rmSync(userDataDir, { recursive: true, force: true });
    }
    throw error;
  }
}

async function connectCdpSocket(url: string): Promise<WebSocket> {
  return new Promise<WebSocket>((resolveWs, rejectWs) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      rejectWs(new Error('Timed out connecting to Chromium CDP WebSocket.'));
    }, 10_000);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolveWs(socket);
    });
    socket.addEventListener('error', (err) => {
      clearTimeout(timer);
      rejectWs(new Error(`CDP WebSocket error: ${String(err)}`));
    });
  });
}

class CdpConnection {
  private readonly ws: WebSocket;
  private readonly pending = new Map<
    number,
    {
      readonly resolve: (val: Record<string, unknown>) => void;
      readonly reject: (err: Error) => void;
    }
  >();
  private nextId = 0;
  private closed = false;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const text =
        typeof event.data === 'string' ? event.data : String(event.data);
      let msg: CdpResponse;
      try {
        msg = JSON.parse(text) as CdpResponse;
      } catch {
        return;
      }
      if (typeof msg.id !== 'number') return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(
          new Error(
            `CDP error (${msg.error.code ?? 'unknown'}): ${msg.error.message ?? 'Unknown error'}`,
          ),
        );
      } else {
        entry.resolve(msg.result ?? {});
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        entry.reject(new Error('CDP WebSocket closed unexpectedly.'));
      }
      this.pending.clear();
    });
  }

  send(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error(`CDP session closed before ${method}.`));
    }
    const id = (this.nextId += 1);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP command timed out: ${method}`));
        }
      }, 30_000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of this.pending) {
      entry.reject(new Error('CDP session closed.'));
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      // Ignore WebSocket teardown error.
    }
  }
}

export class CdpBrowser {
  private readonly ws: WebSocket;
  private readonly dispose: () => Promise<void>;
  private readonly errors: BrowserErrorEvent[] = [];
  private readonly warnings: BrowserWarningEvent[] = [];
  private readonly pending = new Map<
    number,
    {
      readonly resolve: (val: Record<string, unknown>) => void;
      readonly reject: (err: Error) => void;
    }
  >();
  private readonly loadEventWaiters = new Set<LoadEventWaiter>();
  private nextId = 0;
  private closed = false;

  private constructor(ws: WebSocket, dispose: () => Promise<void>) {
    this.ws = ws;
    this.dispose = dispose;

    this.ws.addEventListener('message', (event) => {
      const text =
        typeof event.data === 'string' ? event.data : String(event.data);
      let msg: CdpResponse;
      try {
        msg = JSON.parse(text) as CdpResponse;
      } catch {
        return;
      }

      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) {
          return;
        }
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(
            new Error(
              `CDP error (${msg.error.code ?? 'unknown'}): ${msg.error.message ?? 'Unknown error'}`,
            ),
          );
        } else {
          entry.resolve(msg.result ?? {});
        }
        return;
      }

      if (msg.method === 'Page.loadEventFired') {
        for (const waiter of [...this.loadEventWaiters]) {
          this.loadEventWaiters.delete(waiter);
          waiter.resolve();
        }
        return;
      }

      if (msg.method === 'Page.javascriptDialogOpening' && msg.params) {
        const dialogType =
          typeof msg.params.type === 'string' ? msg.params.type : 'dialog';
        const dialogMsg =
          typeof msg.params.message === 'string' ? msg.params.message : '';
        this.errors.push({
          kind: 'pageerror',
          message: `Unexpected native JS dialog (${dialogType}): ${dialogMsg}`,
          timestamp: new Date().toISOString(),
        });
        void this.send('Page.handleJavaScriptDialog', { accept: false }).catch(
          () => undefined,
        );
        return;
      }

      if (msg.method === 'Network.responseReceived' && msg.params) {
        const response = msg.params.response as
          { readonly url?: string; readonly status?: number } | undefined;
        const urlStr = response?.url;
        const status = response?.status;
        if (
          typeof urlStr === 'string' &&
          typeof status === 'number' &&
          status >= 400
        ) {
          try {
            const parsed = new URL(urlStr);
            const isApiRoute =
              parsed.pathname === '/v1' || parsed.pathname.startsWith('/v1/');
            if (!isApiRoute && parsed.pathname !== '/favicon.ico') {
              this.errors.push({
                kind: 'static.http',
                message: `Static asset HTTP ${status}: ${urlStr}`,
                timestamp: new Date().toISOString(),
              });
            }
          } catch {
            // Ignore non-URL schemes.
          }
        }
        return;
      }

      if (msg.method === 'Runtime.consoleAPICalled' && msg.params) {
        const type = msg.params.type;
        if (type === 'error' || type === 'assert') {
          const args = Array.isArray(msg.params.args)
            ? (msg.params.args as Record<string, unknown>[])
            : [];
          const rendered = args.map(formatRemoteObject).join(' ');
          this.errors.push({
            kind: 'console.error',
            message:
              rendered ||
              (type === 'assert'
                ? 'console.assert failed'
                : 'console.error (empty)'),
            timestamp: new Date().toISOString(),
          });
        } else if (type === 'warning') {
          const args = Array.isArray(msg.params.args)
            ? (msg.params.args as Record<string, unknown>[])
            : [];
          const rendered = args.map(formatRemoteObject).join(' ');
          if (rendered) {
            this.warnings.push({
              message: rendered,
              timestamp: new Date().toISOString(),
            });
          }
        }
      } else if (msg.method === 'Runtime.exceptionThrown' && msg.params) {
        const details = msg.params.exceptionDetails as
          | {
              readonly text?: string;
              readonly exception?: Record<string, unknown>;
            }
          | undefined;
        const message = details?.exception
          ? formatRemoteObject(details.exception)
          : (details?.text ?? 'Uncaught page exception');
        this.errors.push({
          kind: 'pageerror',
          message,
          timestamp: new Date().toISOString(),
        });
      }
    });

    this.ws.addEventListener('close', () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error('CDP WebSocket closed unexpectedly.'));
      }
      this.pending.clear();
      for (const waiter of [...this.loadEventWaiters]) {
        this.loadEventWaiters.delete(waiter);
        waiter.reject(
          new Error('CDP WebSocket closed while waiting for page load.'),
        );
      }
    });
  }

  static async launch(options?: LaunchOptions): Promise<CdpBrowser> {
    const width = options?.width ?? 1440;
    const height = options?.height ?? 900;
    const browser = await launchBrowserProcess(options);
    let ws: WebSocket | null = null;

    try {
      let targetWsUrl: string | null = null;

      // Reuse the initial about:blank page tab from /json/list when present instead of spawning a redundant tab.
      const listRes = await fetch(`${browser.debugOrigin}/json/list`);
      if (listRes.ok) {
        const targets = (await listRes.json()) as Array<{
          type?: string;
          url?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const blankTarget = targets.find(
          (t) =>
            t.type === 'page' &&
            t.url === 'about:blank' &&
            typeof t.webSocketDebuggerUrl === 'string',
        );
        const anyPageTarget = targets.find(
          (t) =>
            t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string',
        );
        targetWsUrl =
          blankTarget?.webSocketDebuggerUrl ??
          anyPageTarget?.webSocketDebuggerUrl ??
          null;
      }

      if (!targetWsUrl) {
        const newRes = await fetch(
          `${browser.debugOrigin}/json/new?about:blank`,
          {
            method: 'PUT',
          },
        );
        if (newRes.ok) {
          const target = (await newRes.json()) as {
            webSocketDebuggerUrl?: string;
          };
          targetWsUrl = target.webSocketDebuggerUrl ?? null;
        }
      }

      if (!targetWsUrl) {
        throw new Error(
          'Could not obtain a Chromium page target WebSocket URL.',
        );
      }

      ws = await connectCdpSocket(targetWsUrl);
      return await CdpBrowser.fromSocket(
        ws,
        () => terminateBrowserProcess(browser.proc, browser.userDataDir),
        width,
        height,
      );
    } catch (error) {
      if (ws) {
        try {
          ws.close();
        } catch {
          // Ignore teardown error.
        }
      }
      await terminateBrowserProcess(browser.proc, browser.userDataDir, true);
      throw error;
    }
  }

  /** @internal */
  static async fromSocket(
    ws: WebSocket,
    dispose: () => Promise<void>,
    width: number,
    height: number,
  ): Promise<CdpBrowser> {
    const page = new CdpBrowser(ws, dispose);
    try {
      await page.initialize(width, height);
      return page;
    } catch (error) {
      await page.close();
      throw error;
    }
  }

  private async initialize(width: number, height: number): Promise<void> {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Network.enable');
    await this.send('DOM.enable');
    await this.onNewDocument(
      'if (typeof performance !== "undefined" && typeof performance.setResourceTimingBufferSize === "function") { performance.setResourceTimingBufferSize(2000); }',
    );
    await this.setViewport(width, height);
  }

  private prepareLoadEventWait(
    label: string,
    timeoutMs = 15_000,
  ): { readonly promise: Promise<void>; readonly cleanup: () => void } {
    let waiter: LoadEventWaiter | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (waiter !== null) {
        this.loadEventWaiters.delete(waiter);
        waiter = null;
      }
    };

    const promise = new Promise<void>((resolve, reject) => {
      waiter = {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      this.loadEventWaiters.add(waiter);
      timer = setTimeout(() => {
        const active = waiter;
        cleanup();
        if (active) {
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for Page.loadEventFired (${label}).`,
            ),
          );
        }
      }, timeoutMs);
    });

    return { promise, cleanup };
  }

  send(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return Promise.reject(new Error(`CDP session closed before ${method}.`));
    }
    const id = (this.nextId += 1);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP command timed out: ${method}`));
        }
      }, 30_000);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  async onNewDocument(source: string): Promise<void> {
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source });
  }

  async setViewport(width: number, height: number): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  async setOffline(offline: boolean): Promise<void> {
    await this.send('Network.emulateNetworkConditions', {
      offline,
      latency: 0,
      downloadThroughput: offline ? 0 : -1,
      uploadThroughput: offline ? 0 : -1,
    });
  }

  async pressKey(key: 'Tab' | 'Enter' | 'Escape'): Promise<void> {
    const code = key === 'Tab' ? 'Tab' : key === 'Enter' ? 'Enter' : 'Escape';
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code,
      windowsVirtualKeyCode: key === 'Tab' ? 9 : key === 'Enter' ? 13 : 27,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: key === 'Tab' ? 9 : key === 'Enter' ? 13 : 27,
    });
  }

  async navigate(url: string): Promise<void> {
    const loadWait = this.prepareLoadEventWait(`navigate ${url}`, 15_000);
    try {
      await this.send('Page.navigate', { url });
      await loadWait.promise;
    } finally {
      loadWait.cleanup();
    }
    await this.waitFor(
      `document ready for ${url}`,
      `document.readyState === 'complete'`,
      15_000,
    );
  }

  async reload(): Promise<void> {
    const loadWait = this.prepareLoadEventWait('reload', 15_000);
    try {
      await this.send('Page.reload', { ignoreCache: false });
      await loadWait.promise;
    } finally {
      loadWait.cleanup();
    }
    await this.waitFor(
      'document ready after reload',
      `document.readyState === 'complete'`,
      15_000,
    );
  }

  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });

    const exceptionDetails = result.exceptionDetails as
      | {
          readonly text?: string;
          readonly exception?: Record<string, unknown>;
        }
      | undefined;
    if (exceptionDetails) {
      const detail = exceptionDetails.exception
        ? formatRemoteObject(exceptionDetails.exception)
        : (exceptionDetails.text ?? 'Evaluation exception');
      throw new Error(`Browser evaluate failed: ${detail}`);
    }

    const remoteObj = result.result as { readonly value?: T } | undefined;
    return remoteObj?.value as T;
  }

  async waitFor(
    description: string,
    predicateExpression: string,
    timeoutMs = 15_000,
    pollIntervalMs = 20,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown = null;
    while (Date.now() < deadline) {
      try {
        const ok = await this.evaluate<boolean>(
          `Promise.resolve(${predicateExpression}).then(Boolean)`,
        );
        if (ok) {
          return;
        }
      } catch (err) {
        lastError = err;
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    const diag = await this.evaluate<string>(
      `JSON.stringify({ href: location.href, bodyPreview: (document.body?.innerText || '').slice(0, 400) })`,
    ).catch(() => '<unavailable>');
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for: ${description}\nPage diagnostic: ${diag}${lastError ? `\nLast eval error: ${String(lastError)}` : ''}`,
    );
  }

  async wheel(deltaY: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: 400,
      y: 400,
      deltaX: 0,
      deltaY,
    });
  }

  async clickPoint(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  }

  getErrors(): readonly BrowserErrorEvent[] {
    return [...this.errors];
  }

  getWarnings(): readonly BrowserWarningEvent[] {
    return [...this.warnings];
  }

  assertZeroErrors(context: string): void {
    if (this.errors.length > 0) {
      const formatted = this.errors
        .map((e) => `  [${e.kind}] ${e.message}`)
        .join('\n');
      throw new Error(
        `Browser console/page errors detected (${context}):\n${formatted}`,
      );
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    // Immediately reject and clear all pending CDP calls and load waiters (clears all 30s timers).
    for (const [, entry] of this.pending) {
      entry.reject(new Error('CDP session closed.'));
    }
    this.pending.clear();
    for (const waiter of [...this.loadEventWaiters]) {
      this.loadEventWaiters.delete(waiter);
      waiter.reject(new Error('CDP session closed.'));
    }

    try {
      this.ws.close();
    } catch {
      // Ignore WebSocket teardown error.
    }

    await this.dispose();
  }
}

export class CdpBrowserHost {
  private readonly proc: ChildProcess;
  private readonly userDataDir: string;
  private readonly browserWsUrl: string;
  private readonly browser: CdpConnection;
  private closed = false;

  private constructor(
    proc: ChildProcess,
    userDataDir: string,
    browserWsUrl: string,
    browser: CdpConnection,
  ) {
    this.proc = proc;
    this.userDataDir = userDataDir;
    this.browserWsUrl = browserWsUrl;
    this.browser = browser;
  }

  static async launch(options?: {
    readonly width?: number;
    readonly height?: number;
    readonly launchTimeoutMs?: number;
  }): Promise<CdpBrowserHost> {
    const browserProcess = await launchBrowserProcess(options);
    try {
      const ws = await connectCdpSocket(browserProcess.browserWsUrl);
      return new CdpBrowserHost(
        browserProcess.proc,
        browserProcess.userDataDir,
        browserProcess.browserWsUrl,
        new CdpConnection(ws),
      );
    } catch (error) {
      await terminateBrowserProcess(
        browserProcess.proc,
        browserProcess.userDataDir,
        true,
      );
      throw error;
    }
  }

  async createPage(options?: {
    readonly width?: number;
    readonly height?: number;
  }): Promise<CdpBrowser> {
    if (this.closed) {
      throw new Error('CDP browser host is closed.');
    }
    const width = options?.width ?? 1440;
    const height = options?.height ?? 900;
    const created = await this.browser.send('Target.createBrowserContext');
    const browserContextId = created.browserContextId;
    if (typeof browserContextId !== 'string' || !browserContextId) {
      throw new Error('Could not create Chromium browser context.');
    }
    let page: CdpBrowser | undefined;
    try {
      const target = await this.browser.send('Target.createTarget', {
        url: 'about:blank',
        browserContextId,
      });
      const targetId = target.targetId;
      if (typeof targetId !== 'string' || !targetId) {
        throw new Error('Could not create Chromium page target.');
      }
      const pageUrl = new URL(this.browserWsUrl);
      pageUrl.pathname = `/devtools/page/${encodeURIComponent(targetId)}`;
      const ws = await connectCdpSocket(pageUrl.toString());
      page = await CdpBrowser.fromSocket(
        ws,
        async () => {
          try {
            await this.browser.send('Target.disposeBrowserContext', {
              browserContextId,
            });
          } catch {
            // Host shutdown or an already-disposed context already released it.
          }
        },
        width,
        height,
      );
      return page;
    } catch (error) {
      if (page) {
        await page.close();
      } else {
        try {
          await this.browser.send('Target.disposeBrowserContext', {
            browserContextId,
          });
        } catch {
          // Preserve the original creation error.
        }
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.browser.close();
    await terminateBrowserProcess(this.proc, this.userDataDir);
  }
}
