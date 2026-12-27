import {
  DEFAULT_TASK_TYPE_MAX_CONCURRENCY,
  FOREGROUND_TASK_TYPES,
  type GatewayTaskType,
} from '@qiandu/shared';

export type GatewayLane = 'interactive' | 'background';

interface ConcurrencyQueueOptions {
  readonly defaultTaskTypeLimit?: number;
  readonly taskTypeLimits?: Partial<Record<GatewayTaskType, number>>;
}

interface AcquireSlotOptions {
  readonly taskType: GatewayTaskType;
  readonly lane?: GatewayLane;
  readonly providerId: string;
  readonly providerLimit: number;
  readonly signal?: AbortSignal;
}

export interface SemaphorePermit {
  release(): void;
  readonly released: boolean;
  readonly lastEventAt: number | null;
  touch(): void;
}

export interface ConcurrencyQueueSnapshot {
  readonly activeByTaskType: Readonly<Partial<Record<GatewayTaskType, number>>>;
  readonly activeByProvider: Readonly<Record<string, number>>;
  readonly backgroundActiveByProvider: Readonly<Record<string, number>>;
  readonly reservedForegroundByProvider: Readonly<Record<string, number>>;
  readonly queued: number;
  readonly queuedForeground: number;
}

type ReleaseFn = () => void;

interface QueuedWaiter {
  readonly seq: number;
  readonly priority: number;
  readonly taskType: GatewayTaskType;
  readonly lane: GatewayLane;
  readonly providerId: string;
  readonly providerLimit: number;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
  readonly resolve: (permit: SemaphorePermit) => void;
  readonly reject: (reason: unknown) => void;
}

const FOREGROUND_SET = new Set<GatewayTaskType>(FOREGROUND_TASK_TYPES);
const DEFAULT_FOREGROUND_DRAIN_TIMEOUT_MS = 5_000;

function createAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

function resolveEffectiveLane(
  taskType: GatewayTaskType,
  lane?: GatewayLane,
): GatewayLane {
  if (lane !== undefined) {
    return lane;
  }
  return FOREGROUND_SET.has(taskType) ? 'interactive' : 'background';
}

export function createTwoLevelConcurrencyQueue(
  options?: ConcurrencyQueueOptions,
) {
  const defaultTaskTypeLimit =
    options?.defaultTaskTypeLimit ?? DEFAULT_TASK_TYPE_MAX_CONCURRENCY;
  const taskTypeLimits = options?.taskTypeLimits ?? {};

  const activeByTaskType = new Map<GatewayTaskType, number>();
  const activeByProvider = new Map<string, number>();
  const backgroundActiveByProvider = new Map<string, number>();
  const knownProviderLimits = new Map<string, number>();
  const waiters: QueuedWaiter[] = [];
  const foregroundDrainWaiters = new Set<() => void>();
  let seqCounter = 0;

  function getQueuedForegroundCount(): number {
    let count = 0;
    for (const waiter of waiters) {
      if (waiter.priority > 0) {
        count += 1;
      }
    }
    return count;
  }

  function notifyForegroundDrainedIfEmpty(): void {
    if (foregroundDrainWaiters.size === 0 || getQueuedForegroundCount() > 0) {
      return;
    }
    const callbacks = Array.from(foregroundDrainWaiters);
    foregroundDrainWaiters.clear();
    for (const notify of callbacks) {
      notify();
    }
  }

  function recordProviderLimit(
    providerId: string,
    providerLimit: number,
  ): void {
    knownProviderLimits.set(providerId, Math.max(1, providerLimit));
  }

  function getTaskTypeLimit(taskType: GatewayTaskType): number {
    const custom = taskTypeLimits[taskType];
    return custom !== undefined && custom > 0 ? custom : defaultTaskTypeLimit;
  }

  function hasTaskTypeSlot(taskType: GatewayTaskType): boolean {
    const activeTask = activeByTaskType.get(taskType) ?? 0;
    return activeTask < getTaskTypeLimit(taskType);
  }

  function hasProviderSlot(
    lane: GatewayLane,
    providerId: string,
    providerLimit: number,
  ): boolean {
    const activeProv = activeByProvider.get(providerId) ?? 0;
    const effectiveProviderLimit = Math.max(1, providerLimit);
    if (lane === 'interactive') {
      return activeProv < effectiveProviderLimit;
    }
    const maxForBackground = Math.max(1, effectiveProviderLimit - 1);
    return activeProv < maxForBackground;
  }

  function canAcquire(
    taskType: GatewayTaskType,
    lane: GatewayLane,
    providerId: string,
    providerLimit: number,
  ): boolean {
    return (
      hasTaskTypeSlot(taskType) &&
      hasProviderSlot(lane, providerId, providerLimit)
    );
  }

  function grantPermit(
    taskType: GatewayTaskType,
    lane: GatewayLane,
    providerId: string,
  ): SemaphorePermit {
    const isBackground = lane !== 'interactive';
    activeByTaskType.set(taskType, (activeByTaskType.get(taskType) ?? 0) + 1);
    activeByProvider.set(
      providerId,
      (activeByProvider.get(providerId) ?? 0) + 1,
    );
    if (isBackground) {
      backgroundActiveByProvider.set(
        providerId,
        (backgroundActiveByProvider.get(providerId) ?? 0) + 1,
      );
    }

    let released = false;
    let lastEventAt: number | null = null;
    return {
      get released() {
        return released;
      },
      get lastEventAt() {
        return lastEventAt;
      },
      touch() {
        lastEventAt = Date.now();
      },
      release() {
        if (released) {
          return;
        }
        released = true;

        const nextTask = (activeByTaskType.get(taskType) ?? 1) - 1;
        if (nextTask <= 0) {
          activeByTaskType.delete(taskType);
        } else {
          activeByTaskType.set(taskType, nextTask);
        }

        const nextProv = (activeByProvider.get(providerId) ?? 1) - 1;
        if (nextProv <= 0) {
          activeByProvider.delete(providerId);
        } else {
          activeByProvider.set(providerId, nextProv);
        }

        if (isBackground) {
          const nextBg = (backgroundActiveByProvider.get(providerId) ?? 1) - 1;
          if (nextBg <= 0) {
            backgroundActiveByProvider.delete(providerId);
          } else {
            backgroundActiveByProvider.set(providerId, nextBg);
          }
        }

        drain();
      },
    };
  }

  function drain(): void {
    if (waiters.length === 0) {
      notifyForegroundDrainedIfEmpty();
      return;
    }

    // Foreground (priority 1) preempts background (priority 0); FIFO within same priority.
    waiters.sort((a, b) => b.priority - a.priority || a.seq - b.seq);

    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let i = 0; i < waiters.length; i += 1) {
        const waiter = waiters[i]!;
        if (
          canAcquire(
            waiter.taskType,
            waiter.lane,
            waiter.providerId,
            waiter.providerLimit,
          )
        ) {
          waiters.splice(i, 1);
          if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener('abort', waiter.onAbort);
          }
          const permit = grantPermit(
            waiter.taskType,
            waiter.lane,
            waiter.providerId,
          );
          waiter.resolve(permit);
          progressed = true;
          break;
        }
      }
    }
    notifyForegroundDrainedIfEmpty();
  }

  function acquirePermit(
    acquireOptions: AcquireSlotOptions,
  ): Promise<SemaphorePermit> {
    const { taskType, providerId, providerLimit, signal } = acquireOptions;
    const lane = resolveEffectiveLane(taskType, acquireOptions.lane);

    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    recordProviderLimit(providerId, providerLimit);

    if (
      waiters.length === 0 &&
      canAcquire(taskType, lane, providerId, providerLimit)
    ) {
      return Promise.resolve(grantPermit(taskType, lane, providerId));
    }

    // A higher/equal-priority waiter only blocks an incoming task on a resource that the waiter is actually eligible to contend for (no head-of-line blocking when a waiter is stalled solely on its own taskType or another provider's limit).
    const priority = lane === 'interactive' ? 1 : 0;
    const hasBlockingHigherOrEqualWaiter = waiters.some((w) => {
      if (w.priority < priority) {
        return false;
      }
      const contendsTaskType =
        w.taskType === taskType &&
        hasProviderSlot(w.lane, w.providerId, w.providerLimit);
      const contendsProvider =
        w.providerId === providerId && hasTaskTypeSlot(w.taskType);
      return contendsTaskType || contendsProvider;
    });
    if (
      !hasBlockingHigherOrEqualWaiter &&
      canAcquire(taskType, lane, providerId, providerLimit)
    ) {
      return Promise.resolve(grantPermit(taskType, lane, providerId));
    }

    return new Promise<SemaphorePermit>((resolve, reject) => {
      const seq = seqCounter;
      seqCounter += 1;

      const waiter: QueuedWaiter = {
        seq,
        priority,
        taskType,
        lane,
        providerId,
        providerLimit,
        signal,
        resolve,
        reject,
        onAbort: signal
          ? () => {
              const idx = waiters.indexOf(waiter);
              if (idx !== -1) {
                waiters.splice(idx, 1);
                reject(createAbortError(signal));
                drain();
              }
            }
          : undefined,
      };

      if (signal && waiter.onAbort) {
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }

      waiters.push(waiter);
    });
  }

  function acquire(acquireOptions: AcquireSlotOptions): Promise<ReleaseFn> {
    return acquirePermit(acquireOptions).then(
      (permit) => () => permit.release(),
    );
  }

  function getSnapshot(): ConcurrencyQueueSnapshot {
    const taskObj: Partial<Record<GatewayTaskType, number>> = {};
    for (const [k, v] of activeByTaskType.entries()) {
      taskObj[k] = v;
    }
    const provObj: Record<string, number> = {};
    for (const [k, v] of activeByProvider.entries()) {
      provObj[k] = v;
    }
    const bgProvObj: Record<string, number> = {};
    for (const [k, v] of backgroundActiveByProvider.entries()) {
      bgProvObj[k] = v;
    }
    const reservedObj: Record<string, number> = {};
    for (const [k, limit] of knownProviderLimits.entries()) {
      reservedObj[k] = limit >= 2 ? 1 : 0;
    }
    const queuedForeground = getQueuedForegroundCount();
    return {
      activeByTaskType: taskObj,
      activeByProvider: provObj,
      backgroundActiveByProvider: bgProvObj,
      reservedForegroundByProvider: reservedObj,
      queued: waiters.length,
      queuedForeground,
    };
  }

  function waitForForegroundDrain(
    signal?: AbortSignal,
    timeoutMs = DEFAULT_FOREGROUND_DRAIN_TIMEOUT_MS,
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    if (getQueuedForegroundCount() === 0) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown): void => {
        if (settled) {
          return;
        }
        settled = true;
        foregroundDrainWaiters.delete(onDrained);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error !== undefined) {
          reject(error);
        } else {
          resolve();
        }
      };
      const onDrained = (): void => finish();
      const onAbort = (): void => {
        finish(signal ? createAbortError(signal) : undefined);
      };
      const timer = setTimeout(() => finish(), Math.max(0, timeoutMs));
      foregroundDrainWaiters.add(onDrained);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  return {
    acquire,
    acquirePermit,
    waitForForegroundDrain,
    getSnapshot,
  };
}
