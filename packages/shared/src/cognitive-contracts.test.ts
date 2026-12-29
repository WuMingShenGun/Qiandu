import { describe, expect, it } from 'vitest';
import {
  ANSWER_MODES,
  assertAnswerMode,
  isRetrievalAnswerMode,
  normalizeAnswerMode,
  type AnswerMode,
} from './cognitive-contracts.ts';

describe('answer_mode contract helpers', () => {
  it('exposes the exact 8 canonical answer modes without typed', () => {
    const expected: readonly AnswerMode[] = [
      'free_text',
      'coach_guided',
      'skipped',
      'rescued',
      'draft',
      'goal',
      'stance_choice',
      'mental_self_check',
    ];
    expect(ANSWER_MODES).toEqual(expected);
    expect(ANSWER_MODES).not.toContain('typed');
  });

  it('classifies free_text, coach_guided and legacy typed as retrieval answers only', () => {
    expect(isRetrievalAnswerMode('free_text')).toBe(true);
    expect(isRetrievalAnswerMode('coach_guided')).toBe(true);
    expect(isRetrievalAnswerMode('typed')).toBe(true);
    for (const mode of [
      'skipped',
      'rescued',
      'draft',
      'goal',
      'stance_choice',
      'mental_self_check',
      'bogus',
    ])
      expect(isRetrievalAnswerMode(mode)).toBe(false);
  });

  it('normalizes canonical values as-is and maps typed and unknown values to free_text', () => {
    for (const mode of ANSWER_MODES) {
      expect(normalizeAnswerMode(mode)).toBe(mode);
    }
    expect(normalizeAnswerMode('typed')).toBe('free_text');
    expect(normalizeAnswerMode('foo')).toBe('free_text');
    expect(normalizeAnswerMode('')).toBe('free_text');
    expect(normalizeAnswerMode('FREE_TEXT')).toBe('free_text');
  });

  it('assertAnswerMode accepts canonical values, normalizes typed to free_text, and rejects unknown values', () => {
    for (const mode of ANSWER_MODES) {
      expect(assertAnswerMode(mode)).toBe(mode);
    }
    expect(assertAnswerMode('typed')).toBe('free_text');
    expect(() => assertAnswerMode('foo')).toThrow(/answer_mode/);
    expect(() => assertAnswerMode('')).toThrow(/answer_mode/);
    expect(() => assertAnswerMode('FREE_TEXT')).toThrow(/answer_mode/);
  });
});
