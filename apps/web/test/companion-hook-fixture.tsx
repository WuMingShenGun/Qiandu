import { createRoot } from 'react-dom/client';
import { useCompanionThread } from '../src/components/reader/companion/useCompanionThread.ts';

type HookClient = NonNullable<
  Parameters<typeof useCompanionThread>[0]['client']
>;

type DeferredMethod =
  | 'listThreads'
  | 'getThread'
  | 'createThread'
  | 'updateThread'
  | 'deleteThread'
  | 'turn';

interface DeferredEntry {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

const pending: Record<DeferredMethod, DeferredEntry[]> = {
  listThreads: [],
  getThread: [],
  createThread: [],
  updateThread: [],
  deleteThread: [],
  turn: [],
};

const callCounts: Record<DeferredMethod | 'cancel', number> = {
  listThreads: 0,
  getThread: 0,
  createThread: 0,
  updateThread: 0,
  deleteThread: 0,
  turn: 0,
  cancel: 0,
};

function deferred(method: DeferredMethod) {
  callCounts[method] += 1;
  return new Promise<never>((resolve, reject) => {
    pending[method].push({
      resolve: resolve as (value: unknown) => void,
      reject,
    });
  });
}

const fakeClient = {
  listThreads: () => deferred('listThreads'),
  createThread: () => deferred('createThread'),
  getThread: () => deferred('getThread'),
  updateThread: () => deferred('updateThread'),
  deleteThread: () => deferred('deleteThread'),
  cancel: () => {
    callCounts.cancel += 1;
    return Promise.resolve({ canceled: false, requestId: null });
  },
  turn: () => deferred('turn'),
} as unknown as HookClient;

let latest: ReturnType<typeof useCompanionThread> | null = null;
let lastCall: { ok: boolean; error?: string } | null = null;

interface Snapshot {
  readonly activeThreadId: string | null;
  readonly activeThreadKey: string | null;
  readonly activeThreadTitle: string | null;
  readonly detailThreadId: string | null;
  readonly threadIds: readonly string[];
  readonly trackMode: string | null;
  readonly intensity: string | null;
  readonly loading: boolean;
  readonly detailLoading: boolean;
  readonly busy: boolean;
  readonly mutating: boolean;
  readonly error: string;
  readonly refreshError: string;
  readonly loadError: string;
}

function snapshot(): Snapshot | null {
  if (!latest) return null;
  return {
    activeThreadId: latest.activeThreadId,
    activeThreadKey: latest.activeThread?.id ?? null,
    activeThreadTitle: latest.activeThread?.title ?? null,
    detailThreadId: latest.detail?.thread.id ?? null,
    threadIds: latest.threads.map((thread) => thread.id),
    trackMode: latest.detail?.cursor.trackMode ?? null,
    intensity: latest.detail?.cursor.intensity ?? null,
    loading: latest.loading,
    detailLoading: latest.detailLoading,
    busy: latest.busy,
    mutating: latest.mutating,
    error: latest.error,
    refreshError: latest.refreshError,
    loadError: latest.loadError,
  };
}

declare global {
  interface Window {
    __companionHook?: {
      pendingCount(method: string): number;
      resolveNext(method: string, value: unknown): void;
      resolveAt(method: string, index: number, value: unknown): void;
      rejectNext(method: string, message: string): void;
      callCount(method: string): number;
      invoke(method: string, ...args: unknown[]): boolean;
      lastCall(): { ok: boolean; error?: string } | null;
      state(): Snapshot | null;
    };
  }
}

window.__companionHook = {
  pendingCount(method) {
    const queue = pending[method as DeferredMethod];
    if (!queue) throw new Error(`unknown method ${method}`);
    return queue.length;
  },
  resolveNext(method, value) {
    const entry = pending[method as DeferredMethod]?.shift();
    if (!entry) throw new Error(`no pending ${method} request`);
    entry.resolve(value);
  },
  resolveAt(method, index, value) {
    const queue = pending[method as DeferredMethod];
    if (!queue) throw new Error(`unknown method ${method}`);
    const [entry] = queue.splice(index, 1);
    if (!entry) throw new Error(`no pending ${method} request at ${index}`);
    entry.resolve(value);
  },
  rejectNext(method, message) {
    const entry = pending[method as DeferredMethod]?.shift();
    if (!entry) throw new Error(`no pending ${method} request`);
    entry.reject(new TypeError(message));
  },
  callCount(method) {
    const count = callCounts[method as DeferredMethod | 'cancel'];
    if (count === undefined) throw new Error(`unknown method ${method}`);
    return count;
  },
  invoke(method, ...args) {
    if (!latest) throw new Error('hook not mounted');
    const target = latest as unknown as Record<
      string,
      (...input: unknown[]) => unknown
    >;
    const action = target[method];
    if (typeof action !== 'function')
      throw new Error(`unknown action ${method}`);
    const result = action.apply(latest, args);
    if (result instanceof Promise) {
      lastCall = null;
      void result.then(
        () => {
          lastCall = { ok: true };
        },
        (error: unknown) => {
          lastCall = {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        },
      );
    }
    return true;
  },
  lastCall() {
    return lastCall;
  },
  state() {
    return snapshot();
  },
};

function Harness() {
  const thread = useCompanionThread({
    bookId: 'book',
    currentPhysicalPage: 2,
    client: fakeClient,
  });
  latest = thread;
  return (
    <pre data-companion-hook-state="true">
      {JSON.stringify({
        activeThreadId: thread.activeThreadId,
        detailThreadId: thread.detail?.thread.id ?? null,
        threadIds: thread.threads.map((item) => item.id),
        mutating: thread.mutating,
        refreshError: thread.refreshError,
      })}
    </pre>
  );
}

createRoot(document.getElementById('root')!).render(<Harness />);
