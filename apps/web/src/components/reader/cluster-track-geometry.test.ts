import { describe, expect, it } from 'vitest';
import type { QuoteAnchor } from '@qiandu/shared';
import {
  focusedClusterRanges,
  pageSpan,
  chapterEdgeGeometry,
} from './cluster-track-geometry.ts';

function anchor(physicalPage: number, startOffset: number): QuoteAnchor {
  return {
    kind: 'quote',
    physicalPage,
    printedPage: String(physicalPage),
    layerType: 'native',
    startOffset,
    endOffset: startOffset + 10,
    quote: 'first line',
    contextBefore: '',
    contextAfter: '',
  };
}
const first = {
  questionId: 'one',
  startAnchor: anchor(3, 10),
  endAnchor: anchor(5, 60),
  unitIds: ['a', 'b'],
};
const second = {
  questionId: 'two',
  startAnchor: anchor(5, 80),
  endAnchor: anchor(6, 70),
  unitIds: ['c'],
};

function focus(overrides: Partial<Parameters<typeof focusedClusterRanges>[0]>) {
  return focusedClusterRanges({
    checkpoints: [],
    currentPage: 4,
    currentUnitId: null,
    selectedQuestionId: null,
    sidebarOpen: false,
    activeTab: 'companion',
    companionView: 'pre_reading',
    blocked: false,
    ...overrides,
  });
}

describe('argument cluster tracks', () => {
  it('uses measured boundary lines and continues through intervening pages only', () => {
    const range = focus({ checkpoints: [first], currentPage: 4 })[0]!;
    const span = (page: number) =>
      pageSpan(range, page, (_anchor, edge) => (edge === 'top' ? 0.18 : 0.65));
    expect(span(2)).toBeNull();
    expect(span(3)).toMatchObject({
      topFraction: 0.18,
      bottomFraction: 0.96,
      startsOnPage: true,
      continuesFromPrevPage: false,
      continuesToNextPage: true,
    });
    expect(span(4)).toMatchObject({
      topFraction: 0.04,
      bottomFraction: 0.96,
      startsOnPage: false,
      continuesFromPrevPage: true,
      continuesToNextPage: true,
    });
    expect(span(5)).toMatchObject({
      topFraction: 0.04,
      bottomFraction: 0.65,
      startsOnPage: false,
      continuesFromPrevPage: true,
      continuesToNextPage: false,
    });
    expect(span(6)).toBeNull();
  });
  it('uses resolved checkpoint boundaries and clamps off-page coordinates', () => {
    const range = focus({
      checkpoints: [
        { ...first, startAnchor: anchor(4, 0), endAnchor: anchor(4, 80) },
      ],
      currentPage: 4,
    })[0]!;
    expect(range.start).toEqual(anchor(4, 0));
    expect(range.end).toEqual(anchor(4, 80));
    expect(
      pageSpan(range, 4, (_anchor, edge) => (edge === 'top' ? -1 : 1.1)),
    ).toMatchObject({ topFraction: 0.04, bottomFraction: 0.96 });
  });
  it('derives cluster numbers from the original list before dropping invalid anchors', () => {
    const missingStart = {
      questionId: 'missing',
      startAnchor: null,
      endAnchor: anchor(4, 0),
      unitIds: ['a'],
    };
    const reversed = {
      ...first,
      questionId: 'reversed',
      startAnchor: anchor(5, 0),
      endAnchor: anchor(4, 0),
    };
    const selected = focus({
      checkpoints: [missingStart, reversed, first, second],
      currentPage: 4,
      selectedQuestionId: 'one',
      sidebarOpen: true,
      companionView: 'checkpoint',
    });
    expect(
      selected.map((range) => [range.questionId, range.clusterNumber]),
    ).toEqual([['one', 3]]);
    const closed = focus({
      checkpoints: [missingStart, reversed, first],
      currentPage: 4,
    });
    expect(closed.map((range) => range.clusterNumber)).toEqual([3]);
  });
  it('shows only the selected checkpoint cluster while the companion is open', () => {
    const selected = focus({
      checkpoints: [first, second],
      currentPage: 5,
      selectedQuestionId: 'two',
      sidebarOpen: true,
      companionView: 'checkpoint',
    });
    expect(selected.map((range) => range.questionId)).toEqual(['two']);
    expect(selected[0]?.isCurrentActive).toBe(true);
    expect(selected[0]?.clusterNumber).toBe(2);
    expect(
      focus({
        checkpoints: [first, second],
        currentPage: 1,
        selectedQuestionId: 'two',
        sidebarOpen: true,
        companionView: 'checkpoint',
      }).map((range) => range.questionId),
    ).toEqual(['two']);
    expect(
      focus({
        checkpoints: [first, second],
        currentPage: 5,
        selectedQuestionId: null,
        sidebarOpen: true,
        companionView: 'checkpoint',
      }),
    ).toEqual([]);
  });
  it('hides every range for pre-reading, post-reading, consolidation and notes tab', () => {
    for (const companionView of [
      'pre_reading',
      'post_reading',
      'consolidation',
    ] as const) {
      expect(
        focus({
          checkpoints: [first, second],
          currentPage: 5,
          selectedQuestionId: 'one',
          sidebarOpen: true,
          companionView,
        }),
      ).toEqual([]);
    }
    expect(
      focus({
        checkpoints: [first, second],
        currentPage: 5,
        selectedQuestionId: 'one',
        sidebarOpen: true,
        activeTab: 'notes',
        companionView: 'checkpoint',
      }),
    ).toEqual([]);
  });
  it('suppresses every range while rebinding or without checkpoint capability', () => {
    expect(
      focus({
        checkpoints: [first, second],
        currentPage: 5,
        selectedQuestionId: 'one',
        sidebarOpen: true,
        companionView: 'checkpoint',
        blocked: true,
      }),
    ).toEqual([]);
    expect(
      focus({ checkpoints: [first, second], currentPage: 5, blocked: true }),
    ).toEqual([]);
  });
  it('renders one current-page cluster when the drawer is closed, preferring the current unit', () => {
    expect(
      focus({
        checkpoints: [first, second],
        currentPage: 5,
        currentUnitId: 'c',
      }),
    ).toMatchObject([
      { questionId: 'two', clusterNumber: 2, isCurrentActive: true },
    ]);
    expect(
      focus({
        checkpoints: [first, second],
        currentPage: 5,
        currentUnitId: null,
      }),
    ).toMatchObject([{ questionId: 'one', clusterNumber: 1 }]);
    expect(
      focus({
        checkpoints: [first, second],
        currentPage: 4,
        currentUnitId: 'c',
        selectedQuestionId: 'two',
      }),
    ).toMatchObject([{ questionId: 'one', clusterNumber: 1 }]);
    expect(focus({ checkpoints: [first, second], currentPage: 9 })).toEqual([]);
  });
  it('maps chapter-relative edge taps to the question and its first unit, with a page triangle', () => {
    const ranges = [
      focus({ checkpoints: [first, second], currentPage: 4 })[0]!,
      focus({
        checkpoints: [first, second],
        currentPage: 5,
        currentUnitId: 'c',
      })[0]!,
    ];
    const { segments, triangle } = chapterEdgeGeometry(
      ranges,
      { startPhysicalPage: 3, endPhysicalPage: 6 },
      5,
      () => 100,
    );
    expect(triangle).toBe(0.625);
    expect(segments[0]).toMatchObject({
      clusterNumber: 1,
      topFraction: 0.025,
      bottomFraction: 0.675,
    });
    expect(segments[1]).toMatchObject({
      clusterNumber: 2,
      topFraction: 0.7,
      bottomFraction: 0.95,
    });
    const target = segments.find(
      (segment) =>
        segment.topFraction <= 0.91 && segment.bottomFraction >= 0.91,
    );
    expect(target).toMatchObject({
      questionId: 'two',
      start: second.startAnchor,
    });
  });
});
