import { useEffect, useState } from 'react';
import type { ReviewOfflineSnapshotItem } from '@qiandu/shared';
import { offlineCache } from '../lib/offline-cache.ts';
import { enqueueOfflineMentalReview } from '../lib/offline-action-queue.ts';

export function OfflineMentalReview() {
  const [items, setItems] = useState<readonly ReviewOfflineSnapshotItem[]>([]);
  useEffect(() => {
    void offlineCache.getReviewSnapshot().then((saved) => {
      if (!saved) return;
      setItems(
        saved.snapshot.items.filter(
          (item) => !saved.completedObjectIds.includes(item.objectId),
        ),
      );
    });
  }, []);
  const current = items[0];
  async function rate(rating: 'again' | 'hard' | 'good' | 'easy') {
    if (!current) return;
    const now = new Date();
    await enqueueOfflineMentalReview({
      actionType: 'mental_review',
      objectId: current.objectId,
      bookId: current.bookId,
      chapterId: current.chapterId,
      expectedStateVersion: current.currentStateVersion,
      rating,
      offlineReviewedAt: now.toISOString(),
      localDay: now.toLocaleDateString('en-CA'),
      tzOffsetMinutes: now.getTimezoneOffset(),
      questionSnapshotJson: JSON.stringify(current),
    });
    setItems((previous) => previous.slice(1));
  }
  return (
    <section
      aria-label="离线默想快刷"
      className="space-y-4 rounded-2xl border p-5"
    >
      <p role="status">离线快刷中 · 联网后自动同步进度</p>
      {current ? (
        <>
          <h2>{current.statement}</h2>
          <details>
            <summary>默想后查看提示</summary>
            <p>{current.questionStem}</p>
            {current.answerPoints.map((point) => (
              <p key={point.objectId}>{point.text}</p>
            ))}
          </details>
          <div className="flex flex-wrap gap-2">
            {(['again', 'hard', 'good', 'easy'] as const).map((rating) => (
              <button
                key={rating}
                type="button"
                onClick={() => void rate(rating)}
              >
                {
                  { again: '重来', hard: '吃力', good: '记得', easy: '轻松' }[
                    rating
                  ]
                }
              </button>
            ))}
          </div>
        </>
      ) : (
        <p>当前离线快刷卡已完成。</p>
      )}
    </section>
  );
}
