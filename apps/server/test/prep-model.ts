import type { ChapterContext } from '../src/cognitive/prep-quality-gate.ts';
import type { Generation } from '../src/cognitive/prep-schemas.ts';

export const sourceText = 'Active recall strengthens memory through practice.';

export function prepAnswer(prompt: string, rejectSecond = false) {
  if (prompt.includes('Task chapter-recognize')) return { chapters: [] };
  const physicalPage = Number(prompt.match(/\[Page (\d+)\]/)?.[1]);
  const anchor = { physicalPage, quote: sourceText };
  const fake = { physicalPage, quote: 'A completely fabricated book excerpt.' };
  const input = JSON.parse(
    prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
  ) as ChapterContext & {
    questions: Generation['questions'];
    clusters?: Generation['clusters'];
    repairFailures?: { questionKey: string }[];
  };
  if (prompt.includes('Task prep-extract'))
    return {
      readingUnits: [{ title: '提取', startAnchor: anchor, endAnchor: anchor }],
      objects: ['主动回忆', '记忆', '练习', '伪造'].map((statement, index) => ({
        statement,
        objectKey: `o${index}`,
        objectType: 'concept',
        importance: 5 - index,
        anchors: [index === 3 ? fake : anchor],
      })),
      edges: [
        {
          source: 'o0',
          target: 'o1',
          edgeType: 'causal',
          evidenceAnchor: anchor,
        },
        {
          source: 'o0',
          target: 'o3',
          edgeType: 'support',
          evidenceAnchor: anchor,
        },
        {
          source: 'o1',
          target: 'o2',
          edgeType: 'contrast',
          evidenceAnchor: fake,
        },
      ],
    };
  if (prompt.includes('Task prep-qc'))
    return {
      verdicts: input.questions.map((question) => ({
        questionKey: question.questionKey,
        answerableFromBook: true,
        noAnswerLeakage: !(rejectSecond && question.questionKey === 'check2'),
        guessableBeforeReading: true,
        textAnswerable: true,
        reason: 'The stem discloses the mechanism.',
      })),
    };
  const ids = input.objects.map((object) => object.objectId);
  const supplied = input.clusters;
  const prior = input.prior.objects[0]?.objectId;
  const remainingClusterBudget = (
    input as ChapterContext & { remainingClusterBudget?: number }
  ).remainingClusterBudget;
  const cluster = {
    clusterKey: 'current',
    childObjectIds: prior ? [prior, ...ids.slice(0, 2)] : ids,
    unitIds: input.units.map((unit) => unit.unitId),
    anchors: [anchor],
    claim: '主动回忆有助于巩固记忆。',
    importance: 5,
  };
  const clusters = [
    cluster,
    { ...cluster, clusterKey: 'toc', claim: 'Chapter 3 Summary' },
  ];
  if (rejectSecond)
    clusters.push({
      ...cluster,
      clusterKey: 'bad',
      claim: '练习能够改善记忆。',
    });
  function question(
    questionKey: string,
    questionType: string,
    objectId: string,
    clusterKey?: string,
  ) {
    return {
      questionKey,
      questionType,
      stem: '怎样改善记忆？',
      clusterKey,
      answerPoints: [{ objectId, text: '提取练习' }],
      coverageObjectIds: [objectId],
      evidenceAnchors: [anchor],
    };
  }
  const questions = [
    question('warmup', 'pre_reading', ids[0]!),
    question(
      'check',
      'cluster_checkpoint',
      ids[0]!,
      supplied?.[0]?.clusterKey ?? 'current',
    ),
    { ...question('fake', 'pre_reading', ids[0]!), evidenceAnchors: [fake] },
    ...ids.map((id, index) => question(`variant${index}`, 'variant', id)),
  ];
  if (rejectSecond)
    questions.push(question('check2', 'cluster_checkpoint', ids[0]!, 'bad'));
  if (
    remainingClusterBudget === 0 ||
    (prompt.includes('Task prep-questions') &&
      supplied !== undefined &&
      supplied.length === 0)
  ) {
    clusters.length = 0;
    if (ids.length >= 3)
      questions.push(
        ...ids
          .slice(0, 2)
          .map((id, index) =>
            question(`single${index}`, 'single_checkpoint', id),
          ),
      );
  }
  if (input.repairFailures)
    return {
      clusters: [],
      edges: [],
      questions: questions.filter((question) =>
        input.repairFailures?.some(
          (failure) => failure.questionKey === question.questionKey,
        ),
      ),
    };
  const prev = input.prior.clusters[0];
  if (prompt.includes('Task prep-questions')) return { questions };
  return {
    clusters,
    questions: prompt.includes('Task prep-structure') ? undefined : questions,
    edges: prev
      ? [
          {
            source: prev.clusterId,
            target: 'current',
            edgeType: 'parallel',
            evidenceAnchor: anchor,
          },
        ]
      : [],
  };
}
