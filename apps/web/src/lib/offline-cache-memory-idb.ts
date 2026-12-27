import type {
  IdbCursorLike,
  IdbDatabaseLike,
  IdbFactoryLike,
  IdbIndexLike,
  IdbKey,
  IdbObjectStoreLike,
  IdbOpenRequestLike,
  IdbRequestLike,
  IdbTransactionLike,
} from './offline-cache.ts';

interface IndexDefinition {
  readonly keyPath: string;
  readonly unique: boolean;
}

interface StoreRecord {
  readonly keyPath?: string | readonly string[] | null;
  readonly data: Map<
    string,
    { readonly primaryKey: IdbKey; readonly value: unknown }
  >;
  readonly indexes: Map<string, IndexDefinition>;
}

interface DatabaseRecord {
  version: number;
  readonly stores: Map<string, StoreRecord>;
}

function serializeKey(key: IdbKey): string {
  return typeof key === 'string' ? key : JSON.stringify(key);
}

function extractKey(
  value: unknown,
  keyPath?: string | readonly string[] | null,
): IdbKey {
  if (typeof keyPath === 'string' && value && typeof value === 'object') {
    return (value as Record<string, IdbKey>)[keyPath]!;
  }
  if (Array.isArray(keyPath) && value && typeof value === 'object') {
    return keyPath.map(
      (part) => (value as Record<string, string | number>)[part]!,
    );
  }
  throw new Error('Missing out-of-line key for IndexedDB store');
}

function extractIndexKey(value: unknown, keyPath: string): IdbKey | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const raw = (value as Record<string, unknown>)[keyPath];
  if (
    typeof raw === 'string' ||
    typeof raw === 'number' ||
    Array.isArray(raw)
  ) {
    return raw as IdbKey;
  }
  return undefined;
}

function cloneValue<T>(value: T): T {
  return structuredClone(value);
}

function createStandaloneRequest<T>(executor: () => T): IdbRequestLike<T> {
  const req: {
    result: T;
    error: Error | null;
    onsuccess: ((event: unknown) => void) | null;
    onerror: ((event: unknown) => void) | null;
  } = {
    result: undefined as unknown as T,
    error: null,
    onsuccess: null,
    onerror: null,
  };

  queueMicrotask(() => {
    try {
      req.result = executor();
      req.onsuccess?.({ target: req });
    } catch (err) {
      req.error = err instanceof Error ? err : new Error(String(err));
      req.onerror?.({ target: req });
    }
  });

  return req;
}

/**
 * Deterministic in-memory IDBFactory implementation for Vitest tests so
 * createOfflineCache() exercises the exact IndexedDB upgrade, index cursor,
 * transaction, request, and deleteDatabase paths without needing a browser runtime.
 */
export function createInMemoryIdbFactory(): IdbFactoryLike & {
  hasDatabase(name: string): boolean;
} {
  const databases = new Map<string, DatabaseRecord>();

  return {
    hasDatabase(name: string): boolean {
      return databases.has(name);
    },

    open(name: string, version = 1): IdbOpenRequestLike {
      const req: {
        result: IdbDatabaseLike;
        error: Error | null;
        transaction: IdbTransactionLike | null;
        onsuccess: ((event: unknown) => void) | null;
        onerror: ((event: unknown) => void) | null;
        onupgradeneeded: ((event: unknown) => void) | null;
        onblocked: ((event: unknown) => void) | null;
      } = {
        result: undefined as unknown as IdbDatabaseLike,
        error: null,
        transaction: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };

      queueMicrotask(() => {
        let dbRecord = databases.get(name);
        const needsUpgrade = !dbRecord || version > dbRecord.version;
        if (!dbRecord) {
          dbRecord = {
            version,
            stores: new Map<string, StoreRecord>(),
          };
          databases.set(name, dbRecord);
        } else if (version > dbRecord.version) {
          dbRecord.version = version;
        }
        const activeStores = dbRecord.stores;
        let closed = false;

        function buildIndex(
          record: StoreRecord,
          def: IndexDefinition,
          runRequest: <T>(executor: () => T) => IdbRequestLike<T>,
          trackAsyncCursor?: (
            entries: ReadonlyArray<{
              readonly indexKey: IdbKey;
              readonly primaryKey: IdbKey;
              readonly serializedPrimaryKey: string;
            }>,
          ) => IdbRequestLike<IdbCursorLike | null>,
        ): IdbIndexLike {
          const findMatches = (query?: IdbKey) => {
            const targetSerialized =
              query !== undefined ? serializeKey(query) : null;
            const matches: Array<{
              readonly indexKey: IdbKey;
              readonly primaryKey: IdbKey;
              readonly serializedPrimaryKey: string;
              readonly value: unknown;
            }> = [];
            for (const [serializedPrimaryKey, entry] of record.data.entries()) {
              const indexKey = extractIndexKey(entry.value, def.keyPath);
              if (indexKey === undefined) {
                continue;
              }
              if (
                targetSerialized !== null &&
                serializeKey(indexKey) !== targetSerialized
              ) {
                continue;
              }
              matches.push({
                indexKey,
                primaryKey: entry.primaryKey,
                serializedPrimaryKey,
                value: entry.value,
              });
            }
            return matches;
          };

          return {
            getAll(query) {
              return runRequest(() =>
                findMatches(query).map((m) => cloneValue(m.value)),
              );
            },
            openCursor(query) {
              const matches = findMatches(query).map((m) => ({
                indexKey: m.indexKey,
                primaryKey: m.primaryKey,
                serializedPrimaryKey: m.serializedPrimaryKey,
              }));
              if (trackAsyncCursor) {
                return trackAsyncCursor(matches);
              }
              return createStandaloneRequest(() => null);
            },
          };
        }

        function buildObjectStore(
          record: StoreRecord,
          runRequest: <T>(
            executor: () => T,
          ) => IdbRequestLike<T> = createStandaloneRequest,
          trackAsyncCursor?: (
            targetStore: StoreRecord,
            entries: ReadonlyArray<{
              readonly indexKey: IdbKey;
              readonly primaryKey: IdbKey;
              readonly serializedPrimaryKey: string;
            }>,
          ) => IdbRequestLike<IdbCursorLike | null>,
        ): IdbObjectStoreLike {
          return {
            indexNames: {
              contains(indexName: string): boolean {
                return record.indexes.has(indexName);
              },
            },
            createIndex(indexName, keyPath, opts): IdbIndexLike {
              if (typeof keyPath !== 'string') {
                throw new Error(
                  'Only string keyPath indexes are supported in memory IDB',
                );
              }
              const def: IndexDefinition = {
                keyPath,
                unique: opts?.unique ?? false,
              };
              record.indexes.set(indexName, def);
              return buildIndex(
                record,
                def,
                runRequest,
                trackAsyncCursor
                  ? (entries) => trackAsyncCursor(record, entries)
                  : undefined,
              );
            },
            index(indexName: string): IdbIndexLike {
              const def = record.indexes.get(indexName);
              if (!def) {
                throw new Error(`Index "${indexName}" not found`);
              }
              return buildIndex(
                record,
                def,
                runRequest,
                trackAsyncCursor
                  ? (entries) => trackAsyncCursor(record, entries)
                  : undefined,
              );
            },
            get(key) {
              return runRequest(() => {
                const found = record.data.get(serializeKey(key));
                return found === undefined
                  ? undefined
                  : cloneValue(found.value);
              });
            },
            getAll() {
              return runRequest(() =>
                Array.from(record.data.values()).map((item) =>
                  cloneValue(item.value),
                ),
              );
            },
            put(value, key) {
              return runRequest(() => {
                const resolvedKey =
                  key !== undefined ? key : extractKey(value, record.keyPath);
                record.data.set(serializeKey(resolvedKey), {
                  primaryKey: resolvedKey,
                  value: cloneValue(value),
                });
                return resolvedKey;
              });
            },
            delete(key) {
              return runRequest(() => {
                record.data.delete(serializeKey(key));
                return undefined;
              });
            },
            clear() {
              return runRequest(() => {
                record.data.clear();
                return undefined;
              });
            },
          };
        }

        const db: IdbDatabaseLike = {
          onversionchange: null,
          onclose: null,
          objectStoreNames: {
            contains(storeName: string): boolean {
              return activeStores.has(storeName);
            },
          },
          createObjectStore(storeName, opts): IdbObjectStoreLike {
            const record: StoreRecord = {
              keyPath: opts?.keyPath ?? null,
              data: new Map(),
              indexes: new Map(),
            };
            activeStores.set(storeName, record);
            return buildObjectStore(record);
          },
          transaction(storeNames): IdbTransactionLike {
            if (closed) {
              throw new Error(
                'InvalidStateError: database connection is closed',
              );
            }
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            for (const storeName of names) {
              if (!activeStores.has(storeName)) {
                throw new Error(`Object store "${storeName}" does not exist`);
              }
            }
            let pendingOps = 0;
            let finished = false;
            let scheduled = false;

            const scheduleFinish = () => {
              if (scheduled || finished) {
                return;
              }
              scheduled = true;
              queueMicrotask(() => {
                scheduled = false;
                if (!finished && pendingOps === 0) {
                  finished = true;
                  tx.oncomplete?.({ target: tx });
                }
              });
            };

            const trackOp = <T>(executor: () => T): IdbRequestLike<T> => {
              pendingOps += 1;
              const opReq: {
                result: T;
                error: Error | null;
                onsuccess: ((event: unknown) => void) | null;
                onerror: ((event: unknown) => void) | null;
              } = {
                result: undefined as unknown as T,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                try {
                  opReq.result = executor();
                  opReq.onsuccess?.({ target: opReq });
                } catch (err) {
                  opReq.error =
                    err instanceof Error ? err : new Error(String(err));
                  opReq.onerror?.({ target: opReq });
                  if (!finished) {
                    finished = true;
                    (tx as { error: Error | null }).error = opReq.error;
                    tx.onerror?.({ target: tx });
                  }
                } finally {
                  pendingOps -= 1;
                  if (pendingOps === 0) {
                    scheduleFinish();
                  }
                }
              });
              return opReq;
            };

            const trackCursor = (
              targetStore: StoreRecord,
              entries: ReadonlyArray<{
                readonly indexKey: IdbKey;
                readonly primaryKey: IdbKey;
                readonly serializedPrimaryKey: string;
              }>,
            ): IdbRequestLike<IdbCursorLike | null> => {
              const cursorReq: {
                result: IdbCursorLike | null;
                error: Error | null;
                onsuccess: ((event: unknown) => void) | null;
                onerror: ((event: unknown) => void) | null;
              } = {
                result: null,
                error: null,
                onsuccess: null,
                onerror: null,
              };

              let index = 0;
              const emitNext = () => {
                pendingOps += 1;
                queueMicrotask(() => {
                  try {
                    while (
                      index < entries.length &&
                      !targetStore.data.has(
                        entries[index]!.serializedPrimaryKey,
                      )
                    ) {
                      index += 1;
                    }
                    if (index >= entries.length) {
                      cursorReq.result = null;
                      cursorReq.onsuccess?.({ target: cursorReq });
                      return;
                    }
                    const current = entries[index]!;
                    const liveEntry = targetStore.data.get(
                      current.serializedPrimaryKey,
                    );
                    index += 1;
                    const cursor: IdbCursorLike = {
                      key: current.indexKey,
                      primaryKey: current.primaryKey,
                      value: liveEntry
                        ? cloneValue(liveEntry.value)
                        : undefined,
                      delete() {
                        return trackOp(() => {
                          targetStore.data.delete(current.serializedPrimaryKey);
                          return undefined;
                        });
                      },
                      continue() {
                        emitNext();
                      },
                    };
                    cursorReq.result = cursor;
                    cursorReq.onsuccess?.({ target: cursorReq });
                  } catch (err) {
                    cursorReq.error =
                      err instanceof Error ? err : new Error(String(err));
                    cursorReq.onerror?.({ target: cursorReq });
                  } finally {
                    pendingOps -= 1;
                    if (pendingOps === 0) {
                      scheduleFinish();
                    }
                  }
                });
              };

              emitNext();
              return cursorReq;
            };

            const tx: IdbTransactionLike = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore(storeName: string) {
                const record = activeStores.get(storeName);
                if (!record) {
                  throw new Error(`Object store "${storeName}" not found`);
                }
                return buildObjectStore(record, trackOp, trackCursor);
              },
            };
            scheduleFinish();
            return tx;
          },
          close(): void {
            closed = true;
          },
        };

        req.result = db;
        if (needsUpgrade) {
          req.transaction = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore(storeName: string) {
              const record = activeStores.get(storeName);
              if (!record) {
                throw new Error(`Object store "${storeName}" not found`);
              }
              return buildObjectStore(record);
            },
          };
          req.onupgradeneeded?.({ target: req });
          req.transaction = null;
        }
        req.onsuccess?.({ target: req });
      });

      return req;
    },

    deleteDatabase(name: string) {
      const req = createStandaloneRequest(() => {
        databases.delete(name);
        return undefined;
      });
      return Object.assign(req, { onblocked: null });
    },
  };
}
