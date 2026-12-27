import { describe, expect, it } from 'vitest';
import type { BookSummary } from '@qiandu/shared';
import { ApiClientError } from '../../lib/auth-client.ts';
import type { CachedBookMetadata } from '../../lib/offline-cache.ts';
import { createBookshelfLoader } from './bookshelf-loader.ts';

function sampleOnlineBook(id: string, title: string): BookSummary {
  return {
    id,
    fileHash: 'sha256_abc',
    title,
    originalFilename: `${id}.pdf`,
    fileSizeBytes: 1024,
    originalPdfPath: `books/${id}.pdf`,
    fileFormat: 'pdf',
    preferredRenderMode: 'auto',
    pageCount: 100,
    pageOffset: null,
    cropMargins: null,
    readingMode: 'cognitive',
    prepStrategy: 'progressive',
    cognitiveArchetype: 'general',
    archetypeConfirmed: false,
    subGenre: 'undecided',
    readingGoal: null,
    allowOutboundContent: false,
    importStatus: 'readable',
    deletedAt: null,
    purgeAfter: null,
    createdAt: '2026-12-13T10:00:00.000Z',
    updatedAt: '2026-12-13T20:00:00.000Z',
  };
}

function sampleCachedBook(id: string, title: string): CachedBookMetadata {
  return {
    id,
    title,
    readingMode: 'cognitive',
    pageCount: 50,
    allowOutboundContent: false,
    updatedAt: '2026-12-13T18:00:00.000Z',
  };
}

describe('bookshelf loader stale-offline race & HTTP error guards', () => {
  it('prevents a stale offline IndexedDB read from overwriting a newer online book list', async () => {
    const offlineGate: {
      resolve: ((books: readonly CachedBookMetadata[]) => void) | null;
    } = { resolve: null };

    const appliedStates: Array<{
      readonly offline: boolean;
      readonly bookIds: readonly string[];
    }> = [];

    const loader = createBookshelfLoader({
      listBooks: async () => ({
        books: [sampleOnlineBook('book_fresh_online', 'Fresh Online Book')],
      }),
      listTrash: async () => ({ books: [] }),
      listOfflineBooks: () =>
        new Promise<readonly CachedBookMetadata[]>((resolve) => {
          offlineGate.resolve = resolve;
        }),
      cacheBooks: async () => undefined,
      isOnline: () => true,
    });

    // Generation 1: starts in offline mode (slow IndexedDB read).
    const firstController = new AbortController();
    const firstLoad = loader.load({
      isOffline: true,
      signal: firstController.signal,
      onApply: (result) => {
        appliedStates.push({
          offline: result.offlineMode,
          bookIds: result.books.map((b) => b.id),
        });
      },
      onError: () => undefined,
    });

    // Generation 2: network comes back online before IndexedDB read resolves!
    firstController.abort();
    const secondController = new AbortController();
    await loader.load({
      isOffline: false,
      signal: secondController.signal,
      onApply: (result) => {
        appliedStates.push({
          offline: result.offlineMode,
          bookIds: result.books.map((b) => b.id),
        });
      },
      onError: () => undefined,
    });

    // Now the stale offline read finally resolves — it MUST be ignored!
    offlineGate.resolve?.([sampleCachedBook('book_stale_offline', 'Stale')]);
    await firstLoad;

    expect(appliedStates).toEqual([
      { offline: false, bookIds: ['book_fresh_online'] },
    ]);
  });

  it('guards stale offline reads even when AbortSignal was not aborted (generation counter)', async () => {
    const offlineGate: {
      resolve: ((books: readonly CachedBookMetadata[]) => void) | null;
    } = { resolve: null };

    const appliedBookIds: string[][] = [];

    const loader = createBookshelfLoader({
      listBooks: async () => ({
        books: [sampleOnlineBook('book_online_2', 'Online 2')],
      }),
      listTrash: async () => ({ books: [] }),
      listOfflineBooks: () =>
        new Promise<readonly CachedBookMetadata[]>((resolve) => {
          offlineGate.resolve = resolve;
        }),
      cacheBooks: async () => undefined,
      isOnline: () => true,
    });

    const firstLoad = loader.load({
      isOffline: true,
      signal: new AbortController().signal,
      onApply: (result) => {
        appliedBookIds.push(result.books.map((b) => b.id));
      },
      onError: () => undefined,
    });

    await loader.load({
      isOffline: false,
      signal: new AbortController().signal,
      onApply: (result) => {
        appliedBookIds.push(result.books.map((b) => b.id));
      },
      onError: () => undefined,
    });

    offlineGate.resolve?.([sampleCachedBook('book_stale', 'Stale')]);
    await firstLoad;

    expect(appliedBookIds).toEqual([['book_online_2']]);
  });

  it('never falls back to offline mode on HTTP 401 or 500 ApiClientError', async () => {
    let offlineDetected = false;
    let offlineReads = 0;
    const errors: string[] = [];

    const loader = createBookshelfLoader({
      listBooks: async () => {
        throw new ApiClientError({
          status: 401,
          message: 'Session expired',
        });
      },
      listTrash: async () => ({ books: [] }),
      listOfflineBooks: async () => {
        offlineReads += 1;
        return [sampleCachedBook('book_cached', 'Cached')];
      },
      cacheBooks: async () => undefined,
      isOnline: () => true,
    });

    await loader.load({
      isOffline: false,
      signal: new AbortController().signal,
      onOfflineDetected: () => {
        offlineDetected = true;
      },
      onApply: () => {
        throw new Error('Should not apply offline books on HTTP 401');
      },
      onError: (msg) => {
        errors.push(msg);
      },
    });

    expect(offlineDetected).toBe(false);
    expect(offlineReads).toBe(0);
    expect(errors).toEqual(['登录状态已失效，请重新登录']);
  });
});
