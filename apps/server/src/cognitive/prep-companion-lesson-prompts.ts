import {
  parseStructuredModelOutput,
  type BookQaLanguage,
  type BookSourceLanguage,
  type CognitiveArchetype,
} from '@qiandu/shared';
import { InvalidField, anchor, schema } from './prep-schemas.ts';
import {
  buildChapterContextPrefix,
  loadPromptTemplate,
} from './prompt-registry.ts';

interface PrepChapterContextInput {
  readonly bookTitle: string;
  readonly chapterTitle: string;
  readonly pages: readonly {
    readonly physicalPage: number;
    readonly canonicalText: string;
  }[];
  readonly sourceLanguage: BookSourceLanguage;
  readonly qaLanguage: BookQaLanguage;
}

interface PrepLessonAnchorInput {
  readonly physicalPage: number;
  readonly quote: string;
}

interface PrepLessonClusterChildInput {
  readonly objectId: string;
  readonly statement: string;
  readonly objectType?: string;
  readonly importance?: number;
  readonly anchors?: readonly PrepLessonAnchorInput[];
}

interface PrepLessonClusterInput {
  readonly clusterKey: string;
  readonly claim: string;
  readonly unitIds: readonly string[];
  readonly childObjects: readonly PrepLessonClusterChildInput[];
  readonly anchors: readonly PrepLessonAnchorInput[];
}

interface PrepLessonReadingUnitInput {
  readonly unitId: string;
  readonly title: string | null;
  readonly startAnchor: PrepLessonAnchorInput;
  readonly endAnchor: PrepLessonAnchorInput;
}

interface PrepLessonRepairTargets {
  readonly contradictionMap?: boolean;
  readonly priorHook?: boolean;
  readonly priorHookReason?: string | null;
  readonly clusters?: readonly {
    readonly clusterKey: string;
    readonly reason: string;
  }[];
}

export interface PrepCompanionLessonPromptInput {
  readonly chapterContext?: PrepChapterContextInput;
  readonly chapterContextPrefix?: string;
  readonly orderedClusters: readonly PrepLessonClusterInput[];
  readonly readingUnits: readonly PrepLessonReadingUnitInput[];
  readonly cognitiveArchetype?: CognitiveArchetype;
  readonly qaLanguage: BookQaLanguage;
  readonly repairTargets?: PrepLessonRepairTargets;
}

export interface PrepQcCompanionLessonPromptInput {
  readonly chapterContext?: PrepChapterContextInput;
  readonly chapterContextPrefix?: string;
  readonly cognitiveArchetype?: CognitiveArchetype;
  readonly qaLanguage?: BookQaLanguage;
  readonly orderedClusters?: readonly PrepLessonClusterInput[];
  readonly readingUnits?: readonly PrepLessonReadingUnitInput[];
  readonly lessonDraft: CompanionLessonDraft;
}

function nonEmptyText(value: string, path: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new InvalidField(path, 'non-empty string');
  return trimmed;
}

function nonEmptyAnchor(field: Parameters<typeof anchor>[0]) {
  const parsed = anchor(field);
  return {
    physicalPage: parsed.physicalPage,
    quote: nonEmptyText(parsed.quote, `${field.path}.quote`),
  };
}

function resolvePrefix(input: {
  readonly chapterContext?: PrepChapterContextInput;
  readonly chapterContextPrefix?: string;
}): string {
  if (input.chapterContextPrefix?.trim())
    return input.chapterContextPrefix.trim();
  if (input.chapterContext)
    return buildChapterContextPrefix(input.chapterContext);
  return '';
}

function buildLessonJsonPrompt(
  prefix: string,
  template: string,
  payload: unknown,
): string {
  const body = `${template}\n\nINPUT JSON\n${JSON.stringify(payload)}`;
  return prefix ? `${prefix}\n\n${body}` : body;
}

export function buildPrepCompanionLessonPrompt(
  appRoot: string,
  input: PrepCompanionLessonPromptInput,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(
    appRoot,
    'prep-companion-lesson',
    promptsDir,
  );
  const prefix = resolvePrefix(input);
  const payload = {
    orderedClusters: input.orderedClusters,
    readingUnits: input.readingUnits,
    cognitiveArchetype: input.cognitiveArchetype ?? 'general',
    qaLanguage: input.qaLanguage,
    ...(input.repairTargets ? { repairTargets: input.repairTargets } : {}),
  };
  return buildLessonJsonPrompt(prefix, template, payload);
}

export function buildPrepQcCompanionLessonPrompt(
  appRoot: string,
  input: PrepQcCompanionLessonPromptInput,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(
    appRoot,
    'prep-qc-companion-lesson',
    promptsDir,
  );
  const prefix = resolvePrefix(input);
  const payload = {
    ...(input.cognitiveArchetype
      ? { cognitiveArchetype: input.cognitiveArchetype }
      : {}),
    ...(input.qaLanguage ? { qaLanguage: input.qaLanguage } : {}),
    ...(input.orderedClusters
      ? { orderedClusters: input.orderedClusters }
      : {}),
    ...(input.readingUnits ? { readingUnits: input.readingUnits } : {}),
    lessonDraft: input.lessonDraft,
  };
  return buildLessonJsonPrompt(prefix, template, payload);
}

export const validateCompanionLessonDraft = schema((root) => {
  const contradictionMap = root.get('contradictionMap').optional((field) => {
    const coreQuestionField = field.get('coreQuestion');
    const targetMisconceptionField = field.get('targetMisconception');
    return {
      coreQuestion: nonEmptyText(
        coreQuestionField.text(),
        coreQuestionField.path,
      ),
      targetMisconception: nonEmptyText(
        targetMisconceptionField.text(),
        targetMisconceptionField.path,
      ),
    };
  });

  const priorHook = root.get('priorHook').optional((field) => {
    const questionField = field.get('question');
    const optionsField = field.get('options');
    const options = optionsField.list((option) => {
      const key = option.get('key').choice('A', 'B', 'C');
      const labelField = option.get('label');
      return {
        key,
        label: nonEmptyText(labelField.text(), labelField.path),
      };
    });
    if (
      options.length !== 3 ||
      options[0]!.key !== 'A' ||
      options[1]!.key !== 'B' ||
      options[2]!.key !== 'C'
    )
      throw new InvalidField(
        optionsField.path,
        'three options with keys A, B, C in order',
      );
    return {
      question: nonEmptyText(questionField.text(), questionField.path),
      options,
    };
  });

  const clusters = root.get('clusters').list((cluster) => {
    const clusterKeyField = cluster.get('clusterKey');
    const teaserField = cluster.get('teaser');
    const dilemmaField = cluster.get('dilemmaCase');
    const dilemmaPromptField = dilemmaField.get('prompt');
    const checkNoteField = dilemmaField.get('antiSpoilerCheckNote');

    const misconceptionsField = cluster.get('commonMisconceptions');
    const commonMisconceptions = misconceptionsField.list((item) =>
      nonEmptyText(item.text(), item.path),
    );
    if (commonMisconceptions.length < 1 || commonMisconceptions.length > 3)
      throw new InvalidField(
        misconceptionsField.path,
        '1 to 3 non-empty misconceptions',
      );

    const stressTestsField = cluster.get('boundaryStressTests');
    const boundaryStressTests = stressTestsField.list((item) =>
      nonEmptyText(item.text(), item.path),
    );
    if (boundaryStressTests.length < 1 || boundaryStressTests.length > 2)
      throw new InvalidField(
        stressTestsField.path,
        '1 to 2 non-empty boundary stress tests',
      );

    const unitBeatGuides = cluster.get('unitBeatGuides').list((guide) => {
      const unitIdField = guide.get('unitId');
      const focusHintField = guide.get('focusHint');
      return {
        unitId: nonEmptyText(unitIdField.text(), unitIdField.path),
        focusHint: nonEmptyText(focusHintField.text(), focusHintField.path),
        anchor: nonEmptyAnchor(guide.get('anchor')),
      };
    });

    return {
      clusterKey: nonEmptyText(clusterKeyField.text(), clusterKeyField.path),
      teaser: nonEmptyText(teaserField.text(), teaserField.path),
      dilemmaCase: {
        prompt: nonEmptyText(
          dilemmaPromptField.text(),
          dilemmaPromptField.path,
        ),
        anchor: nonEmptyAnchor(dilemmaField.get('anchor')),
        antiSpoilerCheckNote: nonEmptyText(
          checkNoteField.text(),
          checkNoteField.path,
        ),
      },
      commonMisconceptions,
      boundaryStressTests,
      unitBeatGuides,
    };
  });

  return {
    contradictionMap,
    priorHook,
    clusters,
  };
});

export type CompanionLessonDraft = Extract<
  ReturnType<typeof validateCompanionLessonDraft>,
  { readonly ok: true }
>['value'];

export const validateCompanionLessonQcOutput = schema((root) => {
  const priorHookVerdict = root.get('priorHookVerdict').optional((field) => ({
    answerableFromBook: field.get('answerableFromBook').flag(),
    noAnswerLeakage: field.get('noAnswerLeakage').flag(),
    guessableBeforeReading: field.get('guessableBeforeReading').flag(),
    textAnswerable: field.get('textAnswerable').flag(),
    reason: field.get('reason').optionalText(),
  }));

  const clusterVerdicts = root.get('clusterVerdicts').list((verdict) => {
    const clusterKeyField = verdict.get('clusterKey');
    return {
      clusterKey: nonEmptyText(clusterKeyField.text(), clusterKeyField.path),
      answerableFromBook: verdict.get('answerableFromBook').flag(),
      noAnswerLeakage: verdict.get('noAnswerLeakage').flag(),
      dilemmaNoSpoiler: verdict.get('dilemmaNoSpoiler').flag(),
      textAnswerable: verdict.get('textAnswerable').flag(),
      reason: verdict.get('reason').optionalText(),
    };
  });

  return {
    priorHookVerdict,
    clusterVerdicts,
  };
});

export type CompanionLessonQcOutput = Extract<
  ReturnType<typeof validateCompanionLessonQcOutput>,
  { readonly ok: true }
>['value'];

export function parseCompanionLessonDraft(rawText: string) {
  return parseStructuredModelOutput(rawText, validateCompanionLessonDraft);
}

export function parseCompanionLessonQcOutput(rawText: string) {
  return parseStructuredModelOutput(rawText, validateCompanionLessonQcOutput);
}
