import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_READER_ZOOM,
  MAX_READER_ZOOM,
  MIN_READER_ZOOM,
  createDebouncedReadingPositionSaver,
  createReadingPositionStore,
  readingPositionStore,
  readingPositionCache,
  type PositionStorageLike,
} from './reading-position.ts';

it('consumes an explicit chapter jump once and ignores cached viewport positions', () => {
  readingPositionStore.save('book', { physicalPage: 5 });
  expect(readingPositionStore.takeRequestedPage('book')).toBe(5);
  expect(readingPositionStore.takeRequestedPage('book')).toBeNull();
  readingPositionCache.save('book', { physicalPage: 8 });
  expect(readingPositionStore.takeRequestedPage('book')).toBeNull();
  readingPositionStore.save('book', { physicalPage: 9 });
  expect(readingPositionStore.takeRequestedPage('other')).toBeNull();
});

function createMemoryStorage(): PositionStorageLike {
  const map = new Map<string, string>();
  return {
    getItem(key) {
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

describe('reading-position persistence store', () => {
  it('saves, clamps, restores across reload, and lists positions ordered by lastOpenedAt', () => {
    const storage = createMemoryStorage();
    let nowIso = '2026-12-13T10:00:00.000Z';
    const storeA = createReadingPositionStore({
      storage,
      nowIso: () => nowIso,
    });

    expect(storeA.get('book_1')).toBeNull();

    const saved1 = storeA.save('book_1', {
      physicalPage: 14,
      scrollRatio: 0.42,
      zoom: 120,
    });
    expect(saved1).toEqual({
      bookId: 'book_1',
      physicalPage: 14,
      scrollRatio: 0.42,
      zoom: 120,
      lastOpenedAt: '2026-12-13T10:00:00.000Z',
    });

    // Save a second book later with out-of-bounds zoom/scrollRatio -> clamped safely
    nowIso = '2026-12-13T11:30:00.000Z';
    const saved2 = storeA.save('book_2', {
      physicalPage: 0,
      scrollRatio: 2.5,
      zoom: 999,
    });
    expect(saved2).toEqual({
      bookId: 'book_2',
      physicalPage: 1,
      scrollRatio: 1,
      zoom: MAX_READER_ZOOM,
      lastOpenedAt: '2026-12-13T11:30:00.000Z',
    });

    // Simulate full page reload by constructing a fresh store over the same storage
    const storeAfterReload = createReadingPositionStore({
      storage,
      nowIso: () => '2026-12-13T12:00:00.000Z',
    });
    expect(storeAfterReload.get('book_1')).toEqual(saved1);
    expect(storeAfterReload.listAll().map((p) => p.bookId)).toEqual([
      'book_2',
      'book_1',
    ]);

    // Update zoom on book_1 while preserving physicalPage and scrollRatio
    const zoomed = storeAfterReload.save('book_1', {
      physicalPage: 14,
      scrollRatio: 0.42,
      zoom: MIN_READER_ZOOM - 20,
    });
    expect(zoomed.zoom).toBe(MIN_READER_ZOOM);
    expect(zoomed.physicalPage).toBe(14);
    expect(zoomed.scrollRatio).toBe(0.42);
    expect(storeAfterReload.listAll().map((p) => p.bookId)).toEqual([
      'book_1',
      'book_2',
    ]);

    // Defaults when partial patch omits scrollRatio/zoom
    const minimal = storeAfterReload.save('book_3', { physicalPage: 5 });
    expect(minimal.scrollRatio).toBe(0);
    expect(minimal.zoom).toBe(DEFAULT_READER_ZOOM);

    // Removal and clearAll
    storeAfterReload.remove('book_2');
    expect(storeAfterReload.get('book_2')).toBeNull();
    storeAfterReload.clearAll();
    expect(storeAfterReload.listAll()).toEqual([]);
  });

  it('recovers cleanly when persisted JSON is corrupted', () => {
    const storage = createMemoryStorage();
    storage.setItem('qiandu:reading-positions:v1', '{not valid json');
    const store = createReadingPositionStore({ storage });
    expect(store.get('book_1')).toBeNull();
    expect(store.listAll()).toEqual([]);
  });

  describe('createDebouncedReadingPositionSaver', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('coalesces rapid scroll updates to ~250ms writes and flushes immediately on demand (unmount/pagehide)', () => {
      vi.useFakeTimers();
      let setItemCalls = 0;
      const rawStorage = createMemoryStorage();
      const countingStorage: PositionStorageLike = {
        getItem: (k) => rawStorage.getItem(k),
        setItem: (k, v) => {
          setItemCalls += 1;
          rawStorage.setItem(k, v);
        },
        removeItem: (k) => rawStorage.removeItem(k),
      };

      const store = createReadingPositionStore({
        storage: countingStorage,
        nowIso: () => '2026-12-13T22:00:00.000Z',
      });
      const saver = createDebouncedReadingPositionSaver(store, 250);

      // Simulate rapid rAF scroll updates
      saver.schedule('book_1', {
        physicalPage: 1,
        scrollRatio: 0.1,
        zoom: 100,
      });
      saver.schedule('book_1', {
        physicalPage: 1,
        scrollRatio: 0.2,
        zoom: 100,
      });
      saver.schedule('book_1', {
        physicalPage: 2,
        scrollRatio: 0.35,
        zoom: 100,
      });

      // Must NOT have written synchronously during rAF bursts!
      expect(setItemCalls).toBe(0);

      // After 250ms, writes ONCE with the latest scroll position.
      vi.advanceTimersByTime(250);
      expect(setItemCalls).toBe(1);
      expect(store.get('book_1')).toMatchObject({
        physicalPage: 2,
        scrollRatio: 0.35,
        zoom: 100,
      });

      // Another update followed immediately by unmount/pagehide flush persists synchronously!
      saver.schedule('book_1', {
        physicalPage: 3,
        scrollRatio: 0.72,
        zoom: 120,
      });
      expect(setItemCalls).toBe(1);
      saver.flush();
      expect(setItemCalls).toBe(2);
      expect(store.get('book_1')).toMatchObject({
        physicalPage: 3,
        scrollRatio: 0.72,
        zoom: 120,
      });

      // Subsequent flush or timer tick does not double-write.
      saver.flush();
      vi.advanceTimersByTime(500);
      expect(setItemCalls).toBe(2);
    });
  });
});
