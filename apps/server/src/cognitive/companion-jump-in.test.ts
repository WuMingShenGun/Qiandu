import { describe, expect, it } from 'vitest';
import {
  buildDeterministicJumpInView,
  detectJumpInIntent,
  selectJumpTargetFromPlan,
  type JumpTargetReady,
  type JumpUnitInfo,
} from './companion-jump-in.ts';
import { planCompanionChapter } from './companion-beat-planner.ts';
import type { ChapterRow, LoadedChapter } from './companion-store.ts';
import type { QuoteAnchor } from '@qiandu/shared';

function anchor(page: number, quote: string): QuoteAnchor {
  return {
    kind: 'quote',
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native',
    startOffset: 0,
    endOffset: quote.length,
    quote,
    contextBefore: '',
    contextAfter: '',
  };
}

function units(): JumpUnitInfo[] {
  return [
    { id: 'u1', unitIndex: 0, startPhysicalPage: 2, endPhysicalPage: 3 },
    { id: 'u2', unitIndex: 1, startPhysicalPage: 4, endPhysicalPage: 4 },
    { id: 'u3', unitIndex: 2, startPhysicalPage: 5, endPhysicalPage: 5 },
  ];
}

describe('natural language jump-in intent detection', () => {
  it('recognizes Chinese and English jump-in phrases and extracts explicit page numbers', () => {
    expect(detectJumpInIntent('我想从当前这页开始读')).toEqual({
      matched: true,
      explicitPhysicalPage: null,
    });
    expect(detectJumpInIntent('从这一页开始伴读')).toEqual({
      matched: true,
      explicitPhysicalPage: null,
    });
    expect(detectJumpInIntent('从第 42 页开始读')).toEqual({
      matched: true,
      explicitPhysicalPage: 42,
    });
    expect(detectJumpInIntent('直接从这页讲')).toEqual({
      matched: true,
      explicitPhysicalPage: null,
    });
    expect(detectJumpInIntent('Start reading from page 17')).toEqual({
      matched: true,
      explicitPhysicalPage: 17,
    });
    expect(detectJumpInIntent('我猜先删缓存后，旧值会被并发读回填')).toEqual({
      matched: false,
      explicitPhysicalPage: null,
    });
    expect(detectJumpInIntent('')).toEqual({
      matched: false,
      explicitPhysicalPage: null,
    });
  });
});

describe('jump target placement in sorted chapter plan', () => {
  const unitList = units();

  function clusterPlan() {
    return planCompanionChapter({
      clusters: [
        {
          id: 'c_late',
          clusterSeq: 0,
          claim: '后一论点',
          importance: 4,
          anchors: [anchor(5, '后一论点原文')],
          unitIds: ['u3'],
          objectIds: ['o3'],
        },
        {
          id: 'c_early',
          clusterSeq: 5,
          claim: '前一论点',
          importance: 5,
          anchors: [anchor(2, '前一论点原文')],
          unitIds: ['u1', 'u2'],
          objectIds: ['o1', 'o2'],
        },
      ],
      units: unitList.map((unit) => ({
        id: unit.id,
        unitIndex: unit.unitIndex,
        startAnchor: anchor(unit.startPhysicalPage, `${unit.id} start`),
        endAnchor: anchor(unit.endPhysicalPage, `${unit.id} end`),
        startPhysicalPage: unit.startPhysicalPage,
        endPhysicalPage: unit.endPhysicalPage,
      })),
      isolatedObjects: [],
    });
  }

  it('lands mid-chapter on the covering reading unit, sorted cluster and beat', () => {
    const selection = selectJumpTargetFromPlan({
      plan: clusterPlan(),
      units: unitList,
      physicalPage: 5,
    });
    expect(selection).toMatchObject({
      clusterIndex: 2,
      clusterTotal: 2,
      beatIndex: 1,
      beatTotal: 1,
      isChapterStart: false,
    });
    expect(selection?.cluster?.clusterId).toBe('c_late');
    expect(selection?.unitId).toBe('u3');
    expect(selection?.beat.startPhysicalPage).toBe(5);
  });

  it('treats the first beat of a chapter as a normal chapter opening', () => {
    const selection = selectJumpTargetFromPlan({
      plan: clusterPlan(),
      units: unitList,
      physicalPage: 3,
    });
    expect(selection?.cluster?.clusterId).toBe('c_early');
    expect(selection?.clusterIndex).toBe(1);
    expect(selection?.beatIndex).toBe(1);
    expect(selection?.unitId).toBe('u1');
    expect(selection?.isChapterStart).toBe(true);
  });

  it('falls back to the nearest reading unit and beat for zero-cluster chapters', () => {
    const plan = planCompanionChapter({
      clusters: [],
      units: unitList.map((unit) => ({
        id: unit.id,
        unitIndex: unit.unitIndex,
        startAnchor: anchor(unit.startPhysicalPage, `${unit.id} start`),
        endAnchor: anchor(unit.endPhysicalPage, `${unit.id} end`),
        startPhysicalPage: unit.startPhysicalPage,
        endPhysicalPage: unit.endPhysicalPage,
      })),
      isolatedObjects: [],
    });
    const inside = selectJumpTargetFromPlan({
      plan,
      units: unitList,
      physicalPage: 4,
    });
    expect(inside).toMatchObject({
      cluster: null,
      clusterIndex: null,
      clusterTotal: 0,
      beatIndex: 2,
      beatTotal: 3,
      unitId: 'u2',
      isChapterStart: false,
    });
    const nearest = selectJumpTargetFromPlan({
      plan,
      units: unitList,
      physicalPage: 9,
    });
    expect(nearest?.beatIndex).toBe(3);
    expect(nearest?.unitId).toBe('u3');
  });

  it('builds a deterministic two-sentence jump-in orientation with reading task for light mode', () => {
    const plan = clusterPlan();
    const selection = selectJumpTargetFromPlan({
      plan,
      units: unitList,
      physicalPage: 5,
    })!;
    const chapter: ChapterRow = {
      id: 'ch1',
      chapter_index: 0,
      title: '第一章 缓存一致性',
      start_physical_page: 2,
      end_physical_page: 5,
      prep_start_physical_page: 2,
      prep_end_physical_page: 5,
      section_kind: 'content',
      prep_enabled: 1,
    };
    const loaded: LoadedChapter = {
      chapter,
      plan,
      preReadingMap: null,
      companionLesson: null,
    };
    const target: JumpTargetReady = {
      kind: 'ready',
      chapter,
      loaded,
      selection,
      physicalPage: 5,
    };
    const standard = buildDeterministicJumpInView({
      target,
      intensity: 'standard',
      prerequisites: [],
      jumpCards: [],
    });
    expect(standard.phase).toBe('jump_in_intro');
    const sentences = standard.content
      .split('。')
      .filter((part) => part.trim());
    expect(sentences).toHaveLength(2);
    expect(standard.content).toContain('第一章 缓存一致性');
    expect(standard.content).toContain('后一论点');
    expect(standard.structuredPayload.jumpIn).toMatchObject({
      physicalPage: 5,
      clusterId: 'c_late',
      clusterIndex: 2,
      clusterTotal: 2,
      beatIndex: 1,
      beatTotal: 1,
    });
    expect(standard.structuredPayload.readingTask).toBeUndefined();

    const light = buildDeterministicJumpInView({
      target,
      intensity: 'light',
      prerequisites: [],
      jumpCards: [],
    });
    expect(light.phase).toBe('beat_reading');
    expect(light.structuredPayload.readingTask).toMatchObject({
      startPhysicalPage: 5,
      endPhysicalPage: 5,
      clusterIndex: 2,
      clusterTotal: 2,
      beatIndex: 1,
      beatTotal: 1,
      clusterId: 'c_late',
    });
    expect(light.content).toContain('我读完了');

    const coachLight = buildDeterministicJumpInView({
      target,
      intensity: 'light',
      trackMode: 'coach_explain',
      prerequisites: [],
      jumpCards: [],
    });
    expect(coachLight.phase).toBe('jump_in_intro');
    expect(coachLight.structuredPayload.readingTask).toBeUndefined();
    expect(coachLight.content).not.toContain('我读完了');
    expect(coachLight.structuredPayload.jumpIn).toMatchObject({
      physicalPage: 5,
      clusterId: 'c_late',
    });
  });
});
