import type { DatabaseSync } from 'node:sqlite';

export interface DatabaseHolder {
  readonly proxy: DatabaseSync;
  getCurrent(): DatabaseSync;
  swap(next: DatabaseSync): DatabaseSync;
}

/**
 * Transparent Proxy over an active `node:sqlite` `DatabaseSync` connection.
 * Native methods are bound to the current underlying target so hot-restore can
 * close the previous handle and swap in a freshly opened/migrated database.
 */
export function createDatabaseHolder(initial: DatabaseSync): DatabaseHolder {
  let current: DatabaseSync = initial;

  const proxy = new Proxy({} as DatabaseSync, {
    get(_unused, property) {
      const target = current as unknown as Record<PropertyKey, unknown>;
      const value = target[property];
      return typeof value === 'function' ? value.bind(current) : value;
    },
    set(_unused, property, value) {
      const target = current as unknown as Record<PropertyKey, unknown>;
      target[property] = value;
      return true;
    },
    has(_unused, property) {
      return property in current;
    },
    getOwnPropertyDescriptor(_unused, property) {
      return (
        Object.getOwnPropertyDescriptor(current, property) ??
        Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(current),
          property,
        )
      );
    },
  });

  return {
    proxy,
    getCurrent: () => current,
    swap(next: DatabaseSync): DatabaseSync {
      const previous = current;
      current = next;
      return previous;
    },
  };
}
