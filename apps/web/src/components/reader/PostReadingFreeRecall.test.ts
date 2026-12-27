import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  PendingRecallVerdict,
  PostReadingStateResponse,
} from '@qiandu/shared';
import { resolveModelSelector } from '../shared/model-defaults.ts';
import { PostReadingFreeRecall } from './PostReadingFreeRecall.tsx';
import type { PostController } from './usePostReading.ts';

function makeState(
  overrides: Partial<PostReadingStateResponse> = {},
): PostReadingStateResponse {
  return {
    bookId: 'book-1',
    chapterId: 'ch-1',
    prepared: true,
    checkpointCoverage: 0.4,
    mode: 'full',
    currentStep: 'free_recall',
    statuses: {
      free_recall: 'not_started',
      explain: 'not_started',
      apply: 'not_started',
      reclaim: 'not_started',
    },
    freeRecall: {
      draftAnswerText: '',
      pendingVerdict: null,
      plan: {
        mode: 'full',
        checkpointCoverage: 0.4,
        remediationTargets: [],
        skeletonClaims: [],
      },
    },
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
      objects: [
        {
          objectId: 'o1',
          objectType: 'claim',
          statement: '知识点一',
          status: 'candidate',
          isOrphaned: false,
          importance: 5,
          lastVerdict: null,
          lastRating: null,
          dueAt: null,
          masteryScore: null,
          masteryColor: 'gray',
          anchors: [],
        },
      ],
      orphanedObjects: [],
      implementationIntention: null,
      completedMode: null,
    },
    ...overrides,
  };
}

function makePost(state: PostReadingStateResponse): PostController {
  return {
    state,
    busy: false,
    error: '',
    draft: null,
    edit: () => {},
    models: [],
    selector: resolveModelSelector({
      task: 'post',
      choice: {},
      slots: null,
      models: [],
    }),
    choice: {},
    chooseModel: () => {},
    chooseReasoning: () => {},
    step: async () => undefined,
    submit: async () => undefined,
    confirm: async () => undefined,
    aiDisabled: false,
    gated: false,
    mode: async () => undefined,
    reload: () => {},
  };
}

describe('PostReadingFreeRecall', () => {
  it('renders full mode prompt and read coverage percentage', () => {
    const html = renderToStaticMarkup(
      createElement(PostReadingFreeRecall, {
        post: makePost(makeState()),
        allowPaste: true,
        onJump: () => {},
      }),
    );
    expect(html).toContain('读中已确认 40%');
    expect(html).toContain(
      '先合上书。用自己的话写下本章的主张、依据和它们之间的联系。',
    );
    expect(html).not.toContain('用 2–3 句话串讲本章几个论点之间的推进关系');
    expect(html).not.toContain('读中没抓牢的点');
  });

  it('renders skeleton mode prompt, coverage percentage, and remediation targets only', () => {
    const html = renderToStaticMarkup(
      createElement(PostReadingFreeRecall, {
        post: makePost(
          makeState({
            checkpointCoverage: 0.6,
            freeRecall: {
              draftAnswerText: '',
              pendingVerdict: null,
              plan: {
                mode: 'skeleton',
                checkpointCoverage: 0.6,
                remediationTargets: [
                  {
                    objectId: 'o4',
                    statement: '漏掉的因果机制',
                    readInVerdict: 'missed',
                  },
                  {
                    objectId: 'o5',
                    statement: '未掌握的边界条件',
                    readInVerdict: null,
                  },
                ],
                skeletonClaims: [{ clusterId: 'c1', claim: '核心主张' }],
              },
            },
          }),
        ),
        allowPaste: true,
        onJump: () => {},
      }),
    );
    expect(html).toContain('读中已确认 60%');
    expect(html).toContain('用 2–3 句话串讲本章几个论点之间的推进关系');
    expect(html).toContain('读中没抓牢的点');
    expect(html).toContain('这些点会单独判');
    expect(html).toContain('漏掉的因果机制');
    expect(html).toContain('未掌握的边界条件');
    expect(html).not.toContain('知识点一');
  });

  it('shows exempt notice in skeleton pending verdict review without listing exempt objects', () => {
    const pendingVerdict: PendingRecallVerdict = {
      eventId: 'ev-1',
      modelUsed: 'model-1',
      providerName: 'Provider',
      reasoningLevel: null,
      wholeSuggestedRating: 'good',
      overallFeedback: '串讲清晰。',
      misconceptionObjectIds: [],
      recallMode: 'skeleton',
      exemptObjectIds: ['h1', 'h2', 'h3'],
      previewDueByObjectId: {},
      pointJudgments: [
        {
          objectId: 'o4',
          statement: '漏掉的因果机制',
          verdict: 'hit',
          feedback: '补答正确。',
          verbatimCopyDetected: false,
          suggestedRating: 'good',
          evidenceAnchors: [],
          evidenceSource: 'prepared',
        },
      ],
    };
    const html = renderToStaticMarkup(
      createElement(PostReadingFreeRecall, {
        post: makePost(
          makeState({
            checkpointCoverage: 0.6,
            statuses: {
              free_recall: 'pending_confirm',
              explain: 'not_started',
              apply: 'not_started',
              reclaim: 'not_started',
            },
            freeRecall: {
              draftAnswerText: '串讲内容',
              pendingVerdict,
              plan: {
                mode: 'skeleton',
                checkpointCoverage: 0.6,
                remediationTargets: [
                  {
                    objectId: 'o4',
                    statement: '漏掉的因果机制',
                    readInVerdict: 'missed',
                  },
                ],
                skeletonClaims: [{ clusterId: 'c1', claim: '核心主张' }],
              },
            },
          }),
        ),
        allowPaste: true,
        onJump: () => {},
      }),
    );
    expect(html).toContain('读中已确认的 3 个点本次不重考');
    expect(html).toContain('漏掉的因果机制');
    expect(html).not.toContain('h1');
  });
});
