import {
  parseStructuredModelOutput,
  type BookQaLanguage,
  type StructuredValidationError,
} from '@qiandu/shared';
import {
  InvalidField,
  anchor,
  schema,
  type Validator,
} from './prep-schemas.ts';
import { loadPromptTemplate } from './prompt-registry.ts';

export const QUIZ_LENSES = [
  'fallacy_trap',
  'boundary_failure',
  'cross_chapter_bridge',
  'case_diagnosis',
  'personal_clash',
  'core_skeleton',
] as const;

export type QuizLens = (typeof QUIZ_LENSES)[number];

export const QUIZ_VERDICT_FENCE = 'qiandu-quiz-verdict';
export const SYNTHESIS_VERDICT_FENCE = 'qiandu-synthesis-verdict';
export const DEFAULT_REGION_VISUAL_QUESTION =
  '请结合本页上下文精确解读框选区域中的图表、架构或公式含义';

export interface RegionVisualQueryPromptInput {
  readonly bookTitle: string;
  readonly chapterTitle: string | null;
  readonly physicalPage: number;
  readonly pageContextText: string;
  readonly qaLanguage: BookQaLanguage;
  readonly question?: string | null;
}

export interface LocalSearchQueryPromptInput {
  readonly bookTitle: string;
  readonly userQuery: string;
  readonly recentTurns: readonly {
    readonly role: 'reader' | 'assistant';
    readonly content: string;
  }[];
  readonly chapterTitles: readonly string[];
  readonly topicTerms?: readonly string[];
}

function nonEmptyText(value: string, path: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new InvalidField(path, 'non-empty string');
  return trimmed;
}

function buildJsonPrompt(template: string, input: unknown): string {
  return `${template}\n\nINPUT JSON\n${JSON.stringify(input)}`;
}

export function buildQuizGeneratePrompt(
  appRoot: string,
  input: Record<string, unknown>,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(appRoot, 'quiz-generate', promptsDir);
  return buildJsonPrompt(template, input);
}

export function buildQuizGradePrompt(
  appRoot: string,
  input: Record<string, unknown>,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(appRoot, 'quiz-grade', promptsDir);
  return buildJsonPrompt(template, input);
}

export function buildQuizFollowupPrompt(
  appRoot: string,
  input: Record<string, unknown>,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(appRoot, 'quiz-followup', promptsDir);
  return buildJsonPrompt(template, input);
}

export function buildBookSynthesisInitPrompt(
  appRoot: string,
  input: Record<string, unknown>,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(
    appRoot,
    'book-synthesis-init',
    promptsDir,
  );
  return buildJsonPrompt(template, input);
}

export function buildBookSynthesisGradePrompt(
  appRoot: string,
  input: Record<string, unknown>,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(
    appRoot,
    'book-synthesis-grade',
    promptsDir,
  );
  return buildJsonPrompt(template, input);
}

export function buildRegionVisualQueryPrompt(
  appRoot: string,
  input: RegionVisualQueryPromptInput,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(
    appRoot,
    'region-visual-query',
    promptsDir,
  );
  const question = input.question?.trim() || DEFAULT_REGION_VISUAL_QUESTION;
  return buildJsonPrompt(template, { ...input, question });
}

export function buildLocalSearchQueryPrompt(
  appRoot: string,
  input: LocalSearchQueryPromptInput,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(
    appRoot,
    'local-search-query',
    promptsDir,
  );
  return buildJsonPrompt(template, input);
}

export const validateQuizGenerateOutput = schema((root) => ({
  items: root.get('items').list((item) => {
    const itemIndex = item.get('itemIndex').nonNegative();
    const lens = item.get('lens').choice(...QUIZ_LENSES);
    const titleField = item.get('title');
    const title = nonEmptyText(titleField.text(), titleField.path);
    const promptField = item.get('prompt');
    const prompt = nonEmptyText(promptField.text(), promptField.path);
    const requiresStanceChoice = item.get('requiresStanceChoice').flag();
    const hiddenTruthStance = item
      .get('hiddenTruthStance')
      .optional((field) => field.choice('valid', 'flawed'));
    const trapExplanation = item.get('trapExplanation').optionalText();
    if (lens === 'fallacy_trap') {
      if (!requiresStanceChoice) {
        throw new InvalidField(
          item.get('requiresStanceChoice').path,
          'true for fallacy_trap items',
        );
      }
      if (hiddenTruthStance === null) {
        throw new InvalidField(
          item.get('hiddenTruthStance').path,
          'valid or flawed for fallacy_trap items',
        );
      }
    }
    const referencePoints = item
      .get('referencePoints')
      .list((entry) => nonEmptyText(entry.text(), entry.path));
    const evidenceAnchors = item.get('evidenceAnchors').list(anchor);
    return {
      itemIndex,
      lens,
      title,
      prompt,
      requiresStanceChoice,
      hiddenTruthStance,
      trapExplanation,
      referencePoints,
      evidenceAnchors,
    };
  }),
}));

export const validateQuizGradeVerdict = schema((root) => ({
  groundedVerdict: root
    .get('groundedVerdict')
    .choice('strong', 'partial', 'missed'),
  reasoningVerdict: root
    .get('reasoningVerdict')
    .choice('coherent', 'flawed', 'unanswered'),
  matchedObjectIds: root
    .get('matchedObjectIds')
    .list((entry) => nonEmptyText(entry.text(), entry.path)),
  weakObjectIds: root
    .get('weakObjectIds')
    .list((entry) => nonEmptyText(entry.text(), entry.path)),
  evidenceAnchors: root.get('evidenceAnchors').list(anchor),
  followupPrompt: root.get('followupPrompt').text(),
}));

export const validateBookSynthesisInitOutput = schema((root) => {
  const premiseField = root.get('overviewPremise');
  return {
    overviewPremise: nonEmptyText(premiseField.text(), premiseField.path),
    skeletonNodes: root.get('skeletonNodes').list((node) => {
      const nodeKeyField = node.get('nodeKey');
      const chapterIdField = node.get('chapterId');
      const summaryField = node.get('visibleSummary');
      const isBlindBox = node.get('isBlindBox').flag();
      const hiddenBridgeField = node.get('hiddenBridgeAnswer');
      const hiddenBridgeAnswer = hiddenBridgeField.optionalText();
      if (isBlindBox && !hiddenBridgeAnswer) {
        throw new InvalidField(
          hiddenBridgeField.path,
          'non-empty string when isBlindBox is true',
        );
      }
      return {
        nodeKey: nonEmptyText(nodeKeyField.text(), nodeKeyField.path),
        chapterId: nonEmptyText(chapterIdField.text(), chapterIdField.path),
        clusterIds: node
          .get('clusterIds')
          .list((entry) => nonEmptyText(entry.text(), entry.path)),
        visibleSummary: nonEmptyText(summaryField.text(), summaryField.path),
        isBlindBox,
        hiddenBridgeAnswer,
        evidenceAnchors: node.get('evidenceAnchors').list(anchor),
      };
    }),
    tensionQuestions: root.get('tensionQuestions').list((question) => {
      const keyField = question.get('questionKey');
      const promptField = question.get('prompt');
      return {
        questionKey: nonEmptyText(keyField.text(), keyField.path),
        prompt: nonEmptyText(promptField.text(), promptField.path),
        involvedClusterIds: question
          .get('involvedClusterIds')
          .list((entry) => nonEmptyText(entry.text(), entry.path)),
        referencePoints: question
          .get('referencePoints')
          .list((entry) => nonEmptyText(entry.text(), entry.path)),
        evidenceAnchors: question.get('evidenceAnchors').list(anchor),
      };
    }),
  };
});

export const validateBookSynthesisGradeVerdict = schema((root) => {
  const titleField = root.get('distilledTakeawayTitle');
  const bodyField = root.get('distilledTakeawayBody');
  return {
    bridgePass: root.get('bridgePass').flag(),
    tensionVerdicts: root.get('tensionVerdicts').list((entry) => {
      const keyField = entry.get('questionKey');
      return {
        questionKey: nonEmptyText(keyField.text(), keyField.path),
        verdict: entry.get('verdict').choice('strong', 'partial', 'missed'),
      };
    }),
    distilledTakeawayTitle: nonEmptyText(titleField.text(), titleField.path),
    distilledTakeawayBody: nonEmptyText(bodyField.text(), bodyField.path),
    evidenceAnchors: root.get('evidenceAnchors').list(anchor),
  };
});

export const validateLocalSearchQueryOutput = schema((root) => {
  const queryField = root.get('rewrittenQuery');
  return {
    rewrittenQuery: nonEmptyText(queryField.text(), queryField.path),
    ftsTerms: root
      .get('ftsTerms')
      .list((entry) => nonEmptyText(entry.text(), entry.path)),
    correctedHomophones: root.get('correctedHomophones').list((entry) => {
      const fromField = entry.get('from');
      const toField = entry.get('to');
      return {
        from: nonEmptyText(fromField.text(), fromField.path),
        to: nonEmptyText(toField.text(), toField.path),
      };
    }),
  };
});

function parseFencedVerdictOutput<T>(
  rawText: string,
  fenceTag: string,
  validate: Validator<T>,
):
  | {
      readonly ok: true;
      readonly feedbackMd: string;
      readonly verdict: T;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly validationErrors: readonly StructuredValidationError[];
    } {
  const pattern = new RegExp(
    `\`\`\`[ \\t]*${fenceTag}\\s*([\\s\\S]*?)\`\`\``,
    'i',
  );
  const match = pattern.exec(rawText);
  const feedbackMd = (match ? rawText.slice(0, match.index) : rawText).trim();
  const jsonSource = match ? match[1]! : rawText;
  const parsed = parseStructuredModelOutput(jsonSource, validate);
  if (!parsed.ok) {
    return {
      ok: false,
      error: parsed.error,
      validationErrors: parsed.validationErrors,
    };
  }
  return {
    ok: true,
    feedbackMd,
    verdict: parsed.value,
  };
}

export function parseQuizGenerateOutput(rawText: string) {
  return parseStructuredModelOutput(rawText, validateQuizGenerateOutput);
}

export function parseQuizGradeOutput(rawText: string) {
  return parseFencedVerdictOutput(
    rawText,
    QUIZ_VERDICT_FENCE,
    validateQuizGradeVerdict,
  );
}

export function parseBookSynthesisInitOutput(rawText: string) {
  return parseStructuredModelOutput(rawText, validateBookSynthesisInitOutput);
}

export function parseBookSynthesisGradeOutput(rawText: string) {
  return parseFencedVerdictOutput(
    rawText,
    SYNTHESIS_VERDICT_FENCE,
    validateBookSynthesisGradeVerdict,
  );
}

export function parseLocalSearchQueryOutput(rawText: string) {
  return parseStructuredModelOutput(rawText, validateLocalSearchQueryOutput);
}
