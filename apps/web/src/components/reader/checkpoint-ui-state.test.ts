import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  CheckpointItemView,
  CheckpointJudgment,
  CheckpointPointResult,
  PendingCheckpointVerdict,
  QuoteAnchor,
} from '@qiandu/shared';
import { ClusterReadyCue } from './ClusterReadyCue.tsx';
import {
  CheckpointVerdictConfirm,
  FinalCheckpointSummary,
} from './CheckpointVerdictConfirm.tsx';
import {
  adjustmentRows,
  checkpointCues,
  checkpointDraftsAfter,
  checkpointPhase,
  companionViewState,
  defaultSidebarTab,
  recoverCheckpoint,
  resolveSidebarTab,
  sidebarTabs,
  sidebarToggleText,
  tabForSource,
  verdictAdjustmentRows,
} from './checkpoint-ui-state.ts';

const anchor: QuoteAnchor = {
  kind: 'quote',
  physicalPage: 4,
  printedPage: '4',
  layerType: 'native',
  startOffset: 0,
  endOffset: 4,
  quote: '证据原文',
  contextBefore: '',
  contextAfter: '',
};
const points: CheckpointJudgment[] = ['z', 'b', 'a'].map((objectId) => ({
  objectId,
  statement: `观点 ${objectId}`,
  verdict: objectId === 'z' ? 'hit' : objectId === 'b' ? 'partial' : 'missed',
  suggestedRating: 'good',
  feedback: 'ok',
  verbatimCopyDetected: false,
  evidenceAnchors: [anchor],
  evidenceSource: 'prepared',
}));
const verdict: PendingCheckpointVerdict = {
  eventId: 'event',
  modelUsed: 'learn',
  providerName: 'provider',
  reasoningLevel: null,
  wholeSuggestedRating: 'good',
  overallFeedback: 'ok',
  pointJudgments: points,
  previewDueByObjectId: { z: '2026-12-21T12:00:00Z' },
};
const draft: CheckpointItemView = {
  questionId: 'draft',
  questionType: 'cluster_checkpoint',
  clusterId: 'c',
  clusterClaim: 'claim',
  stale: false,
  status: 'answering',
  unitIds: [],
  startAnchor: null,
  endAnchor: anchor,
  stem: 'why?',
  coverageObjects: points.map((point) => ({
    objectId: point.objectId,
    statement: point.statement,
    objectType: 'claim',
    status: 'candidate',
    anchors: [],
    lastVerdict: null,
    lastRating: null,
    dueAt: null,
  })),
  hintLevel: 'none',
  hintTrace: [],
  hintsReceived: [],
  draftAnswerText: 'my draft',
  pendingVerdict: null,
  confirmedSummary: null,
  rescueExplanation: null,
  threads: [],
  activeThreadId: null,
  confirmedThreadId: null,
};

describe('reader checkpoint state', () => {
  it('routes outer brackets and cues to companion and note ticks to notes', () => {
    expect(tabForSource('outer')).toBe('companion');
    expect(tabForSource('note')).toBe('notes');
    expect(tabForSource('cue')).toBe('companion');
  });
  it('derives the sidebar tab matrix for cognitive, reflective and offline modes', () => {
    expect(sidebarTabs('cognitive', false)).toEqual([
      'companion',
      'dialogue',
      'notes',
    ]);
    expect(sidebarTabs('reflective', false)).toEqual(['dialogue', 'notes']);
    expect(sidebarTabs('cognitive', true)).toEqual(['notes']);
    expect(sidebarTabs('reflective', true)).toEqual(['notes']);
    expect(defaultSidebarTab('cognitive', false)).toBe('companion');
    expect(defaultSidebarTab('reflective', false)).toBe('notes');
    expect(defaultSidebarTab('reflective', true)).toBe('notes');
    expect(resolveSidebarTab('companion', 'reflective', false)).toBe('notes');
    expect(resolveSidebarTab('companion', 'cognitive', true)).toBe('notes');
    expect(resolveSidebarTab('dialogue', 'reflective', false)).toBe('dialogue');
    expect(resolveSidebarTab('companion', 'cognitive', false)).toBe(
      'companion',
    );
  });
  it('labels the drawer toggle by reading mode and online state', () => {
    expect(sidebarToggleText('cognitive', false)).toBe('伴读');
    expect(sidebarToggleText('cognitive', true)).toBe('笔记');
    expect(sidebarToggleText('reflective', false)).toBe('笔记');
    expect(sidebarToggleText('reflective', true)).toBe('笔记');
  });
  it('derives pre-reading, checkpoint, post-reading and consolidation companion views', () => {
    const base = {
      chapterId: 'chapter',
      selected: false,
      postView: null,
      sessionChapterId: undefined,
      sessionStage: undefined,
      hasPostMode: false,
    };
    expect(companionViewState(base)).toEqual({
      showingPost: false,
      summaryOnly: false,
      view: 'pre_reading',
    });
    expect(companionViewState({ ...base, selected: true }).view).toBe(
      'checkpoint',
    );
    expect(
      companionViewState({
        ...base,
        postView: { chapterId: 'chapter', stage: 'post_reading' },
      }),
    ).toEqual({
      showingPost: true,
      summaryOnly: false,
      view: 'post_reading',
    });
    expect(
      companionViewState({
        ...base,
        postView: { chapterId: 'chapter', stage: 'consolidation' },
      }),
    ).toEqual({
      showingPost: true,
      summaryOnly: true,
      view: 'consolidation',
    });
    expect(
      companionViewState({
        ...base,
        postView: { chapterId: 'other', stage: 'post_reading' },
      }).view,
    ).toBe('pre_reading');
    expect(
      companionViewState({
        ...base,
        postView: undefined,
        sessionChapterId: 'chapter',
        sessionStage: 'post_reading',
        hasPostMode: true,
      }).view,
    ).toBe('post_reading');
    expect(
      companionViewState({
        ...base,
        selected: true,
        sessionChapterId: 'chapter',
        sessionStage: 'post_reading',
        hasPostMode: true,
      }).view,
    ).toBe('checkpoint');
    expect(
      companionViewState({
        ...base,
        postView: undefined,
        sessionChapterId: 'chapter',
        sessionStage: 'post_reading',
        hasPostMode: false,
      }).view,
    ).toBe('pre_reading');
    expect(
      companionViewState({
        ...base,
        sessionChapterId: 'chapter',
        sessionStage: 'post_reading',
        hasPostMode: true,
      }).view,
    ).toBe('pre_reading');
  });
  it('keeps judgment order while joining a reordered preview and disabled point by ID', () => {
    const results: CheckpointPointResult[] = ['b', 'a', 'z'].map(
      (objectId) => ({
        objectId,
        finalStatus: 'scheduled',
        finalRating: objectId === 'a' ? null : 'hard',
        ratingSource: null,
        dueAt: objectId === 'a' ? null : `${objectId} due`,
        masteryScore: objectId === 'a' ? null : objectId === 'b' ? 64 : 82,
        masteryColor:
          objectId === 'a' ? 'gray' : objectId === 'b' ? 'yellow' : 'green',
        stateWrite: objectId !== 'a',
      }),
    );
    const rows = adjustmentRows(
      points,
      { a: 'disable', b: 'downgrade_one' },
      results,
    );
    expect(
      rows.map((row) => [
        row.point.objectId,
        row.action,
        row.preview?.dueAt,
        row.preview?.masteryScore,
        row.preview?.masteryColor,
      ]),
    ).toEqual([
      ['z', 'accept', 'z due', 82, 'green'],
      ['b', 'downgrade_one', 'b due', 64, 'yellow'],
      ['a', 'disable', null, null, 'gray'],
    ]);
  });
  it('recomputes effective summary rows from submit previews and live adjustments', () => {
    const submitted: CheckpointPointResult[] = points.map((point, index) => ({
      objectId: point.objectId,
      finalStatus: 'judged',
      finalRating: 'good',
      ratingSource: 'user_confirmed',
      dueAt: `submitted-${point.objectId}`,
      masteryScore: 100 - index * 10,
      masteryColor: index === 0 ? 'green' : index === 1 ? 'yellow' : 'red',
      stateWrite: true,
    }));
    const withPreview = { ...verdict, previewResults: submitted };
    expect(
      verdictAdjustmentRows(withPreview, {}, null).map((row) => [
        row.point.objectId,
        row.preview?.dueAt,
        row.preview?.masteryScore,
        row.preview?.masteryColor,
      ]),
    ).toEqual([
      ['z', 'submitted-z', 100, 'green'],
      ['b', 'submitted-b', 90, 'yellow'],
      ['a', 'submitted-a', 80, 'red'],
    ]);
    expect(
      verdictAdjustmentRows(
        withPreview,
        { a: 'disable', b: 'downgrade_one' },
        {
          previewDueByObjectId: { z: 'submitted-z', b: 'adjusted-b', a: null },
          results: [
            {
              ...submitted[0]!,
              finalStatus: 'scheduled',
              dueAt: 'submitted-z',
            },
            {
              ...submitted[1]!,
              finalStatus: 'scheduled',
              finalRating: 'hard',
              dueAt: 'adjusted-b',
              masteryScore: 55,
              masteryColor: 'red',
            },
            {
              ...submitted[2]!,
              finalStatus: 'disabled',
              finalRating: null,
              ratingSource: null,
              dueAt: null,
              masteryScore: null,
              masteryColor: 'gray',
              stateWrite: false,
            },
          ],
        },
      ).map((row) => [
        row.point.objectId,
        row.action,
        row.preview?.finalRating,
        row.preview?.dueAt,
        row.preview?.masteryScore,
        row.preview?.masteryColor,
      ]),
    ).toEqual([
      ['z', 'accept', 'good', 'submitted-z', 100, 'green'],
      ['b', 'downgrade_one', 'hard', 'adjusted-b', 55, 'red'],
      ['a', 'disable', null, null, null, 'gray'],
    ]);
    expect(
      verdictAdjustmentRows(verdict, {}, null).every(
        (row) => row.preview === undefined,
      ),
    ).toBe(true);
  });
  it('renders submit verdicts and review ratings on pending cards without mastery score badges', () => {
    const previewResults: CheckpointPointResult[] = points.map(
      (point, index) => ({
        objectId: point.objectId,
        finalStatus: 'judged',
        finalRating: 'good',
        ratingSource: 'user_confirmed',
        dueAt: `2026-12-2${index + 1}T12:00:00Z`,
        masteryScore: index === 0 ? 82 : index === 1 ? 64 : 35,
        masteryColor: index === 0 ? 'green' : index === 1 ? 'yellow' : 'red',
        stateWrite: true,
      }),
    );
    const html = renderToStaticMarkup(
      createElement(CheckpointVerdictConfirm, {
        bookId: 'book',
        questionId: 'graded',
        verdict: { ...verdict, previewResults },
        busy: false,
        onJump: () => undefined,
        onConfirm: () => undefined,
      }),
    );
    expect(html).toMatch(
      /观点 z.*命中.*良好.*下次复习.*观点 b.*部分.*良好.*下次复习.*观点 a.*未命中.*良好/,
    );
    expect(html).toContain('data-verdict-tone="hit"');
    expect(html).toContain('data-verdict-tone="partial"');
    expect(html).toContain('data-verdict-tone="missed"');
    expect(html).toContain('--qiandu-ok-bg');
    expect(html).toContain('--qiandu-warn-bg');
    expect(html).toContain('--qiandu-danger-bg');
    for (const hidden of [
      '82 分',
      '64 分',
      '35 分',
      '未评估',
      'data-mastery-color',
    ])
      expect(html).not.toContain(hidden);
  });
  it('renders confirmed checkpoint summaries with verdicts, ratings and disabled state without mastery score badges', () => {
    const item: CheckpointItemView = {
      ...draft,
      status: 'answered',
      confirmedSummary: {
        eventId: 'event',
        confirmedAt: '2026-12-20T12:00:00Z',
        stateWrite: true,
        finalRating: 'good',
        pointJudgments: points.map(({ objectId, statement, verdict }) => ({
          objectId,
          statement,
          verdict,
        })),
        results: [
          {
            objectId: 'z',
            finalStatus: 'judged',
            finalRating: 'good',
            ratingSource: 'user_confirmed',
            dueAt: '2026-12-21T12:00:00Z',
            masteryScore: 82,
            masteryColor: 'green',
            stateWrite: true,
          },
          {
            objectId: 'b',
            finalStatus: 'judged',
            finalRating: 'hard',
            ratingSource: 'user_confirmed',
            dueAt: '2026-12-19T12:00:00Z',
            masteryScore: 64,
            masteryColor: 'yellow',
            stateWrite: true,
          },
          {
            objectId: 'a',
            finalStatus: 'disabled',
            finalRating: null,
            ratingSource: null,
            dueAt: null,
            masteryScore: null,
            masteryColor: 'gray',
            stateWrite: false,
          },
        ],
      },
    };
    const html = renderToStaticMarkup(
      createElement(FinalCheckpointSummary, { item }),
    );
    expect(html).toMatch(/观点 z.*命中.*良好.*下次复习/);
    expect(html).toMatch(/观点 b.*部分.*吃力.*下次复习/);
    expect(html).toMatch(/观点 a.*未命中.*不计入复习/);
    for (const hidden of ['82 分', '64 分', '未评估', 'data-mastery-color'])
      expect(html).not.toContain(hidden);
  });
  it('renders each judgment and source in order before adjustment controls open', () => {
    const html = renderToStaticMarkup(
      createElement(CheckpointVerdictConfirm, {
        bookId: 'book',
        questionId: 'graded',
        verdict,
        busy: false,
        onJump: () => undefined,
        onConfirm: () => undefined,
      }),
    );
    expect(html.match(/data-point="[^"]+"/g)).toEqual([
      'data-point="z"',
      'data-point="b"',
      'data-point="a"',
    ]);
    expect(html).toMatch(
      /观点 z.*命中.*良好.*下次复习.*观点 b.*部分.*观点 a.*未命中/,
    );
    expect(html.match(/证据原文/g)).toHaveLength(3);
    expect(html.match(/定位原文/g)).toHaveLength(3);
    expect(html).toContain('逐点调整');
    expect(html).not.toContain('全部下调一档');
    expect(html).not.toContain('这个不用记');
    expect(html).not.toContain('data-mastery-color');
    expect(html).not.toContain('未评估');
  });
  it('retains a draft through hints and clears its todo dot after a full answer', () => {
    const drafts = checkpointDraftsAfter(
      { other: 'saved' },
      { ...draft, hintLevel: 'half_answer' },
      'edited',
    );
    expect(drafts.draft).toBe('edited');
    expect(checkpointCues([draft], 1, [], drafts).hasTodo).toBe(true);
    const rescued: CheckpointItemView = {
      ...draft,
      status: 'rescued',
      hintLevel: 'full_answer',
      draftAnswerText: '',
    };
    const cleared = checkpointDraftsAfter(drafts, rescued, 'edited');
    expect(cleared.draft).toBeUndefined();
    expect(cleared.other).toBe('saved');
    expect(checkpointCues([rescued], 4, [], cleared)).toEqual({
      ready: undefined,
      hasTodo: false,
    });
  });
  it('offers the composer for drafts and excludes rescued or finalized checkpoints from re-answer', () => {
    expect(checkpointPhase(draft)).toBe('answer');
    expect(recoverCheckpoint([draft], new Set())).toEqual({
      selected: 'draft',
      openCompanion: false,
    });
    for (const status of ['rescued', 'answered', 'skipped'] as const) {
      const item = { ...draft, status };
      expect(checkpointPhase(item)).toBe(status);
      expect(recoverCheckpoint([item], new Set()).selected).toBeNull();
    }
  });
  it('keeps a confirmed checkpoint answered while a practice thread holds a pending verdict', () => {
    const confirmed: CheckpointItemView = {
      ...draft,
      questionId: 'practiced',
      status: 'answered',
      draftAnswerText: '',
      confirmedSummary: {
        eventId: 'confirmed-event',
        confirmedAt: '2026-12-20T12:00:00Z',
        stateWrite: true,
        finalRating: 'good',
        pointJudgments: points.map(({ objectId, statement, verdict }) => ({
          objectId,
          statement,
          verdict,
        })),
        results: [],
      },
      threads: [
        {
          id: 'thread-1',
          seq: 1,
          title: '对话 1',
          parentThreadId: null,
          forkedBeforeMessageId: null,
          isConfirmed: true,
          pendingVerdict: null,
          confirmedSummary: null,
          messages: [],
          createdAt: '2026-12-20T12:00:00Z',
          updatedAt: '2026-12-20T12:00:00Z',
        },
        {
          id: 'thread-2',
          seq: 2,
          title: '对话 2',
          parentThreadId: null,
          forkedBeforeMessageId: null,
          isConfirmed: false,
          pendingVerdict: { ...verdict, eventId: 'practice-event' },
          confirmedSummary: null,
          messages: [],
          createdAt: '2026-12-21T12:00:00Z',
          updatedAt: '2026-12-21T12:00:00Z',
        },
      ],
      activeThreadId: 'thread-2',
      confirmedThreadId: 'thread-1',
    };
    expect(checkpointPhase(confirmed)).toBe('answered');
    expect(recoverCheckpoint([confirmed], new Set())).toEqual({
      selected: null,
      openCompanion: false,
    });
    expect(checkpointCues([confirmed], 4).ready).toBeUndefined();
    // Unsent thread drafts keep the sidebar todo dot without a verdict.
    expect(
      checkpointCues([confirmed], 4, [], {
        'practiced:thread-2': '还没发送的补充',
      }).hasTodo,
    ).toBe(true);
    expect(
      checkpointCues([confirmed], 4, [], {
        'practiced:thread-2': '   ',
        'practice:thread-2': '另一个检查点',
      }).hasTodo,
    ).toBe(false);
    const unconfirmed: CheckpointItemView = {
      ...confirmed,
      status: 'answering',
      confirmedSummary: null,
      confirmedThreadId: null,
      threads: confirmed.threads.map((thread) => ({
        ...thread,
        isConfirmed: false,
      })),
    };
    expect(checkpointPhase(unconfirmed)).toBe('pending');
    expect(recoverCheckpoint([unconfirmed], new Set())).toEqual({
      selected: 'practiced',
      openCompanion: true,
    });
    expect(checkpointCues([unconfirmed], 4).ready).toBe(unconfirmed);
  });
  it('hides the confirmed summary thought block when the thread already shows it', () => {
    const item: CheckpointItemView = {
      ...draft,
      status: 'answered',
      confirmedSummary: {
        eventId: 'event',
        confirmedAt: '2026-12-20T12:00:00Z',
        stateWrite: true,
        finalRating: 'good',
        thought: '逐点核对回答与原文。',
        pointJudgments: [],
        results: [],
      },
    };
    const withThought = renderToStaticMarkup(
      createElement(FinalCheckpointSummary, { item }),
    );
    expect(withThought).toContain('data-thought-block');
    const withoutThought = renderToStaticMarkup(
      createElement(FinalCheckpointSummary, { item, showThought: false }),
    );
    expect(withoutThought).not.toContain('data-thought-block');
    expect(withoutThought).toContain('已作答 · 判定已确认');
  });
  it('opens once per recovered verdict and keeps a return cue away from the cluster end', () => {
    const pending: CheckpointItemView = {
      ...draft,
      questionId: 'graded',
      pendingVerdict: verdict,
    };
    const opened = new Set<string>();
    const items = [draft, pending];
    expect(recoverCheckpoint(items, opened)).toEqual({
      selected: 'graded',
      openCompanion: true,
    });
    expect(recoverCheckpoint(items, opened).openCompanion).toBe(false);
    expect(
      recoverCheckpoint(
        [{ ...pending, pendingVerdict: { ...verdict, eventId: 'next' } }],
        opened,
      ).openCompanion,
    ).toBe(true);
    expect(checkpointCues([draft], 4).ready).toBe(draft);
    expect(checkpointCues(items, 4).ready).toBe(pending);
    const { ready } = checkpointCues(items, 1);
    expect(ready).toBe(pending);
    const renderCue = (sidebarOpen: boolean) =>
      renderToStaticMarkup(
        createElement(ClusterReadyCue, {
          controller: { ready, busy: null, errors: {}, run: async () => false },
          open: () => undefined,
          sidebarOpen,
        }),
      );
    expect(renderCue(true)).toBe('');
    expect(renderCue(false)).toMatch(/检查点待确认.*继续确认 \(Alt\+C\)/);
    expect(renderCue(false)).not.toContain('稍后');
  });
});
