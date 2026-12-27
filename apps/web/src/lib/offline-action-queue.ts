import type {
  OfflineCreateNoteAction,
  OfflineMentalReviewAction,
} from '@qiandu/shared';
import { offlineCache } from './offline-cache.ts';

function requestId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `offline-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

export async function enqueueOfflineCreateNote(
  action: Omit<OfflineCreateNoteAction, 'requestId' | 'noteId'>,
  cache: typeof offlineCache = offlineCache,
): Promise<OfflineCreateNoteAction> {
  const id = requestId();
  const queued: OfflineCreateNoteAction = {
    ...action,
    requestId: id,
    noteId: `offline-note-${id}`,
  };
  await cache.enqueueOfflineAction(queued);
  return queued;
}

export async function enqueueOfflineMentalReview(
  action: Omit<OfflineMentalReviewAction, 'requestId'>,
  cache: typeof offlineCache = offlineCache,
): Promise<OfflineMentalReviewAction> {
  const queued: OfflineMentalReviewAction = {
    ...action,
    requestId: requestId(),
  };
  await cache.enqueueOfflineAction(queued);
  await cache.completeOfflineReview(action.objectId);
  return queued;
}
