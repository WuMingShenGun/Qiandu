import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CheckpointItemView,
  PendingCheckpointVerdict,
  QuoteAnchor,
} from '@qiandu/shared';
import {
  formatCompanionView,
  parseCompanionView,
  readCompanionFocus,
  writeCompanionFocus,
  readCompanionView,
  readSidebarTab,
  resetSidebarPositionMemoryForTests,
  resolveInitialCompanionView,
  resolvePostViewValidation,
  writeCompanionView,
  writeSidebarTab,
} from './reader-sidebar-storage.ts';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    data,
  };
}

const anchor: QuoteAnchor = {
  kind: 'quote',
  physicalPage: 2,
  printedPage: '2',
  layerType: 'native',
  startOffset: 0,
  endOffset: 4,
  quote: '证据原文',
  contextBefore: '',
  contextAfter: '',
};

const verdict = (eventId: string): PendingCheckpointVerdict => ({
  eventId,
  modelUsed: 'learn',
  providerName: 'provider',
  reasoningLevel: null,
  wholeSuggestedRating: 'good',
  overallFeedback: 'ok',
  pointJudgments: [],
  previewDueByObjectId: {},
});

function makeItem(
  questionId: string,
  overrides: Partial<CheckpointItemView> = {},
): CheckpointItemView {
  return {
    questionId,
    questionType: 'cluster_checkpoint',
    clusterId: `cluster-${questionId}`,
    clusterClaim: `claim-${questionId}`,
    stale: false,
    status: 'previewing',
    unitIds: [],
    startAnchor: anchor,
    endAnchor: anchor,
    stem: `stem-${questionId}`,
    coverageObjects: [
      {
        objectId: `obj-${questionId}`,
        statement: `statement-${questionId}`,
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
    confirmedSummary: null,
    rescueExplanation: null,
    threads: [],
    activeThreadId: null,
    confirmedThreadId: null,
    ...overrides,
  };
}

describe('reader-sidebar-storage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetSidebarPositionMemoryForTests();
  });

  it.each([
    '{',
    '{}',
    'null',
    '{"chapterId":"a","subView":"post_reading"}',
    '{"chapterId":"","updatedAtMs":1,"subView":"pre_reading"}',
    '{"chapterId":"a","updatedAtMs":1,"subView":"cluster:"}',
  ])('ignores malformed focus %s', (raw) => {
    vi.stubGlobal(
      'localStorage',
      createMemoryStorage({ 'qiandu:reader-companion-focus:v1:a': raw }),
    );
    expect(readCompanionFocus('a')).toBeNull();
  });

  it.each([
    undefined,
    {
      getItem: () => null,
      setItem: () => {
        throw Error('quota');
      },
    },
    {
      getItem: () => {
        throw Error('security');
      },
      setItem: () => {
        throw Error('security');
      },
    },
  ])('keeps focus until reset when storage is unavailable (%o)', (storage) => {
    vi.stubGlobal('localStorage', storage);
    const focus = { chapterId: 'a', subView: 'post_reading' };
    writeCompanionFocus('book', focus);
    expect(readCompanionFocus('book')).toMatchObject(focus);
    resetSidebarPositionMemoryForTests();
    expect(readCompanionFocus('book')).toBeNull();
  });

  it('stores the timestamped book focus separately from chapter views', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const focus = { chapterId: 'ch-2', subView: 'cluster:q-1' };
    writeCompanionView('a', 'ch-1', { kind: 'post_reading' });
    const before = Date.now();
    writeCompanionFocus('a', focus);
    const stored = readCompanionFocus('a');
    expect(stored).toMatchObject(focus);
    expect(stored?.updatedAtMs).toBeGreaterThanOrEqual(before);
    expect(stored?.updatedAtMs).toBeLessThanOrEqual(Date.now());
    expect(storage.getItem('qiandu:reader-companion-focus:v1:a')).toBe(
      JSON.stringify(stored),
    );
    expect(storage.getItem('qiandu:reader-companion-view:v1:a:ch-1')).toBe(
      'post_reading',
    );
    expect(readCompanionFocus('b')).toBeNull();
  });

  it('persists top-level sidebar tab per book and rejects invalid values', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    expect(readSidebarTab('book-a')).toBeNull();
    expect(writeSidebarTab('book-a', 'dialogue')).toBe('dialogue');
    expect(writeSidebarTab('book-b', 'notes')).toBe('notes');
    expect(readSidebarTab('book-a')).toBe('dialogue');
    expect(readSidebarTab('book-b')).toBe('notes');

    storage.data.set('qiandu:reader-sidebar-tab:v1:book-a', 'bogus');
    expect(readSidebarTab('book-a')).toBeNull();
  });

  it('serializes, parses, and persists companion sub-views per (book, chapter)', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    expect(formatCompanionView({ kind: 'pre_reading' })).toBe('pre_reading');
    expect(formatCompanionView({ kind: 'cluster', questionId: 'q-2' })).toBe(
      'cluster:q-2',
    );
    expect(formatCompanionView({ kind: 'post_reading' })).toBe('post_reading');
    expect(formatCompanionView({ kind: 'consolidation' })).toBe(
      'consolidation',
    );

    expect(parseCompanionView('pre_reading')).toEqual({ kind: 'pre_reading' });
    expect(parseCompanionView('cluster:q-2')).toEqual({
      kind: 'cluster',
      questionId: 'q-2',
    });
    expect(parseCompanionView('post_reading')).toEqual({
      kind: 'post_reading',
    });
    expect(parseCompanionView('consolidation')).toEqual({
      kind: 'consolidation',
    });
    expect(parseCompanionView('cluster:')).toBeNull();
    expect(parseCompanionView('unknown')).toBeNull();
    expect(parseCompanionView(null)).toBeNull();

    writeCompanionView('book-a', 'ch-1', { kind: 'cluster', questionId: 'q2' });
    writeCompanionView('book-a', 'ch-2', { kind: 'post_reading' });
    writeCompanionView('book-b', 'ch-1', { kind: 'pre_reading' });

    expect(readCompanionView('book-a', 'ch-1')).toEqual({
      kind: 'cluster',
      questionId: 'q2',
    });
    expect(readCompanionView('book-a', 'ch-2')).toEqual({
      kind: 'post_reading',
    });
    expect(readCompanionView('book-b', 'ch-1')).toEqual({
      kind: 'pre_reading',
    });
  });

  it('degrades silently to in-memory maps when localStorage throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    });

    expect(readSidebarTab('book-a')).toBeNull();
    expect(writeSidebarTab('book-a', 'notes')).toBe('notes');
    expect(readSidebarTab('book-a')).toBe('notes');

    expect(readCompanionView('book-a', 'ch-1')).toBeNull();
    writeCompanionView('book-a', 'ch-1', { kind: 'post_reading' });
    expect(readCompanionView('book-a', 'ch-1')).toEqual({
      kind: 'post_reading',
    });
  });

  it('prioritizes unseen pending verdict > valid persisted view > default recovery', () => {
    const q1Pending = makeItem('q1', {
      status: 'answering',
      pendingVerdict: verdict('ev-1'),
    });
    const q2Draft = makeItem('q2', {
      status: 'answering',
      draftAnswerText: 'unfinished draft',
    });
    const items = [q1Pending, q2Draft];

    // 1. Unseen pending verdict overrides persisted cluster/post_reading view.
    const opened = new Set<string>();
    expect(
      resolveInitialCompanionView({
        items,
        openedEvents: opened,
        persisted: { kind: 'post_reading' },
      }),
    ).toEqual({
      selected: 'q1',
      postViewStage: null,
      openCompanion: true,
      shouldPersist: { kind: 'cluster', questionId: 'q1' },
    });
    expect(opened.has('ev-1')).toBe(true);

    // 2. Once seen, valid persisted sub-view wins over pending[0] / draft fallback.
    expect(
      resolveInitialCompanionView({
        items,
        openedEvents: opened,
        persisted: { kind: 'post_reading' },
      }),
    ).toEqual({
      selected: null,
      postViewStage: 'post_reading',
      openCompanion: false,
      shouldPersist: null,
    });

    expect(
      resolveInitialCompanionView({
        items,
        openedEvents: opened,
        persisted: { kind: 'cluster', questionId: 'q2' },
      }),
    ).toEqual({
      selected: 'q2',
      postViewStage: null,
      openCompanion: false,
      shouldPersist: null,
    });

    expect(
      resolveInitialCompanionView({
        items,
        openedEvents: opened,
        persisted: { kind: 'pre_reading' },
      }),
    ).toEqual({
      selected: null,
      postViewStage: null,
      openCompanion: false,
      shouldPersist: null,
    });

    expect(
      resolveInitialCompanionView({
        items,
        openedEvents: opened,
        persisted: { kind: 'consolidation' },
      }),
    ).toEqual({
      selected: null,
      postViewStage: 'consolidation',
      openCompanion: false,
      shouldPersist: null,
    });

    // 3. Invalid persisted cluster falls back to default recovery order (pending -> draft -> pre_reading).
    expect(
      resolveInitialCompanionView({
        items,
        openedEvents: opened,
        persisted: { kind: 'cluster', questionId: 'deleted-q' },
      }),
    ).toEqual({
      selected: 'q1',
      postViewStage: null,
      openCompanion: false,
      shouldPersist: null,
    });

    expect(
      resolveInitialCompanionView({
        items: [q2Draft],
        openedEvents: new Set<string>(),
        persisted: null,
      }),
    ).toEqual({
      selected: 'q2',
      postViewStage: null,
      openCompanion: false,
      shouldPersist: null,
    });
  });

  it('defers post-view fallback validation until checkpoints finish loading and clears stale post views', () => {
    expect(
      resolvePostViewValidation({
        stage: 'post_reading',
        hasConsolidation: false,
        hasPost: false,
        checkpointsLoading: true,
      }),
    ).toBe('defer');

    expect(
      resolvePostViewValidation({
        stage: 'consolidation',
        hasConsolidation: false,
        hasPost: false,
        checkpointsLoading: true,
      }),
    ).toBe('defer');

    expect(
      resolvePostViewValidation({
        stage: 'post_reading',
        hasConsolidation: false,
        hasPost: false,
        checkpointsLoading: false,
      }),
    ).toBe('clear');

    expect(
      resolvePostViewValidation({
        stage: 'consolidation',
        hasConsolidation: false,
        hasPost: true,
        checkpointsLoading: false,
      }),
    ).toBe('post_reading');

    expect(
      resolvePostViewValidation({
        stage: 'consolidation',
        hasConsolidation: false,
        hasPost: false,
        checkpointsLoading: false,
      }),
    ).toBe('clear');

    expect(
      resolvePostViewValidation({
        stage: 'consolidation',
        hasConsolidation: true,
        hasPost: true,
        checkpointsLoading: false,
      }),
    ).toBe('keep');

    // Persisting pre_reading on dismiss prevents stale post_reading from resurrecting on reload.
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    writeCompanionView('book-a', 'ch-1', { kind: 'post_reading' });
    writeCompanionView('book-a', 'ch-1', { kind: 'pre_reading' });
    expect(
      resolveInitialCompanionView({
        items: [],
        openedEvents: new Set<string>(),
        persisted: readCompanionView('book-a', 'ch-1'),
      }),
    ).toEqual({
      selected: null,
      postViewStage: null,
      openCompanion: false,
      shouldPersist: null,
    });
  });
});
