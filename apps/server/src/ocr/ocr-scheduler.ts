import type { OcrEngineKind } from '@qiandu/shared';
import { OcrEngineError } from './ocr-engine.ts';

const OCR_CIRCUIT_BREAKER_THRESHOLD = 2;

function isFallbackEligibleError(error: unknown): boolean {
  if (!(error instanceof OcrEngineError) || error.isAbort) {
    return false;
  }
  if (error.category === 'auth') {
    return false;
  }
  return (
    error.isTimeout ||
    error.code === 'RATE_LIMITED' ||
    error.statusCode === 429 ||
    error.category === 'network' ||
    error.category === 'upstream' ||
    error.category === 'model_unavailable'
  );
}

interface OcrSchedulerState {
  readonly primaryEngine: OcrEngineKind;
  readonly activeEngine: OcrEngineKind;
  readonly fallbackFrom: OcrEngineKind | null;
  readonly circuitBroken: boolean;
  readonly consecutivePrimaryFailures: number;
}

export function createOcrTaskScheduler(params: {
  readonly primaryEngine: OcrEngineKind;
  readonly fallbackEngine: OcrEngineKind | null;
  readonly initialFallbackFrom?: OcrEngineKind | null;
}) {
  const { primaryEngine } = params;
  const fallbackEngine =
    params.fallbackEngine && params.fallbackEngine !== primaryEngine
      ? params.fallbackEngine
      : null;

  let consecutivePrimaryFailures = 0;
  let primaryFailureEpoch = 0;
  let circuitBroken = false;
  let fallbackFrom: OcrEngineKind | null = params.initialFallbackFrom ?? null;
  let activeEngine: OcrEngineKind = primaryEngine;

  function getState(): OcrSchedulerState {
    return {
      primaryEngine,
      activeEngine,
      fallbackFrom,
      circuitBroken,
      consecutivePrimaryFailures,
    };
  }

  async function runPage<T>(input: {
    readonly signal: AbortSignal;
    readonly recognizeWithEngine: (engine: OcrEngineKind) => Promise<T>;
    readonly onFallbackActivated?: (event: {
      readonly from: OcrEngineKind;
      readonly to: OcrEngineKind;
      readonly circuitBroken: boolean;
    }) => void;
  }): Promise<{
    readonly result: T;
    readonly engineUsed: OcrEngineKind;
    readonly fallbackFrom: OcrEngineKind | null;
  }> {
    if (circuitBroken && fallbackEngine) {
      const result = await input.recognizeWithEngine(fallbackEngine);
      return {
        result,
        engineUsed: fallbackEngine,
        fallbackFrom,
      };
    }

    const startFailureEpoch = primaryFailureEpoch;
    try {
      const result = await input.recognizeWithEngine(primaryEngine);
      // Only reset the streak if no primary failure happened while this call was in flight.
      if (primaryFailureEpoch === startFailureEpoch) {
        consecutivePrimaryFailures = 0;
      }
      return {
        result,
        engineUsed: primaryEngine,
        fallbackFrom,
      };
    } catch (error) {
      if (
        input.signal.aborted ||
        (error instanceof OcrEngineError && error.isAbort) ||
        !fallbackEngine ||
        !isFallbackEligibleError(error)
      ) {
        throw error;
      }

      primaryFailureEpoch += 1;
      consecutivePrimaryFailures += 1;
      const shouldBreak =
        consecutivePrimaryFailures >= OCR_CIRCUIT_BREAKER_THRESHOLD;
      if (shouldBreak) {
        circuitBroken = true;
        activeEngine = fallbackEngine;
        fallbackFrom = primaryEngine;
      }

      input.onFallbackActivated?.({
        from: primaryEngine,
        to: fallbackEngine,
        circuitBroken: shouldBreak,
      });

      const fallbackResult = await input.recognizeWithEngine(fallbackEngine);
      return {
        result: fallbackResult,
        engineUsed: fallbackEngine,
        fallbackFrom: primaryEngine,
      };
    }
  }

  async function runBatch<T>(input: {
    readonly signal: AbortSignal;
    readonly recognizeWithEngine: (engine: OcrEngineKind) => Promise<T>;
    readonly onFallbackActivated?: (event: {
      readonly from: OcrEngineKind;
      readonly to: OcrEngineKind;
      readonly circuitBroken: boolean;
    }) => void;
  }): Promise<{
    readonly result: T;
    readonly engineUsed: OcrEngineKind;
    readonly fallbackFrom: OcrEngineKind | null;
  }> {
    return runPage(input);
  }

  return {
    getState,
    runPage,
    runBatch,
  };
}

export type OcrTaskScheduler = ReturnType<typeof createOcrTaskScheduler>;
