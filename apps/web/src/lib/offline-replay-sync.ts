import type {
  OfflineReplayAction,
  OfflineReplayResponse,
} from '@qiandu/shared';
import { offlineCache } from './offline-cache.ts';

export const OFFLINE_NOTES_SYNCED_EVENT = 'qiandu:offline-notes-synced';

interface OfflineReplaySummary {
  applied: number;
  appliedNotes: number;
  appliedReviews: number;
  appliedReanchor: number;
  superseded: number;
}

const ACKNOWLEDGED_STATUSES = new Set([
  'applied',
  'applied_reanchor',
  'duplicate_ack',
  'missing_skipped',
  'superseded_ack',
]);

let replayInFlight: Promise<OfflineReplaySummary> | null = null;
const notifyListeners = new Set<(message: string) => void>();
const refreshListeners = new Set<(bookId: string) => void>();

function stripQueuedAtMs(
  entry: OfflineReplayAction & { queuedAtMs?: number },
): OfflineReplayAction {
  const rest = { ...entry };
  delete rest.queuedAtMs;
  return rest;
}

function emitNotify(message: string): void {
  for (const listener of notifyListeners) {
    listener(message);
  }
}

function emitRefreshBookNotes(bookId: string): void {
  for (const listener of refreshListeners) {
    listener(bookId);
  }
}

function dispatchOfflineNotesSynced(bookIds: ReadonlySet<string>): void {
  if (
    bookIds.size === 0 ||
    typeof window === 'undefined' ||
    typeof CustomEvent === 'undefined'
  ) {
    return;
  }
  window.dispatchEvent(
    new CustomEvent(OFFLINE_NOTES_SYNCED_EVENT, {
      detail: { bookIds: [...bookIds] },
    }),
  );
}

export function syncOfflineReplayQueue(
  notify?: (message: string) => void,
  refreshBookNotes?: (bookId: string) => void,
  options: {
    readonly cache?: typeof offlineCache;
    readonly baseUrl?: string;
    readonly onBatch?: () => void;
    readonly onResponse?: (status: number) => void;
    readonly isOnline?: () => boolean;
  } = {},
): Promise<OfflineReplaySummary> {
  if (notify) notifyListeners.add(notify);
  if (refreshBookNotes) refreshListeners.add(refreshBookNotes);
  if (replayInFlight) return replayInFlight;
  const cache = options.cache ?? offlineCache;
  replayInFlight = (async () => {
    const summary: OfflineReplaySummary = {
      applied: 0,
      appliedNotes: 0,
      appliedReviews: 0,
      appliedReanchor: 0,
      superseded: 0,
    };
    while (options.isOnline?.() ?? navigator.onLine) {
      const queued = await cache.listOfflineActions();
      if (!queued.length) break;
      const batch = queued.slice(0, 50);
      const payloadItems = batch.map(stripQueuedAtMs);
      let response: Response;
      try {
        options.onBatch?.();
        response = await fetch((options.baseUrl ?? '') + '/v1/offline/replay', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ items: payloadItems }),
        });
        options.onResponse?.(response.status);
      } catch {
        break;
      }
      // Retain queued actions intact on any non-200 HTTP response (401/403/404/408/429/5xx).
      if (response.status !== 200) break;
      let result: OfflineReplayResponse;
      try {
        const parsed =
          (await response.json()) as Partial<OfflineReplayResponse>;
        if (!parsed || !Array.isArray(parsed.results)) break;
        result = { results: parsed.results };
      } catch {
        break;
      }
      const resolved = new Set<string>();
      const syncedBookIds = new Set<string>();
      let reanchors = 0;
      for (const item of result.results) {
        if (ACKNOWLEDGED_STATUSES.has(item.itemStatus)) {
          resolved.add(item.requestId);
          if (item.itemStatus === 'applied') {
            summary.applied += 1;
            if (item.actionType === 'create_note') summary.appliedNotes += 1;
            else summary.appliedReviews += 1;
          }
          if (item.itemStatus === 'applied_reanchor') {
            summary.appliedReanchor += 1;
            reanchors += 1;
          }
          if (item.itemStatus === 'superseded_ack') summary.superseded += 1;
          const action = batch.find(
            (entry) => entry.requestId === item.requestId,
          );
          if (
            (item.itemStatus === 'applied' ||
              item.itemStatus === 'applied_reanchor') &&
            action?.actionType === 'create_note'
          ) {
            syncedBookIds.add(action.bookId);
          }
        }
      }
      await cache.deleteOfflineActions([...resolved]);
      for (const bookId of syncedBookIds) {
        emitRefreshBookNotes(bookId);
      }
      dispatchOfflineNotesSynced(syncedBookIds);
      if (reanchors > 0) {
        emitNotify(
          `离线期间本书排版有更新，${reanchors} 条离线笔记已完整保留正文，可在笔记页重新绑定位置`,
        );
      }
      if (resolved.size === 0) break;
    }
    return summary;
  })().finally(() => {
    notifyListeners.clear();
    refreshListeners.clear();
    replayInFlight = null;
  });
  return replayInFlight;
}

export function installOfflineReplaySync(
  notify?: (message: string) => void,
  refreshBookNotes?: (bookId: string) => void,
): () => void {
  const replay = () => {
    if (navigator.onLine) {
      void syncOfflineReplayQueue(notify, refreshBookNotes);
    }
  };
  window.addEventListener('online', replay);
  replay();
  return () => window.removeEventListener('online', replay);
}
