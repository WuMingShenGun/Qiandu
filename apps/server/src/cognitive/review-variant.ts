import { randomUUID } from 'node:crypto';
import {
  parseStructuredModelOutput,
  type CoverageObjectView,
  type QuestionSnapshot,
} from '@qiandu/shared';
import type { PrepRuntime } from './prep-pipeline.ts';
import { chapterSources } from './checkpoint-model.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import { anchor, InvalidField, schema } from './prep-schemas.ts';
import { loadPromptTemplate } from './prompt-registry.ts';

const variantSchema = schema((root) => ({
  stem: root.get('stem').text(),
  answerPoints: root.get('answerPoints').list((field) => ({
    objectId: field.get('objectId').text(),
    text: field.get('text').text(),
  })),
  evidenceAnchors: root.get('evidenceAnchors').list(anchor),
}));
const qualitySchema = schema((root) => ({
  answerableFromBook: root.get('answerableFromBook').flag(),
  noAnswerLeakage: root.get('noAnswerLeakage').flag(),
}));

export async function generateReviewVariant(
  runtime: PrepRuntime,
  bookId: string,
  chapterId: string,
  objects: readonly CoverageObjectView[],
): Promise<{ id: string; snapshot: QuestionSnapshot } | null> {
  const requestId = randomUUID();
  try {
    createCognitiveAiGate(runtime.db).assertBookAiAllowed(bookId, requestId);
    const context = chapterSources(runtime, bookId, chapterId, objects);
    const invoke = async (
      promptId: 'review-variant' | 'review-variant-qc',
      data: unknown,
    ) => {
      const prompt = loadPromptTemplate(
        runtime.appRoot,
        promptId,
        runtime.promptsDir,
      );
      const response = await runtime.gateway.invoke({
        bookId,
        taskType: 'review',
        requestId: randomUUID(),
        messages: [
          {
            role: 'user',
            content: `${context.prefix}\n\n${prompt}\n\nINPUT JSON\n${JSON.stringify(data)}`,
          },
        ],
      });
      return response.text;
    };
    const candidate = parseStructuredModelOutput(
      await invoke('review-variant', {
        objects: objects.map(({ objectId, statement, anchors }) => ({
          objectId,
          statement,
          anchors,
        })),
      }),
      variantSchema,
    );
    if (
      !candidate.ok ||
      !candidate.value.stem ||
      candidate.value.answerPoints.length !== objects.length
    )
      return null;
    const ids = objects.map((object) => object.objectId);
    if (
      ids.some(
        (id) =>
          !candidate.value.answerPoints.some((point) => point.objectId === id),
      ) ||
      candidate.value.answerPoints.some(
        (point) => !ids.includes(point.objectId),
      )
    )
      return null;
    const evidence = candidate.value.evidenceAnchors
      .map((item) => context.exactQuote(item))
      .filter((item) => item !== null);
    if (!evidence.length) return null;
    const quality = parseStructuredModelOutput(
      await invoke('review-variant-qc', {
        stem: candidate.value.stem,
        answerPoints: candidate.value.answerPoints,
        source: context.prefix,
      }),
      qualitySchema,
    );
    if (
      !quality.ok ||
      !quality.value.answerableFromBook ||
      !quality.value.noAnswerLeakage
    )
      return null;
    return {
      id: randomUUID(),
      snapshot: {
        questionType: 'variant',
        stem: candidate.value.stem,
        answerPoints: candidate.value.answerPoints,
        coverageObjectIds: ids,
        evidenceAnchors: evidence,
      },
    };
  } catch (error) {
    if (error instanceof InvalidField) return null;
    return null;
  }
}
