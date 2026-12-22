import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export function holdRequest<Input, Output>() {
  const started = Promise.withResolvers<Input>();
  const result = Promise.withResolvers<Output>();
  const canceled = Promise.withResolvers<void>();
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    started: started.promise,
    canceled: canceled.promise,
    async handle(input: Input, signal?: AbortSignal) {
      calls++;
      started.resolve(input);
      if (!signal) return result.promise;
      const aborted = Promise.withResolvers<never>();
      const cancel = () => {
        canceled.resolve();
        aborted.reject(signal.reason);
      };
      if (signal.aborted) cancel();
      else signal.addEventListener('abort', cancel, { once: true });
      try {
        return await Promise.race([result.promise, aborted.promise]);
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    },
    release: result.resolve,
  };
}

export function blockWrites(
  db: DatabaseSync,
  table: string,
  operation: 'INSERT' | 'UPDATE' | 'DELETE' = 'INSERT',
) {
  if (!/^[a-z_][a-z_0-9]*$/i.test(table)) throw new Error('Invalid table name');
  const name = `blocked_${randomUUID().replaceAll('-', '')}`;
  let attempts = 0;
  let active = true;
  db.function(name, () => ++attempts);
  db.exec(`CREATE TEMP TRIGGER ${name} BEFORE ${operation} ON main.${table}
    BEGIN SELECT ${name}(); SELECT RAISE(ABORT, 'test write unavailable'); END`);
  function restore() {
    if (active && db.isOpen) db.exec(`DROP TRIGGER temp.${name}`);
    active = false;
  }
  return {
    get attempts() {
      return attempts;
    },
    restore,
    [Symbol.dispose]: restore,
  };
}
