import type { QuoteAnchor } from '@qiandu/shared';
import { postReadingClient } from '../../lib/post-reading-client.ts';
import { AnswerComposer } from '../shared/AnswerComposer.tsx';
import { CheckpointVerdictConfirm } from './CheckpointVerdictConfirm.tsx';
import type { PostController } from './usePostReading.ts';

export function PostReadingFreeRecall({
  post,
  allowPaste,
  onJump,
}: {
  post: PostController;
  allowPaste: boolean;
  onJump: (anchor: QuoteAnchor) => void;
}) {
  const { bookId, chapterId, freeRecall, consolidation } = post.state!;
  const { pendingVerdict: verdict } = freeRecall;
  const answerText = post.draft?.answerText ?? freeRecall.draftAnswerText;
  if (verdict) {
    const sections = ['记住了', '遗漏或不完整', '理解偏差'] as const;
    return (
      <div className="space-y-4">
        {verdict.recallMode === 'skeleton' && (
          <p className="text-xs text-[var(--qiandu-muted)]">
            读中已确认的 {verdict.exemptObjectIds.length} 个点本次不重考
          </p>
        )}
        <p className="whitespace-pre-wrap text-[var(--qiandu-muted)]">
          我的回忆 · {answerText}
        </p>
        {sections.map((title) => {
          const points = verdict.pointJudgments.filter((point) => {
            const misconception = verdict.misconceptionObjectIds.includes(
              point.objectId,
            );
            if (title === '理解偏差') return misconception;
            return (
              !misconception &&
              (point.verdict === 'hit') === (title === '记住了')
            );
          });
          return (
            <section key={title}>
              <h4 className="font-semibold">
                {title} · {points.length}
              </h4>
              {points.map((point) => (
                <p key={point.objectId}>{point.statement}</p>
              ))}
            </section>
          );
        })}
        <CheckpointVerdictConfirm
          key={verdict.eventId}
          bookId={bookId}
          questionId={chapterId}
          verdict={verdict}
          busy={post.busy}
          onJump={onJump}
          previewAdjustments={postReadingClient.preview}
          onConfirm={(adjustments) =>
            void post.confirm(verdict.eventId, adjustments)
          }
        />
      </div>
    );
  }
  if (
    !consolidation.objects.some(
      (object) => !object.isOrphaned && object.status !== 'disabled',
    )
  )
    return <p>没有需要判定的知识点，可以跳过。</p>;
  const { plan } = freeRecall;
  const coveragePercent = Math.round(plan.checkpointCoverage * 100);
  return (
    <>
      <p className="text-xs text-[var(--qiandu-muted)]">
        读中已确认 {coveragePercent}%
      </p>
      {plan.mode === 'skeleton' ? (
        <>
          <p>用 2–3 句话串讲本章几个论点之间的推进关系。</p>
          {plan.remediationTargets.length > 0 && (
            <section
              className="space-y-1.5 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-sm"
              aria-label="读中没抓牢的点"
            >
              <p className="text-xs text-[var(--qiandu-muted)]">
                读中没抓牢的点（这些点会单独判）
              </p>
              <ul className="space-y-1">
                {plan.remediationTargets.map((target) => (
                  <li key={target.objectId}>· {target.statement}</li>
                ))}
              </ul>
            </section>
          )}
        </>
      ) : (
        <p>先合上书。用自己的话写下本章的主张、依据和它们之间的联系。</p>
      )}
      <AnswerComposer
        label="自由回忆"
        allowPaste={allowPaste}
        disabled={post.busy}
        value={answerText}
        onChange={(value) => post.edit('free_recall', { answerText: value })}
        onSubmit={async () => {
          if (answerText.trim() && !post.aiDisabled)
            await post.submit(answerText);
        }}
        footer={
          <button
            className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-[var(--qiandu-contrast)] disabled:opacity-50"
            disabled={!answerText.trim() || post.aiDisabled}
          >
            提交回忆
          </button>
        }
      />
    </>
  );
}
