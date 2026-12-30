import {
  CheckCircle2,
  Circle,
  CircleDot,
  Clock3,
  LifeBuoy,
  ListChecks,
  SkipForward,
} from 'lucide-react';
import { useState } from 'react';
import type {
  BookChapterSummary,
  CheckpointItemView,
  QuoteAnchor,
  ReadingMode,
} from '@qiandu/shared';
import {
  AiUnavailableInlineCard,
  needsModelSetup,
} from '../AiUnavailableInlineCard.tsx';
import { TermHint } from '../shared/TermHint.tsx';
import { PostReadingPanel } from './PostReadingPanel.tsx';
import type { PostController } from './usePostReading.ts';
import { CheckpointPanel } from './CheckpointPanel.tsx';
import { PreReadingPanel } from './PreReadingPanel.tsx';
import {
  checkpointPhase,
  companionViewState,
  reasonText,
} from './checkpoint-ui-state.ts';
import type { ChapterCheckpoints } from './useChapterCheckpoints.ts';
import type { useCompanionLearning } from './useCognitiveSession.ts';
import type { ActiveReadingBeat } from './companion/active-beat.ts';
import { CompanionDialoguePanel } from './companion/CompanionDialoguePanel.tsx';
import { companionPillClass as pill } from './companion/companion-pill.ts';
const statusIcons = {
  待办: Circle,
  稍后: Clock3,
  就绪: CircleDot,
  待确认: ListChecks,
  已作答: CheckCircle2,
  已跳过: SkipForward,
  已看讲解: LifeBuoy,
  暂不可用: Circle,
};

function status(
  item: CheckpointItemView,
  controller: ChapterCheckpoints,
): keyof typeof statusIcons {
  switch (checkpointPhase(item)) {
    case 'answered':
      return '已作答';
    case 'rescued':
      return '已看讲解';
    case 'skipped':
      return '已跳过';
    case 'pending':
      return '待确认';
    case 'unavailable':
      return '暂不可用';
    case 'answer':
      if (controller.ready === item) return '就绪';
      return controller.deferred?.includes(item.questionId) ||
        item.status === 'previewing'
        ? '稍后'
        : '待办';
  }
}

export function CompanionTabPanel({
  learning,
  controller,
  post,
  onJump,
  onClose,
  readingMode,
  isOffline,
  isLastContentChapter,
  companionMode,
  onCompanionModeChange,
  onActiveBeatChange,
  chapters,
  viewportChapterId,
  currentPhysicalPage,
  onJumpToPage,
  onJumpToAnchor,
}: {
  learning: ReturnType<typeof useCompanionLearning>;
  controller: ChapterCheckpoints;
  post: PostController;
  onJump: (anchor: QuoteAnchor, firstLine?: boolean) => void;
  onClose: () => void;
  readingMode?: ReadingMode;
  isOffline?: boolean;
  isLastContentChapter?: boolean;
  companionMode?: 'legacy' | 'dialogue';
  onActiveBeatChange?: (beat: ActiveReadingBeat | null) => void;
  onCompanionModeChange?: (mode: 'legacy' | 'dialogue') => void;
  chapters?: readonly BookChapterSummary[];
  viewportChapterId?: string | null;
  currentPhysicalPage?: number;
  onJumpToPage?: (physicalPage: number) => void;
  onJumpToAnchor?: (anchor: QuoteAnchor, firstLine?: boolean) => void;
}) {
  const [internalMode, setInternalMode] = useState<'legacy' | 'dialogue'>(
    'legacy',
  );
  const mode = companionMode ?? internalMode;
  const setMode = onCompanionModeChange ?? setInternalMode;
  const { loading, failure, reason } = controller;
  const inDialogue = mode === 'dialogue';
  if (!inDialogue && !learning.chapter) return <p>当前页面不在章节范围内。</p>;
  const chapterId = learning.chapter?.id ?? null;
  const showingPost =
    chapterId !== null && controller.postView?.chapterId === chapterId;
  if (!inDialogue && loading && !showingPost)
    return <p role="status">正在载入伴读…</p>;
  if (!inDialogue && failure && !showingPost)
    return (
      <p role="status">
        {failure}{' '}
        <button type="button" className="underline" onClick={controller.retry}>
          重新载入
        </button>
      </p>
    );
  const quiet = needsModelSetup(reason) ? (
    <AiUnavailableInlineCard />
  ) : (
    reason && (
      <section className="space-y-2 rounded-xl bg-[var(--qiandu-wash)] p-4 leading-relaxed">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-serif text-base">安静阅读</h3>
          <code className="rounded-full border border-[var(--qiandu-border)] px-2 py-0.5 text-xs text-[var(--qiandu-muted)]">
            {reason}
          </code>
        </div>
        <p>{reasonText[reason]}，仍可阅读原文和记录笔记。</p>
      </section>
    )
  );
  return (
    <div data-companion-mode={mode} className="contents">
      <div
        data-companion-mode-bar="true"
        className="flex items-center justify-end gap-1.5 pb-1 text-xs"
      >
        <span className="mr-auto text-[var(--qiandu-muted)]">伴读视图</span>
        <button
          type="button"
          data-companion-mode-switch="legacy"
          aria-pressed={mode === 'legacy'}
          className={pill}
          onClick={() => setMode('legacy')}
        >
          经典表单
        </button>
        <button
          type="button"
          data-companion-mode-switch="dialogue"
          aria-pressed={mode === 'dialogue'}
          className={pill}
          onClick={() => setMode('dialogue')}
        >
          对话流
        </button>
      </div>
      {mode === 'dialogue' ? (
        <CompanionDialoguePanel
          bookId={controller.bookId}
          chapters={chapters ?? []}
          viewportChapterId={viewportChapterId ?? chapterId}
          currentPhysicalPage={currentPhysicalPage ?? 1}
          readingMode={readingMode}
          isOffline={isOffline}
          onJumpToAnchor={onJumpToAnchor ?? onJump}
          onJumpToPage={onJumpToPage}
          onActiveBeatChange={onActiveBeatChange}
        />
      ) : (
        <Stages
          key={`${controller.bookId}:${chapterId ?? ''}`}
          quiet={quiet}
          chapterId={chapterId ?? ''}
          learning={learning}
          controller={controller}
          post={post}
          onJump={onJump}
          onClose={onClose}
          readingMode={readingMode}
          isOffline={isOffline}
          isLastContentChapter={isLastContentChapter}
        />
      )}
    </div>
  );
}

function Stages({
  quiet,
  chapterId,
  learning,
  controller,
  post,
  onJump,
  onClose,
  readingMode,
  isOffline,
  isLastContentChapter,
}: Parameters<typeof CompanionTabPanel>[0] & {
  chapterId: string;
  quiet: React.ReactNode;
}) {
  const { selected, items, select, postView, setPostView } = controller;
  const { showingPost, summaryOnly } = companionViewState({
    chapterId,
    selected: !!selected,
    postView,
    sessionChapterId: learning.session?.chapterId,
    sessionStage: learning.session?.stage,
    hasPostMode: !!post.state?.mode,
  });
  const setupRequired = needsModelSetup(controller.reason);
  const summary = post.state?.consolidation;
  const evaluated = summary?.objects.some((object) => object.lastVerdict);
  const hasConsolidation = !!(summary?.completedMode || evaluated);
  const effectiveSummaryOnly = summaryOnly && hasConsolidation;
  function showPost(summary: boolean) {
    select(null, { persist: false });
    setPostView({
      chapterId,
      stage: summary ? 'consolidation' : 'post_reading',
    });
  }
  return (
    <>
      {(!showingPost || !setupRequired) && quiet}
      <nav
        aria-label="本章伴读阶段"
        className="sticky -top-3 z-10 -mx-1 flex flex-wrap gap-1.5 bg-[var(--qiandu-surface)] px-1 py-2"
      >
        {!quiet && (
          <button
            type="button"
            className={pill}
            aria-pressed={!selected && !showingPost}
            onClick={() => select(null)}
          >
            读前
          </button>
        )}
        {items.map((item, index) => {
          const state = status(item, controller);
          const Icon = statusIcons[state];
          return (
            <button
              key={item.questionId}
              type="button"
              data-cluster-tab={index + 1}
              className={pill}
              aria-pressed={!showingPost && selected === item}
              title={state}
              onClick={() => select(item.questionId)}
            >
              <Icon size={13} aria-hidden />
              论点 {index + 1}
              <span className="sr-only">{state}</span>
            </button>
          );
        })}
        {(post.state?.prepared ||
          post.state?.mode ||
          items.length > 0 ||
          post.error) && (
          <button
            type="button"
            className={pill}
            aria-pressed={showingPost && !effectiveSummaryOnly}
            onClick={() => showPost(false)}
          >
            读后
          </button>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          {items.length > 0 && (
            <span className="inline-flex items-center gap-0.5 text-xs text-[var(--qiandu-muted)]">
              论点 <TermHint term="argument" />
            </span>
          )}
          <span className="inline-flex items-center gap-0.5 text-xs text-[var(--qiandu-muted)]">
            回顾 <TermHint term="review" />
          </span>
        </div>
        {hasConsolidation && (
          <button
            type="button"
            className={pill}
            aria-pressed={showingPost && effectiveSummaryOnly}
            onClick={() => showPost(true)}
          >
            沉淀
          </button>
        )}
      </nav>
      {showingPost ? (
        <PostReadingPanel
          setupRequired={setupRequired}
          post={post}
          allowPaste={learning.allowPaste}
          onJump={onJump}
          summaryOnly={effectiveSummaryOnly}
          bookId={controller.bookId}
          readingMode={readingMode}
          isOffline={isOffline}
          isLastContentChapter={isLastContentChapter}
        />
      ) : quiet ? null : selected ? (
        <CheckpointPanel
          key={selected.questionId}
          controller={controller}
          item={selected}
          allowPaste={learning.allowPaste}
          onJump={onJump}
          onClose={onClose}
        />
      ) : learning.error && !learning.state ? (
        <p>
          {learning.error}{' '}
          <button type="button" className="underline" onClick={learning.retry}>
            重新载入
          </button>
        </p>
      ) : (
        <PreReadingPanel key={chapterId} learning={learning} />
      )}
    </>
  );
}
