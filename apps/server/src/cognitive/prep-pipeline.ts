import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_PREP_HARD_TIMEOUT_SECONDS,
  DEFAULT_PREP_IDLE_TIMEOUT_SECONDS,
  DEFAULT_PREP_REASONING_LEVEL,
  canonicalizeAnchorText,
  parseStructuredModelOutput,
  type BookSourceLanguage,
  type BookQaLanguage,
  type BookChapterSummary,
  type BookSummary,
  type Clock,
  type CognitiveArchetype,
  type CompanionLessonAsset,
  type ParseJobSummary,
  type PrepMode,
  type QuoteAnchor,
  type ReasoningLevel,
} from '@qiandu/shared';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { ModelServiceError } from '../models/errors.ts';
import { withImmediateTransaction } from '../db/database.ts';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import { loadChapterPages } from '../library/chapter-pages.ts';
import {
  filterFallbackPages,
  type SectionFields,
} from '../library/section-classifier.ts';
import { createAnchorResolver } from './prep-anchor-resolver.ts';
import {
  loadPromptTemplate,
  buildChapterContextPrefix,
  type PromptId,
} from './prompt-registry.ts';
import {
  storeExtraction,
  loadChapterContext,
  storeQualityResult,
  loadStructure,
  loadPreparedQuestions,
  chapterHasReusableStructure,
  chapterHasExtractedKnowledge,
  readStructureStates,
} from './prep-artifacts.ts';
import { selectCrossChapterPriorClusters } from './cross-chapter-index.ts';
import { qualityGate, MAX_CLUSTERS_PER_CHAPTER } from './prep-quality-gate.ts';
import { enforceL2Budget } from './prep-rerun.ts';
import {
  buildPrepCompanionLessonPrompt,
  buildPrepQcCompanionLessonPrompt,
  validateCompanionLessonDraft,
  validateCompanionLessonQcOutput,
} from './prep-companion-lesson-prompts.ts';
import {
  generateGatedCompanionLesson,
  sortCompanionLessonClustersByBookOrder,
} from './companion-lesson-gate.ts';
import {
  validateExtraction,
  validateStructure,
  validateQuestions,
  validateVerdicts,
  type Extraction,
  type Generation,
  type Validator,
} from './prep-schemas.ts';

const PREP_EXTRACTION_MAX_CHARS = 12_000;
const CLUSTER_BUDGET = 80;

/** Clusters a book keeps, shared equally among its content chapters. */
function perChapterClusterBudget(contentChapterCount: number): number {
  return Math.max(
    1,
    Math.floor(CLUSTER_BUDGET / Math.max(1, contentChapterCount)),
  );
}

type PipelineChapter = BookChapterSummary & Partial<SectionFields>;

function hashInput(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

interface ChunkCheckpoint {
  readonly startPhysicalPage: number;
  readonly endPhysicalPage: number;
  readonly inputHash: string;
  readonly extraction: Extraction;
}

function chunkExtractionPages<Page extends { readonly canonicalText: string }>(
  pages: readonly Page[],
): Page[][] {
  const chunks: Page[][] = [];
  let chunk: Page[] = [];
  let characters = 0;
  for (const page of pages) {
    if (
      chunk.length &&
      characters + page.canonicalText.length > PREP_EXTRACTION_MAX_CHARS
    ) {
      chunks.push(chunk);
      chunk = [];
      characters = 0;
    }
    chunk.push(page);
    characters += page.canonicalText.length;
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}

export function createExtractionQueue(db: DatabaseSync) {
  let running = 0;
  const waiting: (() => void)[] = [];
  function pump() {
    if (!waiting.length) return;
    const limit = Number(
      db
        .prepare('SELECT prep_max_parallel FROM runtime_settings WHERE id=1')
        .get()?.prep_max_parallel ?? 3,
    );
    while (running < limit && waiting.length) {
      running++;
      waiting.shift()!();
    }
  }
  function schedule(task: () => Promise<void>, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) return resolve();
      const abort = () => {
        const index = waiting.indexOf(start);
        if (index >= 0) waiting.splice(index, 1);
        resolve();
      };
      const start = () => {
        signal.removeEventListener('abort', abort);
        void task()
          .then(resolve, reject)
          .finally(() => {
            running--;
            pump();
          });
      };
      signal.addEventListener('abort', abort, { once: true });
      waiting.push(start);
      pump();
    });
  }
  return { schedule, pump };
}

export interface PrepRuntime {
  db: DatabaseSync;
  clock: Clock;
  gateway: ModelGatewayService;
  appRoot: string;
  promptsDir?: string;
}

function readPrepCallSettings(db: DatabaseSync): {
  readonly idleTimeoutMs: number;
  readonly hardTimeoutMs: number;
  readonly reasoningLevel: ReasoningLevel;
} {
  const row = db
    .prepare(
      `SELECT prep_idle_timeout_seconds AS idleSeconds,
        prep_hard_timeout_seconds AS hardSeconds,
        prep_reasoning_level AS reasoningLevel
       FROM runtime_settings WHERE id=1`,
    )
    .get() as
    | {
        readonly idleSeconds?: number;
        readonly hardSeconds?: number;
        readonly reasoningLevel?: ReasoningLevel;
      }
    | undefined;
  return {
    idleTimeoutMs:
      (row?.idleSeconds ?? DEFAULT_PREP_IDLE_TIMEOUT_SECONDS) * 1000,
    hardTimeoutMs:
      (row?.hardSeconds ?? DEFAULT_PREP_HARD_TIMEOUT_SECONDS) * 1000,
    reasoningLevel: row?.reasoningLevel ?? DEFAULT_PREP_REASONING_LEVEL,
  };
}

async function yieldForForeground(
  gateway: ModelGatewayService,
  signal: AbortSignal,
): Promise<void> {
  if (gateway.getConcurrencySnapshot().queuedForeground > 0) {
    await gateway.waitForForegroundDrain(signal);
  }
}

async function invokePrepModel(
  gateway: ModelGatewayService,
  request: Parameters<ModelGatewayService['invoke']>[0],
  options: {
    readonly signal: AbortSignal;
    readonly idleTimeoutMs: number;
    readonly hardTimeoutMs: number;
    readonly subTask?: string;
  },
) {
  for (let attempt = 0; ; attempt += 1) {
    options.signal.throwIfAborted();
    await yieldForForeground(gateway, options.signal);
    options.signal.throwIfAborted();
    try {
      const response = await gateway.invoke(request, options);
      await yieldForForeground(gateway, options.signal);
      return response;
    } catch (error) {
      if (
        attempt === 0 &&
        error instanceof ModelServiceError &&
        error.upstreamCode === 'IDLE_TIMEOUT'
      ) {
        continue;
      }
      throw error;
    }
  }
}

function previewChapterContext(
  db: DatabaseSync,
  chapter: PipelineChapter,
  applyExtraction: () => void,
) {
  return withImmediateTransaction(db, () => {
    db.exec('SAVEPOINT preview');
    applyExtraction();
    const context = loadChapterContext(db, chapter);
    db.exec('ROLLBACK TO preview; RELEASE preview');
    return context;
  });
}

export async function runPipeline(
  options: PrepRuntime & {
    job: ParseJobSummary;
    book: BookSummary;
    chapters: readonly PipelineChapter[];
    sourceLanguage: BookSourceLanguage;
    readQaLanguage: () => BookQaLanguage;
    keepHistory: boolean;
    prepMode: PrepMode;
    incremental: boolean;
    questionsOnly?: boolean;
    stage2Only?: boolean;
    waitForArchetype?: () => Promise<void>;
    queue: ReturnType<typeof createExtractionQueue>;
    signal: AbortSignal;
    progress: (stage: 'prep' | 'qc', completed: number) => void;
    mutate: (update: () => void) => void;
  },
) {
  const {
    db,
    clock,
    job,
    book,
    chapters,
    sourceLanguage,
    readQaLanguage,
    keepHistory,
    prepMode,
    incremental,
    questionsOnly = false,
    stage2Only = false,
    waitForArchetype,
    signal,
    queue,
    progress,
    mutate,
    gateway,
    appRoot,
    promptsDir,
  } = options;
  const { bookId } = job;
  let completed = 0;
  const done = new Set(
    db
      .prepare(
        `SELECT item_key FROM parse_checkpoints WHERE job_id=? AND stage IN ('prep','qc') AND status='completed'`,
      )
      .all(job.id)
      .map((row) => String(row.item_key)),
  );
  type CheckpointStep =
    'stage1' | 'stage2' | 'stage2-structure' | 'qc' | `stage1:chunk:${number}`;
  function checkpoint(
    chapter: PipelineChapter,
    step: CheckpointStep,
    success = true,
    payload?: unknown,
  ) {
    const key = `chapter:${chapter.id}:${step}`;
    db.prepare(
      `INSERT INTO parse_checkpoints(job_id,book_id,stage,item_key,status,updated_at,payload_json) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(book_id,stage,item_key) DO UPDATE SET job_id=excluded.job_id,status=excluded.status,updated_at=excluded.updated_at,payload_json=excluded.payload_json`,
    ).run(
      job.id,
      bookId,
      step === 'qc' ? 'qc' : 'prep',
      key,
      success ? 'completed' : 'failed',
      clock.toIsoString(),
      payload === undefined ? null : JSON.stringify(payload),
    );
  }
  function loadChunkCheckpoint(
    chapter: PipelineChapter,
    step: `stage1:chunk:${number}`,
  ): ChunkCheckpoint | null {
    const row = db
      .prepare(
        `SELECT payload_json FROM parse_checkpoints WHERE job_id=? AND stage='prep' AND item_key=? AND status='completed'`,
      )
      .get(job.id, `chapter:${chapter.id}:${step}`) as
      { readonly payload_json?: string | null } | undefined;
    if (!row?.payload_json) return null;
    try {
      const payload = JSON.parse(String(row.payload_json)) as Partial<
        Record<keyof ChunkCheckpoint, unknown>
      >;
      if (
        typeof payload.startPhysicalPage !== 'number' ||
        typeof payload.endPhysicalPage !== 'number' ||
        typeof payload.inputHash !== 'string'
      )
        return null;
      const extraction = validateExtraction(payload.extraction);
      if (!extraction.ok) return null;
      return {
        startPhysicalPage: payload.startPhysicalPage,
        endPhysicalPage: payload.endPhysicalPage,
        inputHash: payload.inputHash,
        extraction: extraction.value,
      };
    } catch {
      return null;
    }
  }
  function loadStructureCheckpoint(
    chapter: PipelineChapter,
  ): Generation | null {
    const row = db
      .prepare(
        `SELECT payload_json FROM parse_checkpoints WHERE job_id=? AND stage='prep' AND item_key=? AND status='completed'`,
      )
      .get(job.id, `chapter:${chapter.id}:stage2-structure`) as
      { readonly payload_json?: string | null } | undefined;
    if (!row?.payload_json) return null;
    try {
      const parsed = validateStructure(JSON.parse(String(row.payload_json)));
      return parsed.ok ? parsed.value : null;
    } catch {
      return null;
    }
  }
  function invalidateEmptyStructureCheckpoints(chapter: PipelineChapter) {
    const chunkPrefix = `chapter:${chapter.id}:stage1:chunk:`.replace(
      /[\\%_]/g,
      '\\$&',
    );
    db.prepare(
      `DELETE FROM parse_checkpoints WHERE job_id=? AND stage='prep' AND item_key LIKE ? ESCAPE '\\'`,
    ).run(job.id, `${chunkPrefix}%`);
    gateway.invalidateIdempotencyForPrefix(`${job.id}_${chapter.id}_`);
  }
  function chapterErrorCode(error: unknown): string {
    if (!(error instanceof ModelServiceError)) return 'TASK_FAILED';
    const code = error.upstreamCode ?? error.code;
    return code === 'IDLE_TIMEOUT' || code === 'HARD_TIMEOUT'
      ? 'TIMEOUT'
      : code;
  }
  function state(
    chapter: PipelineChapter,
    status: 'extracting' | 'clustering' | 'qc' | 'failed' | 'needs_ocr',
    error?: unknown,
  ) {
    db.prepare(
      `UPDATE chapter_prep_states SET status=?,updated_at=?,error_code=CASE WHEN ?='failed' THEN ? WHEN error_code='STRUCTURE_ANCHOR_INVALID' THEN error_code ELSE NULL END,
      prepared_at=CASE WHEN ? AND ?='failed' THEN NULL ELSE prepared_at END WHERE chapter_id=?`,
    ).run(
      status,
      clock.toIsoString(),
      status,
      chapterErrorCode(error),
      Number(prepMode === 'structure_only'),
      status,
      chapter.id,
    );
  }
  function chapterInput(chapter: PipelineChapter) {
    const qaLanguage = readQaLanguage();
    const startPhysicalPage =
      chapter.prepStartPhysicalPage ?? chapter.startPhysicalPage;
    const endPhysicalPage =
      chapter.prepEndPhysicalPage ?? chapter.endPhysicalPage;
    const pages = filterFallbackPages(
      chapter.source,
      loadChapterPages(db, bookId, startPhysicalPage, endPhysicalPage),
    ).map((page) => ({
      ...page,
      canonicalText: canonicalizeAnchorText(page.canonicalText),
    }));
    const prefix = buildChapterContextPrefix({
      bookTitle: book.title,
      chapterTitle: chapter.title,
      pages,
      sourceLanguage,
      qaLanguage,
    });
    function buildContent(
      promptId: PromptId,
      input: unknown,
      contextPages?: readonly { physicalPage: number; canonicalText: string }[],
    ): string {
      const template = loadPromptTemplate(appRoot, promptId, promptsDir);
      const contextPrefix = contextPages
        ? buildChapterContextPrefix({
            bookTitle: book.title,
            chapterTitle: chapter.title,
            pages: contextPages,
            sourceLanguage,
            qaLanguage,
          })
        : prefix;
      return `${contextPrefix}\n\n${template}\n\nINPUT JSON\n${JSON.stringify(input)}`;
    }
    function inputHash(
      promptId: PromptId,
      input: unknown,
      contextPages?: readonly { physicalPage: number; canonicalText: string }[],
    ): string {
      return hashInput(buildContent(promptId, input, contextPages));
    }
    async function invoke<Result>(
      promptId: PromptId,
      validator: Validator<Result>,
      input: unknown,
      options: {
        readonly chunk?: string;
        readonly retry?: boolean;
        readonly contextPages?: readonly {
          physicalPage: number;
          canonicalText: string;
        }[];
      } = {},
    ): Promise<Result> {
      const baseContent = buildContent(promptId, input, options.contextPages);
      const hash = hashInput(baseContent);
      const chunk = options.chunk ?? 'all';
      let correction = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        signal.throwIfAborted();
        const content = `${baseContent}${correction}`;
        const requestId = `${job.id}_${chapter.id}_${promptId}_${chunk}_${hash}${options.retry ? '_retry' : ''}${attempt ? `_correction${attempt}_${randomUUID().slice(0, 8)}` : ''}`;
        const { reasoningLevel, ...timeouts } = readPrepCallSettings(db);
        const subTask =
          options.chunk && options.chunk !== 'all'
            ? `${promptId}:${options.chunk}`
            : promptId;
        const response = await invokePrepModel(
          gateway,
          {
            bookId,
            taskType: 'prep',
            requestId,
            messages: [{ role: 'user', content }],
            reasoningLevel,
          },
          { signal, ...timeouts, subTask },
        );
        signal.throwIfAborted();
        const parsed = parseStructuredModelOutput(response.text, validator);
        if (parsed.ok) return parsed.value;
        correction = `\nCorrect validation errors: ${JSON.stringify(parsed.validationErrors)}`;
      }
      throw new Error('Invalid structured prep output.');
    }
    async function invokeContent<Result>(
      promptId: PromptId,
      validator: Validator<Result>,
      content: string,
      phase = 'a',
    ): Promise<Result> {
      signal.throwIfAborted();
      const hash = hashInput(content);
      const requestId = `${job.id}_${chapter.id}_${promptId}_${phase}_${hash}`;
      const { reasoningLevel, ...timeouts } = readPrepCallSettings(db);
      const response = await invokePrepModel(
        gateway,
        {
          bookId,
          taskType: 'prep',
          requestId,
          messages: [{ role: 'user', content }],
          reasoningLevel,
        },
        { signal, ...timeouts, subTask: promptId },
      );
      signal.throwIfAborted();
      const parsed = parseStructuredModelOutput(response.text, validator);
      if (!parsed.ok) throw new Error('Invalid structured prep output.');
      return parsed.value;
    }
    return { pages, prefix, invoke, invokeContent, inputHash, qaLanguage };
  }
  const skipped = new Set<string>();
  const reuse = new Set<string>();
  const structureOnly = prepMode === 'structure_only';
  const finalStep = structureOnly ? 'stage2' : 'qc';
  const structures = structureOnly ? readStructureStates(db, bookId) : null;
  const chapterClusterBudget = perChapterClusterBudget(
    Number(
      db
        .prepare(
          `SELECT count(*) AS n FROM book_chapters ch WHERE ch.book_id=? AND ${ACTIVE_CHAPTER_SQL}`,
        )
        .get(bookId)?.n ?? 0,
    ),
  );
  for (const chapter of chapters) {
    if (done.has(`chapter:${chapter.id}:${finalStep}`)) skipped.add(chapter.id);
    if (questionsOnly) {
      if (skipped.has(chapter.id)) continue;
      if (chapterHasReusableStructure(db, chapter.id)) reuse.add(chapter.id);
      else skipped.add(chapter.id);
      continue;
    }
    if (stage2Only) {
      if (skipped.has(chapter.id)) continue;
      if (!chapterHasExtractedKnowledge(db, chapter.id))
        skipped.add(chapter.id);
      continue;
    }
    const state = db
      .prepare(
        `SELECT prep_mode,prepared_at,status FROM chapter_prep_states WHERE chapter_id=?`,
      )
      .get(chapter.id);
    if (!incremental && state?.prep_mode !== 'structure_only') continue;
    if (structures) {
      if (structures.get(chapter.id) === 'available') skipped.add(chapter.id);
    } else if (state?.prepared_at) {
      if (state.prep_mode === 'full' && state.status === 'ready')
        skipped.add(chapter.id);
      else reuse.add(chapter.id);
    }
    if (
      !skipped.has(chapter.id) &&
      !reuse.has(chapter.id) &&
      db
        .prepare(
          `SELECT 1 FROM parse_checkpoints WHERE book_id=? AND stage='prep' AND item_key=? AND status='completed' AND payload_json IS NULL AND EXISTS(SELECT 1 FROM knowledge_objects WHERE chapter_id=? AND is_orphaned=0 AND status!='disabled' AND json_extract(anchors_json,'$[0].physicalPage')>0)`,
        )
        .get(bookId, `chapter:${chapter.id}:stage1`, chapter.id)
    ) {
      done.add(`chapter:${chapter.id}:stage1`);
    }
  }
  const extracted = chapters.map((chapter) =>
    queue.schedule(async () => {
      if (
        signal.aborted ||
        skipped.has(chapter.id) ||
        reuse.has(chapter.id) ||
        stage2Only
      )
        return;
      try {
        const { pages, invoke, inputHash } = chapterInput(chapter);
        if (!pages.some((page) => page.canonicalText.trim())) {
          mutate(() => {
            state(chapter, 'needs_ocr');
            checkpoint(chapter, 'stage1');
          });
          skipped.add(chapter.id);
          return;
        }
        if (
          done.has(`chapter:${chapter.id}:stage1`) &&
          db
            .prepare(
              'SELECT status FROM chapter_prep_states WHERE chapter_id=?',
            )
            .get(chapter.id)?.status !== 'needs_ocr'
        )
          return;
        mutate(() => state(chapter, 'extracting'));
        const chunks = chunkExtractionPages(pages);
        const extractions: Extraction[] = [];
        for (const [index, chunk] of chunks.entries()) {
          const chunkNumber = index + 1;
          const part =
            chunks.length > 1 ? { part: index + 1 + '/' + chunks.length } : {};
          const input = { chapterId: chapter.id, ...part };
          const hash = inputHash('prep-extract-chapter', input, chunk);
          const startPhysicalPage = chunk[0]!.physicalPage;
          const endPhysicalPage = chunk.at(-1)!.physicalPage;
          const step: `stage1:chunk:${number}` = `stage1:chunk:${chunkNumber}`;
          const stored = loadChunkCheckpoint(chapter, step);
          if (
            stored &&
            stored.inputHash === hash &&
            stored.startPhysicalPage === startPhysicalPage &&
            stored.endPhysicalPage === endPhysicalPage
          ) {
            extractions.push(stored.extraction);
            continue;
          }
          const extraction = await invoke(
            'prep-extract-chapter',
            validateExtraction,
            input,
            { chunk: `chunk${chunkNumber}`, contextPages: chunk },
          );
          mutate(() =>
            checkpoint(chapter, step, true, {
              startPhysicalPage,
              endPhysicalPage,
              inputHash: hash,
              extraction,
            } satisfies ChunkCheckpoint),
          );
          extractions.push(extraction);
        }
        const extraction: Extraction = {
          readingUnits: extractions.flatMap((part) => part.readingUnits),
          objects: extractions.flatMap((part, index) =>
            part.objects.map((object) => ({
              ...object,
              objectKey: object.objectKey && `${index}:${object.objectKey}`,
            })),
          ),
          edges: extractions.flatMap((part, index) =>
            part.edges.map((edge) => ({
              ...edge,
              source: `${index}:${edge.source}`,
              target: `${index}:${edge.target}`,
            })),
          ),
        };
        signal.throwIfAborted();
        mutate(() => {
          if (keepHistory) {
            checkpoint(chapter, 'stage1', true, extraction);
            return;
          }
          storeExtraction(
            db,
            chapter,
            book.fileHash,
            pages,
            extraction,
            clock.toIsoString(),
            false,
          );
          checkpoint(chapter, 'stage1');
        });
      } catch (error) {
        if (signal.aborted) return;
        skipped.add(chapter.id);
        mutate(() => {
          state(chapter, 'failed', error);
          checkpoint(chapter, 'stage1', false);
        });
      }
    }, signal),
  );

  const extractionSettled = Promise.allSettled(extracted);
  try {
    for (const [index, chapter] of chapters.entries()) {
      await extracted[index];
      signal.throwIfAborted();
      if (!skipped.has(chapter.id)) {
        const reuseStructure = reuse.has(chapter.id);
        try {
          mutate(() => {
            state(chapter, 'clustering');
            progress('prep', completed);
          });
          const { pages, prefix, invoke, invokeContent, qaLanguage } =
            chapterInput(chapter);
          const staged =
            keepHistory &&
            !stage2Only &&
            db
              .prepare(
                `SELECT payload_json FROM parse_checkpoints WHERE job_id=? AND stage='prep' AND item_key=?`,
              )
              .get(job.id, `chapter:${chapter.id}:stage1`)?.payload_json;
          const extraction: Extraction | null = staged
            ? JSON.parse(String(staged))
            : null;
          const applyExtraction = () => {
            if (extraction)
              storeExtraction(
                db,
                chapter,
                book.fileHash,
                pages,
                extraction,
                clock.toIsoString(),
                true,
              );
          };
          const context = extraction
            ? previewChapterContext(db, chapter, applyExtraction)
            : loadChapterContext(db, chapter);
          // Reused structure keeps the clusters it already has.
          const remainingClusterBudget = reuseStructure
            ? MAX_CLUSTERS_PER_CHAPTER
            : chapterClusterBudget;
          const priorClusters = reuseStructure
            ? []
            : selectCrossChapterPriorClusters(
                db,
                bookId,
                chapter.id,
                context.objects,
              );
          const structureInput = {
            ...context,
            remainingClusterBudget,
            ...(priorClusters.length ? { priorClusters } : {}),
          };
          const existingQuestions =
            reuseStructure && !questionsOnly
              ? loadPreparedQuestions(db, chapter.id)
              : [];
          if (!structureOnly && waitForArchetype) {
            await waitForArchetype();
            signal.throwIfAborted();
          }
          const archetypeRow = db
            .prepare(
              'SELECT cognitive_archetype FROM books WHERE id=? AND deleted_at IS NULL',
            )
            .get(bookId) as
            { readonly cognitive_archetype?: CognitiveArchetype } | undefined;
          const cognitiveArchetype: CognitiveArchetype =
            archetypeRow?.cognitive_archetype ??
            book.cognitiveArchetype ??
            'general';
          let clusters: Generation['clusters'];
          let input: Generation;
          if (structureOnly) {
            input = await invoke(
              'prep-structure',
              validateStructure,
              structureInput,
            );
            clusters = [];
          } else if (reuseStructure) {
            clusters = loadStructure(db, chapter.id, {
              skipDegraded: questionsOnly,
            });
            input = {
              ...(await invoke('prep-questions', validateQuestions, {
                ...context,
                clusters,
                existingQuestions,
                cognitiveArchetype,
              })),
              clusters,
            };
          } else {
            const stored = loadStructureCheckpoint(chapter);
            let structure: Generation;
            if (stored) structure = stored;
            else {
              structure = await invoke(
                'prep-structure',
                validateStructure,
                structureInput,
              );
              const checkpointed = structure;
              mutate(() =>
                checkpoint(chapter, 'stage2-structure', true, checkpointed),
              );
            }
            clusters = structure.clusters;
            const questions = await invoke(
              'prep-questions',
              validateQuestions,
              { ...context, clusters, existingQuestions, cognitiveArchetype },
            );
            input = {
              ...structure,
              questions: questions.questions,
              stance: questions.stance,
            };
          }
          signal.throwIfAborted();
          if (!structureOnly)
            mutate(() => {
              state(chapter, 'qc');
              progress('qc', completed);
            });
          const clusterSizes = Object.fromEntries(
            clusters.map((cluster) => [
              cluster.clusterKey,
              cluster.childObjectIds.length,
            ]),
          );
          const resolve = createAnchorResolver(pages);
          const result = await qualityGate({
            existingQuestions,
            prepMode,
            reuseStructure,
            input,
            context,
            priorClusters,
            resolve,
            bookHash: book.fileHash,
            chapterId: chapter.id,
            chapterTitle: chapter.title,
            remainingClusterBudget,
            review: (questions, retry, stance) =>
              invoke(
                'prep-qc-chapter',
                validateVerdicts,
                {
                  questions,
                  ...(stance ? { stance } : {}),
                  cognitiveArchetype,
                  clusterSizes,
                },
                { retry },
              ),
            repair: (failures) =>
              invoke(
                'prep-questions',
                validateQuestions,
                {
                  ...context,
                  clusters,
                  repairFailures: failures,
                  cognitiveArchetype,
                },
                { retry: true },
              ),
          });
          signal.throwIfAborted();
          let companionLesson: CompanionLessonAsset | null = null;
          if (
            !structureOnly &&
            (result.clusters.length > 0 || context.units.length > 0)
          ) {
            const objectsById = new Map(
              [...context.prior.objects, ...context.objects].map((object) => [
                object.objectId,
                object,
              ]),
            );
            const lessonClusters = sortCompanionLessonClustersByBookOrder(
              result.clusters.map((cluster) => ({
                clusterKey: cluster.clusterId,
                claim: cluster.claim,
                unitIds: [...cluster.unitIds],
                anchors: cluster.anchors,
                importance: cluster.importance,
                seq: cluster.seq,
                childSnapshots: (
                  cluster as typeof cluster & {
                    readonly childSnapshots?: readonly {
                      readonly objectId: string;
                      readonly statement: string;
                      readonly objectType?: string;
                      readonly importance?: number;
                      readonly anchors?: readonly QuoteAnchor[];
                    }[];
                  }
                ).childSnapshots,
                childObjectIds: cluster.childObjectIds,
              })),
            );
            const orderedClusters = lessonClusters.map((cluster) => {
              const children =
                cluster.childSnapshots ??
                cluster.childObjectIds.flatMap((id) => {
                  const object = objectsById.get(id);
                  return object
                    ? [
                        {
                          objectId: object.objectId,
                          statement: object.statement,
                          objectType: object.objectType,
                          importance: object.importance,
                          anchors: object.anchors,
                        },
                      ]
                    : [];
                });
              return {
                clusterKey: cluster.clusterKey,
                claim: cluster.claim,
                unitIds: cluster.unitIds,
                childObjects: children.map((child) => ({
                  objectId: child.objectId,
                  statement: child.statement,
                  ...(child.objectType !== undefined
                    ? { objectType: child.objectType }
                    : {}),
                  ...(child.importance !== undefined
                    ? { importance: child.importance }
                    : {}),
                  ...(child.anchors
                    ? {
                        anchors: child.anchors.map((anchor) => ({
                          physicalPage: anchor.physicalPage,
                          quote: anchor.quote,
                        })),
                      }
                    : {}),
                })),
                anchors: cluster.anchors.map((anchor) => ({
                  physicalPage: anchor.physicalPage,
                  quote: anchor.quote,
                })),
              };
            });
            const readingUnits = context.units.map((unit) => ({
              unitId: unit.unitId,
              title: unit.title,
              startAnchor: {
                physicalPage: unit.startAnchor.physicalPage,
                quote: unit.startAnchor.quote,
              },
              endAnchor: {
                physicalPage: unit.endAnchor.physicalPage,
                quote: unit.endAnchor.quote,
              },
            }));
            let lessonAttempt = 0;
            let qcAttempt = 0;
            companionLesson = await generateGatedCompanionLesson(
              {
                orderedClusters,
                readingUnits,
                cognitiveArchetype,
                qaLanguage,
                chapterContextPrefix: prefix,
                resolve,
              },
              {
                generate: (promptInput) => {
                  lessonAttempt += 1;
                  return invokeContent(
                    'prep-companion-lesson',
                    validateCompanionLessonDraft,
                    buildPrepCompanionLessonPrompt(
                      appRoot,
                      promptInput,
                      promptsDir,
                    ),
                    `lesson${lessonAttempt}`,
                  );
                },
                review: (qcInput) => {
                  qcAttempt += 1;
                  return invokeContent(
                    'prep-qc-companion-lesson',
                    validateCompanionLessonQcOutput,
                    buildPrepQcCompanionLessonPrompt(
                      appRoot,
                      qcInput,
                      promptsDir,
                    ),
                    `qc${qcAttempt}`,
                  );
                },
              },
            );
            signal.throwIfAborted();
          }
          mutate(() => {
            if (extraction) {
              applyExtraction();
              checkpoint(chapter, 'stage1');
            }
            if (
              structureOnly &&
              !context.objects.length &&
              !result.clusters.length
            ) {
              state(chapter, 'failed');
              checkpoint(chapter, 'stage1', false);
              checkpoint(chapter, 'stage2', false);
              invalidateEmptyStructureCheckpoints(chapter);
              return;
            }
            storeQualityResult(
              db,
              chapter,
              result,
              clock.toIsoString(),
              keepHistory && !reuseStructure,
              qaLanguage,
              prepMode,
              reuseStructure,
              questionsOnly,
              companionLesson,
            );
            checkpoint(chapter, 'stage2', !result.invalidStructureAnchors);
            if (!structureOnly) checkpoint(chapter, 'qc');
          });
        } catch (error) {
          signal.throwIfAborted();
          mutate(() => {
            state(chapter, 'failed', error);
            checkpoint(chapter, 'stage2', false);
          });
        }
      }
      mutate(() => progress('prep', ++completed));
    }
    if (!questionsOnly)
      mutate(() => enforceL2Budget(db, bookId, clock.toIsoString()));
  } finally {
    await extractionSettled;
  }
}
