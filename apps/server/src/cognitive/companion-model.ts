import type {
  CompanionCursorPhase,
  CompanionModelMeta,
  CompanionPrerequisiteSummary,
  CompanionTurnRequest,
  PointVerdict,
} from '@qiandu/shared';
import { ModelServiceError } from '../models/errors.ts';
import {
  buildCompanionCoachPrompt,
  buildCompanionGradePrompt,
  parseCompanionGradeOutput,
} from './companion-prompts.ts';
import { boundUnitSourceText } from './companion-milestone.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import type { LoadedChapter } from './companion-store.ts';
import {
  beatPosition,
  effectiveTrackMode,
  loadBeatSourceText,
  nextActiveChapter,
} from './companion-store.ts';
import type { BookRow, CursorState } from './companion-store.ts';
import type { PrepRuntime } from './prep-pipeline.ts';

interface CompanionGradeValue {
  readonly feedback: string;
  readonly copyDetected: boolean;
  readonly pointJudgments: readonly {
    readonly objectId: string;
    readonly verdict: PointVerdict;
    readonly evidence: string;
    readonly gap: string;
    readonly evidenceAnchors: readonly {
      readonly physicalPage: number;
      readonly quote: string;
    }[];
  }[];
  readonly extractedIfThen: {
    readonly title: string;
    readonly body: string;
  } | null;
}

interface CompanionModelInvocation {
  readonly runtime: PrepRuntime;
  readonly book: BookRow;
  readonly threadId: string;
  readonly milestoneDigests: readonly unknown[];
  readonly state: CursorState;
  readonly loaded: LoadedChapter | null;
  readonly modelId: string | undefined;
  readonly reasoningLevel: CompanionTurnRequest['reasoningLevel'];
  readonly requestId: string;
  readonly signal?: AbortSignal;
  readonly onDelta?: (event: {
    readonly type: 'thought_delta' | 'text_delta';
    readonly text: string;
  }) => void;
  readonly readerMessage: string | null;
  readonly readerPhysicalPage: number | null;
  readonly previousPrediction: string | null;
  readonly recentMessages: readonly {
    readonly role: string;
    readonly kind: string;
    readonly content: string;
  }[];
  readonly prerequisites?: readonly CompanionPrerequisiteSummary[];
  readonly extra?: Record<string, unknown>;
  readonly promptPhase: CompanionCursorPhase;
}

export async function invokeCompanionCoach(
  params: CompanionModelInvocation,
): Promise<{
  readonly text: string;
  readonly thought: string | null;
  readonly modelMeta: CompanionModelMeta;
}> {
  const {
    runtime,
    book,
    state,
    loaded,
    modelId,
    reasoningLevel,
    requestId,
    signal,
    onDelta,
  } = params;
  const { db, gateway, appRoot, promptsDir } = runtime;
  const bookId = book.id;
  if (signal?.aborted)
    throw signal.reason ?? new DOMException('Canceled.', 'AbortError');
  const position = beatPosition(loaded, state);
  const cluster = position?.cluster ?? null;
  const beat = position?.beat ?? null;
  gateway.assertRequestAvailable(requestId);
  const selection = {
    requestId,
    taskType: 'chat' as const,
    model: modelId,
    reasoningLevel,
  };
  gateway.validateModelSelection(selection);
  const nextChapter = loaded
    ? nextActiveChapter(db, bookId, loaded.chapter)
    : nextActiveChapter(db, bookId, null);
  const companionLesson = (() => {
    const lesson = loaded?.companionLesson ?? null;
    if (!lesson) return null;
    const clusterId = cluster?.clusterId ?? state.clusterId ?? null;
    const clusterLesson = clusterId
      ? (lesson.clusters[clusterId] ?? null)
      : null;
    const guides = clusterLesson
      ? beat
        ? clusterLesson.unitBeatGuides.filter(
            (guide) =>
              guide.unitId === beat.unitId ||
              beat.unitIds.includes(guide.unitId),
          )
        : clusterLesson.unitBeatGuides
      : [];
    return {
      lessonVersion: lesson.lessonVersion,
      cognitiveArchetype: lesson.cognitiveArchetype,
      qaLanguage: lesson.qaLanguage,
      contradictionMap: lesson.contradictionMap,
      priorHook: lesson.priorHook,
      orderedClusterIds: lesson.orderedClusterIds,
      clusterId,
      teaser: clusterLesson?.teaser ?? null,
      dilemmaCase: clusterLesson?.dilemmaCase ?? null,
      commonMisconceptions: clusterLesson?.commonMisconceptions ?? [],
      boundaryStressTests: clusterLesson?.boundaryStressTests ?? [],
      unitBeatGuides:
        guides.length > 0 || !clusterLesson
          ? guides
          : clusterLesson.unitBeatGuides,
      clusterTeasers: lesson.orderedClusterIds.flatMap((id) => {
        const item = lesson.clusters[id];
        return item ? [{ clusterId: id, teaser: item.teaser }] : [];
      }),
    };
  })();
  const promptInput: Record<string, unknown> = {
    bookTitle: book.title,
    qaLanguage: book.qa_language,
    cognitiveArchetype: book.cognitive_archetype,
    readingGoal: book.reading_goal,
    trackMode: effectiveTrackMode(state),
    intensity: state.intensity,
    cursorPhase: params.promptPhase,
    hintLevel: state.activeHintLevel,
    chapter: loaded
      ? {
          chapterId: loaded.chapter.id,
          title: loaded.chapter.title,
          chapterIndex: loaded.chapter.chapter_index,
          isLastChapter: nextChapter === null,
        }
      : null,
    cluster: cluster
      ? {
          clusterId: cluster.clusterId,
          claim: cluster.claim,
          clusterIndex: position?.clusterPosition.clusterIndex ?? null,
          clusterTotal: position?.clusterPosition.clusterTotal ?? 0,
          importance: cluster.importance,
          beatTotal: cluster.beats.length,
        }
      : null,
    beat: beat
      ? {
          beatIndex: beat.beatIndex,
          beatTotal: beat.beatTotal,
          startPhysicalPage: beat.startPhysicalPage,
          endPhysicalPage: beat.endPhysicalPage,
          startAnchor: beat.startAnchor,
          endAnchor: beat.endAnchor,
          isFinal: beat.isFinal,
          unitIds: beat.unitIds,
        }
      : null,
    unitSourceText:
      loaded && beat
        ? boundUnitSourceText(loadBeatSourceText(db, bookId, beat))
        : null,
    readerMessage: params.readerMessage,
    readerPhysicalPage: params.readerPhysicalPage,
    previousPrediction: params.previousPrediction,
    recentMessages: params.recentMessages,
    milestoneDigests: params.milestoneDigests,
    companionLesson,
    prerequisites: params.prerequisites ?? [],
    ...(params.extra ?? {}),
  };
  const prompt = buildCompanionCoachPrompt(appRoot, promptInput, promptsDir);
  createCognitiveAiGate(db).assertBookAiAllowed(bookId, requestId);
  let streamedText = '';
  let streamedThought = '';
  const response = await gateway.invoke(
    {
      bookId,
      taskType: 'chat',
      model: modelId,
      reasoningLevel,
      requestId,
      messages: [{ role: 'user', content: prompt }],
    },
    {
      conversationId: params.threadId,
      ephemeral: true,
      ...(signal ? { signal } : {}),
      ...(onDelta
        ? {
            onEvent(event) {
              if (event.type === 'thought_delta') {
                streamedThought += event.text;
                onDelta({ type: 'thought_delta', text: event.text });
              } else if (event.type === 'text_delta') {
                streamedText += event.text;
                onDelta({ type: 'text_delta', text: event.text });
              }
            },
          }
        : {}),
    },
  );
  if (signal?.aborted)
    throw signal.reason ?? new DOMException('Canceled.', 'AbortError');
  const content = (response.text || streamedText).trim();
  if (!content)
    throw new ModelServiceError({
      statusCode: 422,
      code: 'QUALITY_GATE_FAILED',
      category: 'task_failed',
      message: '伴读模型返回了空回复，请重试。',
      retryable: true,
      requestId,
    });
  return {
    text: content,
    thought: response.thought || streamedThought || null,
    modelMeta: {
      modelUsed: response.execution.modelId,
      providerName: response.execution.providerName,
      reasoningLevel: response.execution.reasoningLevel ?? null,
    },
  };
}

function invalidGrade(requestId: string): never {
  throw new ModelServiceError({
    statusCode: 422,
    code: 'QUALITY_GATE_FAILED',
    category: 'task_failed',
    message: '伴读评判结果格式有误，请重试。',
    retryable: true,
    requestId,
  });
}

function coverageMismatch(
  value: CompanionGradeValue,
  coverageObjectIds: readonly string[],
): string | null {
  const ids = value.pointJudgments.map((point) => point.objectId);
  const expected = new Set(coverageObjectIds);
  if (
    ids.length !== coverageObjectIds.length ||
    new Set(ids).size !== ids.length ||
    !ids.every((id) => expected.has(id))
  )
    return 'pointJudgments must match coverageObjects one-to-one';
  return null;
}

export async function invokeCompanionGrade(params: {
  readonly runtime: PrepRuntime;
  readonly book: BookRow;
  readonly modelId: string | undefined;
  readonly reasoningLevel: CompanionTurnRequest['reasoningLevel'];
  readonly requestId: string;
  readonly signal?: AbortSignal;
  readonly input: Record<string, unknown>;
  readonly coverageObjectIds: readonly string[];
}): Promise<{
  readonly value: CompanionGradeValue;
  readonly thought: string | null;
  readonly modelMeta: CompanionModelMeta;
}> {
  const { runtime, book, modelId, reasoningLevel, requestId, signal } = params;
  const { db, gateway, appRoot, promptsDir } = runtime;
  gateway.assertRequestAvailable(requestId);
  gateway.validateModelSelection({
    requestId,
    taskType: 'chat',
    model: modelId,
    reasoningLevel,
  });
  let correction = '';
  let thought: string | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted)
      throw signal.reason ?? new DOMException('Canceled.', 'AbortError');
    createCognitiveAiGate(db).assertBookAiAllowed(book.id, requestId);
    const prompt = buildCompanionGradePrompt(appRoot, params.input, promptsDir);
    const response = await gateway.invoke(
      {
        bookId: book.id,
        taskType: 'chat',
        model: modelId,
        reasoningLevel,
        requestId: attempt ? `${requestId}_retry` : requestId,
        messages: [{ role: 'user', content: `${prompt}${correction}` }],
      },
      {
        ephemeral: true,
        ...(signal ? { signal } : {}),
      },
    );
    if (signal?.aborted)
      throw signal.reason ?? new DOMException('Canceled.', 'AbortError');
    thought = response.thought || thought;
    const parsed = parseCompanionGradeOutput(response.text);
    if (!parsed.ok) {
      correction = `\nCorrect validation errors: ${JSON.stringify(parsed.validationErrors)}`;
      continue;
    }
    const mismatch = coverageMismatch(
      parsed.value as CompanionGradeValue,
      params.coverageObjectIds,
    );
    if (mismatch) {
      correction = `\nCorrect validation errors: ${JSON.stringify([{ path: 'pointJudgments', message: mismatch }])}`;
      continue;
    }
    return {
      value: parsed.value as CompanionGradeValue,
      thought,
      modelMeta: {
        modelUsed: response.execution.modelId,
        providerName: response.execution.providerName,
        reasoningLevel: response.execution.reasoningLevel ?? null,
      },
    };
  }
  return invalidGrade(requestId);
}
