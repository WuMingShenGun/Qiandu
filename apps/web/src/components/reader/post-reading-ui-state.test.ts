import panel from './PostReadingPanel.tsx?raw';
import recall from './PostReadingFreeRecall.tsx?raw';
import consolidation from './ChapterConsolidationCard.tsx?raw';
import entry from './ChapterEndActions.tsx?raw';
import {
  currentPostStep,
  type PostReadingStateResponse,
  type PostStatuses,
  type ReadingProgressRecord,
} from '@qiandu/shared';
import { it, expect } from 'vitest';
import {
  formatVerdicts,
  modeDescription,
  pendingRecallRecoveryId,
  postClosingNotice,
} from './post-reading-ui-state.ts';

it('keeps pending recall in place and respects skipped and completed steps in both modes', () => {
  const statuses: PostStatuses = {
    free_recall: 'pending_confirm',
    explain: 'not_started',
    apply: 'not_started',
    reclaim: 'not_started',
  };
  expect(currentPostStep(null, statuses)).toBe('select_mode');
  expect(currentPostStep('fast', statuses)).toBe('free_recall');
  statuses.free_recall = 'skipped';
  expect(currentPostStep('fast', statuses)).toBe('reclaim');
  expect(currentPostStep('full', statuses)).toBe('explain');
  statuses.explain = 'completed';
  expect(currentPostStep('full', statuses)).toBe('apply');
  statuses.apply = 'skipped';
  expect(currentPostStep('full', statuses)).toBe('reclaim');
  statuses.reclaim = 'completed';
  expect(currentPostStep('full', statuses)).toBe('consolidation');
  expect(currentPostStep('fast', statuses)).toBe('consolidation');
});
it('formats verdicts and steps without time estimates', () => {
  expect(modeDescription('full')).toBe('自由回忆 → 讲解 → 运用 → 回收读前预问');
  expect(modeDescription('fast')).toBe('自由回忆 → 回收读前预问');
  expect(
    formatVerdicts({
      hit: 2,
      partial: 1,
      missed: 3,
      skippedOrUnassessed: 4,
      disabled: 5,
    }),
  ).toBe('全对 2 · 部分 1 · 错 3 · 跳过/未评 4 · 已停用 5');
  expect([panel, recall, consolidation, entry].join('')).not.toMatch(
    /分钟|预计用时/,
  );
});

it('names the step that just closed and the next step in each mode', () => {
  const statuses: PostStatuses = {
    free_recall: 'completed',
    explain: 'skipped',
    apply: 'completed',
    reclaim: 'skipped',
  };
  expect(
    postClosingNotice({ mode: 'full', currentStep: 'explain', statuses }),
  ).toBe('自由回忆已定稿，接下来进入「讲解」');
  expect(
    postClosingNotice({ mode: 'full', currentStep: 'apply', statuses }),
  ).toBe('已跳过「讲解」，接下来进入「运用」');
  expect(
    postClosingNotice({ mode: 'full', currentStep: 'reclaim', statuses }),
  ).toBe('运用已定稿，接下来进入「回收读前预问」');
  expect(
    postClosingNotice({
      mode: 'fast',
      currentStep: 'reclaim',
      statuses: { ...statuses, free_recall: 'skipped' },
    }),
  ).toBe('已跳过「自由回忆」，接下来进入「回收读前预问」');
  expect(
    postClosingNotice({ mode: 'fast', currentStep: 'consolidation', statuses }),
  ).toBe('已跳过「回收读前预问」，接下来进入「本章沉淀」');
});

it('only recovers a pending recall using the saved chapter step or the matching last stage', () => {
  const state = {
    bookId: 'book',
    chapterId: 'chapter',
    statuses: {
      free_recall: 'pending_confirm',
      explain: 'skipped',
      apply: 'skipped',
      reclaim: 'not_started',
    },
    freeRecall: {
      draftAnswerText: 'answer',
      plan: {
        mode: 'full',
        checkpointCoverage: 0,
        remediationTargets: [],
        skeletonClaims: [],
      },
      pendingVerdict: {
        eventId: 'recall',
        modelUsed: 'model',
        providerName: 'provider',
        reasoningLevel: null,
        wholeSuggestedRating: 'good',
        overallFeedback: 'feedback',
        pointJudgments: [],
        misconceptionObjectIds: [],
        recallMode: 'full',
        exemptObjectIds: [],
        previewDueByObjectId: {},
      },
    },
  } satisfies Pick<
    PostReadingStateResponse,
    'bookId' | 'chapterId' | 'statuses' | 'freeRecall'
  >;
  const progress: ReadingProgressRecord = {
    bookId: 'book',
    currentPhysicalPage: 1,
    currentChapterId: 'chapter',
    currentUnitId: null,
    lastStage: 'post_reading',
    scrollRatio: 0,
    zoom: 1,
    chapterStates: {},
    updatedAt: '2026-01-01',
    pausePoint: null,
  };
  expect(pendingRecallRecoveryId(progress, state)).toBe('recall');
  expect(
    pendingRecallRecoveryId({ ...progress, currentChapterId: 'other' }, state),
  ).toBeNull();
  expect(
    pendingRecallRecoveryId(
      {
        ...progress,
        lastStage: 'reading',
        chapterStates: {
          chapter: {
            chapterGoal: null,
            preReadingStatus: 'skipped',
            checkpointStates: {},
            postReadingStep: 'free_recall',
            updatedAt: progress.updatedAt,
          },
        },
      },
      state,
    ),
  ).toBe('recall');
  expect(
    pendingRecallRecoveryId(progress, {
      ...state,
      statuses: { ...state.statuses, free_recall: 'completed' },
    }),
  ).toBeNull();
});
