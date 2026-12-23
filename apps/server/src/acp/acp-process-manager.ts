import type { AcpDriver, Clock } from '@qiandu/shared';
import { APP_VERSION } from '../config.ts';
import type { SecretRedactor } from '../secrets/redaction.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import { buildChildProcessEnv, type ParsedAcpEnv } from './acp-env.ts';
import {
  AcpJsonRpcError,
  createAcpJsonRpcClient,
  type AcpJsonRpcClient,
} from './acp-jsonrpc.ts';
import {
  ensureAuthHomeDir,
  prepareAcpWorkspace,
  type ResolvedAuthHome,
} from './acp-workspace.ts';

export interface AcpProviderRuntimeSpec {
  readonly providerId: string;
  readonly driver: AcpDriver;
  readonly command: string;
  readonly args: readonly string[];
  readonly authHome: ResolvedAuthHome;
  readonly parsedEnv: ParsedAcpEnv;
  readonly pureChat: boolean;
  readonly idleTimeoutMs: number;
}

interface AcpInitializeInfo {
  readonly protocolVersion?: number | string;
  readonly agentName?: string;
  readonly accountLabel?: string | null;
  readonly raw: Record<string, unknown>;
}

export interface ManagedAcpProcess {
  readonly providerId: string;
  readonly generation: number;
  readonly client: AcpJsonRpcClient;
  readonly workspaceDir: string;
  readonly envHash: string;
  readonly configSignature: string;
  readonly idleTimeoutMs: number;
  readonly initializeInfo: AcpInitializeInfo;
  activeCalls: number;
  lastActivityMs: number;
}

interface AcpProcessInfo {
  readonly providerId: string;
  readonly pid: number | null;
  readonly running: boolean;
  readonly envHash: string;
  readonly activeCalls: number;
  readonly lastActivityMs: number;
  readonly spawnCount: number;
}

interface AcpProcessManagerOptions {
  readonly dataDir: DataDirLayout;
  readonly clock: Clock;
  readonly redactor: SecretRedactor;
  readonly resolveSpec: (providerId: string) => AcpProviderRuntimeSpec | null;
  readonly idleSweepIntervalMs?: number;
  readonly killGraceMs?: number;
  readonly initializeTimeoutMs?: number;
  readonly onAuthError?: (providerId: string) => void;
}

interface AcquireAcpProcessOptions {
  readonly signal?: AbortSignal;
  readonly forceFresh?: boolean;
  readonly replaceProcess?: ManagedAcpProcess;
}

interface AcquiredAcpProcess {
  readonly process: ManagedAcpProcess;
  readonly release: () => void;
}

interface SharedStart {
  readonly configSignature: string;
  readonly generation: number;
  readonly controller: AbortController;
  readonly waiters: Set<symbol>;
  readonly promise: Promise<ManagedAcpProcess>;
}

interface ProviderLifecycleState {
  generation: number;
  active: ManagedAcpProcess | null;
  sharedStart: SharedStart | null;
  opTail: Promise<void>;
}

const DEFAULT_IDLE_SWEEP_INTERVAL_MS = 30_000;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000;

function computeConfigSignature(spec: AcpProviderRuntimeSpec): string {
  return JSON.stringify({
    driver: spec.driver,
    command: spec.command,
    args: spec.args,
    authHome: spec.authHome.absolutePath,
    envHash: spec.parsedEnv.hash,
    pureChat: spec.pureChat,
    idleTimeoutMs: spec.idleTimeoutMs,
  });
}

function parseInitializeInfo(raw: unknown): AcpInitializeInfo {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const protocolVersion =
    typeof obj.protocolVersion === 'number' ||
    typeof obj.protocolVersion === 'string'
      ? obj.protocolVersion
      : undefined;
  const agentInfo =
    obj.agentInfo &&
    typeof obj.agentInfo === 'object' &&
    !Array.isArray(obj.agentInfo)
      ? (obj.agentInfo as Record<string, unknown>)
      : null;
  const agentName =
    typeof agentInfo?.name === 'string' ? agentInfo.name : undefined;
  const accountLabel =
    typeof agentInfo?.accountLabel === 'string'
      ? agentInfo.accountLabel
      : typeof obj.accountLabel === 'string'
        ? obj.accountLabel
        : null;

  return {
    protocolVersion,
    agentName,
    accountLabel,
    raw: obj,
  };
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('Aborted', 'AbortError');
}

export function createAcpProcessManager(options: AcpProcessManagerOptions) {
  const { dataDir, clock, redactor } = options;
  const killGraceMs = options.killGraceMs;
  const initializeTimeoutMs =
    options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;

  const states = new Map<string, ProviderLifecycleState>();
  const spawnCounts = new Map<string, number>();

  let shuttingDown = false;
  let idleSweepTimer: ReturnType<typeof setInterval> | null = null;

  function getOrCreateState(providerId: string): ProviderLifecycleState {
    let state = states.get(providerId);
    if (!state) {
      state = {
        generation: 0,
        active: null,
        sharedStart: null,
        opTail: Promise.resolve(),
      };
      states.set(providerId, state);
    }
    return state;
  }

  function runSerialized<T>(
    providerId: string,
    fn: (state: ProviderLifecycleState) => Promise<T> | T,
  ): Promise<T> {
    const state = getOrCreateState(providerId);
    const resultPromise = state.opTail.then(() => fn(state));
    state.opTail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  function wrapAcquired(managed: ManagedAcpProcess): AcquiredAcpProcess {
    let released = false;
    return {
      process: managed,
      release() {
        if (released) {
          return;
        }
        released = true;
        managed.activeCalls = Math.max(0, managed.activeCalls - 1);
        managed.lastActivityMs = clock.nowMs();
      },
    };
  }

  const sweepIntervalMs =
    options.idleSweepIntervalMs ?? DEFAULT_IDLE_SWEEP_INTERVAL_MS;
  if (sweepIntervalMs > 0) {
    idleSweepTimer = setInterval(() => {
      void sweepIdleProcesses().catch(() => undefined);
    }, sweepIntervalMs);
    idleSweepTimer.unref();
  }

  async function spawnAndInitialize(
    spec: AcpProviderRuntimeSpec,
    configSignature: string,
    generation: number,
    signal: AbortSignal,
  ): Promise<ManagedAcpProcess> {
    if (!spec.command || spec.command.trim().length === 0) {
      throw new AcpJsonRpcError({
        message: `ACP provider "${spec.providerId}" has no command configured.`,
        retryable: false,
      });
    }

    ensureAuthHomeDir(spec.authHome);
    const workspace = prepareAcpWorkspace({
      dataDir,
      providerId: spec.providerId,
      driver: spec.driver,
    });

    const childEnv = buildChildProcessEnv({
      parsedEnv: spec.parsedEnv,
      authHomeAbsPath: spec.authHome.absolutePath,
      driver: spec.driver,
    });

    spawnCounts.set(
      spec.providerId,
      (spawnCounts.get(spec.providerId) ?? 0) + 1,
    );

    const state = getOrCreateState(spec.providerId);
    let managedRef: ManagedAcpProcess | null = null;
    const client = createAcpJsonRpcClient({
      command: spec.command,
      args: spec.args,
      cwd: workspace.absolutePath,
      env: childEnv,
      redactor,
      killGraceMs,
      onExit: () => {
        if (managedRef !== null && state.active === managedRef) {
          state.active = null;
        }
      },
    });

    try {
      const initRaw = await client.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: 'qiandu',
            title: 'Qiandu',
            version: APP_VERSION,
          },
        },
        {
          signal,
          timeoutMs: initializeTimeoutMs,
        },
      );

      if (shuttingDown || signal.aborted) {
        await client.close();
        throw new AcpJsonRpcError({
          message: shuttingDown
            ? 'ACP process manager is shutting down.'
            : 'ACP process startup was canceled.',
          isProcessExit: true,
          retryable: false,
        });
      }

      const nowMs = clock.nowMs();
      const entry: ManagedAcpProcess = {
        providerId: spec.providerId,
        generation,
        client,
        workspaceDir: workspace.absolutePath,
        envHash: spec.parsedEnv.hash,
        configSignature,
        idleTimeoutMs: spec.idleTimeoutMs,
        initializeInfo: parseInitializeInfo(initRaw),
        activeCalls: 0,
        lastActivityMs: nowMs,
      };
      managedRef = entry;
      return entry;
    } catch (error) {
      await client.close().catch(() => undefined);
      if (error instanceof AcpJsonRpcError && error.isAuthRequired) {
        options.onAuthError?.(spec.providerId);
      }
      throw error;
    }
  }

  async function awaitSharedStartForCaller(
    sharedStart: SharedStart,
    waiterId: symbol,
    signal?: AbortSignal,
  ): Promise<ManagedAcpProcess> {
    if (signal?.aborted) {
      sharedStart.waiters.delete(waiterId);
      if (sharedStart.waiters.size === 0) {
        sharedStart.controller.abort(abortReason(signal));
      }
      throw abortReason(signal);
    }

    return new Promise<ManagedAcpProcess>((resolveWait, rejectWait) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        sharedStart.waiters.delete(waiterId);
        if (sharedStart.waiters.size === 0) {
          sharedStart.controller.abort(abortReason(signal));
        }
        rejectWait(abortReason(signal));
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      sharedStart.promise.then(
        (managed) => {
          if (settled) {
            return;
          }
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          sharedStart.waiters.delete(waiterId);
          resolveWait(managed);
        },
        (error) => {
          if (settled) {
            return;
          }
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          sharedStart.waiters.delete(waiterId);
          rejectWait(error);
        },
      );
    });
  }

  async function awaitPromiseWithSignal(
    promise: Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!signal) {
      await promise;
      return;
    }
    if (signal.aborted) {
      throw abortReason(signal);
    }
    await new Promise<void>((resolveWait, rejectWait) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        rejectWait(abortReason(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        () => {
          if (settled) {
            return;
          }
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolveWait();
        },
        () => {
          if (settled) {
            return;
          }
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolveWait();
        },
      );
    });
  }

  async function acquireProcess(
    providerId: string,
    opts?: AcquireAcpProcessOptions,
  ): Promise<AcquiredAcpProcess> {
    if (shuttingDown) {
      throw new AcpJsonRpcError({
        message: 'ACP process manager is shutting down.',
        isProcessExit: true,
        retryable: false,
      });
    }
    if (opts?.signal?.aborted) {
      throw abortReason(opts.signal);
    }

    const initialState = getOrCreateState(providerId);
    const requiredMinGeneration = opts?.replaceProcess
      ? opts.replaceProcess.generation + 1
      : opts?.forceFresh
        ? initialState.sharedStart !== null
          ? initialState.sharedStart.generation
          : initialState.active !== null
            ? initialState.active.generation + 1
            : initialState.generation + 1
        : 0;

    while (true) {
      if (shuttingDown) {
        throw new AcpJsonRpcError({
          message: 'ACP process manager is shutting down.',
          isProcessExit: true,
          retryable: false,
        });
      }
      if (opts?.signal?.aborted) {
        throw abortReason(opts.signal);
      }

      const spec = options.resolveSpec(providerId);
      if (!spec) {
        throw new AcpJsonRpcError({
          message: `ACP provider not found: ${providerId}`,
          retryable: false,
        });
      }
      const configSignature = computeConfigSignature(spec);

      type Decision =
        | { readonly kind: 'aborted' }
        | { readonly kind: 'acquired'; readonly process: ManagedAcpProcess }
        | {
            readonly kind: 'wait_start';
            readonly sharedStart: SharedStart;
            readonly waiterId: symbol;
          }
        | {
            readonly kind: 'await_stale_start';
            readonly sharedStart: SharedStart;
          };

      const decision = await runSerialized<Decision>(
        providerId,
        async (state) => {
          if (shuttingDown) {
            throw new AcpJsonRpcError({
              message: 'ACP process manager is shutting down.',
              isProcessExit: true,
              retryable: false,
            });
          }
          if (opts?.signal?.aborted) {
            return { kind: 'aborted' };
          }

          // Re-check active process inside per-provider lock.
          if (state.active !== null) {
            if (!state.active.client.isAlive()) {
              state.active = null;
            } else if (
              state.active.configSignature === configSignature &&
              state.active.generation >= requiredMinGeneration
            ) {
              state.active.activeCalls += 1;
              state.active.lastActivityMs = clock.nowMs();
              return { kind: 'acquired', process: state.active };
            } else {
              const outdated = state.active;
              state.active = null;
              await outdated.client.close();
            }
          }

          // Re-check in-flight startup inside per-provider lock.
          if (state.sharedStart !== null) {
            if (
              state.sharedStart.configSignature === configSignature &&
              state.sharedStart.generation >= requiredMinGeneration
            ) {
              const waiterId = Symbol('acp-waiter');
              state.sharedStart.waiters.add(waiterId);
              return {
                kind: 'wait_start',
                sharedStart: state.sharedStart,
                waiterId,
              };
            }
            const staleStart = state.sharedStart;
            if (staleStart.waiters.size === 0) {
              staleStart.controller.abort(
                new Error('Superseded by newer ACP startup.'),
              );
            }
            return { kind: 'await_stale_start', sharedStart: staleStart };
          }

          // Start one shared fresh process for this provider.
          const nextGeneration = state.generation + 1;
          state.generation = nextGeneration;
          const controller = new AbortController();
          const waiterId = Symbol('acp-waiter');
          const waiters = new Set<symbol>([waiterId]);

          const startPromise = spawnAndInitialize(
            spec,
            configSignature,
            nextGeneration,
            controller.signal,
          ).then(
            async (managed) => {
              if (state.sharedStart?.generation === nextGeneration) {
                state.sharedStart = null;
              }
              if (
                shuttingDown ||
                controller.signal.aborted ||
                !managed.client.isAlive()
              ) {
                await managed.client.close().catch(() => undefined);
                throw new AcpJsonRpcError({
                  message: shuttingDown
                    ? 'ACP process manager is shutting down.'
                    : 'ACP process startup was canceled.',
                  isProcessExit: true,
                  retryable: false,
                });
              }
              if (state.active !== null && state.active !== managed) {
                await state.active.client.close().catch(() => undefined);
              }
              state.active = managed;
              return managed;
            },
            (err) => {
              if (state.sharedStart?.generation === nextGeneration) {
                state.sharedStart = null;
              }
              throw err;
            },
          );
          // Prevent unhandled rejection if all waiters abort before startup fails.
          void startPromise.catch(() => undefined);

          const sharedStart: SharedStart = {
            configSignature,
            generation: nextGeneration,
            controller,
            waiters,
            promise: startPromise,
          };
          state.sharedStart = sharedStart;

          return {
            kind: 'wait_start',
            sharedStart,
            waiterId,
          };
        },
      );

      if (decision.kind === 'aborted') {
        throw abortReason(opts?.signal);
      }
      if (decision.kind === 'acquired') {
        return wrapAcquired(decision.process);
      }
      if (decision.kind === 'await_stale_start') {
        await awaitPromiseWithSignal(
          decision.sharedStart.promise,
          opts?.signal,
        );
        continue;
      }

      const started = await awaitSharedStartForCaller(
        decision.sharedStart,
        decision.waiterId,
        opts?.signal,
      );

      if (opts?.signal?.aborted) {
        throw abortReason(opts.signal);
      }
      if (shuttingDown) {
        throw new AcpJsonRpcError({
          message: 'ACP process manager is shutting down.',
          isProcessExit: true,
          retryable: false,
        });
      }

      const currentState = getOrCreateState(providerId);
      if (currentState.active !== started || !started.client.isAlive()) {
        // Process was stopped/exited concurrently right after startup; re-evaluate loop.
        continue;
      }

      started.activeCalls += 1;
      started.lastActivityMs = clock.nowMs();
      return wrapAcquired(started);
    }
  }

  async function stopProvider(providerId: string): Promise<void> {
    await runSerialized(providerId, async (state) => {
      if (state.sharedStart !== null) {
        const starting = state.sharedStart;
        starting.controller.abort(new Error('ACP provider stopped.'));
        try {
          const started = await starting.promise;
          if (state.active === started) {
            state.active = null;
          }
          await started.client.close();
        } catch {
          // Ignore startup error during stop.
        }
      }
      if (state.active !== null) {
        const existing = state.active;
        state.active = null;
        await existing.client.close();
      }
    });
  }

  async function restartIfRunning(providerId: string): Promise<boolean> {
    const wasRunning = await runSerialized(providerId, async (state) => {
      const activeAlive = Boolean(
        state.active && state.active.client.isAlive(),
      );
      const hasStarting = state.sharedStart !== null;
      if (!activeAlive && !hasStarting) {
        if (state.active !== null && !activeAlive) {
          state.active = null;
        }
        return false;
      }
      if (state.sharedStart !== null) {
        const starting = state.sharedStart;
        starting.controller.abort(new Error('ACP provider restarting.'));
        try {
          const started = await starting.promise;
          if (state.active === started) {
            state.active = null;
          }
          await started.client.close();
        } catch {
          // Ignore startup error during restart.
        }
      }
      if (state.active !== null) {
        const existing = state.active;
        state.active = null;
        await existing.client.close();
      }
      return true;
    });

    if (!wasRunning) {
      return false;
    }

    const spec = options.resolveSpec(providerId);
    if (!spec) {
      return false;
    }

    const acquired = await acquireProcess(providerId, { forceFresh: true });
    acquired.release();
    return true;
  }

  async function sweepIdleProcesses(): Promise<string[]> {
    const candidateIds: string[] = [];
    const nowMs = clock.nowMs();

    for (const [providerId, state] of states.entries()) {
      const entry = state.active;
      if (!entry) {
        continue;
      }
      if (!entry.client.isAlive()) {
        state.active = null;
        continue;
      }
      if (
        entry.activeCalls === 0 &&
        nowMs - entry.lastActivityMs >= entry.idleTimeoutMs
      ) {
        candidateIds.push(providerId);
      }
    }

    const reclaimedIds: string[] = [];
    for (const providerId of candidateIds) {
      const reclaimed = await runSerialized(providerId, async (state) => {
        const entry = state.active;
        if (!entry) {
          return false;
        }
        if (!entry.client.isAlive()) {
          state.active = null;
          return false;
        }
        if (
          entry.activeCalls === 0 &&
          clock.nowMs() - entry.lastActivityMs >= entry.idleTimeoutMs
        ) {
          state.active = null;
          await entry.client.close();
          return true;
        }
        return false;
      });
      if (reclaimed) {
        reclaimedIds.push(providerId);
      }
    }
    return reclaimedIds;
  }

  function isRunning(providerId: string): boolean {
    const entry = states.get(providerId)?.active ?? null;
    return Boolean(entry && entry.client.isAlive());
  }

  function getProcessInfo(providerId: string): AcpProcessInfo | null {
    const entry = states.get(providerId)?.active ?? null;
    const count = spawnCounts.get(providerId) ?? 0;
    if (!entry) {
      if (count === 0) {
        return null;
      }
      return {
        providerId,
        pid: null,
        running: false,
        envHash: '',
        activeCalls: 0,
        lastActivityMs: 0,
        spawnCount: count,
      };
    }
    return {
      providerId,
      pid: entry.client.pid,
      running: entry.client.isAlive(),
      envHash: entry.envHash,
      activeCalls: entry.activeCalls,
      lastActivityMs: entry.lastActivityMs,
      spawnCount: count,
    };
  }

  async function shutdownAll(): Promise<void> {
    shuttingDown = true;
    if (idleSweepTimer !== null) {
      clearInterval(idleSweepTimer);
      idleSweepTimer = null;
    }

    const ids = Array.from(states.keys());
    await Promise.all(ids.map((id) => stopProvider(id).catch(() => undefined)));
  }

  return {
    acquireProcess,
    stopProvider,
    restartIfRunning,
    sweepIdleProcesses,
    isRunning,
    getProcessInfo,
    reportAuthError(providerId: string): void {
      options.onAuthError?.(providerId);
    },
    shutdownAll,
  };
}

export type AcpProcessManager = ReturnType<typeof createAcpProcessManager>;
