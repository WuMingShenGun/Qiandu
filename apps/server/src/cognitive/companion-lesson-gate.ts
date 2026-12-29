import {
  COGNITIVE_ARCHETYPES,
  checkBureaucraticStemStyle,
  type BookQaLanguage,
  type CognitiveArchetype,
  type CompanionLessonAsset,
  type CompanionLessonCluster,
  type CompanionLessonContradictionMap,
  type CompanionLessonDilemmaCase,
  type CompanionLessonPriorHook,
  type CompanionLessonUnitBeatGuide,
  type QuoteAnchor,
} from '@qiandu/shared';
import { compareClustersByBookOrder } from './anchor-order.ts';
import type {
  CompanionLessonDraft,
  CompanionLessonQcOutput,
  PrepCompanionLessonPromptInput,
  PrepQcCompanionLessonPromptInput,
} from './prep-companion-lesson-prompts.ts';

type PromptLessonCluster =
  PrepCompanionLessonPromptInput['orderedClusters'][number];
type PromptLessonUnit = PrepCompanionLessonPromptInput['readingUnits'][number];
type PromptLessonRepairTargets = NonNullable<
  PrepCompanionLessonPromptInput['repairTargets']
>;

const META_NARRATIVE = new RegExp(
  [
    '本章|本节|本文|文中|书中|本书|该章|此章|这一章|本段|原文|作者|笔者',
    '\\bthis\\s+(?:chapter|section|passage|book|text)\\b',
    '\\bthe\\s+(?:author|chapter|passage|text|book)\\b',
    '\\bwhat\\s+(?:does|did|do)\\s+the\\s+(?:author|chapter|text)\\b',
    '\\bin\\s+this\\s+(?:chapter|section|book|passage)\\b',
    '\\baccording\\s+to\\s+the\\s+(?:author|chapter|book|text)\\b',
  ].join('|'),
  'i',
);

const INTERNAL_TERM_PATTERNS: readonly {
  readonly pattern: RegExp;
  readonly label: string;
}[] = [
  {
    pattern: /(?:^|[^A-Za-z0-9])L1(?:\/L2)?(?![A-Za-z0-9])/,
    label: 'L1',
  },
  {
    pattern: /(?:^|[^A-Za-z0-9])L2(?![A-Za-z0-9])/,
    label: 'L2',
  },
  { pattern: /论证簇|簇/, label: '簇' },
  { pattern: /知识对象/, label: '知识对象' },
  { pattern: /FSRS/i, label: 'FSRS' },
  { pattern: /reading_unit/i, label: 'reading_unit' },
  { pattern: /检查点/, label: '检查点' },
  { pattern: /能力表/, label: '能力表' },
  {
    pattern: /(?<![A-Za-z])(?:Hard|Again|Easy)(?![A-Za-z])/,
    label: 'Hard/Again/Easy',
  },
];

const CONFIDENCE_TIME_PATTERN =
  /(?:0\s*[-–—~至到]\s*100\s*(?:信心|置信|把握)|信心值|把握度百分比|倒计时|预计[^。！？\n]{0,10}(?:分钟|秒)|约\s*\d+\s*分钟)/;

const SPOILER_PHRASE_PATTERN =
  /(?:答案是|答案就是|标准答案|结论就是|结论是|因此作者认为|作者认为|作者指出|作者提出|作者在文中|真正的原因(?:是|在于)|本质上(?:就)?是|\bthe answer is\b|\bin conclusion\b|\bthe author (?:argues|points out|proposes|claims)\b)/i;

const OPTION_C_LABEL = '暂无直觉';

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error || error instanceof DOMException) &&
    error.name === 'AbortError'
  );
}

function normalizeForLeak(text: string): string {
  return text.replace(/[\p{P}\p{S}\s]+/gu, '').toLowerCase();
}

function lessonTextHasMetaNarrative(text: string): boolean {
  return META_NARRATIVE.test(text);
}

function lessonTextHasForbiddenTerm(text: string): boolean {
  return INTERNAL_TERM_PATTERNS.some(({ pattern }) => pattern.test(text));
}

function lessonTextIsBureaucratic(text: string): boolean {
  return checkBureaucraticStemStyle(text).bureaucraticMatch !== null;
}

function lessonTextHasConfidenceOrTimePrompt(text: string): boolean {
  return CONFIDENCE_TIME_PATTERN.test(text);
}

function lessonTextSpoilsClaim(
  text: string,
  claims: readonly string[],
): boolean {
  if (SPOILER_PHRASE_PATTERN.test(text)) return true;
  const normalizedText = normalizeForLeak(text);
  if (!normalizedText) return false;
  for (const claim of claims) {
    const normalizedClaim = normalizeForLeak(claim);
    if (!normalizedClaim) continue;
    if (normalizedText.includes(normalizedClaim)) return true;
    for (const clause of claim.split(/[，。；：、,.!?;:\n\r\t]+/)) {
      const normalizedClause = normalizeForLeak(clause);
      if (
        normalizedClause.length >= 6 &&
        normalizedText.includes(normalizedClause)
      )
        return true;
    }
    if (normalizedClaim.length >= 8) {
      for (let index = 0; index <= normalizedClaim.length - 8; index += 1) {
        if (normalizedText.includes(normalizedClaim.slice(index, index + 8)))
          return true;
      }
    }
  }
  return false;
}

interface ProseCheckOptions {
  readonly meta: boolean;
  readonly terms: boolean;
  readonly bureaucratic: boolean;
  readonly confidenceTime: boolean;
  readonly spoilerClaims?: readonly string[];
}

function checkProse(
  text: string,
  field: string,
  options: ProseCheckOptions,
): { readonly ok: boolean; readonly issues: CompanionLessonRuleIssue[] } {
  const issues: CompanionLessonRuleIssue[] = [];
  const trimmed = text.trim();
  if (!trimmed) {
    issues.push(
      ruleIssue(null, 'cluster', field, 'empty', `${field} is empty.`),
    );
    return { ok: false, issues };
  }
  if (options.meta && lessonTextHasMetaNarrative(trimmed))
    issues.push(
      ruleIssue(
        null,
        'cluster',
        field,
        'meta_narrative',
        `${field} uses meta-narrative framing about the chapter/text/author.`,
      ),
    );
  if (options.terms && lessonTextHasForbiddenTerm(trimmed))
    issues.push(
      ruleIssue(
        null,
        'cluster',
        field,
        'forbidden_internal_term',
        `${field} exposes a forbidden internal term.`,
      ),
    );
  if (options.bureaucratic && lessonTextIsBureaucratic(trimmed))
    issues.push(
      ruleIssue(
        null,
        'cluster',
        field,
        'bureaucratic_style',
        `${field} uses stiff bureaucratic essay phrasing.`,
      ),
    );
  if (options.confidenceTime && lessonTextHasConfidenceOrTimePrompt(trimmed))
    issues.push(
      ruleIssue(
        null,
        'cluster',
        field,
        'confidence_or_time_prompt',
        `${field} requests confidence scores or time estimates.`,
      ),
    );
  if (
    options.spoilerClaims &&
    lessonTextSpoilsClaim(trimmed, options.spoilerClaims)
  )
    issues.push(
      ruleIssue(
        null,
        'cluster',
        field,
        'spoiler_or_claim_leak',
        `${field} leaks the author's conclusion or cluster claim.`,
      ),
    );
  return { ok: issues.length === 0, issues };
}

interface CompanionLessonRuleIssue {
  readonly scope: 'contradictionMap' | 'priorHook' | 'cluster';
  readonly clusterKey: string | null;
  readonly field: string;
  readonly code: string;
  readonly detail: string;
}

function ruleIssue(
  clusterKey: string | null,
  scope: CompanionLessonRuleIssue['scope'],
  field: string,
  code: string,
  detail: string,
): CompanionLessonRuleIssue {
  return { scope, clusterKey, field, code, detail };
}

export interface CompanionLessonRuleInput {
  readonly orderedClusters: readonly PromptLessonCluster[];
  readonly readingUnits: readonly PromptLessonUnit[];
  readonly cognitiveArchetype: CognitiveArchetype;
  readonly qaLanguage: BookQaLanguage;
  readonly chapterContextPrefix: string;
  readonly resolve: (input: {
    readonly physicalPage: number;
    readonly quote: string;
  }) => QuoteAnchor | null;
}

interface CompanionLessonRuleCluster {
  readonly clusterKey: string;
  readonly orderOk: boolean;
  readonly teaser: string | null;
  readonly dilemmaCase: CompanionLessonDilemmaCase | null;
  readonly commonMisconceptions: readonly string[];
  readonly boundaryStressTests: readonly string[];
  readonly unitBeatGuides: readonly CompanionLessonUnitBeatGuide[];
  readonly issues: readonly CompanionLessonRuleIssue[];
  readonly coreOk: boolean;
}

interface CompanionLessonRuleResult {
  readonly contradictionMap: CompanionLessonContradictionMap | null;
  readonly priorHook: CompanionLessonPriorHook | null;
  readonly clusters: ReadonlyMap<string, CompanionLessonRuleCluster>;
  readonly orderedClusterIds: readonly string[];
  readonly orderValid: boolean;
  readonly issues: readonly CompanionLessonRuleIssue[];
}

interface CompanionLessonRuleEvaluationResult {
  readonly result: CompanionLessonRuleResult;
  readonly hasContent: boolean;
}

function proseCheck(
  clusterKey: string | null,
  scope: CompanionLessonRuleIssue['scope'],
  text: string,
  field: string,
  options: ProseCheckOptions,
): {
  readonly ok: boolean;
  readonly value: string;
  readonly issues: CompanionLessonRuleIssue[];
} {
  const checked = checkProse(text, field, options);
  const issues = checked.issues.map((issue) => ({
    ...issue,
    scope,
    clusterKey,
  }));
  return { ok: checked.ok, value: text.trim(), issues };
}

function validAnchor(
  resolve: CompanionLessonRuleInput['resolve'],
  input: { readonly physicalPage: number; readonly quote: string } | undefined,
): QuoteAnchor | null {
  if (!input) return null;
  try {
    return resolve(input);
  } catch {
    return null;
  }
}

function evaluateContradictionMap(
  draft: CompanionLessonDraft,
  hasContent: boolean,
): {
  readonly value: CompanionLessonContradictionMap | null;
  readonly issues: readonly CompanionLessonRuleIssue[];
} {
  if (!hasContent && !draft.contradictionMap)
    return { value: null, issues: [] };
  if (!draft.contradictionMap)
    return {
      value: null,
      issues: [
        ruleIssue(
          null,
          'contradictionMap',
          'contradictionMap',
          'missing_contradiction_map',
          'contradictionMap is required for a chapter with content.',
        ),
      ],
    };
  const options: ProseCheckOptions = {
    meta: true,
    terms: true,
    bureaucratic: true,
    confidenceTime: true,
  };
  const coreQuestion = proseCheck(
    null,
    'contradictionMap',
    draft.contradictionMap.coreQuestion,
    'contradictionMap.coreQuestion',
    options,
  );
  const targetMisconception = proseCheck(
    null,
    'contradictionMap',
    draft.contradictionMap.targetMisconception,
    'contradictionMap.targetMisconception',
    options,
  );
  const issues = [...coreQuestion.issues, ...targetMisconception.issues];
  // A direct spoiler phrase in the contradiction map also violates the pre-reading gate.
  for (const [field, value] of [
    ['contradictionMap.coreQuestion', coreQuestion.value],
    ['contradictionMap.targetMisconception', targetMisconception.value],
  ] as const) {
    if (SPOILER_PHRASE_PATTERN.test(value))
      issues.push(
        ruleIssue(
          null,
          'contradictionMap',
          field,
          'spoiler_phrase',
          `${field} uses an explicit conclusion-revealing phrase.`,
        ),
      );
  }
  if (issues.length > 0) return { value: null, issues };
  return {
    value: {
      coreQuestion: coreQuestion.value,
      targetMisconception: targetMisconception.value,
    },
    issues,
  };
}

function evaluatePriorHook(
  draft: CompanionLessonDraft,
  claims: readonly string[],
  hasContent: boolean,
): {
  readonly value: CompanionLessonPriorHook | null;
  readonly issues: readonly CompanionLessonRuleIssue[];
} {
  if (!hasContent && !draft.priorHook) return { value: null, issues: [] };
  if (!draft.priorHook)
    return {
      value: null,
      issues: [
        ruleIssue(
          null,
          'priorHook',
          'priorHook',
          'missing_prior_hook',
          'priorHook is required for a chapter with content.',
        ),
      ],
    };
  const options: ProseCheckOptions = {
    meta: true,
    terms: true,
    bureaucratic: true,
    confidenceTime: true,
    spoilerClaims: claims,
  };
  const issues: CompanionLessonRuleIssue[] = [];
  const question = proseCheck(
    null,
    'priorHook',
    draft.priorHook.question,
    'priorHook.question',
    options,
  );
  issues.push(...question.issues);
  const rawOptions = draft.priorHook.options;
  if (
    rawOptions.length !== 3 ||
    rawOptions[0]?.key !== 'A' ||
    rawOptions[1]?.key !== 'B' ||
    rawOptions[2]?.key !== 'C'
  ) {
    issues.push(
      ruleIssue(
        null,
        'priorHook',
        'priorHook.options',
        'invalid_prior_hook_options',
        'priorHook.options must contain exactly A, B, C in order.',
      ),
    );
    return { value: null, issues };
  }
  const optionsChecked = rawOptions.map((option, index) =>
    proseCheck(
      null,
      'priorHook',
      option.label,
      `priorHook.options.${index}`,
      options,
    ),
  );
  for (const checked of optionsChecked) issues.push(...checked.issues);
  if (rawOptions[2]!.label.trim() !== OPTION_C_LABEL)
    issues.push(
      ruleIssue(
        null,
        'priorHook',
        'priorHook.options.C',
        'prior_hook_option_c_label',
        `priorHook option C must be labeled ${OPTION_C_LABEL}.`,
      ),
    );
  if (
    normalizeForLeak(optionsChecked[0]!.value) ===
      normalizeForLeak(optionsChecked[1]!.value) &&
    optionsChecked[0]!.value.length > 0
  )
    issues.push(
      ruleIssue(
        null,
        'priorHook',
        'priorHook.options',
        'duplicate_prior_hook_options',
        'priorHook options A and B must be mutually distinct.',
      ),
    );
  if (issues.length > 0) return { value: null, issues };
  return {
    value: {
      question: question.value,
      options: rawOptions.map((option) => ({
        key: option.key,
        label: option.label.trim(),
      })),
    },
    issues,
  };
}

function evaluateCluster(
  draftCluster: CompanionLessonDraft['clusters'][number],
  expected: PromptLessonCluster,
  orderOk: boolean,
  resolve: CompanionLessonRuleInput['resolve'],
  claims: readonly string[],
): CompanionLessonRuleCluster {
  const clusterKey = expected.clusterKey;
  const issues: CompanionLessonRuleIssue[] = [];
  const push = (field: string, code: string, detail: string): void => {
    issues.push(ruleIssue(clusterKey, 'cluster', field, code, detail));
  };
  const proseOptions: ProseCheckOptions = {
    meta: true,
    terms: true,
    bureaucratic: true,
    confidenceTime: true,
  };
  const spoilerOptions: ProseCheckOptions = {
    ...proseOptions,
    spoilerClaims: claims,
  };

  const teaserCheck = proseCheck(
    clusterKey,
    'cluster',
    draftCluster.teaser,
    'teaser',
    spoilerOptions,
  );
  issues.push(...teaserCheck.issues);
  const teaser = teaserCheck.ok ? teaserCheck.value : null;

  let dilemmaCase: CompanionLessonDilemmaCase | null = null;
  const draftDilemma = draftCluster.dilemmaCase;
  if (!draftDilemma) {
    push('dilemmaCase', 'missing_dilemma_case', 'dilemmaCase is missing.');
  } else {
    const promptCheck = proseCheck(
      clusterKey,
      'cluster',
      draftDilemma.prompt,
      'dilemmaCase.prompt',
      spoilerOptions,
    );
    issues.push(...promptCheck.issues);
    if (!draftDilemma.antiSpoilerCheckNote.trim())
      push(
        'dilemmaCase.antiSpoilerCheckNote',
        'missing_anti_spoiler_note',
        'dilemmaCase.antiSpoilerCheckNote is empty.',
      );
    const anchor = validAnchor(resolve, draftDilemma.anchor);
    if (!anchor)
      push(
        'dilemmaCase.anchor',
        'invalid_anchor',
        'dilemmaCase.anchor cannot be verified on the stated page.',
      );
    if (promptCheck.ok && anchor && draftDilemma.antiSpoilerCheckNote.trim())
      dilemmaCase = { prompt: promptCheck.value, anchor };
  }

  const misconceptionOptions: ProseCheckOptions = {
    meta: true,
    terms: true,
    bureaucratic: true,
    confidenceTime: true,
  };
  const commonMisconceptions: string[] = [];
  const rawMisconceptions = draftCluster.commonMisconceptions;
  if (rawMisconceptions.length < 1 || rawMisconceptions.length > 3)
    push(
      'commonMisconceptions',
      'invalid_misconception_count',
      'commonMisconceptions must contain 1 to 3 items.',
    );
  rawMisconceptions.forEach((item, index) => {
    const checked = proseCheck(
      clusterKey,
      'cluster',
      item,
      `commonMisconceptions.${index}`,
      misconceptionOptions,
    );
    if (checked.ok) commonMisconceptions.push(checked.value);
    issues.push(...checked.issues);
  });

  const boundaryStressTests: string[] = [];
  const rawStressTests = draftCluster.boundaryStressTests;
  if (rawStressTests.length < 1 || rawStressTests.length > 2)
    push(
      'boundaryStressTests',
      'invalid_stress_test_count',
      'boundaryStressTests must contain 1 to 2 items.',
    );
  rawStressTests.forEach((item, index) => {
    const checked = proseCheck(
      clusterKey,
      'cluster',
      item,
      `boundaryStressTests.${index}`,
      misconceptionOptions,
    );
    if (checked.ok) boundaryStressTests.push(checked.value);
    issues.push(...checked.issues);
  });

  const expectedUnits = [...new Set(expected.unitIds)];
  const rawGuides = draftCluster.unitBeatGuides;
  const guideUnitSequence = rawGuides.map((guide) => guide.unitId);
  if (
    guideUnitSequence.length !== expectedUnits.length ||
    guideUnitSequence.some((unitId, index) => unitId !== expectedUnits[index])
  )
    push(
      'unitBeatGuides',
      'unit_beat_guides_mismatch',
      'unitBeatGuides must cover the cluster readingUnits in exact book order.',
    );
  const unitBeatGuides: CompanionLessonUnitBeatGuide[] = [];
  const usedGuideIndexes = new Set<number>();
  for (const unitId of expectedUnits) {
    const index = rawGuides.findIndex(
      (guide, candidateIndex) =>
        !usedGuideIndexes.has(candidateIndex) && guide.unitId === unitId,
    );
    if (index < 0) {
      push(
        `unitBeatGuides.${unitId}`,
        'missing_unit_beat_guide',
        `Missing unitBeatGuide for unit ${unitId}.`,
      );
      continue;
    }
    usedGuideIndexes.add(index);
    const guide = rawGuides[index]!;
    const focusCheck = proseCheck(
      clusterKey,
      'cluster',
      guide.focusHint,
      `unitBeatGuides.${unitId}.focusHint`,
      spoilerOptions,
    );
    issues.push(...focusCheck.issues);
    const anchor = validAnchor(resolve, guide.anchor);
    if (!anchor)
      push(
        `unitBeatGuides.${unitId}.anchor`,
        'invalid_anchor',
        `unitBeatGuides.${unitId}.anchor cannot be verified on the stated page.`,
      );
    if (focusCheck.ok && anchor)
      unitBeatGuides.push({
        unitId,
        focusHint: focusCheck.value,
        anchor,
      });
  }
  rawGuides.forEach((guide, index) => {
    if (!expectedUnits.includes(guide.unitId) || usedGuideIndexes.has(index)) {
      if (!expectedUnits.includes(guide.unitId))
        push(
          `unitBeatGuides.${index}`,
          'unexpected_unit_beat_guide',
          `Unexpected unitBeatGuide for unit ${guide.unitId}.`,
        );
    }
  });

  return {
    clusterKey,
    orderOk,
    teaser,
    dilemmaCase,
    commonMisconceptions,
    boundaryStressTests,
    unitBeatGuides,
    issues,
    coreOk:
      orderOk &&
      teaser !== null &&
      commonMisconceptions.length >= 1 &&
      boundaryStressTests.length >= 1,
  };
}

export function evaluateCompanionLessonRules(
  draft: CompanionLessonDraft,
  input: CompanionLessonRuleInput,
): CompanionLessonRuleEvaluationResult {
  const expectedKeys = input.orderedClusters.map(
    (cluster) => cluster.clusterKey,
  );
  const claims = input.orderedClusters.map((cluster) => cluster.claim);
  const hasContent =
    input.orderedClusters.length > 0 || input.readingUnits.length > 0;
  const issues: CompanionLessonRuleIssue[] = [];

  const contradictionMap = evaluateContradictionMap(draft, hasContent);
  issues.push(...contradictionMap.issues);
  const priorHook = evaluatePriorHook(draft, claims, hasContent);
  issues.push(...priorHook.issues);

  const draftKeys = draft.clusters.map((cluster) => cluster.clusterKey);
  const duplicateKeys = draftKeys.filter(
    (key, index) => draftKeys.indexOf(key) !== index,
  );
  const unknownKeys = draftKeys.filter((key) => !expectedKeys.includes(key));
  const orderValid =
    duplicateKeys.length === 0 &&
    unknownKeys.length === 0 &&
    draftKeys.length === expectedKeys.length &&
    draftKeys.every((key, index) => key === expectedKeys[index]);
  if (!orderValid)
    issues.push(
      ruleIssue(
        null,
        'cluster',
        'orderedClusterIds',
        'cluster_order_invalid',
        `Draft clusters must match orderedClusters in exact book order (${expectedKeys.join(', ')}).`,
      ),
    );
  if (unknownKeys.length > 0)
    issues.push(
      ruleIssue(
        null,
        'cluster',
        'orderedClusterIds',
        'unknown_cluster_key',
        `Draft contains unknown cluster keys: ${unknownKeys.join(', ')}.`,
      ),
    );

  const draftByKey = new Map<
    string,
    CompanionLessonDraft['clusters'][number]
  >();
  for (const cluster of draft.clusters)
    if (!draftByKey.has(cluster.clusterKey))
      draftByKey.set(cluster.clusterKey, cluster);

  const clusters = new Map<string, CompanionLessonRuleCluster>();
  for (const expected of input.orderedClusters) {
    const draftCluster = draftByKey.get(expected.clusterKey);
    if (!draftCluster) {
      const missingIssue = ruleIssue(
        expected.clusterKey,
        'cluster',
        'clusters',
        'missing_cluster',
        `Missing lesson plan for cluster ${expected.clusterKey}.`,
      );
      issues.push(missingIssue);
      clusters.set(expected.clusterKey, {
        clusterKey: expected.clusterKey,
        orderOk: false,
        teaser: null,
        dilemmaCase: null,
        commonMisconceptions: [],
        boundaryStressTests: [],
        unitBeatGuides: [],
        issues: [missingIssue],
        coreOk: false,
      });
      continue;
    }
    const evaluated = evaluateCluster(
      draftCluster,
      expected,
      orderValid,
      input.resolve,
      claims,
    );
    issues.push(...evaluated.issues);
    clusters.set(expected.clusterKey, evaluated);
  }

  return {
    result: {
      contradictionMap: contradictionMap.value,
      priorHook: priorHook.value,
      clusters,
      orderedClusterIds: expectedKeys,
      orderValid,
      issues,
    },
    hasContent,
  };
}

function priorHookVerdictPass(
  verdict: NonNullable<CompanionLessonQcOutput['priorHookVerdict']>,
): boolean {
  return (
    verdict.answerableFromBook &&
    verdict.noAnswerLeakage &&
    verdict.guessableBeforeReading &&
    verdict.textAnswerable
  );
}

interface AssessedRound {
  readonly contradictionMapOk: boolean;
  readonly priorHookOk: boolean;
  readonly priorHookIssues: readonly string[];
  readonly clusters: ReadonlyMap<
    string,
    {
      readonly rule: CompanionLessonRuleCluster;
      readonly qcVerdict:
        CompanionLessonQcOutput['clusterVerdicts'][number] | null;
      readonly clusterHardFail: string | null;
      readonly dilemmaQcFail: string | null;
      readonly ruleIssues: readonly string[];
      readonly needsRepair: boolean;
      readonly repairReason: string;
    }
  >;
}

function assessRound(
  rule: CompanionLessonRuleResult,
  qc: CompanionLessonQcOutput | null,
  input: CompanionLessonRuleInput,
  hasContent: boolean,
): AssessedRound {
  const mapIssues = rule.issues.filter(
    (issue) => issue.scope === 'contradictionMap',
  );
  const priorIssues = rule.issues.filter(
    (issue) => issue.scope === 'priorHook',
  );
  const priorHookRuleOk =
    rule.priorHook !== null &&
    priorIssues.length === 0 &&
    (!hasContent || rule.priorHook !== null);
  let priorHookQcOk = true;
  let priorHookQcReason = '';
  if (rule.priorHook) {
    const verdict = qc?.priorHookVerdict ?? null;
    if (!verdict) {
      priorHookQcOk = false;
      priorHookQcReason = 'Missing priorHookVerdict from lesson QC.';
    } else if (!priorHookVerdictPass(verdict)) {
      priorHookQcOk = false;
      priorHookQcReason =
        verdict.reason?.trim() ||
        'priorHook failed semantic QC (answerable/leakage/guessability/text).';
    }
  }
  const contradictionMapOk =
    mapIssues.length === 0 && (!hasContent || rule.contradictionMap !== null);
  const priorHookOk =
    (!hasContent ? rule.priorHook === null : priorHookRuleOk) && priorHookQcOk;
  const priorHookIssues = [
    ...priorIssues.map((issue) => issue.detail),
    ...(priorHookQcReason ? [priorHookQcReason] : []),
  ];

  const orderIssueDetails = rule.issues
    .filter((issue) => issue.code === 'cluster_order_invalid')
    .map((issue) => issue.detail);
  const clusters = new Map<
    string,
    AssessedRound['clusters'] extends ReadonlyMap<string, infer Value>
      ? Value
      : never
  >();
  for (const expected of input.orderedClusters) {
    const ruleCluster = rule.clusters.get(expected.clusterKey);
    if (!ruleCluster) continue;
    const verdicts = (qc?.clusterVerdicts ?? []).filter(
      (verdict) => verdict.clusterKey === expected.clusterKey,
    );
    const qcVerdict = verdicts.length === 1 ? verdicts[0]! : null;
    const clusterRuleIssues = ruleCluster.issues.map(
      (issue) => `${issue.field}: ${issue.detail}`,
    );
    const ruleNeedsRepair =
      ruleCluster.issues.length > 0 ||
      !ruleCluster.orderOk ||
      !ruleCluster.coreOk ||
      (hasContent && ruleCluster.dilemmaCase === null);
    let clusterHardFail: string | null = null;
    let dilemmaQcFail: string | null = null;
    if (qc) {
      if (!qcVerdict) {
        clusterHardFail = 'Missing or duplicate cluster QC verdict.';
      } else {
        const hardPass =
          qcVerdict.answerableFromBook &&
          qcVerdict.noAnswerLeakage &&
          qcVerdict.textAnswerable;
        if (!hardPass)
          clusterHardFail =
            qcVerdict.reason?.trim() ||
            'Cluster failed semantic QC (answerable/leakage/text).';
        if (!qcVerdict.dilemmaNoSpoiler)
          dilemmaQcFail =
            qcVerdict.reason?.trim() ||
            'dilemmaCase/teaser leaks the conclusion before reading.';
      }
    }
    const qcMissing = qc !== null && qcVerdict === null;
    const needsRepair =
      ruleNeedsRepair ||
      (qc !== null && (clusterHardFail !== null || dilemmaQcFail !== null)) ||
      qcMissing;
    const repairReasons = [
      ...clusterRuleIssues,
      ...(orderIssueDetails.length > 0 && !ruleCluster.orderOk
        ? orderIssueDetails
        : []),
      ...(clusterHardFail ? [clusterHardFail] : []),
      ...(dilemmaQcFail ? [dilemmaQcFail] : []),
    ];
    clusters.set(expected.clusterKey, {
      rule: ruleCluster,
      qcVerdict,
      clusterHardFail,
      dilemmaQcFail,
      ruleIssues: clusterRuleIssues,
      needsRepair,
      repairReason: [...new Set(repairReasons)].join(' | '),
    });
  }
  return {
    contradictionMapOk,
    priorHookOk,
    priorHookIssues,
    clusters,
  };
}

function buildRepairTargets(
  assessed: AssessedRound,
  rule: CompanionLessonRuleResult,
  input: CompanionLessonRuleInput,
  qcRan: boolean,
): PromptLessonRepairTargets | null {
  let contradictionMap = !assessed.contradictionMapOk;
  let priorHook = !assessed.priorHookOk;
  const clusterTargets: Array<{
    readonly clusterKey: string;
    readonly reason: string;
  }> = [];
  for (const expected of input.orderedClusters) {
    const cluster = assessed.clusters.get(expected.clusterKey);
    if (!cluster) {
      clusterTargets.push({
        clusterKey: expected.clusterKey,
        reason: 'Missing lesson plan for this cluster.',
      });
      continue;
    }
    if (cluster.needsRepair)
      clusterTargets.push({
        clusterKey: expected.clusterKey,
        reason:
          cluster.repairReason ||
          'Cluster lesson content failed deterministic or semantic QC.',
      });
  }
  // If the semantic QC never ran because the draft was unreparsable, ask for a repair only for rule failures.
  if (!qcRan) {
    contradictionMap = !assessed.contradictionMapOk;
    priorHook = !assessed.priorHookOk;
  }
  if (!contradictionMap && !priorHook && clusterTargets.length === 0)
    return null;
  const targets: {
    contradictionMap?: boolean;
    priorHook?: boolean;
    priorHookReason?: string | null;
    clusters?: readonly {
      readonly clusterKey: string;
      readonly reason: string;
    }[];
  } = {};
  if (contradictionMap) targets.contradictionMap = true;
  if (priorHook) {
    targets.priorHook = true;
    if (assessed.priorHookIssues.length > 0)
      targets.priorHookReason = assessed.priorHookIssues.join(' | ');
  }
  if (clusterTargets.length > 0) targets.clusters = clusterTargets;
  // Keep rule referenced to avoid accidentally dropping order-driven repairs.
  if (!rule.orderValid && clusterTargets.length === 0) {
    targets.clusters = input.orderedClusters.map((cluster) => ({
      clusterKey: cluster.clusterKey,
      reason: 'Clusters must be returned in exact book order.',
    }));
  }
  return targets;
}

function mergeRepairDraft(
  original: CompanionLessonDraft,
  repaired: CompanionLessonDraft,
  repairTargets: PromptLessonRepairTargets,
  expectedKeys: readonly string[],
): CompanionLessonDraft {
  const contradictionMap = repairTargets.contradictionMap
    ? repaired.contradictionMap
    : original.contradictionMap;
  const priorHook = repairTargets.priorHook
    ? repaired.priorHook
    : original.priorHook;
  let clusters = original.clusters;
  const requested = repairTargets.clusters?.map((target) => target.clusterKey);
  if (requested && requested.length > 0) {
    const requestedSet = new Set(requested);
    const repairedByKey = new Map(
      repaired.clusters.map((cluster) => [cluster.clusterKey, cluster]),
    );
    const fullRepair =
      requested.length === expectedKeys.length &&
      expectedKeys.every((key) => requestedSet.has(key));
    if (fullRepair) {
      clusters = repaired.clusters.filter((cluster) =>
        requestedSet.has(cluster.clusterKey),
      );
    } else {
      const originalByKey = new Map(
        original.clusters.map((cluster) => [cluster.clusterKey, cluster]),
      );
      const next: CompanionLessonDraft['clusters'] = [];
      for (const key of expectedKeys) {
        if (requestedSet.has(key)) {
          const replacement = repairedByKey.get(key);
          if (replacement) next.push(replacement);
          continue;
        }
        const kept = originalByKey.get(key);
        if (kept) next.push(kept);
      }
      // Keep any unrequested original clusters that were outside expectedKeys so rule checks still flag them.
      for (const cluster of original.clusters) {
        if (
          !expectedKeys.includes(cluster.clusterKey) &&
          !requestedSet.has(cluster.clusterKey)
        )
          next.push(cluster);
      }
      clusters = next;
    }
  }
  return { contradictionMap, priorHook, clusters };
}

function finalizeAssessedRound(
  assessed: AssessedRound,
  rule: CompanionLessonRuleResult,
  input: CompanionLessonRuleInput,
  qcAvailable: boolean,
): CompanionLessonAsset | null {
  const contradictionMap =
    assessed.contradictionMapOk && rule.contradictionMap
      ? {
          coreQuestion: rule.contradictionMap.coreQuestion,
          targetMisconception: rule.contradictionMap.targetMisconception,
        }
      : null;
  const priorHook =
    assessed.priorHookOk && rule.priorHook
      ? {
          question: rule.priorHook.question,
          options: rule.priorHook.options.map((option) => ({
            key: option.key,
            label: option.label,
          })),
        }
      : null;
  const clusters: Record<string, CompanionLessonCluster> = {};
  const orderedClusterIds: string[] = [];
  for (const expected of input.orderedClusters) {
    const cluster = assessed.clusters.get(expected.clusterKey);
    if (!cluster) continue;
    const coreOk =
      cluster.rule.teaser !== null &&
      cluster.rule.commonMisconceptions.length >= 1 &&
      cluster.rule.boundaryStressTests.length >= 1;
    if (!coreOk) continue;
    if (qcAvailable && (cluster.clusterHardFail !== null || !cluster.qcVerdict))
      continue;
    const dilemmaOk =
      cluster.rule.dilemmaCase !== null &&
      (cluster.qcVerdict?.dilemmaNoSpoiler === true ||
        (!qcAvailable && cluster.dilemmaQcFail === null));
    const value: CompanionLessonCluster = {
      clusterId: expected.clusterKey,
      teaser: cluster.rule.teaser!,
      dilemmaCase: dilemmaOk ? cluster.rule.dilemmaCase : null,
      commonMisconceptions: [...cluster.rule.commonMisconceptions],
      boundaryStressTests: [...cluster.rule.boundaryStressTests],
      unitBeatGuides: cluster.rule.unitBeatGuides.map((guide) => ({
        unitId: guide.unitId,
        focusHint: guide.focusHint,
        anchor: guide.anchor,
      })),
    };
    clusters[expected.clusterKey] = value;
    orderedClusterIds.push(expected.clusterKey);
  }
  if (
    contradictionMap === null &&
    priorHook === null &&
    orderedClusterIds.length === 0
  )
    return null;
  return {
    lessonVersion: 1,
    cognitiveArchetype: input.cognitiveArchetype,
    qaLanguage: input.qaLanguage,
    contradictionMap,
    priorHook,
    orderedClusterIds,
    clusters,
  };
}

interface CompanionLessonGateCallbacks {
  readonly generate: (
    input: PrepCompanionLessonPromptInput,
  ) => Promise<CompanionLessonDraft>;
  readonly review: (
    input: PrepQcCompanionLessonPromptInput,
  ) => Promise<CompanionLessonQcOutput>;
}

function buildBasePromptInput(
  input: CompanionLessonRuleInput,
): PrepCompanionLessonPromptInput {
  return {
    chapterContextPrefix: input.chapterContextPrefix,
    orderedClusters: input.orderedClusters,
    readingUnits: input.readingUnits,
    cognitiveArchetype: input.cognitiveArchetype,
    qaLanguage: input.qaLanguage,
  };
}

function buildQcInput(
  input: CompanionLessonRuleInput,
  lessonDraft: CompanionLessonDraft,
): PrepQcCompanionLessonPromptInput {
  return {
    chapterContextPrefix: input.chapterContextPrefix,
    cognitiveArchetype: input.cognitiveArchetype,
    qaLanguage: input.qaLanguage,
    orderedClusters: input.orderedClusters,
    readingUnits: input.readingUnits,
    lessonDraft,
  };
}

export async function generateGatedCompanionLesson(
  input: CompanionLessonRuleInput,
  callbacks: CompanionLessonGateCallbacks,
): Promise<CompanionLessonAsset | null> {
  const basePromptInput = buildBasePromptInput(input);
  let draft: CompanionLessonDraft;
  try {
    draft = await callbacks.generate(basePromptInput);
  } catch (error) {
    if (isAbortError(error)) throw error;
    return null;
  }
  const firstRules = evaluateCompanionLessonRules(draft, input);
  let firstQc: CompanionLessonQcOutput | null;
  try {
    firstQc = await callbacks.review(buildQcInput(input, draft));
  } catch (error) {
    if (isAbortError(error)) throw error;
    return null;
  }
  const firstAssessed = assessRound(
    firstRules.result,
    firstQc,
    input,
    firstRules.hasContent,
  );
  const repairTargets = buildRepairTargets(
    firstAssessed,
    firstRules.result,
    input,
    true,
  );
  if (!repairTargets)
    return finalizeAssessedRound(firstAssessed, firstRules.result, input, true);

  let repairedDraft: CompanionLessonDraft | null;
  try {
    repairedDraft = await callbacks.generate({
      ...basePromptInput,
      repairTargets,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    repairedDraft = null;
  }
  if (!repairedDraft)
    return finalizeAssessedRound(firstAssessed, firstRules.result, input, true);

  const expectedKeys = input.orderedClusters.map(
    (cluster) => cluster.clusterKey,
  );
  const mergedDraft = mergeRepairDraft(
    draft,
    repairedDraft,
    repairTargets,
    expectedKeys,
  );
  const secondRules = evaluateCompanionLessonRules(mergedDraft, input);
  let secondQc: CompanionLessonQcOutput;
  try {
    secondQc = await callbacks.review(buildQcInput(input, mergedDraft));
  } catch (error) {
    if (isAbortError(error)) throw error;
    return finalizeAssessedRound(firstAssessed, firstRules.result, input, true);
  }
  const secondAssessed = assessRound(
    secondRules.result,
    secondQc,
    input,
    secondRules.hasContent,
  );
  return finalizeAssessedRound(secondAssessed, secondRules.result, input, true);
}

export function sortCompanionLessonClustersByBookOrder<
  T extends {
    readonly clusterKey: string;
    readonly anchors: readonly Pick<
      QuoteAnchor,
      'physicalPage' | 'startOffset' | 'endOffset'
    >[];
    readonly importance?: number;
    readonly seq?: number;
  },
>(clusters: readonly T[]): T[] {
  return [...clusters].sort((left, right) =>
    compareClustersByBookOrder(
      {
        anchors: left.anchors,
        importance: left.importance,
        seq: left.seq,
        id: left.clusterKey,
      },
      {
        anchors: right.anchors,
        importance: right.importance,
        seq: right.seq,
        id: right.clusterKey,
      },
    ),
  );
}

export function remapCompanionLessonIds(
  lesson: CompanionLessonAsset,
  idMap: ReadonlyMap<string, string>,
): CompanionLessonAsset {
  const mapId = (id: string) => idMap.get(id) ?? id;
  const clusters: Record<string, CompanionLessonCluster> = {};
  for (const [key, cluster] of Object.entries(lesson.clusters)) {
    const mapped = mapId(key);
    clusters[mapped] = { ...cluster, clusterId: mapped };
  }
  return {
    ...lesson,
    orderedClusterIds: lesson.orderedClusterIds.map(mapId),
    clusters,
  };
}

function anchorRecord(value: unknown): QuoteAnchor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const anchor = value as Partial<QuoteAnchor>;
  if (
    anchor.kind !== 'quote' ||
    typeof anchor.physicalPage !== 'number' ||
    !Number.isFinite(anchor.physicalPage) ||
    typeof anchor.startOffset !== 'number' ||
    !Number.isFinite(anchor.startOffset) ||
    typeof anchor.endOffset !== 'number' ||
    !Number.isFinite(anchor.endOffset) ||
    typeof anchor.quote !== 'string'
  )
    return null;
  return {
    kind: 'quote',
    physicalPage: anchor.physicalPage,
    printedPage:
      typeof anchor.printedPage === 'string'
        ? anchor.printedPage
        : String(anchor.physicalPage),
    layerType: anchor.layerType === 'ocr' ? 'ocr' : 'native',
    startOffset: anchor.startOffset,
    endOffset: anchor.endOffset,
    quote: anchor.quote,
    contextBefore:
      typeof anchor.contextBefore === 'string' ? anchor.contextBefore : '',
    contextAfter:
      typeof anchor.contextAfter === 'string' ? anchor.contextAfter : '',
  };
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every((item): item is string => typeof item === 'string'))
    return null;
  return [...value];
}

export function parseStoredCompanionLesson(
  raw: unknown,
): CompanionLessonAsset | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.lessonVersion !== 1) return null;
  if (
    typeof record.cognitiveArchetype !== 'string' ||
    !(COGNITIVE_ARCHETYPES as readonly string[]).includes(
      record.cognitiveArchetype,
    )
  )
    return null;
  if (record.qaLanguage !== 'zh' && record.qaLanguage !== 'book') return null;
  let contradictionMap: CompanionLessonContradictionMap | null = null;
  if (
    record.contradictionMap !== null &&
    record.contradictionMap !== undefined
  ) {
    if (
      typeof record.contradictionMap !== 'object' ||
      Array.isArray(record.contradictionMap)
    )
      return null;
    const map = record.contradictionMap as Record<string, unknown>;
    if (
      typeof map.coreQuestion !== 'string' ||
      typeof map.targetMisconception !== 'string'
    )
      return null;
    contradictionMap = {
      coreQuestion: map.coreQuestion,
      targetMisconception: map.targetMisconception,
    };
  }
  let priorHook: CompanionLessonPriorHook | null = null;
  if (record.priorHook !== null && record.priorHook !== undefined) {
    if (typeof record.priorHook !== 'object' || Array.isArray(record.priorHook))
      return null;
    const hook = record.priorHook as Record<string, unknown>;
    if (typeof hook.question !== 'string' || !Array.isArray(hook.options))
      return null;
    if (hook.options.length !== 3) return null;
    const options: Array<{ key: 'A' | 'B' | 'C'; label: string }> = [];
    for (const [index, option] of hook.options.entries()) {
      if (!option || typeof option !== 'object' || Array.isArray(option))
        return null;
      const entry = option as Record<string, unknown>;
      const expectedKey = index === 0 ? 'A' : index === 1 ? 'B' : 'C';
      if (entry.key !== expectedKey || typeof entry.label !== 'string')
        return null;
      options.push({ key: expectedKey, label: entry.label });
    }
    priorHook = { question: hook.question, options };
  }
  const orderedClusterIds = stringArray(record.orderedClusterIds);
  if (!orderedClusterIds) return null;
  if (
    !record.clusters ||
    typeof record.clusters !== 'object' ||
    Array.isArray(record.clusters)
  )
    return null;
  const rawClusters = record.clusters as Record<string, unknown>;
  const clusters: Record<string, CompanionLessonCluster> = {};
  for (const [key, rawCluster] of Object.entries(rawClusters)) {
    if (
      !rawCluster ||
      typeof rawCluster !== 'object' ||
      Array.isArray(rawCluster)
    )
      return null;
    const cluster = rawCluster as Record<string, unknown>;
    if (cluster.clusterId !== key || typeof cluster.teaser !== 'string')
      return null;
    let dilemmaCase: CompanionLessonDilemmaCase | null = null;
    if (cluster.dilemmaCase !== null && cluster.dilemmaCase !== undefined) {
      if (
        typeof cluster.dilemmaCase !== 'object' ||
        Array.isArray(cluster.dilemmaCase)
      )
        return null;
      const dilemma = cluster.dilemmaCase as Record<string, unknown>;
      const anchor = anchorRecord(dilemma.anchor);
      if (typeof dilemma.prompt !== 'string' || !anchor) return null;
      dilemmaCase = { prompt: dilemma.prompt, anchor };
    }
    const commonMisconceptions = stringArray(cluster.commonMisconceptions);
    const boundaryStressTests = stringArray(cluster.boundaryStressTests);
    if (!commonMisconceptions || !boundaryStressTests) return null;
    if (!Array.isArray(cluster.unitBeatGuides)) return null;
    const unitBeatGuides: CompanionLessonUnitBeatGuide[] = [];
    for (const rawGuide of cluster.unitBeatGuides) {
      if (!rawGuide || typeof rawGuide !== 'object' || Array.isArray(rawGuide))
        return null;
      const guide = rawGuide as Record<string, unknown>;
      const anchor = anchorRecord(guide.anchor);
      if (
        typeof guide.unitId !== 'string' ||
        typeof guide.focusHint !== 'string' ||
        !anchor
      )
        return null;
      unitBeatGuides.push({
        unitId: guide.unitId,
        focusHint: guide.focusHint,
        anchor,
      });
    }
    clusters[key] = {
      clusterId: key,
      teaser: cluster.teaser,
      dilemmaCase,
      commonMisconceptions,
      boundaryStressTests,
      unitBeatGuides,
    };
  }
  if (
    orderedClusterIds.some((id) => !(id in clusters)) ||
    new Set(orderedClusterIds).size !== orderedClusterIds.length
  )
    return null;
  return {
    lessonVersion: 1,
    cognitiveArchetype: record.cognitiveArchetype as CognitiveArchetype,
    qaLanguage: record.qaLanguage,
    contradictionMap,
    priorHook,
    orderedClusterIds,
    clusters,
  };
}
