import { shouldWriteProgress } from './useCognitiveSession.ts';
import { describe, expect, it } from 'vitest';
import {
  resolveCompanionSync,
  resolveStartupCompanionChapter,
} from './useCompanionViewportSync.ts';

const startup = {
  viewportChapterId: 'viewport',
  serverChapterId: 'remote',
  serverUpdatedAt: '2026-01-01T00:00:00.001Z',
  hasUnsentDraft: false,
  local: { chapterId: 'local', updatedAtMs: Date.UTC(2026, 0, 1) },
};

describe('startup companion focus', () => {
  it.each([
    [{}, 'remote'],
    [{ local: null }, 'remote'],
    [{ local: null, serverChapterId: null }, 'viewport'],
    [{ local: null, serverChapterId: null, viewportChapterId: null }, null],
    [{ serverChapterId: null }, 'local'],
    [{ serverChapterId: 'local' }, 'local'],
    [{ hasUnsentDraft: true }, 'local'],
    [{ serverUpdatedAt: '2025-12-31T23:59:59Z' }, 'local'],
    [{ serverUpdatedAt: '2026-01-01T00:00:00Z' }, 'local'],
    [{ serverUpdatedAt: 'invalid' }, 'local'],
    [{ serverUpdatedAt: '12/31/2035' }, 'local'],
    [{ serverUpdatedAt: null }, 'local'],
  ] as const)('uses %o to choose %s', (changes, expected) => {
    expect(resolveStartupCompanionChapter({ ...startup, ...changes })).toBe(
      expected,
    );
  });
});

const crossing = {
  viewportChapterId: 'b',
  companionChapterId: 'a',
  pendingSince: 100,
  now: 600,
  locked: false,
};
describe('companion chapter transitions', () => {
  it.each([
    [{ viewportChapterId: 'a' }, 'idle'],
    [{ viewportChapterId: null }, 'idle'],
    [{ companionChapterId: null }, 'switch'],
    [{ now: 599 }, 'pending'],
    [{}, 'switch'],
    [{ now: 601 }, 'switch'],
    [{ locked: true, now: 90000 }, 'pending'],
    [{ requiresAcceptance: true, now: 90000 }, 'pending'],
    [{ now: 400, viewportChapterId: 'a' }, 'idle'],
    [{ viewportChapterId: 'c', pendingSince: 599 }, 'pending'],
  ] as const)('uses %o to decide %s', (changes, expected) => {
    expect(resolveCompanionSync({ ...crossing, ...changes })).toBe(expected);
  });
});

describe('inspection progress', () => {
  it.each([
    'currentChapterId',
    'currentPhysicalPage',
    'scrollRatio',
    'visiblePageRanges',
    'currentUnitId',
    'lastStage',
  ] as const)('suspends %s only while inspecting', (field) => {
    expect(shouldWriteProgress({ inspecting: true, field })).toBe(false);
    expect(shouldWriteProgress({ inspecting: false, field })).toBe(true);
  });
  it('allows zoom throughout', () => {
    expect(shouldWriteProgress({ inspecting: true, field: 'zoom' })).toBe(true);
    expect(shouldWriteProgress({ inspecting: false, field: 'zoom' })).toBe(
      true,
    );
  });
});
