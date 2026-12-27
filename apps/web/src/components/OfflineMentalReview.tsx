import { useEffect, useState } from 'react';
import type {
  ReviewOfflineSnapshotItem,
  ReviewQuestion,
  ReviewRating,
} from '@qiandu/shared';
import { buildBookReadHashUrl } from '../lib/hash-route.ts';
import { offlineCache } from '../lib/offline-cache.ts';
import { enqueueOfflineMentalReview } from '../lib/offline-action-queue.ts';
import { MentalFlashReviewCard } from './MentalFlashReviewCard.tsx';

export function OfflineMentalReview() {
  const [items, setItems] = useState<readonly ReviewOfflineSnapshotItem[]>([]);
  const [stage, setStage] = useState<'recall' | 'rating'>('recall');
  const [rating, setRating] = useState<ReviewRating['finalRating']>('good');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void offlineCache
      .getReviewSnapshot()
      .then((saved) => {
        if (!active || !saved) return;
        setItems(
          saved.snapshot.items.filter(
            (item) => !saved.completedObjectIds.includes(item.objectId),
          ),
        );
      })
      .catch(() => {
        if (active) setError('离线复习快照加载失败，请重试。');
      });
    return () => {
      active = false;
    };
  }, []);
  const item = items[0];
  const current: ReviewQuestion | null = item
    ? {
        bookId: item.bookId,
        clusterId: null,
        questionId: 'offline-' + item.objectId,
        snapshot: {
          questionType: 'single_checkpoint',
          stem: item.questionStem || item.statement,
          answerPoints: item.answerPoints,
          coverageObjectIds: [item.objectId],
          evidenceAnchors: item.evidenceAnchors,
        },
        coverage: [
          {
            objectId: item.objectId,
            isNew: false,
            stateVersion: item.currentStateVersion,
            itemVersion: 0,
            reps: item.fsrsState.reps,
            statement: item.statement,
            anchors: item.evidenceAnchors,
          },
        ],
        leaseToken: 'offline',
        leaseExpiresAt: '',
        localDay: localDay(new Date()),
      }
    : null;
  const selected: ReviewRating = {
    objectId: item?.objectId ?? '',
    verdict: 'hit',
    suggestedRating: 'good',
    finalRating: rating,
    ratingSource: 'user_self_rated',
  };

  async function saveRating() {
    if (!item || busy) return;
    const now = new Date();
    setBusy(true);
    try {
      await enqueueOfflineMentalReview({
        actionType: 'mental_review',
        objectId: item.objectId,
        bookId: item.bookId,
        chapterId: item.chapterId,
        expectedStateVersion: item.currentStateVersion,
        rating,
        offlineReviewedAt: now.toISOString(),
        localDay: localDay(now),
        tzOffsetMinutes: now.getTimezoneOffset(),
        questionSnapshotJson: JSON.stringify(item),
      });
      setError('');
      setRating('good');
      setStage('recall');
      setItems((previous) => previous.slice(1));
    } catch {
      setError('离线进度保存失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="离线默想快刷" className="space-y-4">
      <p role="status">离线快刷中 · 联网后自动同步进度</p>
      {error && <p role="alert">{error}</p>}
      {current ? (
        <MentalFlashReviewCard
          current={current}
          stage={stage}
          ratings={[selected]}
          results={[]}
          busy={busy}
          mentalMode
          offlineMode
          onModeChange={() => undefined}
          onReveal={async () => {
            setStage('rating');
          }}
          onChooseRating={(_choice, value) => setRating(value)}
          onShowResults={() => void saveRating()}
          onFinish={() => undefined}
          onNext={() => undefined}
          onUseTyped={() => undefined}
          onJumpToAnchor={(anchor) => {
            window.location.hash = buildBookReadHashUrl(
              current.bookId,
              anchor.physicalPage,
            );
          }}
        />
      ) : (
        <p>当前离线快刷卡已完成。</p>
      )}
    </section>
  );
}

function localDay(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return year + '-' + month + '-' + day;
}
