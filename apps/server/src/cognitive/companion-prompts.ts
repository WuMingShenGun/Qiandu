import { parseStructuredModelOutput } from '@qiandu/shared';
import { InvalidField, anchor, schema } from './prep-schemas.ts';
import { loadPromptTemplate } from './prompt-registry.ts';

function nonEmptyText(value: string, path: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new InvalidField(path, 'non-empty string');
  return trimmed;
}

function buildJsonPrompt(template: string, input: unknown): string {
  return `${template}\n\nINPUT JSON\n${JSON.stringify(input)}`;
}

export function buildCompanionCoachPrompt(
  appRoot: string,
  input: Record<string, unknown>,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(appRoot, 'companion-coach', promptsDir);
  return buildJsonPrompt(template, input);
}

export function buildCompanionGradePrompt(
  appRoot: string,
  input: Record<string, unknown>,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(appRoot, 'companion-grade', promptsDir);
  return buildJsonPrompt(template, input);
}

export function buildCompanionInterjectionPrompt(
  appRoot: string,
  input: Record<string, unknown>,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(
    appRoot,
    'companion-interjection',
    promptsDir,
  );
  return buildJsonPrompt(template, input);
}

export function buildCompanionMilestonePrompt(
  appRoot: string,
  input: Record<string, unknown>,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(
    appRoot,
    'companion-milestone',
    promptsDir,
  );
  return buildJsonPrompt(template, input);
}

export const validateCompanionGradeOutput = schema((root) => {
  const feedbackField = root.get('feedback');
  const copyDetected = root
    .get('copyDetected')
    .optional((field) => field.flag());
  const extractedIfThen = root.get('extractedIfThen').optional((field) => {
    const titleField = field.get('title');
    const bodyField = field.get('body');
    return {
      title: nonEmptyText(titleField.text(), titleField.path),
      body: nonEmptyText(bodyField.text(), bodyField.path),
    };
  });
  return {
    feedback: nonEmptyText(feedbackField.text(), feedbackField.path),
    copyDetected: copyDetected ?? false,
    pointJudgments: root.get('pointJudgments').list((item) => {
      const objectIdField = item.get('objectId');
      return {
        objectId: nonEmptyText(objectIdField.text(), objectIdField.path),
        verdict: item.get('verdict').choice('hit', 'partial', 'missed'),
        evidence: item.get('evidence').text(),
        gap: item.get('gap').text(),
        evidenceAnchors: item.get('evidenceAnchors').list(anchor),
      };
    }),
    extractedIfThen,
  };
});

export const validateCompanionMilestoneOutput = schema((root) => {
  const summaryField = root.get('chapterSummary');
  return {
    chapterSummary: nonEmptyText(summaryField.text(), summaryField.path),
    readerGoals: root
      .get('readerGoals')
      .list((entry) => nonEmptyText(entry.text(), entry.path)),
    masteredTakeaways: root
      .get('masteredTakeaways')
      .list((entry) => nonEmptyText(entry.text(), entry.path)),
    openConfusions: root
      .get('openConfusions')
      .list((entry) => nonEmptyText(entry.text(), entry.path)),
    ifThenTriggers: root
      .get('ifThenTriggers')
      .list((entry) => nonEmptyText(entry.text(), entry.path)),
  };
});

export function parseCompanionGradeOutput(rawText: string) {
  return parseStructuredModelOutput(rawText, validateCompanionGradeOutput);
}

export function parseCompanionMilestoneOutput(rawText: string) {
  return parseStructuredModelOutput(rawText, validateCompanionMilestoneOutput);
}
