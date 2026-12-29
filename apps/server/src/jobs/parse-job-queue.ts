import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  OCR_ENGINES,
  computeDeterministicChapterId,
  isBookParseJobType,
  isTerminalJobStatus,
  type AsyncJobType,
  type CapabilityReasonCode,
  type ChapterDetectionMethod,
  type ChapterGranularity as SharedChapterGranularity,
  type Clock,
  type JobResponse,
  type JobStatus,
  type MergeChaptersRequest,
  type MergeChaptersResponse,
  type OcrEngineKind,
  type ParseJobSummary,
  type ParseStage,
  type ReclassifyChaptersResponse,
  type RedetectChaptersResponse,
  type TriggerBookOcrResponse,
} from '@qiandu/shared';
import type { CapabilitiesService } from '../capabilities/capabilities-service.ts';
import { rebalanceBookQuota } from '../cognitive/book-quota.ts';
import { withImmediateTransaction } from '../db/database.ts';
import {
  LibraryServiceError,
  type BookService,
} from '../library/book-service.ts';
import {
  detectBookChaptersDetailed,
  detectTextChapters,
  detectBookSourceLanguage,
  type ChapterGranularity,
  type DetectedChapter,
} from '../library/chapter-detector.ts';
import {
  isFragmentedUnhierarchicalOutline,
  mergeFragmentedFlatChapters,
} from '../library/chapter-granularity.ts';
import {
  loadChapterPages,
  type ChapterPage,
} from '../library/chapter-pages.ts';
import {
  extractNativePdfPage,
  openPdfDocument,
  readPdfDocumentOverview,
  type PDFDocumentProxy,
} from '../library/pdf-parser.ts';
import {
  OcrServiceError,
  type OcrConfigService,
} from '../ocr/ocr-config-service.ts';
import {
  OcrEngineError,
  resolveOcrEngineAdapter,
  type OcrEngine,
  type OcrEngineRegistry,
  type OcrRecognizeBatchItemResult,
  type OcrRecognizePageInput,
  type OcrRecognizePageResult,
} from '../ocr/ocr-engine.ts';
import { resolveOcrPolicy } from '../ocr/ocr-privacy.ts';
import {
  createOcrTaskScheduler,
  type OcrTaskScheduler,
} from '../ocr/ocr-scheduler.ts';
import { rasterizePdfPage } from '../ocr/pdf-rasterizer.ts';
import type { SecretRedactor } from '../secrets/redaction.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import {
  applyAiSectionKinds,
  classifyChaptersByRules,
  type SectionFields,
} from '../library/section-classifier.ts';
import {
  needsAiChapterRecognition,
  recognizeBookChaptersWithAi,
} from '../cognitive/chapter-recognition.ts';
import { clearPrepHistory } from '../cognitive/prep-rerun.ts';
import { readBookTakeaways } from '../cognitive/book-takeaways-service.ts';
import {
  chapterHasPrep,
  chapterHasRealLearningHistory,
  getChapterMaintenanceSummary,
} from '../library/chapter-maintenance.ts';
import { parseEpubBuffer } from '../library/epub-parser.ts';
import { reviewBookSections } from '../cognitive/section-classification.ts';
import { computeChapterPrepRanges } from '../library/section-classifier.ts';
import type { SseHub } from './sse-hub.ts';

interface ParsePageHookContext {
  readonly bookId: string;
  readonly jobId: string;
  readonly physicalPage: number;
  readonly attempt: number;
  readonly signal: AbortSignal;
}

export interface ParseQueueHooks {
  readonly onParseFinished?: (ctx: {
    readonly bookId: string;
  }) => Promise<void> | void;
  readonly onBeforePage?: (ctx: ParsePageHookContext) => Promise<void> | void;
  readonly onPageParsed?: (ctx: {
    readonly bookId: string;
    readonly jobId: string;
    readonly physicalPage: number;
  }) => void;
  readonly onOcrFinished?: (ctx: {
    readonly bookId: string;
    readonly layerType: 'ocr';
  }) => void;
}

interface EpubParseHandlerContext {
  readonly jobId: string;
  readonly bookId: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
}

interface ParseJobQueueOptions {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly bookService: BookService;
  readonly sseHub: SseHub;
  readonly dataDir?: DataDirLayout;
  readonly capabilitiesService?: CapabilitiesService;
  readonly ocrConfigService?: OcrConfigService;
  readonly ocrEngine?: OcrEngine;
  readonly ocrEngines?: OcrEngineRegistry;
  readonly redactor?: SecretRedactor;
  readonly hooks?: ParseQueueHooks;
  readonly epubParseHandler?: (ctx: EpubParseHandlerContext) => Promise<void>;
  readonly maxConcurrency?: number;
  readonly gateway?: ModelGatewayService;
  readonly appRoot?: string;
  readonly promptsDir?: string;
  readonly pdfjsAssetsDir?: string;
  readonly pdftoppmPath?: string;
}

export interface AsyncJobRow {
  readonly id: string;
  readonly job_type: AsyncJobType;
  readonly book_id: string;
  readonly status: JobStatus;
  readonly stage: ParseStage;
  readonly progress_percent: number;
  readonly processed_pages: number;
  readonly total_pages: number;
  readonly attempt: number;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly ocr_engine: OcrEngineKind | null;
  readonly ocr_fallback_from: OcrEngineKind | null;
  readonly ocr_engine_override: OcrEngineKind | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly started_at: string | null;
  readonly finished_at: string | null;
}

interface ActiveTaskHandle {
  readonly jobId: string;
  readonly bookId: string;
  readonly attemptToken: number;
  readonly controller: AbortController;
  mode: 'run' | 'cancel' | 'shutdown';
  promise: Promise<void>;
}

export function mapJobRow(row: AsyncJobRow): ParseJobSummary {
  return {
    id: row.id,
    jobType: row.job_type,
    bookId: row.book_id,
    status: row.status,
    stage: row.stage,
    progressPercent: row.progress_percent,
    processedPages: row.processed_pages,
    totalPages: row.total_pages,
    attempt: row.attempt,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    ...(row.ocr_engine ? { ocrEngine: row.ocr_engine } : {}),
    ...(row.ocr_fallback_from
      ? { ocrFallbackFrom: row.ocr_fallback_from }
      : {}),
  };
}

function computeParseProgress(
  processedPages: number,
  totalPages: number,
): number {
  if (totalPages <= 0) {
    return 10;
  }
  const ratio = Math.max(0, Math.min(1, processedPages / totalPages));
  return 10 + Math.round(ratio * 75);
}

export function createParseJobQueue(options: ParseJobQueueOptions) {
  const {
    db,
    clock,
    bookService,
    sseHub,
    dataDir,
    capabilitiesService,
    ocrConfigService,
    ocrEngine,
    redactor,
    hooks,
  } = options;
  const ocrEngineRegistry: OcrEngineRegistry = {
    ...(ocrEngine ? { [ocrEngine.kind]: ocrEngine } : {}),
    ...options.ocrEngines,
  };
  const hasAnyOcrEngine =
    ocrEngine !== undefined || Object.keys(ocrEngineRegistry).length > 0;
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? 2);

  let shuttingDown = false;
  let nextAttemptToken = 0;
  const pendingQueue: string[] = [];
  const activeTasks = new Map<string, ActiveTaskHandle>();
  const activeAttemptTokenByJob = new Map<string, number>();
  const pendingRestarts = new Set<string>();
  const scheduledSet = new Set<string>();
  const ocrPendingPagesByJob = new Map<string, number>();
  const activeRedetects = new Map<
    string,
    { readonly controller: AbortController; readonly settled: Promise<void> }
  >();

  function isCurrentAttempt(task: ActiveTaskHandle): boolean {
    return (
      !shuttingDown &&
      task.mode === 'run' &&
      !task.controller.signal.aborted &&
      activeTasks.get(task.jobId)?.attemptToken === task.attemptToken &&
      activeAttemptTokenByJob.get(task.jobId) === task.attemptToken
    );
  }

  function hasAsyncJobsTable(): boolean {
    const row = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'async_jobs'",
      )
      .get();
    return row !== undefined;
  }

  function readJobRow(jobId: string): AsyncJobRow | undefined {
    return db
      .prepare(
        `SELECT id, job_type, book_id, status, stage, progress_percent,
                processed_pages, total_pages, attempt, error_code, error_message,
                ocr_engine, ocr_fallback_from, ocr_engine_override,
                created_at, updated_at, started_at, finished_at
         FROM async_jobs
         WHERE id = ? AND job_type IN ('pdf_parse','epub_parse','ocr')`,
      )
      .get(jobId) as AsyncJobRow | undefined;
  }

  function countCompletedCheckpoints(bookId: string): number {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM parse_checkpoints
         WHERE book_id = ? AND stage NOT IN ('prep','qc') AND status = 'completed'`,
      )
      .get(bookId) as { readonly cnt: number };
    return row.cnt;
  }

  function isBookStillActive(bookId: string): boolean {
    const row = db
      .prepare('SELECT id FROM books WHERE id = ? AND deleted_at IS NULL')
      .get(bookId);
    return row !== undefined;
  }

  function enrichJobSummary(row: AsyncJobRow): ParseJobSummary {
    const base = mapJobRow(row);
    const pending = ocrPendingPagesByJob.get(row.id);
    if (pending !== undefined && !isTerminalJobStatus(row.status)) {
      return { ...base, ocrPendingPages: pending };
    }
    return base;
  }

  function getLatestJobForBook(bookId: string): ParseJobSummary | null {
    if (!hasAsyncJobsTable()) {
      return null;
    }
    const row = db
      .prepare(
        `SELECT id, job_type, book_id, status, stage, progress_percent,
                processed_pages, total_pages, attempt, error_code, error_message,
                ocr_engine, ocr_fallback_from, ocr_engine_override,
                created_at, updated_at, started_at, finished_at
         FROM async_jobs
         WHERE book_id = ? AND job_type IN ('pdf_parse','epub_parse','ocr')
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(bookId) as AsyncJobRow | undefined;

    return row ? enrichJobSummary(row) : null;
  }

  function getJobSnapshot(jobId: string): JobResponse {
    const row = readJobRow(jobId);
    if (!row) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Parse job not found: ${jobId}`,
      });
    }
    return {
      job: enrichJobSummary(row),
      completedCheckpoints: countCompletedCheckpoints(row.book_id),
    };
  }

  interface JobRowPatch {
    readonly status?: JobStatus;
    readonly stage?: ParseStage;
    readonly progressPercent?: number;
    readonly processedPages?: number;
    readonly totalPages?: number;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
    readonly ocrEngine?: OcrEngineKind | null;
    readonly ocrFallbackFrom?: OcrEngineKind | null;
    readonly ocrEngineOverride?: OcrEngineKind | null;
    readonly ocrPendingPages?: number | null;
    readonly startedAt?: string | null;
    readonly finishedAt?: string | null;
  }

  function updateJobRow(
    jobId: string,
    patch: JobRowPatch,
  ): ParseJobSummary | null {
    const current = readJobRow(jobId);
    if (!current) {
      return null;
    }

    const updatedAt = clock.toIsoString();
    const nextStatus = patch.status ?? current.status;
    const nextStage = patch.stage ?? current.stage;
    const nextProgress = patch.progressPercent ?? current.progress_percent;
    const nextProcessed = patch.processedPages ?? current.processed_pages;
    const nextTotal = patch.totalPages ?? current.total_pages;
    const nextErrorCode =
      patch.errorCode !== undefined ? patch.errorCode : current.error_code;
    const nextErrorMessage =
      patch.errorMessage !== undefined
        ? patch.errorMessage
        : current.error_message;
    const nextOcrEngine =
      patch.ocrEngine !== undefined ? patch.ocrEngine : current.ocr_engine;
    const nextOcrFallbackFrom =
      patch.ocrFallbackFrom !== undefined
        ? patch.ocrFallbackFrom
        : current.ocr_fallback_from;
    const nextOcrEngineOverride =
      patch.ocrEngineOverride !== undefined
        ? patch.ocrEngineOverride
        : current.ocr_engine_override;
    const nextStartedAt =
      patch.startedAt !== undefined ? patch.startedAt : current.started_at;
    const nextFinishedAt =
      patch.finishedAt !== undefined ? patch.finishedAt : current.finished_at;

    db.prepare(
      `UPDATE async_jobs
       SET status = ?,
           stage = ?,
           progress_percent = ?,
           processed_pages = ?,
           total_pages = ?,
           error_code = ?,
           error_message = ?,
           ocr_engine = ?,
           ocr_fallback_from = ?,
           ocr_engine_override = ?,
           updated_at = ?,
           started_at = ?,
           finished_at = ?
       WHERE id = ?`,
    ).run(
      nextStatus,
      nextStage,
      nextProgress,
      nextProcessed,
      nextTotal,
      nextErrorCode,
      nextErrorMessage,
      nextOcrEngine,
      nextOcrFallbackFrom,
      nextOcrEngineOverride,
      updatedAt,
      nextStartedAt,
      nextFinishedAt,
      jobId,
    );

    if (isTerminalJobStatus(nextStatus) || patch.ocrPendingPages === null) {
      ocrPendingPagesByJob.delete(jobId);
    } else if (patch.ocrPendingPages !== undefined) {
      ocrPendingPagesByJob.set(jobId, Math.max(0, patch.ocrPendingPages));
    }

    const updatedRow = readJobRow(jobId);
    return updatedRow ? enrichJobSummary(updatedRow) : null;
  }

  function updateAndPublishJob(
    jobId: string,
    patch: JobRowPatch,
  ): ParseJobSummary | null {
    const summary = updateJobRow(jobId, patch);
    if (summary) {
      sseHub.publish(summary);
    }
    return summary;
  }

  function loadCompletedPageCheckpoints(bookId: string): Set<number> {
    const checkpointRows = db
      .prepare(
        `SELECT item_key
         FROM parse_checkpoints
         WHERE book_id = ? AND stage = 'parse' AND status = 'completed'`,
      )
      .all(bookId) as unknown as Array<{ readonly item_key: string }>;

    const checkpointed = new Set<number>();
    for (const row of checkpointRows) {
      if (row.item_key.startsWith('page:')) {
        const pageNum = Number(row.item_key.slice('page:'.length));
        if (Number.isInteger(pageNum) && pageNum >= 1) {
          checkpointed.add(pageNum);
        }
      }
    }

    if (checkpointed.size === 0) {
      return checkpointed;
    }

    const storedPageRows = db
      .prepare(
        `SELECT physical_page
         FROM book_pages
         WHERE book_id = ? AND layer_type = 'native'`,
      )
      .all(bookId) as unknown as Array<{ readonly physical_page: number }>;

    const storedPages = new Set(storedPageRows.map((r) => r.physical_page));
    const verified = new Set<number>();
    for (const pageNum of checkpointed) {
      if (storedPages.has(pageNum)) {
        verified.add(pageNum);
      }
    }
    return verified;
  }

  function hasTable(tableName: string): boolean {
    const row = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(tableName);
    return row !== undefined;
  }

  function loadCompletedOcrCheckpoints(
    bookId: string,
    restrictToJobId?: string,
  ): Set<number> {
    const checkpointRows = (restrictToJobId !== undefined
      ? db
          .prepare(
            `SELECT item_key, payload_json
               FROM parse_checkpoints
               WHERE book_id = ? AND job_id = ? AND stage = 'parse'
                 AND item_key LIKE 'ocr-page:%' AND status = 'completed'`,
          )
          .all(bookId, restrictToJobId)
      : db
          .prepare(
            `SELECT item_key, payload_json
               FROM parse_checkpoints
               WHERE book_id = ? AND stage = 'parse'
                 AND item_key LIKE 'ocr-page:%' AND status = 'completed'`,
          )
          .all(bookId)) as unknown as Array<{
      readonly item_key: string;
      readonly payload_json: string | null;
    }>;

    if (checkpointRows.length === 0) {
      return new Set<number>();
    }

    const storedOcrRows = db
      .prepare(
        `SELECT physical_page
         FROM book_pages
         WHERE book_id = ? AND layer_type = 'ocr'`,
      )
      .all(bookId) as unknown as Array<{ readonly physical_page: number }>;
    const storedOcrPages = new Set(storedOcrRows.map((r) => r.physical_page));

    const verified = new Set<number>();
    for (const row of checkpointRows) {
      const pageNum = Number(row.item_key.slice('ocr-page:'.length));
      if (!Number.isInteger(pageNum) || pageNum < 1) {
        continue;
      }
      let isSkipped = false;
      if (row.payload_json) {
        try {
          const parsed = JSON.parse(row.payload_json) as { outcome?: unknown };
          isSkipped = parsed.outcome === 'skipped';
        } catch {
          isSkipped = false;
        }
      }
      if (isSkipped || storedOcrPages.has(pageNum)) {
        verified.add(pageNum);
      }
    }
    return verified;
  }

  type OcrGateResolution =
    | {
        readonly allowed: true;
        readonly effectiveEngine: OcrEngineKind;
        readonly fallbackEngine: OcrEngineKind | null;
        readonly fallbackFrom: OcrEngineKind | null;
        readonly autoSelectedLocalFallback: boolean;
      }
    | {
        readonly allowed: false;
        readonly reason: CapabilityReasonCode;
      };

  function resolveOcrAvailabilityForBook(
    bookId: string,
    overrideEngine?: OcrEngineKind | null,
  ): OcrGateResolution {
    if (!ocrConfigService || !hasAnyOcrEngine || !dataDir) {
      return { allowed: false, reason: 'provider_not_configured' };
    }

    const aiEnabled = capabilitiesService
      ? capabilitiesService.readRuntimeSettings().aiEnabled
      : true;
    const settings = ocrConfigService.getSettingsView();
    const bookRow = db
      .prepare(
        'SELECT allow_outbound_content FROM books WHERE id = ? AND deleted_at IS NULL',
      )
      .get(bookId) as { readonly allow_outbound_content: number } | undefined;
    const bookAuthorized = bookRow
      ? bookRow.allow_outbound_content === 1
      : false;

    const policy = resolveOcrPolicy({
      aiEnabled,
      enabled: settings.enabled,
      primaryEngine: settings.primaryEngine,
      fallbackEngine: settings.fallbackEngine,
      bookAuthorized,
      overrideEngine,
      getEngineStatus: (kind) => ocrConfigService.getEngineStatus(kind),
    });

    if (!policy.allowed) {
      return { allowed: false, reason: policy.reason };
    }

    return {
      allowed: true,
      effectiveEngine: policy.effectiveEngine,
      fallbackEngine: policy.fallbackEngine,
      fallbackFrom: policy.fallbackFrom,
      autoSelectedLocalFallback: policy.autoSelectedLocalFallback,
    };
  }

  async function isPredominantlyNativeTextPdf(
    doc: PDFDocumentProxy,
    totalPages: number,
    knownNativePages: ReadonlyMap<number, boolean>,
    isActive: () => boolean,
  ): Promise<boolean> {
    if (totalPages <= 0) {
      return false;
    }
    const sampleSet = new Set<number>();
    if (totalPages <= 12) {
      for (let page = 1; page <= totalPages; page += 1) {
        sampleSet.add(page);
      }
    } else {
      sampleSet.add(1);
      sampleSet.add(totalPages);
      const steps = 11;
      for (let i = 1; i < steps; i += 1) {
        const page = Math.round(1 + (i * (totalPages - 1)) / steps);
        sampleSet.add(Math.min(totalPages, Math.max(1, page)));
      }
    }
    const samplePages = Array.from(sampleSet).sort((a, b) => a - b);
    let nativeHits = 0;
    for (const pageNum of samplePages) {
      if (!isActive()) {
        return false;
      }
      const known = knownNativePages.get(pageNum);
      if (known !== undefined) {
        if (known) {
          nativeHits += 1;
        }
        continue;
      }
      try {
        const extracted = await extractNativePdfPage(
          doc,
          pageNum,
          String(pageNum),
        );
        if (extracted.hasNativeText) {
          nativeHits += 1;
        }
      } catch {
        // Never let a corrupt sample page mask the original OCR error; treat as non-native.
      }
    }
    return nativeHits > 0 && nativeHits / samplePages.length >= 0.5;
  }

  function recordOcrSkipCheckpoint(
    task: ActiveTaskHandle,
    jobId: string,
    bookId: string,
    physicalPage: number,
    reason: CapabilityReasonCode | 'ocr_upstream_failed',
  ): boolean {
    const nowIso = clock.toIsoString();
    return withImmediateTransaction(db, () => {
      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return false;
      }
      db.prepare(
        `INSERT INTO parse_checkpoints (
           job_id, book_id, stage, item_key, status, payload_json, updated_at
         )
         VALUES (?, ?, 'parse', ?, 'completed', ?, ?)
         ON CONFLICT(book_id, stage, item_key) DO UPDATE SET
           job_id = excluded.job_id,
           status = excluded.status,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      ).run(
        jobId,
        bookId,
        `ocr-page:${physicalPage}`,
        JSON.stringify({ outcome: 'skipped', reason }),
        nowIso,
      );
      return true;
    });
  }

  function commitOcrPageResult(params: {
    readonly task: ActiveTaskHandle;
    readonly bookId: string;
    readonly jobId: string;
    readonly physicalPage: number;
    readonly printedPage: string;
    readonly recognized: OcrRecognizePageResult;
    readonly engineUsed: OcrEngineKind;
    readonly fallbackFrom: OcrEngineKind | null;
  }): boolean {
    const {
      task,
      bookId,
      jobId,
      physicalPage,
      printedPage,
      recognized,
      engineUsed,
      fallbackFrom,
    } = params;
    const ocrTimestamp = clock.toIsoString();
    const canWriteWordBoxes = hasTable('book_page_word_boxes');

    return withImmediateTransaction(db, () => {
      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return false;
      }

      db.prepare(
        `INSERT INTO book_pages (
           book_id, physical_page, layer_type, printed_page,
           canonical_text, paragraphs_json, has_native_text,
           char_count, width, height, extracted_at
         )
         VALUES (?, ?, 'ocr', ?, ?, ?, 0, ?, ?, ?, ?)
         ON CONFLICT(book_id, physical_page, layer_type) DO UPDATE SET
           printed_page = excluded.printed_page,
           canonical_text = excluded.canonical_text,
           paragraphs_json = excluded.paragraphs_json,
           has_native_text = 0,
           char_count = excluded.char_count,
           width = excluded.width,
           height = excluded.height,
           extracted_at = excluded.extracted_at`,
      ).run(
        bookId,
        physicalPage,
        printedPage,
        recognized.canonicalText,
        JSON.stringify(recognized.paragraphs),
        recognized.canonicalText.length,
        recognized.pageWidth,
        recognized.pageHeight,
        ocrTimestamp,
      );

      if (canWriteWordBoxes) {
        db.prepare(
          `INSERT INTO book_page_word_boxes (
             book_id, physical_page, layer_type, word_boxes_json, updated_at
           )
           VALUES (?, ?, 'ocr', ?, ?)
           ON CONFLICT(book_id, physical_page, layer_type) DO UPDATE SET
             word_boxes_json = excluded.word_boxes_json,
             updated_at = excluded.updated_at`,
        ).run(
          bookId,
          physicalPage,
          JSON.stringify(recognized.wordBoxes),
          ocrTimestamp,
        );
      }

      db.prepare(
        `INSERT INTO parse_checkpoints (
           job_id, book_id, stage, item_key, status, payload_json, updated_at
         )
         VALUES (?, ?, 'parse', ?, 'completed', ?, ?)
         ON CONFLICT(book_id, stage, item_key) DO UPDATE SET
           job_id = excluded.job_id,
           status = excluded.status,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      ).run(
        jobId,
        bookId,
        `ocr-page:${physicalPage}`,
        JSON.stringify({
          outcome: 'ocr',
          engine: engineUsed,
          ...(fallbackFrom ? { fallbackFrom } : {}),
          model: recognized.model,
          wordBoxCount: recognized.wordBoxes.length,
          charCount: recognized.canonicalText.length,
        }),
        ocrTimestamp,
      );

      return true;
    });
  }

  function getEngineBatchSize(engineKind: OcrEngineKind): number {
    if (!ocrConfigService) {
      return 1;
    }
    const adapter = resolveOcrEngineAdapter(ocrEngineRegistry, engineKind);
    if (!adapter.recognizeBatch) {
      return 1;
    }
    const raw = ocrConfigService.getEngineRuntime(engineKind).runtime.batchSize;
    return typeof raw === 'number' && Number.isInteger(raw) && raw >= 1
      ? raw
      : 10;
  }

  async function runOcrForBatch(params: {
    readonly task: ActiveTaskHandle;
    readonly bookId: string;
    readonly jobId: string;
    readonly pages: ReadonlyArray<{
      readonly physicalPage: number;
      readonly printedPage: string;
    }>;
    readonly scheduler: OcrTaskScheduler;
    readonly progressPercent?: number;
    readonly processedPages?: number;
    readonly totalPages?: number;
  }): Promise<number[]> {
    const { task, bookId, jobId, pages, scheduler } = params;
    if (
      pages.length === 0 ||
      !dataDir ||
      !ocrConfigService ||
      !hasAnyOcrEngine
    ) {
      return [];
    }

    const preState = scheduler.getState();
    updateAndPublishJob(jobId, {
      stage: 'ocr',
      ocrEngine: preState.activeEngine,
      ocrFallbackFrom: preState.fallbackFrom,
      ocrPendingPages: pages.length,
      ...(params.progressPercent !== undefined
        ? { progressPercent: params.progressPercent }
        : {}),
      ...(params.processedPages !== undefined
        ? { processedPages: params.processedPages }
        : {}),
      ...(params.totalPages !== undefined
        ? { totalPages: params.totalPages }
        : {}),
    });

    const initialConfig = ocrConfigService.getEngineRuntime(
      preState.activeEngine,
    );
    const pdfLocation = bookService.resolveActiveBookPdfPath(bookId);
    const ocrTmpDir = dataDir.resolveRelative(
      'derived',
      bookId,
      'ocr-tmp',
    ).absolutePath;

    const rasterizedPages: Array<{
      readonly physicalPage: number;
      readonly printedPage: string;
      readonly pageInput: Omit<OcrRecognizePageInput, 'config'>;
    }> = [];

    for (const page of pages) {
      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return [];
      }
      const rasterized = await rasterizePdfPage({
        pdfPath: pdfLocation.absolutePath,
        pageNumber: page.physicalPage,
        dpi: initialConfig.dpi,
        tempDir: ocrTmpDir,
        appRoot: options.appRoot,
        pdftoppmPath: options.pdftoppmPath,
        signal: task.controller.signal,
      });
      rasterizedPages.push({
        physicalPage: page.physicalPage,
        printedPage: page.printedPage,
        pageInput: {
          bookId,
          imageBytes: rasterized.pngBytes,
          mimeType: 'image/png',
          filename: `page-${page.physicalPage}.png`,
          imageWidth: rasterized.width,
          imageHeight: rasterized.height,
        },
      });
    }

    if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
      return [];
    }

    const committedSet = new Set<number>();
    const committedPages: number[] = [];

    const scheduled = await scheduler.runBatch({
      signal: task.controller.signal,
      recognizeWithEngine: async (
        engineKind,
      ): Promise<readonly OcrRecognizeBatchItemResult[]> => {
        const engineConfig = ocrConfigService.getEngineRuntime(engineKind);
        const adapter = resolveOcrEngineAdapter(ocrEngineRegistry, engineKind);
        const inputs: OcrRecognizePageInput[] = rasterizedPages.map((p) => ({
          ...p.pageInput,
          config: engineConfig.runtime,
        }));
        if (adapter.recognizeBatch) {
          return adapter.recognizeBatch(
            { pages: inputs, config: engineConfig.runtime },
            task.controller.signal,
          );
        }
        // Non-batch fallback engine: persist each completed page & checkpoint immediately
        // so a later page failure never discards pages 1..k-1.
        const results: OcrRecognizeBatchItemResult[] = [];
        for (let idx = 0; idx < inputs.length; idx += 1) {
          const meta = rasterizedPages[idx]!;
          if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
            break;
          }
          const single = await adapter.recognizePage(
            inputs[idx]!,
            task.controller.signal,
          );
          const curState = scheduler.getState();
          const ok = commitOcrPageResult({
            task,
            bookId,
            jobId,
            physicalPage: meta.physicalPage,
            printedPage: meta.printedPage,
            recognized: single,
            engineUsed: engineKind,
            fallbackFrom:
              engineKind !== curState.primaryEngine
                ? curState.primaryEngine
                : curState.fallbackFrom,
          });
          if (ok) {
            committedSet.add(meta.physicalPage);
            committedPages.push(meta.physicalPage);
          }
          results.push({ ok: true, result: single });
        }
        return results;
      },
      onFallbackActivated: ({ from, to, circuitBroken }) => {
        if (circuitBroken) {
          updateAndPublishJob(jobId, {
            stage: 'ocr',
            ocrEngine: to,
            ocrFallbackFrom: from,
          });
        }
      },
    });

    for (let i = 0; i < rasterizedPages.length; i += 1) {
      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return committedPages;
      }
      const meta = rasterizedPages[i]!;
      if (committedSet.has(meta.physicalPage)) {
        continue;
      }
      const item = scheduled.result[i];
      if (!item) {
        throw new OcrEngineError({
          category: 'upstream',
          code: 'UPSTREAM_ERROR',
          retryable: true,
          message: `OCR batch did not return a result for page ${meta.physicalPage}.`,
        });
      }
      if (item.ok) {
        const ok = commitOcrPageResult({
          task,
          bookId,
          jobId,
          physicalPage: meta.physicalPage,
          printedPage: meta.printedPage,
          recognized: item.result,
          engineUsed: scheduled.engineUsed,
          fallbackFrom: scheduled.fallbackFrom,
        });
        if (!ok) return committedPages;
        committedSet.add(meta.physicalPage);
        committedPages.push(meta.physicalPage);
        continue;
      }

      if (
        task.controller.signal.aborted ||
        item.error.isAbort ||
        !isCurrentAttempt(task) ||
        !isBookStillActive(bookId)
      ) {
        throw item.error;
      }

      // If this batch already ran on the fallback engine, do not bounce a single-item
      // failure back through the primary engine.
      if (scheduled.engineUsed !== scheduler.getState().primaryEngine) {
        throw item.error;
      }

      // Single-page retry/fallback when one item inside an otherwise succeeded primary batch failed.
      const singleScheduled = await scheduler.runPage({
        signal: task.controller.signal,
        recognizeWithEngine: async (engineKind) => {
          if (engineKind === scheduled.engineUsed) {
            throw item.error;
          }
          const engineConfig = ocrConfigService.getEngineRuntime(engineKind);
          const adapter = resolveOcrEngineAdapter(
            ocrEngineRegistry,
            engineKind,
          );
          return adapter.recognizePage(
            {
              ...meta.pageInput,
              config: engineConfig.runtime,
            },
            task.controller.signal,
          );
        },
        onFallbackActivated: ({ from, to, circuitBroken }) => {
          if (circuitBroken) {
            updateAndPublishJob(jobId, {
              stage: 'ocr',
              ocrEngine: to,
              ocrFallbackFrom: from,
            });
          }
        },
      });
      const ok = commitOcrPageResult({
        task,
        bookId,
        jobId,
        physicalPage: meta.physicalPage,
        printedPage: meta.printedPage,
        recognized: singleScheduled.result,
        engineUsed: singleScheduled.engineUsed,
        fallbackFrom: singleScheduled.fallbackFrom,
      });
      if (!ok) return committedPages;
      committedSet.add(meta.physicalPage);
      committedPages.push(meta.physicalPage);
    }

    return committedPages;
  }

  async function runOcrForSinglePage(params: {
    readonly task: ActiveTaskHandle;
    readonly bookId: string;
    readonly jobId: string;
    readonly physicalPage: number;
    readonly printedPage: string;
    readonly scheduler: OcrTaskScheduler;
    readonly signal?: AbortSignal;
    readonly progressPercent?: number;
    readonly processedPages?: number;
    readonly totalPages?: number;
  }): Promise<boolean> {
    const { task, bookId, jobId, physicalPage, printedPage, scheduler } =
      params;
    const effectiveSignal = params.signal ?? task.controller.signal;
    if (!dataDir || !ocrConfigService || !hasAnyOcrEngine) {
      return false;
    }

    const preState = scheduler.getState();
    updateAndPublishJob(jobId, {
      stage: 'ocr',
      ocrEngine: preState.activeEngine,
      ocrFallbackFrom: preState.fallbackFrom,
      ...(params.progressPercent !== undefined
        ? { progressPercent: params.progressPercent }
        : {}),
      ...(params.processedPages !== undefined
        ? { processedPages: params.processedPages }
        : {}),
      ...(params.totalPages !== undefined
        ? { totalPages: params.totalPages }
        : {}),
    });

    const initialConfig = ocrConfigService.getEngineRuntime(
      preState.activeEngine,
    );
    const pdfLocation = bookService.resolveActiveBookPdfPath(bookId);
    const ocrTmpDir = dataDir.resolveRelative(
      'derived',
      bookId,
      'ocr-tmp',
    ).absolutePath;

    const rasterized = await rasterizePdfPage({
      pdfPath: pdfLocation.absolutePath,
      pageNumber: physicalPage,
      dpi: initialConfig.dpi,
      tempDir: ocrTmpDir,
      appRoot: options.appRoot,
      pdftoppmPath: options.pdftoppmPath,
      signal: effectiveSignal,
    });

    if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
      return false;
    }

    const scheduled = await scheduler.runPage({
      signal: effectiveSignal,
      recognizeWithEngine: async (engineKind) => {
        const engineConfig = ocrConfigService.getEngineRuntime(engineKind);
        const adapter = resolveOcrEngineAdapter(ocrEngineRegistry, engineKind);
        return adapter.recognizePage(
          {
            bookId,
            imageBytes: rasterized.pngBytes,
            mimeType: 'image/png',
            filename: `page-${physicalPage}.png`,
            imageWidth: rasterized.width,
            imageHeight: rasterized.height,
            config: engineConfig.runtime,
          },
          effectiveSignal,
        );
      },
      onFallbackActivated: ({ from, to, circuitBroken }) => {
        if (circuitBroken) {
          updateAndPublishJob(jobId, {
            stage: 'ocr',
            ocrEngine: to,
            ocrFallbackFrom: from,
          });
        }
      },
    });
    const recognized = scheduled.result;

    if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
      return false;
    }

    return commitOcrPageResult({
      task,
      bookId,
      jobId,
      physicalPage,
      printedPage,
      recognized,
      engineUsed: scheduled.engineUsed,
      fallbackFrom: scheduled.fallbackFrom,
    });
  }

  function loadOcrJobTargetPages(jobId: string, bookId: string): number[] {
    if (hasTable('ocr_job_targets')) {
      const row = db
        .prepare(
          'SELECT target_pages_json FROM ocr_job_targets WHERE job_id = ?',
        )
        .get(jobId) as { readonly target_pages_json: string } | undefined;
      if (row) {
        const parsed = JSON.parse(row.target_pages_json) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.filter(
            (n): n is number =>
              typeof n === 'number' && Number.isInteger(n) && n >= 1,
          );
        }
      }
    }
    const bookRow = db
      .prepare('SELECT page_count FROM books WHERE id = ?')
      .get(bookId) as { readonly page_count: number } | undefined;
    const count = bookRow?.page_count ?? 0;
    return Array.from({ length: count }, (_, idx) => idx + 1);
  }

  function readStoredPrintedPage(bookId: string, physicalPage: number): string {
    const row = db
      .prepare(
        `SELECT printed_page FROM book_pages
         WHERE book_id = ? AND physical_page = ? AND layer_type = 'native'`,
      )
      .get(bookId, physicalPage) as
      { readonly printed_page: string } | undefined;
    return row?.printed_page ?? String(physicalPage);
  }

  function readStoredNativePageMeta(
    bookId: string,
    physicalPage: number,
  ): { readonly hasNativeText: boolean; readonly printedPage: string } | null {
    const row = db
      .prepare(
        `SELECT has_native_text, printed_page FROM book_pages
         WHERE book_id = ? AND physical_page = ? AND layer_type = 'native'`,
      )
      .get(bookId, physicalPage) as
      | { readonly has_native_text: number; readonly printed_page: string }
      | undefined;
    if (!row) {
      return null;
    }
    return {
      hasNativeText: row.has_native_text === 1,
      printedPage: row.printed_page,
    };
  }

  function getVisionConcurrency(engineKind: OcrEngineKind): number {
    if (engineKind !== 'vision' || !ocrConfigService) {
      return 1;
    }
    const raw = ocrConfigService.getEngineRuntime('vision').runtime.concurrency;
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      return 2;
    }
    return Math.min(5, Math.max(1, raw));
  }

  async function runBoundedConcurrentOcrPages<T>(params: {
    readonly items: readonly T[];
    readonly concurrency: number;
    readonly getMaxConcurrency?: () => number;
    readonly parentSignal: AbortSignal;
    readonly runItem: (item: T, signal: AbortSignal) => Promise<void>;
  }): Promise<void> {
    const { items, concurrency, getMaxConcurrency, parentSignal, runItem } =
      params;
    if (items.length === 0) {
      return;
    }
    const batchController = new AbortController();
    const onParentAbort = () => {
      batchController.abort(
        parentSignal.reason ?? new DOMException('Aborted', 'AbortError'),
      );
    };
    if (parentSignal.aborted) {
      onParentAbort();
      return;
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });

    let nextIndex = 0;
    let activeWorkers = 0;
    let firstError: unknown = null;
    let hasError = false;
    const workerCount = Math.min(Math.max(1, concurrency), items.length);
    const waiters: Array<() => void> = [];

    const notifyWaiters = () => {
      while (waiters.length > 0) {
        const wake = waiters.shift();
        wake?.();
      }
    };

    const waitForSlot = async (): Promise<void> => {
      if (!getMaxConcurrency) return;
      while (!hasError && !batchController.signal.aborted) {
        const maxAllowed = Math.max(1, getMaxConcurrency());
        if (activeWorkers < maxAllowed) {
          return;
        }
        await new Promise<void>((resolveSlot) => {
          const onAbort = () => resolveSlot();
          if (batchController.signal.aborted) {
            resolveSlot();
            return;
          }
          batchController.signal.addEventListener('abort', onAbort, {
            once: true,
          });
          waiters.push(() => {
            batchController.signal.removeEventListener('abort', onAbort);
            resolveSlot();
          });
        });
      }
    };

    try {
      const workers = Array.from({ length: workerCount }, async () => {
        while (!hasError && !batchController.signal.aborted) {
          await waitForSlot();
          if (hasError || batchController.signal.aborted) {
            return;
          }
          const currentIndex = nextIndex;
          nextIndex += 1;
          if (currentIndex >= items.length) {
            return;
          }
          activeWorkers += 1;
          try {
            await runItem(items[currentIndex]!, batchController.signal);
          } catch (error) {
            if (!hasError) {
              hasError = true;
              firstError = error;
              batchController.abort(error);
              notifyWaiters();
            }
            return;
          } finally {
            activeWorkers -= 1;
            notifyWaiters();
          }
        }
      });
      await Promise.allSettled(workers);
      if (hasError) {
        throw firstError;
      }
    } finally {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }

  async function executeOcrJob(
    task: ActiveTaskHandle,
    initialRow: AsyncJobRow,
  ): Promise<void> {
    const { jobId, bookId, controller } = task;
    const attempt = initialRow.attempt;
    const nowIso = clock.toIsoString();

    const targetPages = loadOcrJobTargetPages(jobId, bookId);
    const completedOcrPages = loadCompletedOcrCheckpoints(bookId, jobId);

    const initialGate = resolveOcrAvailabilityForBook(
      bookId,
      initialRow.ocr_engine_override,
    );
    const initialScheduler = initialGate.allowed
      ? createOcrTaskScheduler({
          primaryEngine: initialGate.effectiveEngine,
          fallbackEngine: initialGate.fallbackEngine,
          initialFallbackFrom: initialGate.fallbackFrom,
        })
      : null;

    const startedSummary = withImmediateTransaction(db, () => {
      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return null;
      }
      const state = initialScheduler?.getState();
      return updateJobRow(jobId, {
        status: 'running',
        stage: 'ocr',
        ...(state
          ? {
              ocrEngine: state.activeEngine,
              ocrFallbackFrom: state.fallbackFrom,
            }
          : {}),
        totalPages: targetPages.length,
        processedPages: completedOcrPages.size,
        ocrPendingPages: Math.max(
          0,
          targetPages.length - completedOcrPages.size,
        ),
        progressPercent: computeParseProgress(
          completedOcrPages.size,
          Math.max(1, targetPages.length),
        ),
        startedAt: initialRow.started_at ?? nowIso,
      });
    });

    if (!startedSummary || !isCurrentAttempt(task)) {
      return;
    }
    sseHub.publish(startedSummary);

    let activeScheduler: OcrTaskScheduler | null = initialScheduler;
    const pendingTargetPages = targetPages.filter(
      (page) => !completedOcrPages.has(page),
    );
    const visionConcurrency = initialGate.allowed
      ? getVisionConcurrency(initialGate.effectiveEngine)
      : 1;

    if (
      initialGate.allowed &&
      initialGate.effectiveEngine === 'vision' &&
      visionConcurrency > 1
    ) {
      await runBoundedConcurrentOcrPages({
        items: pendingTargetPages,
        concurrency: visionConcurrency,
        getMaxConcurrency: () => {
          const st = activeScheduler?.getState();
          if (
            st &&
            (st.circuitBroken ||
              st.activeEngine !== 'vision' ||
              st.consecutivePrimaryFailures > 0)
          ) {
            return 1;
          }
          return visionConcurrency;
        },
        parentSignal: controller.signal,
        runItem: async (physicalPage, workerSignal) => {
          if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
            return;
          }
          if (completedOcrPages.has(physicalPage)) {
            return;
          }

          if (hooks?.onBeforePage) {
            await hooks.onBeforePage({
              bookId,
              jobId,
              physicalPage,
              attempt,
              signal: workerSignal,
            });
          }

          if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
            return;
          }

          const gate = resolveOcrAvailabilityForBook(
            bookId,
            initialRow.ocr_engine_override,
          );
          if (!gate.allowed) {
            throw new OcrEngineError({
              category: 'task_failed',
              code: 'FORBIDDEN',
              retryable: false,
              message: `OCR job aborted because OCR is unavailable (${gate.reason}).`,
            });
          }

          if (!activeScheduler) {
            activeScheduler = createOcrTaskScheduler({
              primaryEngine: gate.effectiveEngine,
              fallbackEngine: gate.fallbackEngine,
              initialFallbackFrom: gate.fallbackFrom,
            });
          }

          const printedPage = readStoredPrintedPage(bookId, physicalPage);
          const committed = await runOcrForSinglePage({
            task,
            bookId,
            jobId,
            physicalPage,
            printedPage,
            scheduler: activeScheduler,
            signal: workerSignal,
            processedPages: completedOcrPages.size,
            totalPages: targetPages.length,
            progressPercent: computeParseProgress(
              completedOcrPages.size,
              Math.max(1, targetPages.length),
            ),
          });

          if (!committed || !isCurrentAttempt(task)) {
            return;
          }

          completedOcrPages.add(physicalPage);
          const processedCount = completedOcrPages.size;
          const state = activeScheduler.getState();

          updateAndPublishJob(jobId, {
            stage: 'ocr',
            ocrEngine: state.activeEngine,
            ocrFallbackFrom: state.fallbackFrom,
            processedPages: processedCount,
            totalPages: targetPages.length,
            ocrPendingPages: Math.max(0, targetPages.length - processedCount),
            progressPercent: computeParseProgress(
              processedCount,
              Math.max(1, targetPages.length),
            ),
          });

          hooks?.onPageParsed?.({ bookId, jobId, physicalPage });
        },
      });
    } else {
      let targetIdx = 0;
      while (targetIdx < pendingTargetPages.length) {
        if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
          return;
        }

        const gate = resolveOcrAvailabilityForBook(
          bookId,
          initialRow.ocr_engine_override,
        );
        if (!gate.allowed) {
          throw new OcrEngineError({
            category: 'task_failed',
            code: 'FORBIDDEN',
            retryable: false,
            message: `OCR job aborted because OCR is unavailable (${gate.reason}).`,
          });
        }

        if (!activeScheduler) {
          activeScheduler = createOcrTaskScheduler({
            primaryEngine: gate.effectiveEngine,
            fallbackEngine: gate.fallbackEngine,
            initialFallbackFrom: gate.fallbackFrom,
          });
        }

        const batchSize = getEngineBatchSize(
          activeScheduler.getState().activeEngine,
        );
        const chunkPages = pendingTargetPages.slice(
          targetIdx,
          targetIdx + batchSize,
        );
        targetIdx += chunkPages.length;

        for (const physicalPage of chunkPages) {
          if (hooks?.onBeforePage) {
            await hooks.onBeforePage({
              bookId,
              jobId,
              physicalPage,
              attempt,
              signal: controller.signal,
            });
          }
          if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
            return;
          }
        }

        if (chunkPages.length === 1 && batchSize === 1) {
          const physicalPage = chunkPages[0]!;
          const printedPage = readStoredPrintedPage(bookId, physicalPage);
          const committed = await runOcrForSinglePage({
            task,
            bookId,
            jobId,
            physicalPage,
            printedPage,
            scheduler: activeScheduler,
            processedPages: completedOcrPages.size,
            totalPages: targetPages.length,
            progressPercent: computeParseProgress(
              completedOcrPages.size,
              Math.max(1, targetPages.length),
            ),
          });
          if (!committed || !isCurrentAttempt(task)) {
            return;
          }
          completedOcrPages.add(physicalPage);
          hooks?.onPageParsed?.({ bookId, jobId, physicalPage });
        } else {
          const committedPages = await runOcrForBatch({
            task,
            bookId,
            jobId,
            pages: chunkPages.map((physicalPage) => ({
              physicalPage,
              printedPage: readStoredPrintedPage(bookId, physicalPage),
            })),
            scheduler: activeScheduler,
            processedPages: completedOcrPages.size,
            totalPages: targetPages.length,
            progressPercent: computeParseProgress(
              completedOcrPages.size,
              Math.max(1, targetPages.length),
            ),
          });
          if (!isCurrentAttempt(task)) {
            return;
          }
          for (const physicalPage of committedPages) {
            completedOcrPages.add(physicalPage);
            hooks?.onPageParsed?.({ bookId, jobId, physicalPage });
          }
        }

        const processedCount = completedOcrPages.size;
        const state = activeScheduler.getState();

        updateAndPublishJob(jobId, {
          stage: 'ocr',
          ocrEngine: state.activeEngine,
          ocrFallbackFrom: state.fallbackFrom,
          processedPages: processedCount,
          totalPages: targetPages.length,
          progressPercent: computeParseProgress(
            processedCount,
            Math.max(1, targetPages.length),
          ),
        });
      }
    }

    if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
      return;
    }

    const finishedAt = clock.toIsoString();
    const succeededSummary = withImmediateTransaction(db, () => {
      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return null;
      }
      const pages = loadChapterPages(db, bookId);
      const emptyNative = !pages.some(
        (page) => page.layerType === 'native' && page.canonicalText.trim(),
      );
      if (
        emptyNative ||
        db
          .prepare("SELECT 1 FROM books WHERE id=? AND source_language='other'")
          .get(bookId)
      ) {
        db.prepare(
          'UPDATE books SET source_language=?, updated_at=? WHERE id=?',
        ).run(detectBookSourceLanguage(pages), finishedAt, bookId);
      }
      if (emptyNative) {
        const eligible = db
          .prepare(
            `SELECT title FROM books WHERE id=?
          AND EXISTS (SELECT 1 FROM book_chapters WHERE book_id=books.id)
          AND NOT EXISTS (SELECT 1 FROM book_chapters WHERE book_id=books.id AND source!='fallback')
          AND NOT EXISTS (SELECT 1 FROM learning_events WHERE book_id=books.id)
          AND NOT EXISTS (SELECT 1 FROM review_items WHERE book_id=books.id)
          AND NOT EXISTS (SELECT 1 FROM notes WHERE book_id=books.id AND chapter_id IS NOT NULL)`,
          )
          .get(bookId);
        if (eligible) {
          const chapters = detectTextChapters(pages, String(eligible.title));
          if (chapters[0]?.source === 'heuristic') {
            const fields = classifyChaptersByRules(chapters, pages);
            const chapterCount = replaceChapters(
              bookId,
              chapters,
              fields,
              finishedAt,
            );
            db.prepare(
              `UPDATE parse_checkpoints SET payload_json=?,updated_at=? WHERE book_id=? AND stage='chapterize' AND item_key='chapters'`,
            ).run(
              JSON.stringify({
                chapterCount,
                sectionClassification: {
                  status: 'skipped',
                  reason: 'ocr_rebuild',
                },
              }),
              finishedAt,
              bookId,
            );
          }
        }
      }
      return updateJobRow(jobId, {
        status: 'succeeded',
        stage: 'parse',
        processedPages: targetPages.length,
        totalPages: targetPages.length,
        progressPercent: 100,
        errorCode: null,
        errorMessage: null,
        finishedAt,
      });
    });

    if (succeededSummary) {
      try {
        hooks?.onOcrFinished?.({ bookId, layerType: 'ocr' });
      } catch {
        // Relocation hook errors must not suppress terminal SSE delivery.
      }
      sseHub.publish(succeededSummary);
    }
  }

  function replaceChapters(
    bookId: string,
    chapters: DetectedChapter[],
    fields: ReadonlyMap<number, SectionFields>,
    timestamp: string,
    replaceOptions?: { readonly forceReplace?: boolean },
  ) {
    // A chapter delete cascades even when the replacement has the same ID.
    if (!replaceOptions?.forceReplace) {
      const retained = db
        .prepare(
          `SELECT count(*) AS total FROM book_chapters WHERE book_id=:bookId
       HAVING count(*)>0 AND (
         EXISTS (SELECT 1 FROM chapter_prep_states WHERE book_id=:bookId AND status NOT IN ('needs_ocr','not_started'))
         OR EXISTS (SELECT 1 FROM reading_units WHERE book_id=:bookId)
         OR EXISTS (SELECT 1 FROM knowledge_objects WHERE book_id=:bookId)
         OR EXISTS (SELECT 1 FROM argument_clusters WHERE book_id=:bookId)
         OR EXISTS (SELECT 1 FROM questions WHERE book_id=:bookId)
         OR EXISTS (SELECT 1 FROM learning_sessions WHERE book_id=:bookId)
         OR EXISTS (SELECT 1 FROM learning_events WHERE book_id=:bookId)
         OR EXISTS (SELECT 1 FROM chat_threads WHERE book_id=:bookId AND chapter_id IS NOT NULL)
       )`,
        )
        .get({ bookId });
      if (retained) return Number(retained.total);
    }
    if (
      db
        .prepare('SELECT 1 FROM chapter_prep_states WHERE book_id=?')
        .get(bookId)
    ) {
      db.prepare(
        "UPDATE books SET prep_status='not_started',prep_denominator_locked=0,active_l2_denominator=0 WHERE id=?",
      ).run(bookId);
      db.prepare(
        "DELETE FROM parse_checkpoints WHERE book_id=? AND stage IN ('prep','qc')",
      ).run(bookId);
    }
    const { fileHash } = bookService.getBook(bookId);
    // Capture both references immediately before replacement, including edits made while parsing.
    const progress = db
      .prepare(
        `SELECT p.current_chapter_id AS currentId,
        p.current_physical_page AS currentPage,
        json_extract(p.pause_point_json,'$.chapterId') AS pauseId,
        COALESCE(json_extract(p.pause_point_json,'$.physicalPage'),paused.start_physical_page) AS pausePage
      FROM reading_progress p
      LEFT JOIN book_chapters c ON c.id=p.current_chapter_id AND c.book_id=p.book_id
      LEFT JOIN book_chapters paused ON paused.id=json_extract(p.pause_point_json,'$.chapterId') AND paused.book_id=p.book_id
      WHERE p.book_id=?`,
      )
      .get(bookId);
    const chapterNotes = db
      .prepare(
        `SELECT n.id, n.chapter_id, COALESCE(n.physical_page, c.start_physical_page) AS page FROM notes n JOIN book_chapters c ON c.id=n.chapter_id WHERE n.book_id=?`,
      )
      .all(bookId) as Array<{ id: string; chapter_id: string; page: number }>;
    const chapterThreads = db
      .prepare(
        'SELECT t.id, c.start_physical_page AS page FROM chat_threads t JOIN book_chapters c ON c.id=t.chapter_id WHERE t.book_id=? AND t.chapter_id IS NOT NULL',
      )
      .all(bookId) as Array<{ id: string; page: number }>;
    const oldChapterPages = db
      .prepare(
        'SELECT id,start_physical_page AS page FROM book_chapters WHERE book_id=?',
      )
      .all(bookId) as Array<{ id: string; page: number }>;
    const chapterSyntheses = db
      .prepare(
        'SELECT s.id,c.start_physical_page AS page FROM book_syntheses s JOIN book_chapters c ON c.id=s.part_chapter_id AND c.book_id=s.book_id WHERE s.book_id=? AND s.part_chapter_id IS NOT NULL',
      )
      .all(bookId) as Array<{ id: string; page: number }>;
    const quizSessions = db
      .prepare(
        'SELECT id,allowed_chapter_ids_json FROM quiz_sessions WHERE book_id=?',
      )
      .all(bookId) as Array<{
      id: string;
      allowed_chapter_ids_json: string;
    }>;
    db.prepare('DELETE FROM book_chapters WHERE book_id=?').run(bookId);
    const insert = db.prepare(`INSERT INTO book_chapters (
      id, book_id, chapter_index, title, level, start_physical_page, end_physical_page,
      start_printed_page, end_printed_page, source, confidence, created_at,
      section_kind, kind_source, kind_confidence, kind_disagreement,
      prep_enabled, prep_start_physical_page, prep_end_physical_page
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const ids = new Set<string>();
    for (const chapter of chapters) {
      let id = computeDeterministicChapterId(
        fileHash,
        chapter.title,
        chapter.startPhysicalPage,
      );
      let suffix = chapter.chapterIndex;
      while (ids.has(id)) {
        id = computeDeterministicChapterId(
          fileHash,
          `${chapter.title}#${suffix++}`,
          chapter.startPhysicalPage,
        );
      }
      ids.add(id);
      const field = fields.get(chapter.chapterIndex) ?? {
        sectionKind: 'content',
        kindSource: 'rule',
        kindConfidence: 0.5,
        kindDisagreement: false,
        prepStartPhysicalPage: chapter.startPhysicalPage,
        prepEndPhysicalPage: chapter.endPhysicalPage,
      };
      insert.run(
        id,
        bookId,
        chapter.chapterIndex,
        chapter.title,
        chapter.level,
        chapter.startPhysicalPage,
        chapter.endPhysicalPage,
        chapter.startPrintedPage,
        chapter.endPrintedPage,
        chapter.source,
        chapter.confidence,
        timestamp,
        field.sectionKind,
        field.kindSource,
        field.kindConfidence,
        field.kindDisagreement ? 1 : 0,
        field.sectionKind === 'content' ? 1 : 0,
        field.prepStartPhysicalPage,
        field.prepEndPhysicalPage,
      );
    }
    const chapterAt = db.prepare(`SELECT id,title FROM book_chapters
      WHERE book_id=? AND start_physical_page<=? AND end_physical_page>=?
      ORDER BY (id=?) DESC,level DESC,chapter_index DESC LIMIT 1`);
    const updateNote = db.prepare('UPDATE notes SET chapter_id=? WHERE id=?');
    const updateSynthesisChapter = db.prepare(
      'UPDATE book_syntheses SET part_chapter_id=? WHERE id=?',
    );
    for (const synthesis of chapterSyntheses) {
      const chapter = chapterAt.get(
        bookId,
        synthesis.page,
        synthesis.page,
        null,
      );
      updateSynthesisChapter.run(chapter?.id ?? null, synthesis.id);
    }
    const oldChapterPageById = new Map(
      oldChapterPages.map(({ id, page }) => [id, page]),
    );
    const updateQuizSession = db.prepare(
      'UPDATE quiz_sessions SET allowed_chapter_ids_json=?,updated_at=? WHERE id=?',
    );
    for (const session of quizSessions) {
      let allowedIds: unknown;
      try {
        allowedIds = JSON.parse(session.allowed_chapter_ids_json);
      } catch {
        allowedIds = [];
      }
      const nextIds = Array.isArray(allowedIds)
        ? allowedIds.flatMap((chapterId) => {
            if (typeof chapterId !== 'string') return [];
            const page = oldChapterPageById.get(chapterId);
            if (page === undefined) return [];
            const chapter = chapterAt.get(bookId, page, page, chapterId);
            return typeof chapter?.id === 'string' ? [chapter.id] : [];
          })
        : [];
      const uniqueIds = [...new Set(nextIds)];
      if (JSON.stringify(uniqueIds) !== JSON.stringify(allowedIds)) {
        updateQuizSession.run(JSON.stringify(uniqueIds), timestamp, session.id);
      }
    }
    for (const note of chapterNotes) {
      const chapter = chapterAt.get(
        bookId,
        note.page,
        note.page,
        note.chapter_id,
      );
      if (typeof chapter?.id === 'string') updateNote.run(chapter.id, note.id);
    }
    for (const thread of chapterThreads) {
      const chapter = chapterAt.get(bookId, thread.page, thread.page, null);
      if (typeof chapter?.id === 'string') {
        db.prepare('UPDATE chat_threads SET chapter_id=? WHERE id=?').run(
          chapter.id,
          thread.id,
        );
      }
    }
    if (hasTable('book_chunks')) {
      db.prepare(
        `UPDATE book_chunks
         SET chapter_id = (
           SELECT c.id FROM book_chapters c
           WHERE c.book_id = book_chunks.book_id
             AND c.start_physical_page <= book_chunks.physical_page
             AND c.end_physical_page >= book_chunks.physical_page
           ORDER BY c.level DESC, c.chapter_index DESC
           LIMIT 1
         )
         WHERE book_id = ?`,
      ).run(bookId);
    }
    if (!progress) return chapters.length;
    const { currentPage, currentId, pausePage, pauseId } = progress;
    if (currentId && typeof currentPage === 'number') {
      const current = chapterAt.get(
        bookId,
        currentPage,
        currentPage,
        currentId,
      );
      db.prepare(
        'UPDATE reading_progress SET current_chapter_id=? WHERE book_id=?',
      ).run(current?.id ?? null, bookId);
    }
    if (pauseId && typeof pausePage === 'number') {
      const paused = chapterAt.get(bookId, pausePage, pausePage, pauseId);
      db.prepare(
        `UPDATE reading_progress SET pause_point_json=json_set(pause_point_json,
        '$.chapterId',?, '$.chapterTitle',?) WHERE book_id=?`,
      ).run(paused?.id ?? null, paused?.title ?? null, bookId);
    }
    return chapters.length;
  }

  function pruneStaleChapterStates(
    bookId: string,
    timestamp: string,
    excludedChapterIds: ReadonlySet<string> = new Set<string>(),
  ) {
    const row = db
      .prepare(
        'SELECT chapter_states_json FROM reading_progress WHERE book_id=?',
      )
      .get(bookId) as { chapter_states_json: string } | undefined;
    if (!row) return;
    let states: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.chapter_states_json) as unknown;
      states =
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
    } catch {
      states = {};
    }
    const chapterIds = new Set(
      (
        db
          .prepare('SELECT id FROM book_chapters WHERE book_id=?')
          .all(bookId) as Array<{ id: string }>
      ).map(({ id }) => id),
    );
    const retained = Object.fromEntries(
      Object.entries(states).filter(
        ([chapterId]) =>
          chapterIds.has(chapterId) && !excludedChapterIds.has(chapterId),
      ),
    );
    db.prepare(
      'UPDATE reading_progress SET chapter_states_json=?,updated_at=? WHERE book_id=?',
    ).run(JSON.stringify(retained), timestamp, bookId);
  }

  async function resolveChaptersForBook(params: {
    readonly doc: PDFDocumentProxy;
    readonly pages: readonly ChapterPage[];
    readonly bookId: string;
    readonly bookTitle: string;
    readonly granularity?: ChapterGranularity;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly chapters: DetectedChapter[];
    readonly method: ChapterDetectionMethod;
    readonly aiRecognition:
      | { readonly status: 'applied'; readonly droppedCount: number }
      | { readonly status: 'fallback' | 'skipped'; readonly reason: string };
  }> {
    const granularity = params.granularity ?? 'auto';
    const report = await detectBookChaptersDetailed({
      doc: params.doc,
      pages: params.pages,
      bookTitle: params.bookTitle,
      granularity,
    });
    if (!needsAiChapterRecognition(report, params.pages)) {
      return {
        chapters: report.chapters,
        method: report.method,
        aiRecognition: {
          status: 'skipped',
          reason: `deterministic_${report.method}_sufficient`,
        },
      };
    }

    const aiResult = await recognizeBookChaptersWithAi({
      db,
      gateway: options.gateway,
      appRoot: options.appRoot,
      promptsDir: options.promptsDir,
      bookId: params.bookId,
      bookTitle: params.bookTitle,
      pages: params.pages,
      deterministicReport: report,
      signal: params.signal,
    });
    if (aiResult.status === 'applied') {
      return {
        chapters: aiResult.chapters,
        method: 'ai',
        aiRecognition: {
          status: 'applied',
          droppedCount: aiResult.droppedCount,
        },
      };
    }
    const chapters =
      granularity === 'auto' &&
      report.method === 'outline' &&
      isFragmentedUnhierarchicalOutline(report.chapters, params.pages.length)
        ? mergeFragmentedFlatChapters(report.chapters, params.pages.length)
        : report.chapters;
    return {
      chapters,
      method: report.method,
      aiRecognition: {
        status: aiResult.status,
        reason: aiResult.reason,
      },
    };
  }

  function inspectRedetectPreconditions(
    bookId: string,
    options: { clearExistingPrep: boolean; clearLearningHistory: boolean },
  ): {
    readonly title: string;
    readonly hasPrepArtifacts: boolean;
    readonly hasRealLearningHistory: boolean;
  } {
    const bookRow = db
      .prepare(
        'SELECT title, import_status, prep_status FROM books WHERE id = ? AND deleted_at IS NULL',
      )
      .get(bookId) as
      | {
          readonly title: string;
          readonly import_status: string;
          readonly prep_status: string;
        }
      | undefined;
    if (!bookRow) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Book not found: ${bookId}`,
      });
    }
    if (bookRow.import_status !== 'readable') {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        reason: 'book_not_readable',
        message: '请等待书籍解析完成后再重新识别章节。',
      });
    }
    const hasPages = db
      .prepare('SELECT 1 FROM book_pages WHERE book_id = ? LIMIT 1')
      .get(bookId);
    if (!hasPages) {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        reason: 'pages_not_extracted',
        message: '本书尚未完成页面提取，请等待解析完成后再试。',
      });
    }

    const activeJob = db
      .prepare(
        `SELECT job_type FROM async_jobs
         WHERE book_id = ? AND status IN ('queued', 'running', 'retrying')
         LIMIT 1`,
      )
      .get(bookId);
    if (activeJob) {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        reason: 'active_job',
        message:
          '当前书籍正在执行解析或备课任务，请先等待完成或取消后再重新识别章节。',
      });
    }

    const maintenance = getChapterMaintenanceSummary(db, bookId);
    if (maintenance.hasRealLearningHistory && !options.clearLearningHistory) {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        reason: 'needs_clear_learning_history',
        message:
          '本书已有真实学习记录，请确认清空学习记录、复习进度与旧备课后再重新识别章节。',
      });
    }
    if (maintenance.hasExistingPrep && !options.clearExistingPrep) {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        reason: 'needs_clear_prep',
        message: '本书已有备课数据，请确认清理旧备课后再重新识别章节。',
      });
    }

    return {
      title: bookRow.title,
      hasPrepArtifacts: maintenance.hasExistingPrep,
      hasRealLearningHistory: maintenance.hasRealLearningHistory,
    };
  }

  async function redetectBookChapters(
    bookId: string,
    redetectOptions?: {
      readonly clearExistingPrep?: boolean;
      readonly clearLearningHistory?: boolean;
      readonly granularity?: SharedChapterGranularity;
      readonly signal?: AbortSignal;
    },
  ): Promise<RedetectChaptersResponse> {
    const clearExistingPrep = redetectOptions?.clearExistingPrep === true;
    const clearLearningHistory = redetectOptions?.clearLearningHistory === true;
    const granularity = redetectOptions?.granularity ?? 'auto';
    if (activeRedetects.has(bookId)) {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        reason: 'chapter_operation_in_progress',
        message: '本书正在重新识别章节，请稍候。',
      });
    }

    const preconditions = { clearExistingPrep, clearLearningHistory };
    const initial = inspectRedetectPreconditions(bookId, preconditions);

    const controller = new AbortController();
    const externalSignal = redetectOptions?.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    activeRedetects.set(bookId, { controller, settled });

    let opened: Awaited<ReturnType<typeof openPdfDocument>> | null = null;
    try {
      const storedPages = loadChapterPages(db, bookId);
      const book = bookService.getBook(bookId);
      let resolved: Awaited<ReturnType<typeof resolveChaptersForBook>>;
      if (book.fileFormat === 'epub') {
        const epub = parseEpubBuffer(
          bookService.readActiveBookPdfBytes(bookId),
          { granularity },
        );
        const fragmentedOutline =
          granularity === 'auto' &&
          epub.chapterSource === 'outline' &&
          isFragmentedUnhierarchicalOutline(epub.chapters, epub.pages.length);
        if (fragmentedOutline) {
          const aiResult = await recognizeBookChaptersWithAi({
            db,
            gateway: options.gateway,
            appRoot: options.appRoot,
            promptsDir: options.promptsDir,
            bookId,
            bookTitle: initial.title || epub.metadata.title || '正文',
            pages: epub.pages,
            deterministicReport: {
              chapters: [...epub.chapters],
              method: 'outline',
              outlineRejectedAsJunk: false,
              tocPages: [],
              tocVerifiedCount: 0,
            },
            signal: controller.signal,
          });
          resolved = {
            chapters:
              aiResult.status === 'applied'
                ? aiResult.chapters
                : mergeFragmentedFlatChapters(epub.chapters, epub.pages.length),
            method: aiResult.status === 'applied' ? 'ai' : 'outline',
            aiRecognition:
              aiResult.status === 'applied'
                ? { status: 'applied', droppedCount: aiResult.droppedCount }
                : { status: aiResult.status, reason: aiResult.reason },
          };
        } else {
          resolved = {
            chapters: [...epub.chapters],
            method:
              epub.chapterSource === 'outline' ? 'outline' : epub.chapterSource,
            aiRecognition: { status: 'skipped', reason: 'epub_toc_applied' },
          };
        }
      } else {
        const pdfBytes = bookService.readActiveBookPdfBytes(bookId);
        opened = await openPdfDocument(pdfBytes, {
          pdfjsAssetsDir: options.pdfjsAssetsDir,
        });
        resolved = await resolveChaptersForBook({
          doc: opened.doc,
          pages: storedPages,
          bookId,
          bookTitle: initial.title,
          granularity,
          signal: controller.signal,
        });
      }

      const ruleFields = classifyChaptersByRules(
        resolved.chapters,
        storedPages,
      );
      const review = await reviewBookSections({
        db,
        gateway: options.gateway,
        appRoot: options.appRoot,
        promptsDir: options.promptsDir,
        bookId,
        bookTitle: initial.title,
        chapters: resolved.chapters,
        pages: storedPages,
        ruleFields,
        signal: controller.signal,
      });
      const sectionFields =
        review.status === 'applied'
          ? applyAiSectionKinds(ruleFields, review.sections)
          : ruleFields;
      const sectionClassification =
        review.status === 'applied'
          ? review.partialFailureReason
            ? {
                status: 'applied',
                partialFallbackReason: review.partialFailureReason,
              }
            : { status: 'applied' }
          : { status: review.status, reason: review.reason };

      if (controller.signal.aborted || shuttingDown) {
        throw new LibraryServiceError({
          statusCode: 409,
          code: 'TASK_FAILED',
          message: '章节重新识别已取消。',
          retryable: true,
        });
      }

      const timestamp = clock.toIsoString();
      const cleared = withImmediateTransaction(db, () => {
        const verified = inspectRedetectPreconditions(bookId, preconditions);
        if (verified.hasPrepArtifacts || verified.hasRealLearningHistory) {
          if (verified.hasRealLearningHistory && clearLearningHistory) {
            const takeaways = readBookTakeaways(db, bookId).items.filter(
              (takeaway) => !takeaway.id.startsWith('insight:'),
            );
            const insertTakeaway = db.prepare(
              "INSERT OR IGNORE INTO notes (id, book_id, type, body, anchor_kind, anchor_status, created_at, updated_at) VALUES (?, ?, 'insight', ?, 'book', 'anchored', ?, ?)",
            );
            for (const takeaway of takeaways) {
              if (
                takeaway.kind === 'synthesis' &&
                takeaway.source.noteId &&
                db
                  .prepare(
                    "SELECT 1 FROM book_syntheses WHERE book_id=? AND saved_note_id=? AND status='completed' LIMIT 1",
                  )
                  .get(bookId, takeaway.source.noteId)
              ) {
                continue;
              }
              insertTakeaway.run(
                'redetect-takeaway-' + takeaway.id,
                bookId,
                takeaway.title + '\n\n' + takeaway.body,
                timestamp,
                timestamp,
              );
            }
          }
          clearPrepHistory(db, bookId);
          db.prepare(
            "DELETE FROM async_jobs WHERE book_id = ? AND job_type IN ('prep', 'qc')",
          ).run(bookId);
          db.prepare(
            "UPDATE books SET prep_status = 'not_started', prep_denominator_locked = 0, active_l2_denominator = 0, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
          ).run(timestamp, bookId);
        }
        if (verified.hasRealLearningHistory && clearLearningHistory) {
          db.prepare('DELETE FROM learning_sessions WHERE book_id=?').run(
            bookId,
          );
          db.prepare(
            `UPDATE reading_progress SET chapter_states_json='{}', updated_at=? WHERE book_id=?`,
          ).run(timestamp, bookId);
        } else {
          db.prepare(
            "DELETE FROM learning_events WHERE book_id=? AND answer_mode='skipped'",
          ).run(bookId);
          db.prepare('DELETE FROM learning_sessions WHERE book_id=?').run(
            bookId,
          );
        }

        const chapterCount = replaceChapters(
          bookId,
          resolved.chapters,
          sectionFields,
          timestamp,
          { forceReplace: true },
        );
        if (!verified.hasRealLearningHistory || !clearLearningHistory) {
          pruneStaleChapterStates(bookId, timestamp);
        }

        db.prepare(
          `UPDATE parse_checkpoints
           SET payload_json = ?, updated_at = ?
           WHERE book_id = ? AND stage = 'chapterize' AND item_key = 'chapters'`,
        ).run(
          JSON.stringify({
            chapterCount,
            detectionMethod: resolved.method,
            aiRecognition: resolved.aiRecognition,
            sectionClassification,
          }),
          timestamp,
          bookId,
        );
        db.prepare(
          'UPDATE books SET updated_at = ? WHERE id = ? AND deleted_at IS NULL',
        ).run(timestamp, bookId);

        return {
          hasPrepArtifacts: verified.hasPrepArtifacts,
          clearedLearningHistory:
            clearLearningHistory && verified.hasRealLearningHistory,
        };
      });

      return {
        bookId,
        chapters: bookService.getBookChapters(bookId),
        detectionMethod: resolved.method,
        clearedExistingPrep: cleared.hasPrepArtifacts,
        clearedLearningHistory: cleared.clearedLearningHistory,
        aiReviewStatus: review.status,
      };
    } finally {
      activeRedetects.delete(bookId);
      resolveSettled();
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (opened !== null) {
        try {
          await opened.destroy();
        } catch {
          // Ignore destroy errors during teardown.
        }
      }
    }
  }

  function inspectMergePreconditions(bookId: string): void {
    const bookRow = db
      .prepare(
        'SELECT import_status FROM books WHERE id=? AND deleted_at IS NULL',
      )
      .get(bookId) as { readonly import_status: string } | undefined;
    if (!bookRow) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Book not found: ' + bookId,
      });
    }
    if (bookRow.import_status !== 'readable') {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        reason: 'book_not_readable',
        message: '请等待书籍解析完成后再合并章节。',
      });
    }
    const activeJob = db
      .prepare(
        "SELECT 1 FROM async_jobs WHERE book_id=? AND status IN ('queued','running','retrying') LIMIT 1",
      )
      .get(bookId);
    if (activeJob) {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        reason: 'active_job',
        message: '当前书籍正在执行解析或备课任务，请先等待完成后再合并章节。',
      });
    }
  }

  async function mergeBookChapters(
    bookId: string,
    mergeOptions: MergeChaptersRequest,
  ): Promise<MergeChaptersResponse> {
    if (activeRedetects.has(bookId)) {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        reason: 'chapter_operation_in_progress',
        message: '本书正在进行章节维护操作，请稍候。',
      });
    }

    inspectMergePreconditions(bookId);

    const controller = new AbortController();
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    activeRedetects.set(bookId, { controller, settled });

    try {
      const result = withImmediateTransaction(db, () => {
        inspectMergePreconditions(bookId);
        const chapterIds = mergeOptions.chapterIds;
        const title =
          mergeOptions.title === undefined
            ? undefined
            : mergeOptions.title.trim();
        const clearExistingPrep = mergeOptions.clearExistingPrep === true;
        const clearLearningHistory = mergeOptions.clearLearningHistory === true;
        if (
          !Array.isArray(chapterIds) ||
          chapterIds.length < 2 ||
          chapterIds.some(
            (id) => typeof id !== 'string' || id.trim().length === 0,
          )
        ) {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message:
              'Field "chapterIds" must contain at least two chapter IDs.',
          });
        }
        const distinctIds = [...new Set(chapterIds)];
        if (distinctIds.length !== chapterIds.length) {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'Field "chapterIds" must contain distinct chapter IDs.',
          });
        }

        type MergeChapterRow = {
          readonly id: string;
          readonly chapter_index: number;
          readonly title: string;
          readonly level: number;
          readonly start_physical_page: number;
          readonly end_physical_page: number;
          readonly start_printed_page: string;
          readonly end_printed_page: string;
          readonly source: 'outline' | 'heuristic' | 'fallback';
          readonly confidence: number;
          readonly created_at: string;
          readonly section_kind:
            'content' | 'front_matter' | 'back_matter' | 'toc';
          readonly kind_source: 'rule' | 'ai' | 'user';
          readonly kind_confidence: number;
          readonly kind_disagreement: number;
          readonly prep_enabled: number;
          readonly prep_start_physical_page: number | null;
          readonly prep_end_physical_page: number | null;
        };
        const selected = db
          .prepare(
            `SELECT id,chapter_index,title,level,start_physical_page,end_physical_page,
                    start_printed_page,end_printed_page,source,confidence,created_at,
                    section_kind,kind_source,kind_confidence,kind_disagreement,
                    prep_enabled,prep_start_physical_page,prep_end_physical_page
             FROM book_chapters WHERE book_id=? AND id IN (${distinctIds
               .map(() => '?')
               .join(',')}) ORDER BY chapter_index`,
          )
          .all(bookId, ...distinctIds) as unknown as MergeChapterRow[];
        if (selected.length !== distinctIds.length) {
          throw new LibraryServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'All chapter IDs must belong to this book.',
          });
        }
        for (let index = 1; index < selected.length; index += 1) {
          if (
            selected[index]!.chapter_index !==
            selected[index - 1]!.chapter_index + 1
          ) {
            throw new LibraryServiceError({
              statusCode: 400,
              code: 'VALIDATION_ERROR',
              message: '只能合并目录中严格连续相邻的章节。',
            });
          }
        }

        const selectedChapterIds = selected.map((chapter) => chapter.id);
        const hasPrep = (chapterId: string): boolean =>
          chapterHasPrep(db, bookId, chapterId);
        const hasLearningHistory = (chapterId: string): boolean =>
          chapterHasRealLearningHistory(db, chapterId);
        const hasPrepArtifacts = selectedChapterIds.some(hasPrep);
        const hasRealLearningHistory =
          selectedChapterIds.some(hasLearningHistory);
        if (hasRealLearningHistory && !clearLearningHistory) {
          throw new LibraryServiceError({
            statusCode: 409,
            code: 'SUBMISSION_CONFLICT',
            reason: 'needs_clear_learning_history',
            message:
              '所选章节已有真实学习记录，请确认清空所选章节的学习记录与复习进度后再合并。',
          });
        }
        if (hasPrepArtifacts && !clearExistingPrep) {
          throw new LibraryServiceError({
            statusCode: 409,
            code: 'SUBMISSION_CONFLICT',
            reason: 'needs_clear_prep',
            message: '所选章节已有备课数据，请确认清理所选章节旧备课后再合并。',
          });
        }

        const timestamp = clock.toIsoString();
        // clearPrepHistory is scoped by chapter ID. Calling it for every
        // selected chapter also removes skipped events and empty sessions,
        // which are intentionally non-blocking.
        for (const chapter of selected) {
          clearPrepHistory(
            db,
            bookId,
            {
              id: chapter.id,
              bookId,
              chapterIndex: chapter.chapter_index,
              title: chapter.title,
              level: chapter.level,
              startPhysicalPage: chapter.start_physical_page,
              endPhysicalPage: chapter.end_physical_page,
              startPrintedPage: chapter.start_printed_page,
              endPrintedPage: chapter.end_printed_page,
              source: chapter.source,
              confidence: chapter.confidence,
              createdAt: chapter.created_at,
              sectionKind: chapter.section_kind,
              kindSource: chapter.kind_source,
              kindConfidence: chapter.kind_confidence,
              kindDisagreement: chapter.kind_disagreement !== 0,
              prepEnabled: chapter.prep_enabled !== 0,
              prepStartPhysicalPage: chapter.prep_start_physical_page,
              prepEndPhysicalPage: chapter.prep_end_physical_page,
            },
            timestamp,
            { isolateDependents: true },
          );
        }

        const survivor = selected[0]!;
        const droppedIds = selected.slice(1).map((chapter) => chapter.id);
        const mergedTitle = title && title.length > 0 ? title : survivor.title;
        const mergedEnd = selected.at(-1)!;
        let reboundNotesCount = 0;
        if (droppedIds.length > 0) {
          db.prepare(
            'UPDATE reading_progress SET pause_point_json=json_set(' +
              "pause_point_json,'$.chapterId',?,'$.chapterTitle',?),updated_at=? " +
              "WHERE book_id=? AND json_extract(pause_point_json,'$.chapterId') IN (" +
              droppedIds.map(() => '?').join(',') +
              ')',
          ).run(survivor.id, mergedTitle, timestamp, bookId, ...droppedIds);
        }
        if (droppedIds.length > 0) {
          const noteResult = db
            .prepare(
              `UPDATE notes SET chapter_id=?,updated_at=?
               WHERE book_id=? AND chapter_id IN (${droppedIds.map(() => '?').join(',')})`,
            )
            .run(survivor.id, timestamp, bookId, ...droppedIds);
          reboundNotesCount = Number(noteResult.changes);
          db.prepare(
            `UPDATE reading_progress SET current_chapter_id=?,updated_at=?
             WHERE book_id=? AND current_chapter_id IN (${droppedIds.map(() => '?').join(',')})`,
          ).run(survivor.id, timestamp, bookId, ...droppedIds);
          db.prepare(
            `UPDATE book_chunks SET chapter_id=? WHERE book_id=? AND chapter_id IN (${droppedIds.map(() => '?').join(',')})`,
          ).run(survivor.id, bookId, ...droppedIds);
          db.prepare(
            `UPDATE chat_threads SET chapter_id=? WHERE book_id=? AND chapter_id IN (${droppedIds.map(() => '?').join(',')})`,
          ).run(survivor.id, bookId, ...droppedIds);
          db.prepare(
            `UPDATE book_syntheses SET part_chapter_id=? WHERE book_id=? AND part_chapter_id IN (${droppedIds.map(() => '?').join(',')})`,
          ).run(survivor.id, bookId, ...droppedIds);
          const quizSessions = db
            .prepare(
              'SELECT id,allowed_chapter_ids_json FROM quiz_sessions WHERE book_id=?',
            )
            .all(bookId) as Array<{
            readonly id: string;
            readonly allowed_chapter_ids_json: string;
          }>;
          for (const session of quizSessions) {
            let ids: unknown;
            try {
              ids = JSON.parse(session.allowed_chapter_ids_json);
            } catch {
              continue;
            }
            if (!Array.isArray(ids)) continue;
            const next = ids.map((id) =>
              droppedIds.includes(String(id)) ? survivor.id : id,
            );
            if (JSON.stringify(next) !== JSON.stringify(ids)) {
              db.prepare(
                'UPDATE quiz_sessions SET allowed_chapter_ids_json=?,updated_at=? WHERE id=?',
              ).run(JSON.stringify([...new Set(next)]), timestamp, session.id);
            }
          }
        }

        pruneStaleChapterStates(bookId, timestamp, new Set(selectedChapterIds));

        const promoteOwnPageContainer =
          survivor.prep_start_physical_page === null &&
          survivor.prep_end_physical_page === null &&
          survivor.kind_source !== 'user';
        db.prepare(
          `UPDATE book_chapters SET title=?,start_physical_page=?,start_printed_page=?,
             end_physical_page=?,end_printed_page=?,
             section_kind=CASE WHEN ? THEN 'content' ELSE section_kind END,
             kind_source=CASE WHEN ? THEN 'rule' ELSE kind_source END,
             kind_disagreement=CASE WHEN ? THEN 0 ELSE kind_disagreement END,
             prep_enabled=CASE WHEN ? THEN 1 ELSE prep_enabled END
             WHERE id=? AND book_id=?`,
        ).run(
          mergedTitle,
          survivor.start_physical_page,
          survivor.start_printed_page,
          mergedEnd.end_physical_page,
          mergedEnd.end_printed_page,
          promoteOwnPageContainer ? 1 : 0,
          promoteOwnPageContainer ? 1 : 0,
          promoteOwnPageContainer ? 1 : 0,
          promoteOwnPageContainer ? 1 : 0,
          survivor.id,
          bookId,
        );
        if (droppedIds.length > 0) {
          db.prepare(
            `DELETE FROM book_chapters WHERE book_id=? AND id IN (${droppedIds.map(() => '?').join(',')})`,
          ).run(bookId, ...droppedIds);
        }

        const chapterRows = db
          .prepare(
            `SELECT id,chapter_index,level,start_physical_page,end_physical_page,source
             FROM book_chapters WHERE book_id=? ORDER BY chapter_index`,
          )
          .all(bookId) as Array<{
          readonly id: string;
          readonly chapter_index: number;
          readonly level: number;
          readonly start_physical_page: number;
          readonly end_physical_page: number;
          readonly source: 'outline' | 'heuristic' | 'fallback';
        }>;
        const temporary = 1_000_000;
        db.prepare(
          'UPDATE book_chapters SET chapter_index=chapter_index+? WHERE book_id=?',
        ).run(temporary, bookId);
        const updateIndex = db.prepare(
          'UPDATE book_chapters SET chapter_index=? WHERE id=? AND book_id=?',
        );
        for (const [index, chapter] of chapterRows.entries()) {
          updateIndex.run(index, chapter.id, bookId);
        }
        const pages = loadChapterPages(db, bookId);
        const ranges = computeChapterPrepRanges(
          chapterRows.map((chapter, index) => ({
            chapterIndex: index,
            level: chapter.id === survivor.id ? survivor.level : chapter.level,
            startPhysicalPage:
              chapter.id === survivor.id
                ? survivor.start_physical_page
                : chapter.start_physical_page,
            endPhysicalPage:
              chapter.id === survivor.id
                ? mergedEnd.end_physical_page
                : chapter.end_physical_page,
            source:
              chapter.id === survivor.id ? survivor.source : chapter.source,
          })),
          pages,
        );
        const updateRange = db.prepare(
          'UPDATE book_chapters SET prep_start_physical_page=?,prep_end_physical_page=? WHERE id=? AND book_id=?',
        );
        for (const [index, chapter] of chapterRows.entries()) {
          const range = ranges.get(index);
          if (range)
            updateRange.run(
              range.prepStartPhysicalPage,
              range.prepEndPhysicalPage,
              chapter.id,
              bookId,
            );
        }
        db.prepare(
          `UPDATE books SET prep_status=(
             SELECT CASE
               WHEN count(*)=0 THEN 'not_started'
               WHEN count(*)=count(*) FILTER (WHERE s.status='ready') THEN 'completed'
               WHEN count(*) FILTER (WHERE s.status IN ('ready','partial_available','needs_ocr'))>0 THEN 'partial'
               ELSE 'not_started' END
             FROM book_chapters ch LEFT JOIN chapter_prep_states s ON s.chapter_id=ch.id
             WHERE ch.book_id=? AND ch.prep_enabled=1 AND ch.section_kind='content'
               AND ch.prep_start_physical_page IS NOT NULL
               AND ch.prep_end_physical_page IS NOT NULL
           ),updated_at=? WHERE id=? AND deleted_at IS NULL`,
        ).run(bookId, timestamp, bookId);
        rebalanceBookQuota(db, bookId, timestamp);

        const chapters = bookService.getBookChapters(bookId);
        return {
          bookId,
          mergedChapter: chapters.find(
            (chapter) => chapter.id === survivor.id,
          )!,
          chapters,
          clearedExistingPrep: hasPrepArtifacts,
          clearedLearningHistory:
            clearLearningHistory && hasRealLearningHistory,
          reboundNotesCount,
        };
      });
      return result;
    } finally {
      activeRedetects.delete(bookId);
      resolveSettled();
    }
  }

  function inspectReclassifyPreconditions(bookId: string): {
    readonly title: string;
  } {
    const bookRow = db
      .prepare(
        'SELECT title, import_status FROM books WHERE id = ? AND deleted_at IS NULL',
      )
      .get(bookId) as
      | {
          readonly title: string;
          readonly import_status: string;
        }
      | undefined;
    if (!bookRow) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Book not found: ${bookId}`,
      });
    }
    if (bookRow.import_status !== 'readable') {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        message: '请等待书籍解析完成后再重归类章节。',
      });
    }
    const activePrepOrQc = db
      .prepare(
        `SELECT job_type FROM async_jobs
         WHERE book_id = ? AND job_type IN ('prep', 'qc') AND status IN ('queued', 'running', 'retrying')
         LIMIT 1`,
      )
      .get(bookId);
    if (activePrepOrQc) {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        message:
          '当前书籍正在执行备课或质检任务，请先等待完成或取消后再重归类章节。',
      });
    }
    return { title: bookRow.title };
  }

  async function reclassifyBookChapters(
    bookId: string,
    reclassifyOptions?: {
      readonly signal?: AbortSignal;
    },
  ): Promise<ReclassifyChaptersResponse> {
    if (activeRedetects.has(bookId)) {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        message: '本书正在重新识别或重归类章节，请稍候。',
      });
    }

    const initial = inspectReclassifyPreconditions(bookId);

    const controller = new AbortController();
    const externalSignal = reclassifyOptions?.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
      }
    }
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    activeRedetects.set(bookId, { controller, settled });

    try {
      const readChapterRows = () =>
        db
          .prepare(
            `SELECT id, chapter_index, title, level, start_physical_page, end_physical_page,
                    source, section_kind, kind_source,
                    prep_start_physical_page, prep_end_physical_page
             FROM book_chapters
             WHERE book_id = ?
             ORDER BY chapter_index ASC`,
          )
          .all(bookId) as Array<{
          readonly id: string;
          readonly chapter_index: number;
          readonly title: string;
          readonly level: number;
          readonly start_physical_page: number;
          readonly end_physical_page: number;
          readonly source: 'outline' | 'heuristic' | 'fallback';
          readonly section_kind: string;
          readonly kind_source: string;
          readonly prep_start_physical_page: number | null;
          readonly prep_end_physical_page: number | null;
        }>;

      const existingChapters = readChapterRows().map((row) => ({
        id: row.id,
        chapterIndex: row.chapter_index,
        title: row.title,
        level: row.level,
        startPhysicalPage: row.start_physical_page,
        endPhysicalPage: row.end_physical_page,
        source: row.source,
      }));
      const storedPages = loadChapterPages(db, bookId);
      const ruleFields = classifyChaptersByRules(existingChapters, storedPages);
      const review = await reviewBookSections({
        db,
        gateway: options.gateway,
        appRoot: options.appRoot,
        promptsDir: options.promptsDir,
        bookId,
        bookTitle: initial.title,
        chapters: existingChapters,
        pages: storedPages,
        ruleFields,
        signal: controller.signal,
      });
      const sectionFields =
        review.status === 'applied'
          ? applyAiSectionKinds(ruleFields, review.sections)
          : ruleFields;

      if (controller.signal.aborted || shuttingDown) {
        throw new LibraryServiceError({
          statusCode: 499,
          code: 'TASK_FAILED',
          message: '章节重归类已取消。',
          retryable: true,
        });
      }

      const { changedCount, preservedUserCount } = withImmediateTransaction(
        db,
        () => {
          inspectReclassifyPreconditions(bookId);
          const currentRows = readChapterRows();
          const updateStmt = db.prepare(
            `UPDATE book_chapters
             SET section_kind = ?, kind_source = ?, kind_confidence = ?,
                 kind_disagreement = ?, prep_start_physical_page = ?,
                 prep_end_physical_page = ?,
                 prep_enabled = CASE WHEN ? = 'content' THEN 1 ELSE 0 END
             WHERE id = ? AND book_id = ? AND kind_source <> 'user'`,
          );

          let changed = 0;
          let preservedUser = 0;
          for (const row of currentRows) {
            if (row.kind_source === 'user') {
              preservedUser += 1;
              continue;
            }
            const next = sectionFields.get(row.chapter_index);
            if (!next) continue;

            const result = updateStmt.run(
              next.sectionKind,
              next.kindSource,
              next.kindConfidence,
              next.kindDisagreement ? 1 : 0,
              next.prepStartPhysicalPage,
              next.prepEndPhysicalPage,
              next.sectionKind,
              row.id,
              bookId,
            );
            if (
              Number(result.changes) > 0 &&
              (row.section_kind !== next.sectionKind ||
                row.prep_start_physical_page !== next.prepStartPhysicalPage ||
                row.prep_end_physical_page !== next.prepEndPhysicalPage)
            ) {
              changed += 1;
            }
          }

          rebalanceBookQuota(db, bookId, clock.toIsoString());

          return { changedCount: changed, preservedUserCount: preservedUser };
        },
      );

      return {
        bookId,
        chapters: bookService.getBookChapters(bookId),
        changedCount,
        preservedUserCount,
        aiReviewStatus: review.status,
      };
    } finally {
      activeRedetects.delete(bookId);
      resolveSettled();
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async function executeJob(task: ActiveTaskHandle): Promise<void> {
    const { jobId, bookId, controller } = task;
    let opened: Awaited<ReturnType<typeof openPdfDocument>> | null = null;

    try {
      if (!isCurrentAttempt(task)) {
        return;
      }

      const initialRow = readJobRow(jobId);
      if (
        !initialRow ||
        isTerminalJobStatus(initialRow.status) ||
        !isBookStillActive(bookId)
      ) {
        return;
      }

      if (initialRow.job_type === 'ocr') {
        await executeOcrJob(task, initialRow);
        return;
      }

      if (initialRow.job_type === 'epub_parse') {
        if (!options.epubParseHandler) {
          throw new Error('epub_parse handler pending ticket 05');
        }
        await options.epubParseHandler({
          jobId,
          bookId,
          attempt: initialRow.attempt,
          signal: controller.signal,
        });
        return;
      }

      const attempt = initialRow.attempt;
      const nowIso = clock.toIsoString();

      const startedSummary = withImmediateTransaction(db, () => {
        if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
          return null;
        }
        db.prepare(
          `UPDATE books
           SET import_status = CASE WHEN import_status = 'readable' THEN 'readable' ELSE 'parsing' END,
               updated_at = ?
           WHERE id = ? AND deleted_at IS NULL`,
        ).run(nowIso, bookId);

        return updateJobRow(jobId, {
          status: 'running',
          stage: 'parse',
          progressPercent: Math.max(10, initialRow.progress_percent),
          startedAt: initialRow.started_at ?? nowIso,
        });
      });

      if (!startedSummary || !isCurrentAttempt(task)) {
        return;
      }
      sseHub.publish(startedSummary);

      const pdfBytes = bookService.readActiveBookPdfBytes(bookId);
      opened = await openPdfDocument(pdfBytes, {
        pdfjsAssetsDir: options.pdfjsAssetsDir,
      });

      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return;
      }

      const overview = await readPdfDocumentOverview(opened.doc);
      const totalPages = overview.pageCount;

      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return;
      }

      db.prepare(
        `UPDATE books SET page_count = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
      ).run(totalPages, clock.toIsoString(), bookId);

      const completedPages = loadCompletedPageCheckpoints(bookId);
      const completedOcrPages = loadCompletedOcrCheckpoints(bookId);
      const knownNativePages = new Map<number, boolean>();
      let cachedPredominantlyNative: boolean | null = null;
      let skipRemainingIncidentalOcr = false;
      let consecutiveOcrFailures = 0;
      let parseOcrScheduler: OcrTaskScheduler | null = null;
      const pendingOcrBatch: Array<{
        readonly physicalPage: number;
        readonly printedPage: string;
      }> = [];
      let processedCount = completedPages.size;
      let didRunOcr = false;
      let lastPublishedProcessed = 0;
      let lastPublishedProgress = computeParseProgress(0, totalPages);
      const deferredVisionOcrPages: Array<{
        readonly physicalPage: number;
        readonly printedPage: string;
      }> = [];
      let remainingDeferredCount = 0;

      const publishMonotonicProgress = (params: {
        readonly stage: ParseStage;
        readonly candidateProcessed: number;
        readonly ocrEngine?: OcrEngineKind | null;
        readonly ocrFallbackFrom?: OcrEngineKind | null;
        readonly ocrPendingPages?: number | null;
      }): void => {
        const clampedProcessed = Math.min(
          totalPages,
          Math.max(lastPublishedProcessed, params.candidateProcessed),
        );
        const clampedProgress = Math.max(
          lastPublishedProgress,
          computeParseProgress(clampedProcessed, totalPages),
        );
        lastPublishedProcessed = clampedProcessed;
        lastPublishedProgress = clampedProgress;
        updateAndPublishJob(jobId, {
          stage: params.stage,
          ...(params.ocrEngine !== undefined
            ? { ocrEngine: params.ocrEngine }
            : {}),
          ...(params.ocrFallbackFrom !== undefined
            ? { ocrFallbackFrom: params.ocrFallbackFrom }
            : {}),
          ...(params.ocrPendingPages !== undefined
            ? { ocrPendingPages: params.ocrPendingPages }
            : {}),
          processedPages: clampedProcessed,
          totalPages,
          progressPercent: clampedProgress,
        });
      };

      const handleIncidentalOcrFailure = async (
        failedPages: readonly { readonly physicalPage: number }[],
        ocrError: unknown,
      ): Promise<boolean> => {
        if (
          shuttingDown ||
          task.mode !== 'run' ||
          controller.signal.aborted ||
          !isCurrentAttempt(task) ||
          !isBookStillActive(bookId) ||
          (ocrError instanceof OcrEngineError && ocrError.isAbort)
        ) {
          throw ocrError;
        }
        if (!(ocrError instanceof OcrEngineError)) {
          throw ocrError;
        }
        if (cachedPredominantlyNative === null) {
          cachedPredominantlyNative = await isPredominantlyNativeTextPdf(
            opened!.doc,
            totalPages,
            knownNativePages,
            () => isCurrentAttempt(task) && isBookStillActive(bookId),
          );
          if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
            return false;
          }
        }
        if (!cachedPredominantlyNative) {
          throw ocrError;
        }
        for (const page of failedPages) {
          const skipCommitted = recordOcrSkipCheckpoint(
            task,
            jobId,
            bookId,
            page.physicalPage,
            'ocr_upstream_failed',
          );
          if (!skipCommitted || !isCurrentAttempt(task)) {
            return false;
          }
          completedOcrPages.add(page.physicalPage);
        }
        consecutiveOcrFailures += 1;
        if (
          ocrError.code === 'RATE_LIMITED' ||
          ocrError.category === 'auth' ||
          ocrError.category === 'model_unavailable' ||
          consecutiveOcrFailures >= 2
        ) {
          skipRemainingIncidentalOcr = true;
        }
        return true;
      };

      const flushPendingOcrBatch = async (): Promise<boolean> => {
        if (pendingOcrBatch.length === 0 || !parseOcrScheduler) {
          return false;
        }
        const batch = pendingOcrBatch.splice(0, pendingOcrBatch.length);
        try {
          const committed = await runOcrForBatch({
            task,
            bookId,
            jobId,
            pages: batch,
            scheduler: parseOcrScheduler,
            processedPages: lastPublishedProcessed,
            totalPages,
            progressPercent: lastPublishedProgress,
          });
          if (!isCurrentAttempt(task)) {
            return false;
          }
          consecutiveOcrFailures = 0;
          for (const pageNum of committed) {
            completedOcrPages.add(pageNum);
            hooks?.onPageParsed?.({ bookId, jobId, physicalPage: pageNum });
          }
          if (committed.length > 0) {
            didRunOcr = true;
            const ocrState = parseOcrScheduler.getState();
            publishMonotonicProgress({
              stage: 'ocr',
              ocrEngine: ocrState.activeEngine,
              ocrFallbackFrom: ocrState.fallbackFrom,
              ocrPendingPages: null,
              candidateProcessed: Math.max(
                0,
                processedCount -
                  pendingOcrBatch.length -
                  deferredVisionOcrPages.length,
              ),
            });
            return true;
          }
          return false;
        } catch (ocrError) {
          const skipped = await handleIncidentalOcrFailure(batch, ocrError);
          if (skipped) {
            for (const page of batch) {
              hooks?.onPageParsed?.({
                bookId,
                jobId,
                physicalPage: page.physicalPage,
              });
            }
          }
          return false;
        }
      };

      updateAndPublishJob(jobId, {
        stage: 'parse',
        totalPages,
        processedPages: processedCount,
        progressPercent: computeParseProgress(processedCount, totalPages),
      });
      lastPublishedProcessed = processedCount;
      lastPublishedProgress = computeParseProgress(processedCount, totalPages);

      for (
        let physicalPage = 1;
        physicalPage <= totalPages;
        physicalPage += 1
      ) {
        if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
          return;
        }

        let hasNativeText = false;
        let printedPage =
          overview.printedPages[physicalPage - 1] ?? String(physicalPage);
        let didWorkOnPage = false;

        if (completedPages.has(physicalPage)) {
          const meta = readStoredNativePageMeta(bookId, physicalPage);
          hasNativeText = meta?.hasNativeText ?? true;
          printedPage = meta?.printedPage ?? printedPage;
          knownNativePages.set(physicalPage, hasNativeText);
        } else {
          if (hooks?.onBeforePage) {
            await hooks.onBeforePage({
              bookId,
              jobId,
              physicalPage,
              attempt,
              signal: controller.signal,
            });
          }

          if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
            return;
          }

          const extracted = await extractNativePdfPage(
            opened.doc,
            physicalPage,
            printedPage,
          );

          if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
            return;
          }

          hasNativeText = extracted.hasNativeText;
          printedPage = extracted.printedPage;
          knownNativePages.set(physicalPage, hasNativeText);

          const pageTimestamp = clock.toIsoString();
          const pageCommitted = withImmediateTransaction(db, () => {
            if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
              return false;
            }

            db.prepare(
              `INSERT INTO book_pages (
                 book_id, physical_page, layer_type, printed_page,
                 canonical_text, paragraphs_json, has_native_text,
                 char_count, width, height, extracted_at
               )
               VALUES (?, ?, 'native', ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(book_id, physical_page, layer_type) DO UPDATE SET
                 printed_page = excluded.printed_page,
                 canonical_text = excluded.canonical_text,
                 paragraphs_json = excluded.paragraphs_json,
                 has_native_text = excluded.has_native_text,
                 char_count = excluded.char_count,
                 width = excluded.width,
                 height = excluded.height,
                 extracted_at = excluded.extracted_at`,
            ).run(
              bookId,
              extracted.physicalPage,
              extracted.printedPage,
              extracted.canonicalText,
              JSON.stringify(extracted.paragraphs),
              extracted.hasNativeText ? 1 : 0,
              extracted.charCount,
              extracted.width,
              extracted.height,
              pageTimestamp,
            );

            db.prepare(
              `INSERT INTO parse_checkpoints (
                 job_id, book_id, stage, item_key, status, payload_json, updated_at
               )
               VALUES (?, ?, 'parse', ?, 'completed', ?, ?)
               ON CONFLICT(book_id, stage, item_key) DO UPDATE SET
                 job_id = excluded.job_id,
                 status = excluded.status,
                 payload_json = excluded.payload_json,
                 updated_at = excluded.updated_at`,
            ).run(
              jobId,
              bookId,
              `page:${extracted.physicalPage}`,
              JSON.stringify({
                printedPage: extracted.printedPage,
                hasNativeText: extracted.hasNativeText,
                charCount: extracted.charCount,
              }),
              pageTimestamp,
            );

            return true;
          });

          if (!pageCommitted || !isCurrentAttempt(task)) {
            return;
          }

          completedPages.add(physicalPage);
          processedCount = completedPages.size;
          didWorkOnPage = true;
        }

        // Automatic scanned-page OCR when native text layer is empty.
        let ranOcrOnPage = false;
        let deferredPagePendingOcr = false;
        if (
          !hasNativeText &&
          !completedOcrPages.has(physicalPage) &&
          ocrConfigService !== undefined &&
          hasAnyOcrEngine &&
          dataDir !== undefined
        ) {
          const gate = resolveOcrAvailabilityForBook(
            bookId,
            initialRow.ocr_engine_override,
          );
          if (!gate.allowed) {
            const skipCommitted = recordOcrSkipCheckpoint(
              task,
              jobId,
              bookId,
              physicalPage,
              gate.reason,
            );
            if (!skipCommitted || !isCurrentAttempt(task)) {
              return;
            }
            completedOcrPages.add(physicalPage);
          } else if (skipRemainingIncidentalOcr) {
            const skipCommitted = recordOcrSkipCheckpoint(
              task,
              jobId,
              bookId,
              physicalPage,
              'ocr_upstream_failed',
            );
            if (!skipCommitted || !isCurrentAttempt(task)) {
              return;
            }
            completedOcrPages.add(physicalPage);
          } else {
            if (!parseOcrScheduler) {
              parseOcrScheduler = createOcrTaskScheduler({
                primaryEngine: gate.effectiveEngine,
                fallbackEngine: gate.fallbackEngine,
                initialFallbackFrom: gate.fallbackFrom,
              });
            }
            const activeOcrEngine = parseOcrScheduler.getState().activeEngine;
            const visionConc = getVisionConcurrency(activeOcrEngine);
            const batchSize = getEngineBatchSize(activeOcrEngine);
            if (activeOcrEngine === 'vision' && visionConc > 1) {
              deferredVisionOcrPages.push({ physicalPage, printedPage });
              deferredPagePendingOcr = true;
              didWorkOnPage = true;
            } else if (batchSize > 1) {
              pendingOcrBatch.push({ physicalPage, printedPage });
              deferredPagePendingOcr = true;
              if (pendingOcrBatch.length >= batchSize) {
                ranOcrOnPage = await flushPendingOcrBatch();
                deferredPagePendingOcr = false;
                if (!isCurrentAttempt(task)) {
                  return;
                }
              }
            } else {
              try {
                const ocrCommitted = await runOcrForSinglePage({
                  task,
                  bookId,
                  jobId,
                  physicalPage,
                  printedPage,
                  scheduler: parseOcrScheduler,
                  processedPages: lastPublishedProcessed,
                  totalPages,
                  progressPercent: lastPublishedProgress,
                });
                if (!ocrCommitted || !isCurrentAttempt(task)) {
                  return;
                }
                consecutiveOcrFailures = 0;
                completedOcrPages.add(physicalPage);
                didRunOcr = true;
                ranOcrOnPage = true;
              } catch (ocrError) {
                await handleIncidentalOcrFailure([{ physicalPage }], ocrError);
                if (!isCurrentAttempt(task)) {
                  return;
                }
              }
            }
          }
          didWorkOnPage = true;
        }

        if (!didWorkOnPage) {
          continue;
        }

        const ocrState = ranOcrOnPage ? parseOcrScheduler?.getState() : null;
        publishMonotonicProgress({
          stage: ranOcrOnPage ? 'ocr' : 'parse',
          ...(ocrState
            ? {
                ocrEngine: ocrState.activeEngine,
                ocrFallbackFrom: ocrState.fallbackFrom,
                ocrPendingPages: 1,
              }
            : {}),
          candidateProcessed: Math.max(
            0,
            processedCount -
              pendingOcrBatch.length -
              deferredVisionOcrPages.length,
          ),
        });

        // Do not fire onPageParsed prematurely for pages buffered for batch/deferred OCR.
        if (!deferredPagePendingOcr) {
          hooks?.onPageParsed?.({ bookId, jobId, physicalPage });
        }
      }

      if (
        deferredVisionOcrPages.length > 0 &&
        parseOcrScheduler &&
        isCurrentAttempt(task) &&
        isBookStillActive(bookId)
      ) {
        const visionConc = getVisionConcurrency('vision');
        const activeScheduler = parseOcrScheduler;
        remainingDeferredCount = deferredVisionOcrPages.length;
        publishMonotonicProgress({
          stage: 'ocr',
          ocrEngine: activeScheduler.getState().activeEngine,
          ocrFallbackFrom: activeScheduler.getState().fallbackFrom,
          ocrPendingPages: remainingDeferredCount,
          candidateProcessed: Math.max(
            0,
            totalPages - remainingDeferredCount - pendingOcrBatch.length,
          ),
        });

        await runBoundedConcurrentOcrPages({
          items: deferredVisionOcrPages,
          concurrency: visionConc,
          getMaxConcurrency: () => {
            const st = activeScheduler.getState();
            if (
              st.circuitBroken ||
              st.activeEngine !== 'vision' ||
              st.consecutivePrimaryFailures > 0
            ) {
              return 1;
            }
            return visionConc;
          },
          parentSignal: controller.signal,
          runItem: async ({ physicalPage, printedPage }, workerSignal) => {
            if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
              return;
            }
            if (completedOcrPages.has(physicalPage)) {
              return;
            }

            if (hooks?.onBeforePage) {
              await hooks.onBeforePage({
                bookId,
                jobId,
                physicalPage,
                attempt,
                signal: workerSignal,
              });
            }

            if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
              return;
            }

            const gate = resolveOcrAvailabilityForBook(
              bookId,
              initialRow.ocr_engine_override,
            );
            if (!gate.allowed) {
              const skipCommitted = recordOcrSkipCheckpoint(
                task,
                jobId,
                bookId,
                physicalPage,
                gate.reason,
              );
              if (!skipCommitted || !isCurrentAttempt(task)) {
                return;
              }
              completedOcrPages.add(physicalPage);
              remainingDeferredCount = Math.max(0, remainingDeferredCount - 1);
              publishMonotonicProgress({
                stage: 'ocr',
                ocrEngine: activeScheduler.getState().activeEngine,
                ocrFallbackFrom: activeScheduler.getState().fallbackFrom,
                ocrPendingPages: remainingDeferredCount,
                candidateProcessed: Math.max(
                  0,
                  totalPages - remainingDeferredCount - pendingOcrBatch.length,
                ),
              });
              hooks?.onPageParsed?.({ bookId, jobId, physicalPage });
              return;
            }

            if (skipRemainingIncidentalOcr) {
              const skipCommitted = recordOcrSkipCheckpoint(
                task,
                jobId,
                bookId,
                physicalPage,
                'ocr_upstream_failed',
              );
              if (!skipCommitted || !isCurrentAttempt(task)) {
                return;
              }
              completedOcrPages.add(physicalPage);
              remainingDeferredCount = Math.max(0, remainingDeferredCount - 1);
              publishMonotonicProgress({
                stage: 'ocr',
                ocrEngine: activeScheduler.getState().activeEngine,
                ocrFallbackFrom: activeScheduler.getState().fallbackFrom,
                ocrPendingPages: remainingDeferredCount,
                candidateProcessed: Math.max(
                  0,
                  totalPages - remainingDeferredCount - pendingOcrBatch.length,
                ),
              });
              hooks?.onPageParsed?.({ bookId, jobId, physicalPage });
              return;
            }

            try {
              const ocrCommitted = await runOcrForSinglePage({
                task,
                bookId,
                jobId,
                physicalPage,
                printedPage,
                scheduler: activeScheduler,
                signal: workerSignal,
                processedPages: lastPublishedProcessed,
                totalPages,
                progressPercent: lastPublishedProgress,
              });
              if (!ocrCommitted || !isCurrentAttempt(task)) {
                return;
              }
              consecutiveOcrFailures = 0;
              completedOcrPages.add(physicalPage);
              didRunOcr = true;
              remainingDeferredCount = Math.max(0, remainingDeferredCount - 1);
              const ocrState = activeScheduler.getState();
              publishMonotonicProgress({
                stage: 'ocr',
                ocrEngine: ocrState.activeEngine,
                ocrFallbackFrom: ocrState.fallbackFrom,
                ocrPendingPages: remainingDeferredCount,
                candidateProcessed: Math.max(
                  0,
                  totalPages - remainingDeferredCount - pendingOcrBatch.length,
                ),
              });
              hooks?.onPageParsed?.({ bookId, jobId, physicalPage });
            } catch (ocrError) {
              const skipped = await handleIncidentalOcrFailure(
                [{ physicalPage }],
                ocrError,
              );
              if (!skipped || !isCurrentAttempt(task)) {
                return;
              }
              remainingDeferredCount = Math.max(0, remainingDeferredCount - 1);
              const ocrState = activeScheduler.getState();
              publishMonotonicProgress({
                stage: 'ocr',
                ocrEngine: ocrState.activeEngine,
                ocrFallbackFrom: ocrState.fallbackFrom,
                ocrPendingPages: remainingDeferredCount,
                candidateProcessed: Math.max(
                  0,
                  totalPages - remainingDeferredCount - pendingOcrBatch.length,
                ),
              });
              hooks?.onPageParsed?.({ bookId, jobId, physicalPage });
            }
          },
        });
      }

      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return;
      }

      if (pendingOcrBatch.length > 0) {
        await flushPendingOcrBatch();
        if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
          return;
        }
      }

      // Stage: chapterize
      updateAndPublishJob(jobId, {
        stage: 'chapterize',
        processedPages: totalPages,
        totalPages,
        progressPercent: 90,
      });

      const bookRow = db
        .prepare('SELECT title FROM books WHERE id = ? AND deleted_at IS NULL')
        .get(bookId) as { readonly title: string } | undefined;
      if (!bookRow) {
        return;
      }

      const storedPages = loadChapterPages(db, bookId);
      const resolvedChapters = await resolveChaptersForBook({
        doc: opened.doc,
        pages: storedPages,
        bookId,
        bookTitle: bookRow.title,
        signal: controller.signal,
      });
      const detectedChapters = resolvedChapters.chapters;

      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return;
      }

      const ruleFields = classifyChaptersByRules(detectedChapters, storedPages);
      const review = await reviewBookSections({
        db,
        gateway: options.gateway,
        appRoot: options.appRoot,
        promptsDir: options.promptsDir,
        bookId,
        bookTitle: bookRow.title,
        chapters: detectedChapters,
        pages: storedPages,
        ruleFields,
        signal: controller.signal,
      });
      if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
        return;
      }
      const sectionFields =
        review.status === 'applied'
          ? applyAiSectionKinds(ruleFields, review.sections)
          : ruleFields;
      const sectionClassification =
        review.status === 'applied'
          ? review.partialFailureReason
            ? {
                status: 'applied',
                partialFallbackReason: review.partialFailureReason,
              }
            : { status: 'applied' }
          : { status: review.status, reason: review.reason };
      const chapterTimestamp = clock.toIsoString();
      const succeededSummary = withImmediateTransaction(db, () => {
        if (!isCurrentAttempt(task) || !isBookStillActive(bookId)) {
          return null;
        }

        const chapterCount = replaceChapters(
          bookId,
          detectedChapters,
          sectionFields,
          chapterTimestamp,
        );

        db.prepare(
          `INSERT INTO parse_checkpoints (
             job_id, book_id, stage, item_key, status, payload_json, updated_at
           )
           VALUES (?, ?, 'chapterize', 'chapters', 'completed', ?, ?)
           ON CONFLICT(book_id, stage, item_key) DO UPDATE SET
             job_id = excluded.job_id,
             status = excluded.status,
             payload_json = excluded.payload_json,
             updated_at = excluded.updated_at`,
        ).run(
          jobId,
          bookId,
          JSON.stringify({
            chapterCount,
            detectionMethod: resolvedChapters.method,
            aiRecognition: resolvedChapters.aiRecognition,
            sectionClassification,
          }),
          chapterTimestamp,
        );

        db.prepare(
          `UPDATE books
           SET import_status = 'readable',
               source_language = ?,
               page_count = ?,
               updated_at = ?
           WHERE id = ? AND deleted_at IS NULL`,
        ).run(
          detectBookSourceLanguage(storedPages),
          totalPages,
          chapterTimestamp,
          bookId,
        );

        return updateJobRow(jobId, {
          status: 'succeeded',
          stage: 'chapterize',
          processedPages: totalPages,
          totalPages,
          progressPercent: 100,
          errorCode: null,
          errorMessage: null,
          finishedAt: chapterTimestamp,
        });
      });

      if (succeededSummary) {
        if (didRunOcr) {
          try {
            hooks?.onOcrFinished?.({ bookId, layerType: 'ocr' });
          } catch {
            // Relocation hook errors must not suppress terminal SSE delivery.
          }
        }
        try {
          await hooks?.onParseFinished?.({ bookId });
        } catch {
          // Hook errors must not suppress terminal SSE delivery.
        }
        sseHub.publish(succeededSummary);
      }
    } catch (error) {
      if (shuttingDown || task.mode === 'shutdown') {
        // Leave job in running/retrying state so next startup recovers cleanly from checkpoints.
        return;
      }

      // Only mutate DB status if this attempt is still the authorized attempt for jobId.
      // A superseded/canceled attempt must NEVER overwrite a newer retrying/running job.
      const stillOwnsAttempt =
        activeTasks.get(jobId)?.attemptToken === task.attemptToken &&
        activeAttemptTokenByJob.get(jobId) === task.attemptToken;
      if (!stillOwnsAttempt) {
        return;
      }

      if (task.mode === 'cancel' || controller.signal.aborted) {
        if (isBookStillActive(bookId)) {
          const canceledSummary = withImmediateTransaction(db, () => {
            const current = readJobRow(jobId);
            if (!current || current.status === 'canceled') {
              return null;
            }
            const canceledAt = clock.toIsoString();
            // OCR jobs only enrich/rebuild the 'ocr' layer and must never overwrite books.import_status.
            if (isBookParseJobType(current.job_type)) {
              db.prepare(
                `UPDATE books
                 SET import_status = CASE WHEN import_status = 'readable' THEN 'readable' ELSE 'parse_canceled' END,
                     updated_at = ?
                 WHERE id = ? AND deleted_at IS NULL`,
              ).run(canceledAt, bookId);
            }
            return updateJobRow(jobId, {
              status: 'canceled',
              finishedAt: canceledAt,
            });
          });
          if (canceledSummary) {
            sseHub.publish(canceledSummary);
          }
        }
        return;
      }

      if (!isBookStillActive(bookId)) {
        return;
      }

      const failedAt = clock.toIsoString();
      const rawMessage =
        error instanceof Error ? error.message : 'PDF parsing failed.';
      const message = redactor ? redactor.redact(rawMessage) : rawMessage;
      const errorCode =
        error instanceof OcrEngineError ? error.code : 'TASK_FAILED';

      const failedSummary = withImmediateTransaction(db, () => {
        const current = readJobRow(jobId);
        if (!current || !isBookStillActive(bookId)) {
          return null;
        }
        // OCR jobs only enrich/rebuild the 'ocr' layer and must never overwrite books.import_status.
        if (isBookParseJobType(current.job_type)) {
          db.prepare(
            `UPDATE books
             SET import_status = CASE WHEN import_status = 'readable' THEN 'readable' ELSE 'parse_failed' END,
                 updated_at = ?
             WHERE id = ? AND deleted_at IS NULL`,
          ).run(failedAt, bookId);
        }

        return updateJobRow(jobId, {
          status: 'failed',
          errorCode,
          errorMessage: message,
          finishedAt: failedAt,
        });
      });

      if (failedSummary) {
        sseHub.publish(failedSummary);
      }
    } finally {
      if (opened !== null) {
        try {
          await opened.destroy();
        } catch {
          // Ignore destroy errors during teardown/abort.
        }
      }
      if (activeTasks.get(jobId)?.attemptToken === task.attemptToken) {
        activeTasks.delete(jobId);
      }
      if (activeAttemptTokenByJob.get(jobId) === task.attemptToken) {
        activeAttemptTokenByJob.delete(jobId);
      }
      if (!shuttingDown) {
        if (pendingRestarts.delete(jobId)) {
          scheduleJob(jobId);
        }
        pumpQueue();
      }
    }
  }

  function pumpQueue(): void {
    if (shuttingDown) {
      return;
    }

    while (activeTasks.size < maxConcurrency && pendingQueue.length > 0) {
      const nextJobId = pendingQueue.shift()!;
      scheduledSet.delete(nextJobId);

      if (activeTasks.has(nextJobId)) {
        pendingRestarts.add(nextJobId);
        continue;
      }
      const row = readJobRow(nextJobId);
      if (
        !row ||
        isTerminalJobStatus(row.status) ||
        !isBookStillActive(row.book_id)
      ) {
        continue;
      }

      const attemptToken = ++nextAttemptToken;
      activeAttemptTokenByJob.set(nextJobId, attemptToken);
      const task: ActiveTaskHandle = {
        jobId: nextJobId,
        bookId: row.book_id,
        attemptToken,
        controller: new AbortController(),
        mode: 'run',
        promise: Promise.resolve(),
      };
      activeTasks.set(nextJobId, task);
      task.promise = executeJob(task);
    }
  }

  function scheduleJob(jobId: string): void {
    if (shuttingDown) {
      return;
    }
    if (activeTasks.has(jobId)) {
      pendingRestarts.add(jobId);
      return;
    }
    if (scheduledSet.has(jobId)) {
      return;
    }
    scheduledSet.add(jobId);
    pendingQueue.push(jobId);
    setImmediate(() => {
      pumpQueue();
    });
  }

  function enqueueParseJob(bookId: string): ParseJobSummary {
    const jobId = `job_${randomBytes(8).toString('hex')}`;
    const nowIso = clock.toIsoString();

    const bookFormatRow = db
      .prepare('SELECT file_format FROM books WHERE id = ?')
      .get(bookId) as { readonly file_format?: string } | undefined;
    const jobType: 'pdf_parse' | 'epub_parse' =
      bookFormatRow?.file_format === 'epub' ? 'epub_parse' : 'pdf_parse';

    function insertJob() {
      db.prepare(
        `INSERT INTO async_jobs (
           id, job_type, book_id, status, stage, progress_percent,
           processed_pages, total_pages, attempt, created_at, updated_at
         )
         VALUES (?, ?, ?, 'queued', 'upload', 5, 0, 0, 1, ?, ?)`,
      ).run(jobId, jobType, bookId, nowIso, nowIso);

      db.prepare(
        `INSERT INTO parse_checkpoints (
           job_id, book_id, stage, item_key, status, payload_json, updated_at
         )
         VALUES (?, ?, 'upload', 'original', 'completed', NULL, ?)
         ON CONFLICT(book_id, stage, item_key) DO UPDATE SET
           job_id = excluded.job_id,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      ).run(jobId, bookId, nowIso);

      db.prepare(
        `UPDATE books
         SET import_status = 'parsing', updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      ).run(nowIso, bookId);
    }
    // A trash restore owns the transaction through checkpoint reset and enqueue.
    if (db.isTransaction) insertJob();
    else withImmediateTransaction(db, insertJob);

    const created = mapJobRow(readJobRow(jobId)!);
    scheduleJob(jobId);
    return created;
  }

  function enqueueOcrJob(
    bookId: string,
    requestedPages?: readonly number[],
  ): TriggerBookOcrResponse {
    const book = bookService.getBook(bookId);

    const gate = resolveOcrAvailabilityForBook(bookId);
    if (!gate.allowed) {
      if (gate.reason === 'provider_not_configured') {
        throw new OcrServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          category: 'network',
          message:
            'OCR provider is not configured (provider_not_configured). Configure baseUrl and apiKey first.',
        });
      }
      throw new OcrServiceError({
        statusCode: 403,
        code: 'FORBIDDEN',
        category: 'auth',
        message: `OCR is currently unavailable for this book (${gate.reason}).`,
      });
    }

    if (book.pageCount <= 0) {
      throw new OcrServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        message:
          'Book has not completed initial page count extraction yet. Wait for PDF parsing to finish before running OCR.',
      });
    }

    let targetPages: number[];
    if (requestedPages !== undefined) {
      if (requestedPages.length === 0) {
        throw new OcrServiceError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Field "pages" must not be empty when specified.',
        });
      }
      const unique = new Set<number>();
      for (const page of requestedPages) {
        if (
          typeof page !== 'number' ||
          !Number.isInteger(page) ||
          page < 1 ||
          page > book.pageCount
        ) {
          throw new OcrServiceError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: `Invalid page number "${String(page)}": expected an integer between 1 and ${book.pageCount}.`,
          });
        }
        unique.add(page);
      }
      targetPages = Array.from(unique).sort((a, b) => a - b);
    } else {
      targetPages = Array.from({ length: book.pageCount }, (_, idx) => idx + 1);
    }

    const jobId = `job_${randomBytes(8).toString('hex')}`;
    const nowIso = clock.toIsoString();

    withImmediateTransaction(db, () => {
      if (!isBookStillActive(bookId)) {
        throw new LibraryServiceError({
          statusCode: 404,
          code: 'NOT_FOUND',
          message: `Book not found or deleted: ${bookId}`,
        });
      }

      const activeJob = db
        .prepare(
          `SELECT id, job_type, status
           FROM async_jobs
           WHERE book_id = ?
             AND job_type IN ('pdf_parse', 'epub_parse', 'ocr')
             AND status IN ('queued', 'running', 'retrying')
           LIMIT 1`,
        )
        .get(bookId) as
        | {
            readonly id: string;
            readonly job_type: AsyncJobType;
            readonly status: JobStatus;
          }
        | undefined;
      if (activeJob) {
        throw new OcrServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          message: `Cannot start OCR while another "${activeJob.job_type}" job (${activeJob.id}, status: ${activeJob.status}) is already active for this book.`,
        });
      }

      db.prepare(
        `INSERT INTO async_jobs (
           id, job_type, book_id, status, stage, progress_percent,
           processed_pages, total_pages, attempt, ocr_engine, ocr_fallback_from,
           created_at, updated_at
         )
         VALUES (?, 'ocr', ?, 'queued', 'ocr', 5, 0, ?, 1, ?, ?, ?, ?)`,
      ).run(
        jobId,
        bookId,
        targetPages.length,
        gate.effectiveEngine,
        gate.fallbackFrom,
        nowIso,
        nowIso,
      );

      if (hasTable('ocr_job_targets')) {
        db.prepare(
          `INSERT INTO ocr_job_targets (job_id, book_id, target_pages_json, created_at)
           VALUES (?, ?, ?, ?)`,
        ).run(jobId, bookId, JSON.stringify(targetPages), nowIso);
      }

      const deleteCheckpoint = db.prepare(
        `DELETE FROM parse_checkpoints
         WHERE book_id = ? AND stage = 'parse' AND item_key = ?`,
      );
      for (const page of targetPages) {
        deleteCheckpoint.run(bookId, `ocr-page:${page}`);
      }
    });

    const created = mapJobRow(readJobRow(jobId)!);
    scheduleJob(jobId);
    return {
      bookId,
      targetPages,
      job: created,
    };
  }

  function cancelJob(jobId: string): JobResponse {
    const row = readJobRow(jobId);
    if (!row) {
      throw new LibraryServiceError({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: `Parse job not found: ${jobId}`,
      });
    }

    if (row.status === 'canceled') {
      return getJobSnapshot(jobId);
    }

    if (row.status === 'succeeded' || row.status === 'failed') {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        message: `Cannot cancel job in terminal state "${row.status}".`,
      });
    }

    // Remove from pending queue / pending restarts if not started yet.
    pendingRestarts.delete(jobId);
    const pendingIdx = pendingQueue.indexOf(jobId);
    if (pendingIdx !== -1) {
      pendingQueue.splice(pendingIdx, 1);
      scheduledSet.delete(jobId);
    }

    // Invalidate active execution token before mutating DB and aborting the controller.
    activeAttemptTokenByJob.delete(jobId);
    const active = activeTasks.get(jobId);
    if (active) {
      active.mode = 'cancel';
      active.controller.abort();
    }

    const canceledAt = clock.toIsoString();
    const canceledSummary = withImmediateTransaction(db, () => {
      // OCR jobs only enrich/rebuild the 'ocr' layer and must never overwrite books.import_status.
      if (isBookParseJobType(row.job_type)) {
        db.prepare(
          `UPDATE books
           SET import_status = CASE WHEN import_status = 'readable' THEN 'readable' ELSE 'parse_canceled' END,
               updated_at = ?
           WHERE id = ? AND deleted_at IS NULL`,
        ).run(canceledAt, row.book_id);
      }

      return updateJobRow(jobId, {
        status: 'canceled',
        finishedAt: canceledAt,
      });
    });

    if (canceledSummary) {
      sseHub.publish(canceledSummary);
    }

    return getJobSnapshot(jobId);
  }

  function cancelJobsForBook(bookId: string): void {
    // Cancel pending queue entries for this book.
    for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
      const candidateJobId = pendingQueue[i]!;
      const row = readJobRow(candidateJobId);
      if (row && row.book_id === bookId) {
        pendingQueue.splice(i, 1);
        scheduledSet.delete(candidateJobId);
        pendingRestarts.delete(candidateJobId);
        activeAttemptTokenByJob.delete(candidateJobId);
      }
    }

    for (const candidateJobId of [...pendingRestarts]) {
      const row = readJobRow(candidateJobId);
      if (row && row.book_id === bookId) {
        pendingRestarts.delete(candidateJobId);
        activeAttemptTokenByJob.delete(candidateJobId);
      }
    }

    // Invalidate and abort any running task for this book.
    for (const task of activeTasks.values()) {
      if (task.bookId === bookId) {
        activeAttemptTokenByJob.delete(task.jobId);
        pendingRestarts.delete(task.jobId);
        task.mode = 'cancel';
        task.controller.abort();
      }
    }

    if (!hasAsyncJobsTable()) {
      return;
    }

    const canceledAt = clock.toIsoString();
    const canceledSummaries = withImmediateTransaction(db, () => {
      // Never leave a soft-deleted / canceled book stuck in 'uploading' or 'parsing'.
      db.prepare(
        `UPDATE books
         SET import_status = 'parse_canceled',
             updated_at = ?
         WHERE id = ? AND import_status IN ('uploading', 'parsing')`,
      ).run(canceledAt, bookId);

      const nonTerminalRows = db
        .prepare(
          `SELECT id FROM async_jobs
           WHERE book_id = ? AND job_type IN ('pdf_parse','epub_parse','ocr') AND status IN ('queued', 'running', 'retrying')`,
        )
        .all(bookId) as unknown as Array<{ readonly id: string }>;

      const summaries: ParseJobSummary[] = [];
      for (const jobRow of nonTerminalRows) {
        activeAttemptTokenByJob.delete(jobRow.id);
        pendingRestarts.delete(jobRow.id);
        const updated = updateJobRow(jobRow.id, {
          status: 'canceled',
          finishedAt: canceledAt,
        });
        if (updated) {
          summaries.push(updated);
        }
      }
      return summaries;
    });

    for (const summary of canceledSummaries) {
      sseHub.publish(summary);
    }
  }

  function retryJob(
    jobId: string,
    retryOptions?: { readonly overrideOcrEngine?: OcrEngineKind },
  ): JobResponse {
    const overrideEngine = retryOptions?.overrideOcrEngine ?? null;
    if (
      overrideEngine !== null &&
      !(OCR_ENGINES as readonly string[]).includes(overrideEngine)
    ) {
      throw new LibraryServiceError({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: `Unsupported overrideOcrEngine "${String(overrideEngine)}".`,
      });
    }

    const updated = withImmediateTransaction(db, () => {
      const row = readJobRow(jobId);
      if (!row) {
        throw new LibraryServiceError({
          statusCode: 404,
          code: 'NOT_FOUND',
          message: `Parse job not found: ${jobId}`,
        });
      }

      if (row.status !== 'failed' && row.status !== 'canceled') {
        throw new LibraryServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          message: `Only failed or canceled jobs can be retried (current status: "${row.status}").`,
        });
      }

      if (!isBookStillActive(row.book_id)) {
        throw new LibraryServiceError({
          statusCode: 404,
          code: 'NOT_FOUND',
          message: `Book not found or deleted: ${row.book_id}`,
        });
      }

      if (overrideEngine !== null) {
        const gate = resolveOcrAvailabilityForBook(row.book_id, overrideEngine);
        if (!gate.allowed) {
          throw new LibraryServiceError({
            statusCode: gate.reason === 'provider_not_configured' ? 400 : 403,
            code:
              gate.reason === 'provider_not_configured'
                ? 'VALIDATION_ERROR'
                : 'FORBIDDEN',
            message: `Cannot retry with OCR engine "${overrideEngine}" (${gate.reason}).`,
          });
        }
      }

      const conflictingJob = db
        .prepare(
          `SELECT id, job_type, status
           FROM async_jobs
           WHERE book_id = ?
             AND id != ?
             AND job_type IN ('pdf_parse', 'epub_parse', 'ocr')
             AND status IN ('queued', 'running', 'retrying')
           LIMIT 1`,
        )
        .get(row.book_id, jobId) as
        | {
            readonly id: string;
            readonly job_type: AsyncJobType;
            readonly status: JobStatus;
          }
        | undefined;
      if (conflictingJob) {
        throw new LibraryServiceError({
          statusCode: 409,
          code: 'SUBMISSION_CONFLICT',
          message: `Cannot retry job while another "${conflictingJob.job_type}" job (${conflictingJob.id}, status: ${conflictingJob.status}) is already active for this book.`,
        });
      }

      const nowIso = clock.toIsoString();
      const completedPages =
        row.job_type === 'ocr'
          ? loadCompletedOcrCheckpoints(row.book_id, jobId).size
          : loadCompletedPageCheckpoints(row.book_id).size;

      // Reserve a fresh token so any still-tearing-down previous attempt can never claim ownership.
      activeAttemptTokenByJob.set(jobId, ++nextAttemptToken);

      db.prepare(
        `UPDATE async_jobs
         SET status = 'retrying',
             attempt = attempt + 1,
             processed_pages = ?,
             error_code = NULL,
             error_message = NULL,
             ocr_engine_override = ?,
             ocr_engine = CASE WHEN ? IS NOT NULL THEN ? ELSE ocr_engine END,
             ocr_fallback_from = CASE WHEN ? IS NOT NULL THEN NULL ELSE ocr_fallback_from END,
             finished_at = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        completedPages,
        overrideEngine,
        overrideEngine,
        overrideEngine,
        overrideEngine,
        nowIso,
        jobId,
      );

      if (isBookParseJobType(row.job_type)) {
        db.prepare(
          `UPDATE books
           SET import_status = CASE WHEN import_status = 'readable' THEN 'readable' ELSE 'parsing' END,
               updated_at = ?
           WHERE id = ? AND deleted_at IS NULL`,
        ).run(nowIso, row.book_id);
      }

      return readJobRow(jobId)!;
    });

    sseHub.publish(enrichJobSummary(updated));
    scheduleJob(jobId);
    return getJobSnapshot(jobId);
  }

  function recoverInterruptedJobs(): number {
    if (!hasAsyncJobsTable()) {
      return 0;
    }

    const rows = db
      .prepare(
        `SELECT j.id, j.job_type, j.status, j.book_id
         FROM async_jobs j
         INNER JOIN books b ON b.id = j.book_id
         WHERE j.job_type IN ('pdf_parse', 'epub_parse', 'ocr')
           AND b.deleted_at IS NULL
           AND j.status IN ('queued', 'running', 'retrying')
         ORDER BY j.created_at ASC, j.rowid ASC`,
      )
      .all() as unknown as Array<{
      readonly id: string;
      readonly job_type: AsyncJobType;
      readonly status: JobStatus;
      readonly book_id: string;
    }>;

    const nowIso = clock.toIsoString();
    for (const row of rows) {
      if (row.status === 'running') {
        const completedPages =
          row.job_type === 'ocr'
            ? loadCompletedOcrCheckpoints(row.book_id, row.id).size
            : loadCompletedPageCheckpoints(row.book_id).size;
        db.prepare(
          `UPDATE async_jobs
           SET status = 'retrying',
               attempt = attempt + 1,
               processed_pages = ?,
               updated_at = ?
           WHERE id = ?`,
        ).run(completedPages, nowIso, row.id);
      }
      scheduleJob(row.id);
    }

    return rows.length;
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true;
    pendingQueue.length = 0;
    scheduledSet.clear();
    pendingRestarts.clear();
    activeAttemptTokenByJob.clear();
    sseHub.closeAll();

    const inFlightPromises: Promise<void>[] = [];
    for (const redetect of activeRedetects.values()) {
      redetect.controller.abort();
      inFlightPromises.push(redetect.settled);
    }
    for (const task of activeTasks.values()) {
      task.mode = 'shutdown';
      task.controller.abort();
      inFlightPromises.push(task.promise);
    }

    if (inFlightPromises.length > 0) {
      await Promise.allSettled(inFlightPromises);
    }
  }

  return {
    enqueueParseJob,
    enqueueOcrJob,
    getJobSnapshot,
    getLatestJobForBook,
    cancelJob,
    cancelJobsForBook,
    retryJob,
    redetectBookChapters,
    mergeBookChapters,
    reclassifyBookChapters,
    recoverInterruptedJobs,
    shutdown,
  };
}

export type ParseJobQueue = ReturnType<typeof createParseJobQueue>;
