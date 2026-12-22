import {
  DEFAULT_TASK_TYPE_MAX_CONCURRENCY,
  FOREGROUND_TASK_TYPES,
  type GatewayTaskType,
} from '@qiandu/shared';

interface ConcurrencyQueueOptions {
  readonly defaultTaskTypeLimit?: number;
  readonly taskTypeLimits?: Partial<Record<GatewayTaskType, number>>;
}

interface AcquireSlotOptions {
  readonly taskType: GatewayTaskType;
  readonly providerId: string;
  readonly providerLimit: number;
  readonly signal?: AbortSignal;
}

export interface ConcurrencyQueueSnapshot {
  readonly activeByTaskType: Readonly<Partial<Record<GatewayTaskType, number>>>;
  readonly activeByProvider: Readonly<Record<string, number>>;
  readonly queued: number;
}

type ReleaseFn = () => void;

interface QueuedWaiter {
  readonly seq: number;
  readonly priority: number;
  readonly taskType: GatewayTaskType;
  readonly providerId: string;
  readonly providerLimit: number;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
  readonly resolve: (release: ReleaseFn) => void;
  readonly reject: (reason: unknown) => void;
}

const FOREGROUND_SET = new Set<GatewayTaskType>(FOREGROUND_TASK_TYPES);

function createAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

function isForegroundTaskType(taskType: GatewayTaskType): boolean {
  return FOREGROUND_SET.has(taskType);
}

export function createTwoLevelConcurrencyQueue(
  options?: ConcurrencyQueueOptions,
) {
  const defaultTaskTypeLimit =
    options?.defaultTaskTypeLimit ?? DEFAULT_TASK_TYPE_MAX_CONCURRENCY;
  const taskTypeLimits = options?.taskTypeLimits ?? {};

  const activeByTaskType = new Map<GatewayTaskType, number>();
  const activeByProvider = new Map<string, number>();
  const waiters: QueuedWaiter[] = [];
  let seqCounter = 0;

  function getTaskTypeLimit(taskType: GatewayTaskType): number {
    const custom = taskTypeLimits[taskType];
    return custom !== undefined && custom > 0 ? custom : defaultTaskTypeLimit;
  }

  function hasTaskTypeSlot(taskType: GatewayTaskType): boolean {
    const activeTask = activeByTaskType.get(taskType) ?? 0;
    return activeTask < getTaskTypeLimit(taskType);
  }

  function hasProviderSlot(providerId: string, providerLimit: number): boolean {
    const activeProv = activeByProvider.get(providerId) ?? 0;
    const effectiveProviderLimit = Math.max(1, providerLimit);
    return activeProv < effectiveProviderLimit;
  }

  function canAcquire(
    taskType: GatewayTaskType,
    providerId: string,
    providerLimit: number,
  ): boolean {
    return (
      hasTaskTypeSlot(taskType) && hasProviderSlot(providerId, providerLimit)
    );
  }

  function grantSlots(
    taskType: GatewayTaskType,
    providerId: string,
  ): ReleaseFn {
    activeByTaskType.set(taskType, (activeByTaskType.get(taskType) ?? 0) + 1);
    activeByProvider.set(
      providerId,
      (activeByProvider.get(providerId) ?? 0) + 1,
    );

    let released = false;
    return () => {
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

      drain();
    };
  }

  function drain(): void {
    if (waiters.length === 0) {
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
          canAcquire(waiter.taskType, waiter.providerId, waiter.providerLimit)
        ) {
          waiters.splice(i, 1);
          if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener('abort', waiter.onAbort);
          }
          const release = grantSlots(waiter.taskType, waiter.providerId);
          waiter.resolve(release);
          progressed = true;
          break;
        }
      }
    }
  }

  function acquire(acquireOptions: AcquireSlotOptions): Promise<ReleaseFn> {
    const { taskType, providerId, providerLimit, signal } = acquireOptions;

    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    if (
      waiters.length === 0 &&
      canAcquire(taskType, providerId, providerLimit)
    ) {
      return Promise.resolve(grantSlots(taskType, providerId));
    }

    // A higher/equal-priority waiter only blocks an incoming task on a resource that the waiter is actually eligible to contend for (no head-of-line blocking when a waiter is stalled solely on its own taskType or another provider's limit).
    const priority = isForegroundTaskType(taskType) ? 1 : 0;
    const hasBlockingHigherOrEqualWaiter = waiters.some((w) => {
      if (w.priority < priority) {
        return false;
      }
      const contendsTaskType =
        w.taskType === taskType &&
        hasProviderSlot(w.providerId, w.providerLimit);
      const contendsProvider =
        w.providerId === providerId && hasTaskTypeSlot(w.taskType);
      return contendsTaskType || contendsProvider;
    });
    if (
      !hasBlockingHigherOrEqualWaiter &&
      canAcquire(taskType, providerId, providerLimit)
    ) {
      return Promise.resolve(grantSlots(taskType, providerId));
    }

    return new Promise<ReleaseFn>((resolve, reject) => {
      const seq = seqCounter;
      seqCounter += 1;

      const waiter: QueuedWaiter = {
        seq,
        priority,
        taskType,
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

  function getSnapshot(): ConcurrencyQueueSnapshot {
    const taskObj: Partial<Record<GatewayTaskType, number>> = {};
    for (const [k, v] of activeByTaskType.entries()) {
      taskObj[k] = v;
    }
    const provObj: Record<string, number> = {};
    for (const [k, v] of activeByProvider.entries()) {
      provObj[k] = v;
    }
    return {
      activeByTaskType: taskObj,
      activeByProvider: provObj,
      queued: waiters.length,
    };
  }

  return {
    acquire,
    getSnapshot,
  };
}
