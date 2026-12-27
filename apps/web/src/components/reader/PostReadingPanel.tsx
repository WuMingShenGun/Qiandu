import {
  postReadingSteps,
  type PostReadingMode,
  type QuoteAnchor,
  type ReadingMode,
} from '@qiandu/shared';
import { BookSynthesisPanel } from '../synthesis/BookSynthesisPanel.tsx';
import { AnswerComposer } from '../shared/AnswerComposer.tsx';
import { CitationBlock } from '../shared/CitationBlock.tsx';
import { ModelReasoningSelectors } from '../shared/ModelReasoningSelectors.tsx';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';
import { ChapterConsolidationCard } from './ChapterConsolidationCard.tsx';
import {
  CompanionAiCard,
  CompanionUserBubble,
} from './CompanionChatMessage.tsx';
import { PostReadingFreeRecall } from './PostReadingFreeRecall.tsx';
import {
  modeDescription,
  postClosingNotice,
  postLabels,
} from './post-reading-ui-state.ts';
import type { PostController } from './usePostReading.ts';
import { AiUnavailableInlineCard } from '../AiUnavailableInlineCard.tsx';

const primary =
  'rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-[var(--qiandu-contrast)] disabled:opacity-50';
const link = 'text-[var(--qiandu-accent)] hover:underline disabled:opacity-50';
const field =
  'min-w-0 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] p-2 text-sm';
const modes: PostReadingMode[] = ['full', 'fast'];
type PostReadingModelSelectorState = Pick<
  PostController,
  'choice' | 'models' | 'selector' | 'chooseModel' | 'chooseReasoning' | 'busy'
>;
export function PostReadingModelPicker({
  post,
}: {
  readonly post: PostReadingModelSelectorState;
}) {
  const { choice, models, selector, chooseModel, chooseReasoning, busy } = post;
  return (
    <ModelReasoningSelectors
      choice={choice}
      models={models}
      selector={selector}
      busy={busy}
      modelAriaLabel="读后模型"
      reasoningAriaLabel="推理强度"
      onChooseModel={chooseModel}
      onChooseReasoning={chooseReasoning}
    />
  );
}

export function PostReadingPanel({
  setupRequired,
  post,
  allowPaste,
  onJump,
  summaryOnly,
  bookId,
  readingMode,
  isOffline = false,
  isLastContentChapter = false,
}: {
  setupRequired: boolean;
  post: PostController;
  allowPaste: boolean;
  onJump: (anchor: QuoteAnchor) => void;
  summaryOnly: boolean;
  bookId?: string;
  readingMode?: ReadingMode;
  isOffline?: boolean;
  isLastContentChapter?: boolean;
}) {
  const { state, error, busy, step } = post;
  const problem = error && (
    <p role="status">
      {error}{' '}
      <button disabled={busy} className={link} onClick={post.reload}>
        重新载入
      </button>
    </p>
  );
  if (!state) return problem || <p>正在载入读后回顾…</p>;
  const {
    currentStep: current,
    mode,
    explain,
    apply,
    reclaim,
    consolidation,
  } = state;
  const closingText = postClosingNotice(state);
  const closingNotice = closingText && (
    <p role="status" className="rounded-lg bg-[var(--qiandu-wash)] p-3">
      {closingText}
    </p>
  );
  const synthesisEntry =
    bookId && readingMode === 'cognitive' && isLastContentChapter ? (
      <BookSynthesisPanel
        bookId={bookId}
        readingMode={readingMode}
        isOffline={isOffline}
      />
    ) : null;
  if (summaryOnly)
    return (
      <div className="space-y-4">
        <ChapterConsolidationCard summary={consolidation} onJump={onJump} />
        {synthesisEntry}
      </div>
    );
  if (current === 'consolidation')
    return (
      <div className="space-y-4">
        {closingNotice}
        <ChapterConsolidationCard summary={consolidation} onJump={onJump} />
        {synthesisEntry}
      </div>
    );
  if (current === 'select_mode' || !mode)
    return (
      <section className="space-y-3">
        <h3 className="font-serif text-base font-semibold">本章读后回顾</h3>
        {modes.map((option) => (
          <button
            key={option}
            disabled={busy}
            className="block w-full space-y-1 rounded-xl border border-[var(--qiandu-border)] p-4 text-left hover:bg-[var(--qiandu-tint)]"
            onClick={() => void post.mode(option)}
          >
            <strong className="block text-sm">
              {option === 'full' ? '完整版（4 步）' : '快速版（2 步）'}
            </strong>
            <span>{modeDescription(option)}</span>
          </button>
        ))}
        {problem}
      </section>
    );
  const steps: readonly string[] = postReadingSteps[mode];
  const pending = !!state.freeRecall.pendingVerdict;
  const needsModel = setupRequired && current !== 'reclaim' && !pending;
  const empty = current === 'reclaim' && reclaim.autoSkipped;
  const answerText =
    post.draft?.answerText ??
    (current === 'free_recall' ? '' : state[current].draftAnswerText);
  const implementationIntention =
    post.draft?.implementationIntention ?? apply.implementationIntention ?? '';
  const disabled = busy || (current !== 'reclaim' && post.aiDisabled);
  const start =
    (current === 'explain' && !explain.prompt) ||
    (current === 'apply' && !apply.scenario);
  const edit = (value: string, intention: string) =>
    post.edit(current, {
      answerText: value,
      ...(current === 'apply' && { implementationIntention: intention }),
    });
  async function answer() {
    if (!answerText.trim() || disabled) return;
    if (current === 'explain')
      await step({
        step: current,
        action: 'submit',
        answerText,
        round: explain.turns.length ? 2 : 1,
      });
    if (current === 'apply')
      await step({
        step: current,
        action: 'submit',
        answerText,
        implementationIntention,
      });
    if (current === 'reclaim')
      await step({ step: current, action: 'submit', answerText });
  }
  return (
    <section
      className="space-y-4 leading-relaxed [overflow-wrap:anywhere]"
      aria-label="读后回顾"
    >
      {closingNotice}
      <h3 className="font-serif text-base font-semibold">
        {steps.indexOf(current) + 1} / {steps.length} · {postLabels[current]}
      </h3>
      {current !== 'reclaim' && !pending && !post.gated && (
        <PostReadingModelPicker post={post} />
      )}
      {current === 'free_recall' && !needsModel && (
        <PostReadingFreeRecall
          post={post}
          allowPaste={allowPaste}
          onJump={onJump}
        />
      )}
      {current === 'explain' && (
        <>
          <p>向一位好奇的外行讲清楚这些概念。</p>
          {explain.targets.map((target) => (
            <p key={target.objectId}>· {target.statement}</p>
          ))}
          {explain.prompt && <SafeMarkdown>{explain.prompt}</SafeMarkdown>}
          {explain.turns.map((turn) => (
            <div className="space-y-3" key={turn.round}>
              <CompanionUserBubble label="我的讲解" content={turn.answerText} />
              <CompanionAiCard>
                <SafeMarkdown>{turn.feedback}</SafeMarkdown>
                {turn.followUpQuestion && (
                  <SafeMarkdown>{turn.followUpQuestion}</SafeMarkdown>
                )}
              </CompanionAiCard>
            </div>
          ))}
        </>
      )}
      {current === 'apply' && (
        <>
          {explain.summary && (
            <div className="rounded-lg bg-[var(--qiandu-wash)] p-3">
              <strong>讲解已结束 · 小结</strong>
              <SafeMarkdown>{explain.summary}</SafeMarkdown>
            </div>
          )}
          <p>围绕目标 · {apply.goal}</p>
          {apply.scenario && (
            <>
              <SafeMarkdown>{apply.scenario}</SafeMarkdown>
              <label className="block">
                行动意图（可选）
                <input
                  className={`${field} mt-1 w-full`}
                  disabled={busy}
                  placeholder="如果……，我就……"
                  value={implementationIntention}
                  onChange={(event) => edit(answerText, event.target.value)}
                />
              </label>
            </>
          )}
        </>
      )}
      {current === 'reclaim' && (
        <>
          {apply.feedback && (
            <div className="rounded-lg bg-[var(--qiandu-wash)] p-3">
              <strong>运用反馈</strong>
              <SafeMarkdown>{apply.feedback}</SafeMarkdown>
            </div>
          )}
          {empty ? (
            <p>本章没有留下读前直觉或猜想，可以直接查看沉淀。</p>
          ) : (
            <>
              {reclaim.stance && (
                <article className="space-y-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] p-3">
                  {reclaim.stance.stem && (
                    <SafeMarkdown>{reclaim.stance.stem}</SafeMarkdown>
                  )}
                  <p className="text-sm">
                    <strong>读前直觉 · {reclaim.stance.stanceKey}</strong>
                    {reclaim.stance.reason ? ` · ${reclaim.stance.reason}` : ''}
                  </p>
                </article>
              )}
              {reclaim.guesses.map((guess) => (
                <article key={guess.questionId} className="space-y-2">
                  <SafeMarkdown>{guess.stem}</SafeMarkdown>
                  <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3">
                    <div className="min-w-0 whitespace-pre-wrap">
                      <strong className="block">读前猜想</strong>
                      {guess.answerText}
                    </div>
                    <div>
                      <strong>本章证据</strong>
                      {guess.evidenceAnchors.map((anchor, index) => (
                        <CitationBlock
                          key={index}
                          anchor={anchor}
                          onJumpToAnchor={onJump}
                        />
                      ))}
                      {!guess.evidenceAnchors.length && (
                        <p>暂无可核验的引文。</p>
                      )}
                    </div>
                  </div>
                </article>
              ))}
              {!reclaim.guesses.length &&
                reclaim.questions.map((question) => (
                  <article
                    key={
                      'questionKey' in question
                        ? question.questionKey
                        : question.questionId
                    }
                    className="space-y-1 text-sm"
                  >
                    <SafeMarkdown>{question.stem}</SafeMarkdown>
                  </article>
                ))}
              <p>哪些想法可以保留？哪些需要修正？还想补充什么？</p>
            </>
          )}
        </>
      )}
      {needsModel ? (
        <AiUnavailableInlineCard />
      ) : start && (current === 'explain' || current === 'apply') ? (
        <button
          className={primary}
          disabled={disabled}
          onClick={() => void step({ step: current, action: 'start' })}
        >
          {current === 'explain' ? '开始讲解' : '生成运用情境'}
        </button>
      ) : (
        current !== 'free_recall' &&
        !empty && (
          <AnswerComposer
            label={postLabels[current]}
            value={answerText}
            allowPaste={allowPaste}
            disabled={busy}
            onChange={(value) => edit(value, implementationIntention)}
            onSubmit={answer}
            footer={
              <button
                className={primary}
                disabled={disabled || !answerText.trim()}
              >
                {current === 'explain' ? '提交讲解' : '保存并继续'}
              </button>
            }
          />
        )
      )}
      {current === 'explain' && explain.turns.length > 0 && (
        <button
          className={link}
          disabled={busy}
          onClick={() => void step({ step: current, action: 'finish' })}
        >
          结束讲解
        </button>
      )}
      {!pending && (
        <button
          className={empty ? primary : `${link} block`}
          disabled={busy}
          onClick={() => void step({ step: current, action: 'skip' })}
        >
          {empty ? '查看本章沉淀' : '跳过这一步'}
        </button>
      )}
      {busy && <p role="status">正在处理…</p>}
      {problem}
    </section>
  );
}
