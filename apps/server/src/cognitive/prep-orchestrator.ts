import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import {
  isTerminalJobStatus,
  type BookPrepResponse,
  type BookPrepStatus,
  type BookSummary,
  type BookSourceLanguage,
  type BookQaLanguage,
  type ChapterPrepStatus,
  type JobResponse,
  type ParseJobSummary,
  type PrepRerunRequest,
  type PrepMode,
  type UpdateBookMetadataRequest,
  type BookQaLanguageResponse,
  type ChapterPrepEnabledResponse,
  type ChapterSectionKindResponse,
  type OrphanedObject,
  type PrepStrategy,
} from '@qiandu/shared';
import { mapJobRow, type AsyncJobRow } from '../jobs/parse-job-queue.ts';
import type { SseHub } from '../jobs/sse-hub.ts';
import {
  LibraryServiceError,
  type BookService,
} from '../library/book-service.ts';
import { withImmediateTransaction } from '../db/database.ts';
import {
  isPreparableChapter,
  type SectionKind,
  type SectionKindSource,
} from '../library/section-classifier.ts';
import { ModelServiceError } from '../models/errors.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import type { CognitiveArchetypeService } from './cognitive-archetype-service.ts';
import {
  chapterHasExtractedKnowledge,
  chapterHasReusableStructure,
  readOutline,
  readStructureStates,
} from './prep-artifacts.ts';
import type { CapabilitiesService } from '../capabilities/capabilities-service.ts';
import {
  clearPrepHistory,
  readPrepSpec,
  type PrepJobSpec,
} from './prep-rerun.ts';
import {
  ACTIVE_CHAPTER_SQL,
  PREPARABLE_CHAPTER_SQL,
} from './active-chapter-sql.ts';
import { rebalanceBookQuota } from './book-quota.ts';
import { readLearningRecords } from './learning-records-service.ts';
import {
  createExtractionQueue,
  runPipeline,
  type PrepRuntime,
} from './prep-pipeline.ts';
import { PROMPT_REGISTRY } from './prompt-registry.ts';

const PREP_PROMPT_VERSION = (() => {
  const entry = PROMPT_REGISTRY.find(
    (prompt) => prompt.promptId === 'prep-extract-chapter',
  );
  if (!entry) throw new Error('Missing prep-extract-chapter prompt.');
  return entry.promptVersion;
})();

function conflict(message: string): never {
  throw new LibraryServiceError({
    statusCode: 409,
    code: 'SUBMISSION_CONFLICT',
    message,
  });
}

export function createPrepOrchestrator(
  runtime: PrepRuntime & {
    books: BookService;
    sseHub: SseHub;
    capabilities: CapabilitiesService;
    archetypeService?: Pick<
      CognitiveArchetypeService,
      'scheduleInference' | 'waitForBook'
    >;
  },
) {
  const { db, clock, books, sseHub, gateway, archetypeService } = runtime;
  const gate = createCognitiveAiGate(db);
  const queue = createExtractionQueue(db);
  const tasks = new Map<
    AbortController,
    { id: string; bookId: string; promise: Promise<void> }
  >();
  const activeAttemptTokenByJob = new Map<string, number>();
  const pendingRestarts = new Set<string>();
  const pendingChapterReruns = new Map<string, string[]>();
  let nextAttemptToken = 0;
  let closing = false;

  function getJobSnapshot(id: string): JobResponse {
    const row = db
      .prepare(
        `SELECT j.* FROM async_jobs j JOIN books b ON b.id=j.book_id WHERE j.id=? AND j.job_type='prep' AND b.deleted_at IS NULL`,
      )
      .get(id) as AsyncJobRow | undefined;
    if (!row)
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Prep job not found.',
      });
    const count = db
      .prepare(
        "SELECT count(*) AS count FROM parse_checkpoints WHERE job_id=? AND status='completed' AND item_key LIKE 'chapter:%' AND item_key NOT LIKE '%:stage1:chunk:%' AND item_key NOT LIKE '%:stage2-structure'",
      )
      .get(id);
    return { job: mapJobRow(row), completedCheckpoints: Number(count?.count) };
  }
  function getLatestJobForBook(bookId: string) {
    const row = db
      .prepare(
        `SELECT j.* FROM async_jobs j JOIN books b ON b.id=j.book_id WHERE j.book_id=? AND j.job_type='prep' AND b.deleted_at IS NULL ORDER BY j.rowid DESC LIMIT 1`,
      )
      .get(bookId) as AsyncJobRow | undefined;
    return row ? mapJobRow(row) : null;
  }
  function structuredChapterIds(bookId: string, chapterId: string | null) {
    return (
      db
        .prepare(
          `SELECT ch.id FROM book_chapters ch JOIN chapter_prep_states s ON s.chapter_id=ch.id
          WHERE ch.book_id=? AND ${PREPARABLE_CHAPTER_SQL} AND s.prepared_at IS NOT NULL
          AND (? IS NULL OR ch.id=?) ORDER BY ch.chapter_index`,
        )
        .all(bookId, chapterId, chapterId) as Array<{ id?: string }>
    )
      .map((row) => String(row.id))
      .filter((id) => chapterHasReusableStructure(db, id));
  }
  function extractedChapterIds(bookId: string, chapterId: string | null) {
    return (
      db
        .prepare(
          `SELECT ch.id FROM book_chapters ch
          WHERE ch.book_id=? AND ${PREPARABLE_CHAPTER_SQL}
          AND (? IS NULL OR ch.id=?) ORDER BY ch.chapter_index`,
        )
        .all(bookId, chapterId, chapterId) as Array<{ id?: string }>
    )
      .map((row) => String(row.id))
      .filter((id) => chapterHasExtractedKnowledge(db, id));
  }
  function readBookPrepMeta(bookId: string) {
    return db
      .prepare(
        `SELECT source_language AS sourceLanguage,qa_language AS qaLanguage,prep_status AS prepStatus,prep_strategy AS prepStrategy,active_l2_denominator FROM books WHERE id=? AND deleted_at IS NULL`,
      )
      .get(bookId) as {
      sourceLanguage: BookSourceLanguage;
      qaLanguage: BookQaLanguage;
      prepStatus: BookPrepStatus;
      prepStrategy: PrepStrategy;
      active_l2_denominator: number;
    };
  }
  function inspect(bookId: string): BookPrepResponse {
    const book = books.getBook(bookId);
    const latestPrepJob = getLatestJobForBook(bookId);
    const info = readBookPrepMeta(bookId);
    const structures =
      book.readingMode === 'reflective'
        ? readStructureStates(db, bookId)
        : null;
    const orphans = new Map<string, OrphanedObject[]>();
    for (const row of db
      .prepare(
        `SELECT ko.id,ko.chapter_id,ko.statement,ko.status,ko.anchors_json FROM knowledge_objects ko JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id WHERE ko.book_id=? AND ko.is_orphaned=1 AND ${ACTIVE_CHAPTER_SQL} ORDER BY ko.chapter_seq,ko.rowid`,
      )
      .iterate(bookId)) {
      const chapterId = String(row.chapter_id);
      const list = orphans.get(chapterId) ?? [];
      list.push({
        id: String(row.id),
        statement: String(row.statement),
        status: row.status as OrphanedObject['status'],
        anchors: JSON.parse(String(row.anchors_json)),
      });
      orphans.set(chapterId, list);
    }
    const chapters = db
      .prepare(
        `SELECT ch.id,ch.chapter_index,ch.title,coalesce(s.status,'not_started') AS status,s.error_code,
      coalesce(s.total_clusters,0) AS total,coalesce(s.usable_clusters,0) AS usable,
      s.qa_language_used,s.prepared_at,s.prep_mode,
      ch.section_kind,ch.kind_source,ch.kind_confidence,ch.kind_disagreement,
      ch.prep_enabled,ch.prep_start_physical_page,ch.prep_end_physical_page,
      (SELECT count(*) FROM knowledge_objects WHERE chapter_id=ch.id AND is_orphaned=0 AND status NOT IN ('candidate','disabled')) AS evaluated,
      (SELECT count(*) FROM argument_clusters WHERE chapter_id=ch.id AND is_orphaned=0 AND stale=1) AS stale,
      (SELECT count(*) FROM reading_units WHERE chapter_id=ch.id) AS units,
      (SELECT count(*) FROM knowledge_objects WHERE chapter_id=ch.id AND is_orphaned=0) AS objects,
      (SELECT count(*) FROM argument_clusters WHERE chapter_id=ch.id AND is_orphaned=0) AS clusters,
      (SELECT count(*) FROM questions WHERE chapter_id=ch.id) AS questions
      FROM book_chapters ch LEFT JOIN chapter_prep_states s ON ch.id=s.chapter_id WHERE ch.book_id=? ORDER BY ch.chapter_index`,
      )
      .all(bookId);
    return {
      bookId,
      prepStatus: info.prepStatus,
      prepStrategy: info.prepStrategy,
      sourceLanguage: info.sourceLanguage,
      qaLanguage: info.qaLanguage,
      prepDenominatorLocked: false,
      activeL2Denominator: info.active_l2_denominator,
      latestPrepJob,
      latestPrepMode: latestPrepJob
        ? (readPrepSpec(db, latestPrepJob.id)?.prepMode ?? 'full')
        : null,
      outline:
        book.readingMode === 'reflective' ? readOutline(db, bookId) : undefined,
      chapters: chapters.map((row) => {
        const prepEnabled = row.prep_enabled === 1;
        const visible = row.section_kind === 'content' && prepEnabled;
        const orphanedObjects = visible
          ? (orphans.get(String(row.id)) ?? [])
          : [];
        return {
          structureState: structures?.get(String(row.id)),
          prepMode: (row.prep_mode as PrepMode | undefined) ?? 'full',
          chapterId: String(row.id),
          chapterIndex: Number(row.chapter_index),
          title: String(row.title),
          sectionKind: row.section_kind as SectionKind,
          kindSource: row.kind_source as SectionKindSource,
          kindConfidence: Number(row.kind_confidence),
          kindDisagreement: row.kind_disagreement === 1,
          prepEnabled,
          prepStartPhysicalPage:
            row.prep_start_physical_page === null ||
            row.prep_start_physical_page === undefined
              ? null
              : Number(row.prep_start_physical_page),
          prepEndPhysicalPage:
            row.prep_end_physical_page === null ||
            row.prep_end_physical_page === undefined
              ? null
              : Number(row.prep_end_physical_page),
          preparedAt: visible ? (row.prepared_at as string | null) : null,
          qaLanguageUsed: visible
            ? (row.qa_language_used as BookQaLanguage | null)
            : null,
          evaluatedObjectCount: visible ? Number(row.evaluated) : 0,
          staleClusterCount: visible ? Number(row.stale) : 0,
          orphanedObjects,
          orphanedObjectCount: orphanedObjects.length,
          chapterPrepState: {
            status: (visible ? row.status : 'not_started') as ChapterPrepStatus,
            totalClusters: visible ? Number(row.total) : 0,
            usableClusters: visible ? Number(row.usable) : 0,
            errorCode: visible ? (row.error_code as string | null) : null,
          },
          unitCount: visible ? Number(row.units) : 0,
          objectCount: visible ? Number(row.objects) : 0,
          clusterCount: visible ? Number(row.clusters) : 0,
          questionCount: visible ? Number(row.questions) : 0,
        };
      }),
    };
  }
  function updateQaLanguage(
    bookId: string,
    qaLanguage: BookQaLanguage,
  ): BookQaLanguageResponse {
    return withImmediateTransaction(db, () => {
      books.getBook(bookId);
      db.prepare(
        `UPDATE books SET qa_language=?,updated_at=? WHERE id=? AND deleted_at IS NULL`,
      ).run(qaLanguage, clock.toIsoString(), bookId);
      const { sourceLanguage } = readBookPrepMeta(bookId);
      const count =
        sourceLanguage === 'zh'
          ? 0
          : Number(
              db
                .prepare(
                  `SELECT count(*) AS n FROM chapter_prep_states WHERE book_id=? AND prepared_at IS NOT NULL AND qa_language_used!=?`,
                )
                .get(bookId, qaLanguage)?.n,
            );
      return {
        bookId,
        qaLanguage,
        sourceLanguage,
        preparedChaptersInOtherLanguageCount: count,
      };
    });
  }
  function publish(id: string) {
    if (
      !db
        .prepare(
          `SELECT 1 FROM async_jobs j JOIN books b ON b.id=j.book_id WHERE j.id=? AND b.deleted_at IS NULL`,
        )
        .get(id)
    )
      return;
    const snapshot = getJobSnapshot(id);
    sseHub.publish(snapshot.job);
    return snapshot;
  }
  function isCurrentAttempt(id: string, attemptToken: number) {
    return (
      activeAttemptTokenByJob.get(id) === attemptToken &&
      !!db
        .prepare(
          `SELECT 1 FROM async_jobs j JOIN books b ON b.id=j.book_id WHERE j.id=? AND j.status IN ('queued','running','retrying') AND b.deleted_at IS NULL`,
        )
        .get(id)
    );
  }
  function mutateAttempt(id: string, attemptToken: number, update: () => void) {
    withImmediateTransaction(db, () => {
      if (!isCurrentAttempt(id, attemptToken))
        throw new DOMException('Preparation attempt ended.', 'AbortError');
      update();
    });
  }
  function finish(
    job: ParseJobSummary,
    attemptToken: number,
    forcedFailure = false,
  ) {
    const { id, bookId } = job;
    const now = clock.toIsoString();
    mutateAttempt(id, attemptToken, () => {
      const states = db
        .prepare(
          `SELECT ch.id,coalesce(s.status,'not_started') AS status FROM book_chapters ch LEFT JOIN chapter_prep_states s ON ch.id=s.chapter_id WHERE ch.book_id=? AND ${PREPARABLE_CHAPTER_SQL}`,
        )
        .all(bookId);
      const totalChapters = Number(
        db
          .prepare('SELECT count(*) AS n FROM book_chapters WHERE book_id=?')
          .get(bookId)?.n ?? 0,
      );
      const targetSpec = readPrepSpec(db, id);
      const target = targetSpec?.chapterId;
      const targetIds = targetSpec?.chapterIds ?? null;
      const status =
        forcedFailure || totalChapters === 0
          ? 'failed'
          : states.length === 0 || states.every((row) => row.status === 'ready')
            ? 'completed'
            : states.some(
                  (row) =>
                    row.status === 'ready' ||
                    row.status === 'partial_available' ||
                    row.status === 'needs_ocr',
                )
              ? 'partial'
              : 'failed';
      db.prepare(
        `UPDATE books SET prep_status=?,updated_at=? WHERE id=? AND deleted_at IS NULL`,
      ).run(status, now, bookId);
      rebalanceBookQuota(db, bookId, now);
      const failed =
        status === 'failed' ||
        states.some(
          (row) =>
            (!target || row.id === target) &&
            (!targetIds || targetIds.includes(String(row.id))) &&
            row.status === 'failed',
        );
      db.prepare(
        `UPDATE async_jobs SET status=?,progress_percent=100,processed_pages=total_pages,finished_at=?,updated_at=?,error_code=?,error_message=? WHERE id=?`,
      ).run(
        failed ? 'failed' : 'succeeded',
        now,
        now,
        failed ? 'TASK_FAILED' : null,
        failed ? 'Chapter preparation failed.' : null,
        id,
      );
    });
    publish(id);
  }
  async function run(
    job: ParseJobSummary,
    signal: AbortSignal,
    attemptToken: number,
  ) {
    await setImmediate();
    if (signal.aborted || !isCurrentAttempt(job.id, attemptToken)) return;
    const { id, bookId } = job;
    try {
      const book = books.getBook(bookId);
      const spec = readPrepSpec(db, id);
      const target = spec?.chapterId ?? null;
      const targetIds = spec?.chapterIds ?? null;
      const questionsOnly = spec?.strategy === 'questions_only';
      let chapters = books
        .getPrepHapters(bookId)
        .filter(
          (chapter) => chapter.prepEnabled && isPreparableChapter(chapter),
        )
        .filter((chapter) => !target || chapter.id === target)
        .filter((chapter) => !targetIds || targetIds.includes(chapter.id));
      if (questionsOnly) {
        const structured = new Set(structuredChapterIds(bookId, target));
        chapters = chapters.filter((chapter) => structured.has(chapter.id));
      }
      if (target && !chapters.length) throw new Error('Missing prep target.');
      if (questionsOnly && !chapters.length)
        throw new Error('Missing structured prep target.');
      const info = readBookPrepMeta(bookId);
      const now = clock.toIsoString();
      mutateAttempt(id, attemptToken, () => {
        db.prepare(
          `UPDATE async_jobs SET status='running',started_at=coalesce(started_at,?),updated_at=?,total_pages=? WHERE id=?`,
        ).run(now, now, chapters.length, id);
        db.prepare(
          `UPDATE books SET prep_status='running',updated_at=? WHERE id=? AND deleted_at IS NULL`,
        ).run(now, bookId);
        if (questionsOnly) {
          const upsert = db.prepare(
            `INSERT INTO chapter_prep_states(chapter_id,book_id,status,prompt_version,updated_at)
            VALUES(?,?,'queued',?,?)
            ON CONFLICT(chapter_id) DO UPDATE SET prompt_version=excluded.prompt_version`,
          );
          for (const chapter of chapters)
            upsert.run(chapter.id, bookId, PREP_PROMPT_VERSION, now);
        } else {
          const serializedTargetIds = targetIds
            ? JSON.stringify(targetIds)
            : null;
          db.prepare(
            `INSERT INTO chapter_prep_states(chapter_id,book_id,status,prompt_version,updated_at)
            SELECT ch.id,ch.book_id,'queued',?,? FROM book_chapters ch
            WHERE ch.book_id=? AND (? IS NULL OR ch.id=?)
              AND (? IS NULL OR ch.id IN (SELECT value FROM json_each(?)))
              AND ${PREPARABLE_CHAPTER_SQL}
            ON CONFLICT(chapter_id) DO UPDATE SET prompt_version=excluded.prompt_version`,
          ).run(
            PREP_PROMPT_VERSION,
            now,
            bookId,
            target,
            target,
            serializedTargetIds,
            serializedTargetIds,
          );
        }
      });
      publish(id);
      await runPipeline({
        ...runtime,
        job,
        book,
        chapters,
        sourceLanguage: info.sourceLanguage,
        keepHistory:
          spec?.strategy === 'keep_history' || spec?.strategy === 'stage2_only',
        prepMode: spec?.prepMode ?? 'full',
        incremental: !spec?.strategy,
        questionsOnly: spec?.strategy === 'questions_only',
        stage2Only: spec?.strategy === 'stage2_only',
        waitForArchetype: archetypeService
          ? () => archetypeService.waitForBook(bookId)
          : undefined,
        readQaLanguage: () => readBookPrepMeta(bookId).qaLanguage,
        queue,
        signal,
        mutate: (update) => mutateAttempt(id, attemptToken, update),
        progress(stage, completed) {
          signal.throwIfAborted();
          db.prepare(
            'UPDATE async_jobs SET stage=?,processed_pages=?,progress_percent=?,updated_at=? WHERE id=?',
          ).run(
            stage,
            completed,
            Math.floor((99 * completed) / chapters.length),
            clock.toIsoString(),
            id,
          );
          publish(id);
        },
      });
    } catch {
      if (!signal.aborted && isCurrentAttempt(id, attemptToken))
        finish(job, attemptToken, true);
      return;
    }
    if (!signal.aborted && isCurrentAttempt(id, attemptToken))
      finish(job, attemptToken);
  }
  function schedule(id: string) {
    const { job } = getJobSnapshot(id);
    publish(id);
    if (readPrepSpec(db, id)?.autoResume) {
      try {
        preflight(job.bookId, 'full');
      } catch (error) {
        if (
          error instanceof ModelServiceError ||
          error instanceof LibraryServiceError
        )
          return job;
        throw error;
      }
    }
    if (!closing) {
      if ([...tasks.values()].some((task) => task.bookId === job.bookId)) {
        pendingRestarts.add(id);
        return job;
      }
      const controller = new AbortController();
      const attemptToken = ++nextAttemptToken;
      activeAttemptTokenByJob.set(id, attemptToken);
      const promise = run(job, controller.signal, attemptToken).finally(() => {
        tasks.delete(controller);
        if (activeAttemptTokenByJob.get(id) === attemptToken)
          activeAttemptTokenByJob.delete(id);
        if (!closing) {
          const current = getLatestJobForBook(job.bookId);
          if (
            current &&
            pendingRestarts.delete(current.id) &&
            !isTerminalJobStatus(current.status)
          )
            schedule(current.id);
          else drainPendingChapterRerun(job.bookId);
        }
      });
      tasks.set(controller, { id, bookId: job.bookId, promise });
    }
    return job;
  }
  function preflight(bookId: string, prepMode: PrepMode) {
    const book = books.getBook(bookId);
    gate.assertBookAiAllowed(bookId);
    if (
      book.readingMode !== (prepMode === 'full' ? 'cognitive' : 'reflective') ||
      book.importStatus !== 'readable' ||
      closing
    )
      conflict('Preparation requires a readable book in the selected mode.');
    if (
      db
        .prepare(
          `SELECT 1 FROM async_jobs WHERE book_id=? AND job_type IN ('pdf_parse','epub_parse','ocr') AND status IN ('queued','running','retrying')`,
        )
        .get(bookId)
    )
      conflict('Wait for parsing or OCR to finish.');
    const capability = runtime.capabilities.getCapabilities({
      authenticated: true,
      bookId,
    }).features.prep;
    if (!capability.available)
      throw new ModelServiceError({
        statusCode: 503,
        code: 'MODEL_UNAVAILABLE',
        category: 'model_unavailable',
        reason: capability.reason ?? undefined,
        message: '备课模型暂不可用。',
      });
    gateway.resolver.resolveModelForTask({ taskType: 'prep' });
  }
  function insertJob(
    bookId: string,
    rerun?: PrepRerunRequest & { chapterId: string | null },
    prepMode: PrepMode = 'full',
    autoResume = false,
    chapterIds: readonly string[] | null = null,
  ): string | undefined {
    const id = `job_${randomUUID()}`;
    const now = clock.toIsoString();
    if (!autoResume) preflight(bookId, prepMode);
    const previous = getLatestJobForBook(bookId);
    if (
      db
        .prepare(
          `SELECT 1 FROM async_jobs WHERE book_id=? AND job_type='prep' AND status IN ('queued','running','retrying')`,
        )
        .get(bookId)
    )
      conflict('Preparation already active.');
    const hasStructure = !!db
      .prepare(
        `SELECT 1 FROM chapter_prep_states WHERE book_id=? AND prep_mode='structure_only' AND prepared_at IS NOT NULL`,
      )
      .get(bookId);
    if (
      !rerun &&
      prepMode === 'full' &&
      previous &&
      !hasStructure &&
      !db
        .prepare(
          `SELECT 1 FROM book_chapters ch LEFT JOIN chapter_prep_states s ON s.chapter_id=ch.id WHERE ch.book_id=? AND ${PREPARABLE_CHAPTER_SQL} AND (s.prepared_at IS NULL OR s.status='partial_available') AND coalesce(s.status,'')!='needs_ocr'`,
        )
        .get(bookId)
    ) {
      if (autoResume) return undefined;
      conflict('Preparation already complete.');
    }
    if (prepMode === 'structure_only') {
      const states = [...readStructureStates(db, bookId).values()];
      if (!states.includes('missing'))
        conflict(
          states.includes('needs_ocr')
            ? '请先完成 OCR，再生成全书结构。'
            : 'Structure already available.',
        );
    }
    if (
      !rerun &&
      prepMode === 'full' &&
      !hasStructure &&
      !autoResume &&
      (previous ||
        db
          .prepare(
            `SELECT 1 FROM learning_events WHERE book_id=? UNION ALL SELECT 1 FROM review_items WHERE book_id=?`,
          )
          .get(bookId, bookId))
    )
      conflict('Rerunning preparation requires a history choice.');
    const spec: PrepJobSpec = {
      prepMode,
      autoResume,
      chapterId: rerun?.chapterId ?? null,
      chapterIds: chapterIds ? [...chapterIds] : null,
      strategy: rerun?.strategy ?? null,
    };
    const chapter = spec.chapterId
      ? books.getPrepHapters(bookId).find((item) => item.id === spec.chapterId)
      : undefined;
    if (spec.chapterId && !chapter)
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Chapter not found.',
      });
    if (chapter && (!chapter.prepEnabled || !isPreparableChapter(chapter)))
      conflict('Chapter is not prepared.');
    const questionOnlyChapterIds =
      spec.strategy === 'questions_only'
        ? structuredChapterIds(bookId, spec.chapterId)
        : [];
    if (spec.strategy === 'questions_only' && !questionOnlyChapterIds.length)
      conflict(
        spec.chapterId
          ? '该章节尚无已提取的知识结构，无法仅重新出题；请先完成整章备课或选择其他重跑方式。'
          : '本书尚无已提取知识结构的章节，无法仅重新出题；请先完成备课或选择其他重跑方式。',
      );
    const stage2OnlyChapterIds =
      spec.strategy === 'stage2_only'
        ? extractedChapterIds(bookId, spec.chapterId)
        : [];
    if (spec.strategy === 'stage2_only' && !stage2OnlyChapterIds.length)
      conflict(
        spec.chapterId
          ? '该章节尚无已提取的知识点，无法只重跑结构与出题；请先完成整章备课或选择其他重跑方式。'
          : '本书尚无已提取知识点的章节，无法只重跑结构与出题；请先完成备课或选择其他重跑方式。',
      );
    if (spec.strategy === 'clear_history')
      clearPrepHistory(db, bookId, chapter, clock.toIsoString());
    if (
      spec.strategy === 'keep_history' ||
      spec.strategy === 'questions_only' ||
      spec.strategy === 'stage2_only' ||
      hasStructure ||
      prepMode === 'structure_only'
    ) {
      const previous = db
        .prepare(
          `SELECT chapter_id,status FROM chapter_prep_states WHERE book_id=? AND (? IS NULL OR chapter_id=?) AND status IN ('ready','partial_available')`,
        )
        .all(bookId, spec.chapterId, spec.chapterId);
      spec.previousStatuses = Object.fromEntries(
        previous.map((row) => [row.chapter_id, row.status]),
      );
      if (spec.strategy === 'questions_only')
        db.prepare(
          `UPDATE chapter_prep_states SET status='queued',updated_at=? WHERE book_id=? AND chapter_id IN (SELECT value FROM json_each(?))`,
        ).run(now, bookId, JSON.stringify(questionOnlyChapterIds));
      else if (
        spec.strategy === 'keep_history' ||
        spec.strategy === 'stage2_only'
      ) {
        const serializedIds = spec.chapterIds
          ? JSON.stringify(spec.chapterIds)
          : null;
        db.prepare(
          `UPDATE chapter_prep_states SET status='queued',updated_at=?
           WHERE book_id=? AND (? IS NULL OR chapter_id=?)
             AND (? IS NULL OR chapter_id IN (SELECT value FROM json_each(?)))`,
        ).run(
          now,
          bookId,
          spec.chapterId,
          spec.chapterId,
          serializedIds,
          serializedIds,
        );
      }
    }
    db.prepare(
      "INSERT INTO async_jobs(id,job_type,book_id,status,stage,created_at,updated_at) VALUES(?,'prep',?,'queued','prep',?,?)",
    ).run(id, bookId, now, now);
    db.prepare(
      `INSERT INTO parse_checkpoints(job_id,book_id,stage,item_key,status,payload_json,updated_at) VALUES(?,?,'prep',?,'completed',?,?)`,
    ).run(id, bookId, `job:${id}:spec`, JSON.stringify(spec), now);
    db.prepare(
      "UPDATE books SET prep_status='queued',updated_at=? WHERE id=? AND deleted_at IS NULL",
    ).run(now, bookId);
    return id;
  }
  function enqueue(
    bookId: string,
    rerun?: PrepRerunRequest & { chapterId: string | null },
    prepMode: PrepMode = 'full',
    chapterIds: readonly string[] | null = null,
  ) {
    const id = withImmediateTransaction(db, () =>
      insertJob(bookId, rerun, prepMode, false, chapterIds),
    );
    if (!id) conflict('Preparation already complete.');
    return schedule(id);
  }
  function listUnpreparedActiveChapterIds(bookId: string): string[] {
    return (
      db
        .prepare(
          `SELECT ch.id
           FROM book_chapters ch
           LEFT JOIN chapter_prep_states s ON s.chapter_id=ch.id AND s.book_id=ch.book_id
           WHERE ch.book_id=? AND ${PREPARABLE_CHAPTER_SQL}
             AND (
               coalesce(s.status,'not_started') NOT IN ('ready','partial_available','needs_ocr')
               OR coalesce(s.prep_mode,'full')='structure_only'
             )
           ORDER BY ch.chapter_index ASC`,
        )
        .all(bookId) as Array<{ readonly id: string }>
    ).map((row) => String(row.id));
  }
  function resumeQueued() {
    const rows = db
      .prepare(
        `SELECT j.id FROM async_jobs j JOIN books b ON j.book_id=b.id WHERE j.job_type='prep' AND j.status='queued' AND b.deleted_at IS NULL`,
      )
      .all();
    for (const row of rows) {
      const id = String(row.id);
      if (!activeAttemptTokenByJob.has(id) && readPrepSpec(db, id)?.autoResume)
        schedule(id);
    }
  }
  function autoEnqueue(bookId: string) {
    if (books.getBook(bookId).readingMode !== 'cognitive') return;
    const meta = readBookPrepMeta(bookId);
    if (!meta) return;
    if (meta.prepStatus !== 'not_started') return resumeQueued();
    try {
      if (meta.prepStrategy === 'progressive') {
        const firstTwo = listUnpreparedActiveChapterIds(bookId).slice(0, 2);
        if (firstTwo.length === 0) return;
        enqueue(bookId, undefined, 'full', firstTwo);
      } else {
        enqueue(bookId);
      }
    } catch (error) {
      if (!(
        error instanceof ModelServiceError ||
        error instanceof LibraryServiceError
      ))
        throw error;
    }
  }
  function isChapterCoveredByActiveJob(bookId: string, chapterId: string) {
    const active = activePrepJob(bookId);
    if (!active) return false;
    const spec = readPrepSpec(db, String(active.id));
    if (!spec) return false;
    if (spec.chapterId === chapterId) return true;
    if (spec.chapterIds && spec.chapterIds.length > 0)
      return spec.chapterIds.includes(chapterId);
    return spec.chapterId === null;
  }
  function onChapterEntered(bookId: string, chapterId: string | null) {
    if (!chapterId || closing) return;
    try {
      const book = books.getBook(bookId);
      if (
        book.readingMode !== 'cognitive' ||
        book.prepStrategy !== 'progressive' ||
        book.importStatus !== 'readable' ||
        !book.allowOutboundContent
      )
        return;
      const activeChapters = books
        .getPrepHapters(bookId)
        .filter(
          (chapter) => chapter.prepEnabled && isPreparableChapter(chapter),
        );
      const index = activeChapters.findIndex(
        (chapter) => chapter.id === chapterId,
      );
      if (index < 0) return;
      const windowIds = activeChapters
        .slice(index, index + 2)
        .map((chapter) => chapter.id);
      const readState = db.prepare(
        'SELECT status,prep_mode FROM chapter_prep_states WHERE book_id=? AND chapter_id=?',
      );
      const pending = pendingChapterReruns.get(bookId) ?? [];
      const toQueue = windowIds.filter((targetId) => {
        const state = readState.get(bookId, targetId) as
          { readonly status?: string; readonly prep_mode?: string } | undefined;
        if (
          state?.prep_mode !== 'structure_only' &&
          (state?.status === 'ready' ||
            state?.status === 'partial_available' ||
            state?.status === 'needs_ocr')
        )
          return false;
        if (isChapterCoveredByActiveJob(bookId, targetId)) return false;
        if (pending.includes(targetId)) return false;
        return true;
      });
      if (!toQueue.length) return;
      const hasActive = !!activePrepJob(bookId);
      if (hasActive) {
        for (const targetId of toQueue)
          queuePendingChapterRerun(bookId, targetId);
        return;
      }
      const [first, ...rest] = toQueue;
      for (const targetId of rest) queuePendingChapterRerun(bookId, targetId);
      if (first) {
        try {
          enqueue(
            bookId,
            { strategy: 'keep_history', chapterId: first },
            'full',
          );
        } catch (error) {
          if (!(
            error instanceof ModelServiceError ||
            error instanceof LibraryServiceError
          ))
            throw error;
        }
      }
    } catch (error) {
      // Never break reading progress persistence due to background prep scheduling.
      console.warn('[prep] failed to schedule chapter on entry:', error);
    }
  }
  function stopJob(id: string, requeue = false) {
    const now = clock.toIsoString();
    const snapshot = getJobSnapshot(id);
    if (snapshot.job.status === 'canceled') return;
    if (isTerminalJobStatus(snapshot.job.status))
      conflict('Preparation already finished.');
    const spec = readPrepSpec(db, id);
    const target = spec?.chapterId ?? null;
    db.prepare(
      'UPDATE async_jobs SET status=?,attempt=attempt+?,finished_at=?,updated_at=? WHERE id=?',
    ).run(
      requeue ? 'queued' : 'canceled',
      Number(requeue && snapshot.job.status !== 'queued'),
      requeue ? null : now,
      now,
      id,
    );
    db.prepare(
      `WITH previous AS (SELECT key AS chapter_id,value AS status FROM json_each(?))
        UPDATE chapter_prep_states SET status=coalesce(
          (SELECT status FROM previous WHERE previous.chapter_id=chapter_prep_states.chapter_id),'not_started'
        ),updated_at=? WHERE book_id=? AND (? IS NULL OR chapter_id=?) AND status IN ('queued','extracting','clustering','qc')`,
    ).run(
      JSON.stringify(spec?.previousStatuses ?? {}),
      now,
      snapshot.job.bookId,
      target,
      target,
    );
    db.prepare(
      `UPDATE books SET prep_status=(
          SELECT CASE
            WHEN count(*) > 0 AND count(*) = count(*) FILTER (WHERE s.status='ready') THEN 'completed'
            WHEN count(*) FILTER (WHERE s.status IN ('ready','partial_available','needs_ocr')) > 0 THEN 'partial'
            ELSE 'not_started' END
          FROM book_chapters ch LEFT JOIN chapter_prep_states s ON ch.id=s.chapter_id WHERE ch.book_id=? AND ${PREPARABLE_CHAPTER_SQL}
        ),updated_at=? WHERE id=? AND deleted_at IS NULL`,
    ).run(snapshot.job.bookId, now, snapshot.job.bookId);
    if (requeue)
      db.prepare("UPDATE books SET prep_status='queued' WHERE id=?").run(
        snapshot.job.bookId,
      );
  }
  function abortAttempt(id: string) {
    activeAttemptTokenByJob.delete(id);
    pendingRestarts.delete(id);
    for (const [controller, task] of tasks)
      if (task.id === id) controller.abort();
    publish(id);
  }
  function cancelJob(id: string) {
    withImmediateTransaction(db, () => stopJob(id));
    abortAttempt(id);
    return getJobSnapshot(id);
  }
  function updateBookMetadata(
    bookId: string,
    metadata: UpdateBookMetadataRequest,
  ): BookSummary {
    let stopped: string | undefined;
    let queued: string | undefined;
    let reauthorized = false;
    let switchedToFullBook = false;
    let shouldInferArchetype = false;
    const book = books.updateBookMetadata(
      bookId,
      metadata,
      (previous, updated) => {
        const switched = previous.readingMode !== updated.readingMode;
        const strategyChanged = previous.prepStrategy !== updated.prepStrategy;
        const revoked =
          previous.allowOutboundContent && !updated.allowOutboundContent;
        reauthorized =
          !previous.allowOutboundContent && updated.allowOutboundContent;
        if (
          switched &&
          updated.readingMode === 'cognitive' &&
          !updated.archetypeConfirmed
        ) {
          shouldInferArchetype = true;
        }
        if (strategyChanged) {
          rebalanceBookQuota(db, bookId, clock.toIsoString());
          switchedToFullBook =
            !switched &&
            previous.prepStrategy === 'progressive' &&
            updated.prepStrategy === 'full_book';
        }
        const job = getLatestJobForBook(bookId);
        if ((switched || revoked) && job && !isTerminalJobStatus(job.status)) {
          const keepIntent =
            !switched && readPrepSpec(db, job.id)?.autoResume === true;
          stopJob(job.id, keepIntent);
          stopped = job.id;
        }
        if (switched && updated.readingMode === 'cognitive') {
          const initialIds =
            updated.prepStrategy === 'progressive'
              ? listUnpreparedActiveChapterIds(bookId).slice(0, 2)
              : null;
          if (!initialIds || initialIds.length > 0)
            queued = insertJob(bookId, undefined, 'full', true, initialIds);
        }
      },
    );
    if (stopped) abortAttempt(stopped);
    if (shouldInferArchetype) {
      archetypeService?.scheduleInference(bookId);
    }
    if (queued) schedule(queued);
    else if (reauthorized) resumeQueued();
    if (
      switchedToFullBook &&
      book.readingMode === 'cognitive' &&
      book.importStatus === 'readable' &&
      book.allowOutboundContent
    ) {
      const remaining = listUnpreparedActiveChapterIds(bookId);
      if (remaining.length > 0) {
        const active = activePrepJob(bookId);
        if (active) {
          for (const chapterId of remaining) {
            if (!isChapterCoveredByActiveJob(bookId, chapterId))
              queuePendingChapterRerun(bookId, chapterId);
          }
        } else {
          try {
            enqueue(
              bookId,
              { strategy: 'keep_history', chapterId: null },
              'full',
              remaining,
            );
          } catch (error) {
            if (!(
              error instanceof ModelServiceError ||
              error instanceof LibraryServiceError
            ))
              throw error;
          }
        }
      }
    }
    return book;
  }
  function activePrepJob(bookId: string) {
    return db
      .prepare(
        `SELECT id,status FROM async_jobs WHERE book_id=? AND job_type='prep' AND status IN ('queued','running','retrying') ORDER BY rowid DESC LIMIT 1`,
      )
      .get(bookId) as
      { readonly id: string; readonly status: string } | undefined;
  }
  function queuePendingChapterRerun(bookId: string, chapterId: string) {
    const pending = pendingChapterReruns.get(bookId) ?? [];
    if (!pending.includes(chapterId)) pending.push(chapterId);
    pendingChapterReruns.set(bookId, pending);
  }
  function drainPendingChapterRerun(bookId: string) {
    if (closing) return;
    while (![...tasks.values()].some((task) => task.bookId === bookId)) {
      const pending = pendingChapterReruns.get(bookId);
      const chapterId = pending?.shift();
      if (!pending?.length) pendingChapterReruns.delete(bookId);
      if (!chapterId) return;
      try {
        const book = books.getBook(bookId);
        if (
          book.readingMode !== 'cognitive' ||
          book.importStatus !== 'readable' ||
          !book.allowOutboundContent
        )
          continue;
        const chapter = books
          .getPrepHapters(bookId)
          .find((item) => item.id === chapterId);
        if (!chapter || !chapter.prepEnabled || !isPreparableChapter(chapter))
          continue;
        enqueue(bookId, { strategy: 'keep_history', chapterId }, 'full');
        return;
      } catch (error) {
        if (!(
          error instanceof ModelServiceError ||
          error instanceof LibraryServiceError
        ))
          throw error;
      }
    }
  }
  function updateChapterSectionKind(
    bookId: string,
    chapterId: string,
    sectionKind: SectionKind,
  ): ChapterSectionKindResponse {
    const book = books.getBook(bookId);
    const chapter = books
      .getPrepHapters(bookId)
      .find((item) => item.id === chapterId);
    if (!chapter)
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Chapter not found.',
      });
    const previousKind = chapter.sectionKind;
    withImmediateTransaction(db, () => {
      db.prepare(
        `UPDATE book_chapters SET section_kind=?,prep_enabled=?,kind_source='user',kind_disagreement=0 WHERE id=? AND book_id=?`,
      ).run(sectionKind, sectionKind === 'content' ? 1 : 0, chapterId, bookId);
      if (previousKind !== sectionKind)
        rebalanceBookQuota(db, bookId, clock.toIsoString());
    });
    const updatedChapter = books
      .getBookChapters(bookId)
      .find((item) => item.id === chapterId)!;
    let job: ParseJobSummary | null = null;
    if (previousKind === sectionKind) return { chapter: updatedChapter, job };
    if (sectionKind !== 'content') {
      const active = activePrepJob(bookId);
      if (active) {
        const id = String(active.id);
        const spec = readPrepSpec(db, id);
        if (spec?.chapterId === chapterId) {
          job = cancelJob(id).job;
        } else if (!spec?.chapterId && active.status !== 'queued') {
          const chapterState = db
            .prepare(
              'SELECT status FROM chapter_prep_states WHERE chapter_id=?',
            )
            .get(chapterId) as { readonly status?: string } | undefined;
          if (
            chapterState?.status &&
            ['queued', 'extracting', 'clustering', 'qc'].includes(
              chapterState.status,
            )
          ) {
            withImmediateTransaction(db, () => stopJob(id, true));
            abortAttempt(id);
            job = schedule(id);
          }
        }
      }
      return { chapter: updatedChapter, job };
    }
    const preparable = isPreparableChapter({
      sectionKind,
      prepStartPhysicalPage: chapter.prepStartPhysicalPage,
      prepEndPhysicalPage: chapter.prepEndPhysicalPage,
    });
    if (
      !preparable ||
      book.readingMode !== 'cognitive' ||
      book.importStatus !== 'readable' ||
      !book.allowOutboundContent
    )
      return { chapter: updatedChapter, job };
    const active = activePrepJob(bookId);
    if (active) {
      const id = String(active.id);
      const spec = readPrepSpec(db, id);
      if (spec?.chapterId === chapterId)
        return { chapter: updatedChapter, job: getJobSnapshot(id).job };
      if (!spec?.chapterId && active.status === 'queued')
        return { chapter: updatedChapter, job: getJobSnapshot(id).job };
      queuePendingChapterRerun(bookId, chapterId);
      return { chapter: updatedChapter, job };
    }
    try {
      job = enqueue(bookId, { strategy: 'keep_history', chapterId }, 'full');
    } catch (error) {
      if (!(
        error instanceof ModelServiceError ||
        error instanceof LibraryServiceError
      ))
        throw error;
    }
    return { chapter: updatedChapter, job };
  }
  function updateChapterPrepEnabled(
    bookId: string,
    chapterId: string,
    prepEnabled: boolean,
  ): ChapterPrepEnabledResponse {
    const book = books.getBook(bookId);
    const chapter = books
      .getPrepHapters(bookId)
      .find((item) => item.id === chapterId);
    if (!chapter)
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Chapter not found.',
      });
    if (chapter.sectionKind !== 'content' && prepEnabled)
      conflict('非正文章节不能启用备课；请先在归类里改为正文。');
    const previousEnabled = chapter.prepEnabled;
    const quota = withImmediateTransaction(db, () => {
      db.prepare(
        'UPDATE book_chapters SET prep_enabled=? WHERE id=? AND book_id=?',
      ).run(prepEnabled ? 1 : 0, chapterId, bookId);
      return rebalanceBookQuota(db, bookId, clock.toIsoString());
    });
    const updatedChapter = books
      .getBookChapters(bookId)
      .find((item) => item.id === chapterId)!;
    let job: ParseJobSummary | null = null;
    if (previousEnabled === prepEnabled)
      return { chapter: updatedChapter, job, quota };
    if (!prepEnabled) {
      const active = activePrepJob(bookId);
      if (active) {
        const id = String(active.id);
        const spec = readPrepSpec(db, id);
        if (
          spec?.chapterId === chapterId ||
          (spec?.chapterIds?.length === 1 && spec.chapterIds[0] === chapterId)
        ) {
          job = cancelJob(id).job;
        } else if (!spec?.chapterId && active.status !== 'queued') {
          const chapterState = db
            .prepare(
              'SELECT status FROM chapter_prep_states WHERE chapter_id=?',
            )
            .get(chapterId) as { readonly status?: string } | undefined;
          if (
            chapterState?.status &&
            ['queued', 'extracting', 'clustering', 'qc'].includes(
              chapterState.status,
            )
          ) {
            withImmediateTransaction(db, () => stopJob(id, true));
            abortAttempt(id);
            job = schedule(id);
          }
        }
      }
      return { chapter: updatedChapter, job, quota };
    }
    const preparable = isPreparableChapter(updatedChapter);
    if (
      !preparable ||
      book.readingMode !== 'cognitive' ||
      book.importStatus !== 'readable' ||
      !book.allowOutboundContent
    )
      return { chapter: updatedChapter, job, quota };
    const active = activePrepJob(bookId);
    if (active) {
      const id = String(active.id);
      if (isChapterCoveredByActiveJob(bookId, chapterId))
        return { chapter: updatedChapter, job: getJobSnapshot(id).job, quota };
      queuePendingChapterRerun(bookId, chapterId);
      return { chapter: updatedChapter, job, quota };
    }
    try {
      job = enqueue(bookId, { strategy: 'keep_history', chapterId }, 'full');
    } catch (error) {
      if (!(
        error instanceof ModelServiceError ||
        error instanceof LibraryServiceError
      ))
        throw error;
    }
    return { chapter: updatedChapter, job, quota };
  }
  function cancelJobsForBook(bookId: string) {
    const job = getLatestJobForBook(bookId);
    if (job && !isTerminalJobStatus(job.status)) cancelJob(job.id);
  }
  function retryJob(id: string) {
    withImmediateTransaction(db, () => {
      const { job } = getJobSnapshot(id);
      const spec = readPrepSpec(db, id);
      // Older releases recorded a whole-book partial failure as success.
      const legacyPartialFailure =
        job.status === 'succeeded' &&
        !spec?.chapterId &&
        db
          .prepare(
            "SELECT 1 FROM chapter_prep_states WHERE book_id=? AND status='failed' LIMIT 1",
          )
          .get(job.bookId);
      if (
        (job.status !== 'failed' &&
          job.status !== 'canceled' &&
          !legacyPartialFailure) ||
        getLatestJobForBook(job.bookId)?.id !== id
      )
        conflict('Only the latest failed or canceled prep can be retried.');
      preflight(job.bookId, spec?.prepMode ?? 'full');
      activeAttemptTokenByJob.set(id, ++nextAttemptToken);
      db.prepare(
        "UPDATE async_jobs SET status='retrying',attempt=attempt+1,error_code=NULL,error_message=NULL,finished_at=NULL,updated_at=? WHERE id=?",
      ).run(clock.toIsoString(), id);
      db.prepare(
        "UPDATE books SET prep_status='queued',updated_at=? WHERE id=? AND deleted_at IS NULL",
      ).run(clock.toIsoString(), job.bookId);
    });
    schedule(id);
    return getJobSnapshot(id);
  }
  function recoverInterruptedJobs() {
    const ids = withImmediateTransaction(db, () => {
      const rows = db
        .prepare(
          `SELECT j.id,j.status FROM async_jobs j JOIN books b ON b.id=j.book_id WHERE b.deleted_at IS NULL AND j.job_type='prep' AND j.status IN ('running','queued','retrying')`,
        )
        .all();
      const recovered: string[] = [];
      for (const row of rows) {
        const id = String(row.id);
        if ([...tasks.values()].some((task) => task.id === id)) continue;
        if (row.status === 'running' && readPrepSpec(db, id)?.autoResume)
          stopJob(id, true);
        else if (row.status === 'running')
          db.prepare(
            "UPDATE async_jobs SET status='retrying',attempt=attempt+1,updated_at=? WHERE id=?",
          ).run(clock.toIsoString(), id);
        recovered.push(id);
      }
      return recovered;
    });
    for (const id of ids) schedule(id);
    return ids.length;
  }
  async function shutdown() {
    closing = true;
    pendingRestarts.clear();
    pendingChapterReruns.clear();
    for (const controller of tasks.keys()) controller.abort();
    await Promise.allSettled([...tasks.values()].map((task) => task.promise));
  }
  return {
    enqueue,
    autoEnqueue,
    onChapterEntered,
    resumeQueued,
    inspect,
    updateQaLanguage,
    updateBookMetadata,
    updateChapterSectionKind,
    updateChapterPrepEnabled,
    learningRecords(bookId: string) {
      books.getBook(bookId);
      return readLearningRecords(db, bookId);
    },
    getLatestJobForBook,
    getJobSnapshot,
    cancelJob,
    cancelJobsForBook,
    retryJob,
    recoverInterruptedJobs,
    shutdown,
    ownsJob: (id: string) =>
      !!db
        .prepare("SELECT 1 FROM async_jobs WHERE id=? AND job_type='prep'")
        .get(id),
    settingsChanged() {
      queue.pump();
      resumeQueued();
    },
  };
}
export type PrepOrchestrator = ReturnType<typeof createPrepOrchestrator>;
