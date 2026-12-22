const READING_POSITION_STORAGE_KEY = 'qiandu:reading-positions:v1';
export const DEFAULT_READER_ZOOM = 100;
export const MIN_READER_ZOOM = 60;
export const MAX_READER_ZOOM = 200;
export const READER_ZOOM_STEP = 10;

export interface ReadingPosition {
  readonly bookId: string;
  readonly physicalPage: number;
  readonly scrollRatio: number;
  readonly zoom: number;
  readonly lastOpenedAt: string;
}

interface SaveReadingPositionInput {
  readonly physicalPage: number;
  readonly scrollRatio?: number;
  readonly zoom?: number;
  readonly lastOpenedAt?: string;
}

export interface PositionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface ReadingPositionStoreOptions {
  readonly storage?: PositionStorageLike | null;
  readonly nowIso?: () => string;
}

function getBrowserStorage(): PositionStorageLike | null {
  try {
    const candidate = (
      globalThis as { readonly localStorage?: PositionStorageLike }
    ).localStorage;
    return candidate && typeof candidate.getItem === 'function'
      ? candidate
      : null;
  } catch {
    return null;
  }
}

function clampPage(page: number): number {
  if (!Number.isFinite(page)) {
    return 1;
  }
  return Math.max(1, Math.floor(page));
}

function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) {
    return 0;
  }
  return Math.min(1, Math.max(0, Number(ratio.toFixed(4))));
}

function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) {
    return DEFAULT_READER_ZOOM;
  }
  return Math.min(MAX_READER_ZOOM, Math.max(MIN_READER_ZOOM, Math.round(zoom)));
}

function parseEntry(raw: unknown): ReadingPosition | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.bookId !== 'string' ||
    obj.bookId.length === 0 ||
    typeof obj.physicalPage !== 'number' ||
    typeof obj.lastOpenedAt !== 'string'
  ) {
    return null;
  }
  return {
    bookId: obj.bookId,
    physicalPage: clampPage(obj.physicalPage),
    scrollRatio:
      typeof obj.scrollRatio === 'number' ? clampRatio(obj.scrollRatio) : 0,
    zoom:
      typeof obj.zoom === 'number' ? clampZoom(obj.zoom) : DEFAULT_READER_ZOOM,
    lastOpenedAt: obj.lastOpenedAt,
  };
}

export function createReadingPositionStore(
  options?: ReadingPositionStoreOptions,
) {
  const storage =
    options && 'storage' in options
      ? (options.storage ?? null)
      : getBrowserStorage();
  const nowIso = options?.nowIso ?? (() => new Date().toISOString());

  function readAllMap(): Map<string, ReadingPosition> {
    const map = new Map<string, ReadingPosition>();
    if (!storage) {
      return map;
    }
    try {
      const raw = storage.getItem(READING_POSITION_STORAGE_KEY);
      if (!raw) {
        return map;
      }
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return map;
      }
      for (const value of Object.values(parsed as Record<string, unknown>)) {
        const entry = parseEntry(value);
        if (entry) {
          map.set(entry.bookId, entry);
        }
      }
    } catch {
      // Recover cleanly from corrupt JSON.
    }
    return map;
  }

  function writeAllMap(map: Map<string, ReadingPosition>): void {
    if (!storage) {
      return;
    }
    try {
      const record: Record<string, ReadingPosition> = {};
      for (const [bookId, entry] of map.entries()) {
        record[bookId] = entry;
      }
      storage.setItem(READING_POSITION_STORAGE_KEY, JSON.stringify(record));
    } catch {
      // Ignore quota / privacy storage failures.
    }
  }

  return {
    get(bookId: string): ReadingPosition | null {
      return readAllMap().get(bookId) ?? null;
    },

    save(bookId: string, input: SaveReadingPositionInput): ReadingPosition {
      const map = readAllMap();
      const existing = map.get(bookId);
      const next: ReadingPosition = {
        bookId,
        physicalPage: clampPage(input.physicalPage),
        scrollRatio:
          input.scrollRatio !== undefined
            ? clampRatio(input.scrollRatio)
            : (existing?.scrollRatio ?? 0),
        zoom:
          input.zoom !== undefined
            ? clampZoom(input.zoom)
            : (existing?.zoom ?? DEFAULT_READER_ZOOM),
        lastOpenedAt: input.lastOpenedAt ?? nowIso(),
      };
      map.set(bookId, next);
      writeAllMap(map);
      return next;
    },

    listAll(): readonly ReadingPosition[] {
      return Array.from(readAllMap().values()).sort((a, b) =>
        b.lastOpenedAt.localeCompare(a.lastOpenedAt),
      );
    },

    remove(bookId: string): void {
      const map = readAllMap();
      if (map.delete(bookId)) {
        writeAllMap(map);
      }
    },

    clearAll(): void {
      if (!storage) {
        return;
      }
      try {
        storage.removeItem(READING_POSITION_STORAGE_KEY);
      } catch {
        // Ignore storage failures.
      }
    },
  };
}

export type ReadingPositionStore = ReturnType<
  typeof createReadingPositionStore
>;

interface DebouncedReadingPositionSaver {
  schedule(bookId: string, input: SaveReadingPositionInput): void;
  flush(): void;
  cancel(): void;
}

export function createDebouncedReadingPositionSaver(
  store: Pick<ReadingPositionStore, 'save'>,
  delayMs = 250,
): DebouncedReadingPositionSaver {
  let pending: {
    readonly bookId: string;
    readonly input: SaveReadingPositionInput;
  } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const commit = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending) {
      return;
    }
    const next = pending;
    pending = null;
    store.save(next.bookId, next.input);
  };

  return {
    schedule(bookId: string, input: SaveReadingPositionInput): void {
      if (pending && pending.bookId !== bookId) {
        commit();
      }
      pending = { bookId, input };
      if (timer === null) {
        timer = setTimeout(() => {
          commit();
        }, delayMs);
      }
    },

    flush(): void {
      commit();
    },

    cancel(): void {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      pending = null;
    },
  };
}

export const readingPositionCache = createReadingPositionStore();
let requestedPage: { bookId: string; physicalPage: number } | null = null;

export const readingPositionStore = {
  ...readingPositionCache,
  save(bookId: string, input: SaveReadingPositionInput) {
    const result = readingPositionCache.save(bookId, input);
    requestedPage = { bookId, physicalPage: result.physicalPage };
    return result;
  },
  takeRequestedPage(bookId: string) {
    const next = requestedPage;
    requestedPage = null;
    return next?.bookId === bookId ? next.physicalPage : null;
  },
  clearAll() {
    requestedPage = null;
    readingPositionCache.clearAll();
  },
};
