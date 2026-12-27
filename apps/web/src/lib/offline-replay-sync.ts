import type { OfflineReplayResponse } from '@qiandu/shared';
import { offlineCache } from './offline-cache.ts';

let replayInFlight: Promise<{
  applied: number;
  appliedReanchor: number;
  superseded: number;
}> | null = null;

export function syncOfflineReplayQueue(
  notify: (message: string) => void = () => undefined,
  refreshBookNotes: (bookId: string) => void = () => undefined,
): Promise<{ applied: number; appliedReanchor: number; superseded: number }> {
  if (replayInFlight) return replayInFlight;
  replayInFlight = (async () => {
    const summary = { applied: 0, appliedReanchor: 0, superseded: 0 };
    while (navigator.onLine) {
      const queued = await offlineCache.listOfflineActions();
      if (!queued.length) break;
      const batch = queued.slice(0, 50);
      let response: Response;
      try {
        response = await fetch('/v1/offline/replay', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ items: batch }),
        });
      } catch {
        break;
      }
      if (response.status >= 500) break;
      if (response.status >= 400) {
        await offlineCache.deleteOfflineActions(
          batch.map((action) => action.requestId),
        );
        continue;
      }
      if (!response.ok) break;
      const result = (await response.json()) as OfflineReplayResponse;
      const resolved = new Set<string>();
      let reanchors = 0;
      for (const item of result.results) {
        if (
          [
            'applied',
            'applied_reanchor',
            'duplicate_ack',
            'missing_skipped',
            'superseded_ack',
          ].includes(item.itemStatus)
        ) {
          resolved.add(item.requestId);
          if (item.itemStatus === 'applied') summary.applied += 1;
          if (item.itemStatus === 'applied_reanchor') {
            summary.appliedReanchor += 1;
            reanchors += 1;
          }
          if (item.itemStatus === 'superseded_ack') summary.superseded += 1;
          const action = batch.find(
            (entry) => entry.requestId === item.requestId,
          );
          if (
            item.itemStatus === 'applied_reanchor' &&
            action?.actionType === 'create_note'
          )
            refreshBookNotes(action.bookId);
        }
      }
      await offlineCache.deleteOfflineActions([...resolved]);
      if (reanchors)
        notify(
          `离线期间本书排版有更新，${reanchors} 条离线笔记已完整保留正文，可在笔记页重新绑定位置`,
        );
      if (resolved.size === 0) break;
    }
    return summary;
  })().finally(() => {
    replayInFlight = null;
  });
  return replayInFlight;
}

export function installOfflineReplaySync(): () => void {
  const replay = () => {
    if (navigator.onLine) void syncOfflineReplayQueue();
  };
  window.addEventListener('online', replay);
  replay();
  return () => window.removeEventListener('online', replay);
}
