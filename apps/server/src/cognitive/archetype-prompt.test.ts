import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  COGNITIVE_ARCHETYPES,
  buildArchetypeInferencePrompt,
  parseArchetypeInferenceOutput,
  validateArchetypeInference,
  type ArchetypeInferenceInput,
  type CognitiveArchetype,
} from './archetype-prompt.ts';
import { PROMPT_REGISTRY } from './prompt-registry.ts';

const appRoot = resolve(import.meta.dirname, '../..');

describe('cognitive-infer-archetype prompt and parser', () => {
  it('registers cognitive-infer-archetype.v1 with parse taskType', () => {
    expect(
      PROMPT_REGISTRY.find(
        (entry) => entry.promptId === 'cognitive-infer-archetype',
      ),
    ).toEqual({
      promptId: 'cognitive-infer-archetype',
      promptVersion: 'v1',
      filename: 'cognitive-infer-archetype.v1.md',
      taskType: 'parse',
    });
  });

  it('builds prompt from cognitive-infer-archetype.v1.md with closed 4+1 enum criteria and INPUT JSON', () => {
    const input: ArchetypeInferenceInput = {
      title: 'Designing Data-Intensive Applications',
      chapters: ['1. Reliable, Scalable, and Maintainable Applications'],
      openingPagesText:
        'Many applications today are data-intensive, as opposed to compute-intensive.',
    };
    const prompt = buildArchetypeInferencePrompt(appRoot, input);

    expect(prompt).toContain('Task cognitive-infer-archetype.v1');
    for (const archetype of COGNITIVE_ARCHETYPES) {
      expect(prompt).toContain(archetype);
    }
    expect(prompt).toContain('title');
    expect(prompt).toContain('chapters');
    expect(prompt).toContain('openingPagesText');
    expect(prompt).toContain('cognitiveArchetype');
    expect(prompt).toContain('INPUT JSON');
    expect(prompt).toContain(JSON.stringify(input));
  });

  it('parses valid raw and fenced model outputs for all five archetypes', () => {
    for (const archetype of COGNITIVE_ARCHETYPES) {
      const expected: CognitiveArchetype = archetype;
      const fenced = `\`\`\`json\n{"cognitiveArchetype":"${expected}","reason":"Matches supplied chapter titles and opening excerpt."}\n\`\`\``;
      expect(parseArchetypeInferenceOutput(fenced)).toMatchObject({
        ok: true,
        value: {
          cognitiveArchetype: expected,
          reason: 'Matches supplied chapter titles and opening excerpt.',
        },
      });
    }

    expect(
      parseArchetypeInferenceOutput(
        '{"cognitiveArchetype":"methodology","reason":"Step-by-step practice guide."}',
      ),
    ).toMatchObject({
      ok: true,
      value: {
        cognitiveArchetype: 'methodology',
        reason: 'Step-by-step practice guide.',
      },
    });

    expect(
      validateArchetypeInference({
        cognitiveArchetype: 'general',
        reason: null,
      }),
    ).toEqual({
      ok: true,
      value: {
        cognitiveArchetype: 'general',
        reason: null,
      },
    });
  });

  it('rejects unknown archetypes and malformed outputs', () => {
    const unknown = parseArchetypeInferenceOutput(
      '{"cognitiveArchetype":"novel","reason":"Fiction"}',
    );
    expect(unknown.ok).toBe(false);

    const missing = validateArchetypeInference({ reason: 'No archetype' });
    expect(missing.ok).toBe(false);

    const invalidJson = parseArchetypeInferenceOutput('not valid json');
    expect(invalidJson.ok).toBe(false);
  });
});
