import { it, expect } from 'vitest';
import {
  createInitialFsrsCardState,
  scheduleFsrsReview,
  scheduleSameDayOverwrite,
  computeRetrievability,
  computeMasteryColor,
  computeMasteryScore,
  mapVerdictToBaseRating,
  applyHintCapToRating,
  applyCheckpointAdjustment,
  computeWholeQuestionSuggestedRating,
  resolvePostJudgmentStatus,
} from './fsrs-domain.ts';

const nowIso = '2026-01-01T12:00:00.000Z';
const state = createInitialFsrsCardState(nowIso);

it('schedules deterministic day intervals and serializes FSRS snapshots', () => {
  for (const rating of ['again', 'hard', 'good', 'easy'] as const) {
    const result = scheduleFsrsReview({ state, rating, nowIso });
    expect(result.after.scheduledDays).toBeGreaterThanOrEqual(1);
    expect(result.after.reps).toBe(1);
    expect(result.after.lastReview).toBe(nowIso);
    expect(result.dueAt).toBe(result.after.due);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(result).toEqual(
      scheduleFsrsReview({ state, rating, nowIso, targetRetention: 0.8 }),
    );
  }
  expect(state.reps).toBe(0);
  const schedule = (targetRetention: number) =>
    scheduleFsrsReview({ state, rating: 'good', nowIso, targetRetention });
  expect(schedule(0.75).after.scheduledDays).toBeGreaterThan(
    schedule(0.9).after.scheduledDays,
  );
  for (const invalid of [0.74, 0.91, NaN])
    expect(() => schedule(invalid)).toThrow(RangeError);
});

it('overwrites the same local day from the same baseline', () => {
  const baselineBeforeToday = scheduleFsrsReview({
    state,
    rating: 'good',
    nowIso,
  }).after;
  const first = scheduleSameDayOverwrite({
    baselineBeforeToday,
    rating: 'good',
    nowIso: '2026-01-05T12:00:00Z',
  });
  const last = scheduleSameDayOverwrite({
    baselineBeforeToday,
    rating: 'again',
    nowIso: '2026-01-05T16:00:00Z',
  });
  expect(first.after.reps).toBe(2);
  expect(last.after.reps).toBe(2);
  expect(last.after.elapsedDays).toBe(4);
  expect(last.after.lapses).toBe(1);
  expect(last.dueAt < first.dueAt).toBe(true);
});

it('leaves new cards unscored and counts reviews across UTC midnight', () => {
  const initial = computeRetrievability(state, nowIso);
  expect(initial).toBeNull();
  expect(computeMasteryColor(initial, 0.8)).toBe('gray');
  expect(computeMasteryScore(initial)).toBeNull();
  const { after } = scheduleFsrsReview({ state, rating: 'good', nowIso });
  expect(computeRetrievability(after, nowIso)).toBe(1);
  expect(computeRetrievability({ ...after, stability: 0 }, nowIso)).toBeNull();
  const next = scheduleFsrsReview({
    state: after,
    rating: 'good',
    nowIso: '2026-01-02T00:01:00Z',
  });
  expect(next.after.elapsedDays).toBe(1);
});

it('uses the forgetting curve and dynamic mastery boundaries', () => {
  const { after } = scheduleFsrsReview({ state, rating: 'good', nowIso });
  expect(
    computeRetrievability({ ...after, stability: 2 }, '2026-01-03T12:00:00Z'),
  ).toBeCloseTo(0.9);
  expect([-1, 0.756, 2].map(computeMasteryScore)).toEqual([0, 76, 100]);
  expect(
    [null, 0.81, 0.8, 0.6, 0.59].map((value) =>
      computeMasteryColor(value, 0.8),
    ),
  ).toEqual(['gray', 'green', 'yellow', 'yellow', 'red']);
});

it('applies hit thresholds, rescue and downward-only adjustments', () => {
  expect(
    (['hit', 'partial', 'missed'] as const).map(mapVerdictToBaseRating),
  ).toEqual(['good', 'hard', 'again']);
  for (const level of ['none', 'direction', 'keywords'] as const)
    expect(applyHintCapToRating('good', level)).toBe('good');
  expect(applyHintCapToRating('again', 'half_answer')).toBe('again');
  expect(
    computeWholeQuestionSuggestedRating(['hit'], 'full_answer'),
  ).toBeNull();
  expect(computeWholeQuestionSuggestedRating(['hit'], 'half_answer')).toBe(
    'hard',
  );
  expect(
    computeWholeQuestionSuggestedRating(
      ['hit', 'hit', 'hit', 'hit', 'partial'],
      'none',
    ),
  ).toBe('good');
  expect(
    computeWholeQuestionSuggestedRating(
      ['hit', 'hit', 'missed', 'missed', 'partial'],
      'none',
    ),
  ).toBe('hard');
  expect(
    computeWholeQuestionSuggestedRating(['hit', 'missed', 'missed'], 'none'),
  ).toBe('again');
  expect(
    (['good', 'hard', 'again'] as const).map(
      (value) => applyCheckpointAdjustment(value, 'downgrade_one').finalRating,
    ),
  ).toEqual(['hard', 'again', 'again']);
  expect(applyCheckpointAdjustment('good', 'disable')).toEqual({
    disable: true,
    finalRating: null,
  });
  expect(applyCheckpointAdjustment('hard', 'accept')).toEqual({
    disable: false,
    finalRating: 'hard',
  });
});

it('weights partial verdicts at half credit in whole-question suggested ratings', () => {
  const suggest = (
    verdicts: readonly ('hit' | 'partial' | 'missed')[],
    hintLevel:
      | 'none'
      | 'direction'
      | 'keywords'
      | 'half_answer'
      | 'full_answer' = 'none',
  ) => computeWholeQuestionSuggestedRating(verdicts, hintLevel);
  expect(suggest(['partial', 'partial'])).toBe('hard');
  expect(suggest(['partial', 'partial', 'partial', 'partial', 'partial'])).toBe(
    'hard',
  );
  expect(suggest(['hit', 'partial'])).toBe('hard');
  expect(suggest(['hit', 'partial', 'partial'])).toBe('hard');
  expect(suggest(['hit', 'hit', 'hit', 'hit', 'partial'])).toBe('good');
  expect(suggest(['hit', 'hit', 'partial'])).toBe('good');
  expect(suggest(['partial', 'partial', 'partial', 'partial', 'missed'])).toBe(
    'hard',
  );
  expect(suggest(['partial', 'missed', 'missed'])).toBe('again');
  expect(suggest(['hit', 'partial', 'missed', 'missed', 'missed'])).toBe(
    'again',
  );
  expect(suggest(['hit', 'hit', 'hit', 'hit', 'partial'], 'half_answer')).toBe(
    'hard',
  );
  expect(suggest(['partial', 'partial'], 'half_answer')).toBe('hard');
  expect(suggest(['partial', 'partial'], 'full_answer')).toBeNull();
});

it('computes dynamic quota from bookDenominator, perBookRatio and hardCap', () => {
  expect(
    resolvePostJudgmentStatus({
      currentActiveCount: 0,
      bookDenominator: 0,
      perBookRatio: 0.75,
    }),
  ).toBe('paused_quota');
  expect(
    resolvePostJudgmentStatus({
      currentActiveCount: 0,
      bookDenominator: 1,
      perBookRatio: 0.75,
    }),
  ).toBe('judged');
  expect(
    resolvePostJudgmentStatus({
      currentActiveCount: 1,
      bookDenominator: 1,
      perBookRatio: 0.75,
    }),
  ).toBe('paused_quota');
  expect(
    resolvePostJudgmentStatus({
      currentActiveCount: 3,
      bookDenominator: 5,
      perBookRatio: 0.75,
    }),
  ).toBe('judged');
  expect(
    resolvePostJudgmentStatus({
      currentActiveCount: 4,
      bookDenominator: 5,
      perBookRatio: 0.75,
    }),
  ).toBe('paused_quota');
  expect(
    resolvePostJudgmentStatus({
      currentActiveCount: 499,
      bookDenominator: 1000,
      perBookRatio: 0.75,
    }),
  ).toBe('judged');
  expect(
    resolvePostJudgmentStatus({
      currentActiveCount: 500,
      bookDenominator: 1000,
      perBookRatio: 0.75,
    }),
  ).toBe('paused_quota');
  expect(
    resolvePostJudgmentStatus({
      currentActiveCount: 5,
      bookDenominator: 10,
      perBookRatio: 0.75,
    }),
  ).toBe('judged');
});
