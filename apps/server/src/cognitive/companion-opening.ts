import type {
  CompanionIntensity,
  CompanionMessageStructuredPayload,
  CompanionStanceKey,
  QuoteAnchor,
} from '@qiandu/shared';
import { compareAnchorStart } from './anchor-order.ts';
import { lightOpeningContent } from './companion-dual-track.ts';
import {
  hasPlayableContent,
  type BookRow,
  type ChapterRow,
  type LoadedChapter,
} from './companion-store.ts';

function buildContradictionMap(loaded: LoadedChapter): {
  readonly coreQuestion: string;
  readonly targetMisconception: string;
} {
  if (loaded.companionLesson?.contradictionMap)
    return loaded.companionLesson.contradictionMap;
  const map = loaded.preReadingMap;
  const firstQuestion = map?.questions[0];
  const firstCluster = loaded.plan.clusters[0];
  const firstOrphan = loaded.plan.orphanChallenges[0];
  const coreQuestion =
    map?.stance?.stem ||
    firstQuestion?.stem ||
    firstCluster?.claim ||
    firstOrphan?.statement ||
    `本章「${loaded.chapter.title}」的核心问题是什么？`;
  const targetMisconception =
    map?.questions.find((question) => question.whyItMatters)?.whyItMatters ??
    '先别急着下结论——带着自己的直觉去读，看看原文在哪里推翻或修正它。';
  return { coreQuestion, targetMisconception };
}

function buildStancePrompt(loaded: LoadedChapter, coreQuestion: string) {
  const stance = loaded.preReadingMap?.stance;
  const question = stance?.stem || coreQuestion;
  const configured = (stance?.options ?? [])
    .filter((option) => option.key !== 'C')
    .slice(0, 2);
  const options: Array<{
    readonly key: CompanionStanceKey;
    readonly label: string;
  }> = [...configured];
  if (!options.some((option) => option.key === 'A'))
    options.unshift({
      key: 'A',
      label: '凭直觉先猜：这个说法多半成立',
    });
  if (!options.some((option) => option.key === 'B'))
    options.push({
      key: 'B',
      label: '凭直觉先猜：这里多半有反例或前提',
    });
  return {
    question,
    options: options.slice(0, 2),
    skipLabel: '暂无直觉',
  };
}

function buildLessonStancePrompt(loaded: LoadedChapter) {
  const hook = loaded.companionLesson?.priorHook;
  if (!hook) return null;
  const configured = hook.options
    .filter((option) => option.key !== 'C')
    .slice(0, 2);
  if (
    configured.length !== 2 ||
    configured[0]?.key !== 'A' ||
    configured[1]?.key !== 'B'
  )
    return null;
  const skipLabel =
    hook.options.find((option) => option.key === 'C')?.label.trim() ||
    '暂无直觉';
  return {
    question: hook.question,
    options: configured.map((option) => ({
      key: option.key as CompanionStanceKey,
      label: option.label,
    })),
    skipLabel,
  };
}

function earliestAnchor(anchors: readonly QuoteAnchor[]): QuoteAnchor | null {
  let earliest: QuoteAnchor | null = null;
  for (const anchor of anchors) {
    if (!earliest || compareAnchorStart(anchor, earliest) < 0)
      earliest = anchor;
  }
  return earliest;
}

interface OpeningView {
  readonly phase: 'chapter_opening' | 'chapter_done';
  readonly content: string;
  readonly structuredPayload: CompanionMessageStructuredPayload;
}

export function buildOpeningView(
  book: BookRow,
  loaded: LoadedChapter | null,
  intensity: CompanionIntensity,
  nextChapter: ChapterRow | null,
): OpeningView {
  const continuation = {
    nextChapterId: nextChapter?.id ?? null,
    nextChapterTitle: nextChapter?.title ?? null,
    isLastChapter: nextChapter === null,
  };
  if (!hasPlayableContent(loaded)) {
    return {
      phase: 'chapter_done',
      content:
        '这一章暂时还没有可供伴读的备课内容或正文段落，所以还不能开始分拍领读。你可以先完成本章备课，或切换到其他章节再开始对话。',
      structuredPayload: {
        honestNotice: '当前章尚未备课，或正文暂时为空。',
        chapterContinuation: continuation,
      },
    };
  }
  const chapter = loaded!;
  const plan = chapter.plan;
  const lesson = chapter.companionLesson;
  const contradictionMap = buildContradictionMap(chapter);
  if (intensity === 'light') {
    return {
      phase: 'chapter_opening',
      content: lightOpeningContent(contradictionMap),
      structuredPayload: { contradictionMap },
    };
  }
  const planById = new Map(
    plan.clusters.map((cluster) => [cluster.clusterId, cluster]),
  );
  const lessonOrderedIds = lesson
    ? lesson.orderedClusterIds.filter((clusterId) => planById.has(clusterId))
    : [];
  const orderedPlanClusters = [
    ...lessonOrderedIds.flatMap((clusterId) => {
      const cluster = planById.get(clusterId);
      return cluster ? [cluster] : [];
    }),
    ...plan.clusters.filter(
      (cluster) => !lessonOrderedIds.includes(cluster.clusterId),
    ),
  ];
  const teasers = orderedPlanClusters
    .map((cluster, order) => {
      const earliest = earliestAnchor(cluster.anchors);
      return {
        clusterId: cluster.clusterId,
        claim:
          lesson?.clusters[cluster.clusterId]?.teaser?.trim() || cluster.claim,
        physicalPage:
          earliest?.physicalPage ?? cluster.beats[0]?.startPhysicalPage ?? null,
        earliest,
        order,
      };
    })
    .sort((left, right) => {
      if (left.earliest && right.earliest) {
        const delta = compareAnchorStart(left.earliest, right.earliest);
        if (delta !== 0) return delta;
      } else if (left.earliest) return -1;
      else if (right.earliest) return 1;
      const pageDelta =
        (left.physicalPage ?? Number.MAX_SAFE_INTEGER) -
        (right.physicalPage ?? Number.MAX_SAFE_INTEGER);
      if (pageDelta !== 0) return pageDelta;
      return left.order - right.order;
    })
    .map(({ clusterId, claim, physicalPage }) => ({
      clusterId,
      claim,
      physicalPage,
    }));
  const stancePrompt =
    buildLessonStancePrompt(chapter) ??
    buildStancePrompt(chapter, contradictionMap.coreQuestion);
  const lines: string[] = [
    `**本章核心问题**：${contradictionMap.coreQuestion}`,
    `**先留意这个旧直觉**：${contradictionMap.targetMisconception}`,
  ];
  if (teasers.length > 0) {
    lines.push(`**这一章会依次经过 ${teasers.length} 个论点**：`);
    teasers.forEach((teaser, index) => {
      lines.push(
        `${index + 1}. ${teaser.claim}${teaser.physicalPage ? `（第 ${teaser.physicalPage} 页）` : ''}`,
      );
    });
  } else if (plan.orphanChallenges.length > 0) {
    lines.push(
      '这一章没有成组的论点，我们会按原文顺序一小段一小段读过去，并挑一两个关键知识点轻轻过招。',
    );
  } else {
    lines.push('这一章没有成组的论点，我们会按原文顺序一小段一小段读过去。');
  }
  lines.push(`**先说说你的直觉**：${stancePrompt.question}`);
  return {
    phase: 'chapter_opening',
    content: lines.join('\n\n'),
    structuredPayload: {
      contradictionMap,
      argumentTeasers: teasers,
      stancePrompt,
    },
  };
}
