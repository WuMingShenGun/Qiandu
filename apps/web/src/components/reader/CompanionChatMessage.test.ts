import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  CheckpointItemView,
  CheckpointThreadView,
  PendingCheckpointVerdict,
  PostReadingStateResponse,
  QuoteAnchor,
} from '@qiandu/shared';
import { resolveModelSelector } from '../shared/model-defaults.ts';
import { ThoughtBlock } from '../shared/ThoughtBlock.tsx';
import { CheckpointPanel } from './CheckpointPanel.tsx';
import { CheckpointThreadMessages } from './CheckpointThreadMessages.tsx';
import {
  CheckpointVerdictConfirm,
  FinalCheckpointSummary,
} from './CheckpointVerdictConfirm.tsx';
import { PostReadingPanel } from './PostReadingPanel.tsx';
import type { PostController } from './usePostReading.ts';

const anchor: QuoteAnchor = {
  kind: 'quote',
  physicalPage: 3,
  printedPage: '3',
  layerType: 'native',
  startOffset: 0,
  endOffset: 4,
  quote: '核心证据原文',
  contextBefore: '',
  contextAfter: '',
};

const thread: CheckpointThreadView = {
  id: 't1',
  seq: 1,
  title: '对话 1',
  parentThreadId: null,
  forkedBeforeMessageId: null,
  isConfirmed: false,
  pendingVerdict: null,
  confirmedSummary: null,
  createdAt: '2026-12-20T00:00:00.000Z',
  updatedAt: '2026-12-20T00:00:00.000Z',
  messages: [
    {
      id: 'm-user',
      threadId: 't1',
      role: 'user',
      intent: 'followup',
      content: '为什么主动提取比重复阅读更有效？',
      thought: null,
      evidenceAnchors: [],
      learningEventId: null,
      modelMeta: null,
      createdAt: '2026-12-20T00:00:00.000Z',
    },
    {
      id: 'm-ai',
      threadId: 't1',
      role: 'assistant',
      intent: 'tutor_reply',
      content: '因为主动提取会强化检索路径。',
      thought: '先从记忆编码角度解释。',
      evidenceAnchors: [anchor],
      learningEventId: null,
      modelMeta: {
        modelUsed: 'learn',
        providerName: 'provider',
        reasoningLevel: null,
      },
      createdAt: '2026-12-20T00:00:01.000Z',
    },
  ],
};

const verdict: PendingCheckpointVerdict = {
  eventId: 'event-1',
  modelUsed: 'learn',
  providerName: 'provider',
  reasoningLevel: null,
  wholeSuggestedRating: 'good',
  overallFeedback: '整体把握准确。',
  pointJudgments: [
    {
      objectId: 'o1',
      statement: '主动提取巩固记忆',
      verdict: 'hit',
      suggestedRating: 'good',
      feedback: '命中要点',
      verbatimCopyDetected: false,
      evidenceAnchors: [anchor],
      evidenceSource: 'prepared',
    },
  ],
  previewDueByObjectId: { o1: '2026-12-22T00:00:00.000Z' },
};

const item: CheckpointItemView = {
  questionId: 'q1',
  questionType: 'cluster_checkpoint',
  clusterId: 'c1',
  clusterClaim: '主张',
  stale: false,
  status: 'answering',
  unitIds: [],
  startAnchor: anchor,
  endAnchor: anchor,
  stem: '为何主动提取有效？',
  coverageObjects: [
    {
      objectId: 'o1',
      statement: '主动提取巩固记忆',
      objectType: 'claim',
      status: 'candidate',
      anchors: [],
      lastVerdict: null,
      lastRating: null,
      dueAt: null,
    },
  ],
  hintLevel: 'none',
  hintTrace: [],
  hintsReceived: [],
  draftAnswerText: '',
  pendingVerdict: null,
  confirmedSummary: {
    eventId: 'event-1',
    confirmedAt: '2026-12-20T00:00:00.000Z',
    stateWrite: true,
    finalRating: 'good',
    pointJudgments: [
      { objectId: 'o1', statement: '主动提取巩固记忆', verdict: 'hit' },
    ],
    results: [
      {
        objectId: 'o1',
        finalStatus: 'scheduled',
        finalRating: 'good',
        ratingSource: 'model_default',
        dueAt: '2026-12-22T00:00:00.000Z',
        masteryScore: 80,
        masteryColor: 'green',
        stateWrite: true,
      },
    ],
  },
  rescueExplanation: null,
  threads: [thread],
  activeThreadId: 't1',
  confirmedThreadId: null,
};

describe('companion chat message hierarchy', () => {
  it('renders user messages as right-aligned warm bubbles with separated meta label and AI replies as left-aligned accented cards', () => {
    const html = renderToStaticMarkup(
      createElement(CheckpointThreadMessages, {
        thread,
        busy: false,
        onJump: () => undefined,
        onBacktrack: () => undefined,
      }),
    );

    expect(html).toContain('data-checkpoint-messages');
    expect(html).toContain('data-checkpoint-message="m-user"');
    expect(html).toContain('data-message-intent="followup"');
    expect(html).toContain('data-companion-user-bubble');
    expect(html).toContain('justify-end');
    expect(html).toContain('bg-[var(--qiandu-tint)]');
    expect(html).toContain('data-checkpoint-backtrack="m-user"');
    expect(html).toContain('追问');
    expect(html).not.toContain('追问 · 为什么主动提取比重复阅读更有效？');
    expect(html).toContain('为什么主动提取比重复阅读更有效？');

    expect(html).toContain('data-checkpoint-message="m-ai"');
    expect(html).toContain('data-companion-ai-card');
    expect(html).toContain('AI 伴读');
    expect(html).toContain('border-l-[3px]');
    expect(html).toContain('border-l-[var(--qiandu-accent)]');
    expect(html).toContain('因为主动提取会强化检索路径。');
    expect(html).toContain('定位原文');

    const thoughtButton =
      /<div[^>]*data-thought-block[^>]*>\s*<button[^>]*>/.exec(html)?.[0] ?? '';
    expect(thoughtButton).toContain('bg-transparent');
  });

  it('keeps the default ThoughtBlock appearance unchanged for global dialogue', () => {
    const html = renderToStaticMarkup(
      createElement(ThoughtBlock, { thought: '默认思考过程' }),
    );
    expect(html).toContain('bg-[var(--qiandu-wash)]');
    expect(html).not.toContain('bg-transparent');
  });

  it('reuses the AI companion card appearance for checkpoint streaming output', () => {
    const selector = resolveModelSelector({
      task: 'learn',
      choice: {},
      slots: null,
      models: [],
    });
    const html = renderToStaticMarkup(
      createElement(CheckpointPanel, {
        controller: {
          bookId: 'book-1',
          items: [item],
          models: [],
          choice: {},
          selector,
          chooseModel: () => undefined,
          chooseReasoning: () => undefined,
          run: async () => false,
          edit: () => undefined,
          errors: {},
          busy: 'q1',
          drafts: {},
          streaming: {
            questionId: 'q1',
            threadId: 't1',
            thought: '流式思考中',
            feedback: '流式反馈片段',
            status: '正在整理…',
          },
        },
        item,
        allowPaste: false,
        onJump: () => undefined,
        onClose: () => undefined,
      }),
    );

    const streamingCard =
      /<div[^>]*data-checkpoint-streaming[^>]*>[\s\S]*?<\/div>/.exec(
        html,
      )?.[0] ?? '';
    expect(streamingCard).toContain('data-companion-ai-card');
    expect(streamingCard).toContain('AI 伴读');
    expect(streamingCard).toContain('border-l-[3px]');
  });

  it('wraps pending and confirmed verdict sections in bordered cards separated from the message stream', () => {
    const pendingHtml = renderToStaticMarkup(
      createElement(CheckpointVerdictConfirm, {
        bookId: 'book-1',
        questionId: 'q1',
        verdict,
        busy: false,
        onJump: () => undefined,
        onConfirm: () => undefined,
      }),
    );
    const pendingSection =
      /<section[^>]*aria-label="待确认判定"[^>]*>/.exec(pendingHtml)?.[0] ?? '';
    expect(pendingSection).toContain('rounded-xl');
    expect(pendingSection).toContain('border');
    expect(pendingHtml).toContain('border-b');

    const confirmedHtml = renderToStaticMarkup(
      createElement(FinalCheckpointSummary, { item }),
    );
    const confirmedSection =
      /<section[^>]*aria-label="已确认的判定"[^>]*>/.exec(confirmedHtml)?.[0] ??
      '';
    expect(confirmedSection).toContain('rounded-xl');
    expect(confirmedSection).toContain('border');
    expect(confirmedHtml).toContain('border-b');
  });

  it('reuses companion user bubble and AI card styling in post-reading explain turns', () => {
    const state: PostReadingStateResponse = {
      bookId: 'book-1',
      chapterId: 'ch1',
      prepared: true,
      checkpointCoverage: 0,
      mode: 'full',
      currentStep: 'explain',
      statuses: {
        free_recall: 'completed',
        explain: 'not_started',
        apply: 'not_started',
        reclaim: 'not_started',
      },
      freeRecall: {
        draftAnswerText: '',
        pendingVerdict: null,
        plan: {
          mode: 'full',
          checkpointCoverage: 0,
          remediationTargets: [],
          skeletonClaims: [],
        },
      },
      explain: {
        targets: [{ objectId: 'o1', statement: '主动提取' }],
        prompt: '请向新手解释。',
        turns: [
          {
            round: 1,
            answerText: '就是合上书自己想一遍。',
            feedback: '解释得挺接地气。',
            followUpQuestion: '那如果一时想不起来呢？',
            exposedWeakObjectIds: [],
            shouldClose: false,
          },
        ],
        summary: null,
        draftAnswerText: '',
      },
      apply: {
        goal: '',
        scenario: null,
        feedback: null,
        implementationIntention: null,
        draftAnswerText: '',
      },
      reclaim: {
        required: false,
        autoSkipped: true,
        stance: null,
        questions: [],
        hasPreReadingGuesses: false,
        guesses: [],
        draftAnswerText: '',
      },
      consolidation: {
        verdictCounts: {
          hit: 0,
          partial: 0,
          missed: 0,
          skippedOrUnassessed: 0,
          disabled: 0,
        },
        clusters: [],
        objects: [],
        orphanedObjects: [],
        implementationIntention: null,
        completedMode: null,
      },
    };
    const post: PostController = {
      state,
      busy: false,
      error: '',
      draft: null,
      edit: () => undefined,
      models: [],
      selector: resolveModelSelector({
        task: 'post',
        choice: {},
        slots: null,
        models: [],
      }),
      choice: {},
      chooseModel: () => undefined,
      chooseReasoning: () => undefined,
      step: async () => {},
      submit: async () => {},
      confirm: async () => {},
      aiDisabled: false,
      gated: false,
      mode: async () => {},
      reload: () => undefined,
    };

    const html = renderToStaticMarkup(
      createElement(PostReadingPanel, {
        setupRequired: false,
        post,
        allowPaste: false,
        onJump: () => undefined,
        summaryOnly: false,
      }),
    );

    expect(html).toContain('data-companion-user-bubble');
    expect(html).toContain('就是合上书自己想一遍。');
    expect(html).toContain('data-companion-ai-card');
    expect(html).toContain('AI 伴读');
    expect(html).toContain('解释得挺接地气。');
    expect(html).toContain('那如果一时想不起来呢？');
  });
});
