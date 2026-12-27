import type { ReviewUpcomingBucket, ReviewUpcomingItem } from '@qiandu/shared';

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
