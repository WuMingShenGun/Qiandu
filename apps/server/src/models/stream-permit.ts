import type { SemaphorePermit } from './concurrency-queue.ts';

/**
 * R3-1 stream/task permit guards.
 *
 * `runWithPermit` wraps the gateway's full upstream execution & retry cycle so
 * the acquired semaphore permit is released idempotently on completion, error,
 * or abort. `wrapStreamWithPermit` provides the matching `AsyncIterable`
 * contract for streaming callers so future stream-returning adapters reuse the
 * same safe-release semantics instead of releasing in a premature `try/finally`.
 */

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

export async function runWithPermit<T>(
  permit: SemaphorePermit,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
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
    return await task();
  } finally {
    signal?.removeEventListener('abort', safeRelease);
    safeRelease();
  }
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
