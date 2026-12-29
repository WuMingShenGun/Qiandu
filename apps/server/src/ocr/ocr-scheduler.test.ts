import { describe, expect, it } from 'vitest';
import { OcrEngineError } from './ocr-engine.ts';
import { createOcrTaskScheduler } from './ocr-scheduler.ts';

describe('createOcrTaskScheduler', () => {
  it('exposes primaryEngine and prevents stale in-flight primary success from resetting failure streak', async () => {
    const scheduler = createOcrTaskScheduler({
      primaryEngine: 'vision',
      fallbackEngine: 'local_ppocr',
    });
    expect(scheduler.getState().primaryEngine).toBe('vision');

    let resolveStaleSuccess!: (val: string) => void;
    const staleSuccessPromise = new Promise<string>((resolve) => {
      resolveStaleSuccess = resolve;
    });

    const controller = new AbortController();

    // Start worker A which will succeed later (stale, started before failure #1)
    const workerA = scheduler.runPage({
      signal: controller.signal,
      recognizeWithEngine: async (engine) => {
        if (engine === 'vision') return staleSuccessPromise;
        return 'fallback-a';
      },
    });

    // Worker B fails on primary and falls back (failure #1, epoch becomes 1)
    const resB = await scheduler.runPage({
      signal: controller.signal,
      recognizeWithEngine: async (engine) => {
        if (engine === 'vision') {
          throw new OcrEngineError({
            category: 'network',
            code: 'UPSTREAM_ERROR',
            retryable: true,
            isTimeout: true,
            message: 'vision timeout 1',
          });
        }
        return 'fallback-b';
      },
    });
    expect(resB.engineUsed).toBe('local_ppocr');
    expect(scheduler.getState().consecutivePrimaryFailures).toBe(1);
    expect(scheduler.getState().circuitBroken).toBe(false);

    // Worker A's older primary call now resolves AFTER failure #1 — must NOT reset streak!
    const resA = await Promise.resolve().then(() => {
      resolveStaleSuccess('primary-stale');
      return workerA;
    });
    expect(resA.engineUsed).toBe('vision');
    expect(scheduler.getState().consecutivePrimaryFailures).toBe(1);

    // Worker C fails on primary — must trip the circuit breaker at streak === 2!
    const resC = await scheduler.runPage({
      signal: controller.signal,
      recognizeWithEngine: async (engine) => {
        if (engine === 'vision') {
          throw new OcrEngineError({
            category: 'network',
            code: 'UPSTREAM_ERROR',
            retryable: true,
            isTimeout: true,
            message: 'vision timeout 2',
          });
        }
        return 'fallback-c';
      },
    });
    expect(resC.engineUsed).toBe('local_ppocr');
    expect(scheduler.getState().circuitBroken).toBe(true);
    expect(scheduler.getState().activeEngine).toBe('local_ppocr');
    expect(scheduler.getState().fallbackFrom).toBe('vision');
  });
});
