import { expect, it } from 'vitest';
import type { QuoteAnchor } from '@qiandu/shared';
import {
  qualityGate,
  type ChapterContext,
  type ClusterKnowledgeObject,
} from './prep-quality-gate.ts';
import type { Generation } from './prep-schemas.ts';

const VALID_QUOTE = 'Active recall strengthens durable memory traces.';
const FAKE_QUOTE = 'Fabricated excerpt absent from source.';

function makeAnchor(quote = VALID_QUOTE, physicalPage = 1): QuoteAnchor {
  return {
    kind: 'quote',
    physicalPage,
    printedPage: String(physicalPage),
    layerType: 'native',
    startOffset: 0,
    endOffset: quote.length,
    quote,
    contextBefore: '',
    contextAfter: '',
  };
}

const resolveAnchor = (raw: { physicalPage: number; quote: string }) =>
  raw.quote === VALID_QUOTE ? makeAnchor(raw.quote, raw.physicalPage) : null;

function makeObjects(
  count: number,
  overrides: Partial<ClusterKnowledgeObject> = {},
): ClusterKnowledgeObject[] {
  return Array.from({ length: count }, (_, index) => ({
    objectId: `o${index + 1}`,
    statement: `Concept ${index + 1}`,
    anchors: [makeAnchor()],
    importance: Math.max(2, 5 - (index % 3)),
    objectType: 'concept',
    stateVersion: 1,
    ...overrides,
  }));
}

function makeContext(
  count = 6,
  overrides: Partial<ClusterKnowledgeObject> = {},
): ChapterContext {
  return {
    objects: makeObjects(count, overrides),
    units: [
      {
        unitId: 'u1',
        title: 'Unit 1',
        startAnchor: makeAnchor(),
        endAnchor: makeAnchor(),
      },
    ],
    prior: { objects: [], clusters: [] },
  };
}

function makeCluster(
  clusterKey: string,
  childObjectIds: string[],
  claim = `Claim for ${clusterKey}`,
  importance = 5,
): Generation['clusters'][number] {
  return {
    clusterKey,
    claim,
    importance,
    childObjectIds,
    unitIds: ['u1'],
    anchors: [{ physicalPage: 1, quote: VALID_QUOTE }],
  };
}

function makeQuestion(
  questionKey: string,
  questionType: Generation['questions'][number]['questionType'],
  coverageObjectIds: string[],
  clusterKey: string | null = null,
  overrides: Partial<Generation['questions'][number]> = {},
): Generation['questions'][number] {
  return {
    questionKey,
    questionType,
    clusterKey,
    stem:
      questionType === 'pre_reading'
        ? 'How might spacing affect long-term retention?'
        : `Explain ${questionKey}?`,
    answerPoints: coverageObjectIds.map((objectId) => ({
      objectId,
      text: `Answer point for ${objectId}`,
    })),
    coverageObjectIds,
    evidenceAnchors: [{ physicalPage: 1, quote: VALID_QUOTE }],
    ...overrides,
  };
}

function passAllVerdicts(questions: readonly { questionKey: string }[]) {
  return Promise.resolve(
    questions.map((question) => ({
      questionKey: question.questionKey,
      answerableFromBook: true,
      noAnswerLeakage: true,
      guessableBeforeReading: true,
      textAnswerable: true,
      reason: null,
    })),
  );
}

it('keeps all selected clusters and edges even when every cluster_checkpoint fails QC', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const c1 = makeCluster('c1', ids, 'First distinct claim');
  const c2 = makeCluster('c2', ids, 'Second distinct claim');
  const input: Generation = {
    clusters: [c1, c2],
    edges: [
      {
        source: 'c1',
        target: 'c2',
        edgeType: 'parallel',
        evidenceAnchor: { physicalPage: 1, quote: VALID_QUOTE },
      },
    ],
    questions: [
      makeQuestion('warm', 'pre_reading', [ids[0]!]),
      makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1'),
      makeQuestion('qc2', 'cluster_checkpoint', ids, 'c2'),
      ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
    ],
    stance: null,
  };

  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input,
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: async (questions) =>
      questions.map((q) => ({
        questionKey: q.questionKey,
        answerableFromBook: q.questionType !== 'cluster_checkpoint',
        noAnswerLeakage: true,
        guessableBeforeReading: true,
        textAnswerable: true,
        reason:
          q.questionType === 'cluster_checkpoint' ? 'unsupported claim' : null,
      })),
    repair: async () => ({
      clusters: [],
      edges: [],
      questions: [],
      stance: null,
    }),
  });

  expect(result.clusters).toHaveLength(2);
  expect(result.usableClusters).toHaveLength(0);
  expect(result.unusableClusters.map((c) => c.clusterKey).sort()).toEqual([
    'c1',
    'c2',
  ]);
  expect(result.edges).toHaveLength(1);
  expect(
    result.questions.filter((q) => q.questionType === 'cluster_checkpoint'),
  ).toHaveLength(0);
  expect(result.incomplete).toBe(true);
});

it('reports usableClusters=2 and unusableClusters=1 when 2 of 3 clusters have passing checkpoints', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const input: Generation = {
    clusters: [
      makeCluster('c1', ids, 'Claim one'),
      makeCluster('c2', ids, 'Claim two'),
      makeCluster('c3', ids, 'Claim three'),
    ],
    edges: [
      {
        source: 'c1',
        target: 'c3',
        edgeType: 'premise_conclusion',
        evidenceAnchor: { physicalPage: 1, quote: VALID_QUOTE },
      },
    ],
    questions: [
      makeQuestion('warm', 'pre_reading', [ids[0]!]),
      makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1'),
      makeQuestion('qc2', 'cluster_checkpoint', ids, 'c2'),
      makeQuestion('qc3', 'cluster_checkpoint', ids, 'c3'),
      ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
    ],
    stance: null,
  };

  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input,
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: async (questions) =>
      questions.map((q) => ({
        questionKey: q.questionKey,
        answerableFromBook: q.questionKey !== 'qc3',
        noAnswerLeakage: true,
        guessableBeforeReading: true,
        textAnswerable: true,
        reason: q.questionKey === 'qc3' ? 'bad question' : null,
      })),
    repair: async () => ({
      clusters: [],
      edges: [],
      questions: [],
      stance: null,
    }),
  });

  expect(result.clusters).toHaveLength(3);
  expect(result.usableClusters.map((c) => c.clusterKey).sort()).toEqual([
    'c1',
    'c2',
  ]);
  expect(result.unusableClusters.map((c) => c.clusterKey)).toEqual(['c3']);
  expect(result.edges).toHaveLength(1);
  expect(result.incomplete).toBe(true);
});

it('does not throw when repair throws and zero questions passed', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const input: Generation = {
    clusters: [makeCluster('c1', ids, 'Claim one')],
    edges: [],
    stance: null,
    questions: [
      makeQuestion('warm', 'pre_reading', [ids[0]!]),
      makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1'),
      ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
    ],
  };

  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input,
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: async (questions) =>
      questions.map((q) => ({
        questionKey: q.questionKey,
        answerableFromBook: false,
        noAnswerLeakage: true,
        guessableBeforeReading: true,
        textAnswerable: true,
        reason: 'not supported',
      })),
    repair: async () => {
      throw new Error('repair model crashed');
    },
  });

  expect(result.clusters).toHaveLength(1);
  expect(result.usableClusters).toHaveLength(0);
  expect(result.unusableClusters).toHaveLength(1);
  expect(result.questions).toEqual([]);
  expect(result.incomplete).toBe(true);
  expect(result.repairFailed).toBe(true);
});

it('rejects 2/6 coverage with coverage_below_minimum and accepts 3/6 coverage', async () => {
  const context = makeContext(6);
  const ids = context.objects.map((o) => o.objectId);
  const repairReasons: Array<{
    questionKey: string;
    reason: { code: string; detail: string };
  }> = [];

  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [makeCluster('c1', ids, 'Six-child claim')],
      edges: [],
      stance: null,
      questions: [
        makeQuestion('warm', 'pre_reading', [ids[0]!]),
        makeQuestion('qc_short', 'cluster_checkpoint', ids.slice(0, 2), 'c1'),
        ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: passAllVerdicts,
    repair: async (failures) => {
      for (const failure of failures) {
        repairReasons.push({
          questionKey: failure.questionKey,
          reason: failure.reason,
        });
      }
      return {
        clusters: [],
        edges: [],
        stance: null,
        questions: [
          makeQuestion('qc_short', 'cluster_checkpoint', ids.slice(0, 3), 'c1'),
        ],
      };
    },
  });

  const coverageFailure = repairReasons.find(
    (entry) => entry.questionKey === 'qc_short',
  );
  expect(coverageFailure).toBeDefined();
  expect(coverageFailure!.reason.code).toBe('coverage_below_minimum');
  expect(coverageFailure!.reason.detail).toContain('2');
  expect(coverageFailure!.reason.detail).toContain('3');
  const savedCheckpoint = result.questions.find(
    (q) => q.questionType === 'cluster_checkpoint',
  );
  expect(savedCheckpoint?.coverageObjectIds).toEqual(ids.slice(0, 3));
  expect(result.usableClusters).toHaveLength(1);
  expect(result.incomplete).toBe(false);
});

it('generates fallback single_checkpoint targets when all clusters fail QC and active L2 >= 3', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const repairedBatches: Array<
    readonly {
      questionKey: string;
      questionType: string;
      objectIds: string[];
    }[]
  > = [];

  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [makeCluster('c1', ids, 'Unqualified cluster claim')],
      edges: [],
      stance: null,
      questions: [
        makeQuestion('warm', 'pre_reading', [ids[0]!]),
        makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1'),
        ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: async (questions) =>
      questions.map((q) => ({
        questionKey: q.questionKey,
        answerableFromBook: q.questionType !== 'cluster_checkpoint',
        noAnswerLeakage: true,
        guessableBeforeReading: true,
        textAnswerable: true,
        reason:
          q.questionType === 'cluster_checkpoint' ? 'fails hard qc' : null,
      })),
    repair: async (failures) => {
      repairedBatches.push(
        failures.map((f) => ({
          questionKey: f.questionKey,
          questionType: f.questionType,
          objectIds: f.objectIds,
        })),
      );
      return {
        clusters: [],
        edges: [],
        stance: null,
        questions: failures.map((f) =>
          makeQuestion(
            f.questionKey,
            f.questionType,
            f.objectIds,
            f.clusterKey,
          ),
        ),
      };
    },
  });

  const fallbackBatch = repairedBatches.find((batch) =>
    batch.some((f) => f.questionType === 'single_checkpoint'),
  );
  expect(fallbackBatch).toBeDefined();
  expect(fallbackBatch!.length).toBeGreaterThanOrEqual(1);
  expect(fallbackBatch!.length).toBeLessThanOrEqual(2);
  const fallbacks = result.questions.filter(
    (q) => q.questionType === 'single_checkpoint',
  );
  expect(fallbacks.length).toBeGreaterThanOrEqual(1);
  expect(fallbacks.every((q) => q.clusterId === null)).toBe(true);
  expect(result.clusters).toHaveLength(1);
  expect(result.usableClusters).toHaveLength(0);
  expect(result.incomplete).toBe(true);
});

it('does not generate fallback single_checkpoint when active L2 < 3 (excluding disabled objects)', async () => {
  const objects = makeObjects(3);
  objects[2] = { ...objects[2]!, status: 'disabled' };
  const context: ChapterContext = {
    objects,
    units: [
      {
        unitId: 'u1',
        title: 'Unit 1',
        startAnchor: makeAnchor(),
        endAnchor: makeAnchor(),
      },
    ],
    prior: { objects: [], clusters: [] },
  };
  const repairedTypes: string[] = [];

  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [],
      edges: [],
      stance: null,
      questions: [
        makeQuestion('warm', 'pre_reading', ['o1']),
        makeQuestion('v0', 'variant', ['o1']),
        makeQuestion('v1', 'variant', ['o2']),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: passAllVerdicts,
    repair: async (failures) => {
      repairedTypes.push(...failures.map((f) => f.questionType));
      return { clusters: [], edges: [], questions: [], stance: null };
    },
  });

  expect(repairedTypes).not.toContain('single_checkpoint');
  expect(
    result.questions.filter((q) => q.questionType === 'single_checkpoint'),
  ).toHaveLength(0);
});

it('emits structured Repair.reason codes for every failure category', async () => {
  const context = makeContext(6);
  const ids = context.objects.map((o) => o.objectId);
  const seenCodes = new Set<string>();

  await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [makeCluster('c1', ids, 'Six-child claim')],
      edges: [],
      stance: null,
      questions: [
        // pre_reading_meta_narrative: dropped silently without entering repair
        makeQuestion('warm', 'pre_reading', [ids[0]!], null, {
          stem: '本章作者提出了怎样的观点？',
        }),
        // coverage_below_minimum (2/6)
        makeQuestion('qc_short', 'cluster_checkpoint', ids.slice(0, 2), 'c1'),
        // invalid_stem
        makeQuestion('v0', 'variant', [ids[0]!], null, { stem: '' }),
        // invalid_answer_points (empty answerPoints)
        makeQuestion('v1', 'variant', [ids[1]!], null, { answerPoints: [] }),
        // invalid_evidence_anchor
        makeQuestion('v2', 'variant', [ids[2]!], null, {
          evidenceAnchors: [{ physicalPage: 1, quote: FAKE_QUOTE }],
        }),
        // qc_verdict_failed
        makeQuestion('v3', 'variant', [ids[3]!]),
        // qc_verdict_missing
        makeQuestion('v4', 'variant', [ids[4]!]),
        // v5 intentionally omitted -> missing_question
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: async (questions) =>
      questions
        .filter((q) => q.questionKey !== 'v4')
        .map((q) => ({
          questionKey: q.questionKey,
          answerableFromBook: q.questionKey !== 'v3',
          noAnswerLeakage: true,
          guessableBeforeReading: true,
          textAnswerable: true,
          reason: q.questionKey === 'v3' ? 'unverifiable' : null,
        })),
    repair: async (failures) => {
      for (const failure of failures) {
        seenCodes.add(failure.reason.code);
      }
      return { clusters: [], edges: [], questions: [], stance: null };
    },
  });

  expect([...seenCodes].sort()).toEqual([
    'coverage_below_minimum',
    'invalid_answer_points',
    'invalid_evidence_anchor',
    'invalid_stem',
    'missing_question',
    'qc_verdict_failed',
    'qc_verdict_missing',
  ]);
});

it('propagates AbortError from repair calls instead of swallowing it as repairFailed', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  await expect(
    qualityGate({
      existingQuestions: [],
      prepMode: 'full',
      reuseStructure: false,
      input: {
        clusters: [makeCluster('c1', ids, 'Cluster claim')],
        edges: [],
        stance: null,
        questions: [makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1')],
      },
      context,
      resolve: resolveAnchor,
      bookHash: 'book-hash',
      chapterId: 'ch-1',
      chapterTitle: 'Chapter 1',
      remainingClusterBudget: 6,
      review: passAllVerdicts,
      repair: async () => {
        throw new DOMException('aborted', 'AbortError');
      },
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });

  await expect(
    qualityGate({
      existingQuestions: [],
      prepMode: 'full',
      reuseStructure: false,
      input: {
        clusters: [makeCluster('c1', ids, 'Cluster claim')],
        edges: [],
        stance: null,
        questions: [],
      },
      context,
      resolve: resolveAnchor,
      bookHash: 'book-hash',
      chapterId: 'ch-1',
      chapterTitle: 'Chapter 1',
      remainingClusterBudget: 6,
      review: async (questions) =>
        questions.map((q) => ({
          questionKey: q.questionKey,
          answerableFromBook: q.questionType !== 'cluster_checkpoint',
          noAnswerLeakage: true,
          guessableBeforeReading: true,
          textAnswerable: true,
          reason: null,
        })),
      repair: async (failures) => {
        if (failures.some((f) => f.questionType === 'single_checkpoint')) {
          throw Object.assign(new Error('canceled'), { name: 'AbortError' });
        }
        return { clusters: [], edges: [], questions: [], stance: null };
      },
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });
});

it('counts existing qualified cluster_checkpoint questions in usableClusters and excludes them from unusableClusters', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const existingCheckpoint = makeQuestion(
    'existing-qc1',
    'cluster_checkpoint',
    ids,
    'c1',
  );
  const result = await qualityGate({
    existingQuestions: [existingCheckpoint],
    prepMode: 'full',
    reuseStructure: true,
    input: {
      clusters: [makeCluster('c1', ids, 'Existing cluster claim')],
      edges: [],
      stance: null,
      questions: [
        makeQuestion('warm', 'pre_reading', [ids[0]!]),
        ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: passAllVerdicts,
    repair: async () => ({
      clusters: [],
      edges: [],
      questions: [],
      stance: null,
    }),
  });

  expect(result.usableClusters.map((c) => c.clusterKey)).toEqual(['c1']);
  expect(result.unusableClusters).toEqual([]);
});

it('caps pre_reading at 4, keeps passing stance, and drops failing stance without repair', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const stance = {
    questionKey: 'stance-1',
    stem: '哪种学习方式更牢靠？',
    options: [
      { key: 'A' as const, label: '反复阅读' },
      { key: 'B' as const, label: '主动回想' },
      { key: 'C' as const, label: '暂无直觉' },
    ],
  };
  let repairs = 0;
  const passing = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [makeCluster('c1', ids, 'Claim')],
      edges: [],
      stance,
      questions: [
        ...Array.from({ length: 5 }, (_, i) =>
          makeQuestion(`pr-${i}`, 'pre_reading', [ids[0]!]),
        ),
        makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1'),
        ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: async (questions, _retry, reviewedStance) => [
      ...questions.map((q) => ({
        questionKey: q.questionKey,
        answerableFromBook: true,
        noAnswerLeakage: true,
        guessableBeforeReading: true,
        textAnswerable: true,
        reason: null,
      })),
      ...(reviewedStance
        ? [
            {
              questionKey: reviewedStance.questionKey,
              answerableFromBook: true,
              noAnswerLeakage: true,
              guessableBeforeReading: true,
              textAnswerable: true,
              reason: null,
            },
          ]
        : []),
    ],
    repair: async () => {
      repairs++;
      return { clusters: [], edges: [], questions: [], stance: null };
    },
  });
  expect(repairs).toBe(0);
  expect(
    passing.questions.filter((q) => q.questionType === 'pre_reading'),
  ).toHaveLength(4);
  expect(passing.stance).toEqual(stance);
  expect(passing.incomplete).toBe(false);

  const failing = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [makeCluster('c1', ids, 'Claim')],
      edges: [],
      stance,
      questions: [
        makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1'),
        ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: async (questions) =>
      questions.map((q) => ({
        questionKey: q.questionKey,
        answerableFromBook: true,
        noAnswerLeakage: true,
        guessableBeforeReading: true,
        textAnswerable: true,
        reason: null,
      })),
    repair: async () => {
      repairs++;
      return { clusters: [], edges: [], questions: [], stance: null };
    },
  });
  expect(repairs).toBe(0);
  expect(failing.stance).toBeNull();
  expect(failing.incomplete).toBe(false);
});

it('rejects cluster_checkpoint with >=3 objects when stem leaks >=12 consecutive non-punctuation chars from an answerPoint or lacks framing', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const leakingAnswer = '异步复制在网络分区时必然产生脑裂与写冲突风险';
  const repairReasons: string[] = [];

  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [makeCluster('c1', ids, 'Replication tradeoff claim')],
      edges: [],
      stance: null,
      questions: [
        makeQuestion('qc_leak', 'cluster_checkpoint', ids, 'c1', {
          stem: '请说明为何异步复制在网络分区时必然产生脑裂与写冲突风险？',
          answerPoints: [
            { objectId: ids[0]!, text: leakingAnswer },
            { objectId: ids[1]!, text: '主节点失联期间仍可能接受局部写入' },
            { objectId: ids[2]!, text: '需要共识协议或租约机制约束边界' },
          ],
        }),
        ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: passAllVerdicts,
    repair: async (failures) => {
      repairReasons.push(...failures.map((f) => f.reason.detail));
      return {
        clusters: [],
        edges: [],
        stance: null,
        questions: [
          makeQuestion('qc_leak', 'cluster_checkpoint', ids, 'c1', {
            stem: '异步复制为什么会出现读写不一致？要避免它又会付出什么代价？',
            answerPoints: [
              { objectId: ids[0]!, text: leakingAnswer },
              { objectId: ids[1]!, text: '短术语' },
              { objectId: ids[2]!, text: '需要共识协议或租约机制约束边界' },
            ],
          }),
        ],
      };
    },
  });

  expect(repairReasons).toContain(
    'cluster_checkpoint stem leaks answerPoint verbatim or lacks framing',
  );
  expect(
    result.questions.some(
      (q) =>
        q.questionKey === 'qc_leak' && q.questionType === 'cluster_checkpoint',
    ),
  ).toBe(true);

  const shortStemReasons: string[] = [];
  await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [makeCluster('c1', ids, 'Short stem claim')],
      edges: [],
      stance: null,
      questions: [
        makeQuestion('qc_tiny', 'cluster_checkpoint', ids, 'c1', {
          stem: '异步复制机制？',
        }),
        ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: passAllVerdicts,
    repair: async (failures) => {
      shortStemReasons.push(...failures.map((f) => f.reason.detail));
      return { clusters: [], edges: [], stance: null, questions: [] };
    },
  });
  expect(shortStemReasons).toContain(
    'cluster_checkpoint stem leaks answerPoint verbatim or lacks framing',
  );
});

it('forwards QC dimension-skeleton and dimension-leak reasons verbatim to repairFailures', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const captured: string[] = [];

  await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [
        makeCluster('c1', ids, 'Claim A'),
        makeCluster('c2', ids, 'Claim B'),
      ],
      edges: [],
      stance: null,
      questions: [
        makeQuestion('qc_skel', 'cluster_checkpoint', ids, 'c1', {
          stem: '请综合说明本章关于分布式缓存的核心观点？',
        }),
        makeQuestion('qc_dim_leak', 'cluster_checkpoint', ids, 'c2', {
          stem: '缓存出现雪崩、击穿和穿透时，各自该怎么应对？',
        }),
        ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: async (questions) =>
      questions.map((q) => {
        if (q.questionKey === 'qc_skel') {
          return {
            questionKey: q.questionKey,
            answerableFromBook: true,
            noAnswerLeakage: true,
            guessableBeforeReading: true,
            textAnswerable: false,
            reason: '缺少不泄底的作答维度骨架',
          };
        }
        if (q.questionKey === 'qc_dim_leak') {
          return {
            questionKey: q.questionKey,
            answerableFromBook: true,
            noAnswerLeakage: false,
            guessableBeforeReading: true,
            textAnswerable: true,
            reason: '维度词直接泄底答案要点',
          };
        }
        return {
          questionKey: q.questionKey,
          answerableFromBook: true,
          noAnswerLeakage: true,
          guessableBeforeReading: true,
          textAnswerable: true,
          reason: null,
        };
      }),
    repair: async (failures) => {
      captured.push(...failures.map((f) => f.reason.detail));
      return { clusters: [], edges: [], stance: null, questions: [] };
    },
  });

  expect(captured.some((d) => d.includes('缺少不泄底的作答维度骨架'))).toBe(
    true,
  );
  expect(captured.some((d) => d.includes('维度词直接泄底答案要点'))).toBe(true);
});

it('allows cross-chapter l1 edges touching one current cluster and one priorClusters entry, rejecting prior-to-prior or unanchored edges', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'structure_only',
    reuseStructure: false,
    priorClusters: [
      { clusterId: 'prior-ch2-c0' },
      { clusterId: 'prior-ch18-c0' },
    ],
    input: {
      clusters: [makeCluster('c1', ids, 'Chapter 15 core claim')],
      edges: [
        // Valid: current -> prior (prior-ch2-c0)
        {
          source: 'c1',
          target: 'prior-ch2-c0',
          edgeType: 'rebuttal',
          evidenceAnchor: { physicalPage: 1, quote: VALID_QUOTE },
        },
        // Valid: prior -> current (bidirectional)
        {
          source: 'prior-ch18-c0',
          target: 'c1',
          edgeType: 'problem_answer',
          evidenceAnchor: { physicalPage: 1, quote: VALID_QUOTE },
        },
        // Rejected: both endpoints are prior clusters
        {
          source: 'prior-ch2-c0',
          target: 'prior-ch18-c0',
          edgeType: 'parallel',
          evidenceAnchor: { physicalPage: 1, quote: VALID_QUOTE },
        },
        // Rejected: anchor does not resolve on current chapter pages
        {
          source: 'c1',
          target: 'prior-ch2-c0',
          edgeType: 'premise_conclusion',
          evidenceAnchor: { physicalPage: 999, quote: FAKE_QUOTE },
        },
      ],
      stance: null,
      questions: [],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-15',
    chapterTitle: 'Chapter 15',
    remainingClusterBudget: 6,
    review: async () => [],
    repair: async () => ({
      clusters: [],
      edges: [],
      stance: null,
      questions: [],
    }),
  });

  expect(result.clusters).toHaveLength(1);
  const currentId = result.clusters[0]!.clusterId;
  expect(result.edges).toHaveLength(2);
  expect(result.edges[0]).toMatchObject({
    source: currentId,
    target: 'prior-ch2-c0',
    edgeType: 'rebuttal',
  });
  expect(result.edges[1]).toMatchObject({
    source: 'prior-ch18-c0',
    target: currentId,
    edgeType: 'problem_answer',
  });
});

it('routes bureaucratic cluster_checkpoint stems into repair with bureaucratic_stem_style and persists plain-language rewrites', async () => {
  const bureaucraticStems = [
    '请从生态地位、亲缘归属与演化格局三个维度，说明智人为何胜出？',
    '从演化代价与转折条件两个角度解释农业为何让人更忙碌？',
    '说说智人迁出非洲后的变化过程及其深远影响。',
    '本章对这种常见认知提出了根本挑战，它究竟错在哪里？',
    '作者在文中指出，想象的秩序靠什么维持大规模协作？',
    '试论述货币为什么能在陌生人之间建立信任？',
    '试剖析帝国统治为何总能吸收被征服者的文化？',
  ];

  for (const stiffStem of bureaucraticStems) {
    const context = makeContext(3);
    const ids = context.objects.map((o) => o.objectId);
    const seenReasons: Array<{ code: string; detail: string }> = [];
    const rewrittenStem = '智人为什么能在多个人种共存的年代笑到最后？';

    const result = await qualityGate({
      existingQuestions: [],
      prepMode: 'full',
      reuseStructure: false,
      input: {
        clusters: [makeCluster('c1', ids, 'Natural question claim')],
        edges: [],
        stance: null,
        questions: [
          makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1', {
            stem: stiffStem,
          }),
          ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
        ],
      },
      context,
      resolve: resolveAnchor,
      bookHash: 'book-hash',
      chapterId: 'ch-1',
      chapterTitle: 'Chapter 1',
      remainingClusterBudget: 6,
      review: passAllVerdicts,
      repair: async (failures) => {
        seenReasons.push(...failures.map((f) => f.reason));
        return {
          clusters: [],
          edges: [],
          stance: null,
          questions: [
            makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1', {
              stem: rewrittenStem,
            }),
          ],
        };
      },
    });

    expect(seenReasons, stiffStem).toHaveLength(1);
    expect(seenReasons[0]!.code, stiffStem).toBe('bureaucratic_stem_style');
    expect(seenReasons[0]!.detail, stiffStem).toContain('<= 90 CJK chars');
    expect(
      result.questions.find((q) => q.questionKey === 'qc1')?.stem,
      stiffStem,
    ).toBe(rewrittenStem);
    expect(result.incomplete, stiffStem).toBe(false);
  }
});

it('allows natural everyday stems that share words like 角度 or 从…看 without triggering repair', async () => {
  const naturalStems = [
    '站在农民的角度看，农业革命为什么反而更累？',
    '从长期来看，这套机制在什么条件下会失灵？',
    '请从机制与边界说明如何巩固记忆？',
    '从用户角度看，为什么他们会放弃这套流程？',
    '从历史角度看，为什么这套制度很快瓦解？',
    '从实验上看，记忆很快就会衰减。那换个角度，怎么设计复习节奏才管用？',
    '从短期看似乎很省事，但放到组织层面会发生什么？',
  ];

  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  let repairs = 0;

  // Test every natural stem against the full qualityGate in batches of <= 6 (MAX_CLUSTERS_PER_CHAPTER).
  for (let start = 0; start < naturalStems.length; start += 6) {
    const batchStems = naturalStems.slice(start, start + 6);
    const result = await qualityGate({
      existingQuestions: [],
      prepMode: 'full',
      reuseStructure: false,
      input: {
        clusters: batchStems.map((_, i) =>
          makeCluster(`c${i}`, ids, `Claim ${start + i}`),
        ),
        edges: [],
        stance: null,
        questions: [
          ...batchStems.map((stem, i) =>
            makeQuestion(`qc${i}`, 'cluster_checkpoint', ids, `c${i}`, {
              stem,
            }),
          ),
          ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
        ],
      },
      context,
      resolve: resolveAnchor,
      bookHash: 'book-hash',
      chapterId: 'ch-1',
      chapterTitle: 'Chapter 1',
      remainingClusterBudget: 6,
      review: passAllVerdicts,
      repair: async () => {
        repairs += 1;
        return { clusters: [], edges: [], stance: null, questions: [] };
      },
    });

    expect(result.incomplete).toBe(false);
    expect(
      result.questions.filter((q) => q.questionType === 'cluster_checkpoint'),
    ).toHaveLength(batchStems.length);
  }

  expect(repairs).toBe(0);
});

it('enforces bilingual length caps: >90 CJK chars or >60 English words trigger repair, 21-word English and English-with-CJK-quote pass', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const longCjk = '为什么'.repeat(30) + '呢？'; // 92 non-whitespace CJK chars
  const normalEnglish =
    'Why do spaced retrieval sessions outperform passive rereading when you need to recall an argument clearly weeks after finishing the book?'; // 21 words (~117 non-ws chars)
  const englishWithChineseQuote =
    'In the chapter on 想象的共同体与社会秩序, why does the argument claim shared stories let strangers cooperate at scale without knowing each other?'; // 23 words, 10 Han chars (<25% ratio)
  const longEnglish = Array.from({ length: 61 }, (_, i) => `word${i}`).join(
    ' ',
  );
  const repairedKeys: Array<{ key: string; code: string }> = [];

  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [
        makeCluster('c1', ids, 'Long CJK claim'),
        makeCluster('c2', ids, 'Normal English claim'),
        makeCluster('c3', ids, 'Long English claim'),
        makeCluster('c4', ids, 'English with CJK quote claim'),
      ],
      edges: [],
      stance: null,
      questions: [
        makeQuestion('qc_cjk', 'cluster_checkpoint', ids, 'c1', {
          stem: longCjk,
        }),
        makeQuestion('qc_en_ok', 'cluster_checkpoint', ids, 'c2', {
          stem: normalEnglish,
        }),
        makeQuestion('qc_en_long', 'cluster_checkpoint', ids, 'c3', {
          stem: longEnglish,
        }),
        makeQuestion('qc_en_quote', 'cluster_checkpoint', ids, 'c4', {
          stem: englishWithChineseQuote,
        }),
        ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: passAllVerdicts,
    repair: async (failures) => {
      repairedKeys.push(
        ...failures.map((f) => ({ key: f.questionKey, code: f.reason.code })),
      );
      return {
        clusters: [],
        edges: [],
        stance: null,
        questions: [
          makeQuestion('qc_cjk', 'cluster_checkpoint', ids, 'c1', {
            stem: '为什么反复回想比只看一遍更管用？',
          }),
          makeQuestion('qc_en_long', 'cluster_checkpoint', ids, 'c3', {
            stem: 'Why does spacing beat cramming over time?',
          }),
        ],
      };
    },
  });

  expect(repairedKeys).toEqual([
    { key: 'qc_cjk', code: 'bureaucratic_stem_style' },
    { key: 'qc_en_long', code: 'bureaucratic_stem_style' },
  ]);
  expect(result.incomplete).toBe(false);
  expect(result.questions.find((q) => q.questionKey === 'qc_en_ok')?.stem).toBe(
    normalEnglish,
  );
  expect(
    result.questions.find((q) => q.questionKey === 'qc_en_quote')?.stem,
  ).toBe(englishWithChineseQuote);
});

it('soft-passes bureaucratic_stem_style on retry for cluster_checkpoint and variant, and never drops pre_reading', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const stiffCheckpoint =
    '请从生态地位、亲缘归属与演化格局三个维度，说明智人为何胜出？';
  const stiffVariant = '作者在文中指出，这套制度为什么容易失灵？';
  const stiffPreReading =
    '如果让你猜，人类为什么会放弃更轻松的采集生活而去种地？' +
    '你会从哪些日常需求出发去推测当时的取舍？'.repeat(3); // > 90 CJK chars
  const repaired: Array<{ key: string; code: string }> = [];

  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [makeCluster('c1', ids, 'Retry soft-pass claim')],
      edges: [],
      stance: null,
      questions: [
        makeQuestion('warm', 'pre_reading', [ids[0]!], null, {
          stem: stiffPreReading,
        }),
        makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1', {
          stem: stiffCheckpoint,
        }),
        makeQuestion('v0', 'variant', [ids[0]!], null, {
          stem: stiffVariant,
        }),
        makeQuestion('v1', 'variant', [ids[1]!]),
        makeQuestion('v2', 'variant', [ids[2]!]),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: passAllVerdicts,
    repair: async (failures) => {
      repaired.push(
        ...failures.map((f) => ({ key: f.questionKey, code: f.reason.code })),
      );
      // Repair STILL returns the stiff stems; retry must soft-pass them when hard checks pass.
      return {
        clusters: [],
        edges: [],
        stance: null,
        questions: [
          makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1', {
            stem: stiffCheckpoint,
          }),
          makeQuestion('v0', 'variant', [ids[0]!], null, {
            stem: stiffVariant,
          }),
        ],
      };
    },
  });

  expect(repaired).toEqual([
    { key: 'qc1', code: 'bureaucratic_stem_style' },
    { key: 'v0', code: 'bureaucratic_stem_style' },
  ]);
  expect(result.incomplete).toBe(false);
  expect(result.usableClusters.map((c) => c.clusterKey)).toEqual(['c1']);
  expect(result.questions.some((q) => q.questionKey === 'qc1')).toBe(true);
  expect(result.questions.some((q) => q.questionKey === 'v0')).toBe(true);
  expect(result.questions.some((q) => q.questionKey === 'warm')).toBe(true);
});

it('does not invalidate previously persisted existingQuestions for bureaucratic_stem_style', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const existingCheckpoint = makeQuestion(
    'existing-qc1',
    'cluster_checkpoint',
    ids,
    'c1',
    { stem: '请从生态地位、亲缘归属与演化格局三个维度，说明智人为何胜出？' },
  );
  let repairs = 0;

  const result = await qualityGate({
    existingQuestions: [existingCheckpoint],
    prepMode: 'full',
    reuseStructure: true,
    input: {
      clusters: [makeCluster('c1', ids, 'Existing cluster claim')],
      edges: [],
      stance: null,
      questions: ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: passAllVerdicts,
    repair: async () => {
      repairs += 1;
      return { clusters: [], edges: [], stance: null, questions: [] };
    },
  });

  expect(repairs).toBe(0);
  expect(result.usableClusters.map((c) => c.clusterKey)).toEqual(['c1']);
  expect(result.incomplete).toBe(false);
});

it('routes fallback single_checkpoint bureaucratic stems to repair and soft-passes on retry instead of dropping', async () => {
  const context = makeContext(3);
  const ids = context.objects.map((o) => o.objectId);
  const stiffFallback = '作者在文中深入剖析了资本积累规律，作者列举了哪几点？';
  const repairReasons: Array<readonly string[]> = [];
  let repairCall = 0;

  const result = await qualityGate({
    existingQuestions: [],
    prepMode: 'full',
    reuseStructure: false,
    input: {
      clusters: [makeCluster('c1', ids, 'Cluster that fails hard QC')],
      edges: [],
      stance: null,
      questions: [
        makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1'),
        ...ids.map((id, i) => makeQuestion(`v${i}`, 'variant', [id])),
      ],
    },
    context,
    resolve: resolveAnchor,
    bookHash: 'book-hash',
    chapterId: 'ch-1',
    chapterTitle: 'Chapter 1',
    remainingClusterBudget: 6,
    review: async (questions) =>
      questions.map((question) => ({
        questionKey: question.questionKey,
        answerableFromBook: question.questionKey !== 'qc1',
        noAnswerLeakage: true,
        guessableBeforeReading: true,
        textAnswerable: true,
        reason: question.questionKey === 'qc1' ? 'cluster failed hard QC' : '',
      })),
    repair: async (failures) => {
      repairCall += 1;
      repairReasons.push(failures.map((f) => f.reason.code));
      if (repairCall === 1) {
        return {
          clusters: [],
          edges: [],
          stance: null,
          questions: [makeQuestion('qc1', 'cluster_checkpoint', ids, 'c1')],
        };
      }
      // Calls 2 and 3 are fallback single_checkpoint generation and its style repair.
      return {
        clusters: [],
        edges: [],
        stance: null,
        questions: failures.map((target) =>
          makeQuestion(
            target.questionKey,
            'single_checkpoint',
            target.objectIds,
            null,
            {
              stem: stiffFallback,
            },
          ),
        ),
      };
    },
  });

  expect(repairReasons).toEqual([
    ['qc_verdict_failed'],
    ['missing_question', 'missing_question'],
    ['bureaucratic_stem_style', 'bureaucratic_stem_style'],
  ]);
  const fallbackQuestions = result.questions.filter(
    (q) => q.questionType === 'single_checkpoint',
  );
  expect(fallbackQuestions).toHaveLength(2);
  expect(fallbackQuestions.every((q) => q.stem === stiffFallback)).toBe(true);
});
