import {
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Sparkles,
  BookmarkPlus,
} from 'lucide-react';
import type { BookSynthesisRecord } from '@qiandu/shared';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';
import { ThoughtBlock } from '../shared/ThoughtBlock.tsx';

export type SynthesisStep = 'bridge' | 'tension' | 'complete';

const verdictLabel: Record<string, string> = {
  strong: '洞见充分',
  partial: '部分切中',
  missed: '尚待深化',
};

interface SynthesisStepContentProps {
  readonly synthesis: BookSynthesisRecord;
  readonly step: SynthesisStep;
  readonly bridgeAttempt: string;
  readonly tensionAnswers: Record<string, string>;
  readonly revealBlindBoxes: boolean;
  readonly streamingFeedback: string;
  readonly streamingThought: string;
  readonly statusMessage: string | null;
  readonly busy: boolean;
  readonly noteTitle: string;
  readonly noteBody: string;
  readonly onChangeBridgeAttempt: (value: string) => void;
  readonly onChangeTensionAnswer: (questionKey: string, value: string) => void;
  readonly onToggleReveal: () => void;
  readonly onGoStep: (step: SynthesisStep) => void;
  readonly onSubmitGrade: () => void;
  readonly onChangeNoteTitle: (value: string) => void;
  readonly onChangeNoteBody: (value: string) => void;
  readonly onComplete: () => void;
}

export function SynthesisStepContent({
  synthesis,
  step,
  bridgeAttempt,
  tensionAnswers,
  revealBlindBoxes,
  streamingFeedback,
  streamingThought,
  statusMessage,
  busy,
  noteTitle,
  noteBody,
  onChangeBridgeAttempt,
  onChangeTensionAnswer,
  onToggleReveal,
  onGoStep,
  onSubmitGrade,
  onChangeNoteTitle,
  onChangeNoteBody,
  onComplete,
}: SynthesisStepContentProps) {
  const feedbackText = streamingFeedback || synthesis.bridgeFeedbackMd || '';
  const thoughtText = streamingThought || synthesis.bridgeThought || null;
  const hasGrade = Boolean(
    synthesis.bridgeFeedbackMd || synthesis.bridgePass !== null,
  );
  const canRevealBlindBoxes = Boolean(
    revealBlindBoxes ||
    hasGrade ||
    bridgeAttempt.trim() ||
    synthesis.bridgeAttemptText?.trim(),
  );

  if (step === 'bridge') {
    return (
      <div className="space-y-3" data-synthesis-step="bridge">
        <p className="text-xs leading-relaxed text-[var(--qiandu-muted)]">
          {synthesis.overviewPremise}
        </p>
        <ol className="space-y-2">
          {synthesis.skeletonNodes.map((node, index) => (
            <li
              key={node.nodeKey}
              className="rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-[var(--qiandu-ink)]">
                  {index + 1}. {node.chapterTitle || '主线节点'}
                </span>
                {node.isBlindBox && (
                  <span className="rounded bg-[var(--qiandu-tint)] px-1.5 py-0.5 text-2xs font-medium text-[var(--qiandu-accent)]">
                    ? 逻辑转折盲盒
                  </span>
                )}
              </div>
              <p className="mt-1.5 leading-relaxed text-[var(--qiandu-ink)]">
                {node.visibleSummary}
              </p>
              {node.isBlindBox &&
                revealBlindBoxes &&
                node.hiddenBridgeAnswer && (
                  <p className="mt-2 rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2 leading-relaxed text-[var(--qiandu-muted)]">
                    原书转折参照：{node.hiddenBridgeAnswer}
                  </p>
                )}
            </li>
          ))}
        </ol>

        <div className="space-y-1.5">
          <label className="block text-xs font-medium text-[var(--qiandu-ink)]">
            用一段话补全转折并串讲全貌
            <textarea
              className="mt-1 min-h-24 w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2.5 text-xs leading-relaxed focus:border-[var(--qiandu-accent)] focus:outline-none"
              placeholder="试着用自己的话把上面的转折连成一条完整的论证主线…"
              disabled={busy}
              value={bridgeAttempt}
              onChange={(event) => onChangeBridgeAttempt(event.target.value)}
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy || !bridgeAttempt.trim()}
              onClick={() => onGoStep('tension')}
              className="rounded-lg bg-[var(--qiandu-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
            >
              下一步：跨章张力大题
            </button>
            <button
              type="button"
              disabled={!canRevealBlindBoxes}
              title={
                canRevealBlindBoxes
                  ? undefined
                  : '请先填写转折串讲后再揭晓原书参照'
              }
              onClick={onToggleReveal}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--qiandu-border)] px-3 py-1.5 text-xs text-[var(--qiandu-muted)] hover:text-[var(--qiandu-ink)] disabled:opacity-50"
            >
              {revealBlindBoxes ? (
                <>
                  <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                  收起原书转折
                </>
              ) : (
                <>
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                  揭晓原书转折参照
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (step === 'tension') {
    return (
      <div className="space-y-3" data-synthesis-step="tension">
        {synthesis.tensionQuestions.map((question, index) => (
          <div
            key={question.questionKey}
            className="space-y-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-[var(--qiandu-ink)]">
                张力问题 {index + 1}
              </strong>
              {question.verdict && (
                <span className="rounded bg-[var(--qiandu-tint)] px-1.5 py-0.5 text-2xs font-medium text-[var(--qiandu-accent)]">
                  {verdictLabel[question.verdict] ?? question.verdict}
                </span>
              )}
            </div>
            <p className="leading-relaxed text-[var(--qiandu-ink)]">
              {question.prompt}
            </p>
            <textarea
              className="min-h-20 w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2 text-xs leading-relaxed focus:border-[var(--qiandu-accent)] focus:outline-none"
              placeholder="结合多章观点写下你的权衡与综合判断…"
              disabled={busy}
              value={tensionAnswers[question.questionKey] ?? ''}
              onChange={(event) =>
                onChangeTensionAnswer(question.questionKey, event.target.value)
              }
            />
          </div>
        ))}

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || !bridgeAttempt.trim()}
            onClick={onSubmitGrade}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
          >
            {busy ? (
              <Loader2
                className="h-3.5 w-3.5 animate-spin"
                aria-hidden="true"
              />
            ) : (
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            提交并获取深度点评
          </button>
          {hasGrade && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onGoStep('complete')}
              className="rounded-lg border border-[var(--qiandu-border)] px-3 py-1.5 text-xs font-medium text-[var(--qiandu-ink)] hover:bg-[var(--qiandu-wash)]"
            >
              下一步：沉淀收官笔记
            </button>
          )}
        </div>

        {statusMessage && (
          <p role="status" className="text-xs text-[var(--qiandu-muted)]">
            {statusMessage}
          </p>
        )}

        {(thoughtText || feedbackText) && (
          <div className="space-y-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-3 text-xs">
            <ThoughtBlock thought={thoughtText} subtle />
            {feedbackText && <SafeMarkdown>{feedbackText}</SafeMarkdown>}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3" data-synthesis-step="complete">
      {synthesis.status === 'completed' ? (
        <div className="flex items-start gap-2 rounded-lg border border-[var(--qiandu-sage)]/40 bg-[var(--qiandu-wash)] p-3 text-xs text-[var(--qiandu-ink)]">
          <CheckCircle2
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--qiandu-sage)]"
            aria-hidden="true"
          />
          <div>
            <p className="font-medium">已存入本书收获清单与全书笔记</p>
            <p className="mt-1 text-[var(--qiandu-muted)]">
              可以在下方「我的本书收获清单」中随时回看这次统合沉淀。
            </p>
          </div>
        </div>
      ) : (
        <>
          <label className="block text-xs font-medium text-[var(--qiandu-ink)]">
            统合标题
            <input
              className="mt-1 w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] px-2.5 py-1.5 text-xs focus:border-[var(--qiandu-accent)] focus:outline-none"
              disabled={busy}
              value={noteTitle}
              onChange={(event) => onChangeNoteTitle(event.target.value)}
            />
          </label>
          <label className="block text-xs font-medium text-[var(--qiandu-ink)]">
            统合总结（将存为全书笔记并汇入我的本书收获清单）
            <textarea
              className="mt-1 min-h-24 w-full rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2.5 text-xs leading-relaxed focus:border-[var(--qiandu-accent)] focus:outline-none"
              disabled={busy}
              value={noteBody}
              onChange={(event) => onChangeNoteBody(event.target.value)}
            />
          </label>
          <button
            type="button"
            disabled={busy || !noteBody.trim()}
            onClick={onComplete}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--qiandu-accent)] px-3.5 py-1.5 text-xs font-medium text-[var(--qiandu-contrast)] disabled:opacity-50"
          >
            <BookmarkPlus className="h-3.5 w-3.5" aria-hidden="true" />
            一键存入收获清单与全书笔记
          </button>
        </>
      )}
    </div>
  );
}
