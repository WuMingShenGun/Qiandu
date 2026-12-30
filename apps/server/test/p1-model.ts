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
  'prep-qc-companion-lesson': 'Task prep-qc-companion-lesson.v1',
  'prep-companion-lesson': 'Task prep-companion-lesson.v1',
  'companion-coach': '# Companion coach v1',
  'companion-grade': '# Companion grade v1',
  'companion-interjection': '# Companion interjection v1',
  'companion-milestone': '# Companion milestone v1',
  'prep-extract': 'Task prep-extract-chapter.v3',
  'prep-structure': 'Task prep-structure.v4',
  'prep-questions': 'Task prep-questions.v5',
  'prep-qc': 'Task prep-qc-chapter.v3',
  'learn-checkpoint-hint': '# Learn checkpoint hint v1',
  'learn-checkpoint-grade': '# Learn checkpoint grade v2',
  'learn-checkpoint-rescue': '# Learn checkpoint rescue v1',
  'post-free-recall-grade': '# Post free recall grade v2',
  'post-explain-followup': '# Post explain followup v2',
  'post-apply-scenario': '# Post apply scenario v3',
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
    const promptLines = new Set(prompt.split('\n').map((line) => line.trim()));
    const task = (Object.keys(tasks) as Task[]).find((key) =>
      promptLines.has(tasks[key]),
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
      orderedClusters?: {
        clusterKey: string;
        claim: string;
        unitIds: string[];
        anchors: { physicalPage: number; quote: string }[];
      }[];
      readingUnits?: {
        unitId: string;
        startAnchor: { physicalPage: number; quote: string };
      }[];
      repairTargets?: {
        contradictionMap?: boolean;
        priorHook?: boolean;
        clusters?: { clusterKey: string; reason: string }[];
      };
      lessonDraft?: {
        priorHook?: unknown;
        clusters?: { clusterKey: string }[];
      };
      cursorPhase?: string;
      cluster?: { claim?: string } | null;
      chapter?: { title?: string } | null;
      challengeTarget?: { label?: string; kind?: string } | null;
      closingStage?: string | null;
      hintRequest?: boolean;
      scenario?: string | null;
      answerText?: string;
      evidenceText?: string;
      data: { round: number };
    };
    const pages = [...prompt.matchAll(/\[Page (\d+)\]\n([^\n]+)/g)].map(
      (match) => ({ physicalPage: Number(match[1]), quote: match[2]! }),
    );
    const first = pages[0] ?? { physicalPage: 1, quote: '' };
    const last = pages.at(-1) ?? first;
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
    if (task === 'prep-companion-lesson') {
      const contradictionMap = {
        coreQuestion: '怎样让学过的内容真正留在长期记忆里？',
        targetMisconception: '读起来顺畅就说明已经掌握。',
      };
      const priorHook = {
        question: '要记住一段新材料，你平时更常怎么做？',
        options: [
          { key: 'A', label: '反复重读同一段' },
          { key: 'B', label: '合上书试着回想' },
          { key: 'C', label: '暂无直觉' },
        ],
      };
      const orderedClusters = input.orderedClusters ?? [];
      const readingUnits = input.readingUnits ?? [];
      const clusters = orderedClusters.map((cluster) => {
        const clusterAnchor = cluster.anchors[0] ?? {
          physicalPage: first.physicalPage,
          quote: first.quote,
        };
        return {
          clusterKey: cluster.clusterKey,
          teaser: '先别翻页：这里藏着一个让人意外的反差。',
          dilemmaCase: {
            prompt: '合上书想一想：如果只凭直觉，你会怎么解释眼前这个反差？',
            anchor: clusterAnchor,
            antiSpoilerCheckNote:
              '隐去了结论与关键机制，只保留能激发猜测的情境。',
          },
          commonMisconceptions: ['以为读起来顺畅就说明已经掌握。'],
          boundaryStressTests: ['如果条件再极端一点，这个判断会在哪里失效？'],
          unitBeatGuides: [...new Set(cluster.unitIds)].map((unitId) => {
            const unit = readingUnits.find((item) => item.unitId === unitId);
            return {
              unitId,
              focusHint: '留意这一段里出现的反差与转折。',
              anchor: unit?.startAnchor ?? clusterAnchor,
            };
          }),
        };
      });
      const targets = input.repairTargets;
      if (targets) {
        const requested = new Set(
          targets.clusters?.map((item) => item.clusterKey) ?? [],
        );
        return {
          contradictionMap: targets.contradictionMap ? contradictionMap : null,
          priorHook: targets.priorHook ? priorHook : null,
          clusters: requested.size
            ? clusters.filter((item) => requested.has(item.clusterKey))
            : [],
        };
      }
      return { contradictionMap, priorHook, clusters };
    }
    if (task === 'prep-qc-companion-lesson') {
      const draft = input.lessonDraft ?? {};
      return {
        priorHookVerdict: draft.priorHook
          ? {
              answerableFromBook: true,
              noAnswerLeakage: true,
              guessableBeforeReading: true,
              textAnswerable: true,
              reason: 'ok',
            }
          : null,
        clusterVerdicts: (draft.clusters ?? []).map((cluster) => ({
          clusterKey: cluster.clusterKey,
          answerableFromBook: true,
          noAnswerLeakage: true,
          dilemmaNoSpoiler: true,
          textAnswerable: true,
          reason: 'ok',
        })),
      };
    }
    if (task === 'companion-coach') {
      const cluster = input.cluster as { claim?: string } | null;
      const chapter = input.chapter as { title?: string } | null;
      const challenge = input.challengeTarget as { label?: string } | null;
      if (input.hintRequest)
        return `提示：先回想这一段的要点：${challenge?.label ?? '核心概念'}。`;
      switch (input.cursorPhase) {
        case 'jump_in_intro':
          return `从当前位置切入《${chapter?.title ?? '当前章节'}》这一小段。`;
        case 'beat_predict':
          return `预测一下：${cluster?.claim ?? ''}这一段会怎样展开？`;
        case 'beat_debrief':
          return `对撞揭底：${cluster?.claim ?? ''}的关键机制就在这里。`;
        case 'cluster_challenge':
          return `请用自己的话讲清：${challenge?.label ?? cluster?.claim ?? ''}`;
        case 'chapter_closing':
          if (input.closingStage === 'rescue_recall')
            return `补救回忆：${challenge?.label ?? '核心要点'}`;
          if (input.closingStage === 'if_then')
            return '把这一章用进你的日常：写一条如果……我就……的行动触发器。';
          return '本章收束，可以继续下一章。';
        default:
          return '继续这一小段。';
      }
    }
    if (task === 'companion-grade') {
      if (input.scenario === 'chapter_closing_if_then') {
        const answerText = (input.answerText ?? '').trim();
        return {
          feedback: '记下了你的行动触发器。',
          copyDetected: false,
          pointJudgments: [],
          extractedIfThen: {
            title: '提取练习',
            body: answerText || '如果读完一段，我就合上书回忆一次。',
          },
        };
      }
      const objects = input.coverageObjects ?? [];
      return {
        feedback: '说清了核心机制。',
        copyDetected: false,
        pointJudgments: objects.map(({ objectId }) => ({
          objectId,
          verdict: 'hit',
          evidence: '说清了核心机制。',
          gap: '',
          evidenceAnchors: [],
        })),
        extractedIfThen: null,
      };
    }
    if (task === 'companion-interjection') {
      const evidenceText = String(input.evidenceText ?? '');
      const marker = evidenceText.includes('[B1]') ? ' [B1]' : '';
      return `这部分可以结合原文来看${marker}。答完这句，我们回到刚才暂停的主线问题。`;
    }
    if (task === 'companion-milestone')
      return {
        chapterSummary: '读完了核心机制与常见误区，并用复述完成了检验。',
        readerGoals: [],
        masteredTakeaways: ['主动练习能巩固记忆。'],
        openConfusions: [],
        ifThenTriggers: [],
      };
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
