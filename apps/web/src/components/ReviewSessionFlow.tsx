import type { ReviewRating, ReviewSession } from '@qiandu/shared';
import {
  reviewRatingLabels,
  reviewResultStatement,
} from './review-ui-state.ts';
import { AnswerComposer } from './shared/AnswerComposer.tsx';
import { CitationBlock } from './shared/CitationBlock.tsx';
import { BookPageJumpProvider } from './shared/MarkdownPageJumpContext.tsx';
import { SafeMarkdown } from './shared/SafeMarkdown.tsx';

interface Props {
  session: ReviewSession;
  current: NonNullable<ReviewSession['current']>;
  draft: NonNullable<ReviewSession['draft']>;
  busy: boolean;
  allowPaste: boolean;
  ratings: readonly ReviewRating[];
  onSaveText: (
    stage: NonNullable<ReviewSession['stage']>,
    patch: Partial<NonNullable<ReviewSession['draft']>>,
  ) => void;
  onRecall: () => Promise<void>;
  onKeywords: () => Promise<void>;
  onEvidence: () => void;
  onVariant: () => Promise<void>;
  onChooseRating: (
    rating: ReviewRating,
    finalRating: ReviewRating['finalRating'],
  ) => void;
  onShowResults: () => void;
  onUpdateRatings: () => void;
  onFinish: () => void;
  onNext: () => void;
  onDefer: () => void;
  onExit: () => void;
  onJumpToAnchor: (
    anchor: NonNullable<ReviewSession['draft']>['evidence'][number],
  ) => void;
}

export function ReviewSessionFlow({
  session,
  current,
  draft,
  busy,
  allowPaste,
  ratings,
  onSaveText,
  onRecall,
  onKeywords,
  onEvidence,
  onVariant,
  onChooseRating,
  onShowResults,
  onUpdateRatings,
  onFinish,
  onNext,
  onDefer,
  onExit,
  onJumpToAnchor,
}: Props) {
  return (
    <BookPageJumpProvider bookId={current.bookId}>
      <section className="space-y-5 rounded-2xl border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-6">
        <p className="font-medium">{current.snapshot.stem}</p>
        {session.stage === 'recall' && (
          <>
            <p>先合上书，尽量回忆这一题。</p>
            <AnswerComposer
              label="自由回忆"
              allowPaste={allowPaste}
              disabled={busy}
              value={draft.answerText}
              onChange={(answerText) => onSaveText('recall', { answerText })}
              onSubmit={onRecall}
              footer={
                <button
                  disabled={busy || !draft.answerText.trim()}
                  className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2"
                >
                  提交回忆
                </button>
              }
            />
          </>
        )}
        {session.stage === 'keywords' && (
          <>
            <p>只看提示词，再回忆遗漏部分。</p>
            <p>{draft.keywords.join(' · ')}</p>
            <AnswerComposer
              label="关键词再提取"
              allowPaste={allowPaste}
              disabled={busy}
              value={draft.keywordAnswerText}
              onChange={(keywordAnswerText) =>
                onSaveText('keywords', { keywordAnswerText })
              }
              onSubmit={onKeywords}
              footer={
                <button
                  disabled={busy}
                  className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2"
                >
                  继续
                </button>
              }
            />
          </>
        )}
        {session.stage === 'evidence' && (
          <>
            <h2>对照原文</h2>
            {(draft.keywordJudgments.length
              ? draft.keywordJudgments
              : draft.judgments
            )
              .filter((point) => point.verdict !== 'hit')
              .map((point) => (
                <article key={point.objectId}>
                  <SafeMarkdown>{point.feedback}</SafeMarkdown>
                  {point.evidenceAnchors.map((anchor, index) => (
                    <CitationBlock
                      key={index}
                      anchor={anchor}
                      onJumpToAnchor={() => onJumpToAnchor(anchor)}
                    />
                  ))}
                </article>
              ))}
            <button disabled={busy} onClick={onEvidence}>
              继续到变式题
            </button>
          </>
        )}
        {session.stage === 'variant' && (
          <>
            <h2>{draft.variantFallback ? '本次为原题' : '变式题'}</h2>
            <SafeMarkdown>
              {draft.variant?.stem ?? '用另一种方式解释这一题，并给出依据。'}
            </SafeMarkdown>
            <AnswerComposer
              label="变式题回答"
              allowPaste={allowPaste}
              disabled={busy}
              value={draft.variantAnswerText}
              onChange={(variantAnswerText) =>
                onSaveText('variant', { variantAnswerText })
              }
              onSubmit={onVariant}
              footer={
                <button
                  disabled={busy}
                  className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2"
                >
                  提交变式回答
                </button>
              }
            />
          </>
        )}
        {(session.stage === 'rating' || session.stage === 'complete') && (
          <>
            <h2>{session.stage === 'complete' ? '本次结果' : '逐点自评'}</h2>
            {draft.ratings.map((rating) => {
              const selected =
                ratings.find((item) => item.objectId === rating.objectId) ??
                rating;
              const result = draft.results?.find(
                (item) => item.objectId === rating.objectId,
              );
              return (
                <article
                  data-object-id={rating.objectId}
                  key={rating.objectId}
                  className="space-y-2 border-t py-3"
                >
                  <p>
                    {reviewResultStatement(
                      {
                        objectId: rating.objectId,
                        statement: result?.statement,
                      },
                      draft.judgments,
                    )}
                  </p>
                  <p>
                    建议{' '}
                    {
                      { again: '重来', hard: '吃力', good: '良好' }[
                        rating.suggestedRating
                      ]
                    }
                  </p>
                  {selected.finalRating !== rating.suggestedRating && (
                    <p role="status">与模型建议不同，将以你的自评为准。</p>
                  )}
                  {result && (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <span>
                          {reviewRatingLabels[result.finalRating]} · 下次复习{' '}
                          {result.dueAt.slice(0, 10)}
                        </span>
                      </div>
                      {result.isStabilized && <p role="status">已稳固</p>}
                    </>
                  )}
                  {(['again', 'hard', 'good', 'easy'] as const).map((value) => {
                    const labels = {
                      again: '重来',
                      hard: '吃力',
                      good: '良好',
                      easy: '轻松',
                    } as const;
                    return (
                      <button
                        type="button"
                        disabled={busy}
                        key={value}
                        aria-label={`${rating.objectId} ${labels[value]}`}
                        aria-pressed={selected.finalRating === value}
                        onClick={() => onChooseRating(rating, value)}
                      >
                        {labels[value]}
                      </button>
                    );
                  })}
                </article>
              );
            })}
            {session.stage === 'rating' ? (
              <button disabled={busy} onClick={onShowResults}>
                查看复习结果
              </button>
            ) : (
              <>
                <button disabled={busy} onClick={onUpdateRatings}>
                  更新本次评分
                </button>
                <button disabled={busy} onClick={onFinish}>
                  结束并保存
                </button>
              </>
            )}
            {session.stage === 'complete' && (
              <button disabled={busy} onClick={onNext}>
                下一题
              </button>
            )}
          </>
        )}
        <button disabled={busy} onClick={onDefer}>
          延期到明天
        </button>
        {session.stage !== 'complete' && (
          <button disabled={busy} onClick={onExit}>
            结束复习
          </button>
        )}
      </section>
    </BookPageJumpProvider>
  );
}
