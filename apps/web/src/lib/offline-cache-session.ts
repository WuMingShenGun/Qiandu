import type { PositionStorageLike } from './reading-position.ts';

let inMemorySequence = 0;

export function createOfflineCacheSession(dbName: string) {
  const key = `${dbName}:session`;
  let epoch = 0;
  const browser = 'window' in globalThis;

  function storage() {
    return (globalThis as { localStorage: PositionStorageLike }).localStorage;
  }

  function read(create: boolean): string | null {
    if (!browser) return String(epoch);
    try {
      const local = storage();
      let marker = local.getItem(key);
      if (!marker) {
        if (!create) return null;
        marker = crypto.getRandomValues(new Uint32Array(4)).join('-');
        local.setItem(key, marker);
      }
      return `${epoch}/${marker}`;
    } catch {
      return null;
    }
  }

  function invalidate() {
    epoch += 1;
  }

  function clear() {
    invalidate();
    if (browser) {
      try {
        storage().removeItem(key);
      } catch {
        return;
      }
    }
  }

  async function reserveSnapshotSequence(session: string | null) {
    if (!browser) return ++inMemorySequence;
    if (session === null) return null;
    const sequenceKey = `${dbName}:snapshot-sequence`;
    try {
      return await navigator.locks.request(sequenceKey, () => {
        if (session !== read(false)) return null;
        const local = storage();
        const next = Number(local.getItem(sequenceKey)) + 1;
        if (!Number.isSafeInteger(next) || next < 1) return null;
        local.setItem(sequenceKey, String(next));
        return next;
      });
    } catch {
      return null;
    }
  }

  return {
    capture: () => read(true),
    clear,
    invalidate,
    reserveSnapshotSequence,
    isCurrent: (accepted: string | null) =>
      accepted !== null && accepted === read(false),
  };
}
