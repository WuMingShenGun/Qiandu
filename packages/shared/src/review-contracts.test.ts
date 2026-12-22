import { expect, it } from 'vitest';
import { getReviewRatingSource } from './review-contracts.ts';

it('maps review rating choices to their source consistently', () => {
  expect(getReviewRatingSource('good', 'good')).toBe('user_confirmed');
  expect(getReviewRatingSource('hard', 'good')).toBe('user_downgraded');
  expect(getReviewRatingSource('easy', 'good')).toBe('user_self_rated');
  expect(getReviewRatingSource('again', 'hard')).toBe('user_downgraded');
});
