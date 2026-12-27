import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  BookChapterSummary,
  CheckpointItemView,
  CheckpointJudgment,
  PendingCheckpointVerdict,
  PostReadingStateResponse,
  PreReadingStateResponse,
  QuoteAnchor,
} from '@qiandu/shared';
import { resolveModelSelector } from '../shared/model-defaults.ts';
import { CheckpointPanel } from './CheckpointPanel.tsx';
import { PostReadingPanel } from './PostReadingPanel.tsx';
import { PreReadingPanel } from './PreReadingPanel.tsx';
import type { PostController } from './usePostReading.ts';
import type { useCompanionLearning } from './useCognitiveSession.ts';

const claim = '主动回忆能巩固记忆。';
const stem = '如何巩固记忆？';
const evidenceQuote = 'Active recall strengthens memory through practice.';

const anchor: QuoteAnchor = {
  kind: 'quote',
  physicalPage: 2,
  printedPage: '2',
  layerType: 'native',
  startOffset: 0,
  endOffset: 4,
  quote: evidenceQuote,
  contextBefore: '',
  contextAfter: '',
};

const coverage: CheckpointItemView['coverageObjects'] = [
  {
    objectId: 'o1',
    statement: '主动回忆',
    objectType: 'concept',
    status: 'candidate',
    anchors: [],
    lastVerdict: null,
    lastRating: null,
    dueAt: null,
  },
  {
    objectId: 'o2',
    statement: '巩固记忆',
    objectType: 'concept',
    status: 'candidate',
    anchors: [],
    lastVerdict: null,
    lastRating: null,
    dueAt: null,
  },
];

const points: CheckpointJudgment[] = coverage.map((object, index) => ({
  objectId: object.objectId,
  statement: object.statement,
  verdict: index === 0 ? 'hit' : 'partial',
  suggestedRating: 'good',
  feedback: 'ok',
  verbatimCopyDetected: false,
  evidenceAnchors: [anchor],
  evidenceSource: 'prepared',
}));

const verdict: PendingCheckpointVerdict = {
  eventId: 'event-1',
  modelUsed: 'learn',
  providerName: 'provider',
  reasoningLevel: null,
  wholeSuggestedRating: 'good',
  overallFeedback: 'ok',
  pointJudgments: points,
  previewDueByObjectId: { o1: '2026-12-21T12:00:00Z', o2: null },
};

const baseItem: CheckpointItemView = {
  questionId: 'q1',
  questionType: 'cluster_checkpoint',
  clusterId: 'cluster-1',
  clusterClaim: claim,
  stale: false,
  status: 'answering',
  unitIds: [],
  startAnchor: anchor,
  endAnchor: anchor,
  stem,
  coverageObjects: coverage,
  hintLevel: 'none',
  hintTrace: [],
  hintsReceived: [],
  draftAnswerText: '',
  pendingVerdict: null,
  confirmedSummary: null,
  rescueExplanation: null,
  threads: [],
  activeThreadId: null,
  confirmedThreadId: null,
};

const confirmedSummary: NonNullable<CheckpointItemView['confirmedSummary']> = {
  eventId: 'event-1',
  confirmedAt: '2026-12-20T00:00:00.000Z',
  stateWrite: true,
  finalRating: 'good',
  pointJudgments: coverage.map((object) => ({
    objectId: object.objectId,
    statement: object.statement,
    verdict: 'hit' as const,
  })),
  results: coverage.map((object) => ({
    objectId: object.objectId,
    finalStatus: 'scheduled',
    finalRating: 'good',
    ratingSource: 'model_default',
    dueAt: '2026-12-21T12:00:00.000Z',
    masteryScore: 82,
    masteryColor: 'green',
    stateWrite: true,
  })),
};

const phases: Record<
  'answer' | 'skipped' | 'unavailable' | 'pending' | 'answered' | 'rescued',
  CheckpointItemView
> = {
  answer: baseItem,
  skipped: { ...baseItem, status: 'skipped' },
  unavailable: { ...baseItem, stale: true },
  pending: { ...baseItem, pendingVerdict: verdict },
  answered: {
    ...baseItem,
    status: 'answered',
    confirmedSummary,
  },
  rescued: {
    ...baseItem,
    status: 'rescued',
    rescueExplanation: {
      level: 'full_answer',
      text: '直接讲解内容',
      requestedAt: '2026-12-20T00:00:00.000Z',
      evidenceAnchors: [anchor],
      evidenceSource: 'model',
    },
  },
};

const selector = resolveModelSelector({
  task: 'learn',
  choice: {},
  slots: null,
  models: [],
});

function renderPanel(item: CheckpointItemView) {
  return renderToStaticMarkup(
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
        busy: null,
        drafts: {},
      },
      item,
      allowPaste: false,
      onJump: () => undefined,
      onClose: () => undefined,
    }),
  );
}

function headerOf(html: string) {
  return /<header[^>]*>([\s\S]*?)<\/header>/.exec(html)?.[1] ?? '';
}

describe('checkpoint claim anti-spoiler', () => {
  it.each(['answer', 'skipped', 'unavailable'] as const)(
    'hides the cluster claim and keeps the clean header in %s phase',
    (phase) => {
      const html = renderPanel(phases[phase]);
      expect(html).toContain(stem);
      expect(html).toContain('论点 1 · 回顾');
      expect(html).toContain('覆盖 2 个知识点');
      expect(html).not.toContain(claim);
      expect(html).not.toContain('本论点核心主张');
      expect(html).not.toContain('data-cluster-claim');
      const header = headerOf(html);
      expect(header).toContain('跳转至对应部分起点');
      expect(header).not.toContain('论点 1 · 回顾');
      expect(header).toContain('覆盖 2 个知识点');
      expect(header).not.toContain(claim);
      expect(header).not.toContain('本论点核心主张');
    },
  );

  it.each(['pending', 'answered', 'rescued'] as const)(
    'shows the cluster claim as a secondary conclusion block in %s phase',
    (phase) => {
      const html = renderPanel(phases[phase]);
      expect(html).toContain(stem);
      expect(html).toContain('论点 1 · 回顾');
      expect(html).toContain('覆盖 2 个知识点');
      expect(html).toMatch(
        /<aside[^>]*data-cluster-claim[^>]*>[\s\S]*?本论点核心主张[\s\S]*?主动回忆能巩固记忆。[\s\S]*?<\/aside>/,
      );
      const header = headerOf(html);
      expect(header).toContain('跳转至对应部分起点');
      expect(header).toContain('覆盖 2 个知识点');
      expect(header).not.toContain(claim);
      expect(header).not.toContain('本论点核心主张');
    },
  );

  it('renders the stem as the bold primary heading above the secondary claim', () => {
    const html = renderPanel(phases.pending);
    const stemBlock = /<div data-checkpoint-stem[^>]*>([\s\S]*?)<\/div>/.exec(
      html,
    )?.[1];
    expect(stemBlock).toBeDefined();
    expect(stemBlock).toContain(stem);
    expect(stemBlock).toContain('text-base');
    expect(stemBlock).toContain('font-semibold');
    expect(stemBlock).not.toContain('text-sm');
    expect(stemBlock).not.toContain(claim);
    expect(html.indexOf(stem)).toBeLessThan(html.indexOf('本论点核心主张'));
    const claimBlock =
      /<aside[^>]*data-cluster-claim[^>]*>[\s\S]*?<\/aside>/.exec(html)?.[0];
    expect(claimBlock).toBeDefined();
    expect(claimBlock).toContain('本论点核心主张');
    expect(claimBlock).toContain('bg-[var(--qiandu-wash)]');
    expect(claimBlock).toContain('text-[var(--qiandu-muted)]');
    expect(claimBlock).not.toContain('font-semibold');
  });

  it.each(['answer', 'pending', 'answered', 'rescued'] as const)(
    'renders no conclusion block when the claim is null in %s phase',
    (phase) => {
      const html = renderPanel({ ...phases[phase], clusterClaim: null });
      expect(html).toContain(stem);
      expect(html).not.toContain('data-cluster-claim');
      expect(html).not.toContain('本论点核心主张');
    },
  );

  it('treats a blank claim as absent in revealed phases', () => {
    const html = renderPanel({ ...phases.pending, clusterClaim: '   ' });
    expect(html).toContain(stem);
    expect(html).not.toContain('data-cluster-claim');
    expect(html).not.toContain('本论点核心主张');
  });
});

const chapter: BookChapterSummary = {
  id: 'chapter-1',
  bookId: 'book-1',
  chapterIndex: 0,
  title: '记忆机制',
  level: 1,
  startPhysicalPage: 1,
  endPhysicalPage: 5,
  startPrintedPage: '1',
  endPrintedPage: '5',
  source: 'outline',
  confidence: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  sectionKind: 'content',
  kindSource: 'rule',
  kindConfidence: 0.5,
  kindDisagreement: false,
  prepEnabled: true,
  prepStartPhysicalPage: 1,
  prepEndPhysicalPage: 5,
};

function preReadingState(
  preReadingStatus: PreReadingStateResponse['preReadingStatus'],
): PreReadingStateResponse {
  return {
    bookId: 'book-1',
    chapterId: 'chapter-1',
    bookGoal: '理解记忆机制',
    chapterGoal: null,
    preReadingStatus,
    questions: [
      {
        questionId: 'warm',
        stem: '怎样记得更牢？',
        coverageObjectIds: ['o1'],
        evidenceAnchors: [anchor],
        existingAnswer:
          preReadingStatus === 'completed' ? '反复阅读' : undefined,
      },
    ],
  };
}

function preReadingLearning(
  status: PreReadingStateResponse['preReadingStatus'],
  draft?: { goal?: string; guesses?: Record<string, string> },
): ReturnType<typeof useCompanionLearning> {
  return {
    chapter,
    state: preReadingState(status),
    draft,
    editDraft: () => undefined,
    allowPaste: false,
    busy: false,
    start: async () => {},
    submit: async () => {},
    saveGoal: async () => {},
    close: async () => {},
    session: null,
    resume: '',
    dismiss: () => undefined,
    error: '',
    retry: () => undefined,
    sync: { schedule: () => undefined, failed: false },
  };
}

describe('pre-reading anti-spoiler', () => {
  it.each(['not_started', 'skipped', 'completed'] as const)(
    'never renders source evidence in the pre-reading panel (%s)',
    (status) => {
      const html = renderToStaticMarkup(
        createElement(PreReadingPanel, {
          learning: preReadingLearning(status),
        }),
      );
      expect(html).toContain('怎样记得更牢？');
      expect(html).not.toContain('查看原文依据');
      expect(html).not.toContain(evidenceQuote);
      expect(html).not.toContain('定位原文');
    },
  );

  it('keeps the guess draft visible without revealing source evidence', () => {
    const html = renderToStaticMarkup(
      createElement(PreReadingPanel, {
        learning: preReadingLearning('not_started', {
          guesses: { warm: '反复阅读' },
        }),
      }),
    );
    expect(html).toContain('反复阅读');
    expect(html).toContain('提交猜测');
    expect(html).not.toContain('查看原文依据');
    expect(html).not.toContain(evidenceQuote);
  });

  it('shows the submitted guess after completion without source evidence', () => {
    const html = renderToStaticMarkup(
      createElement(PreReadingPanel, {
        learning: preReadingLearning('completed'),
      }),
    );
    expect(html).toContain('我的猜测');
    expect(html).toContain('反复阅读');
    expect(html).not.toContain('查看原文依据');
    expect(html).not.toContain(evidenceQuote);
    expect(html).not.toContain('定位原文');
  });

  it('renders independent submit buttons per unanswered question and hides skip after any submission', () => {
    const twoQuestions = (firstAnswer?: string, secondAnswer?: string) => [
      {
        questionId: 'warm-1',
        stem: '怎样记得更牢？',
        coverageObjectIds: ['o1'],
        evidenceAnchors: [anchor],
        existingAnswer: firstAnswer,
      },
      {
        questionId: 'warm-2',
        stem: '为什么间隔有效？',
        coverageObjectIds: ['o1'],
        evidenceAnchors: [anchor],
        existingAnswer: secondAnswer,
      },
    ];
    const base = preReadingLearning('not_started');

    const freshHtml = renderToStaticMarkup(
      createElement(PreReadingPanel, {
        learning: {
          ...base,
          state: { ...base.state!, questions: twoQuestions() },
        },
      }),
    );
    expect(freshHtml.match(/提交猜测/g)).toHaveLength(2);
    expect(freshHtml).toContain('>跳过<');

    const partialHtml = renderToStaticMarkup(
      createElement(PreReadingPanel, {
        learning: {
          ...base,
          state: {
            ...base.state!,
            preReadingStatus: 'completed',
            questions: twoQuestions('第一题猜测'),
          },
          draft: { guesses: { 'warm-2': '第二题草稿' } },
        },
      }),
    );
    expect(partialHtml).toContain('我的猜测');
    expect(partialHtml).toContain('第一题猜测');
    expect(partialHtml).not.toContain('aria-label="预问 1"');
    expect(partialHtml).toContain('aria-label="预问 2"');
    expect(partialHtml).toContain('第二题草稿');
    expect(partialHtml.match(/提交猜测/g)).toHaveLength(1);
    expect(partialHtml).not.toContain('>跳过<');
    expect(partialHtml).not.toContain(evidenceQuote);

    const skippedHtml = renderToStaticMarkup(
      createElement(PreReadingPanel, {
        learning: {
          ...base,
          state: {
            ...base.state!,
            preReadingStatus: 'skipped',
            questions: twoQuestions(),
          },
        },
      }),
    );
    expect(skippedHtml).toContain('已跳过读前，仍可补答。');
    expect(skippedHtml.match(/提交猜测/g)).toHaveLength(2);
    expect(skippedHtml).not.toContain('>跳过<');
  });
});

const postSelector = resolveModelSelector({
  task: 'post',
  choice: {},
  slots: null,
  models: [],
});

const reclaimState: PostReadingStateResponse = {
  bookId: 'book-1',
  chapterId: 'chapter-1',
  prepared: true,
  mode: 'fast',
  currentStep: 'reclaim',
  statuses: {
    free_recall: 'skipped',
    explain: 'not_started',
    apply: 'not_started',
    reclaim: 'not_started',
  },
  freeRecall: { draftAnswerText: '', pendingVerdict: null },
  explain: {
    targets: [],
    prompt: null,
    turns: [],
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
    hasPreReadingGuesses: true,
    guesses: [
      {
        questionId: 'warm',
        stem: '怎样记得更牢？',
        answerText: '反复阅读',
        evidenceAnchors: [anchor],
      },
    ],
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

function postController(state: PostReadingStateResponse): PostController {
  return {
    state,
    busy: false,
    error: '',
    draft: null,
    edit: () => undefined,
    models: [],
    selector: postSelector,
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
}

describe('post-reading reclaim evidence', () => {
  it('still renders the source evidence and citation for each pre-reading guess', () => {
    const html = renderToStaticMarkup(
      createElement(PostReadingPanel, {
        setupRequired: false,
        post: postController(reclaimState),
        allowPaste: false,
        onJump: () => undefined,
        summaryOnly: false,
      }),
    );
    expect(html).toContain('本章证据');
    expect(html).toContain('读前猜想');
    expect(html).toContain('反复阅读');
    expect(html).toContain(evidenceQuote);
    expect(html).toContain('定位原文');
  });
});
