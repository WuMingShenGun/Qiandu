import { describe, expect, it, vi } from 'vitest';
import {
  OFFLINE_CACHE_DB_NAME,
  OFFLINE_CACHE_STORES,
  createInMemoryIdbFactory,
  createOfflineCache,
} from './offline-cache.ts';

describe('IndexedDB text-first read-only offline cache', () => {
  const confirmed = {
    id: 'latest',
    bookId: 'book_concurrent',
    physicalPage: 1,
    printedPage: '1',
    quote: 'confirmed',
    body: 'latest',
    updatedAt: 'today',
  };

  it('keeps a completed snapshot eligible while a later read is only pending or cancelled', async () => {
    const cache = createOfflineCache(createInMemoryIdbFactory());
    const completed = cache.beginNoteSnapshot(confirmed.bookId);
    cache.beginNoteSnapshot(confirmed.bookId);
    expect(cache.isNoteSnapshotCurrent(completed)).toBe(true);
    await cache.cacheNotes(confirmed.bookId, [confirmed], completed);
    expect(await cache.getNotes(confirmed.bookId)).toEqual([confirmed]);
  });

  it('lets an earlier result commit after a newer transaction fails', async () => {
    const cache = createOfflineCache(createInMemoryIdbFactory());
    const older = cache.beginNoteSnapshot(confirmed.bookId);
    const newer = cache.beginNoteSnapshot(confirmed.bookId);
    const uncloneable = { ...confirmed, invalid: () => undefined };
    await expect(
      cache.cacheNotes(confirmed.bookId, [uncloneable], newer),
    ).rejects.toMatchObject({ name: 'DataCloneError' });
    await cache.cacheNotes(confirmed.bookId, [confirmed], older);
    expect(await cache.getNotes(confirmed.bookId)).toEqual([confirmed]);
  });

  it('serializes simultaneous snapshot commits so a late older response cannot reverse a newer one', async () => {
    const cache = createOfflineCache(createInMemoryIdbFactory());
    const older = cache.beginNoteSnapshot('book_concurrent');
    const newer = cache.beginNoteSnapshot('book_concurrent');
    const notes = [confirmed];
    await Promise.all([
      cache.cacheNotes('book_concurrent', notes, newer),
      cache.cacheNotes('book_concurrent', [], older),
    ]);
    expect(await cache.getNotes('book_concurrent')).toEqual(notes);
    expect(cache.isNoteSnapshotCurrent(older)).toBe(false);
  });

  it('orders successful snapshots across cache instances by initiation order', async () => {
    const idb = createInMemoryIdbFactory();
    const firstWindow = createOfflineCache(idb);
    const secondWindow = createOfflineCache(idb);
    const older = firstWindow.beginNoteSnapshot('book_cross_window');
    const newer = secondWindow.beginNoteSnapshot('book_cross_window');

    await secondWindow.cacheNotes(
      'book_cross_window',
      [{ ...confirmed, bookId: 'book_cross_window', id: 'newer' }],
      newer,
    );
    await firstWindow.cacheNotes(
      'book_cross_window',
      [{ ...confirmed, bookId: 'book_cross_window', id: 'older' }],
      older,
    );

    expect(await firstWindow.getNotes('book_cross_window')).toEqual([
      { ...confirmed, bookId: 'book_cross_window', id: 'newer' },
    ]);
  });

  it('stores only books metadata, visited pages, and read-only notes, returning needs_online on uncached pages', async () => {
    const idb = createInMemoryIdbFactory();
    let nowIso = '2026-12-13T21:00:00.000Z';
    const cache = createOfflineCache(idb, { nowIso: () => nowIso });

    expect(cache.mode).toBe('read_only');
    expect(OFFLINE_CACHE_STORES).toEqual([
      'books',
      'pages',
      'notes',
      'page_blocks',
      'review_snapshot',
      'offline_action_queue',
    ]);

    await cache.cacheBook({
      id: 'book_1',
      title: '思考，快与慢',
      readingMode: 'cognitive',
      pageCount: 412,
      allowOutboundContent: false,
      updatedAt: '2026-12-13T20:00:00.000Z',
    });

    const cachedBook = await cache.getBook('book_1');
    expect(cachedBook).toEqual({
      id: 'book_1',
      title: '思考，快与慢',
      readingMode: 'cognitive',
      pageCount: 412,
      allowOutboundContent: false,
      updatedAt: '2026-12-13T20:00:00.000Z',
    });

    // Only page 5 was visited online
    await cache.cacheVisitedPage({
      bookId: 'book_1',
      physicalPage: 5,
      printedPage: '1',
      layerType: 'native',
      canonicalText: '第一段正文。\n\n第二段正文。',
      paragraphs: [
        {
          index: 0,
          text: '第一段正文。',
          startOffset: 0,
          endOffset: 6,
          yTop: 720,
          yBottom: 700,
          fontSize: 12,
          lineCount: 1,
        },
      ],
    });

    const hit = await cache.getPage('book_1', 5, 'native');
    expect(hit).toEqual({
      status: 'hit',
      page: {
        bookId: 'book_1',
        physicalPage: 5,
        printedPage: '1',
        layerType: 'native',
        canonicalText: '第一段正文。\n\n第二段正文。',
        paragraphs: [
          {
            index: 0,
            text: '第一段正文。',
            startOffset: 0,
            endOffset: 6,
            yTop: 720,
            yBottom: 700,
            fontSize: 12,
            lineCount: 1,
          },
        ],
        cachedAt: '2026-12-13T21:00:00.000Z',
      },
    });

    // Unvisited page 6 -> explicit needs_online miss
    const miss = await cache.getPage('book_1', 6, 'native');
    expect(miss).toEqual({
      status: 'needs_online',
      reason: 'uncached_page',
    });

    // Segregated text layer ('ocr' vs 'native') must not collide
    const ocrMiss = await cache.getPage('book_1', 5, 'ocr');
    expect(ocrMiss).toEqual({
      status: 'needs_online',
      reason: 'uncached_page',
    });

    // Read-only cached notes per book (ready for Ticket 09)
    nowIso = '2026-12-13T21:05:00.000Z';
    await cache.cacheNotes('book_1', [
      {
        id: 'note_1',
        bookId: 'book_1',
        physicalPage: 5,
        printedPage: '1',
        quote: '第一段正文。',
        body: '系统一的直觉反应。',
        updatedAt: '2026-12-13T21:04:00.000Z',
      },
    ]);

    expect(await cache.getNotes('book_1')).toEqual([
      {
        id: 'note_1',
        bookId: 'book_1',
        physicalPage: 5,
        printedPage: '1',
        quote: '第一段正文。',
        body: '系统一的直觉反应。',
        updatedAt: '2026-12-13T21:04:00.000Z',
      },
    ]);

    expect(await cache.getStats()).toEqual({
      bookCount: 1,
      pageCount: 1,
      noteCount: 1,
    });
  });

  it('preserves a cached reading goal when a later metadata write omits it, and clears it explicitly with null', async () => {
    const cache = createOfflineCache(createInMemoryIdbFactory());
    const base = {
      id: 'book_goal',
      title: '目标书',
      readingMode: 'reflective' as const,
      pageCount: 80,
      allowOutboundContent: true,
      updatedAt: '2026-12-13T20:00:00.000Z',
    };

    await cache.cacheBook({ ...base, readingGoal: '读完后写一页总结' });
    await cache.cacheBook({
      ...base,
      title: '更新后的目标书',
      updatedAt: '2026-12-13T21:00:00.000Z',
    });

    expect((await cache.getBook('book_goal'))?.readingGoal).toBe(
      '读完后写一页总结',
    );

    await cache.cacheBook({
      ...base,
      title: '清空目标的书',
      readingGoal: null,
      updatedAt: '2026-12-13T22:00:00.000Z',
    });
    expect((await cache.getBook('book_goal'))?.readingGoal).toBeNull();
  });

  it('destroys all cached books, visited pages, and notes immediately on clearAll()', async () => {
    const idb = createInMemoryIdbFactory();
    const cache = createOfflineCache(idb, {
      nowIso: () => '2026-12-13T21:10:00.000Z',
    });

    await cache.cacheBooks([
      {
        id: 'book_a',
        title: '瓦尔登湖',
        readingMode: 'reflective',
        pageCount: 280,
        allowOutboundContent: true,
        updatedAt: '2026-12-13T19:00:00.000Z',
      },
      {
        id: 'book_b',
        title: '悉达多',
        readingMode: 'reflective',
        pageCount: 190,
        allowOutboundContent: false,
        updatedAt: '2026-12-13T18:00:00.000Z',
      },
    ]);
    await cache.cacheVisitedPage({
      bookId: 'book_a',
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      canonicalText: '湖边清晨。',
      paragraphs: [],
    });
    await cache.cacheNotes('book_a', [
      {
        id: 'n1',
        bookId: 'book_a',
        physicalPage: 1,
        printedPage: '1',
        quote: '湖边清晨。',
        body: '',
        updatedAt: '2026-12-13T21:09:00.000Z',
      },
    ]);

    // Removing a single book leaves other books untouched
    await cache.removeBook('book_b');
    expect((await cache.listBooks()).map((b) => b.id)).toEqual(['book_a']);

    // clearAll destroys everything and deletes the database
    await cache.clearAll();
    expect(idb.hasDatabase(OFFLINE_CACHE_DB_NAME)).toBe(false);
    expect(await cache.listBooks()).toEqual([]);
    expect(await cache.getPage('book_a', 1, 'native')).toEqual({
      status: 'needs_online',
      reason: 'uncached_page',
    });
    expect(await cache.getNotes('book_a')).toEqual([]);
    expect(await cache.getStats()).toEqual({
      bookCount: 0,
      pageCount: 0,
      noteCount: 0,
    });
  });

  it('keeps the newest confirmed full-book note snapshot when older reads finish late', async () => {
    const cache = createOfflineCache(createInMemoryIdbFactory());
    const staleGeneration = cache.beginNoteSnapshot('book_race');
    const currentGeneration = cache.beginNoteSnapshot('book_race');

    await cache.cacheNotes(
      'book_race',
      [
        {
          id: 'note_new',
          bookId: 'book_race',
          physicalPage: 2,
          printedPage: '2',
          quote: 'confirmed',
          body: 'latest',
          updatedAt: '2026-12-15T10:00:00.000Z',
        },
      ],
      currentGeneration,
    );
    await cache.cacheNotes(
      'book_race',
      [
        {
          id: 'note_old',
          bookId: 'book_race',
          physicalPage: 1,
          printedPage: '1',
          quote: 'old',
          body: 'stale response',
          updatedAt: '2026-12-15T09:00:00.000Z',
        },
      ],
      staleGeneration,
    );

    expect((await cache.getNotes('book_race')).map((note) => note.id)).toEqual([
      'note_new',
    ]);
  });

  it('rejects a pre-clear snapshot ticket even when the next session reuses its sequence', async () => {
    const cache = createOfflineCache(createInMemoryIdbFactory());
    const staleTicket = cache.beginNoteSnapshot('book_session');

    await cache.cacheNotes(
      'book_session',
      [
        {
          id: 'before-clear',
          bookId: 'book_session',
          physicalPage: 1,
          printedPage: '1',
          quote: 'before clear',
          body: 'old session',
          updatedAt: '2026-12-15T10:00:00.000Z',
        },
      ],
      staleTicket,
    );
    await cache.clearAll();

    const freshTicket = cache.beginNoteSnapshot('book_session');
    expect(cache.isNoteSnapshotCurrent(staleTicket)).toBe(false);
    expect(cache.isNoteSnapshotCurrent(freshTicket)).toBe(true);
    await cache.cacheNotes(
      'book_session',
      [
        {
          id: 'after-clear',
          bookId: 'book_session',
          physicalPage: 2,
          printedPage: '2',
          quote: 'after clear',
          body: 'new session',
          updatedAt: '2026-12-15T11:00:00.000Z',
        },
      ],
      staleTicket,
    );
    expect(await cache.getNotes('book_session')).toEqual([]);

    await cache.cacheNotes(
      'book_session',
      [
        {
          id: 'after-clear',
          bookId: 'book_session',
          physicalPage: 2,
          printedPage: '2',
          quote: 'after clear',
          body: 'new session',
          updatedAt: '2026-12-15T11:00:00.000Z',
        },
      ],
      freshTicket,
    );
    expect(
      (await cache.getNotes('book_session')).map((note) => note.id),
    ).toEqual(['after-clear']);
    await cache.cacheNotes('book_session', [], staleTicket);
    expect(
      (await cache.getNotes('book_session')).map((note) => note.id),
    ).toEqual(['after-clear']);
  });

  it('binds snapshot tickets to their book and prevents old sessions from superseding fresh reads', async () => {
    const cache = createOfflineCache(createInMemoryIdbFactory());
    const staleSession = cache.captureSession();
    await cache.clearAll();
    const current = cache.beginNoteSnapshot('book_current');
    const other = cache.beginNoteSnapshot('book_other');
    const stale = cache.beginNoteSnapshot('book_current', staleSession);
    expect(cache.isNoteSnapshotCurrent(stale)).toBe(false);
    expect(cache.isNoteSnapshotCurrent(current)).toBe(true);
    expect(cache.isNoteSnapshotCurrent(other)).toBe(true);
    const notes = [
      {
        id: 'current-note',
        bookId: 'book_current',
        physicalPage: 1,
        printedPage: '1',
        quote: 'current',
        body: 'confirmed',
        updatedAt: 'today',
      },
    ];
    await cache.cacheNotes('book_current', notes, other);
    expect(await cache.getNotes('book_current')).toEqual([]);
    await cache.cacheNotes('book_current', notes, current);
    await cache.cacheNotes('book_current', [], stale);
    expect(await cache.getNotes('book_current')).toEqual(notes);
    await cache.removeBook('book_current');
    await cache.cacheNotes('book_current', notes, current);
    expect(await cache.getNotes('book_current')).toEqual([]);
    expect(cache.isNoteSnapshotCurrent(other)).toBe(true);
  });

  it('degrades safely when IndexedDB is unavailable', async () => {
    const cache = createOfflineCache(null);
    await cache.cacheBook({
      id: 'book_x',
      title: 'Test',
      readingMode: 'cognitive',
      pageCount: 10,
      allowOutboundContent: true,
      updatedAt: '2026-12-13T00:00:00.000Z',
    });
    expect(await cache.listBooks()).toEqual([]);
    expect(await cache.getPage('book_x', 1)).toEqual({
      status: 'needs_online',
      reason: 'uncached_page',
    });
    await expect(cache.clearAll()).resolves.toBeUndefined();
  });

  it('skips persistent snapshots when a browser cannot verify shared storage', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('localStorage', undefined);
    try {
      const idb = createInMemoryIdbFactory();
      const cache = createOfflineCache(idb);
      const ticket = cache.beginNoteSnapshot(confirmed.bookId);
      expect(cache.isNoteSnapshotCurrent(ticket)).toBe(false);
      await cache.cacheNotes(confirmed.bookId, [confirmed], ticket);
      expect(idb.hasDatabase(OFFLINE_CACHE_DB_NAME)).toBe(false);
      await expect(cache.clearAll()).resolves.toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('prevents an in-flight cacheVisitedPage started before clearAll() from reopening or repopulating IndexedDB', async () => {
    const baseIdb = createInMemoryIdbFactory();
    const openGate: { release: (() => void) | null } = { release: null };
    let openCalls = 0;
    let putCalls = 0;

    const delayedOpenIdb = {
      hasDatabase: (name: string) => baseIdb.hasDatabase(name),
      open(name: string, version?: number) {
        openCalls += 1;
        if (openCalls === 1) {
          const proxyReq: {
            result: unknown;
            error: Error | null;
            onsuccess: ((event: unknown) => void) | null;
            onerror: ((event: unknown) => void) | null;
            onupgradeneeded: ((event: unknown) => void) | null;
            onblocked: ((event: unknown) => void) | null;
            transaction?: unknown;
          } = {
            result: undefined,
            error: null,
            onsuccess: null,
            onerror: null,
            onupgradeneeded: null,
            onblocked: null,
          };
          openGate.release = () => {
            const inner = baseIdb.open(name, version);
            inner.onupgradeneeded = (ev) => {
              proxyReq.result = inner.result;
              proxyReq.transaction = (
                inner as { transaction?: unknown }
              ).transaction;
              proxyReq.onupgradeneeded?.(ev);
            };
            inner.onsuccess = (ev) => {
              const db = inner.result;
              const origTx = db.transaction.bind(db);
              db.transaction = (storeNames, mode) => {
                const tx = origTx(storeNames, mode);
                const origStore = tx.objectStore.bind(tx);
                tx.objectStore = (storeName) => {
                  const store = origStore(storeName);
                  const origPut = store.put.bind(store);
                  store.put = (val, key) => {
                    putCalls += 1;
                    return origPut(val, key);
                  };
                  return store;
                };
                return tx;
              };
              proxyReq.result = db;
              proxyReq.onsuccess?.(ev);
            };
            inner.onerror = (ev) => {
              proxyReq.error = inner.error;
              proxyReq.onerror?.(ev);
            };
          };
          return proxyReq as ReturnType<typeof baseIdb.open>;
        }
        return baseIdb.open(name, version);
      },
      deleteDatabase: (name: string) => baseIdb.deleteDatabase(name),
    };

    const cache = createOfflineCache(delayedOpenIdb, {
      nowIso: () => '2026-12-13T21:15:00.000Z',
    });

    // Fire-and-forget write begins while DB open is still in flight.
    const inFlightWrite = cache.cacheVisitedPage({
      bookId: 'book_race',
      physicalPage: 2,
      printedPage: '2',
      layerType: 'native',
      canonicalText: 'Must not survive clearAll.',
      paragraphs: [],
    });

    // clearAll() is invoked concurrently before the initial open finishes.
    const clearPromise = cache.clearAll();
    openGate.release?.();
    await Promise.all([inFlightWrite, clearPromise]);

    // The stale pre-clear write must abort via clearEpoch without ever calling put().
    expect(putCalls).toBe(0);
    expect(delayedOpenIdb.hasDatabase(OFFLINE_CACHE_DB_NAME)).toBe(false);
    expect(await cache.getPage('book_race', 2, 'native')).toEqual({
      status: 'needs_online',
      reason: 'uncached_page',
    });
    expect(await cache.getStats()).toEqual({
      bookCount: 0,
      pageCount: 0,
      noteCount: 0,
    });
  });

  it('removes a book, all its cached pages across layers, and its notes atomically in one readwrite transaction via by_bookId index cursor', async () => {
    const idb = createInMemoryIdbFactory();
    const recordedTransactions: Array<{
      readonly stores: readonly string[];
      readonly mode: string;
    }> = [];
    const spyingIdb = {
      open(name: string, version?: number) {
        const inner = idb.open(name, version);
        let userSuccess: ((event: unknown) => void) | null = null;
        return {
          get result() {
            return inner.result;
          },
          get error() {
            return inner.error;
          },
          get transaction() {
            return (inner as { transaction?: unknown }).transaction;
          },
          get onupgradeneeded() {
            return inner.onupgradeneeded;
          },
          set onupgradeneeded(fn) {
            inner.onupgradeneeded = fn;
          },
          get onerror() {
            return inner.onerror;
          },
          set onerror(fn) {
            inner.onerror = fn;
          },
          get onblocked() {
            return inner.onblocked;
          },
          set onblocked(fn) {
            inner.onblocked = fn;
          },
          get onsuccess() {
            return userSuccess;
          },
          set onsuccess(fn: ((event: unknown) => void) | null) {
            userSuccess = fn;
            inner.onsuccess = (ev) => {
              const db = inner.result;
              const origTx = db.transaction.bind(db);
              db.transaction = (storeNames, mode = 'readonly') => {
                recordedTransactions.push({
                  stores: Array.isArray(storeNames)
                    ? [...storeNames]
                    : [storeNames],
                  mode,
                });
                return origTx(storeNames, mode);
              };
              userSuccess?.(ev);
            };
          },
        } as unknown as ReturnType<typeof idb.open>;
      },
      deleteDatabase: (name: string) => idb.deleteDatabase(name),
    };

    const cache = createOfflineCache(spyingIdb, {
      nowIso: () => '2026-12-13T21:20:00.000Z',
    });

    await cache.cacheBooks([
      {
        id: 'book_drop',
        title: 'Drop Me',
        readingMode: 'cognitive',
        pageCount: 10,
        allowOutboundContent: false,
        updatedAt: '2026-12-13T20:00:00.000Z',
      },
      {
        id: 'book_keep',
        title: 'Keep Me',
        readingMode: 'reflective',
        pageCount: 20,
        allowOutboundContent: true,
        updatedAt: '2026-12-13T20:01:00.000Z',
      },
    ]);
    await cache.cacheVisitedPage({
      bookId: 'book_drop',
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      canonicalText: 'drop p1 native',
      paragraphs: [],
    });
    await cache.cacheVisitedPage({
      bookId: 'book_drop',
      physicalPage: 1,
      printedPage: '1',
      layerType: 'ocr',
      canonicalText: 'drop p1 ocr',
      paragraphs: [],
    });
    await cache.cacheVisitedPage({
      bookId: 'book_keep',
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      canonicalText: 'keep p1 native',
      paragraphs: [],
    });
    await cache.cacheNotes('book_drop', [
      {
        id: 'n_drop',
        bookId: 'book_drop',
        physicalPage: 1,
        printedPage: '1',
        quote: 'q',
        body: 'b',
        updatedAt: '2026-12-13T21:00:00.000Z',
      },
    ]);
    await cache.cacheNotes('book_keep', [
      {
        id: 'n_keep',
        bookId: 'book_keep',
        physicalPage: 1,
        printedPage: '1',
        quote: 'qk',
        body: 'bk',
        updatedAt: '2026-12-13T21:00:00.000Z',
      },
    ]);

    recordedTransactions.length = 0;
    await cache.removeBook('book_drop');

    // Must execute in exactly ONE atomic readwrite transaction across all stores.
    expect(recordedTransactions).toEqual([
      { stores: [...OFFLINE_CACHE_STORES], mode: 'readwrite' },
    ]);

    expect(await cache.getBook('book_drop')).toBeNull();
    expect(await cache.getPage('book_drop', 1, 'native')).toEqual({
      status: 'needs_online',
      reason: 'uncached_page',
    });
    expect(await cache.getPage('book_drop', 1, 'ocr')).toEqual({
      status: 'needs_online',
      reason: 'uncached_page',
    });
    expect(await cache.getNotes('book_drop')).toEqual([]);

    // Other book data remains completely intact.
    expect((await cache.getBook('book_keep'))?.title).toBe('Keep Me');
    expect((await cache.getPage('book_keep', 1, 'native')).status).toBe('hit');
    expect((await cache.getNotes('book_keep')).map((n) => n.id)).toEqual([
      'n_keep',
    ]);
  });

  it('closes connection on versionchange, clears openPromise on close, and handles deleteReq.onblocked cleanly', async () => {
    const idb = createInMemoryIdbFactory();
    const dbHolder: {
      current: {
        onversionchange?: ((ev: unknown) => void) | null;
        onclose?: ((ev: unknown) => void) | null;
        close: () => void;
      } | null;
    } = { current: null };
    let closeCalls = 0;
    let openCount = 0;
    let deleteBlockedThenSucceeded = false;

    const instrumentedIdb = {
      open(name: string, version?: number) {
        openCount += 1;
        const req = idb.open(name, version);
        const origSetSuccess = req;
        let userSuccess: ((event: unknown) => void) | null = null;
        const wrapped = {
          get result() {
            return origSetSuccess.result;
          },
          get error() {
            return origSetSuccess.error;
          },
          get transaction() {
            return (origSetSuccess as { transaction?: unknown }).transaction;
          },
          get onupgradeneeded() {
            return origSetSuccess.onupgradeneeded;
          },
          set onupgradeneeded(fn) {
            origSetSuccess.onupgradeneeded = fn;
          },
          get onerror() {
            return origSetSuccess.onerror;
          },
          set onerror(fn) {
            origSetSuccess.onerror = fn;
          },
          get onblocked() {
            return origSetSuccess.onblocked;
          },
          set onblocked(fn) {
            origSetSuccess.onblocked = fn;
          },
          get onsuccess() {
            return userSuccess;
          },
          set onsuccess(fn: ((event: unknown) => void) | null) {
            userSuccess = fn;
            origSetSuccess.onsuccess = (ev) => {
              const db = origSetSuccess.result;
              const origClose = db.close.bind(db);
              db.close = () => {
                closeCalls += 1;
                origClose();
              };
              dbHolder.current = db;
              userSuccess?.(ev);
            };
          },
        };
        return wrapped as unknown as ReturnType<typeof idb.open>;
      },
      deleteDatabase(name: string) {
        const req: {
          result: undefined;
          error: Error | null;
          onsuccess: ((event: unknown) => void) | null;
          onerror: ((event: unknown) => void) | null;
          onblocked: ((event: unknown) => void) | null;
        } = {
          result: undefined,
          error: null,
          onsuccess: null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          req.onblocked?.({ target: req });
          setTimeout(() => {
            const inner = idb.deleteDatabase(name);
            inner.onsuccess = () => {
              deleteBlockedThenSucceeded = true;
              req.onsuccess?.({ target: req });
            };
          }, 5);
        });
        return req;
      },
    };

    const cache = createOfflineCache(instrumentedIdb, {
      blockedTimeoutMs: 100,
    });

    await cache.listBooks();
    expect(openCount).toBe(1);
    expect(dbHolder.current?.onversionchange).toBeTypeOf('function');
    expect(dbHolder.current?.onclose).toBeTypeOf('function');

    // Simulating another tab upgrading DB closes our handle and clears openPromise.
    const ticket = cache.beginNoteSnapshot(confirmed.bookId);
    dbHolder.current?.onversionchange?.({});
    expect(cache.isNoteSnapshotCurrent(ticket)).toBe(false);
    await cache.cacheNotes(confirmed.bookId, [confirmed], ticket);
    expect(openCount).toBe(1);
    expect(closeCalls).toBe(1);

    // Next operation opens a fresh handle because openPromise was cleared.
    await cache.listBooks();
    expect(openCount).toBe(2);

    // Unexpected close also clears openPromise.
    dbHolder.current?.onclose?.({});
    await cache.listBooks();
    expect(openCount).toBe(3);

    // clearAll waits for blocked deletion to finish instead of resolving prematurely.
    await cache.clearAll();
    expect(deleteBlockedThenSucceeded).toBe(true);
    expect(idb.hasDatabase(OFFLINE_CACHE_DB_NAME)).toBe(false);
  });

  it('deletes composite [bookId, physicalPage] page_blocks, stores footnotes once, preserves completedObjectIds, and sorts deterministically', async () => {
    const idb = createInMemoryIdbFactory();
    const cache = createOfflineCache(idb, {
      dbName: 'qiandu_v3_regression',
      nowIso: () => '2026-12-27T10:00:00.000Z',
    });

    await cache.cacheOfflinePack({
      book: {
        id: 'book-pack',
        title: '随身包测试',
        readingMode: 'cognitive',
        pageCount: 2,
        allowOutboundContent: false,
        updatedAt: '2026-12-27T10:00:00.000Z',
      } as never,
      chapters: [],
      pageBlocks: [
        {
          physicalPage: 2,
          layerType: 'native',
          printedPage: '2',
          canonicalText: '第二页',
          hasVisualFigures: false,
          hasStitchedNextPrefix: false,
          skippedHeadEndOffset: 0,
          blocks: [],
        },
        {
          physicalPage: 1,
          layerType: 'native',
          printedPage: '1',
          canonicalText: '第一页',
          hasVisualFigures: false,
          hasStitchedNextPrefix: false,
          skippedHeadEndOffset: 0,
          blocks: [],
        },
      ],
      footnotes: { 'sp1#fn1': '仅存一份脚注' },
      notes: [],
      packedAt: '2026-12-27T10:00:00.000Z',
    });

    const pages = await cache.getOfflinePackPages('book-pack');
    expect(pages.map((p) => p.physicalPage)).toEqual([1, 2]);
    expect(pages[0]?.footnotes).toEqual({ 'sp1#fn1': '仅存一份脚注' });
    expect(pages[1]?.footnotes).toEqual({});

    await cache.clearOfflinePack('book-pack');
    expect(await cache.getOfflinePackPages('book-pack')).toEqual([]);

    // Deterministic requestId tie-breaker when queuedAtMs is equal.
    await cache.enqueueOfflineAction(
      {
        actionType: 'create_note',
        requestId: 'req-b',
        noteId: 'note-b',
        bookId: 'book-pack',
        chapterId: null,
        type: 'margin',
        body: 'B',
        createdAt: '2026-12-27T10:00:00.000Z',
        anchor: { kind: 'book' },
      },
      1000,
    );
    await cache.enqueueOfflineAction(
      {
        actionType: 'create_note',
        requestId: 'req-a',
        noteId: 'note-a',
        bookId: 'book-pack',
        chapterId: null,
        type: 'margin',
        body: 'A',
        createdAt: '2026-12-27T10:00:00.000Z',
        anchor: { kind: 'book' },
      },
      1000,
    );
    const listed = await cache.listOfflineActions();
    expect(listed.map((a) => a.requestId)).toEqual(['req-a', 'req-b']);

    // Atomic mental review enqueue + snapshot completedObjectIds preservation on refresh.
    const snapshot = {
      items: [
        {
          objectId: 'obj-1',
          bookId: 'book-pack',
          bookTitle: '随身包测试',
          chapterId: null,
          chapterTitle: null,
          statement: '要点 1',
          currentStateVersion: 1,
          currentLastReview: null,
          fsrsState: {
            due: '2026-12-27T10:00:00.000Z',
            stability: 1,
            difficulty: 5,
            elapsedDays: 0,
            scheduledDays: 1,
            reps: 0,
            lapses: 0,
            state: 0 as const,
            lastReview: null,
          },
          questionStem: '问题 1',
          answerPoints: [{ objectId: 'obj-1', text: '要点 1' }],
          evidenceAnchors: [],
        },
      ],
      snapshotAt: '2026-12-27T10:00:00.000Z',
    };
    await cache.cacheReviewSnapshot(snapshot);
    await cache.enqueueOfflineMentalReview({
      actionType: 'mental_review',
      requestId: 'req-mr-1',
      objectId: 'obj-1',
      bookId: 'book-pack',
      chapterId: null,
      expectedStateVersion: 1,
      rating: 'good',
      offlineReviewedAt: '2026-12-27T10:05:00.000Z',
      localDay: '2026-12-27',
      tzOffsetMinutes: 480,
    });
    await cache.cacheReviewSnapshot(snapshot);
    const savedSnap = await cache.getReviewSnapshot();
    expect(savedSnap?.completedObjectIds).toEqual(['obj-1']);

    await cache.clearAll();
    expect(await cache.listOfflineActions()).toEqual([]);
    expect(await cache.getReviewSnapshot()).toBeNull();
  });
});
