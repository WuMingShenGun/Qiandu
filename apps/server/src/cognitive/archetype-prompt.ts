import {
  COGNITIVE_ARCHETYPES,
  parseStructuredModelOutput,
  type CognitiveArchetype,
} from '@qiandu/shared';
import { schema } from './prep-schemas.ts';
import { loadPromptTemplate } from './prompt-registry.ts';

export { COGNITIVE_ARCHETYPES, type CognitiveArchetype };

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
