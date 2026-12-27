import type { SemaphorePermit } from './concurrency-queue.ts';

/**
 * R3-1 stream permit guards.
 *
 * The current gateway uses callback-based streaming (`executeHttpProtocolCall`
 * awaited inside `try { ... } finally { permit.release(); }`) and SSE routers
 * already abort on `res.once('close')`, so these helpers currently have no
 * production callers. They are kept and unit-tested here so any future
 * `AsyncIterable`-returning or response-bound streaming exit reuses a single
 * idempotent release contract instead of releasing early in a `try/finally`
 * that returns before the stream finishes.
 */

interface CloseEventTarget {
  once(event: 'close', listener: () => void): unknown;
  removeListener(event: 'close', listener: () => void): unknown;
}

function createSafeRelease(permit: SemaphorePermit): () => void {
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    permit.release();
  };
}

export async function* wrapStreamWithPermit<T>(
  openStream: () => Promise<AsyncIterable<T>>,
  permit: SemaphorePermit,
  signal?: AbortSignal,
): AsyncGenerator<T, void, undefined> {
  const safeRelease = createSafeRelease(permit);
  if (signal) {
    signal.addEventListener('abort', safeRelease, { once: true });
  }
  try {
    if (signal?.aborted) {
      throw (
        signal.reason ??
        new DOMException('The operation was aborted.', 'AbortError')
      );
    }
    const iterable = await openStream();
    for await (const chunk of iterable) {
      permit.touch();
      yield chunk;
    }
  } finally {
    signal?.removeEventListener('abort', safeRelease);
    safeRelease();
  }
}

export function releasePermitOnResponseClose(
  res: CloseEventTarget,
  permit: SemaphorePermit,
): () => void {
  const safeRelease = createSafeRelease(permit);
  res.once('close', safeRelease);
  return () => {
    res.removeListener('close', safeRelease);
  };
}
