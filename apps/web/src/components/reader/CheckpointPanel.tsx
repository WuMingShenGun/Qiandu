import { useRef } from 'react';
import type {
  CheckpointHint,
  CheckpointItemView,
  QuoteAnchor,
} from '@qiandu/shared';
import { ModelReasoningSelectors } from '../shared/ModelReasoningSelectors.tsx';
import { AnswerComposer } from '../shared/AnswerComposer.tsx';
import { CitationBlock } from '../shared/CitationBlock.tsx';
import { SafeMarkdown } from '../shared/SafeMarkdown.tsx';
import { ThoughtBlock } from '../shared/ThoughtBlock.tsx';
import { checkpointPhase } from './checkpoint-ui-state.ts';
import {
  CheckpointVerdictConfirm,
  FinalCheckpointSummary,
} from './CheckpointVerdictConfirm.tsx';
import { CheckpointComposer } from './CheckpointComposer.tsx';
import { CheckpointConsequenceControls } from './CheckpointConsequenceControls.tsx';
import { CheckpointThreadBar } from './CheckpointThreadBar.tsx';
import { CheckpointThreadMessages } from './CheckpointThreadMessages.tsx';
import {
  threadDraftKey,
  type ChapterCheckpoints,
} from './useChapterCheckpoints.ts';

const nextHint = {
  none: '方向提示',
  direction: '关键词提示',
  keywords: '半答案（封顶吃力）',
  half_answer: '全答案（不计状态）',
  full_answer: null,
};
const link = 'text-[var(--qiandu-accent)] hover:underline disabled:opacity-50';
type Jump = (anchor: QuoteAnchor, firstLine?: boolean) => void;
type CheckpointPanelController = Pick<
  ChapterCheckpoints,
  | 'bookId'
  | 'items'
  | 'models'
  | 'choice'
  | 'selector'
  | 'chooseModel'
  | 'chooseReasoning'
  | 'run'
  | 'edit'
  | 'errors'
  | 'busy'
  | 'drafts'
> & {
  readonly streaming?: ChapterCheckpoints['streaming'];
  readonly cancelSubmit?: () => void;
  readonly activeThreadId?: ChapterCheckpoints['activeThreadId'];
  readonly selectThread?: ChapterCheckpoints['selectThread'];
  readonly createThread?: ChapterCheckpoints['createThread'];
  readonly deleteThread?: ChapterCheckpoints['deleteThread'];
  readonly backtrackThread?: ChapterCheckpoints['backtrackThread'];
  readonly focusRequest?: ChapterCheckpoints['focusRequest'];
};

function Hint({ hint, onJump }: { hint: CheckpointHint; onJump: Jump }) {
  return (
    <div className="space-y-2 border-t border-[var(--qiandu-border)] pt-2">
      <SafeMarkdown>{hint.text}</SafeMarkdown>
      {hint.evidenceAnchors.map((anchor, index) => (
        <CitationBlock key={index} anchor={anchor} onJumpToAnchor={onJump} />
      ))}
    </div>
  );
}

export function CheckpointPanel({
  controller,
  item,
  allowPaste,
  onJump,
  onClose,
}: {
  controller: CheckpointPanelController;
  item: CheckpointItemView;
  allowPaste: boolean;
  onJump: Jump;
  onClose: () => void;
}) {
  const {
    items,
    selector,
    models,
    choice,
    chooseModel,
    chooseReasoning,
    run,
    errors,
    streaming,
  } = controller;
  const { questionId, startAnchor, pendingVerdict, rescueExplanation } = item;
  const threads = item.threads ?? [];
  const threadMode = threads.length > 0;
  const activeThreadId = threadMode
    ? (controller.activeThreadId?.(item) ??
      threads.find((thread) => thread.id === item.activeThreadId)?.id ??
      threads[0]!.id)
    : null;
  const activeThread = activeThreadId
    ? (threads.find((thread) => thread.id === activeThreadId) ?? null)
    : null;
  const activePending = activeThread?.pendingVerdict ?? null;
  const threadConfirmedSummary =
    activeThread?.confirmedSummary ??
    (activeThread?.isConfirmed ? item.confirmedSummary : null);
  const hasThreadVerdict =
    !!activeThread &&
    (!!activeThread.pendingVerdict ||
      !!activeThread.confirmedSummary ||
      activeThread.isConfirmed ||
      activeThread.messages.some(
        (message) =>
          message.role === 'assistant' && message.intent === 'grade_feedback',
      ));
  const draftAnswerText =
    controller.drafts?.[questionId] ?? item.draftAnswerText;
  const threadDraft =
    controller.drafts?.[threadDraftKey(questionId, activeThreadId)] ?? '';
  const phase = checkpointPhase(item);
  const busy = !!controller.busy;
  const issue = errors?.[questionId];
  const modelSelect = useRef<HTMLSelectElement>(null);
  const unavailable = selector.unavailable;
  const hintLabel = nextHint[item.hintLevel];
  const number = items.indexOf(item) + 1;
  const label = `簇 ${number} · 检查点`;
  const aiDisabled = busy || unavailable;
  const streamingHere =
    streaming?.questionId === questionId &&
    (streaming.threadId ?? null) === activeThreadId;
  const claim = item.clusterClaim?.trim();
  const chooseConsequence = async (action: 'later' | 'skip') => {
    const saved = await run(item, action);
    if (saved && action === 'later') onClose();
  };
  const showClaim =
    !!claim &&
    (phase === 'pending' || phase === 'answered' || phase === 'rescued');
  const showThreadBar =
    phase !== 'unavailable' && phase !== 'rescued' && phase !== 'skipped';
  const renderThread =
    threadMode &&
    !!activeThread &&
    phase !== 'unavailable' &&
    phase !== 'rescued' &&
    phase !== 'skipped';
  const practiceNotice = !!activePending && !!item.confirmedSummary;
  const showAnswerControls =
    !item.confirmedSummary && phase === 'answer' && !hasThreadVerdict;
  const focusSignal =
    controller.focusRequest?.questionId === questionId
      ? controller.focusRequest.nonce
      : undefined;
  const streamingBlock = streamingHere ? (
    <div className="space-y-2" data-checkpoint-streaming="">
      <ThoughtBlock thought={streaming.thought} streaming />
      {streaming.feedback && <SafeMarkdown>{streaming.feedback}</SafeMarkdown>}
      <p
        role="status"
        className="animate-pulse text-xs text-[var(--qiandu-muted)]"
      >
        {streaming.status || '正在生成…'}
      </p>
      <button
        type="button"
        className={link}
        onClick={() => controller.cancelSubmit?.()}
      >
        停止生成
      </button>
    </div>
  ) : null;
  return (
    <section
      className="space-y-3 leading-relaxed [overflow-wrap:anywhere]"
      aria-label={label}
    >
      <header className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--qiandu-muted)]">
          {startAnchor ? (
            <button
              type="button"
              data-checkpoint-start-jump="true"
              title="跳转至对应部分起点并高亮首行"
              className={link}
              onClick={() => onJump(startAnchor, true)}
            >
              跳转至对应部分起点 ↗
            </button>
          ) : (
            label
          )}
          <span>覆盖 {item.coverageObjects.length} 个知识点</span>
        </div>
      </header>
      <div data-checkpoint-stem="" className="min-w-0">
        <SafeMarkdown className="text-base font-semibold">
          {item.stem}
        </SafeMarkdown>
      </div>
      {showThreadBar && (
        <CheckpointThreadBar
          item={item}
          activeThreadId={activeThreadId}
          busy={busy}
          allowSelect={!busy || streamingHere}
          onSelect={(threadId) => controller.selectThread?.(item, threadId)}
          onCreate={() => void controller.createThread?.(item)}
          onDelete={(threadId) =>
            void controller.deleteThread?.(item, threadId)
          }
        />
      )}
      {phase === 'unavailable' && (
        <p>本簇内容已变更或没有可用的知识点，暂时无法作答。</p>
      )}
      {phase === 'skipped' && <p>已跳过 · 未写入掌握状态</p>}
      {phase === 'rescued' && (
        <>
          <h4 className="font-semibold text-[var(--qiandu-sage)]">已救援</h4>
          {rescueExplanation && (
            <Hint hint={rescueExplanation} onJump={onJump} />
          )}
          <p>
            本次已直接讲解，不写入掌握状态；读完本章可在读后自由回忆中重新检验
          </p>
        </>
      )}
      {renderThread && activeThread && (
        <>
          <CheckpointThreadMessages
            thread={activeThread}
            busy={busy}
            onJump={onJump}
            onBacktrack={(messageId) =>
              void controller.backtrackThread?.(
                item,
                activeThread.id,
                messageId,
              )
            }
          />
          {activeThread.isConfirmed && threadConfirmedSummary && (
            <FinalCheckpointSummary
              item={item}
              summary={threadConfirmedSummary}
              showThought={false}
            />
          )}
          {activePending && (
            <>
              {practiceNotice && (
                <p
                  data-checkpoint-practice-notice=""
                  className="rounded-lg bg-[var(--qiandu-wash)] px-3 py-2 text-xs text-[var(--qiandu-muted)]"
                >
                  当前仅为练习结果（未改动复习计划）
                </p>
              )}
              <CheckpointVerdictConfirm
                key={activePending.eventId}
                bookId={controller.bookId}
                questionId={questionId}
                verdict={activePending}
                busy={busy}
                onJump={onJump}
                onConfirm={(changes) => void run(item, 'confirm', changes)}
                confirmLabel={practiceNotice ? '用本次结果更新判定' : '就这样'}
                showNarrative={false}
              />
            </>
          )}
          {streamingBlock}
          <ModelReasoningSelectors
            choice={choice}
            models={models}
            selector={selector}
            busy={busy}
            modelAriaLabel="判定模型"
            reasoningAriaLabel="推理强度"
            modelSelectRef={modelSelect}
            onChooseModel={chooseModel}
            onChooseReasoning={chooseReasoning}
          />
          {unavailable && <p>所选模型不可用，请手动更换。</p>}
          {hasThreadVerdict ? (
            <CheckpointComposer
              mode="verdict"
              label="继续追问"
              value={threadDraft}
              allowPaste={allowPaste}
              busy={busy}
              submitDisabled={aiDisabled || !threadDraft.trim()}
              onChange={(value) => controller.edit(questionId, value)}
              onSubmit={async () => {
                if (!aiDisabled && threadDraft.trim())
                  await run(item, 'followup');
              }}
              onRegrade={() => {
                if (!aiDisabled && threadDraft.trim())
                  void run(item, 'regrade');
              }}
              focusSignal={focusSignal}
            />
          ) : (
            <>
              {showAnswerControls &&
                item.hintsReceived.map((hint) => (
                  <Hint key={hint.level} hint={hint} onJump={onJump} />
                ))}
              <CheckpointComposer
                mode="answer"
                label="检查点回答"
                value={threadDraft}
                allowPaste={allowPaste}
                busy={busy}
                submitDisabled={aiDisabled || !threadDraft.trim()}
                onChange={(value) => controller.edit(questionId, value)}
                onSubmit={async () => {
                  if (!aiDisabled && threadDraft.trim())
                    await run(item, 'submit');
                }}
                focusSignal={focusSignal}
                hintFooter={
                  showAnswerControls && hintLabel ? (
                    <button
                      type="button"
                      className={link}
                      disabled={aiDisabled}
                      onClick={() => void run(item, 'hint')}
                    >
                      {hintLabel}
                    </button>
                  ) : undefined
                }
              />
              {showAnswerControls && (
                <>
                  <button
                    type="button"
                    className={link}
                    disabled={aiDisabled}
                    onClick={() => void run(item, 'rescue')}
                  >
                    直接给我讲清楚
                  </button>
                  <CheckpointConsequenceControls
                    busy={busy}
                    onChoose={(action) => void chooseConsequence(action)}
                  />
                </>
              )}
            </>
          )}
        </>
      )}
      {!renderThread && phase === 'answered' && (
        <FinalCheckpointSummary item={item} />
      )}
      {!renderThread && phase === 'pending' && pendingVerdict && (
        <>
          <p className="whitespace-pre-wrap text-[var(--qiandu-muted)]">
            我的回答 · {draftAnswerText}
          </p>
          <CheckpointVerdictConfirm
            key={pendingVerdict.eventId}
            bookId={controller.bookId}
            questionId={questionId}
            verdict={pendingVerdict}
            busy={busy}
            onJump={onJump}
            onConfirm={(changes) => void run(item, 'confirm', changes)}
          />
        </>
      )}
      {!renderThread && phase === 'answer' && (
        <>
          <ModelReasoningSelectors
            choice={choice}
            models={models}
            selector={selector}
            busy={busy}
            modelAriaLabel="判定模型"
            reasoningAriaLabel="推理强度"
            modelSelectRef={modelSelect}
            onChooseModel={chooseModel}
            onChooseReasoning={chooseReasoning}
          />
          {unavailable && <p>所选模型不可用，请手动更换。</p>}
          {item.hintsReceived.map((hint) => (
            <Hint key={hint.level} hint={hint} onJump={onJump} />
          ))}
          <AnswerComposer
            label="检查点回答"
            allowPaste={allowPaste}
            disabled={busy}
            value={draftAnswerText}
            onChange={(value) => controller.edit(questionId, value)}
            onSubmit={async () => {
              if (!aiDisabled && draftAnswerText.trim())
                await run(item, 'submit');
            }}
            footer={
              <div className="flex flex-wrap items-center justify-between gap-2">
                {hintLabel && (
                  <button
                    type="button"
                    className={link}
                    disabled={aiDisabled}
                    onClick={() => void run(item, 'hint')}
                  >
                    {hintLabel}
                  </button>
                )}
                <button
                  type="submit"
                  disabled={aiDisabled || !draftAnswerText.trim()}
                  className="rounded-lg bg-[var(--qiandu-accent)] px-4 py-2 text-[var(--qiandu-contrast)] disabled:opacity-50"
                >
                  提交回答
                </button>
              </div>
            }
          />
          {streamingBlock}
          <button
            type="button"
            className={link}
            disabled={aiDisabled}
            onClick={() => void run(item, 'rescue')}
          >
            直接给我讲清楚
          </button>
          <CheckpointConsequenceControls
            busy={busy}
            onChoose={(action) => void chooseConsequence(action)}
          />
        </>
      )}
      {showClaim && (
        <aside
          data-cluster-claim=""
          aria-label="本簇核心主张"
          className="min-w-0 space-y-1 rounded-lg bg-[var(--qiandu-wash)] px-3 py-2"
        >
          <p className="text-xs font-medium text-[var(--qiandu-muted)]">
            本簇核心主张
          </p>
          <p className="text-sm text-[var(--qiandu-ink)]">{claim}</p>
        </aside>
      )}
      {controller.busy === questionId && !streamingHere && (
        <p role="status">正在处理…</p>
      )}
      {issue && (
        <div
          role="status"
          className="space-y-1 rounded-lg bg-[var(--qiandu-warn-bg)] p-2 text-[var(--qiandu-warn-text)]"
        >
          <p>{issue.message}</p>
          {issue.switchModel && (
            <button
              type="button"
              className={link}
              onClick={() => modelSelect.current?.focus()}
            >
              换一个模型
            </button>
          )}
        </div>
      )}
    </section>
  );
}
