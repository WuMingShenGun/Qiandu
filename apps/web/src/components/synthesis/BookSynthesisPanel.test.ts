import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  BookSynthesisRecord,
  SynthesisScopeSummary,
} from '@qiandu/shared';
import {
  BookSynthesisPanel,
  BookSynthesisView,
} from './BookSynthesisPanel.tsx';

const SCOPES: readonly SynthesisScopeSummary[] = [
  {
    scopeKind: 'book',
    partChapterId: null,
    title: '全书收官统合',
    unlocked: true,
    allCompleted: true,
    canStartManually: false,
    completedChapterCount: 2,
    preparedChapterCount: 2,
    totalChapterCount: 2,
    readRatio: 1,
    activeSynthesisId: null,
    completedSynthesisId: null,
  },
  {
    scopeKind: 'part',
    partChapterId: 'part-1',
    title: '第一部 基础',
    unlocked: false,
    allCompleted: false,
    canStartManually: true,
    completedChapterCount: 4,
    preparedChapterCount: 5,
    totalChapterCount: 5,
    readRatio: 0.8,
    activeSynthesisId: null,
    completedSynthesisId: null,
  },
];

const SAMPLE_SYNTHESIS: BookSynthesisRecord = {
  id: 'syn-1',
  bookId: 'book-1',
  scopeKind: 'book',
  partChapterId: null,
  title: '全书收官统合',
  overviewPremise: '从工作记忆限制出发，理解间隔重复如何塑造长期网络。',
  skeletonNodes: [
    {
      nodeKey: 'n1',
      chapterId: 'ch-1',
      chapterTitle: '第1章 限制',
      clusterIds: ['c1'],
      visibleSummary: '工作记忆容量有限。',
      isBlindBox: false,
      hiddenBridgeAnswer: null,
      evidenceAnchors: [{ physicalPage: 2, quote: 'Working memory limit.' }],
    },
    {
      nodeKey: 'n2',
      chapterId: 'ch-2',
      chapterTitle: '第2章 转折',
      clusterIds: ['c2'],
      visibleSummary: '如何跨过容量限制建立长期提取路径？',
      isBlindBox: true,
      hiddenBridgeAnswer: '通过间隔重复实现主动提取。',
      evidenceAnchors: [{ physicalPage: 6, quote: 'Spacing helps recall.' }],
    },
  ],
  bridgeAttemptText: '先降噪，再间隔提取。',
  bridgePass: true,
  bridgeFeedbackMd: '主线串联清晰，点出了必要难度的平衡。',
  bridgeThought: null,
  tensionQuestions: [
    {
      questionKey: 'tq1',
      prompt: '降低负荷与保持必要难度如何平衡？',
      involvedClusterIds: ['c1', 'c2'],
      referencePoints: ['区分外在负荷与必要难度'],
      evidenceAnchors: [{ physicalPage: 6, quote: 'Spacing helps recall.' }],
      answerText: '削减无关信息，保留主动提取。',
      verdict: 'strong',
    },
  ],
  distilledTakeawayTitle: '降低外在负荷并保留间隔提取',
  distilledTakeawayBody: '减少无关负荷的同时保留跨时间的提取练习。',
  evidenceAnchors: [{ physicalPage: 6, quote: 'Spacing helps recall.' }],
  savedNoteId: null,
  status: 'active',
  createdAt: '2026-12-27T08:00:00.000Z',
  updatedAt: '2026-12-27T08:00:00.000Z',
};

const NOOP = () => {};

describe('BookSynthesisPanel', () => {
  it('renders nothing in reflective reading mode', () => {
    const html = renderToStaticMarkup(
      createElement(BookSynthesisPanel, {
        bookId: 'book-1',
        readingMode: 'reflective',
      }),
    );
    expect(html).toBe('');
  });

  it('renders scope cards for unlocked and manual-start (>=80%) scopes', () => {
    const html = renderToStaticMarkup(
      createElement(BookSynthesisView, {
        scopes: SCOPES,
        activeSynthesis: null,
        step: 'bridge',
        loading: false,
        busy: false,
        error: null,
        isOffline: false,
        bridgeAttempt: '',
        tensionAnswers: {},
        revealBlindBoxes: false,
        streamingFeedback: '',
        streamingThought: '',
        statusMessage: null,
        noteTitle: '',
        noteBody: '',
        onOpenScope: NOOP,
        onCloseActive: NOOP,
        onGoStep: NOOP,
        onChangeBridgeAttempt: NOOP,
        onChangeTensionAnswer: NOOP,
        onToggleReveal: NOOP,
        onSubmitGrade: NOOP,
        onChangeNoteTitle: NOOP,
        onChangeNoteBody: NOOP,
        onComplete: NOOP,
      }),
    );
    expect(html).toContain('收官统合台');
    expect(html).toContain('全书收官统合');
    expect(html).toContain('开启统合');
    expect(html).toContain('第一部 基础');
    expect(html).toContain('提前开启统合');
  });

  it('renders bridge step with blind box hidden by default and revealed when toggled', () => {
    const baseProps = {
      scopes: SCOPES,
      activeSynthesis: SAMPLE_SYNTHESIS,
      step: 'bridge' as const,
      loading: false,
      busy: false,
      error: null,
      isOffline: false,
      bridgeAttempt: '先降噪，再间隔提取。',
      tensionAnswers: { tq1: '削减无关信息。' },
      streamingFeedback: '',
      streamingThought: '',
      statusMessage: null,
      noteTitle: SAMPLE_SYNTHESIS.distilledTakeawayTitle!,
      noteBody: SAMPLE_SYNTHESIS.distilledTakeawayBody!,
      onOpenScope: NOOP,
      onCloseActive: NOOP,
      onGoStep: NOOP,
      onChangeBridgeAttempt: NOOP,
      onChangeTensionAnswer: NOOP,
      onToggleReveal: NOOP,
      onSubmitGrade: NOOP,
      onChangeNoteTitle: NOOP,
      onChangeNoteBody: NOOP,
      onComplete: NOOP,
    };

    const hiddenHtml = renderToStaticMarkup(
      createElement(BookSynthesisView, {
        ...baseProps,
        revealBlindBoxes: false,
      }),
    );
    expect(hiddenHtml).toContain('? 逻辑转折盲盒');
    expect(hiddenHtml).not.toContain('通过间隔重复实现主动提取。');

    const revealedHtml = renderToStaticMarkup(
      createElement(BookSynthesisView, {
        ...baseProps,
        revealBlindBoxes: true,
      }),
    );
    expect(revealedHtml).toContain('通过间隔重复实现主动提取。');
  });

  it('renders tension step feedback and complete step save button', () => {
    const baseProps = {
      scopes: SCOPES,
      activeSynthesis: SAMPLE_SYNTHESIS,
      loading: false,
      busy: false,
      error: null,
      isOffline: false,
      bridgeAttempt: '先降噪，再间隔提取。',
      tensionAnswers: { tq1: '削减无关信息。' },
      revealBlindBoxes: true,
      streamingFeedback: '',
      streamingThought: '',
      statusMessage: null,
      noteTitle: SAMPLE_SYNTHESIS.distilledTakeawayTitle!,
      noteBody: SAMPLE_SYNTHESIS.distilledTakeawayBody!,
      onOpenScope: NOOP,
      onCloseActive: NOOP,
      onGoStep: NOOP,
      onChangeBridgeAttempt: NOOP,
      onChangeTensionAnswer: NOOP,
      onToggleReveal: NOOP,
      onSubmitGrade: NOOP,
      onChangeNoteTitle: NOOP,
      onChangeNoteBody: NOOP,
      onComplete: NOOP,
    };

    const tensionHtml = renderToStaticMarkup(
      createElement(BookSynthesisView, { ...baseProps, step: 'tension' }),
    );
    expect(tensionHtml).toContain('洞见充分');
    expect(tensionHtml).toContain('主线串联清晰');

    const completeHtml = renderToStaticMarkup(
      createElement(BookSynthesisView, { ...baseProps, step: 'complete' }),
    );
    expect(completeHtml).toContain('一键存入收获清单与全书笔记');
    expect(completeHtml).toContain('降低外在负荷并保留间隔提取');
  });

  it('disables revealing blind-box answers until the reader enters a bridge attempt', () => {
    const html = renderToStaticMarkup(
      createElement(BookSynthesisView, {
        scopes: SCOPES,
        activeSynthesis: {
          ...SAMPLE_SYNTHESIS,
          bridgeAttemptText: null,
          bridgeFeedbackMd: null,
          bridgePass: null,
        },
        step: 'bridge',
        loading: false,
        busy: false,
        error: null,
        isOffline: false,
        bridgeAttempt: '',
        tensionAnswers: {},
        revealBlindBoxes: false,
        streamingFeedback: '',
        streamingThought: '',
        statusMessage: null,
        noteTitle: '',
        noteBody: '',
        onOpenScope: NOOP,
        onCloseActive: NOOP,
        onGoStep: NOOP,
        onChangeBridgeAttempt: NOOP,
        onChangeTensionAnswer: NOOP,
        onToggleReveal: NOOP,
        onSubmitGrade: NOOP,
        onChangeNoteTitle: NOOP,
        onChangeNoteBody: NOOP,
        onComplete: NOOP,
      }),
    );
    expect(html).toMatch(/disabled=""[^>]*>.*揭晓原书转折参照/s);
  });
});
