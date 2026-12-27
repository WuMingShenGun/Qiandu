import { parseStructuredModelOutput } from '@qiandu/shared';
import { schema } from './prep-schemas.ts';
import { loadPromptTemplate } from './prompt-registry.ts';

export const COGNITIVE_ARCHETYPES = [
  'system_tech',
  'argument_history',
  'methodology',
  'conceptual_theory',
  'general',
] as const;

export type CognitiveArchetype = (typeof COGNITIVE_ARCHETYPES)[number];

export interface ArchetypeInferenceInput {
  title: string;
  chapters: readonly string[];
  openingPagesText: string;
}

export const validateArchetypeInference = schema((root) => ({
  cognitiveArchetype: root
    .get('cognitiveArchetype')
    .choice(...COGNITIVE_ARCHETYPES),
  reason: root.get('reason').optionalText(),
}));

export function buildArchetypeInferencePrompt(
  appRoot: string,
  input: ArchetypeInferenceInput,
  promptsDir?: string,
): string {
  const template = loadPromptTemplate(
    appRoot,
    'cognitive-infer-archetype',
    promptsDir,
  );
  return `${template}\n\nINPUT JSON\n${JSON.stringify(input)}`;
}

export function parseArchetypeInferenceOutput(rawText: string) {
  return parseStructuredModelOutput(rawText, validateArchetypeInference);
}
