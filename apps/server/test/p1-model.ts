import { buildValidPdfFixture } from './pdf-fixture.ts';

export const sources = {
  en: [
    'Active recall strengthens memory through practice.',
    'Spaced reviews reduce forgetting over time.',
    'Feedback corrects errors after retrieval.',
  ],
  zh: [
    '主动回忆通过练习巩固记忆。',
    '间隔复习能够减少遗忘。',
    '提取后及时反馈可以纠正错误。',
  ],
};

export function cognitivePdf(
  language: keyof typeof sources = 'en',
  chapters = 1,
  scannedFirst = false,
) {
  const pages = Array.from({ length: chapters * 3 }, (_, index) =>
    scannedFirst && index < 3
      ? { lines: [], scannedImage: {} }
      : {
          lines: [{ text: sources[language][index % 3]!, y: 670 }],
        },
  );
  return Uint8Array.from(
    buildValidPdfFixture({
      pages,
      outlines: Array.from({ length: chapters }, (_, index) => ({
        title: `Practice ${index + 1}`,
        pageNumber: 1 + 3 * index,
      })),
    }),
  );
}

const tasks = {
  'prep-extract': 'Task prep-extract',
  'prep-structure': 'Task prep-structure',
  'prep-questions': 'Task prep-questions',
  'prep-qc': 'Task prep-qc',
  'learn-checkpoint-hint': 'Learn checkpoint hint',
  'learn-checkpoint-grade': 'Learn checkpoint grade',
  'learn-checkpoint-rescue': 'Learn checkpoint rescue',
  'post-free-recall-grade': 'Post free recall grade',
  'post-explain-followup': 'Post explain followup',
  'post-apply-scenario': 'Post apply scenario',
};
type Task = keyof typeof tasks;
type Point = { objectId: string };
export function cognitiveModel() {
  const hits = Object.fromEntries(
    Object.keys(tasks).map((key) => [key, 0]),
  ) as Record<Task, number>;
  const prompts: string[] = [];
  const options = { shifted: false, rejectSecond: false };
  function answer(prompt: string) {
    const task = (Object.keys(tasks) as Task[]).find((key) =>
      prompt.includes(tasks[key]),
    );
    if (!task) return 'pong';
    hits[task]++;
    prompts.push(prompt);
    const input = JSON.parse(
      prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
    ) as {
      objects: Point[];
      units: { unitId: string }[];
      prior: { objects: Point[] };
      coverageObjects: Point[];
      questions: { questionKey: string }[];
      stance?: { questionKey: string };
      repairFailures?: { questionKey: string }[];
      clusters?: { clusterKey: string; childObjectIds: string[] }[];
      data: { round: number };
    };
    const pages = [...prompt.matchAll(/\[Page (\d+)\]\n([^\n]+)/g)].map(
      (match) => ({ physicalPage: Number(match[1]), quote: match[2]! }),
    );
    const first = pages[0]!;
    const last = pages.at(-1)!;
    const fake = {
      physicalPage: first.physicalPage,
      quote: 'Fictional passage about penguins.',
    };
    const missing = { physicalPage: 999, quote: first.quote };
    if (task === 'prep-extract') {
      const anchors = [
        options.shifted ? last : first,
        ...Array(2).fill(first),
        ...Array(3).fill(last),
        fake,
        missing,
      ];
      return {
        readingUnits: [
          { title: '回忆', startAnchor: first, endAnchor: pages[1]! },
          { title: '反馈', startAnchor: last, endAnchor: last },
        ],
        objects: [
          options.shifted ? '纠正误解' : '主动回忆',
          '巩固记忆',
          '反复练习',
          '提取',
          '及时反馈',
          '纠正错误',
          '虚构',
          '越界',
        ].map((statement, index) => ({
          objectKey: `o${index}`,
          objectType: 'concept',
          importance: 5,
          statement,
          anchors: [anchors[index]],
        })),
        edges: [first, fake, missing].map((evidenceAnchor, index) => ({
          source: 'o0',
          target: `o${index + 1}`,
          edgeType: 'causal',
          evidenceAnchor,
        })),
      };
    }
    if (task === 'prep-qc')
      return {
        verdicts: [
          ...input.questions.map(({ questionKey }) => ({
            questionKey,
            answerableFromBook: true,
            noAnswerLeakage: !(
              options.rejectSecond && questionKey === 'check1'
            ),
            guessableBeforeReading: true,
            textAnswerable: true,
            reason: 'Stem reveals the solution',
          })),
          ...(input.stance
            ? [
                {
                  questionKey: input.stance.questionKey,
                  answerableFromBook: true,
                  noAnswerLeakage: true,
                  guessableBeforeReading: true,
                  textAnswerable: true,
                  reason: null,
                },
              ]
            : []),
        ],
      };
    if (task === 'prep-structure') {
      const ids = input.objects.map((object) => object.objectId);
      const groups = [ids.slice(0, 3), ids.slice(3, 6)];
      const clusters = groups.map((members, index) => ({
        clusterKey: `group${index}`,
        claim: index ? '提取后反馈帮助纠错。' : '主动回忆能巩固记忆。',
        importance: 5 - index,
        childObjectIds: index
          ? members
          : [
              ...members,
              ...input.prior.objects
                .slice(0, 1)
                .map((object) => object.objectId),
            ],
        unitIds: [input.units[index]!.unitId],
        anchors: [index ? last : first],
      }));
      return { clusters, edges: [] };
    }
    if (task === 'prep-questions') {
      const ids = input.objects.map((object) => object.objectId);
      const supplied = input.clusters;
      const groups = supplied?.length
        ? supplied.map((cluster) => ({
            clusterKey: cluster.clusterKey,
            members: cluster.childObjectIds.filter((id) => ids.includes(id)),
          }))
        : [ids.slice(0, 3), ids.slice(3, 6)].map((members, index) => ({
            clusterKey: `group${index}`,
            members,
          }));
      function question(
        questionKey: string,
        questionType: string,
        coverageObjectIds: string[],
        stem: string,
        anchor = first,
        clusterKey?: string,
      ) {
        return {
          questionKey,
          questionType,
          coverageObjectIds,
          stem,
          clusterKey,
          evidenceAnchors: [anchor],
          answerPoints: coverageObjectIds.map((objectId) => ({
            objectId,
            text: '主动练习与反馈',
          })),
        };
      }
      const questions = [
        question('warm', 'pre_reading', [ids[0]!], '怎样记得更牢？'),
        ...groups.flatMap((group, index) =>
          group.members.length
            ? [
                question(
                  `check${index}`,
                  'cluster_checkpoint',
                  group.members,
                  index
                    ? '请从机制与边界说明如何纠正错误？'
                    : '请从机制与边界说明如何巩固记忆？',
                  index ? last : first,
                  group.clusterKey,
                ),
              ]
            : [],
        ),
        ...ids.map((id, index) =>
          question(
            `variant${index}`,
            'variant',
            [id],
            `如何迁移方法${index}？`,
            index < 3 ? first : last,
          ),
        ),
        question('fake', 'pre_reading', [ids[0]!], '虚构题？', fake),
      ];
      const failures = input.repairFailures;
      const stance = {
        questionKey: 'stance-1',
        stem: '反复阅读和主动回忆哪个更能记住？',
        options: [
          { key: 'A', label: '反复阅读' },
          { key: 'B', label: '主动回忆' },
          { key: 'C', label: '暂无直觉' },
        ],
      };
      return {
        questions: failures
          ? questions.filter((item) =>
              failures.some(
                (failure) => failure.questionKey === item.questionKey,
              ),
            )
          : questions,
        stance: failures ? null : stance,
      };
    }
    if (task === 'post-explain-followup')
      return {
        feedback: '讲解清晰，注意反馈时机。',
        followUpQuestion: '为何要主动提取？',
        exposedWeakObjectIds: [],
        shouldClose: input.data.round === 1,
      };
    if (task === 'post-apply-scenario')
      return { scenario: '怎样安排词汇复习？', feedback: '可以增加间隔。' };
    if (task.endsWith('grade'))
      return {
        overallFeedback: '掌握了核心机制。',
        pointJudgments: input.coverageObjects.map(({ objectId }) => ({
          objectId,
          verdict: 'hit',
          feedback: '理解准确。',
          verbatimCopyDetected: false,
          evidenceAnchors: [first],
        })),
      };
    return {
      text: task.endsWith('hint')
        ? '想想提取练习。'
        : '反馈能够纠正提取中的错误。',
      evidenceAnchors: [first],
    };
  }
  return { hits, prompts, options, answer };
}
