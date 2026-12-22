type ClockInput = Date | number | string;

export interface Clock {
  now(): Date;
  nowMs(): number;
  toIsoString(): string;
}

interface ManualClock extends Clock {
  advanceBy(ms: number): void;
  set(time: ClockInput): void;
}

function parseClockInput(input: ClockInput): number {
  const ms =
    input instanceof Date
      ? input.getTime()
      : typeof input === 'number'
        ? input
        : Date.parse(input);
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Invalid clock timestamp: ${String(input)}`);
  }
  return ms;
}

export function createSystemClock(): Clock {
  return {
    now: () => new Date(),
    nowMs: () => Date.now(),
    toIsoString: () => new Date().toISOString(),
  };
}

export function createManualClock(initialTime: ClockInput): ManualClock {
  let currentMs = parseClockInput(initialTime);

  return {
    now: () => new Date(currentMs),
    nowMs: () => currentMs,
    toIsoString: () => new Date(currentMs).toISOString(),
    advanceBy(ms: number) {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError(
          `Clock advance duration must be a finite non-negative number, received: ${String(ms)}`,
        );
      }
      currentMs += ms;
    },
    set(time: ClockInput) {
      currentMs = parseClockInput(time);
    },
  };
}
