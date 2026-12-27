import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  QC_REPAIR_FAILED,
  createManualClock,
  type BookChapterSummary,
  type BookSummary,
  type ParseJobSummary,
} from '@qiandu/shared';
import { runPrepAuditCli } from '../../../../scripts/prep-audit.ts';
import { prepAnswer, sourceText } from '../../test/prep-model.ts';
import { openDatabase } from '../db/database.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { loadChapterContext } from './prep-artifacts.ts';
import { createExtractionQueue, runPipeline } from './prep-pipeline.ts';
import { enforceL2Budget } from './prep-rerun.ts';

const dirs: string[] = [];
const openDatabases: Array<{ close(): void }> = [];

afterEach(() => {
  while (openDatabases.length) openDatabases.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setupBook(pageTexts: readonly string[] = [sourceText]) {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-prep-d75-'));
  dirs.push(dir);
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-27T01:00:00.000Z');
  const database = openDatabase({ dataDir, clock });
  openDatabases.push(database);
  const { db } = database;
  const dbPath = join(dir, database.dbRelativePath);
  const lastPage = pageTexts.length;
  db.exec(`
    INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, import_status, prep_status, created_at, updated_at)
    VALUES ('book-1', 'hash-1', 'Flow Book', 'flow.pdf', 128, 'books/book-1.pdf', 'cognitive', 'readable', 'running', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, prep_start_physical_page, prep_end_physical_page, start_printed_page, end_printed_page, source, confidence, section_kind, created_at)
    VALUES ('chapter-1', 'book-1', 0, 'Topic 1', 1, 1, ${lastPage}, 1, ${lastPage}, '1', '${lastPage}', 'outline', 1, 'content', '2026-01-01T00:00:00.000Z');
    INSERT INTO async_jobs (id, job_type, book_id, status, stage, created_at, updated_at)
    VALUES ('job-1', 'prep', 'book-1', 'running', 'prep', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO chapter_prep_states (chapter_id, book_id, status, updated_at)
    VALUES ('chapter-1', 'book-1', 'queued', '2026-01-01T00:00:00.000Z');
  `);
  const insertPage = db.prepare(
    `INSERT INTO book_pages (book_id, physical_page, layer_type, printed_page, canonical_text, paragraphs_json, has_native_text, char_count, extracted_at)
     VALUES ('book-1', ?, 'native', ?, ?, '[]', 1, ?, '2026-01-01T00:00:00.000Z')`,
  );
  for (const [index, text] of pageTexts.entries()) {
    insertPage.run(index + 1, String(index + 1), text, text.length);
  }
  const chapter = {
    id: 'chapter-1',
    bookId: 'book-1',
    chapterIndex: 0,
    title: 'Topic 1',
    level: 1,
    startPhysicalPage: 1,
    endPhysicalPage: lastPage,
    prepStartPhysicalPage: 1,
    prepEndPhysicalPage: lastPage,
  } as BookChapterSummary;

  async function run(
    gateway: ModelGatewayService,
    options: {
      readonly jobId?: string;
      readonly attempt?: number;
      readonly keepHistory?: boolean;
      readonly questionsOnly?: boolean;
      readonly stage2Only?: boolean;
    } = {},
  ) {
    const jobId = options.jobId ?? 'job-1';
    if (!db.prepare('SELECT 1 FROM async_jobs WHERE id=?').get(jobId)) {
      db.prepare(
        `INSERT INTO async_jobs (id, job_type, book_id, status, stage, created_at, updated_at)
         VALUES (?, 'prep', 'book-1', 'running', 'prep', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      ).run(jobId);
    }
    await runPipeline({
      db,
      clock,
      gateway,
      appRoot: resolve(import.meta.dirname, '../..'),
      job: {
        id: jobId,
        bookId: 'book-1',
        attempt: options.attempt ?? 1,
      } as ParseJobSummary,
      book: {
        id: 'book-1',
        title: 'Flow Book',
        fileHash: 'hash-1',
      } as BookSummary,
      chapters: [chapter],
      sourceLanguage: 'en',
      readQaLanguage: () => 'zh',
      keepHistory: options.keepHistory ?? false,
      prepMode: 'full',
      incremental: !options.questionsOnly && !options.stage2Only,
      questionsOnly: options.questionsOnly ?? false,
      stage2Only: options.stage2Only ?? false,
      queue: createExtractionQueue(db),
      signal: new AbortController().signal,
      progress: () => {},
      mutate: (update) => update(),
    });
  }

  return { db, dbPath, chapter, clock, run };
}

function makeGateway(
  behave: (prompt: string) => unknown | Promise<unknown>,
  calls: string[],
) {
  return {
    invoke: async (request: {
      readonly requestId: string;
      readonly messages: readonly { readonly content: unknown }[];
    }) => {
      const prompt = String(request.messages[0]?.content ?? '');
      calls.push(prompt);
      const text = await behave(prompt);
      return {
        requestId: request.requestId,
        text: typeof text === 'string' ? text : JSON.stringify(text),
        thought: '',
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheHitTokens: 0,
          cacheWriteTokens: 0,
          usageEstimated: true,
        },
        latencyMs: 1,
        idempotentReplay: false,
      };
    },
    getConcurrencySnapshot: () => ({
      activeByTaskType: {},
      activeByProvider: {},
      backgroundActiveByProvider: {},
      reservedForegroundByProvider: {},
      queued: 0,
      queuedForeground: 0,
    }),
    waitForForegroundDrain: async () => undefined,
  } as unknown as ModelGatewayService;
}

function runAuditAssert(dbPath: string, bookId: string) {
  let stdout = '';
  let stderr = '';
  const code = runPrepAuditCli([dbPath, bookId, '--assert'], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

it('persists clusters when all questions fail QC, records QC_REPAIR_FAILED on repair error, and recovers via stage2_only with zero prep-audit red flags', async () => {
  const { db, dbPath, run } = setupBook();
  const calls: string[] = [];
  const failingGateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-questions')) {
      if (prompt.includes('repairFailures'))
        throw new Error('repair endpoint down');
      return { questions: [] };
    }
    return prepAnswer(prompt);
  }, calls);

  await run(failingGateway, { jobId: 'job-1' });

  expect(
    db
      .prepare('SELECT count(*) AS n FROM argument_clusters WHERE chapter_id=?')
      .get('chapter-1')?.n,
  ).toBe(1);
  expect(
    db
      .prepare('SELECT count(*) AS n FROM questions WHERE chapter_id=?')
      .get('chapter-1')?.n,
  ).toBe(0);
  expect(
    db
      .prepare(
        'SELECT status, total_clusters, usable_clusters, error_code FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({
    status: 'partial_available',
    total_clusters: 1,
    usable_clusters: 0,
    error_code: QC_REPAIR_FAILED,
  });

  // Also check prep-audit has zero red flags in the partial_available state
  const auditPartial = runAuditAssert(dbPath, 'book-1');
  expect(auditPartial.code, auditPartial.stdout + auditPartial.stderr).toBe(0);

  // Now recover via stage2_only (skips stage1 extraction, reruns structure + questions + qc)
  const before = calls.length;
  const healthyGateway = makeGateway((prompt) => prepAnswer(prompt), calls);
  await run(healthyGateway, {
    jobId: 'job-2',
    keepHistory: true,
    stage2Only: true,
  });
  const rerunCalls = calls.slice(before);
  expect(
    rerunCalls.some((prompt) => prompt.includes('Task prep-extract')),
  ).toBe(false);
  expect(
    rerunCalls.filter((prompt) => prompt.includes('Task prep-structure')),
  ).toHaveLength(1);
  expect(
    rerunCalls.filter((prompt) => prompt.includes('Task prep-questions')),
  ).toHaveLength(1);
  expect(
    rerunCalls.filter((prompt) => prompt.includes('Task prep-qc')),
  ).toHaveLength(1);

  expect(
    db
      .prepare(
        'SELECT status, total_clusters, usable_clusters, error_code FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({
    status: 'ready',
    total_clusters: 1,
    usable_clusters: 1,
    error_code: null,
  });
  expect(
    db
      .prepare('SELECT count(*) AS n FROM argument_clusters WHERE chapter_id=?')
      .get('chapter-1')?.n,
  ).toBe(1);
  expect(
    db
      .prepare('SELECT count(*) AS n FROM questions WHERE chapter_id=?')
      .get('chapter-1')?.n,
  ).toBe(5);

  const auditRecovered = runAuditAssert(dbPath, 'book-1');
  expect(
    auditRecovered.code,
    auditRecovered.stdout + auditRecovered.stderr,
  ).toBe(0);
});

it('recovers from persisted-cluster / missing-questions via questions_only', async () => {
  const { db, dbPath, run } = setupBook();
  const calls: string[] = [];
  const failingGateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-questions')) return { questions: [] };
    return prepAnswer(prompt);
  }, calls);

  await run(failingGateway, { jobId: 'job-1' });
  expect(
    db
      .prepare(
        'SELECT status, total_clusters, usable_clusters FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({
    status: 'partial_available',
    total_clusters: 1,
    usable_clusters: 0,
  });

  const before = calls.length;
  const healthyGateway = makeGateway((prompt) => prepAnswer(prompt), calls);
  await run(healthyGateway, { jobId: 'job-2', questionsOnly: true });
  const rerunCalls = calls.slice(before);
  expect(
    rerunCalls.some((prompt) => prompt.includes('Task prep-extract')),
  ).toBe(false);
  expect(
    rerunCalls.some((prompt) => prompt.includes('Task prep-structure')),
  ).toBe(false);

  expect(
    db
      .prepare(
        'SELECT status, total_clusters, usable_clusters FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({
    status: 'ready',
    total_clusters: 1,
    usable_clusters: 1,
  });
  expect(runAuditAssert(dbPath, 'book-1').code).toBe(0);
});

it('skips stale clusters and clusters with fewer than 3 valid children in questions_only without deleting them', async () => {
  const { db, run } = setupBook();
  const calls: string[] = [];
  const gateway = makeGateway((prompt) => prepAnswer(prompt), calls);
  await run(gateway, { jobId: 'job-1' });

  const existingObjects = db
    .prepare('SELECT id FROM knowledge_objects WHERE chapter_id=? ORDER BY id')
    .all('chapter-1') as Array<{ id: string }>;
  const objIds = existingObjects.map((row) => row.id);
  expect(objIds.length).toBeGreaterThanOrEqual(3);

  // Add a disabled object so cluster 'cl-degraded' has only 2 valid children + 1 disabled child
  db.prepare(
    `INSERT INTO knowledge_objects (id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, created_at, updated_at)
     VALUES ('obj-disabled', 'book-1', 'chapter-1', 99, 'concept', 'Disabled concept', '[]', 'disabled', 3, 'now', 'now')`,
  ).run();
  db.prepare(
    `INSERT INTO argument_clusters (id, book_id, chapter_id, cluster_seq, claim, anchors_json, unit_ids_json, child_object_ids_json, child_snapshots_json, importance, stale, is_orphaned, created_at, updated_at)
     VALUES ('cl-stale', 'book-1', 'chapter-1', 1, 'Stale claim', ?, '["chapter-1_u0"]', ?, '[]', 4, 1, 0, 'now', 'now')`,
  ).run(
    JSON.stringify([
      {
        physicalPage: 1,
        quote: sourceText,
        startOffset: 0,
        endOffset: sourceText.length,
        printedPage: '1',
        textHash: 'h',
      },
    ]),
    JSON.stringify(objIds.slice(0, 3)),
  );
  db.prepare(
    `INSERT INTO argument_clusters (id, book_id, chapter_id, cluster_seq, claim, anchors_json, unit_ids_json, child_object_ids_json, child_snapshots_json, importance, stale, is_orphaned, created_at, updated_at)
     VALUES ('cl-degraded', 'book-1', 'chapter-1', 2, 'Degraded claim', ?, '["chapter-1_u0"]', ?, '[]', 4, 0, 0, 'now', 'now')`,
  ).run(
    JSON.stringify([
      {
        physicalPage: 1,
        quote: sourceText,
        startOffset: 0,
        endOffset: sourceText.length,
        printedPage: '1',
        textHash: 'h',
      },
    ]),
    JSON.stringify([...objIds.slice(0, 2), 'obj-disabled']),
  );

  await run(gateway, { jobId: 'job-2', questionsOnly: true });

  // Skipped clusters are NOT deleted or orphaned
  const remaining = db
    .prepare(
      'SELECT id, stale, is_orphaned FROM argument_clusters WHERE chapter_id=? ORDER BY cluster_seq',
    )
    .all('chapter-1') as Array<{
    id: string;
    stale: number;
    is_orphaned: number;
  }>;
  expect(remaining).toHaveLength(3);
  expect(remaining.every((row) => row.is_orphaned === 0)).toBe(true);
  expect(remaining.find((row) => row.id === 'cl-stale')?.stale).toBe(1);

  // Neither skipped cluster gets a question
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE cluster_id IN ('cl-stale', 'cl-degraded')",
      )
      .get()?.n,
  ).toBe(0);

  // total_clusters includes all 3 active (non-orphaned) clusters; usable_clusters is 1 -> partial_available
  expect(
    db
      .prepare(
        'SELECT status, total_clusters, usable_clusters FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({
    status: 'partial_available',
    total_clusters: 3,
    usable_clusters: 1,
  });
});

it('loads status onto ClusterKnowledgeObject in loadChapterContext', () => {
  const { db, chapter } = setupBook();
  db.prepare(
    `INSERT INTO knowledge_objects (id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, created_at, updated_at)
     VALUES ('o-dis', 'book-1', 'chapter-1', 0, 'concept', 'Disabled', '[]', 'disabled', 5, 'now', 'now')`,
  ).run();
  const context = loadChapterContext(db, chapter);
  expect(context.objects.find((o) => o.objectId === 'o-dis')?.status).toBe(
    'disabled',
  );
});

it('enforceL2Budget atomically syncs affected chapter prep state and rolls back everything on mid-transaction failure', () => {
  const { db, dbPath, clock } = setupBook();
  const insertObj = db.prepare(
    `INSERT INTO knowledge_objects (id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, is_orphaned, created_at, updated_at)
     VALUES (?, 'book-1', 'chapter-1', ?, 'concept', ?, '[]', 'candidate', ?, 0, 'now', 'now')`,
  );
  for (let i = 0; i < 801; i++) {
    insertObj.run(`ko-${i}`, i, `Stmt ${i}`, i < 800 ? 5 : 1);
  }
  db.prepare(
    `INSERT INTO argument_clusters (id, book_id, chapter_id, cluster_seq, claim, anchors_json, unit_ids_json, child_object_ids_json, child_snapshots_json, importance, stale, is_orphaned, created_at, updated_at)
     VALUES ('cl-1', 'book-1', 'chapter-1', 0, 'Claim 1', '[]', '[]', '["ko-0","ko-1","ko-800"]', '[]', 5, 0, 0, 'now', 'now')`,
  ).run();
  db.prepare(
    `INSERT INTO questions (id, book_id, chapter_id, cluster_id, question_type, stem, answer_points_json, coverage_object_ids_json, evidence_anchors_json, created_at)
     VALUES ('q-1', 'book-1', 'chapter-1', 'cl-1', 'cluster_checkpoint', 'Stem', '[]', '["ko-0","ko-1","ko-800"]', '[]', 'now')`,
  ).run();
  db.prepare(
    `UPDATE chapter_prep_states SET status='ready', total_clusters=1, usable_clusters=1 WHERE chapter_id='chapter-1'`,
  ).run();

  // First test rollback when chapter_prep_states update throws inside transaction
  db.exec(`
    CREATE TRIGGER fail_state_sync BEFORE UPDATE ON chapter_prep_states
    BEGIN
      SELECT RAISE(ABORT, 'injected state sync failure');
    END;
  `);
  expect(() => enforceL2Budget(db, 'book-1', clock.toIsoString())).toThrow(
    'injected state sync failure',
  );
  expect(
    db
      .prepare('SELECT count(*) AS n FROM knowledge_objects WHERE book_id=?')
      .get('book-1')?.n,
  ).toBe(801);
  expect(
    db
      .prepare('SELECT count(*) AS n FROM questions WHERE book_id=?')
      .get('book-1')?.n,
  ).toBe(1);
  expect(
    db
      .prepare(
        'SELECT status, total_clusters, usable_clusters FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({
    status: 'ready',
    total_clusters: 1,
    usable_clusters: 1,
  });

  // Drop trigger and verify normal atomic trim + chapter state sync
  db.exec('DROP TRIGGER fail_state_sync');
  enforceL2Budget(db, 'book-1', clock.toIsoString());

  expect(
    db
      .prepare('SELECT count(*) AS n FROM knowledge_objects WHERE book_id=?')
      .get('book-1')?.n,
  ).toBe(800);
  expect(
    db
      .prepare('SELECT count(*) AS n FROM questions WHERE book_id=?')
      .get('book-1')?.n,
  ).toBe(0);
  expect(
    db
      .prepare(
        'SELECT status, total_clusters, usable_clusters FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({
    status: 'partial_available',
    total_clusters: 1,
    usable_clusters: 0,
  });
  expect(
    db
      .prepare(
        'SELECT child_object_ids_json, stale, is_orphaned, updated_at FROM argument_clusters WHERE id=?',
      )
      .get('cl-1'),
  ).toEqual({
    child_object_ids_json: '["ko-0","ko-1"]',
    stale: 1,
    is_orphaned: 0,
    updated_at: clock.toIsoString(),
  });
  const audit = runAuditAssert(dbPath, 'book-1');
  expect(audit.stderr).toBe('');
  expect(audit.code).toBe(0);
});

it('enforceL2Budget keeps ready status when only non-cluster questions are deleted and usable equals total', () => {
  const { db, dbPath, clock } = setupBook();
  const insertObj = db.prepare(
    `INSERT INTO knowledge_objects (id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, is_orphaned, created_at, updated_at)
     VALUES (?, 'book-1', 'chapter-1', ?, 'concept', ?, '[]', 'candidate', ?, 0, 'now', 'now')`,
  );
  for (let i = 0; i < 801; i++) {
    insertObj.run(`ko-${i}`, i, `Stmt ${i}`, i < 800 ? 5 : 1);
  }
  db.prepare(
    `INSERT INTO argument_clusters (id, book_id, chapter_id, cluster_seq, claim, anchors_json, unit_ids_json, child_object_ids_json, child_snapshots_json, importance, stale, is_orphaned, created_at, updated_at)
     VALUES ('cl-1', 'book-1', 'chapter-1', 0, 'Claim 1', '[]', '[]', '["ko-0","ko-1","ko-2"]', '[]', 5, 0, 0, 'now', 'now')`,
  ).run();
  db.prepare(
    `INSERT INTO questions (id, book_id, chapter_id, cluster_id, question_type, stem, answer_points_json, coverage_object_ids_json, evidence_anchors_json, created_at)
     VALUES ('q-cluster', 'book-1', 'chapter-1', 'cl-1', 'cluster_checkpoint', 'Stem', '[]', '["ko-0","ko-1","ko-2"]', '[]', 'now'),
            ('q-variant', 'book-1', 'chapter-1', NULL, 'variant', 'Variant', '[]', '["ko-800"]', '[]', 'now')`,
  ).run();
  db.prepare(
    `UPDATE chapter_prep_states SET status='ready', total_clusters=1, usable_clusters=1 WHERE chapter_id='chapter-1'`,
  ).run();

  enforceL2Budget(db, 'book-1', clock.toIsoString());

  expect(
    db.prepare('SELECT id FROM questions WHERE book_id=?').all('book-1'),
  ).toEqual([{ id: 'q-cluster' }]);
  expect(
    db
      .prepare(
        'SELECT status, total_clusters, usable_clusters FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({
    status: 'ready',
    total_clusters: 1,
    usable_clusters: 1,
  });
  const audit = runAuditAssert(dbPath, 'book-1');
  expect(audit.stderr).toBe('');
  expect(audit.code).toBe(0);
});
