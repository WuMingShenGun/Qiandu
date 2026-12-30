import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readSidebarTab,
  resetSidebarTabMemoryForTests,
  writeSidebarTab,
} from './reader-sidebar-storage.ts';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    data,
  };
}

describe('reader-sidebar-storage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetSidebarTabMemoryForTests();
  });

  it('persists top-level sidebar tab per book and rejects invalid values', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    expect(readSidebarTab('book-a')).toBeNull();
    expect(writeSidebarTab('book-a', 'dialogue')).toBe('dialogue');
    expect(writeSidebarTab('book-b', 'notes')).toBe('notes');
    expect(readSidebarTab('book-a')).toBe('dialogue');
    expect(readSidebarTab('book-b')).toBe('notes');

    storage.data.set('qiandu:reader-sidebar-tab:v1:book-a', 'bogus');
    expect(readSidebarTab('book-a')).toBeNull();
  });

  it('degrades silently to in-memory maps when localStorage throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });

    expect(readSidebarTab('book-a')).toBeNull();
    expect(writeSidebarTab('book-a', 'notes')).toBe('notes');
    expect(readSidebarTab('book-a')).toBe('notes');
    resetSidebarTabMemoryForTests();
    expect(readSidebarTab('book-a')).toBeNull();
  });

  it('keeps tabs in memory when storage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(readSidebarTab('book-a')).toBeNull();
    expect(writeSidebarTab('book-a', 'companion')).toBe('companion');
    expect(readSidebarTab('book-a')).toBe('companion');
    resetSidebarTabMemoryForTests();
    expect(readSidebarTab('book-a')).toBeNull();
  });
});
