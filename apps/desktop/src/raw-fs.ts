import type * as nodeFs from 'node:fs';
import { createRequire } from 'node:module';

type RawFsModule = typeof nodeFs;

function loadRawFs(): RawFsModule {
  const req = createRequire(import.meta.url);
  try {
    // In Electron's main process, `original-fs` bypasses ASAR virtual-FS
    // interception so writing/removing `.asar` files on disk never throws
    // `Invalid package .../resources/app.asar`.
    return req('original-fs') as RawFsModule;
  } catch {
    return req('node:fs') as RawFsModule;
  }
}

export const rawFs: RawFsModule = loadRawFs();

export function withNoAsar<T>(fn: () => T): T {
  const proc = process as unknown as { noAsar?: boolean };
  const hadOwn = Object.prototype.hasOwnProperty.call(proc, 'noAsar');
  const previous = proc.noAsar;
  proc.noAsar = true;
  try {
    return fn();
  } finally {
    if (!hadOwn) {
      delete proc.noAsar;
    } else {
      proc.noAsar = previous;
    }
  }
}
