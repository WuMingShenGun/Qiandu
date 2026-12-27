import { describe, expect, it } from 'vitest';
import {
  applyReviewRatingChoice,
  reviewRatingLabels,
  reviewResultStatement,
} from './review-ui-state.ts';

describe('review settlement display state', () => {
  it('uses the statement returned by the server first', () => {
    expect(
      reviewResultStatement({ objectId: 'object-1', statement: '服务端陈述' }, [
        { objectId: 'object-1', statement: '会话陈述' },
      ]),
    ).toBe('服务端陈述');
  });

  it('falls back to the saved session judgment and then to a generic label', () => {
    expect(
      reviewResultStatement({ objectId: 'object-1' }, [
        { objectId: 'other', statement: '其他陈述' },
        { objectId: 'object-1', statement: '会话陈述' },
      ]),
    ).toBe('会话陈述');
    expect(
      reviewResultStatement({ objectId: 'object-1', statement: '   ' }, []),
    ).toBe('知识点');
    expect(reviewResultStatement({ objectId: 'object-1' })).toBe('知识点');
    expect(reviewRatingLabels).toEqual({
      again: '重来',
      hard: '吃力',
      good: '良好',
      easy: '轻松',
    });
  });

  it('maps self-rated verdict and ratingSource in mental flash mode', () => {
    const base = {
      objectId: 'obj-1',
      verdict: 'hit' as const,
      suggestedRating: 'good' as const,
      finalRating: 'good' as const,
      ratingSource: 'user_self_rated' as const,
    };
    expect(
      applyReviewRatingChoice([], [base], base, 'again', true)[0],
    ).toMatchObject({
      finalRating: 'again',
      verdict: 'missed',
      ratingSource: 'user_self_rated',
    });
    expect(
      applyReviewRatingChoice([], [base], base, 'hard', true)[0],
    ).toMatchObject({
      finalRating: 'hard',
      verdict: 'partial',
      ratingSource: 'user_self_rated',
    });
    expect(
      applyReviewRatingChoice([], [base], base, 'good', true)[0],
    ).toMatchObject({
      finalRating: 'good',
      verdict: 'hit',
      ratingSource: 'user_self_rated',
    });
    expect(
      applyReviewRatingChoice([], [base], base, 'easy', true)[0],
    ).toMatchObject({
      finalRating: 'easy',
      verdict: 'hit',
      ratingSource: 'user_self_rated',
    });
  });
});
