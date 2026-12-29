import { describe, expect, it } from 'vitest';
import type { QuoteAnchor } from '@qiandu/shared';
import {
  planCompanionChapter,
  type CompanionPlannerCluster,
  type CompanionPlannerUnit,
} from './companion-beat-planner.ts';

function anchor(
  physicalPage: number,
  startOffset: number,
  endOffset: number,
): QuoteAnchor {
  return {
    kind: 'quote',
    physicalPage,
    printedPage: String(physicalPage),
    layerType: 'native',
    startOffset,
    endOffset,
    quote: `page-${physicalPage}-${startOffset}-${endOffset}`,
    contextBefore: '',
    contextAfter: '',
  };
}

function unit(
  id: string,
  unitIndex: number,
  startPage: number,
  endPage: number,
  orderIndex = unitIndex,
): CompanionPlannerUnit {
  return {
    id,
    unitIndex,
    startAnchor: anchor(startPage, orderIndex * 10, orderIndex * 10 + 8),
    endAnchor: anchor(endPage, orderIndex * 10 + 4, orderIndex * 10 + 8),
    startPhysicalPage: startPage,
    endPhysicalPage: endPage,
  };
}

function cluster(
  id: string,
  overrides: Partial<CompanionPlannerCluster> = {},
): CompanionPlannerCluster {
  return {
    id,
    clusterSeq: 0,
    claim: `claim-${id}`,
    importance: 3,
    anchors: [anchor(1, 0, 8)],
    unitIds: [],
    objectIds: [],
    ...overrides,
  };
}

describe('companion beat planner', () => {
  it('orders clusters strictly by earliest verifiable page, normalized offset, then cluster_seq', () => {
    const plan = planCompanionChapter({
      clusters: [
        cluster('late', {
          clusterSeq: 0,
          anchors: [anchor(9, 0, 8), anchor(6, 4, 8)],
        }),
        cluster('same-page-late', {
          clusterSeq: 1,
          anchors: [anchor(4, 60, 70)],
        }),
        cluster('same-page-later-seq', {
          clusterSeq: 5,
          anchors: [anchor(4, 12, 20)],
        }),
        cluster('seq-tie', {
          clusterSeq: 2,
          anchors: [anchor(4, 12, 20)],
        }),
      ],
      units: [],
      isolatedObjects: [],
    });
    expect(plan.mode).toBe('clusters');
    expect(plan.clusters.map((item) => item.clusterId)).toEqual([
      'seq-tie',
      'same-page-later-seq',
      'same-page-late',
      'late',
    ]);
  });

  it('splits a 1-unit cluster into a single beat carrying anchors and pages', () => {
    const source = unit('u1', 0, 2, 3);
    const plan = planCompanionChapter({
      clusters: [
        cluster('c1', {
          anchors: [source.startAnchor],
          unitIds: ['u1'],
        }),
      ],
      units: [source],
      isolatedObjects: [],
    });
    const beats = plan.clusters[0]!.beats;
    expect(beats).toHaveLength(1);
    expect(beats[0]).toEqual({
      beatIndex: 1,
      beatTotal: 1,
      startAnchor: source.startAnchor,
      endAnchor: source.endAnchor,
      startPhysicalPage: 2,
      endPhysicalPage: 3,
      unitId: 'u1',
      unitIds: ['u1'],
      isFinal: true,
    });
  });

  it('orders cluster units by unit_index and produces 1 beat per unit for 2 and 3 units', () => {
    const units = [
      unit('u3', 2, 5, 6),
      unit('u1', 0, 1, 2),
      unit('u2', 1, 3, 4),
    ];
    const two = planCompanionChapter({
      clusters: [cluster('c2', { unitIds: ['u2', 'u1'] })],
      units,
      isolatedObjects: [],
    }).clusters[0]!.beats;
    expect(two.map((beat) => beat.unitIds)).toEqual([['u1'], ['u2']]);
    expect(two.map((beat) => beat.startPhysicalPage)).toEqual([1, 3]);
    expect(two.map((beat) => beat.isFinal)).toEqual([false, true]);

    const three = planCompanionChapter({
      clusters: [cluster('c3', { unitIds: ['u3', 'u1', 'u2'] })],
      units,
      isolatedObjects: [],
    }).clusters[0]!.beats;
    expect(three.map((beat) => beat.unitIds)).toEqual([['u1'], ['u2'], ['u3']]);
    expect(three.map((beat) => beat.beatIndex)).toEqual([1, 2, 3]);
    expect(three.map((beat) => beat.beatTotal)).toEqual([3, 3, 3]);
    expect(three.map((beat) => beat.isFinal)).toEqual([false, false, true]);
    expect(three[2]!.startPhysicalPage).toBe(5);
    expect(three[2]!.endPhysicalPage).toBe(6);
  });

  it('evenly merges 4, 5, and 7 units into at most 3 contiguous beats while preserving spans', () => {
    const units = Array.from({ length: 7 }, (_, index) =>
      unit(`u${index + 1}`, index, index * 2 + 1, index * 2 + 2),
    );
    const beatsFor = (count: number) =>
      planCompanionChapter({
        clusters: [
          cluster('c', {
            unitIds: units.slice(0, count).map((item) => item.id),
          }),
        ],
        units,
        isolatedObjects: [],
      }).clusters[0]!.beats;

    const four = beatsFor(4);
    expect(four.map((beat) => beat.unitIds)).toEqual([
      ['u1', 'u2'],
      ['u3'],
      ['u4'],
    ]);
    expect(four.map((beat) => beat.startPhysicalPage)).toEqual([1, 5, 7]);
    expect(four.map((beat) => beat.endPhysicalPage)).toEqual([4, 6, 8]);
    expect(four.map((beat) => beat.startAnchor)).toEqual([
      units[0]!.startAnchor,
      units[2]!.startAnchor,
      units[3]!.startAnchor,
    ]);
    expect(four.map((beat) => beat.endAnchor)).toEqual([
      units[1]!.endAnchor,
      units[2]!.endAnchor,
      units[3]!.endAnchor,
    ]);
    expect(four.map((beat) => beat.beatIndex)).toEqual([1, 2, 3]);
    expect(four.every((beat) => beat.beatTotal === 3)).toBe(true);
    expect(four.map((beat) => beat.isFinal)).toEqual([false, false, true]);

    const five = beatsFor(5);
    expect(five.map((beat) => beat.unitIds)).toEqual([
      ['u1', 'u2'],
      ['u3', 'u4'],
      ['u5'],
    ]);

    const seven = beatsFor(7);
    expect(seven.map((beat) => beat.unitIds)).toEqual([
      ['u1', 'u2', 'u3'],
      ['u4', 'u5'],
      ['u6', 'u7'],
    ]);
    expect(seven.map((beat) => beat.startPhysicalPage)).toEqual([1, 7, 11]);
    expect(seven.map((beat) => beat.endPhysicalPage)).toEqual([6, 10, 14]);
  });

  it('falls back to overlapping units when unit_ids are missing and to a synthetic anchor beat when no units exist', () => {
    const units = [
      unit('u1', 0, 1, 2),
      unit('u2', 1, 3, 4),
      unit('u3', 2, 7, 8),
    ];
    const overlapping = planCompanionChapter({
      clusters: [
        cluster('c', {
          anchors: [anchor(3, 0, 8), anchor(4, 0, 8)],
          unitIds: [],
        }),
      ],
      units,
      isolatedObjects: [],
    }).clusters[0]!.beats;
    expect(overlapping.map((beat) => beat.unitIds)).toEqual([['u2']]);

    const synthetic = planCompanionChapter({
      clusters: [
        cluster('c2', {
          anchors: [anchor(10, 20, 30), anchor(8, 5, 9)],
          unitIds: [],
        }),
      ],
      units: [],
      isolatedObjects: [],
    }).clusters[0]!.beats;
    expect(synthetic).toEqual([
      {
        beatIndex: 1,
        beatTotal: 1,
        startAnchor: anchor(8, 5, 9),
        endAnchor: anchor(10, 20, 30),
        startPhysicalPage: 8,
        endPhysicalPage: 10,
        unitId: null,
        unitIds: [],
        isFinal: true,
      },
    ]);
  });

  it('degrades zero-cluster chapters with >=3 isolated objects into unit reading beats plus 1-2 high-importance single-point checks', () => {
    const units = [
      unit('u2', 1, 3, 4),
      unit('u1', 0, 1, 2),
      unit('u3', 2, 5, 6),
    ];
    const objects = [
      {
        id: 'o1',
        statement: 'low',
        importance: 2,
        anchors: [anchor(1, 0, 4)],
      },
      {
        id: 'o2',
        statement: 'mid',
        importance: 4,
        anchors: [anchor(3, 0, 4)],
      },
      {
        id: 'o3',
        statement: 'top',
        importance: 5,
        anchors: [anchor(5, 0, 4)],
      },
      {
        id: 'o4',
        statement: 'tie-late',
        importance: 4,
        anchors: [anchor(4, 0, 4)],
      },
    ];
    const plan = planCompanionChapter({
      clusters: [],
      units,
      isolatedObjects: objects,
    });
    expect(plan.mode).toBe('unit_reading_with_checks');
    expect(plan.clusters).toEqual([]);
    expect(plan.unitBeats.map((beat) => beat.unitId)).toEqual([
      'u1',
      'u2',
      'u3',
    ]);
    expect(plan.unitBeats.map((beat) => beat.beatIndex)).toEqual([1, 2, 3]);
    expect(plan.unitBeats.map((beat) => beat.beatTotal)).toEqual([3, 3, 3]);
    expect(plan.orphanChallenges).toEqual([
      {
        objectId: 'o3',
        statement: 'top',
        importance: 5,
        anchor: anchor(5, 0, 4),
      },
      {
        objectId: 'o2',
        statement: 'mid',
        importance: 4,
        anchor: anchor(3, 0, 4),
      },
    ]);
  });

  it('degrades zero-cluster chapters with <3 isolated objects to reading progress only without forced checks', () => {
    const plan = planCompanionChapter({
      clusters: [],
      units: [unit('u1', 0, 1, 2), unit('u2', 1, 3, 4)],
      isolatedObjects: [
        {
          id: 'o1',
          statement: 'one',
          importance: 5,
          anchors: [anchor(1, 0, 4)],
        },
        {
          id: 'o2',
          statement: 'two',
          importance: 5,
          anchors: [anchor(3, 0, 4)],
        },
      ],
    });
    expect(plan.mode).toBe('unit_reading_only');
    expect(plan.orphanChallenges).toEqual([]);
    expect(plan.unitBeats).toHaveLength(2);
    expect(plan.unitBeats[1]!.isFinal).toBe(true);

    const empty = planCompanionChapter({
      clusters: [],
      units: [],
      isolatedObjects: [],
    });
    expect(empty).toEqual({
      mode: 'unit_reading_only',
      clusters: [],
      unitBeats: [],
      orphanChallenges: [],
    });
  });
});
