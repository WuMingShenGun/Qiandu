import {
  getReviewRatingSource,
  type ReviewCoverage,
  type ReviewRating,
  type ReviewUpcomingBucket,
  type ReviewUpcomingItem,
} from '@qiandu/shared';

export const reviewRatingLabels = {
  again: '重来',
  hard: '吃力',
  good: '良好',
  easy: '轻松',
} as const;

const reviewUpcomingBucketOrder: readonly ReviewUpcomingBucket[] = [
  'tomorrow',
  'next_7_days',
  'later',
];
const reviewUpcomingBucketLabels: Record<ReviewUpcomingBucket, string> = {
  tomorrow: '明天',
  next_7_days: '未来 7 天',
  later: '更晚',
};
export const reviewUpcomingStatusLabels = {
  judged: '次日等待排入复习',
  scheduled: '已排期',
} as const;

export function groupUpcomingItems(items: readonly ReviewUpcomingItem[]) {
  return reviewUpcomingBucketOrder
    .map((bucket) => ({
      bucket,
      label: reviewUpcomingBucketLabels[bucket],
      items: items.filter((item) => item.bucket === bucket),
    }))
    .filter((group) => group.items.length > 0);
}

export function reviewResultStatement(
  result: { objectId: string; statement?: string },
  judgments?: readonly { objectId: string; statement: string }[] | null,
) {
  const statement =
    result.statement?.trim() ||
    judgments
      ?.find((point) => point.objectId === result.objectId)
      ?.statement.trim();
  return statement || '知识点';
}

export function applyReviewRatingChoice(
  existing: readonly ReviewRating[],
  fallback: readonly ReviewRating[],
  rating: ReviewRating,
  finalRating: ReviewRating['finalRating'],
  mentalFlash = false,
): ReviewRating[] {
  const verdict: ReviewRating['verdict'] = mentalFlash
    ? finalRating === 'again'
      ? 'missed'
      : finalRating === 'hard'
        ? 'partial'
        : 'hit'
    : rating.verdict;
  const ratingSource: ReviewRating['ratingSource'] = mentalFlash
    ? 'user_self_rated'
    : getReviewRatingSource(finalRating, rating.suggestedRating);
  return [
    ...(existing.length ? existing : fallback).filter(
      (item) => item.objectId !== rating.objectId,
    ),
    {
      ...rating,
      verdict,
      finalRating,
      ratingSource,
    },
  ];
}

export function resolveReviewRatings(
  coverage: readonly Pick<ReviewCoverage, 'objectId'>[],
  selectedRatings: readonly ReviewRating[],
  savedRatings: readonly ReviewRating[],
): ReviewRating[] {
  return coverage.map((point) => {
    const selected = selectedRatings.find(
      (item) => item.objectId === point.objectId,
    );
    const saved = savedRatings.find((item) => item.objectId === point.objectId);
    if (!selected && !saved) throw new Error('Review ratings are incomplete.');
    return selected ?? saved!;
  });
}
