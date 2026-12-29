import { spawn as defaultSpawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import {
  DESKTOP_HOST,
  DESKTOP_LAN_HOST,
  DEFAULT_PREFERRED_PORT,
  buildBackendEnv,
  preparePortableDirectories,
  resolvePortablePaths,
  type PortablePaths,
} from './portable-paths.ts';
import {
  readDesktopSettings,
  updateDesktopSettings,
} from './desktop-settings.ts';
import {
  htmlToDataUrl,
  renderErrorPageHtml,
  renderLoadingPageHtml,
} from './diagnostic-pages.ts';
import { classifyNavigation } from './navigation.ts';
import {
  buildChineseHelpMenuTemplate,
  type DesktopMenuItem,
} from './desktop-menu.ts';
import {
  DesktopUpdater,
  type DesktopMessageBoxOptions,
  type HostUpdateAction,
  type HostUpdateState,
} from './updater.ts';
import {
  createTrayController,
  type DesktopTrayController,
  type DesktopTrayHandle,
} from './tray-adapter.ts';
import type { MaterializedReplaceHelper } from './updater-replace.ts';

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const MIGRATING_READY_TIMEOUT_MS = 300_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
const DEFAULT_HEALTH_POLL_INTERVAL_MS = 60;
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const DEFAULT_FORCE_KILL_WAIT_MS = 3_000;
const OUTPUT_TAIL_LIMIT = 16_384;
const TASKKILL_TIMEOUT_MS = 5_000;
const PROCESS_GROUP_EXIT_MIN_WAIT_MS = 250;
const PROCESS_GROUP_EXIT_MAX_WAIT_MS = 1_000;
const PROCESS_GROUP_EXIT_POLL_MS = 10;

export interface DesktopWindow {
  loadURL(url: string): Promise<void> | void;
  show(): void;
  hide?(): void;
  focus(): void;
  restore(): void;
  isMinimized(): boolean;
  setWindowOpenHandler(handler: (url: string) => 'allow' | 'deny'): void;
  onWillNavigate(handler: (url: string) => boolean): void;
  onClose?(listener: (event: { preventDefault(): void }) => void): void;
  onClosed(listener: () => void): void;
}

export interface DesktopHost {
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly resourcesPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly devRepoRoot?: string;
  readonly portableRootOverride?: string;
  readonly appVersion?: string;
  readonly updateFetchImpl?: typeof fetch;
  setPath(
    name: 'userData' | 'sessionData' | 'crashDumps' | 'logs',
    path: string,
  ): void;
  requestSingleInstanceLock(): boolean;
  onSecondInstance(listener: () => void): void;
  whenReady(): Promise<void>;
  onWindowAllClosed(listener: () => void): void;
  onBeforeQuit(listener: (event: { preventDefault(): void }) => void): void;
  createMainWindow(): DesktopWindow;
  createTray?(): DesktopTrayHandle;
  showMessageBox?(options: DesktopMessageBoxOptions): Promise<number>;
  openPath?(path: string): Promise<string> | string;
  setApplicationMenu?(template: readonly DesktopMenuItem[]): void;
  openExternal(url: string): Promise<void> | void;
  quit(): void;
  exit(code: number): void;
}

interface DesktopStartupOptions {
  readonly paths?: PortablePaths;
  readonly preferredPort?: number;
  readonly readyTimeoutMs?: number;
  readonly healthTimeoutMs?: number;
  readonly healthPollIntervalMs?: number;
  readonly shutdownGraceMs?: number;
  readonly forceKillWaitMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly handshakePollIntervalMs?: number;
  readonly spawnProcess?: typeof defaultSpawn;
  readonly fetchImpl?: typeof fetch;
}

export interface DesktopExitOutcome {
  readonly appExitCode: number;
  readonly backendExitCode: number | null;
  readonly backendSignal: NodeJS.Signals | null;
  readonly forcedKill: boolean;
  readonly exitAborted?: boolean;
}

export interface DesktopAppController {
  readonly backendUrl?: string | undefined;
  readonly backendPort?: number | undefined;
  readonly backendPid?: number | undefined;
  focusMainWindow(): void;
  quit(): Promise<DesktopExitOutcome>;
  whenExited(): Promise<DesktopExitOutcome>;
}

export type DesktopStartResult =
  | { readonly status: 'secondary-instance'; readonly paths: PortablePaths }
  | {
      readonly status: 'running';
      readonly paths: PortablePaths;
      readonly app: DesktopAppController;
    }
  | {
      readonly status: 'startup-failed';
      readonly paths: PortablePaths;
      readonly app: DesktopAppController;
      readonly error: Error;
    };

interface DesktopLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

interface RawExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface BackendStopInfo extends RawExitInfo {
  readonly forcedKill: boolean;
}

interface ReadyAddress {
  readonly url: string;
  readonly port: number;
}

interface ActiveBackend {
  readonly child: ChildProcess;
  readonly exitPromise: Promise<RawExitInfo>;
  readonly outputTail: () => string;
  readonly healthAbortController: AbortController;
  url?: string;
  port?: number;
  ready: boolean;
}

class StartupError extends Error {
  readonly details: string;

  constructor(message: string, details = '') {
    super(message);
    this.name = 'StartupError';
    this.details = details;
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function formatExitDescription(exit: RawExitInfo): string {
  const codePart =
    exit.code === null ? '退出码 无' : `退出码 ${String(exit.code)}`;
  return exit.signal ? `${codePart}，信号 ${exit.signal}` : codePart;
}

function createDesktopLogger(logsDir: string): DesktopLogger {
  const write = (level: string, message: string): void => {
    const line = `${new Date().toISOString()} ${level} ${message}\n`;
    try {
      appendFileSync(join(logsDir, 'desktop.log'), line);
    } catch {
      // Logging must never take down desktop startup or shutdown.
    }
  };
  return {
    info: (message) => write('INFO', message),
    warn: (message) => write('WARN', message),
    error: (message) => write('ERROR', message),
  };
}

function createOutputCapture(logPath: string): {
  readonly attach: (child: ChildProcess) => void;
  readonly tail: () => string;
} {
  let tail = '';
  const append = (chunk: Buffer | string): void => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    tail += text;
    if (tail.length > OUTPUT_TAIL_LIMIT) {
      tail = tail.slice(tail.length - OUTPUT_TAIL_LIMIT);
    }
    try {
      appendFileSync(logPath, chunk);
    } catch {
      // Best-effort log tee; keep supervising the backend even if disk fills.
    }
  };
  return {
    attach(child) {
      child.stdout?.on('data', (chunk: Buffer | string) => append(chunk));
      child.stderr?.on('data', (chunk: Buffer | string) => append(chunk));
    },
    tail: () => tail,
  };
}

/**
 * Resolves on the child's `close` event (after stdio has flushed) so error
 * diagnostics and shutdown logs always include the backend's final output.
 */
function createExitWatcher(child: ChildProcess): Promise<RawExitInfo> {
  return new Promise<RawExitInfo>((resolveExit) => {
    let settled = false;
    const finish = (info: RawExitInfo): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolveExit(info);
    };
    child.once('close', (code, signal) => finish({ code, signal }));
    child.once('error', () => finish({ code: null, signal: null }));
  });
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  return new Promise<T | null>((resolveRace) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      resolveRace(null);
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolveRace(value);
      },
      () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolveRace(null);
      },
    );
  });
}

function isLocalPortAvailable(
  port: number,
  host: string = DESKTOP_HOST,
): Promise<boolean> {
  return new Promise<boolean>((resolveAvailable) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolveAvailable(false);
      return;
    }
    const probe = createServer();
    probe.unref();
    probe.once('error', () => resolveAvailable(false));
    probe.listen({ port, host }, () => {
      probe.close((error) => resolveAvailable(error === undefined));
    });
  });
}

function resolvePreferredPort(value: number | undefined): number {
  const port = value ?? DEFAULT_PREFERRED_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(
      `Invalid preferred desktop port: ${String(value)} (expected 0-65535).`,
    );
  }
  return port;
}

function parseReadyMessage(message: unknown): ReadyAddress | null {
  if (typeof message !== 'object' || message === null) {
    return null;
  }
  const record = message as {
    type?: unknown;
    port?: unknown;
    url?: unknown;
  };
  if (record.type !== 'qiandu:ready') {
    return null;
  }
  const port = record.port;
  const url = record.url;
  if (
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof url !== 'string'
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') {
    return null;
  }
  if (
    parsed.hostname !== '127.0.0.1' &&
    parsed.hostname !== 'localhost' &&
    parsed.hostname !== '[::1]'
  ) {
    return null;
  }
  if (parsed.port !== String(port)) {
    return null;
  }
  return { url: parsed.origin, port };
}

type LifecycleStatus = 'migrating' | 'migration_done';

function parseLifecycleMessage(message: unknown): LifecycleStatus | null {
  if (typeof message !== 'object' || message === null) {
    return null;
  }
  const record = message as { channel?: unknown; status?: unknown };
  if (record.channel !== 'qiandu:lifecycle') {
    return null;
  }
  if (record.status === 'migrating' || record.status === 'migration_done') {
    return record.status;
  }
  return null;
}

function parseHostUpdateActionMessage(
  message: unknown,
): HostUpdateAction | null {
  if (typeof message !== 'object' || message === null) {
    return null;
  }
  const record = message as { channel?: unknown; action?: unknown };
  if (record.channel !== 'qiandu:host-update-action') {
    return null;
  }
  if (
    record.action === 'cancel' ||
    record.action === 'apply_and_restart' ||
    record.action === 'dismiss_error'
  ) {
    return record.action;
  }
  return null;
}

interface HostLanActionMessage {
  readonly action: 'enable' | 'disable' | 'dismiss_error';
  readonly password?: string;
}

function parseHostLanActionMessage(
  message: unknown,
): HostLanActionMessage | null {
  if (typeof message !== 'object' || message === null) {
    return null;
  }
  const record = message as {
    channel?: unknown;
    action?: unknown;
    password?: unknown;
  };
  if (record.channel !== 'qiandu:host-lan-action') {
    return null;
  }
  if (
    record.action !== 'enable' &&
    record.action !== 'disable' &&
    record.action !== 'dismiss_error'
  ) {
    return null;
  }
  if (typeof record.password === 'string' && record.action === 'enable') {
    return { action: record.action, password: record.password };
  }
  return { action: record.action };
}

interface LoopbackPairTokenMessage {
  readonly requestId?: string;
  readonly rawToken?: string;
  readonly expiresAtMs?: number;
  readonly error?: string;
}

function parseLoopbackPairTokenMessage(
  message: unknown,
): LoopbackPairTokenMessage | null {
  if (typeof message !== 'object' || message === null) {
    return null;
  }
  const record = message as {
    channel?: unknown;
    requestId?: unknown;
    rawToken?: unknown;
    expiresAtMs?: unknown;
    error?: unknown;
  };
  if (record.channel !== 'qiandu:loopback-pair-token') {
    return null;
  }
  return {
    ...(typeof record.requestId === 'string'
      ? { requestId: record.requestId }
      : {}),
    ...(typeof record.rawToken === 'string'
      ? { rawToken: record.rawToken }
      : {}),
    ...(typeof record.expiresAtMs === 'number'
      ? { expiresAtMs: record.expiresAtMs }
      : {}),
    ...(typeof record.error === 'string' ? { error: record.error } : {}),
  };
}

interface DesktopHostLanState {
  readonly supported: true;
  readonly enabled: boolean;
  readonly restarting: boolean;
  readonly requiresPasswordSetup: boolean;
  readonly lastError: string | null;
  readonly updatedAt: string;
}

async function waitForBackendHealth(
  baseUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  pollIntervalMs: number,
  outputTail: () => string,
  signal: AbortSignal,
): Promise<void> {
  const healthUrl = `${baseUrl}/v1/health`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal.aborted) {
      throw new StartupError(`内嵌本地服务健康检查已取消（${healthUrl}）。`);
    }
    let failure: string;
    try {
      const response = await fetchImpl(healthUrl, {
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.max(500, Math.min(2000, timeoutMs))),
        ]),
      });
      if (response.status === 200) {
        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          payload = undefined;
        }
        if (
          typeof payload === 'object' &&
          payload !== null &&
          'status' in payload &&
          (payload as { status?: unknown }).status === 'ok'
        ) {
          return;
        }
        failure = 'unexpected /v1/health payload';
      } else {
        failure = `HTTP ${String(response.status)}`;
        try {
          await response.arrayBuffer();
        } catch {
          // Ignore body drain errors before retrying.
        }
      }
    } catch (error) {
      if (signal.aborted) {
        throw new StartupError(`内嵌本地服务健康检查已取消（${healthUrl}）。`);
      }
      failure = describeError(error);
    }
    if (signal.aborted) {
      throw new StartupError(`内嵌本地服务健康检查已取消（${healthUrl}）。`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const tail = outputTail();
      const details =
        tail.trim().length > 0
          ? `health check failed: ${failure}\n\n${tail}`
          : `health check failed: ${failure}`;
      throw new StartupError(
        `内嵌本地服务健康检查失败（${healthUrl}）：${failure}`,
        details,
      );
    }
    await new Promise<void>((resolveWait) => {
      if (signal.aborted) {
        resolveWait();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        resolveWait();
      };
      const timer = setTimeout(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolveWait();
        },
        Math.min(pollIntervalMs, remaining),
      );
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}

async function waitForHealthOrExit(
  healthPromise: Promise<void>,
  exitPromise: Promise<RawExitInfo>,
  healthAbortController: AbortController,
  outputTail: () => string,
): Promise<void> {
  return new Promise<void>((resolveWait, rejectWait) => {
    let settled = false;
    healthPromise.then(
      () => {
        if (settled) {
          return;
        }
        settled = true;
        resolveWait();
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        rejectWait(error);
      },
    );
    void exitPromise.then((exit) => {
      healthAbortController.abort();
      if (settled) {
        return;
      }
      settled = true;
      rejectWait(
        new StartupError(
          `内嵌本地服务在健康检查期间退出（${formatExitDescription(exit)}）。`,
          outputTail(),
        ),
      );
    });
  });
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForProcessGroupExit(
  pgid: number,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessGroupAlive(pgid) && Date.now() < deadline) {
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(resolveWait, PROCESS_GROUP_EXIT_POLL_MS);
      timer.unref();
    });
  }
}

async function forceKillProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform,
  spawnProcess: typeof defaultSpawn,
  waitMs: number,
): Promise<void> {
  const pid = child.pid;
  if (platform === 'win32') {
    if (pid !== undefined && pid > 0) {
      await new Promise<void>((resolveKill) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = (): void => {
          if (settled) {
            return;
          }
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
          }
          resolveKill();
        };
        try {
          const killer = spawnProcess(
            'taskkill',
            ['/PID', String(pid), '/T', '/F'],
            { stdio: 'ignore', windowsHide: true },
          );
          killer.once('error', finish);
          killer.once('close', finish);
          timer = setTimeout(finish, TASKKILL_TIMEOUT_MS);
          timer.unref?.();
        } catch {
          finish();
        }
      });
    }
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    } catch {
      // Child already exited.
    }
    return;
  }

  if (pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        return;
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Child already exited.
      }
      return;
    }
    await waitForProcessGroupExit(
      pid,
      Math.min(
        Math.max(waitMs, PROCESS_GROUP_EXIT_MIN_WAIT_MS),
        PROCESS_GROUP_EXIT_MAX_WAIT_MS,
      ),
    );
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Child already exited.
  }
}

class DesktopController implements DesktopAppController {
  private readonly host: DesktopHost;
  private readonly paths: PortablePaths;
  private readonly platform: NodeJS.Platform;
  private readonly spawnProcess: typeof defaultSpawn;
  private readonly fetchImpl: typeof fetch;
  private readonly preferredPort: number;
  private readonly readyTimeoutMs: number;
  private readonly healthTimeoutMs: number;
  private readonly healthPollIntervalMs: number;
  private readonly shutdownGraceMs: number;
  private readonly forceKillWaitMs: number;
  private readonly handshakeTimeoutMs: number | undefined;
  private readonly handshakePollIntervalMs: number | undefined;
  private readonly logger: DesktopLogger;
  private updater: DesktopUpdater | null = null;
  private tray: DesktopTrayController | null = null;
  private explicitQuitting = false;
  private readonly backgroundTasks = new Set<Promise<void>>();
  private window: DesktopWindow | null = null;
  private appOrigin: string | null = null;
  private pendingFocus = false;
  private active: ActiveBackend | null = null;
  private stopping = false;
  private stopPromise: Promise<BackendStopInfo> | null = null;
  private quitPromise: Promise<DesktopExitOutcome> | null = null;
  private exited = false;
  private unexpectedExitShown = false;
  private lanEnabled: boolean;
  private lanRestarting = false;
  private lanLastError: string | null = null;
  private restartingBackend = false;
  private restartPromise: Promise<void> | null = null;
  private restartSeq = 0;
  private pendingLanRestart: {
    readonly nextLanEnabled: boolean;
    readonly setupPassword?: string;
  } | null = null;
  private readonly shutdownAbortController = new AbortController();
  private pendingLoopbackPairToken: {
    readonly rawToken: string;
    readonly expiresAtMs: number;
  } | null = null;
  private readonly loopbackTokenWaiters = new Map<
    string,
    (msg: LoopbackPairTokenMessage) => void
  >();
  private exitOutcomeResolve: ((outcome: DesktopExitOutcome) => void) | null =
    null;
  private readonly exitOutcomePromise: Promise<DesktopExitOutcome>;

  constructor(
    host: DesktopHost,
    paths: PortablePaths,
    options: DesktopStartupOptions,
    logger: DesktopLogger,
    platform: NodeJS.Platform,
  ) {
    this.host = host;
    this.paths = paths;
    this.platform = platform;
    this.spawnProcess = options.spawnProcess ?? defaultSpawn;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.preferredPort = resolvePreferredPort(options.preferredPort);
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.healthPollIntervalMs =
      options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS;
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.forceKillWaitMs =
      options.forceKillWaitMs ?? DEFAULT_FORCE_KILL_WAIT_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs;
    this.handshakePollIntervalMs = options.handshakePollIntervalMs;
    this.logger = logger;
    this.lanEnabled = readDesktopSettings(paths.dataDir).lanAccessEnabled;
    this.exitOutcomePromise = new Promise<DesktopExitOutcome>((resolveExit) => {
      this.exitOutcomeResolve = resolveExit;
    });
  }

  get backendUrl(): string | undefined {
    return this.active?.url;
  }

  get backendPort(): number | undefined {
    return this.active?.port;
  }

  get backendPid(): number | undefined {
    return this.active?.child.pid;
  }

  isStopping(): boolean {
    return this.stopping || this.quitPromise !== null;
  }

  hasExited(): boolean {
    return this.exited;
  }

  setUpdater(updater: DesktopUpdater): void {
    this.updater = updater;
  }

  setTray(tray: DesktopTrayController): void {
    this.tray = tray;
  }

  shouldKeepRunningInTray(): boolean {
    return (
      !this.explicitQuitting &&
      !this.isStopping() &&
      (this.tray?.isKeepInTrayEnabled() ?? false)
    );
  }

  trackBackgroundTask(promise: Promise<unknown>, label: string): void {
    const tracked = promise.then(
      () => undefined,
      (error: unknown) => {
        this.logger.warn(
          `[desktop] background task "${label}" failed: ${describeError(error)}`,
        );
      },
    );
    this.backgroundTasks.add(tracked);
    void tracked.finally(() => {
      this.backgroundTasks.delete(tracked);
    });
  }

  attachWindow(window: DesktopWindow): void {
    this.window = window;
    window.onWillNavigate((url) => this.handleWillNavigate(url));
    window.setWindowOpenHandler((url) => this.handleWindowOpen(url));
    window.onClose?.((event) => {
      if (this.shouldKeepRunningInTray()) {
        event.preventDefault();
        window.hide?.();
      }
    });
    window.onClosed(() => {
      if (!this.shouldKeepRunningInTray()) {
        void this.quit();
      }
    });
  }

  async presentLoadingPage(): Promise<void> {
    const window = this.window;
    if (!window) {
      return;
    }
    try {
      await window.loadURL(htmlToDataUrl(renderLoadingPageHtml()));
    } catch (error) {
      this.logger.warn(
        `[desktop] failed to load loading page: ${describeError(error)}`,
      );
    }
    if (this.pendingFocus) {
      this.pendingFocus = false;
      this.focusMainWindow();
    } else {
      window.show();
    }
  }

  focusMainWindow(): void {
    const window = this.window;
    if (!window) {
      this.pendingFocus = true;
      return;
    }
    try {
      if (window.isMinimized()) {
        window.restore();
      }
      window.show();
      window.focus();
    } catch (error) {
      this.logger.warn(
        `[desktop] failed to focus main window: ${describeError(error)}`,
      );
    }
  }

  private handleWillNavigate(rawUrl: string): boolean {
    const origin = this.appOrigin;
    if (origin === null) {
      return false;
    }
    const decision = classifyNavigation(rawUrl, origin);
    if (decision.action === 'allow') {
      return true;
    }
    if (decision.action === 'open-external') {
      this.openExternalSafely(decision.url);
    }
    return false;
  }

  private handleWindowOpen(rawUrl: string): 'allow' | 'deny' {
    const origin = this.appOrigin;
    if (origin === null) {
      return 'deny';
    }
    const decision = classifyNavigation(rawUrl, origin);
    if (decision.action === 'allow') {
      this.loadInWindow(rawUrl);
      return 'deny';
    }
    if (decision.action === 'open-external') {
      this.openExternalSafely(decision.url);
    }
    return 'deny';
  }

  private loadInWindow(url: string): void {
    const window = this.window;
    if (!window) {
      return;
    }
    try {
      void Promise.resolve(window.loadURL(url)).catch((error: unknown) => {
        this.logger.warn(
          `[desktop] failed to load URL ${url}: ${describeError(error)}`,
        );
      });
    } catch (error) {
      this.logger.warn(
        `[desktop] failed to load URL ${url}: ${describeError(error)}`,
      );
    }
  }

  private openExternalSafely(url: string): void {
    try {
      const result = this.host.openExternal(url);
      if (result !== undefined && typeof result.then === 'function') {
        void result.catch((error: unknown) => {
          this.logger.warn(
            `[desktop] failed to open external URL ${url}: ${describeError(error)}`,
          );
        });
      }
    } catch (error) {
      this.logger.warn(
        `[desktop] failed to open external URL ${url}: ${describeError(error)}`,
      );
    }
  }

  setAppOrigin(url: string): void {
    try {
      this.appOrigin = new URL(url).origin;
    } catch (error) {
      this.logger.warn(
        `[desktop] invalid backend URL origin: ${describeError(error)}`,
      );
    }
  }

  markReady(): void {
    if (this.active) {
      this.active.ready = true;
    }
  }

  sendHostUpdateState(state: HostUpdateState): void {
    const child = this.active?.child;
    if (!child || !child.connected || typeof child.send !== 'function') {
      return;
    }
    try {
      child.send({ channel: 'qiandu:host-update', state });
    } catch (error) {
      this.logger.warn(
        `[desktop] failed to send host-update state over IPC: ${describeError(error)}`,
      );
    }
  }

  private getHostLanState(): DesktopHostLanState {
    return {
      supported: true,
      enabled: this.lanEnabled,
      restarting: this.lanRestarting,
      requiresPasswordSetup: false,
      lastError: this.lanLastError,
      updatedAt: new Date().toISOString(),
    };
  }

  private sendHostLanState(
    state: DesktopHostLanState = this.getHostLanState(),
  ): void {
    const child = this.active?.child;
    if (!child || !child.connected || typeof child.send !== 'function') {
      return;
    }
    try {
      child.send({ channel: 'qiandu:host-lan', state });
    } catch (error) {
      this.logger.warn(
        `[desktop] failed to send host-lan state over IPC: ${describeError(error)}`,
      );
    }
  }

  private handleHostLanAction(message: HostLanActionMessage): void {
    if (this.stopping || this.quitPromise !== null) {
      return;
    }
    if (message.action === 'dismiss_error') {
      this.lanLastError = null;
      this.sendHostLanState();
      return;
    }
    const nextEnabled = message.action === 'enable';
    this.trackBackgroundTask(
      this.hotRestartBackend(nextEnabled, {
        ...(message.password !== undefined
          ? { setupPassword: message.password }
          : {}),
      }),
      `host-lan:${message.action}`,
    );
  }

  private async requestLoopbackPairToken(
    active: ActiveBackend,
  ): Promise<{ readonly rawToken: string; readonly expiresAtMs: number }> {
    if (this.pendingLoopbackPairToken !== null) {
      const token = this.pendingLoopbackPairToken;
      this.pendingLoopbackPairToken = null;
      if (token.expiresAtMs > Date.now()) {
        return token;
      }
    }
    const child = active.child;
    if (!child.connected || typeof child.send !== 'function') {
      throw new Error('后端 IPC 通道不可用，无法签发本机静默配对令牌。');
    }
    const requestId = `pair-${randomUUID()}`;
    return await new Promise((resolveToken, rejectToken) => {
      const timer = setTimeout(() => {
        this.loopbackTokenWaiters.delete(requestId);
        rejectToken(new Error('获取本机静默配对令牌超时。'));
      }, 5_000);
      timer.unref?.();
      this.loopbackTokenWaiters.set(requestId, (msg) => {
        clearTimeout(timer);
        if (typeof msg.rawToken === 'string' && msg.rawToken.length > 0) {
          resolveToken({
            rawToken: msg.rawToken,
            expiresAtMs: msg.expiresAtMs ?? Date.now() + 60_000,
          });
        } else {
          rejectToken(new Error(msg.error ?? '后端拒绝签发本机静默配对令牌。'));
        }
      });
      try {
        child.send({
          channel: 'qiandu:request-loopback-pair-token',
          requestId,
        });
      } catch (error) {
        clearTimeout(timer);
        this.loopbackTokenWaiters.delete(requestId);
        rejectToken(error);
      }
    });
  }

  async resolveStartupWindowUrl(backend: ReadyAddress): Promise<string> {
    if (!this.lanEnabled) {
      return backend.url;
    }
    const active = this.active;
    if (!active) {
      return backend.url;
    }
    try {
      const token = await this.requestLoopbackPairToken(active);
      return `${backend.url}/#pair=${encodeURIComponent(token.rawToken)}`;
    } catch (error) {
      this.logger.warn(
        `[desktop] failed to obtain startup loopback pairing token: ${describeError(error)}`,
      );
      return backend.url;
    }
  }

  private async hotRestartBackend(
    nextLanEnabled: boolean,
    options?: { readonly setupPassword?: string },
  ): Promise<void> {
    if (this.restartPromise !== null) {
      // Preserve the latest requested action so a second toggle during an active
      // hot-restart is executed once the current restart settles instead of dropped.
      this.pendingLanRestart = {
        nextLanEnabled,
        ...(options?.setupPassword !== undefined
          ? { setupPassword: options.setupPassword }
          : {}),
      };
      await this.restartPromise;
      return;
    }
    if (this.stopping || this.quitPromise !== null) {
      return;
    }

    const seq = ++this.restartSeq;
    const run = async (): Promise<void> => {
      let currentTarget: {
        readonly nextLanEnabled: boolean;
        readonly setupPassword?: string;
      } | null = {
        nextLanEnabled,
        ...(options?.setupPassword !== undefined
          ? { setupPassword: options.setupPassword }
          : {}),
      };

      try {
        while (
          currentTarget !== null &&
          !this.stopping &&
          this.quitPromise === null
        ) {
          const targetLanEnabled = currentTarget.nextLanEnabled;
          const setupPassword = currentTarget.setupPassword;
          currentTarget = null;

          if (targetLanEnabled && this.lanEnabled && this.active !== null) {
            this.lanLastError = null;
            this.sendHostLanState();
          } else if (
            !targetLanEnabled &&
            !this.lanEnabled &&
            this.active !== null
          ) {
            this.lanLastError = null;
            this.sendHostLanState();
          } else {
            await this.executeSingleHotRestart(targetLanEnabled, setupPassword);
          }

          if (
            this.pendingLanRestart !== null &&
            !this.stopping &&
            this.quitPromise === null
          ) {
            currentTarget = this.pendingLanRestart;
            this.pendingLanRestart = null;
          }
        }
      } finally {
        if (this.restartSeq === seq) {
          this.pendingLanRestart = null;
          this.restartingBackend = false;
          this.lanRestarting = false;
          this.restartPromise = null;
        }
      }
    };

    const promise = run();
    this.restartPromise = promise;
    await promise;
  }

  private async executeSingleHotRestart(
    nextLanEnabled: boolean,
    setupPassword?: string,
  ): Promise<void> {
    const previousLanEnabled = this.lanEnabled;
    const previousActive = this.active;

    if (nextLanEnabled && !setupPassword && previousActive?.url) {
      try {
        const checkRes = await this.fetchImpl(
          `${previousActive.url}/v1/system/host-lan`,
          {
            signal: AbortSignal.any([
              AbortSignal.timeout(3_000),
              this.shutdownAbortController.signal,
            ]),
          },
        );
        if (checkRes.ok) {
          const payload = (await checkRes.json()) as {
            state?: { requiresPasswordSetup?: boolean };
          };
          if (payload.state?.requiresPasswordSetup === true) {
            this.lanLastError =
              '首次开启局域网访问请先设置至少 8 位的访问密码。';
            this.sendHostLanState();
            return;
          }
        }
      } catch {
        if (this.stopping || this.quitPromise !== null) {
          return;
        }
        // Proceed and validate against /v1/auth/status after restart if probe fails.
      }
    }

    if (this.stopping || this.quitPromise !== null) {
      return;
    }

    this.restartingBackend = true;
    this.lanRestarting = true;
    this.lanLastError = null;
    this.pendingLoopbackPairToken = null;
    this.sendHostLanState();

    try {
      if (previousActive !== null) {
        await this.stopCurrentBackend(previousActive);
        if (this.active === previousActive) {
          this.active = null;
        }
      }
      if (this.stopping || this.quitPromise !== null) {
        return;
      }
      this.lanEnabled = nextLanEnabled;
      const ready = await this.startBackend();
      const active = this.active;
      if (!active) {
        throw new Error('新后端进程未就绪。');
      }

      let targetUrl = ready.url;
      if (nextLanEnabled) {
        const statusRes = await this.fetchImpl(`${ready.url}/v1/auth/status`, {
          signal: AbortSignal.any([
            AbortSignal.timeout(5_000),
            this.shutdownAbortController.signal,
          ]),
        });
        if (!statusRes.ok) {
          throw new Error(`无法读取鉴权状态（HTTP ${statusRes.status}）。`);
        }
        const statusBody = (await statusRes.json()) as {
          initialized?: boolean;
        };
        if (statusBody.initialized !== true) {
          if (!setupPassword) {
            throw new Error('首次开启局域网访问请先设置至少 8 位的访问密码。');
          }
          const setupRes = await this.fetchImpl(`${ready.url}/v1/auth/setup`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              password: setupPassword,
              deviceLabel: 'Desktop Setup',
            }),
            signal: AbortSignal.any([
              AbortSignal.timeout(10_000),
              this.shutdownAbortController.signal,
            ]),
          });
          if (!setupRes.ok) {
            let message = `初始化局域网访问密码失败（HTTP ${setupRes.status}）。`;
            try {
              const errBody = (await setupRes.json()) as {
                error?: { message?: string };
              };
              if (typeof errBody.error?.message === 'string') {
                message = errBody.error.message;
              }
            } catch {
              // Keep generic message.
            }
            throw new Error(message);
          }
        }
        const pairToken = await this.requestLoopbackPairToken(active);
        targetUrl = `${ready.url}/#pair=${encodeURIComponent(pairToken.rawToken)}`;
      }

      updateDesktopSettings(this.paths.dataDir, {
        lanAccessEnabled: nextLanEnabled,
      });
      this.setAppOrigin(ready.url);
      this.unexpectedExitShown = false;
      this.lanRestarting = false;
      this.lanLastError = null;
      this.sendHostLanState();
      this.loadInWindow(targetUrl);
      this.markReady();
      this.logger.info(
        `[desktop] hot-restarted backend (lanEnabled=${String(nextLanEnabled)}, url=${ready.url})`,
      );
    } catch (error) {
      const reason = describeError(error);
      this.logger.error(
        `[desktop] backend hot-restart failed (target lanEnabled=${String(nextLanEnabled)}): ${reason}`,
      );
      this.lanEnabled = previousLanEnabled;
      this.lanLastError = reason;
      this.lanRestarting = false;
      this.pendingLoopbackPairToken = null;
      if (!this.stopping && this.quitPromise === null) {
        if (this.active !== null) {
          await this.stopCurrentBackend(this.active);
          this.active = null;
        }
        try {
          const recovered = await this.startBackend();
          this.setAppOrigin(recovered.url);
          this.sendHostLanState();
          this.loadInWindow(await this.resolveStartupWindowUrl(recovered));
          this.markReady();
        } catch (recoverError) {
          this.logger.error(
            `[desktop] rollback restart also failed: ${describeError(recoverError)}`,
          );
        }
      }
    }
  }

  private handleHostUpdateAction(action: HostUpdateAction): void {
    if (!this.updater) {
      return;
    }
    if (action === 'cancel') {
      this.updater.abortActive();
      return;
    }
    if (action === 'dismiss_error') {
      this.updater.dismissError();
      return;
    }
    if (this.updater.getStagedVersion() === undefined) {
      this.logger.warn(
        '[desktop] ignored apply_and_restart action because no update is staged',
      );
      return;
    }
    this.updater.requestInstallFromUi();
  }

  async startBackend(): Promise<ReadyAddress> {
    const preferred = this.preferredPort;
    const bindHost = this.lanEnabled ? DESKTOP_LAN_HOST : DESKTOP_HOST;
    const preferredAvailable =
      preferred > 0 ? await isLocalPortAvailable(preferred, bindHost) : false;
    const initialPort = preferred > 0 && preferredAvailable ? preferred : 0;
    if (preferred > 0 && !preferredAvailable) {
      this.logger.warn(
        `[desktop] preferred port ${preferred} is unavailable; using an ephemeral local port`,
      );
    }
    try {
      return await this.spawnAndWaitForBackend(initialPort);
    } catch (error) {
      if (
        !this.stopping &&
        initialPort !== 0 &&
        error instanceof StartupError &&
        /EADDRINUSE|address already in use/i.test(
          `${error.message}\n${error.details}`,
        )
      ) {
        this.logger.warn(
          `[desktop] port ${initialPort} became unavailable during startup; retrying on an ephemeral port`,
        );
        return await this.spawnAndWaitForBackend(0);
      }
      throw error;
    }
  }

  private async spawnAndWaitForBackend(port: number): Promise<ReadyAddress> {
    const bindHost = this.lanEnabled ? DESKTOP_LAN_HOST : DESKTOP_HOST;
    const env = buildBackendEnv({
      paths: this.paths,
      port,
      lanEnabled: this.lanEnabled,
      parentEnv: this.host.env ?? process.env,
    });
    this.logger.info(
      `[desktop] starting backend ${this.paths.serverEntryPath} on ${bindHost}:${port === 0 ? 'auto' : String(port)} (lanEnabled=${String(this.lanEnabled)})`,
    );
    const child = this.spawnProcess(
      this.paths.backendExecPath,
      [this.paths.serverEntryPath],
      {
        env,
        cwd: this.paths.portableRoot,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
        detached: this.platform !== 'win32',
      },
    );
    const exitPromise = createExitWatcher(child);
    const onIpcMessage = (message: unknown): void => {
      const updateAction = parseHostUpdateActionMessage(message);
      if (updateAction !== null) {
        this.handleHostUpdateAction(updateAction);
        return;
      }
      const lanAction = parseHostLanActionMessage(message);
      if (lanAction !== null) {
        this.handleHostLanAction(lanAction);
        return;
      }
      const pairTokenMsg = parseLoopbackPairTokenMessage(message);
      if (pairTokenMsg !== null) {
        if (pairTokenMsg.requestId !== undefined) {
          const waiter = this.loopbackTokenWaiters.get(pairTokenMsg.requestId);
          if (waiter) {
            this.loopbackTokenWaiters.delete(pairTokenMsg.requestId);
            waiter(pairTokenMsg);
            return;
          }
        }
        if (
          typeof pairTokenMsg.rawToken === 'string' &&
          pairTokenMsg.rawToken.length > 0
        ) {
          this.pendingLoopbackPairToken = {
            rawToken: pairTokenMsg.rawToken,
            expiresAtMs: pairTokenMsg.expiresAtMs ?? Date.now() + 60_000,
          };
        }
      }
    };
    child.on('message', onIpcMessage);
    void exitPromise.finally(() => {
      child.off('message', onIpcMessage);
      for (const [reqId, waiter] of this.loopbackTokenWaiters.entries()) {
        this.loopbackTokenWaiters.delete(reqId);
        waiter({ error: '后端进程在签发配对令牌前已退出。' });
      }
    });
    const capture = createOutputCapture(join(this.paths.logsDir, 'server.log'));
    capture.attach(child);
    const healthAbortController = new AbortController();
    const onShutdownAbort = (): void => {
      healthAbortController.abort();
    };
    if (this.shutdownAbortController.signal.aborted) {
      healthAbortController.abort();
    } else {
      this.shutdownAbortController.signal.addEventListener(
        'abort',
        onShutdownAbort,
        { once: true },
      );
    }
    const active: ActiveBackend = {
      child,
      exitPromise,
      outputTail: capture.tail,
      healthAbortController,
      ready: false,
    };
    this.active = active;

    let ready: ReadyAddress;
    try {
      ready = await this.waitForReady(
        child,
        exitPromise,
        capture.tail,
        healthAbortController.signal,
      );
      active.url = ready.url;
      active.port = ready.port;
      const healthPromise = waitForBackendHealth(
        ready.url,
        this.fetchImpl,
        this.healthTimeoutMs,
        this.healthPollIntervalMs,
        capture.tail,
        healthAbortController.signal,
      );
      await waitForHealthOrExit(
        healthPromise,
        exitPromise,
        healthAbortController,
        capture.tail,
      );
    } catch (error) {
      this.shutdownAbortController.signal.removeEventListener(
        'abort',
        onShutdownAbort,
      );
      healthAbortController.abort();
      if (!this.stopping && this.active === active) {
        await this.terminateChildAfterFailure(child, exitPromise);
        if (this.active === active) {
          this.active = null;
        }
      }
      if (error instanceof StartupError) {
        throw error;
      }
      throw new StartupError(
        `内嵌本地服务启动失败：${describeError(error)}`,
        capture.tail(),
      );
    }
    this.shutdownAbortController.signal.removeEventListener(
      'abort',
      onShutdownAbort,
    );

    this.attachExitSupervisor(active);
    if (this.updater) {
      this.sendHostUpdateState(this.updater.getState());
    }
    this.sendHostLanState();
    return ready;
  }

  private waitForReady(
    child: ChildProcess,
    exitPromise: Promise<RawExitInfo>,
    outputTail: () => string,
    abortSignal?: AbortSignal,
  ): Promise<ReadyAddress> {
    return new Promise<ReadyAddress>((resolveReady, rejectReady) => {
      let settled = false;
      let isMigrating = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = (): void => {
        fail(new StartupError('内嵌本地服务启动已取消。', outputTail()));
      };
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        child.off('message', onMessage);
        child.off('error', onError);
        abortSignal?.removeEventListener('abort', onAbort);
      };
      const armTimer = (timeoutMs: number): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (settled) {
          return;
        }
        timer = setTimeout(() => {
          const reason = isMigrating
            ? `内嵌本地服务数据库迁移超时（${timeoutMs}ms）。`
            : `内嵌本地服务启动超时（${timeoutMs}ms）。`;
          fail(new StartupError(reason, outputTail()));
        }, timeoutMs);
      };
      const succeed = (ready: ReadyAddress): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolveReady(ready);
      };
      const fail = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        rejectReady(error);
      };
      const onMessage = (message: unknown): void => {
        const lifecycle = parseLifecycleMessage(message);
        if (lifecycle === 'migrating') {
          isMigrating = true;
          this.logger.info(
            `[desktop] backend reported database migration started; extending ready timeout to ${MIGRATING_READY_TIMEOUT_MS}ms`,
          );
          armTimer(MIGRATING_READY_TIMEOUT_MS);
          return;
        }
        if (lifecycle === 'migration_done') {
          isMigrating = false;
          this.logger.info(
            `[desktop] backend reported database migration finished; restoring ready timeout to ${this.readyTimeoutMs}ms`,
          );
          armTimer(this.readyTimeoutMs);
          return;
        }
        const ready = parseReadyMessage(message);
        if (ready !== null) {
          succeed(ready);
        }
      };
      const onError = (error: Error): void => {
        fail(
          new StartupError(
            `无法启动内嵌本地服务进程：${error.message}`,
            outputTail(),
          ),
        );
      };
      if (abortSignal?.aborted) {
        onAbort();
        return;
      }
      abortSignal?.addEventListener('abort', onAbort, { once: true });
      armTimer(this.readyTimeoutMs);
      child.on('message', onMessage);
      child.once('error', onError);
      void exitPromise.then((exit) => {
        fail(
          new StartupError(
            `内嵌本地服务在启动完成前退出（${formatExitDescription(exit)}）。`,
            outputTail(),
          ),
        );
      });
    });
  }

  private attachExitSupervisor(active: ActiveBackend): void {
    void active.exitPromise.then((exit) => {
      if (
        this.stopping ||
        this.quitPromise !== null ||
        this.restartingBackend
      ) {
        return;
      }
      if (!active.ready || this.active !== active || this.unexpectedExitShown) {
        return;
      }
      this.unexpectedExitShown = true;
      this.logger.error(
        `[desktop] backend exited unexpectedly (${formatExitDescription(exit)})`,
      );
      const html = renderErrorPageHtml({
        message: `内嵌本地服务已意外退出（${formatExitDescription(exit)}）。请关闭窗口后重新启动潜读。`,
        details: active.outputTail(),
        logsDir: this.paths.logsDir,
        dataDir: this.paths.dataDir,
      });
      this.loadInWindow(htmlToDataUrl(html));
    });
  }

  private async forceKillAndWaitForExit(
    child: ChildProcess,
    exitPromise: Promise<RawExitInfo>,
  ): Promise<RawExitInfo | null> {
    await forceKillProcessTree(
      child,
      this.platform,
      this.spawnProcess,
      this.forceKillWaitMs,
    );
    return raceWithTimeout(exitPromise, this.forceKillWaitMs);
  }

  private async terminateChildAfterFailure(
    child: ChildProcess,
    exitPromise: Promise<RawExitInfo>,
  ): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      await raceWithTimeout(exitPromise, 500);
      return;
    }
    await this.forceKillAndWaitForExit(child, exitPromise);
  }

  private stopBackend(): Promise<BackendStopInfo> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    this.stopPromise = this.performStopBackend();
    return this.stopPromise;
  }

  private async stopCurrentBackend(
    active: ActiveBackend,
  ): Promise<BackendStopInfo> {
    active.healthAbortController.abort();
    const { child, exitPromise } = active;
    let sentIpc = false;
    if (child.connected && typeof child.send === 'function') {
      try {
        child.send({ type: 'qiandu:shutdown' });
        sentIpc = true;
      } catch {
        sentIpc = false;
      }
    }
    if (!sentIpc && this.platform !== 'win32') {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
        }
      } catch {
        // Child already exited.
      }
    }
    const graceful = await raceWithTimeout(exitPromise, this.shutdownGraceMs);
    if (graceful !== null) {
      this.logger.info(
        `[desktop] backend stopped (code=${String(graceful.code)}, signal=${String(graceful.signal)}, forcedKill=false)`,
      );
      return {
        code: graceful.code,
        signal: graceful.signal,
        forcedKill: false,
      };
    }
    this.logger.warn(
      `[desktop] backend did not exit within ${this.shutdownGraceMs}ms; forcing process tree termination`,
    );
    const killed = await this.forceKillAndWaitForExit(child, exitPromise);
    this.logger.info(
      `[desktop] backend stopped (code=${String(killed?.code ?? null)}, signal=${String(killed?.signal ?? null)}, forcedKill=true)`,
    );
    return {
      code: killed?.code ?? null,
      signal: killed?.signal ?? null,
      forcedKill: true,
    };
  }

  private async performStopBackend(): Promise<BackendStopInfo> {
    this.stopping = true;
    const active = this.active;
    if (active === null) {
      this.logger.info(
        '[desktop] backend stopped (code=null, signal=null, forcedKill=false)',
      );
      return { code: null, signal: null, forcedKill: false };
    }
    return await this.stopCurrentBackend(active);
  }

  quit(): Promise<DesktopExitOutcome> {
    this.explicitQuitting = true;
    if (this.quitPromise !== null) {
      return this.quitPromise;
    }
    let resolveQuit!: (outcome: DesktopExitOutcome) => void;
    let rejectQuit!: (error: unknown) => void;
    const promise = new Promise<DesktopExitOutcome>((resolve, reject) => {
      resolveQuit = resolve;
      rejectQuit = reject;
    });
    this.quitPromise = promise;
    void (async (): Promise<DesktopExitOutcome> => {
      this.updater?.abortActive();
      this.shutdownAbortController.abort();
      this.active?.healthAbortController.abort();
      this.pendingLanRestart = null;
      if (this.restartPromise !== null) {
        await Promise.allSettled([this.restartPromise]);
      }
      if (this.backgroundTasks.size > 0) {
        await Promise.allSettled([...this.backgroundTasks]);
      }

      if (this.updater?.isInstallRequested()) {
        let pendingHelper: MaterializedReplaceHelper | null = null;
        try {
          pendingHelper = this.updater.preparePendingInstallHelper();
          if (pendingHelper === null) {
            throw new Error('未找到待安装的更新包信息');
          }
          await this.updater.launchPreparedHelper(pendingHelper, {
            ...(this.handshakeTimeoutMs !== undefined
              ? { handshakeTimeoutMs: this.handshakeTimeoutMs }
              : {}),
            ...(this.handshakePollIntervalMs !== undefined
              ? { handshakePollIntervalMs: this.handshakePollIntervalMs }
              : {}),
          });
        } catch (error) {
          const reason = describeError(error);
          this.logger.error(
            `[desktop] aborting exit because update helper launch/handshake failed: ${reason}`,
          );
          void this.updater
            .handleInstallLaunchFailure(reason, pendingHelper)
            .catch((dialogError: unknown) => {
              this.logger.error(
                '[desktop] failed to show update launch error dialog: ' +
                  describeError(dialogError),
              );
            });
          this.explicitQuitting = false;
          if (this.quitPromise === promise) this.quitPromise = null;
          return {
            appExitCode: 0,
            backendExitCode: null,
            backendSignal: null,
            forcedKill: false,
            exitAborted: true,
          };
        }
      }

      let stopInfo: BackendStopInfo = {
        code: null,
        signal: null,
        forcedKill: false,
      };
      try {
        stopInfo = await this.stopBackend();
      } catch (error) {
        this.logger.error(
          `[desktop] error while stopping backend: ${describeError(error)}`,
        );
      }
      const outcome: DesktopExitOutcome = {
        appExitCode: 0,
        backendExitCode: stopInfo.code,
        backendSignal: stopInfo.signal,
        forcedKill: stopInfo.forcedKill,
      };
      this.logger.info(
        `[desktop] exiting (backend code=${String(outcome.backendExitCode)}, signal=${String(outcome.backendSignal)}, forcedKill=${String(outcome.forcedKill)})`,
      );
      try {
        this.tray?.destroy();
        this.tray = null;
      } catch (error) {
        this.logger.warn(
          `[desktop] failed to destroy tray: ${describeError(error)}`,
        );
      }
      this.exited = true;
      try {
        this.host.exit(0);
      } catch (error) {
        this.logger.error(
          `[desktop] failed to exit application: ${describeError(error)}`,
        );
      }
      this.exitOutcomeResolve?.(outcome);
      return outcome;
    })().then(resolveQuit, rejectQuit);
    return promise;
  }

  whenExited(): Promise<DesktopExitOutcome> {
    return this.exitOutcomePromise;
  }
}

export async function startDesktopApp(
  host: DesktopHost,
  options: DesktopStartupOptions = {},
): Promise<DesktopStartResult> {
  const platform = host.platform ?? process.platform;
  const paths =
    options.paths ??
    resolvePortablePaths({
      isPackaged: host.isPackaged,
      execPath: host.execPath,
      resourcesPath: host.resourcesPath,
      platform,
      devRepoRoot: host.devRepoRoot,
      portableRootOverride: host.portableRootOverride,
      env: host.env,
    });

  preparePortableDirectories(paths);
  host.setPath('userData', paths.electronUserDataDir);
  host.setPath('sessionData', paths.electronUserDataDir);
  host.setPath('crashDumps', paths.electronCrashDumpsDir);
  host.setPath('logs', paths.electronLogsDir);

  const logger = createDesktopLogger(paths.logsDir);
  logger.info(
    `[desktop] portable root=${paths.portableRoot} dataDir=${paths.dataDir}`,
  );

  const hasLock = host.requestSingleInstanceLock();
  if (!hasLock) {
    logger.info('[desktop] another instance is already running; exiting');
    host.quit();
    return { status: 'secondary-instance', paths };
  }

  const controller = new DesktopController(
    host,
    paths,
    options,
    logger,
    platform,
  );
  host.onSecondInstance(() => controller.focusMainWindow());
  host.onWindowAllClosed(() => {
    if (!controller.shouldKeepRunningInTray()) {
      void controller.quit();
    }
  });
  host.onBeforeQuit((event) => {
    if (!controller.hasExited()) {
      event.preventDefault();
      void controller.quit();
    }
  });

  await host.whenReady();
  const appVersion = host.appVersion?.trim() || '0.0.0';
  let updater: DesktopUpdater | null = null;
  const applyMenu = (): void => {
    if (!host.setApplicationMenu) {
      return;
    }
    const template = buildChineseHelpMenuTemplate({
      currentVersion: appVersion,
      stagedVersion: updater?.getStagedVersion(),
      onCheckOrInstallUpdate: () => {
        if (updater) {
          controller.trackBackgroundTask(
            updater.checkManually(),
            'manual update check',
          );
        }
      },
      onOpenDataDir: () => {
        if (host.openPath) {
          void Promise.resolve(host.openPath(paths.dataDir)).catch(
            (error: unknown) => {
              logger.warn(
                `[desktop] failed to open data dir: ${describeError(error)}`,
              );
            },
          );
        }
      },
      onShowAbout: () => {
        if (host.showMessageBox) {
          void host
            .showMessageBox({
              type: 'info',
              title: '关于潜读',
              message: `潜读（Qiandu）v${appVersion.replace(/^v/i, '')}`,
              detail: `本地数据目录：${paths.dataDir}\n\n所有书籍、笔记、AI 配置与复习记录均保存在程序同级的 data 目录中。`,
              buttons: ['确定'],
              defaultId: 0,
            })
            .catch((error: unknown) => {
              logger.warn(
                `[desktop] failed to show about dialog: ${describeError(error)}`,
              );
            });
        }
      },
    });
    host.setApplicationMenu(template);
  };

  if (host.showMessageBox) {
    updater = new DesktopUpdater({
      currentVersion: appVersion,
      portableRoot: paths.portableRoot,
      dataDir: paths.dataDir,
      exePath: host.execPath,
      platform,
      env: host.env ?? process.env,
      fetchImpl: host.updateFetchImpl ?? options.fetchImpl ?? fetch,
      showMessageBox: (dialogOptions) => host.showMessageBox!(dialogOptions),
      openExternal: (url) => host.openExternal(url),
      onStateChanged: (state) => {
        controller.sendHostUpdateState(state);
      },
      onStagedVersionChanged: () => {
        applyMenu();
      },
      requestInstallRestart: () => {
        void controller.quit();
      },
    });
    controller.setUpdater(updater);
  }

  applyMenu();
  if (host.createTray) {
    const trayHandle = host.createTray();
    controller.setTray(
      createTrayController({
        tray: trayHandle,
        dataDir: paths.dataDir,
        onOpenMainWindow: () => controller.focusMainWindow(),
        onQuitCompletely: () => {
          void controller.quit();
        },
        onPersistError: (error) => {
          logger.warn(
            `[desktop] failed to persist tray preference: ${describeError(error)}`,
          );
        },
      }),
    );
  }
  const window = host.createMainWindow();
  controller.attachWindow(window);
  await controller.presentLoadingPage();

  if (updater) {
    await updater.runStartupCleanupAndNotice();
  }

  try {
    const backend = await controller.startBackend();
    controller.setAppOrigin(backend.url);
    const startupUrl = await controller.resolveStartupWindowUrl(backend);
    await window.loadURL(startupUrl);
    controller.markReady();
    logger.info(`[desktop] loaded UI at ${backend.url}`);
    if (updater) {
      controller.trackBackgroundTask(
        updater.checkOnStartup(),
        'startup update check',
      );
    }
    return { status: 'running', paths, app: controller };
  } catch (error) {
    const startupError = normalizeError(error);
    if (controller.isStopping()) {
      logger.info(
        `[desktop] startup interrupted by quit: ${startupError.message}`,
      );
      return {
        status: 'startup-failed',
        paths,
        app: controller,
        error: startupError,
      };
    }
    logger.error(`[desktop] backend startup failed: ${startupError.message}`);
    const details =
      startupError instanceof StartupError ? startupError.details : '';
    const errorHtml = renderErrorPageHtml({
      message: startupError.message,
      details,
      logsDir: paths.logsDir,
      dataDir: paths.dataDir,
    });
    try {
      await window.loadURL(htmlToDataUrl(errorHtml));
    } catch (loadError) {
      logger.error(
        `[desktop] failed to load diagnostic page: ${describeError(loadError)}`,
      );
    }
    return {
      status: 'startup-failed',
      paths,
      app: controller,
      error: startupError,
    };
  }
}
