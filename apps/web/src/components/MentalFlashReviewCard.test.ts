import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { ReviewQuestion, ReviewRating } from '@qiandu/shared';
import { MentalFlashReviewCard } from './MentalFlashReviewCard.tsx';

const current: ReviewQuestion = {
  bookId: 'book',
  clusterId: null,
  questionId: 'question',
  leaseToken: 'lease',
  leaseExpiresAt: '2026-12-26T00:00:00.000Z',
  localDay: '2026-12-26',
  snapshot: {
    questionType: 'single_checkpoint',
    stem: '题目是什么？',
    answerPoints: [{ objectId: 'point', text: '绝不能提前泄露的标准答案' }],
    coverageObjectIds: ['point'],
    evidenceAnchors: [
      {
        kind: 'quote',
        physicalPage: 9,
        printedPage: '9',
        layerType: 'native',
        startOffset: 0,
        endOffset: 5,
        quote: '原文引文',
        contextBefore: '',
        contextAfter: '',
      },
    ],
  },
  coverage: [
    {
      objectId: 'point',
      isNew: false,
      reps: 2,
      stateVersion: 1,
      itemVersion: 1,
      statement: '知识点陈述',
      anchors: [
        {
          kind: 'quote',
          physicalPage: 9,
          printedPage: '9',
          layerType: 'native',
          startOffset: 0,
          endOffset: 5,
          quote: '原文引文',
          contextBefore: '',
          contextAfter: '',
        },
      ],
    },
  ],
};
const rating: ReviewRating = {
  objectId: 'point',
  verdict: 'hit',
  suggestedRating: 'good',
  finalRating: 'good',
  ratingSource: 'user_self_rated',
};
const shared = {
  current,
  ratings: [rating],
  results: [],
  busy: false,
  mentalMode: true,
  onModeChange: () => undefined,
  onReveal: async () => undefined,
  onChooseRating: () => undefined,
  onShowResults: () => undefined,
  onFinish: () => undefined,
  onNext: () => undefined,
  onUseTyped: () => undefined,
  onJumpToAnchor: () => undefined,
};

it('keeps standard answers hidden before reveal', () => {
  const markup = renderToStaticMarkup(
    createElement(MentalFlashReviewCard, { ...shared, stage: 'recall' }),
  );
  expect(markup).toContain('我想好了，展开要点自查');
  expect(markup).not.toContain('绝不能提前泄露的标准答案');
});

it('shows self-check points and all four explicit ratings after reveal', () => {
  const markup = renderToStaticMarkup(
    createElement(MentalFlashReviewCard, { ...shared, stage: 'rating' }),
  );
  expect(markup).toContain('绝不能提前泄露的标准答案');
  expect(markup).toContain('重来');
  expect(markup).toContain('吃力');
  expect(markup).toContain('记得');
  expect(markup).toContain('轻松');
});

it('renders the mastery skip message when supplied', () => {
  const markup = renderToStaticMarkup(
    createElement(MentalFlashReviewCard, {
      ...shared,
      stage: 'rating',
      variantSkippedByMastery: true,
    }),
  );
  expect(markup).toContain('熟点全命中，已免去变式题');
});
