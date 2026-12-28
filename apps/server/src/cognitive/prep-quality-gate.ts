import {
  checkBureaucraticStemStyle,
  computeDeterministicClusterId,
  MAX_CJK_STEM_CHARS,
  MAX_NON_CJK_STEM_WORDS,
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
const MAX_PRE_READING_QUESTIONS = 4;
const MIN_CLUSTER_CHECKPOINT_STEM_CHARS = 12;
const VERBATIM_LEAK_MIN_CHARS = 12;
export const MAX_CLUSTERS_PER_CHAPTER = 6;

function normalizeForLeakCheck(text: string): string {
  return text.replace(/[\p{P}\p{S}\s]+/gu, '').toLowerCase();
}

function clusterStemLeaksAnswerPoint(
  stem: string,
  answerPoints: readonly { readonly text: string }[],
): boolean {
  const normalizedStem = normalizeForLeakCheck(stem);
  if (normalizedStem.length < VERBATIM_LEAK_MIN_CHARS) return false;
  for (const point of answerPoints) {
    const normalizedPoint = normalizeForLeakCheck(point.text);
    if (normalizedPoint.length < VERBATIM_LEAK_MIN_CHARS) continue;
    for (
      let offset = 0;
      offset <= normalizedPoint.length - VERBATIM_LEAK_MIN_CHARS;
      offset += 1
    ) {
      if (
        normalizedStem.includes(
          normalizedPoint.slice(offset, offset + VERBATIM_LEAK_MIN_CHARS),
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface ClusterKnowledgeObject {
  objectId: string;
  statement: string;
  anchors: QuoteAnchor[];
  importance: number;
  objectType: string;
  stateVersion: number;
  status?: string;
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

type RepairReasonCode =
  | 'missing_question'
  | 'invalid_stem'
  | 'coverage_below_minimum'
  | 'cluster_stem_leaks_answer'
  | 'invalid_answer_points'
  | 'invalid_evidence_anchor'
  | 'pre_reading_meta_narrative'
  | 'bureaucratic_stem_style'
  | 'qc_verdict_failed'
  | 'qc_verdict_missing';

const STYLE_CHECKED_QUESTION_TYPES = new Set<Question['questionType']>([
  'cluster_checkpoint',
  'single_checkpoint',
  'variant',
]);

interface VerifyQuestionOptions {
  readonly retry?: boolean;
}

function bureaucraticStemRepairDetail(
  questionType: Question['questionType'],
): string {
  const targetGuidance =
    questionType === 'variant'
      ? '1–2 crisp sentences (<= 65 Chinese chars / <= 42 English words) with one concrete mini-scenario and one direct question'
      : '1–3 crisp, plain-spoken questions (30–70 Chinese chars / 20–45 English words) using natural everyday question hooks ("为什么…？靠什么…？有什么代价？")';
  return `Stem uses stiff exam-essay phrasing ("请从…维度/角度", "本章对…", "及其深远影响") or exceeds length cap (<= ${MAX_CJK_STEM_CHARS} CJK chars / <= ${MAX_NON_CJK_STEM_WORDS} English words). Cut the preamble and rewrite as ${targetGuidance}.`;
}

interface RepairReason {
  readonly code: RepairReasonCode;
  readonly detail: string;
}

function verifyQuestionWithReason(
  question: Generation['questions'][number],
  resolve: Resolve,
  clusterChildCount?: number,
  options: VerifyQuestionOptions = {},
):
  | { readonly ok: true; readonly question: Question }
  | { readonly ok: false; readonly reason: RepairReason } {
  const { stem, coverageObjectIds, answerPoints } = question;
  if (!question.questionKey || !stem)
    return {
      ok: false,
      reason: {
        code: 'invalid_stem',
        detail: 'Missing questionKey or empty stem.',
      },
    };
  if (question.questionType === 'cluster_checkpoint') {
    const uniqueCount = new Set(coverageObjectIds).size;
    const effectiveClusterSize = clusterChildCount ?? uniqueCount;
    const minRequired = Math.min(
      MIN_CLUSTER_CHILDREN,
      clusterChildCount ?? MIN_CLUSTER_CHILDREN,
    );
    if (uniqueCount < minRequired)
      return {
        ok: false,
        reason: {
          code: 'coverage_below_minimum',
          detail: `coverageBelowMinimum: covered ${uniqueCount} unique objects, minimum required is ${minRequired}.`,
        },
      };
    if (
      effectiveClusterSize >= MIN_CLUSTER_CHILDREN &&
      (stem.trim().length < MIN_CLUSTER_CHECKPOINT_STEM_CHARS ||
        clusterStemLeaksAnswerPoint(stem, answerPoints))
    )
      return {
        ok: false,
        reason: {
          code: 'cluster_stem_leaks_answer',
          detail:
            'cluster_checkpoint stem leaks answerPoint verbatim or lacks framing',
        },
      };
  }
  if (
    !answerPoints.length ||
    answerPoints.some(
      (point) => !point.text || !coverageObjectIds.includes(point.objectId),
    ) ||
    coverageObjectIds.some(
      (id) => !answerPoints.some((point) => point.objectId === id),
    )
  )
    return {
      ok: false,
      reason: {
        code: 'invalid_answer_points',
        detail:
          'answerPoints and coverageObjectIds must form a complete bijection with non-empty text.',
      },
    };
  if (
    question.questionType === 'pre_reading' &&
    preReadingUsesMetaNarrative(stem)
  )
    return {
      ok: false,
      reason: {
        code: 'pre_reading_meta_narrative',
        detail:
          'Pre-reading question uses post-reading or meta-narrative framing. Ask about a before-reading prediction, intuition or everyday phenomenon without mentioning the chapter, text or author.',
      },
    };
  const evidenceAnchors = question.evidenceAnchors
    .map(resolve)
    .filter((anchor) => anchor !== null);
  if (!evidenceAnchors.length)
    return {
      ok: false,
      reason: {
        code: 'invalid_evidence_anchor',
        detail:
          'No valid verbatim evidence anchors resolved on current pages. Supply verified original quotes.',
      },
    };
  if (
    !options.retry &&
    STYLE_CHECKED_QUESTION_TYPES.has(question.questionType) &&
    !checkBureaucraticStemStyle(stem).ok
  )
    return {
      ok: false,
      reason: {
        code: 'bureaucratic_stem_style',
        detail: bureaucraticStemRepairDetail(question.questionType),
      },
    };
  return { ok: true, question: { ...question, evidenceAnchors } };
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
  reason: RepairReason;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error || error instanceof DOMException) &&
    error.name === 'AbortError'
  );
}

export async function qualityGate(options: {
  existingQuestions: Generation['questions'];
  prepMode: PrepMode;
  reuseStructure: boolean;
  input: Generation;
  context: ChapterContext;
  priorClusters?: readonly { readonly clusterId: string }[];
  resolve: Resolve;
  bookHash: string;
  chapterId: string;
  chapterTitle: string;
  remainingClusterBudget: number;
  review: (
    questions: Question[],
    retry: boolean,
    stance?: Generation['stance'],
  ) => Promise<Verdicts>;
  repair: (failures: Repair[]) => Promise<Generation>;
}) {
  const { input, resolve, review, repair } = options;
  const isActive = (object: ClusterKnowledgeObject) =>
    object.importance >= MIN_OBJECT_IMPORTANCE && object.status !== 'disabled';
  const context: ChapterContext = {
    ...options.context,
    objects: options.context.objects.filter(isActive),
    prior: {
      ...options.context.prior,
      objects: options.context.prior.objects.filter(isActive),
    },
  };
  const { clusters, rejectedAnchors } = selectClusters({ ...options, context });
  if (options.reuseStructure) {
    if (clusters.length !== input.clusters.length)
      throw new Error('Invalid existing cluster anchors or members.');
    for (const cluster of clusters) cluster.clusterId = cluster.clusterKey;
  }
  const clusterChildCounts = new Map(
    clusters.map((cluster) => [
      cluster.clusterKey,
      cluster.childObjectIds.length,
    ]),
  );
  const structureOnly = options.prepMode === 'structure_only';
  const targetsToFill = structureOnly
    ? { required: [], optional: [] }
    : targets(context, clusters);
  const existing = options.existingQuestions.filter(
    (question) =>
      verifyQuestionWithReason(
        question,
        resolve,
        question.clusterKey
          ? clusterChildCounts.get(question.clusterKey)
          : undefined,
        { retry: true },
      ).ok,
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
  const preReadingTarget: Target = {
    questionType: 'pre_reading',
    clusterKey: null,
    objectIds: [],
  };
  // 读前题与 stance 走独立通道：可降级，失败直接丢弃、不触发 repair，以免多付一次模型往返或把章节标为 partial_available。
  // 增量补题（existing 已有 pre_reading）时不再追加重复的读前题，保留既有记录。
  const hasExistingPreReading = existing.some(
    (question) => question.questionType === 'pre_reading',
  );
  const preReadingCandidates =
    structureOnly || hasExistingPreReading
      ? []
      : input.questions
          .filter(
            (question) =>
              question.questionType === 'pre_reading' &&
              question.clusterKey == null,
          )
          .slice(0, MAX_PRE_READING_QUESTIONS);
  for (const candidate of preReadingCandidates) {
    if (!candidate.questionKey || selected.has(candidate.questionKey)) continue;
    selected.set(candidate.questionKey, preReadingTarget);
    const verified = verifyQuestionWithReason(candidate, resolve);
    if (verified.ok) batch.push(verified.question);
  }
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
    const isRequired = index < required.length;
    const verified =
      candidate &&
      verifyQuestionWithReason(
        candidate,
        resolve,
        target.questionType === 'cluster_checkpoint'
          ? target.objectIds.length
          : undefined,
        { retry: !isRequired },
      );
    if (verified?.ok) batch.push(verified.question);
    else if (isRequired)
      failures.push({
        ...target,
        questionKey,
        reason: verified
          ? verified.reason
          : {
              code: 'missing_question',
              detail:
                'Missing question for required target. Supply a valid question with verified original quotes.',
            },
      });
  }

  const stanceCandidate = structureOnly ? null : (input.stance ?? null);
  let passedStance: Generation['stance'] = null;
  async function check(
    questions: Question[],
    retry: boolean,
    outFailures: Repair[] = failures,
    stanceToReview: Generation['stance'] = null,
  ) {
    if (!questions.length && !stanceToReview) return;
    const verdicts = await review(questions, retry, stanceToReview);
    for (const question of questions) {
      const { questionKey } = question;
      const matches = verdicts.filter(
        (verdict) => verdict.questionKey === questionKey,
      );
      const verdict = matches.length === 1 ? matches[0] : undefined;
      const isPreReading = question.questionType === 'pre_reading';
      const hardPass = Boolean(
        verdict?.answerableFromBook &&
        verdict.noAnswerLeakage &&
        (!isPreReading || verdict.guessableBeforeReading === true),
      );
      if (verdict && hardPass && (verdict.textAnswerable || retry))
        passed.push(question);
      else if (!retry && !isPreReading)
        outFailures.push({
          ...selected.get(questionKey)!,
          questionKey,
          reason: verdict
            ? {
                code: 'qc_verdict_failed',
                detail: verdictFailureReason(verdict),
              }
            : {
                code: 'qc_verdict_missing',
                detail: 'Missing or duplicate QC verdict.',
              },
        });
    }
    if (stanceToReview) {
      const stanceMatches = verdicts.filter(
        (verdict) => verdict.questionKey === stanceToReview.questionKey,
      );
      const stanceVerdict =
        stanceMatches.length === 1 ? stanceMatches[0] : undefined;
      if (
        stanceVerdict?.answerableFromBook &&
        stanceVerdict.noAnswerLeakage &&
        stanceVerdict.guessableBeforeReading
      )
        passedStance = stanceToReview;
    }
  }
  let repairFailed = false;
  await check(batch, false, failures, stanceCandidate);
  if (failures.length) {
    try {
      const regenerated = await repair(failures);
      const retryBatch = failures.flatMap((target) => {
        const candidate = regenerated.questions.find(
          (question) =>
            question.questionKey === target.questionKey &&
            matches(question, target),
        );
        const verified =
          candidate &&
          verifyQuestionWithReason(
            candidate,
            resolve,
            target.questionType === 'cluster_checkpoint'
              ? target.objectIds.length
              : undefined,
            { retry: true },
          );
        return verified?.ok ? [verified.question] : [];
      });
      await check(retryBatch, true);
    } catch (error) {
      if (isAbortError(error)) throw error;
      repairFailed = true;
    }
  }
  const hasQualifiedClusterCheckpoint = [...existing, ...passed].some(
    (question) => question.questionType === 'cluster_checkpoint',
  );
  const hasSingleCheckpoint = [...existing, ...passed].some(
    (question) => question.questionType === 'single_checkpoint',
  );
  if (
    !structureOnly &&
    !repairFailed &&
    clusters.length > 0 &&
    !hasQualifiedClusterCheckpoint &&
    !hasSingleCheckpoint &&
    context.objects.length >= MIN_OBJECTS_FOR_SINGLE_CHECKPOINT
  ) {
    const fallbackAll = targets(context, []);
    const fallbackTargets = [
      ...fallbackAll.required,
      ...fallbackAll.optional,
    ].filter((target) => target.questionType === 'single_checkpoint');
    const fallbackRequests: Repair[] = fallbackTargets.map((target, index) => {
      let questionKey = `fallback-single-${index}`;
      while (selected.has(questionKey)) questionKey += '-';
      selected.set(questionKey, target);
      return {
        ...target,
        questionKey,
        reason: {
          code: 'missing_question',
          detail:
            'All cluster checkpoints failed QC. Generate a fallback single_checkpoint question covering the highest-importance object.',
        },
      };
    });
    if (fallbackRequests.length) {
      try {
        const regenerated = await repair(fallbackRequests);
        const fallbackBatch: Question[] = [];
        const fallbackQcFailures: Repair[] = [];
        for (const target of fallbackRequests) {
          const candidate = regenerated.questions.find(
            (question) =>
              question.questionKey === target.questionKey &&
              matches(question, target),
          );
          const verified =
            candidate && verifyQuestionWithReason(candidate, resolve);
          if (verified?.ok) {
            fallbackBatch.push(verified.question);
          } else if (verified?.reason.code === 'bureaucratic_stem_style') {
            fallbackQcFailures.push({
              ...target,
              reason: verified.reason,
            });
          }
        }
        await check(fallbackBatch, false, fallbackQcFailures);
        if (fallbackQcFailures.length) {
          const repaired = await repair(fallbackQcFailures);
          const fallbackRetry = fallbackQcFailures.flatMap((target) => {
            const candidate = repaired.questions.find(
              (question) =>
                question.questionKey === target.questionKey &&
                matches(question, target),
            );
            const verified =
              candidate &&
              verifyQuestionWithReason(candidate, resolve, undefined, {
                retry: true,
              });
            return verified?.ok ? [verified.question] : [];
          });
          await check(fallbackRetry, true, fallbackQcFailures);
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        repairFailed = true;
      }
    }
  }
  const usableClusterKeys = new Set(
    [...existing, ...passed]
      .filter(
        (question) =>
          question.questionType === 'cluster_checkpoint' && question.clusterKey,
      )
      .map((question) => question.clusterKey!),
  );
  const usableClusters = clusters.filter((cluster) =>
    usableClusterKeys.has(cluster.clusterKey),
  );
  const unusableClusters = clusters.filter(
    (cluster) => !usableClusterKeys.has(cluster.clusterKey),
  );
  const ids = new Map(
    [...context.prior.clusters, ...(options.priorClusters ?? [])].map(
      (cluster) => [cluster.clusterId, cluster.clusterId],
    ),
  );
  for (const cluster of clusters)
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
      !clusters.some((cluster) => [source, target].includes(cluster.clusterId))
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
    clusters,
    usableClusters,
    unusableClusters,
    totalClusters: clusters.length + (structureOnly ? rejectedAnchors : 0),
    edges,
    questions,
    stance: passedStance,
    incomplete,
    repairFailed,
    invalidStructureAnchors: structureOnly && rejectedAnchors > 0,
  };
}
