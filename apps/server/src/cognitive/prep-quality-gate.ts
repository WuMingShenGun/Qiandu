import {
  computeDeterministicClusterId,
  type QuoteAnchor,
  type PrepMode,
} from '@qiandu/shared';
import { compareClustersByBookOrder } from './anchor-order.ts';
import type { createAnchorResolver } from './prep-anchor-resolver.ts';
import type {
  Generation,
  validateVerdicts,
  Validator,
} from './prep-schemas.ts';

export const MIN_OBJECT_IMPORTANCE = 2;
const MAX_CLUSTER_CHILDREN = 6;
const MIN_CLUSTER_CHILDREN = 3;
const MIN_OBJECTS_FOR_SINGLE_CHECKPOINT = 3;
export const MAX_CLUSTERS_PER_CHAPTER = 6;

export interface ClusterKnowledgeObject {
  objectId: string;
  statement: string;
  anchors: QuoteAnchor[];
  importance: number;
  objectType: string;
  stateVersion: number;
}

export interface ChapterContext {
  objects: ClusterKnowledgeObject[];
  units: {
    unitId: string;
    title: string | null;
    startAnchor: QuoteAnchor;
    endAnchor: QuoteAnchor;
  }[];
  prior: {
    objects: ClusterKnowledgeObject[];
    clusters: { clusterId: string; claim: string; childObjectIds: string[] }[];
  };
}

type Resolve = ReturnType<typeof createAnchorResolver>;
type Question = Generation['questions'][number] & {
  evidenceAnchors: QuoteAnchor[];
};
type Verdicts =
  typeof validateVerdicts extends Validator<infer Result> ? Result : never;

function selectClusters(options: {
  input: Generation;
  context: ChapterContext;
  resolve: Resolve;
  bookHash: string;
  chapterId: string;
  remainingClusterBudget: number;
  chapterTitle: string;
}) {
  const {
    input,
    context,
    resolve,
    bookHash,
    chapterId,
    remainingClusterBudget,
    chapterTitle,
  } = options;
  const members = new Map(
    [...context.prior.objects, ...context.objects].map((object) => [
      object.objectId,
      object,
    ]),
  );
  const keys = new Set<string>();
  let rejectedAnchors = 0;
  const clusters = input.clusters
    .flatMap((cluster, seq) => {
      const { claim, clusterKey } = cluster;
      if (
        !clusterKey ||
        keys.has(clusterKey) ||
        !claim ||
        claim === chapterTitle ||
        /^(?:第\s*[一二三四五六七八九十百\d]+\s*[章节篇]|(?:chapter|section|part)\s+[\divxlc]+)\s*[:：-]?\s*(?:要点|小结|摘要|总结|概述|summary|overview|key points)?[。.]?$/i.test(
          claim,
        )
      )
        return [];
      const anchors = cluster.anchors
        .map(resolve)
        .filter((anchor) => anchor !== null);
      const childObjectIds = [...new Set(cluster.childObjectIds)].filter((id) =>
        members.has(id),
      );
      if (
        childObjectIds.length < MIN_CLUSTER_CHILDREN ||
        childObjectIds.length > MAX_CLUSTER_CHILDREN ||
        !context.objects.some((object) =>
          childObjectIds.includes(object.objectId),
        )
      )
        return [];
      if (!anchors.length) {
        rejectedAnchors++;
        return [];
      }
      const childSnapshots = childObjectIds.map((id) => ({
        ...members.get(id)!,
        id,
      }));
      const unitIds = cluster.unitIds.filter((id) =>
        context.units.some((unit) => unit.unitId === id),
      );
      keys.add(clusterKey);
      return [
        {
          ...cluster,
          seq,
          anchors,
          childObjectIds,
          childSnapshots,
          unitIds,
        },
      ];
    })
    .sort((left, right) => right.importance - left.importance)
    .slice(
      0,
      Math.max(0, Math.min(remainingClusterBudget, MAX_CLUSTERS_PER_CHAPTER)),
    )
    .sort(compareClustersByBookOrder)
    .map((cluster, seq) => ({
      ...cluster,
      seq,
      clusterId: computeDeterministicClusterId(
        bookHash,
        chapterId,
        seq,
        cluster.claim,
      ),
    }));
  return { clusters, rejectedAnchors };
}

type Target = {
  questionType: Question['questionType'];
  clusterKey: string | null;
  objectIds: string[];
};

function targets(
  context: ChapterContext,
  clusters: ReturnType<typeof selectClusters>['clusters'],
) {
  const current = context.objects.map((object) => object.objectId);
  const required: Target[] = [];
  const optional: Target[] = [];
  const warmup: Target = {
    questionType: 'pre_reading',
    clusterKey: null,
    objectIds: current,
  };
  if (current.length) {
    required.push(warmup);
    optional.push(warmup);
  }
  for (const cluster of clusters)
    required.push({
      questionType: 'cluster_checkpoint',
      clusterKey: cluster.clusterKey,
      objectIds: cluster.childObjectIds,
    });
  if (!clusters.length && current.length >= MIN_OBJECTS_FOR_SINGLE_CHECKPOINT) {
    const ranked = context.objects.toSorted(
      (left, right) => right.importance - left.importance,
    );
    required.push({
      questionType: 'single_checkpoint',
      clusterKey: null,
      objectIds: [ranked[0]!.objectId],
    });
    optional.push({
      questionType: 'single_checkpoint',
      clusterKey: null,
      objectIds: [ranked[1]!.objectId],
    });
  }
  for (const objectId of current)
    required.push({
      questionType: 'variant',
      clusterKey: null,
      objectIds: [objectId],
    });
  return { required, optional };
}

function matches(question: Generation['questions'][number], target: Target) {
  return (
    question.questionType === target.questionType &&
    question.clusterKey === target.clusterKey &&
    question.coverageObjectIds.length > 0 &&
    question.coverageObjectIds.every((id) => target.objectIds.includes(id))
  );
}

const PRE_READING_META_NARRATIVE = new RegExp(
  [
    '本章|本节|本文|文中|书中|该章|此章|这一章|本段|原文|作者|笔者',
    '考察了哪些|提出了(?:什么|怎样的?|哪些)|举了(?:什么|哪些)|如何论证|怎样论证|论述了',
    '\\bthis\\s+(?:chapter|section|passage|book|text)\\b',
    '\\bthe\\s+(?:author|chapter|passage|text|book)\\b',
    '\\bwhat\\s+(?:does|did|do)\\s+the\\s+(?:author|chapter|text)\\b',
  ].join('|'),
  'i',
);

function preReadingUsesMetaNarrative(stem: string) {
  return PRE_READING_META_NARRATIVE.test(stem);
}

function verifyQuestion(
  question: Generation['questions'][number],
  resolve: Resolve,
): Question | null {
  const { stem, coverageObjectIds, answerPoints } = question;
  if (
    !question.questionKey ||
    !stem ||
    !answerPoints.length ||
    answerPoints.some(
      (point) => !point.text || !coverageObjectIds.includes(point.objectId),
    ) ||
    coverageObjectIds.some(
      (id) => !answerPoints.some((point) => point.objectId === id),
    ) ||
    (question.questionType === 'pre_reading' &&
      preReadingUsesMetaNarrative(stem))
  )
    return null;
  const evidenceAnchors = question.evidenceAnchors
    .map(resolve)
    .filter((anchor) => anchor !== null);
  return evidenceAnchors.length ? { ...question, evidenceAnchors } : null;
}

function verdictFailureReason(verdict: Verdicts[number]) {
  const details = `answerableFromBook=${verdict.answerableFromBook}, noAnswerLeakage=${verdict.noAnswerLeakage}, guessableBeforeReading=${verdict.guessableBeforeReading}, textAnswerable=${verdict.textAnswerable}`;
  const base = verdict.reason ? `${verdict.reason} (${details})` : details;
  return verdict.textAnswerable
    ? base
    : `${base}. Rewrite as a focused plain-text question answerable in 3–5 sentences without drawing, tables, timelines, mind maps, or checklist-style multi-part prompts.`;
}

interface Repair extends Target {
  questionKey: string;
  reason: string;
}

export async function qualityGate(options: {
  existingQuestions: Generation['questions'];
  prepMode: PrepMode;
  reuseStructure: boolean;
  input: Generation;
  context: ChapterContext;
  resolve: Resolve;
  bookHash: string;
  chapterId: string;
  chapterTitle: string;
  remainingClusterBudget: number;
  review: (questions: Question[], retry: boolean) => Promise<Verdicts>;
  repair: (failures: Repair[]) => Promise<Generation>;
}) {
  const { input, resolve, review, repair } = options;
  const context: ChapterContext = {
    ...options.context,
    objects: options.context.objects.filter(
      (object) => object.importance >= MIN_OBJECT_IMPORTANCE,
    ),
    prior: {
      ...options.context.prior,
      objects: options.context.prior.objects.filter(
        (object) => object.importance >= MIN_OBJECT_IMPORTANCE,
      ),
    },
  };
  const { clusters, rejectedAnchors } = selectClusters({ ...options, context });
  if (options.reuseStructure) {
    if (clusters.length !== input.clusters.length)
      throw new Error('Invalid existing cluster anchors or members.');
    for (const cluster of clusters) cluster.clusterId = cluster.clusterKey;
  }
  const structureOnly = options.prepMode === 'structure_only';
  const targetsToFill = structureOnly
    ? { required: [], optional: [] }
    : targets(context, clusters);
  const existing = options.existingQuestions.filter((question) =>
    verifyQuestion(question, resolve),
  );
  const required = targetsToFill.required.filter(
    (target) => !existing.some((question) => matches(question, target)),
  );
  const optional = targetsToFill.optional.filter(
    (target) => !existing.some((question) => matches(question, target)),
  );
  const selected = new Map<string, Target>();
  const passed: Question[] = [];
  const failures: Repair[] = [];
  const batch: Question[] = [];
  for (const [index, target] of [...required, ...optional].entries()) {
    const candidate = input.questions.find(
      (question) =>
        !selected.has(question.questionKey) && matches(question, target),
    );
    if (!candidate && index >= required.length) continue;
    let questionKey = candidate?.questionKey || `missing-${index}`;
    while (
      selected.has(questionKey) ||
      (!candidate?.questionKey &&
        input.questions.some(
          (question) => question.questionKey === questionKey,
        ))
    )
      questionKey += '-';
    selected.set(questionKey, target);
    const verified = candidate && verifyQuestion(candidate, resolve);
    if (verified) batch.push(verified);
    else if (index < required.length)
      failures.push({
        ...target,
        questionKey,
        reason:
          candidate &&
          target.questionType === 'pre_reading' &&
          preReadingUsesMetaNarrative(candidate.stem)
            ? 'Pre-reading question uses post-reading or meta-narrative framing. Ask about a before-reading prediction, intuition or everyday phenomenon without mentioning the chapter, text or author.'
            : 'Missing question or invalid stem, answer points, coverage or evidence. Supply verified original quotes.',
      });
  }

  async function check(questions: Question[], retry: boolean) {
    if (!questions.length) return;
    const verdicts = await review(questions, retry);
    for (const question of questions) {
      const { questionKey } = question;
      const matches = verdicts.filter(
        (verdict) => verdict.questionKey === questionKey,
      );
      const verdict = matches.length === 1 ? matches[0] : undefined;
      const hardPass = Boolean(
        verdict?.answerableFromBook &&
        verdict.noAnswerLeakage &&
        (question.questionType !== 'pre_reading' ||
          verdict.guessableBeforeReading === true),
      );
      if (verdict && hardPass && (verdict.textAnswerable || retry))
        passed.push(question);
      else if (!retry)
        failures.push({
          ...selected.get(questionKey)!,
          questionKey,
          reason: verdict
            ? verdictFailureReason(verdict)
            : 'Missing or duplicate QC verdict',
        });
    }
  }
  await check(batch, false);
  if (failures.length) {
    try {
      const regenerated = await repair(failures);
      const retryBatch = failures.flatMap((target) => {
        const candidate = regenerated.questions.find(
          (question) =>
            question.questionKey === target.questionKey &&
            matches(question, target),
        );
        const verified = candidate && verifyQuestion(candidate, resolve);
        return verified ? [verified] : [];
      });
      await check(retryBatch, true);
    } catch (error) {
      if (!passed.length) throw error;
    }
  }
  const accepted = clusters.filter(
    (cluster) =>
      structureOnly ||
      options.reuseStructure ||
      passed.some((question) => question.clusterKey === cluster.clusterKey),
  );
  const ids = new Map(
    context.prior.clusters.map((cluster) => [
      cluster.clusterId,
      cluster.clusterId,
    ]),
  );
  for (const cluster of accepted)
    ids.set(cluster.clusterKey, cluster.clusterId);
  const edges = input.edges.flatMap((edge) => {
    const source = ids.get(edge.source);
    const target = ids.get(edge.target);
    const anchor = resolve(edge.evidenceAnchor);
    if (
      !source ||
      !target ||
      !anchor ||
      source === target ||
      !accepted.some((cluster) => [source, target].includes(cluster.clusterId))
    )
      return [];
    return [{ source, target, anchor, edgeType: edge.edgeType }];
  });
  const questions = passed.map((question) => ({
    ...question,
    clusterId: question.clusterKey ? ids.get(question.clusterKey) : null,
  }));
  const incomplete = required.some(
    (target) => !questions.some((question) => matches(question, target)),
  );
  return {
    clusters: accepted,
    totalClusters: clusters.length + (structureOnly ? rejectedAnchors : 0),
    edges,
    questions,
    incomplete,
    invalidStructureAnchors: structureOnly && rejectedAnchors > 0,
  };
}
