import { describe, expect, it } from 'vitest';
import type { CompanionLessonAsset, QuoteAnchor } from '@qiandu/shared';
import {
  evaluateCompanionLessonRules,
  generateGatedCompanionLesson,
  parseStoredCompanionLesson,
  remapCompanionLessonIds,
  sortCompanionLessonClustersByBookOrder,
  type CompanionLessonRuleInput,
} from './companion-lesson-gate.ts';
import type {
  CompanionLessonDraft,
  CompanionLessonQcOutput,
} from './prep-companion-lesson-prompts.ts';

const pageText =
  'Active recall strengthens memory through practice. Repeated reading feels smooth but fades.';

const pageTexts: Record<number, string> = {
  1: pageText,
  2: 'Spaced retrieval extends retention.',
};

function resolveAnchor(input: {
  readonly physicalPage: number;
  readonly quote: string;
}): QuoteAnchor | null {
  const text = pageTexts[input.physicalPage];
  if (!text) return null;
  const index = text.indexOf(input.quote);
  if (index < 0 || !input.quote.trim()) return null;
  return {
    kind: 'quote',
    physicalPage: input.physicalPage,
    printedPage: String(input.physicalPage),
    layerType: 'native',
    startOffset: index,
    endOffset: index + input.quote.length,
    quote: input.quote,
    contextBefore: '',
    contextAfter: '',
  };
}

const c1 = 'c1';
const c2 = 'c2';

function orderedClusters() {
  return [
    {
      clusterKey: c1,
      claim: '主动回忆能巩固记忆。',
      unitIds: ['u1'],
      childObjects: [
        {
          objectId: 'o1',
          statement: '主动回忆能巩固记忆',
          objectType: 'claim',
          importance: 5,
          anchors: [{ physicalPage: 1, quote: pageText }],
        },
      ],
      anchors: [{ physicalPage: 1, quote: pageText }],
    },
    {
      clusterKey: c2,
      claim: '间隔提取能延长记忆保持。',
      unitIds: ['u2'],
      childObjects: [
        {
          objectId: 'o2',
          statement: '间隔提取能延长记忆保持',
          objectType: 'claim',
          importance: 4,
          anchors: [
            { physicalPage: 2, quote: 'Spaced retrieval extends retention.' },
          ],
        },
      ],
      anchors: [
        { physicalPage: 2, quote: 'Spaced retrieval extends retention.' },
      ],
    },
  ];
}

function readingUnits() {
  return [
    {
      unitId: 'u1',
      title: '回忆',
      startAnchor: {
        physicalPage: 1,
        quote: 'Active recall strengthens memory',
      },
      endAnchor: { physicalPage: 1, quote: 'through practice.' },
    },
    {
      unitId: 'u2',
      title: '间隔',
      startAnchor: {
        physicalPage: 2,
        quote: 'Spaced retrieval extends retention.',
      },
      endAnchor: {
        physicalPage: 2,
        quote: 'Spaced retrieval extends retention.',
      },
    },
  ];
}

function ruleInput(): CompanionLessonRuleInput {
  return {
    orderedClusters: orderedClusters(),
    readingUnits: readingUnits(),
    cognitiveArchetype: 'methodology',
    qaLanguage: 'zh',
    chapterContextPrefix: '',
    resolve: resolveAnchor,
  };
}

function clusterDraft(
  clusterKey: string,
  unitId: string,
): CompanionLessonDraft['clusters'][number] {
  return {
    clusterKey,
    teaser: '为什么只靠重读总觉得已经记住了？',
    dilemmaCase: {
      prompt: '合上书后，为什么有些内容过几天还能脱口而出？',
      anchor: {
        physicalPage: 1,
        quote: 'Active recall strengthens memory through practice.',
      },
      antiSpoilerCheckNote: '隐去了主动提取促成长期保持的机制。',
    },
    commonMisconceptions: ['以为读得顺就等于记得牢。'],
    boundaryStressTests: ['如果学习时间很紧，只做一次回忆还够不够？'],
    unitBeatGuides: [
      {
        unitId,
        focusHint: '留意每次尝试回想时脑中浮现的线索。',
        anchor: {
          physicalPage: 1,
          quote: 'Active recall strengthens memory through practice.',
        },
      },
    ],
  };
}

function validDraft(): CompanionLessonDraft {
  return {
    contradictionMap: {
      coreQuestion: '怎样才能让学过的东西真正留存在长期记忆里？',
      targetMisconception: '读起来顺畅就说明已经掌握了。',
    },
    priorHook: {
      question: '要记住一段新材料，你平时更常怎么做？',
      options: [
        { key: 'A', label: '反复重读同一段' },
        { key: 'B', label: '合上书试着回想' },
        { key: 'C', label: '暂无直觉' },
      ],
    },
    clusters: [clusterDraft(c1, 'u1'), clusterDraft(c2, 'u2')],
  };
}

const passingQc: CompanionLessonQcOutput = {
  priorHookVerdict: {
    answerableFromBook: true,
    noAnswerLeakage: true,
    guessableBeforeReading: true,
    textAnswerable: true,
    reason: '未剧透且可凭直觉作答。',
  },
  clusterVerdicts: [
    {
      clusterKey: c1,
      answerableFromBook: true,
      noAnswerLeakage: true,
      dilemmaNoSpoiler: true,
      textAnswerable: true,
      reason: null,
    },
    {
      clusterKey: c2,
      answerableFromBook: true,
      noAnswerLeakage: true,
      dilemmaNoSpoiler: true,
      textAnswerable: true,
      reason: null,
    },
  ],
};

describe('companion lesson deterministic rule gate', () => {
  it('accepts a spoiler-free, ordered, anchor-verified draft and resolves full quote anchors', () => {
    const { result, hasContent } = evaluateCompanionLessonRules(
      validDraft(),
      ruleInput(),
    );
    expect(hasContent).toBe(true);
    expect(result.orderValid).toBe(true);
    expect(result.orderedClusterIds).toEqual([c1, c2]);
    expect(result.issues).toEqual([]);
    expect(result.contradictionMap).toEqual({
      coreQuestion: '怎样才能让学过的东西真正留存在长期记忆里？',
      targetMisconception: '读起来顺畅就说明已经掌握了。',
    });
    expect(result.priorHook?.options).toHaveLength(3);
    const first = result.clusters.get(c1)!;
    expect(first.coreOk).toBe(true);
    expect(first.dilemmaCase?.anchor).toMatchObject({
      kind: 'quote',
      physicalPage: 1,
      quote: 'Active recall strengthens memory through practice.',
    });
    expect(first.dilemmaCase?.anchor.startOffset).toBe(0);
    expect(first.unitBeatGuides[0]?.anchor.endOffset).toBe(
      'Active recall strengthens memory through practice.'.length,
    );
  });

  it('rejects meta-narrative framing in chapter, teaser, dilemma and focusHint fields', () => {
    const draft = validDraft();
    draft.contradictionMap = {
      coreQuestion: '本章的核心问题是什么？',
      targetMisconception: '作者认为读者都理解错了。',
    };
    draft.priorHook!.question = '作者提出这个观点想说明什么？';
    draft.clusters[0]!.teaser = '本章将揭晓关键答案。';
    draft.clusters[0]!.dilemmaCase.prompt = '文中这个案例说明了什么？';
    draft.clusters[0]!.unitBeatGuides[0]!.focusHint =
      'in this chapter you should notice the twist.';
    const { result } = evaluateCompanionLessonRules(draft, ruleInput());
    const codes = result.issues.map((issue) => issue.code);
    expect(codes).toContain('meta_narrative');
    expect(result.contradictionMap).toBeNull();
    expect(result.priorHook).toBeNull();
    expect(result.clusters.get(c1)?.teaser).toBeNull();
    expect(result.clusters.get(c1)?.dilemmaCase).toBeNull();
    expect(result.clusters.get(c1)?.unitBeatGuides).toEqual([]);
  });

  it('rejects forbidden internal terms including L1/L2, single 簇, 知识对象, FSRS and 检查点', () => {
    const draft = validDraft();
    draft.clusters[0]!.boundaryStressTests = [
      '请用 L1 论证簇 和 知识对象 以及 FSRS 检查点来作答。',
    ];
    draft.clusters[1]!.commonMisconceptions = [
      '把能力表 reading_unit 当成人话。',
    ];
    draft.clusters[1]!.dilemmaCase.prompt =
      '如果考官要求 Hard/Again/Easy 评级，你会怎么判断？';
    const { result } = evaluateCompanionLessonRules(draft, ruleInput());
    expect(
      result.issues.filter((issue) => issue.code === 'forbidden_internal_term'),
    ).toHaveLength(3);
    expect(result.clusters.get(c1)?.boundaryStressTests).toEqual([]);
    expect(result.clusters.get(c1)?.coreOk).toBe(false);
    expect(result.clusters.get(c2)?.commonMisconceptions).toEqual([]);
    expect(result.clusters.get(c2)?.dilemmaCase).toBeNull();
  });

  it('rejects bureaucratic templates and direct spoiler phrases or claim leaks', () => {
    const draft = validDraft();
    draft.clusters[0]!.dilemmaCase.prompt =
      '请从机制、边界与代价三个维度说明主动回忆为什么有效及其深远影响。';
    draft.clusters[0]!.teaser = '答案是主动回忆能巩固记忆。';
    draft.priorHook!.options[0]!.label = '主动回忆能巩固记忆';
    const { result } = evaluateCompanionLessonRules(draft, ruleInput());
    const codes = result.issues.map((issue) => issue.code);
    expect(codes).toContain('bureaucratic_style');
    expect(codes).toContain('spoiler_or_claim_leak');
    expect(result.priorHook).toBeNull();
    expect(result.clusters.get(c1)?.dilemmaCase).toBeNull();
    expect(result.clusters.get(c1)?.teaser).toBeNull();
  });

  it('flags unverifiable anchor quotes and out-of-order clusters', () => {
    const draft = validDraft();
    draft.clusters[0]!.dilemmaCase.anchor = {
      physicalPage: 1,
      quote: 'not present on this page',
    };
    draft.clusters[0]!.unitBeatGuides[0]!.anchor = {
      physicalPage: 2,
      quote: 'Active recall strengthens memory through practice.',
    };
    draft.clusters = [draft.clusters[1]!, draft.clusters[0]!];
    const { result } = evaluateCompanionLessonRules(draft, ruleInput());
    expect(result.orderValid).toBe(false);
    expect(
      result.issues.some((issue) => issue.code === 'cluster_order_invalid'),
    ).toBe(true);
    const first = result.clusters.get(c1)!;
    expect(first.orderOk).toBe(false);
    expect(first.coreOk).toBe(false);
    expect(first.issues.some((issue) => issue.code === 'invalid_anchor')).toBe(
      true,
    );
    expect(first.dilemmaCase).toBeNull();
    expect(first.unitBeatGuides).toEqual([]);
  });

  it('sorts clusters strictly by compareClustersByBookOrder earliest anchor', () => {
    const sorted = sortCompanionLessonClustersByBookOrder([
      {
        clusterKey: 'late',
        anchors: [
          {
            physicalPage: 4,
            startOffset: 0,
            endOffset: 10,
          },
        ],
      },
      {
        clusterKey: 'early',
        anchors: [
          {
            physicalPage: 2,
            startOffset: 5,
            endOffset: 9,
          },
        ],
      },
    ]);
    expect(sorted.map((cluster) => cluster.clusterKey)).toEqual([
      'early',
      'late',
    ]);
  });
});

describe('companion lesson gate orchestration and D75 degradation', () => {
  it('runs one targeted repair after a semantic spoiler verdict and persists the repaired draft', async () => {
    const first = validDraft();
    first.clusters[0]!.teaser = '提前剧透的悬念。';
    const repaired = validDraft();
    const repairInputs: Array<Record<string, unknown>> = [];
    let reviewCalls = 0;
    const asset = await generateGatedCompanionLesson(ruleInput(), {
      generate: async (input) => {
        repairInputs.push(input as unknown as Record<string, unknown>);
        if (input.repairTargets) return repaired;
        return first;
      },
      review: async () => {
        reviewCalls += 1;
        if (reviewCalls === 1)
          return {
            ...passingQc,
            clusterVerdicts: passingQc.clusterVerdicts.map((verdict) =>
              verdict.clusterKey === c1
                ? {
                    ...verdict,
                    dilemmaNoSpoiler: false,
                    reason: 'teaser leaks the conclusion',
                  }
                : verdict,
            ),
          };
        return passingQc;
      },
    });
    expect(repairInputs).toHaveLength(2);
    expect(repairInputs[1]?.repairTargets).toMatchObject({
      clusters: [
        {
          clusterKey: c1,
          reason: expect.stringContaining('teaser leaks the conclusion'),
        },
      ],
    });
    expect(reviewCalls).toBe(2);
    expect(asset?.orderedClusterIds).toEqual([c1, c2]);
    expect(asset?.clusters[c1]?.dilemmaCase?.prompt).toContain('合上书后');
    expect(asset?.clusters[c1]?.teaser).toBe(
      '为什么只靠重读总觉得已经记住了？',
    );
  });

  it('drops only the failing item after a second spoiler verdict without blocking other lesson items', async () => {
    let reviewCalls = 0;
    const asset = await generateGatedCompanionLesson(ruleInput(), {
      generate: async () => validDraft(),
      review: async () => {
        reviewCalls += 1;
        return {
          ...passingQc,
          clusterVerdicts: passingQc.clusterVerdicts.map((verdict) =>
            verdict.clusterKey === c1
              ? {
                  ...verdict,
                  dilemmaNoSpoiler: false,
                  reason: 'still spoils the mechanism',
                }
              : verdict,
          ),
        };
      },
    });
    expect(reviewCalls).toBe(2);
    expect(asset).not.toBeNull();
    expect(asset?.contradictionMap).not.toBeNull();
    expect(asset?.priorHook).not.toBeNull();
    expect(asset?.orderedClusterIds).toEqual([c1, c2]);
    expect(asset?.clusters[c1]?.dilemmaCase).toBeNull();
    expect(asset?.clusters[c1]?.teaser).toBe(
      '为什么只靠重读总觉得已经记住了？',
    );
    expect(asset?.clusters[c2]?.dilemmaCase).not.toBeNull();
  });

  it('drops a leaking priorHook and keeps the rest of the lesson', async () => {
    const asset = await generateGatedCompanionLesson(ruleInput(), {
      generate: async () => validDraft(),
      review: async () => ({
        priorHookVerdict: {
          answerableFromBook: true,
          noAnswerLeakage: false,
          guessableBeforeReading: true,
          textAnswerable: true,
          reason: 'option B reveals the mechanism',
        },
        clusterVerdicts: passingQc.clusterVerdicts,
      }),
    });
    expect(asset?.priorHook).toBeNull();
    expect(asset?.contradictionMap).not.toBeNull();
    expect(asset?.orderedClusterIds).toEqual([c1, c2]);
  });

  it('returns null when generation fails and propagates abort errors', async () => {
    const failed = await generateGatedCompanionLesson(ruleInput(), {
      generate: async () => {
        throw new Error('model unavailable');
      },
      review: async () => passingQc,
    });
    expect(failed).toBeNull();
    await expect(
      generateGatedCompanionLesson(ruleInput(), {
        generate: async () => {
          throw new DOMException('Canceled.', 'AbortError');
        },
        review: async () => passingQc,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('validates stored lesson JSON, remaps cluster ids and rejects malformed payloads', async () => {
    const asset = await generateGatedCompanionLesson(ruleInput(), {
      generate: async () => validDraft(),
      review: async () => passingQc,
    });
    expect(asset).not.toBeNull();
    const parsed = parseStoredCompanionLesson(JSON.stringify(asset));
    expect(parsed).toEqual(asset);
    const remapped = remapCompanionLessonIds(
      asset as CompanionLessonAsset,
      new Map([[c1, 'cluster-1']]),
    );
    expect(remapped.orderedClusterIds).toEqual(['cluster-1', c2]);
    expect(remapped.clusters['cluster-1']?.clusterId).toBe('cluster-1');
    expect(remapped.clusters[c1]).toBeUndefined();
    expect(parseStoredCompanionLesson(null)).toBeNull();
    expect(parseStoredCompanionLesson('{not json')).toBeNull();
    expect(
      parseStoredCompanionLesson(JSON.stringify({ lessonVersion: 2 })),
    ).toBeNull();
    const invalid = JSON.parse(JSON.stringify(asset)) as Record<
      string,
      unknown
    >;
    invalid.orderedClusterIds = ['missing-cluster'];
    expect(parseStoredCompanionLesson(invalid)).toBeNull();
  });
});
