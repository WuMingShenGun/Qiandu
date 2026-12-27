import { useEffect, useState } from 'react';
import type {
  ReviewPointResult,
  ReviewQuestion,
  ReviewRating,
  ReviewSession,
} from '@qiandu/shared';
import { reviewRatingLabels } from './review-ui-state.ts';
import { CitationBlock } from './shared/CitationBlock.tsx';

interface Props {
  current: ReviewQuestion;
  stage: ReviewSession['stage'];
  ratings: readonly ReviewRating[];
  results: readonly ReviewPointResult[];
  busy: boolean;
  mentalMode: boolean;
  offlineMode?: boolean;
  variantSkippedByMastery?: boolean;
  onModeChange: (enabled: boolean) => void;
  onReveal: () => Promise<void>;
  onChooseRating: (
    rating: ReviewRating,
    value: ReviewRating['finalRating'],
  ) => void;
  onShowResults: () => void;
  onFinish: () => void;
  onNext: () => void;
  onUseTyped: () => void;
  onJumpToAnchor: (
    anchor: ReviewQuestion['coverage'][number]['anchors'][number],
  ) => void;
}

const ratingValues = ['again', 'hard', 'good', 'easy'] as const;
const labels = {
  again: '重来',
  hard: '吃力',
  good: '记得',
  easy: '轻松',
} as const;

export function MentalFlashReviewCard({
  current,
  stage,
  ratings,
  results,
  busy,
  mentalMode,
  offlineMode = false,
  variantSkippedByMastery,
  onModeChange,
  onReveal,
  onChooseRating,
  onShowResults,
  onFinish,
  onNext,
  onUseTyped,
  onJumpToAnchor,
}: Props) {
  const [detailsOpen, setDetailsOpen] = useState(false);

  function selectMode(value: boolean) {
    onModeChange(value);
    if (!value) onUseTyped();
  }

  useEffect(() => {
    if (!mentalMode || stage !== 'recall') return;
    function handleKey(event: KeyboardEvent) {
      if (
        (event.code === 'Space' || event.code === 'Enter') &&
        !(event.target instanceof HTMLButtonElement) &&
        !(event.target instanceof HTMLInputElement) &&
        !(event.target instanceof HTMLTextAreaElement)
      ) {
        event.preventDefault();
        if (!busy) void onReveal();
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [mentalMode, stage, busy, onReveal]);

  if (stage === 'recall') {
    return (
      <section className="space-y-5 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6">
        {!offlineMode && (
          <div className="flex justify-end">
            <button
              type="button"
              disabled={busy}
              onClick={() => selectMode(false)}
            >
              改用打字
            </button>
          </div>
        )}
        <h2 className="text-xl font-semibold">{current.snapshot.stem}</h2>
        <p>先在脑中默想核心机制与要点。</p>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onReveal()}
          className="min-h-16 w-full rounded-xl bg-[var(--qiandu-accent)] px-5 py-4 text-lg font-semibold"
        >
          我想好了，展开要点自查
        </button>
        <p className="text-sm text-[var(--qiandu-muted)]">
          也可按空格或回车继续
        </p>
      </section>
    );
  }
  if (stage !== 'rating' && stage !== 'complete') return null;
  const selectedRatings = current.coverage.map(
    (point) =>
      ratings.find((rating) => rating.objectId === point.objectId) ?? {
        objectId: point.objectId,
        verdict: 'hit' as const,
        suggestedRating: 'good' as const,
        finalRating: 'good' as const,
        ratingSource: 'user_self_rated' as const,
      },
  );
  return (
    <section className="space-y-5 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6 pb-24">
      {variantSkippedByMastery && <p role="status">熟点全命中，已免去变式题</p>}
      <h2 className="text-xl font-semibold">{current.snapshot.stem}</h2>
      <h3 className="font-semibold">自查要点</h3>
      {current.coverage.map((point) => (
        <article key={point.objectId} className="space-y-2 border-t py-3">
          <p>{point.statement}</p>
          {current.snapshot.answerPoints
            .filter((answer) => answer.objectId === point.objectId)
            .map((answer, index) => (
              <p key={`${point.objectId}-answer-${index}`}>{answer.text}</p>
            ))}
          {point.anchors.map((anchor, index) => (
            <CitationBlock
              key={`${point.objectId}-${anchor.physicalPage}-${anchor.startOffset}-${anchor.endOffset}-${index}`}
              anchor={anchor}
              onJumpToAnchor={() => onJumpToAnchor(anchor)}
            />
          ))}
        </article>
      ))}
      {results.map((result) => (
        <p key={result.objectId} role="status">
          {labels[result.finalRating]} · 下次复习 {result.dueAt.slice(0, 10)}
        </p>
      ))}
      {current.snapshot.evidenceAnchors.length > 0 && (
        <button type="button" onClick={() => setDetailsOpen(!detailsOpen)}>
          {detailsOpen ? '收起原文引文' : '查看原文引文'}
        </button>
      )}
      {detailsOpen &&
        current.snapshot.evidenceAnchors.map((anchor, index) => (
          <CitationBlock
            key={`evidence-${anchor.physicalPage}-${anchor.startOffset}-${anchor.endOffset}-${index}`}
            anchor={anchor}
            onJumpToAnchor={() => onJumpToAnchor(anchor)}
          />
        ))}
      {stage === 'rating' &&
        current.coverage.map((point) => {
          const rating = selectedRatings.find(
            (value) => value.objectId === point.objectId,
          )!;
          return (
            <fieldset key={point.objectId} className="border-t py-3">
              <legend>{point.statement}</legend>
              <div className="flex flex-wrap gap-2">
                {ratingValues.map((value) => (
                  <button
                    type="button"
                    key={value}
                    disabled={busy}
                    aria-pressed={rating.finalRating === value}
                    onClick={() => onChooseRating(rating, value)}
                  >
                    {labels[value]}{' '}
                    <span className="text-xs">{reviewRatingLabels[value]}</span>
                  </button>
                ))}
              </div>
            </fieldset>
          );
        })}
      {stage === 'rating' && (
        <div className="sticky bottom-0 flex flex-wrap gap-2 border-t bg-[var(--qiandu-surface)] py-3">
          {ratingValues.map((value) => (
            <button
              type="button"
              key={value}
              disabled={busy}
              onClick={() => {
                selectedRatings.forEach((rating) =>
                  onChooseRating(rating, value),
                );
              }}
              className="rounded-lg border px-4 py-3"
            >
              {labels[value]}
            </button>
          ))}
          <button type="button" disabled={busy} onClick={onShowResults}>
            确认自评
          </button>
        </div>
      )}
      {stage === 'complete' && (
        <div className="flex gap-2 border-t py-3">
          <button type="button" disabled={busy} onClick={onFinish}>
            结束并保存
          </button>
          <button type="button" disabled={busy} onClick={onNext}>
            保存并继续
          </button>
        </div>
      )}
    </section>
  );
}
