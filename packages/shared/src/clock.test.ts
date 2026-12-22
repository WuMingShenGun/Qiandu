import { describe, expect, it } from 'vitest';
import { createManualClock, createSystemClock } from './clock.ts';

describe('controllable clock', () => {
  it('holds initial time and advances deterministically without real waiting', () => {
    const clock = createManualClock('2026-12-14T10:00:00.000Z');

    expect(clock.toIsoString()).toBe('2026-12-14T10:00:00.000Z');
    expect(clock.nowMs()).toBe(Date.parse('2026-12-14T10:00:00.000Z'));

    // Mutating the returned Date must not corrupt internal clock state.
    const snapshot = clock.now();
    snapshot.setUTCFullYear(2000);
    expect(clock.toIsoString()).toBe('2026-12-14T10:00:00.000Z');

    // Advance by 15 minutes (lockout / reset token / ACP idle window).
    clock.advanceBy(15 * 60 * 1000);
    expect(clock.toIsoString()).toBe('2026-12-14T10:15:00.000Z');

    // Jump to an explicit timestamp.
    clock.set('2026-12-21T10:15:00.000Z');
    expect(clock.toIsoString()).toBe('2026-12-21T10:15:00.000Z');
  });

  it('rejects negative advance durations and invalid timestamps', () => {
    const clock = createManualClock(0);

    expect(() => clock.advanceBy(-1)).toThrow(RangeError);
    expect(() => clock.advanceBy(Number.NaN)).toThrow(RangeError);
    expect(() => clock.set('not-a-date')).toThrow(RangeError);
    expect(() => createManualClock('not-a-date')).toThrow(RangeError);
  });

  it('provides a system clock returning current wall-clock time', () => {
    const clock = createSystemClock();
    const before = Date.now();
    const reading = clock.nowMs();
    const after = Date.now();

    expect(reading).toBeGreaterThanOrEqual(before);
    expect(reading).toBeLessThanOrEqual(after);
    expect(clock.now().getTime()).toBeGreaterThanOrEqual(before);
    expect(Number.isNaN(Date.parse(clock.toIsoString()))).toBe(false);
  });
});
