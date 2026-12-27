import {
  applyHintCapToRating,
  buildBookReadHashUrl,
  canonicalizeAnchorText,
  computeWholeQuestionSuggestedRating,
  createVerdictStreamFilter,
  detectVerbatimCopy,
  mapVerdictToBaseRating,
  parseStructuredModelOutput,
  splitLeadingFeedbackAndVerdict,
  VERDICT_FINALIZING_STATUS,
  VERDICT_RETRY_STATUS,
  type BookQaLanguage,
  type BookSourceLanguage,
  type CheckpointAiRequest,
  type CheckpointEvidence,
  type CheckpointHint,
  type CheckpointJudgment,
  type CheckpointMessageIntent,
  type CheckpointStreamEvent,
  type CoverageObjectView,
  type GatewayStreamEvent,
  type JumpCard,
  type PointVerdict,
  type QuoteAnchor,
  type QuestionSnapshot,
} from '@qiandu/shared';
import { loadChapterPages } from '../library/chapter-pages.ts';
import { ModelServiceError } from '../models/errors.ts';
import { extractCanonicalTerms } from './canonical-terms.ts';
import { findCrossChapterLinkForCluster } from './cross-chapter-index.ts';
import { gradeSchema, hintSchema } from './checkpoint-schemas.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import type { PreparedCheckpoint } from './checkpoint-store.ts';
import { createAnchorResolver } from './prep-anchor-resolver.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import type { Validator } from './prep-schemas.ts';
import {
  buildChapterContextPrefix,
  loadPromptTemplate,
  type PromptId,
} from './prompt-registry.ts';

const VERBATIM_COPY_NUDGE = '回答大段接近原文摘抄，试着用自己的话概括效果更好';

export interface CheckpointStreamOptions {
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: CheckpointStreamEvent) => void;
}

interface FreeRecallGradeData {
  readonly recallMode: 'full' | 'skeleton';
  readonly skeletonClaims?: readonly {
    clusterId: string;
    claim: string;
    importance: number;
  }[];
  readonly remediationTargets?: readonly {
    objectId: string;
    statement: string;
    readInVerdict: PointVerdict | null;
  }[];
  readonly exemptObjectIds?: readonly string[];
}

interface ConversationTurn {
  readonly role: 'reader' | 'assistant';
  readonly intent?: CheckpointMessageIntent;
  readonly content: string;
}

function invalidOutput(): never {
  throw new ModelServiceError({
    statusCode: 422,
    code: 'QUALITY_GATE_FAILED',
    category: 'task_failed',
    retryable: true,
    message: 'Invalid or ungrounded learning output.',
  });
}

export function checkpointModel(
  runtime: PrepRuntime,
  bookId: string,
  item: PreparedCheckpoint,
  input: CheckpointAiRequest,
) {
  return learningModel(
    runtime,
    bookId,
    item.chapterId,
    item.view.coverageObjects,
    input,
    item,
  );
}

export function chapterSources(
  { db }: PrepRuntime,
  bookId: string,
  chapterId: string,
  objects: readonly CoverageObjectView[] = [],
) {
  const chapter = db
    .prepare(
      `SELECT books.title AS bookTitle,ch.title AS chapterTitle,source_language AS sourceLanguage,
    qa_language AS qaLanguage,start_physical_page AS start,end_physical_page AS end
    FROM books JOIN book_chapters ch ON books.id=ch.book_id WHERE books.id=? AND ch.id=? AND deleted_at IS NULL`,
    )
    .get(bookId, chapterId) as {
    bookTitle: string;
    chapterTitle: string;
    sourceLanguage: BookSourceLanguage;
    qaLanguage: BookQaLanguage;
    start: number;
    end: number;
  };
  const pages = loadChapterPages(db, bookId, chapter.start, chapter.end).map(
    (page) => ({
      ...page,
      canonicalText: canonicalizeAnchorText(page.canonicalText),
    }),
  );
  const prefix = buildChapterContextPrefix({ ...chapter, pages });
  const extraPages = new Set(
    objects
      .flatMap((object) => object.anchors.map((anchor) => anchor.physicalPage))
      .filter((page) => page < chapter.start || page > chapter.end),
  );
  const evidencePages = [
    ...pages,
    ...Array.from(extraPages).flatMap((page) =>
      loadChapterPages(db, bookId, page, page),
    ),
  ];
  const resolve = createAnchorResolver(evidencePages);
  const sources = new Map(
    evidencePages.map((page) => [
      page.physicalPage,
      canonicalizeAnchorText(page.canonicalText),
    ]),
  );
  function exactQuote(input: { physicalPage: number; quote: string }) {
    const source = sources.get(input.physicalPage);
    const quote = canonicalizeAnchorText(input.quote);
    if (!source?.includes(quote)) return null;
    const anchor = resolve(input);
    return anchor &&
      source.slice(anchor.startOffset, anchor.endOffset) === quote
      ? anchor
      : null;
  }
  function evidence(
    quotes: readonly { physicalPage: number; quote: string }[],
    fallback: readonly QuoteAnchor[],
  ): CheckpointEvidence {
    const verified = quotes.map(exactQuote).filter((anchor) => anchor !== null);
    if (verified.length)
      return { evidenceAnchors: verified, evidenceSource: 'model' };
    const prepared = fallback
      .map(exactQuote)
      .filter((anchor) => anchor !== null);
    return {
      evidenceAnchors: prepared,
      evidenceSource: prepared.length ? 'prepared' : 'none',
    };
  }
  return { prefix, chapter, sources, evidence, exactQuote };
}

export function learningModel(
  runtime: PrepRuntime,
  bookId: string,
  chapterId: string,
  objects: readonly CoverageObjectView[],
  input: CheckpointAiRequest,
  item?: PreparedCheckpoint,
  mode: 'checkpoint' | 'review' = 'checkpoint',
  reviewQuestion?: QuestionSnapshot,
) {
  const { db, appRoot, promptsDir, gateway } = runtime;
  const { prefix, chapter, sources, evidence } = chapterSources(
    runtime,
    bookId,
    chapterId,
    objects,
  );
  const coverageObjects = objects.map(({ objectId, statement, anchors }) => ({
    objectId,
    statement,
    anchors,
  }));
  const objectIdSet = new Set(coverageObjects.map((object) => object.objectId));
  const clusterClaims: string[] = [];
  if (objectIdSet.size > 0) {
    const clusterRows = db
      .prepare(
        'SELECT claim, child_object_ids_json AS childObjectIdsJson FROM argument_clusters WHERE book_id = ? AND is_orphaned = 0 ORDER BY cluster_seq, rowid',
      )
      .all(bookId) as Array<{ claim: string; childObjectIdsJson: string }>;
    for (const row of clusterRows) {
      let childIds: unknown;
      try {
        childIds = JSON.parse(row.childObjectIdsJson);
      } catch {
        continue;
      }
      if (
        Array.isArray(childIds) &&
        childIds.some(
          (id): id is string => typeof id === 'string' && objectIdSet.has(id),
        )
      ) {
        clusterClaims.push(row.claim);
      }
    }
  }
  const answerPoints =
    reviewQuestion?.answerPoints ??
    item?.snapshot.answerPoints ??
    (mode === 'review'
      ? coverageObjects.map(({ objectId, statement }) => ({
          objectId,
          text: statement,
        }))
      : undefined);
  const canonicalTerms = extractCanonicalTerms({
    answerPoints: answerPoints?.map((point) => point.text),
    objectStatements: coverageObjects.map((object) => object.statement),
    clusterClaims,
  });
  const hintLevel = item?.view.hintLevel ?? 'none';
  function payloadFor(data: unknown) {
    return {
      questionId: item?.view.questionId,
      stem: reviewQuestion?.stem ?? item?.view.stem,
      coverageObjects,
      answerPoints,
      canonicalTerms,
      qaLanguage: chapter.qaLanguage,
      data,
    };
  }
  async function invoke<Result>(
    promptId: Extract<
      PromptId,
      | `learn-${string}`
      | `post-${string}`
      | 'review-grade'
      | 'review-keywords'
      | 'review-variant-grade'
    >,
    validate: Validator<Result>,
    data: unknown,
    options?: CheckpointStreamOptions,
  ) {
    const { requestId, model, providerId, reasoningLevel } = input;
    const template = loadPromptTemplate(appRoot, promptId, promptsDir);
    const payload = payloadFor(data);
    const streamsFeedback =
      promptId === 'learn-checkpoint-grade' && !!options?.onEvent;
    let correction = '';
    const emit = (event: CheckpointStreamEvent) => {
      if (options?.signal?.aborted) return;
      options?.onEvent?.(event);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      options?.signal?.throwIfAborted();
      let streamedThought = '';
      let latestThought = '';
      const content = `${prefix}\n\n${template}\n\nINPUT JSON\n${JSON.stringify(payload)}${correction}`;
      createCognitiveAiGate(db).assertBookAiAllowed(bookId, requestId);
      const filter = streamsFeedback ? createVerdictStreamFilter() : null;
      let sawTextDelta = false;
      let finalizingStatusSent = false;
      const emitFiltered = (chunk: string) => {
        if (!filter) return;
        const pushed = filter.push(chunk);
        if (pushed.text) emit({ type: 'text_delta', text: pushed.text });
        if (pushed.enteredFinalizing && !finalizingStatusSent) {
          finalizingStatusSent = true;
          emit({ type: 'status', message: VERDICT_FINALIZING_STATUS });
        }
      };
      const response = await gateway.invoke(
        {
          bookId,
          taskType: item ? 'learn' : mode === 'review' ? 'review' : 'post',
          model,
          providerId,
          reasoningLevel,
          requestId: attempt ? `${requestId}_retry` : requestId,
          messages: [{ role: 'user', content }],
        },
        {
          ...(options?.signal ? { signal: options.signal } : {}),
          ...(filter
            ? {
                onEvent: (event: GatewayStreamEvent) => {
                  if (event.type === 'thought_delta') {
                    streamedThought += event.text;
                    emit({ type: 'thought_delta', text: event.text });
                  } else if (event.type === 'text_delta') {
                    sawTextDelta = true;
                    emitFiltered(event.text);
                  }
                },
              }
            : {}),
        },
      );
      options?.signal?.throwIfAborted();
      if (filter) {
        // Non-streaming gateways (and test doubles) may return the complete
        // text without emitting deltas; project it through the same filter.
        if (!sawTextDelta) emitFiltered(response.text);
        const flushed = filter.flush();
        if (flushed.text) emit({ type: 'text_delta', text: flushed.text });
        if (flushed.enteredFinalizing && !finalizingStatusSent) {
          finalizingStatusSent = true;
          emit({ type: 'status', message: VERDICT_FINALIZING_STATUS });
        }
      }
      const thought = response.thought || streamedThought || null;
      if (thought) latestThought = thought;
      const parsed = parseStructuredModelOutput(response.text, validate);
      if (
        !item &&
        parsed.ok &&
        /预计用时|(?:约|需要|预计|大约)?\s*\d+\s*(?:分钟|minutes?\b)/iu.test(
          JSON.stringify(parsed.value),
        )
      ) {
        correction = '\nOmit duration estimates.';
        continue;
      }
      if (parsed.ok)
        return {
          value: parsed.value,
          execution: response.execution,
          thought: latestThought || null,
          // Reader-facing Markdown that preceded the verdict fence; empty for
          // legacy pure-JSON output.
          leadIn:
            parsed.extractedFrom === 'verdict-fence'
              ? splitLeadingFeedbackAndVerdict(response.text).feedback
              : '',
        };
      if (attempt === 0 && streamsFeedback)
        emit({ type: 'status', message: VERDICT_RETRY_STATUS });
      correction = `\nCorrect validation errors: ${JSON.stringify(parsed.validationErrors)}`;
    }
    return invalidOutput();
  }
  async function followup(
    data: {
      readonly question: string;
      readonly conversationHistory?: readonly ConversationTurn[];
      readonly verdict?: unknown;
    },
    options?: CheckpointStreamOptions,
  ) {
    const { requestId, model, providerId, reasoningLevel } = input;
    const template = loadPromptTemplate(
      appRoot,
      'learn-checkpoint-followup',
      promptsDir,
    );
    createCognitiveAiGate(db).assertBookAiAllowed(bookId, requestId);
    const emit = (event: CheckpointStreamEvent) => {
      if (options?.signal?.aborted) return;
      options?.onEvent?.(event);
    };
    let sawThoughtDelta = false;
    let sawTextDelta = false;
    let streamedThought = '';
    options?.signal?.throwIfAborted();
    const response = await gateway.invoke(
      {
        bookId,
        taskType: 'learn',
        model,
        providerId,
        reasoningLevel,
        requestId,
        messages: [
          {
            role: 'user',
            content: `${prefix}\n\n${template}\n\nINPUT JSON\n${JSON.stringify(payloadFor(data))}`,
          },
        ],
      },
      {
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.onEvent
          ? {
              onEvent: (event: GatewayStreamEvent) => {
                if (event.type === 'thought_delta') {
                  sawThoughtDelta = true;
                  streamedThought += event.text;
                  emit({ type: 'thought_delta', text: event.text });
                } else if (event.type === 'text_delta') {
                  sawTextDelta = true;
                  emit({ type: 'text_delta', text: event.text });
                }
              },
            }
          : {}),
      },
    );
    options?.signal?.throwIfAborted();
    if (!sawThoughtDelta && response.thought)
      emit({ type: 'thought_delta', text: response.thought });
    if (!sawTextDelta && response.text)
      emit({ type: 'text_delta', text: response.text });
    return {
      text: response.text,
      thought: response.thought || streamedThought || null,
      execution: response.execution,
    };
  }
  async function grade(
    answerText: string,
    conversationHistory?: readonly ConversationTurn[],
    options?: CheckpointStreamOptions,
    freeRecallData?: FreeRecallGradeData,
  ) {
    const crossChapterLink =
      item && item.view.clusterId
        ? findCrossChapterLinkForCluster(
            db,
            bookId,
            chapterId,
            item.view.clusterId,
          )
        : null;
    const crossChapterJumpCards: JumpCard[] = [];
    if (crossChapterLink) {
      const priorPageRow = db
        .prepare(
          `SELECT printed_page AS printedPage FROM book_pages
           WHERE book_id = ? AND physical_page = ? LIMIT 1`,
        )
        .get(bookId, crossChapterLink.priorAnchor.physicalPage) as
        { printedPage?: string | null } | undefined;
      crossChapterJumpCards.push({
        id: `cross-chapter-${crossChapterLink.priorClusterId}-${crossChapterLink.priorAnchor.physicalPage}`,
        marker: '↗',
        kind: 'book_chunk',
        bookId,
        bookTitle: chapter.bookTitle,
        chapterId: crossChapterLink.priorChapterId,
        chapterTitle: crossChapterLink.priorChapterTitle,
        physicalPage: crossChapterLink.priorAnchor.physicalPage,
        printedPage: priorPageRow?.printedPage ?? null,
        excerpt: crossChapterLink.priorAnchor.quote,
        targetHashUrl: buildBookReadHashUrl(
          bookId,
          crossChapterLink.priorAnchor.physicalPage,
        ),
      });
    }
    const { value, execution, leadIn, thought } = item
      ? await invoke(
          'learn-checkpoint-grade',
          gradeSchema(item.snapshot.coverageObjectIds),
          {
            answerText,
            conversationHistory,
            ...(crossChapterLink
              ? {
                  crossChapterLink: {
                    priorChapterId: crossChapterLink.priorChapterId,
                    priorChapterTitle: crossChapterLink.priorChapterTitle,
                    priorClusterClaim: crossChapterLink.priorClusterClaim,
                    relationType: crossChapterLink.relationType,
                    priorAnchor: crossChapterLink.priorAnchor,
                  },
                }
              : {}),
          },
          options,
        )
      : mode === 'review'
        ? reviewQuestion?.questionType === 'variant'
          ? await invoke(
              'review-variant-grade',
              gradeSchema(
                objects.map((object) => object.objectId),
                true,
              ),
              { answerText },
            )
          : await invoke(
              'review-grade',
              gradeSchema(
                objects.map((object) => object.objectId),
                true,
              ),
              { answerText },
            )
        : await invoke(
            'post-free-recall-grade',
            gradeSchema(
              objects.map((object) => object.objectId),
              true,
            ),
            freeRecallData?.recallMode === 'skeleton'
              ? {
                  answerText,
                  recallMode: 'skeleton',
                  skeletonClaims: freeRecallData.skeletonClaims ?? [],
                  remediationTargets: freeRecallData.remediationTargets ?? [],
                  exemptObjectIds: freeRecallData.exemptObjectIds ?? [],
                }
              : { answerText, recallMode: 'full' },
          );
    const pageSources = [...sources.values()];
    const pointJudgments = value.points.map(
      (point, index): CheckpointJudgment => {
        const object = coverageObjects[index]!;
        const verified = evidence(point.evidenceAnchors, [
          ...object.anchors,
          ...(item?.snapshot.evidenceAnchors ?? []),
        ]);
        if (!item && !verified.evidenceAnchors.length) invalidOutput();
        // The code-side guard is the only authority on copying: it needs a
        // contiguous 35-character source match covering half of the answer,
        // so short terms and brief quotations are never downgraded even when
        // the model flags them.
        const verbatimCopyDetected = detectVerbatimCopy(answerText, [
          ...pageSources,
          ...[...object.anchors, ...verified.evidenceAnchors].map(
            (anchor) => anchor.quote,
          ),
        ]).detected;
        const verdict =
          verbatimCopyDetected && point.verdict === 'hit'
            ? 'partial'
            : point.verdict;
        const feedback =
          verbatimCopyDetected && !point.feedback.includes(VERBATIM_COPY_NUDGE)
            ? `${point.feedback} ${VERBATIM_COPY_NUDGE}`
            : point.feedback;
        return {
          ...point,
          ...verified,
          statement: object.statement,
          feedback,
          verbatimCopyDetected,
          verdict,
          suggestedRating: applyHintCapToRating(
            mapVerdictToBaseRating(verdict),
            hintLevel,
          )!,
        };
      },
    );
    return {
      modelUsed: execution.modelId,
      providerName: execution.providerName,
      reasoningLevel: execution.reasoningLevel ?? null,
      thought: thought ?? null,
      overallFeedback: leadIn || value.overallFeedback,
      misconceptionObjectIds: value.misconceptionObjectIds,
      pointJudgments,
      wholeSuggestedRating:
        computeWholeQuestionSuggestedRating(
          pointJudgments.map((point) => point.verdict),
          hintLevel,
        ) ?? 'good',
      jumpCards: crossChapterJumpCards,
    };
  }
  async function hint(
    level: CheckpointHint['level'],
    direct: boolean,
    requestedAt: string,
  ): Promise<CheckpointHint> {
    const { value } = direct
      ? await invoke('learn-checkpoint-rescue', hintSchema, { level })
      : await invoke('learn-checkpoint-hint', hintSchema, { level });
    const verified =
      level === 'full_answer'
        ? evidence(value.evidenceAnchors, [
            ...(item?.snapshot.evidenceAnchors ?? []),
            ...coverageObjects.flatMap((object) => object.anchors),
          ])
        : evidence([], []);
    if (level === 'full_answer' && !verified.evidenceAnchors.length)
      invalidOutput();
    return { level, requestedAt, text: value.text, ...verified };
  }
  return { grade, hint, followup, invoke };
}
