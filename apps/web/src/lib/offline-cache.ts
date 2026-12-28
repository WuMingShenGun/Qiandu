import type {
  BookCropMargins,
  CognitiveArchetype,
  PdfParagraph,
  ReadingMode,
  TextLayerType,
  NoteCategory,
  AnchorStatus,
  NoteRecord,
} from '@qiandu/shared';
import { createOfflineCacheSession } from './offline-cache-session.ts';
import type {
  BookOfflinePackResponse,
  OfflineMentalReviewAction,
  OfflinePackPageBlock,
  ReviewOfflineSnapshotResponse,
  OfflineReplayAction,
} from '@qiandu/shared';

export const OFFLINE_CACHE_DB_NAME = 'qiandu_offline_readonly_v1';
const OFFLINE_CACHE_DB_VERSION = 3;
export const OFFLINE_CACHE_STORES = [
  'books',
  'pages',
  'notes',
  'page_blocks',
  'review_snapshot',
  'offline_action_queue',
] as const;
const OFFLINE_PAGES_BOOK_INDEX = 'by_bookId';

export type IdbKey = string | number | readonly (string | number)[];
type IdbTxMode = 'readonly' | 'readwrite';

interface IdbStoreOptions {
  readonly keyPath?: string | readonly string[] | null;
}

interface IdbIndexOptions {
  readonly unique?: boolean;
}

export interface CachedBookMetadata {
  readonly id: string;
  readonly title: string;
  readonly readingMode: ReadingMode;
  readonly cognitiveArchetype?: CognitiveArchetype;
  readonly archetypeConfirmed?: boolean;
  readonly readingGoal?: string | null;
  readonly pageCount: number;
  readonly pageOffset?: number | null;
  readonly cropMargins?: BookCropMargins | null;
  readonly allowOutboundContent: boolean;
  readonly updatedAt: string;
}

interface CachedPageRecordInput {
  readonly bookId: string;
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly layerType: TextLayerType;
  readonly canonicalText: string;
  readonly paragraphs: readonly PdfParagraph[];
  readonly cachedAt?: string;
}

export interface CachedPageRecord {
  readonly bookId: string;
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly layerType: TextLayerType;
  readonly canonicalText: string;
  readonly paragraphs: readonly PdfParagraph[];
  readonly cachedAt: string;
}

export interface CachedReadOnlyNote {
  readonly type?: NoteRecord['type'];
  readonly id: string;
  readonly bookId: string;
  readonly physicalPage: number | null;
  readonly printedPage: string | null;
  readonly quote: string;
  readonly body: string;
  readonly category?: NoteCategory | null;
  readonly anchorStatus?: AnchorStatus;
  readonly chapterId?: string | null;
  readonly updatedAt: string;
}

interface CachedBookNotesEntry {
  readonly bookId: string;
  readonly notes: readonly CachedReadOnlyNote[];
  readonly cachedAt: string;
  readonly snapshotSequence?: number;
}

export type OfflinePageLookupResult =
  | { readonly status: 'hit'; readonly page: CachedPageRecord }
  | { readonly status: 'needs_online'; readonly reason: 'uncached_page' };

export interface OfflineCacheStats {
  readonly bookCount: number;
  readonly pageCount: number;
  readonly noteCount: number;
}

export interface NoteSnapshotTicket {
  readonly bookId: string;
  readonly session: string | null;
  readonly sequence: number;
  readonly scope: symbol;
  readonly globalSequence: Promise<number | null>;
}

interface NoteSnapshotState {
  readonly scope: symbol;
  next: number;
  committed: number;
  writes: Promise<void>;
}

export interface IdbRequestLike<T = unknown> {
  readonly result: T;
  readonly error: Error | null;
  onsuccess: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface IdbCursorLike<T = unknown> {
  readonly key: IdbKey;
  readonly primaryKey?: IdbKey;
  readonly value: T;
  delete(): IdbRequestLike<undefined>;
  continue(): void;
}

export interface IdbIndexLike {
  getAll(query?: IdbKey): IdbRequestLike<unknown[]>;
  openCursor(query?: IdbKey): IdbRequestLike<IdbCursorLike | null>;
}

export interface IdbOpenRequestLike extends IdbRequestLike<IdbDatabaseLike> {
  readonly transaction?: IdbTransactionLike | null;
  onupgradeneeded: ((event: unknown) => void) | null;
  onblocked?: ((event: unknown) => void) | null;
}

export interface IdbObjectStoreLike {
  readonly indexNames?: { contains(name: string): boolean };
  createIndex?(
    name: string,
    keyPath: string | readonly string[],
    options?: IdbIndexOptions,
  ): IdbIndexLike;
  index(name: string): IdbIndexLike;
  get(key: IdbKey): IdbRequestLike<unknown>;
  getAll(): IdbRequestLike<unknown[]>;
  put(value: unknown, key?: IdbKey): IdbRequestLike<IdbKey>;
  delete(key: IdbKey): IdbRequestLike<undefined>;
  clear(): IdbRequestLike<undefined>;
}

export interface IdbTransactionLike {
  objectStore(name: string): IdbObjectStoreLike;
  oncomplete: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onabort: ((event: unknown) => void) | null;
  readonly error: Error | null;
}

export interface IdbDatabaseLike {
  readonly objectStoreNames: { contains(name: string): boolean };
  createObjectStore(
    name: string,
    options?: IdbStoreOptions,
  ): IdbObjectStoreLike;
  transaction(
    storeNames: string | readonly string[],
    mode?: IdbTxMode,
  ): IdbTransactionLike;
  close(): void;
  onversionchange?: ((event: unknown) => void) | null;
  onclose?: ((event: unknown) => void) | null;
}

export interface IdbFactoryLike {
  open(name: string, version?: number): IdbOpenRequestLike;
  deleteDatabase(name: string): IdbRequestLike<undefined> & {
    onblocked?: ((event: unknown) => void) | null;
  };
}

interface OfflineCacheOptions {
  readonly dbName?: string;
  readonly nowIso?: () => string;
  readonly blockedTimeoutMs?: number;
}

function buildPageKey(
  bookId: string,
  physicalPage: number,
  layerType: TextLayerType,
): string {
  return `${bookId}::${layerType}::${physicalPage}`;
}

function sanitizeBookMetadata(
  book: CachedBookMetadata,
  previous?: CachedBookMetadata,
): CachedBookMetadata {
  const readingGoal =
    book.readingGoal !== undefined ? book.readingGoal : previous?.readingGoal;
  return {
    id: book.id,
    title: book.title,
    readingMode: book.readingMode,
    pageCount: book.pageCount,
    allowOutboundContent: book.allowOutboundContent,
    updatedAt: book.updatedAt,
    ...(readingGoal !== undefined ? { readingGoal } : {}),
  };
}

function requestToPromise<T>(request: IdbRequestLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(tx: IdbTransactionLike): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () =>
      reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function resolveDefaultIdbFactory(): IdbFactoryLike | null {
  try {
    const candidate = (globalThis as { indexedDB?: unknown }).indexedDB;
    if (
      candidate &&
      typeof candidate === 'object' &&
      'open' in candidate &&
      'deleteDatabase' in candidate
    ) {
      return candidate as unknown as IdbFactoryLike;
    }
    return null;
  } catch {
    return null;
  }
}

export function createOfflineCache(
  idbFactory?: IdbFactoryLike | null,
  options?: OfflineCacheOptions,
) {
  const factory =
    idbFactory === undefined ? resolveDefaultIdbFactory() : idbFactory;
  const dbName = options?.dbName ?? OFFLINE_CACHE_DB_NAME;
  const nowIso = options?.nowIso ?? (() => new Date().toISOString());
  const blockedTimeoutMs = options?.blockedTimeoutMs ?? 1000;

  let openPromise: Promise<IdbDatabaseLike | null> | null = null;
  const sessionBoundary = createOfflineCacheSession(dbName);
  let clearInFlight: Promise<void> | null = null;
  const noteSnapshots = new Map<string, NoteSnapshotState>();

  function beginNoteSnapshot(
    bookId: string,
    session = sessionBoundary.capture(),
  ): NoteSnapshotTicket {
    let state = noteSnapshots.get(bookId);
    if (!state) {
      state = {
        scope: Symbol(),
        next: 0,
        committed: 0,
        writes: Promise.resolve(),
      };
      if (sessionBoundary.isCurrent(session)) noteSnapshots.set(bookId, state);
    }
    const sequence = ++state.next;
    return {
      bookId,
      session,
      sequence,
      scope: state.scope,
      globalSequence: sessionBoundary.reserveSnapshotSequence(session),
    };
  }

  function isNoteSnapshotCurrent(ticket: NoteSnapshotTicket): boolean {
    const state = noteSnapshots.get(ticket.bookId);
    return (
      sessionBoundary.isCurrent(ticket.session) &&
      state?.scope === ticket.scope &&
      ticket.sequence >= state.committed
    );
  }

  async function openDb(
    expectedEpoch?: string | null,
  ): Promise<IdbDatabaseLike | null> {
    if (!factory) {
      return null;
    }

    if (clearInFlight) {
      await clearInFlight.catch(() => undefined);
    }

    if (
      expectedEpoch !== undefined &&
      !sessionBoundary.isCurrent(expectedEpoch)
    ) {
      return null;
    }

    if (openPromise) {
      const existing = await openPromise;
      if (
        expectedEpoch !== undefined &&
        !sessionBoundary.isCurrent(expectedEpoch)
      ) {
        return null;
      }
      return existing;
    }

    const openEpoch = sessionBoundary.capture();
    if (openEpoch === null) return null;
    let thisPromise: Promise<IdbDatabaseLike | null> | null = null;
    thisPromise = new Promise<IdbDatabaseLike | null>((resolve, reject) => {
      const request = factory.open(dbName, OFFLINE_CACHE_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('books')) {
          db.createObjectStore('books', { keyPath: 'id' });
        }
        let pagesStore: IdbObjectStoreLike | null = null;
        if (!db.objectStoreNames.contains('pages')) {
          pagesStore = db.createObjectStore('pages');
        } else if (request.transaction) {
          pagesStore = request.transaction.objectStore('pages');
        }
        if (
          pagesStore &&
          !pagesStore.indexNames?.contains(OFFLINE_PAGES_BOOK_INDEX)
        ) {
          pagesStore.createIndex?.(OFFLINE_PAGES_BOOK_INDEX, 'bookId', {
            unique: false,
          });
        }
        if (!db.objectStoreNames.contains('notes')) {
          db.createObjectStore('notes', { keyPath: 'bookId' });
        }
        if (!db.objectStoreNames.contains('page_blocks')) {
          db.createObjectStore('page_blocks', {
            keyPath: ['bookId', 'physicalPage'],
          });
        }
        if (!db.objectStoreNames.contains('review_snapshot')) {
          db.createObjectStore('review_snapshot', { keyPath: 'bookId' });
        }
        if (!db.objectStoreNames.contains('offline_action_queue')) {
          const queue = db.createObjectStore('offline_action_queue', {
            keyPath: 'requestId',
          });
          queue.createIndex?.('by_queuedAtMs', 'queuedAtMs', { unique: false });
        } else if (request.transaction) {
          const queue = request.transaction.objectStore('offline_action_queue');
          if (!queue.indexNames?.contains('by_queuedAtMs'))
            queue.createIndex?.('by_queuedAtMs', 'queuedAtMs', {
              unique: false,
            });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!sessionBoundary.isCurrent(openEpoch)) {
          if (openPromise === thisPromise) {
            openPromise = null;
          }
          try {
            db.close();
          } catch {
            // Ignore close failures on stale open.
          }
          resolve(null);
          return;
        }
        db.onversionchange = () => {
          sessionBoundary.invalidate();
          noteSnapshots.clear();
          if (openPromise === thisPromise) {
            openPromise = null;
          }
          try {
            db.close();
          } catch {
            // Ignore close failures during versionchange.
          }
        };
        db.onclose = () => {
          if (openPromise === thisPromise) {
            openPromise = null;
          }
        };
        resolve(db);
      };
      request.onerror = () => {
        if (openPromise === thisPromise) {
          openPromise = null;
        }
        reject(request.error ?? new Error('Failed to open offline cache DB'));
      };
    });

    openPromise = thisPromise;
    const db = await thisPromise;
    if (
      expectedEpoch !== undefined &&
      !sessionBoundary.isCurrent(expectedEpoch)
    ) {
      return null;
    }
    return db;
  }

  return {
    readonlyMode: true as const,
    mode: 'read_only' as const,

    async cacheOfflinePack(pack: BookOfflinePackResponse): Promise<void> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) return;
      try {
        const tx = db.transaction('page_blocks', 'readwrite');
        const done = transactionDone(tx);
        const blocks = tx.objectStore('page_blocks');
        const packedAt = pack.packedAt;
        const approximateBytes = new TextEncoder().encode(
          JSON.stringify(pack),
        ).byteLength;
        // Sort ascending by physicalPage and store footnotes once on the first page row.
        const sortedPages = [...pack.pageBlocks].sort(
          (a, b) => a.physicalPage - b.physicalPage,
        );
        for (let i = 0; i < sortedPages.length; i += 1) {
          const page = sortedPages[i]!;
          blocks.put({
            bookId: pack.book.id,
            ...page,
            ...(i === 0 ? { footnotes: pack.footnotes } : {}),
            packedAt,
            approximateBytes,
          });
        }
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) return;
        throw error;
      }
      if (!sessionBoundary.isCurrent(epoch)) return;
      await this.cacheNotes(pack.book.id, pack.notes);
    },

    async getOfflinePackPages(bookId: string): Promise<
      readonly (OfflinePackPageBlock & {
        footnotes: Readonly<Record<string, string>>;
        packedAt: string;
        approximateBytes: number;
      })[]
    > {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) return [];
      const tx = db.transaction('page_blocks', 'readonly');
      const all = await requestToPromise(
        tx.objectStore('page_blocks').getAll(),
      );
      if (!sessionBoundary.isCurrent(epoch)) return [];
      const rows = (
        all as Array<
          { bookId: string } & OfflinePackPageBlock & {
              footnotes?: Readonly<Record<string, string>>;
              packedAt: string;
              approximateBytes: number;
            }
        >
      )
        .filter((row) => row.bookId === bookId)
        .sort((a, b) => a.physicalPage - b.physicalPage);
      const bookFootnotes =
        rows.find((row) => row.footnotes !== undefined)?.footnotes ?? {};
      return rows.map((row, index) => ({
        ...row,
        footnotes: index === 0 ? bookFootnotes : (row.footnotes ?? {}),
      }));
    },

    async clearOfflinePack(bookId: string): Promise<void> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) return;
      try {
        const tx = db.transaction('page_blocks', 'readwrite');
        const done = transactionDone(tx);
        const store = tx.objectStore('page_blocks');
        const rows = (await requestToPromise(store.getAll())) as Array<{
          bookId: string;
          physicalPage: number;
        }>;
        for (const row of rows)
          if (row.bookId === bookId) store.delete([bookId, row.physicalPage]);
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) return;
        throw error;
      }
    },

    async cacheReviewSnapshot(
      snapshot: ReviewOfflineSnapshotResponse,
    ): Promise<void> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) return;
      try {
        const tx = db.transaction(
          ['review_snapshot', 'offline_action_queue'],
          'readwrite',
        );
        const done = transactionDone(tx);
        const snapStore = tx.objectStore('review_snapshot');
        const queueStore = tx.objectStore('offline_action_queue');
        const [existing, queued] = await Promise.all([
          requestToPromise(snapStore.get('__all__')) as Promise<
            | {
                snapshot: ReviewOfflineSnapshotResponse;
                completedObjectIds: readonly string[];
              }
            | undefined
          >,
          requestToPromise(queueStore.getAll()) as Promise<
            OfflineReplayAction[]
          >,
        ]);
        if (!sessionBoundary.isCurrent(epoch)) return;
        const snapshotIds = new Set(
          snapshot.items.map((item) => item.objectId),
        );
        const preserved = new Set<string>();
        for (const id of existing?.completedObjectIds ?? []) {
          if (snapshotIds.has(id)) preserved.add(id);
        }
        for (const action of queued) {
          if (
            action.actionType === 'mental_review' &&
            snapshotIds.has(action.objectId)
          ) {
            preserved.add(action.objectId);
          }
        }
        snapStore.put({
          bookId: '__all__',
          snapshot,
          completedObjectIds: [...preserved],
        });
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) return;
        throw error;
      }
    },

    async getReviewSnapshot(): Promise<{
      snapshot: ReviewOfflineSnapshotResponse;
      completedObjectIds: readonly string[];
    } | null> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) return null;
      const tx = db.transaction('review_snapshot', 'readonly');
      const result = (await requestToPromise(
        tx.objectStore('review_snapshot').get('__all__'),
      )) as
        | {
            snapshot: ReviewOfflineSnapshotResponse;
            completedObjectIds: readonly string[];
          }
        | undefined;
      if (!sessionBoundary.isCurrent(epoch)) return null;
      return result ?? null;
    },

    async enqueueOfflineAction(
      action: OfflineReplayAction,
      queuedAtMs = Date.now(),
    ): Promise<void> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) return;
      try {
        const tx = db.transaction('offline_action_queue', 'readwrite');
        const done = transactionDone(tx);
        tx.objectStore('offline_action_queue').put({ ...action, queuedAtMs });
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) return;
        throw error;
      }
    },

    async enqueueOfflineMentalReview(
      action: OfflineMentalReviewAction,
      queuedAtMs = Date.now(),
    ): Promise<void> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) return;
      try {
        const tx = db.transaction(
          ['offline_action_queue', 'review_snapshot'],
          'readwrite',
        );
        const done = transactionDone(tx);
        tx.objectStore('offline_action_queue').put({ ...action, queuedAtMs });
        const snapStore = tx.objectStore('review_snapshot');
        const current = (await requestToPromise(snapStore.get('__all__'))) as
          | {
              bookId: string;
              snapshot: ReviewOfflineSnapshotResponse;
              completedObjectIds: readonly string[];
            }
          | undefined;
        if (current) {
          snapStore.put({
            ...current,
            completedObjectIds: [
              ...new Set([...current.completedObjectIds, action.objectId]),
            ],
          });
        }
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) return;
        throw error;
      }
    },

    async listOfflineActions(): Promise<
      readonly (OfflineReplayAction & { queuedAtMs: number })[]
    > {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) return [];
      const tx = db.transaction('offline_action_queue', 'readonly');
      const all = await requestToPromise(
        tx.objectStore('offline_action_queue').getAll(),
      );
      if (!sessionBoundary.isCurrent(epoch)) return [];
      return (all as Array<OfflineReplayAction & { queuedAtMs: number }>).sort(
        (a, b) =>
          a.queuedAtMs - b.queuedAtMs || a.requestId.localeCompare(b.requestId),
      );
    },

    async deleteOfflineActions(requestIds: readonly string[]): Promise<void> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch) || requestIds.length === 0)
        return;
      try {
        const tx = db.transaction('offline_action_queue', 'readwrite');
        const done = transactionDone(tx);
        const store = tx.objectStore('offline_action_queue');
        for (const id of requestIds) store.delete(id);
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) return;
        throw error;
      }
    },

    async completeOfflineReview(objectId: string): Promise<void> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) return;
      try {
        const tx = db.transaction('review_snapshot', 'readwrite');
        const done = transactionDone(tx);
        const store = tx.objectStore('review_snapshot');
        const current = (await requestToPromise(store.get('__all__'))) as
          | {
              bookId: string;
              snapshot: ReviewOfflineSnapshotResponse;
              completedObjectIds: readonly string[];
            }
          | undefined;
        if (current)
          store.put({
            ...current,
            completedObjectIds: [
              ...new Set([...current.completedObjectIds, objectId]),
            ],
          });
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) return;
        throw error;
      }
    },

    async cacheBook(book: CachedBookMetadata): Promise<void> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) {
        return;
      }
      try {
        const tx = db.transaction('books', 'readwrite');
        const done = transactionDone(tx);
        const store = tx.objectStore('books');
        const previous = (await requestToPromise(store.get(book.id))) as
          CachedBookMetadata | undefined;
        store.put(sanitizeBookMetadata(book, previous));
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) {
          return;
        }
        throw error;
      }
    },

    async cacheBooks(books: readonly CachedBookMetadata[]): Promise<void> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) {
        return;
      }
      try {
        const tx = db.transaction('books', 'readwrite');
        const done = transactionDone(tx);
        const store = tx.objectStore('books');
        for (const book of books) {
          const previous = (await requestToPromise(store.get(book.id))) as
            CachedBookMetadata | undefined;
          store.put(sanitizeBookMetadata(book, previous));
        }
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) {
          return;
        }
        throw error;
      }
    },

    async getBook(bookId: string): Promise<CachedBookMetadata | null> {
      const db = await openDb();
      if (!db) {
        return null;
      }
      const tx = db.transaction('books', 'readonly');
      const result = await requestToPromise(
        tx.objectStore('books').get(bookId),
      );
      return (result as CachedBookMetadata | undefined) ?? null;
    },

    async listBooks(): Promise<readonly CachedBookMetadata[]> {
      const db = await openDb();
      if (!db) {
        return [];
      }
      const tx = db.transaction('books', 'readonly');
      const all = (await requestToPromise(
        tx.objectStore('books').getAll(),
      )) as CachedBookMetadata[];
      return [...all].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },

    async cacheVisitedPage(page: CachedPageRecordInput): Promise<void> {
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) {
        return;
      }
      const record: CachedPageRecord = {
        bookId: page.bookId,
        physicalPage: page.physicalPage,
        printedPage: page.printedPage,
        layerType: page.layerType,
        canonicalText: page.canonicalText,
        paragraphs: page.paragraphs,
        cachedAt: page.cachedAt ?? nowIso(),
      };
      try {
        const tx = db.transaction('pages', 'readwrite');
        const done = transactionDone(tx);
        tx.objectStore('pages').put(
          record,
          buildPageKey(record.bookId, record.physicalPage, record.layerType),
        );
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) {
          return;
        }
        throw error;
      }
    },

    async getPage(
      bookId: string,
      physicalPage: number,
      layerType: TextLayerType = 'native',
    ): Promise<OfflinePageLookupResult> {
      const db = await openDb();
      if (!db) {
        return { status: 'needs_online', reason: 'uncached_page' };
      }
      const tx = db.transaction('pages', 'readonly');
      const found = (await requestToPromise(
        tx
          .objectStore('pages')
          .get(buildPageKey(bookId, physicalPage, layerType)),
      )) as CachedPageRecord | undefined;
      if (!found) {
        return { status: 'needs_online', reason: 'uncached_page' };
      }
      return { status: 'hit', page: found };
    },

    async listVisitedPages(
      bookId: string,
      layerType?: TextLayerType,
    ): Promise<readonly CachedPageRecord[]> {
      const db = await openDb();
      if (!db) {
        return [];
      }
      const tx = db.transaction('pages', 'readonly');
      const pagesStore = tx.objectStore('pages');
      const matched = (await requestToPromise(
        pagesStore.index(OFFLINE_PAGES_BOOK_INDEX).getAll(bookId),
      )) as CachedPageRecord[];
      return matched
        .filter(
          (page) => layerType === undefined || page.layerType === layerType,
        )
        .sort((a, b) => a.physicalPage - b.physicalPage);
    },

    beginNoteSnapshot,
    captureSession: sessionBoundary.capture,
    isSessionCurrent: sessionBoundary.isCurrent,
    isNoteSnapshotCurrent,
    async cacheNotes(
      bookId: string,
      notes: readonly (NoteRecord | CachedReadOnlyNote)[],
      ticket = beginNoteSnapshot(bookId),
    ): Promise<void> {
      if (ticket.bookId !== bookId || !isNoteSnapshotCurrent(ticket)) return;
      const mapped: CachedReadOnlyNote[] = notes.map((n) => {
        // If already a CachedReadOnlyNote (no `anchor` field), pass through with defaults.
        if (!('anchor' in n)) {
          return n as CachedReadOnlyNote;
        }
        const rec = n as NoteRecord;
        return {
          id: rec.id,
          type: rec.type,
          bookId: rec.bookId,
          physicalPage:
            rec.anchor.kind === 'quote' ? rec.anchor.physicalPage : null,
          printedPage:
            rec.anchor.kind === 'quote' ? rec.anchor.printedPage : null,
          quote: rec.anchor.kind === 'quote' ? rec.anchor.quote : '',
          body: rec.body,
          category: rec.category,
          anchorStatus: rec.anchorStatus,
          chapterId:
            rec.anchor.kind === 'chapter' ? rec.anchor.chapterId : null,
          updatedAt: rec.updatedAt,
        };
      });
      const entry: CachedBookNotesEntry = {
        bookId,
        notes: mapped,
        cachedAt: nowIso(),
      };
      const state = noteSnapshots.get(bookId)!;
      const write = state.writes
        .catch(() => undefined)
        .then(async () => {
          if (!isNoteSnapshotCurrent(ticket)) return;
          const globalSequence = await ticket.globalSequence;
          if (globalSequence === null || !isNoteSnapshotCurrent(ticket)) return;
          const db = await openDb(ticket.session);
          if (!db || !isNoteSnapshotCurrent(ticket)) return;
          try {
            const tx = db.transaction('notes', 'readwrite');
            const done = transactionDone(tx);
            const store = tx.objectStore('notes');
            const update = requestToPromise(store.get(bookId)).then((value) => {
              const existing = value as CachedBookNotesEntry | undefined;
              if (
                !isNoteSnapshotCurrent(ticket) ||
                globalSequence < (existing?.snapshotSequence ?? 0)
              )
                return false;
              store.put({ ...entry, snapshotSequence: globalSequence });
              return true;
            });
            const [updated] = await Promise.all([update, done]);
            if (updated && isNoteSnapshotCurrent(ticket))
              state.committed = ticket.sequence;
          } catch (error) {
            if (!sessionBoundary.isCurrent(ticket.session)) {
              return;
            }
            throw error;
          }
        });
      state.writes = write;
      await write;
    },

    async getNotes(bookId: string): Promise<readonly CachedReadOnlyNote[]> {
      const db = await openDb();
      if (!db) {
        return [];
      }
      const tx = db.transaction('notes', 'readonly');
      const entry = (await requestToPromise(
        tx.objectStore('notes').get(bookId),
      )) as CachedBookNotesEntry | undefined;
      return entry?.notes ?? [];
    },

    async getStats(): Promise<OfflineCacheStats> {
      const db = await openDb();
      if (!db) {
        return { bookCount: 0, pageCount: 0, noteCount: 0 };
      }
      const tx = db.transaction(OFFLINE_CACHE_STORES, 'readonly');
      const [books, pages, noteEntries] = await Promise.all([
        requestToPromise(tx.objectStore('books').getAll()),
        requestToPromise(tx.objectStore('pages').getAll()),
        requestToPromise(tx.objectStore('notes').getAll()),
      ]);
      const noteCount = (noteEntries as CachedBookNotesEntry[]).reduce(
        (sum, entry) => sum + entry.notes.length,
        0,
      );
      return {
        bookCount: books.length,
        pageCount: pages.length,
        noteCount,
      };
    },

    async removeBook(bookId: string): Promise<void> {
      noteSnapshots.delete(bookId);
      const epoch = sessionBoundary.capture();
      const db = await openDb(epoch);
      if (!db || !sessionBoundary.isCurrent(epoch)) {
        return;
      }
      try {
        const tx = db.transaction(OFFLINE_CACHE_STORES, 'readwrite');
        const done = transactionDone(tx);
        tx.objectStore('books').delete(bookId);
        tx.objectStore('notes').delete(bookId);
        const bookIndex = tx
          .objectStore('pages')
          .index(OFFLINE_PAGES_BOOK_INDEX);
        await new Promise<void>((resolve, reject) => {
          const cursorReq = bookIndex.openCursor(bookId);
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) {
              resolve();
              return;
            }
            cursor.delete();
            cursor.continue();
          };
          cursorReq.onerror = () =>
            reject(
              cursorReq.error ??
                new Error('Failed to iterate book pages cursor'),
            );
        });
        await done;
      } catch (error) {
        if (!sessionBoundary.isCurrent(epoch)) {
          return;
        }
        throw error;
      }
    },

    async clearAll(): Promise<void> {
      sessionBoundary.clear();
      noteSnapshots.clear();
      if (!factory) {
        return;
      }
      const previousClear = clearInFlight;
      const runClear = async () => {
        if (previousClear) {
          await previousClear.catch(() => undefined);
        }
        const pendingOpen = openPromise;
        openPromise = null;
        if (pendingOpen) {
          try {
            const db = await pendingOpen;
            if (db) {
              try {
                const tx = db.transaction(OFFLINE_CACHE_STORES, 'readwrite');
                const done = transactionDone(tx);
                for (const storeName of OFFLINE_CACHE_STORES) {
                  tx.objectStore(storeName).clear();
                }
                await done;
              } finally {
                db.close();
              }
            }
          } catch {
            // Proceed to deleteDatabase even if prior open/clear failed.
          }
        }

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let blockedTimer: ReturnType<typeof setTimeout> | null = null;
          const finish = (callback: () => void) => {
            if (settled) {
              return;
            }
            settled = true;
            if (blockedTimer !== null) {
              clearTimeout(blockedTimer);
              blockedTimer = null;
            }
            callback();
          };

          const req = factory.deleteDatabase(dbName);
          req.onsuccess = () => finish(resolve);
          req.onerror = () =>
            finish(() =>
              reject(
                req.error ?? new Error('Failed to delete offline cache DB'),
              ),
            );
          req.onblocked = () => {
            if (settled || blockedTimer !== null) {
              return;
            }
            blockedTimer = setTimeout(() => {
              finish(resolve);
            }, blockedTimeoutMs);
          };
        });
      };

      const currentClear = runClear();
      clearInFlight = currentClear;
      try {
        await currentClear;
      } finally {
        if (clearInFlight === currentClear) {
          clearInFlight = null;
        }
      }
    },
  };
}

export type OfflineCache = ReturnType<typeof createOfflineCache>;

export const offlineCache = createOfflineCache();

export { createInMemoryIdbFactory } from './offline-cache-memory-idb.ts';
