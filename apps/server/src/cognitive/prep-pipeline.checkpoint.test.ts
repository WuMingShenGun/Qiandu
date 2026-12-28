import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  createManualClock,
  type BookChapterSummary,
  type BookSummary,
  type ParseJobSummary,
} from '@qiandu/shared';
import { prepAnswer, sourceText } from '../../test/prep-model.ts';
import { openDatabase } from '../db/database.ts';
import { ModelServiceError } from '../models/errors.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createExtractionQueue, runPipeline } from './prep-pipeline.ts';

const dirs: string[] = [];
const openDatabases: Array<{ close(): void }> = [];

afterEach(() => {
  while (openDatabases.length) openDatabases.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setupPipeline(pageTexts: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-prep-checkpoint-'));
  dirs.push(dir);
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-14T12:00:00.000Z');
  const database = openDatabase({ dataDir, clock });
  openDatabases.push(database);
  const { db } = database;
  const lastPage = pageTexts.length;
  db.exec(`
    INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, import_status, created_at, updated_at)
    VALUES ('book-1', 'hash-1', 'Test Book', 'test.pdf', 128, 'books/book-1.pdf', 'cognitive', 'readable', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at)
    VALUES ('chapter-1', 'book-1', 0, 'Topic 1', 1, 1, ${lastPage}, '1', '${lastPage}', 'outline', 1, '2026-01-01T00:00:00.000Z');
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
    const page = index + 1;
    insertPage.run(page, String(page), text, text.length);
  }
  async function run(
    gateway: ModelGatewayService,
    attempt = 1,
    options: { readonly jobId?: string; readonly questionsOnly?: boolean } = {},
  ) {
    const jobId = options.jobId ?? 'job-1';
    if (
      jobId !== 'job-1' &&
      !db.prepare('SELECT 1 FROM async_jobs WHERE id=?').get(jobId)
    )
      db.prepare(
        `INSERT INTO async_jobs (id, job_type, book_id, status, stage, created_at, updated_at)
         VALUES (?, 'prep', 'book-1', 'running', 'prep', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      ).run(jobId);
    await runPipeline({
      db,
      clock,
      gateway,
      appRoot: resolve(import.meta.dirname, '../..'),
      job: {
        id: jobId,
        bookId: 'book-1',
        attempt,
      } as ParseJobSummary,
      book: {
        id: 'book-1',
        title: 'Test Book',
        fileHash: 'hash-1',
      } as BookSummary,
      chapters: [
        {
          id: 'chapter-1',
          bookId: 'book-1',
          chapterIndex: 0,
          title: 'Topic 1',
          level: 1,
          startPhysicalPage: 1,
          endPhysicalPage: lastPage,
        } as BookChapterSummary,
      ],
      sourceLanguage: 'en',
      readQaLanguage: () => 'zh',
      keepHistory: false,
      prepMode: 'full',
      incremental: !options.questionsOnly,
      questionsOnly: options.questionsOnly ?? false,
      queue: createExtractionQueue(db),
      signal: new AbortController().signal,
      progress: () => {},
      mutate: (update) => update(),
    });
  }
  return { db, run };
}

type Call = {
  readonly prompt: string;
  readonly requestId: string;
};

const hardTimeout = () =>
  new ModelServiceError({
    statusCode: 503,
    code: 'MODEL_UNAVAILABLE',
    category: 'model_unavailable',
    message: 'HARD_TIMEOUT',
    retryable: true,
    upstreamCode: 'HARD_TIMEOUT',
    requestId: 'req-1',
  });

function makeGateway(
  behave: (prompt: string) => unknown | Promise<unknown>,
  calls: Call[],
) {
  return {
    invoke: async (request: {
      readonly requestId: string;
      readonly messages: readonly { readonly content: unknown }[];
    }) => {
      const prompt = String(request.messages[0]?.content ?? '');
      calls.push({ prompt, requestId: request.requestId });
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

const longPage = () => `${sourceText} ${'filler '.repeat(1000)}`;

it('persists each extraction chunk and reuses completed chunks with a matching hash on retry', async () => {
  const { db, run } = setupPipeline([longPage(), longPage()]);
  const calls: Call[] = [];
  let chunkTwoFailures = 0;
  const gateway = makeGateway((prompt) => {
    const page = Number(prompt.match(/\[Page (\d+)\]/)?.[1]);
    if (
      prompt.includes('Task prep-extract') &&
      page === 2 &&
      chunkTwoFailures === 0
    ) {
      chunkTwoFailures += 1;
      throw hardTimeout();
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  expect(
    db
      .prepare(
        'SELECT status, error_code FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({ status: 'failed', error_code: 'TIMEOUT' });
  const chunkOne = db
    .prepare(
      `SELECT status, payload_json FROM parse_checkpoints WHERE job_id='job-1' AND stage='prep' AND item_key='chapter:chapter-1:stage1:chunk:1'`,
    )
    .get() as { status: string; payload_json: string };
  expect(chunkOne.status).toBe('completed');
  const chunkOnePayload = JSON.parse(chunkOne.payload_json) as {
    startPhysicalPage: number;
    endPhysicalPage: number;
    inputHash: string;
    extraction: { objects: unknown[] };
  };
  expect(chunkOnePayload).toMatchObject({
    startPhysicalPage: 1,
    endPhysicalPage: 1,
  });
  expect(chunkOnePayload.inputHash).toMatch(/^[0-9a-f]{16,}$/);
  expect(chunkOnePayload.extraction.objects).toHaveLength(4);
  expect(
    db
      .prepare(
        `SELECT count(*) AS n FROM parse_checkpoints WHERE job_id='job-1' AND item_key='chapter:chapter-1:stage1:chunk:2'`,
      )
      .get()?.n,
  ).toBe(0);

  await run(gateway, 2);
  const extractCalls = calls.filter((call) =>
    call.prompt.includes('Task prep-extract'),
  );
  expect(
    extractCalls.filter((call) => call.prompt.includes('[Page 1]')),
  ).toHaveLength(1);
  const chunkTwoCalls = extractCalls.filter((call) =>
    call.prompt.includes('[Page 2]'),
  );
  expect(chunkTwoCalls).toHaveLength(2);
  expect(extractCalls).toHaveLength(3);
  const chunkTwoCall = chunkTwoCalls[0]!;
  expect(chunkTwoCalls[0]!.requestId).toBe(chunkTwoCalls[1]!.requestId);
  expect(chunkTwoCall.requestId).toContain(
    'job-1_chapter-1_prep-extract-chapter_chunk2_',
  );
  const pageOneCall = extractCalls.find((call) =>
    call.prompt.includes('[Page 1]'),
  )!;
  expect(pageOneCall.requestId).toContain(
    'job-1_chapter-1_prep-extract-chapter_chunk1_',
  );
  expect(pageOneCall.requestId).toContain(chunkOnePayload.inputHash);
  expect(chunkTwoCall.requestId).not.toBe(pageOneCall.requestId);

  const chunkTwoRow = db
    .prepare(
      `SELECT status, payload_json FROM parse_checkpoints WHERE job_id='job-1' AND stage='prep' AND item_key='chapter:chapter-1:stage1:chunk:2'`,
    )
    .get() as { status: string; payload_json: string };
  expect(chunkTwoRow.status).toBe('completed');
  const chunkTwoPayload = JSON.parse(chunkTwoRow.payload_json) as {
    startPhysicalPage: number;
    endPhysicalPage: number;
    inputHash: string;
  };
  expect(chunkTwoPayload).toMatchObject({
    startPhysicalPage: 2,
    endPhysicalPage: 2,
  });
  expect(chunkTwoPayload.inputHash).not.toBe(chunkOnePayload.inputHash);
  expect(chunkTwoCall.requestId).toContain(chunkTwoPayload.inputHash);
  expect(
    db
      .prepare(
        `SELECT status FROM parse_checkpoints WHERE job_id='job-1' AND stage='prep' AND item_key='chapter:chapter-1:stage1'`,
      )
      .get(),
  ).toEqual({ status: 'completed' });
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get('chapter-1'),
  ).toEqual({ status: 'ready' });
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM knowledge_objects WHERE chapter_id='chapter-1' AND is_orphaned=0",
      )
      .get()?.n,
  ).toBe(6);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE chapter_id='chapter-1'",
      )
      .get()?.n,
  ).toBe(8);
  expect(
    calls.some((call) => call.prompt.includes('Task prep-structure')),
  ).toBe(true);
  expect(
    calls.some((call) => call.prompt.includes('Task prep-questions')),
  ).toBe(true);
  expect(
    calls.some((call) => call.prompt.includes('Task prep-cluster-questions')),
  ).toBe(false);
});

it('reuses the persisted stage 2 structure when question generation fails', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const calls: Call[] = [];
  let questionFailures = 0;
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-questions') && questionFailures === 0) {
      questionFailures += 1;
      throw hardTimeout();
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  expect(
    db
      .prepare(
        'SELECT status, error_code FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({ status: 'failed', error_code: 'TIMEOUT' });
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-extract')),
  ).toHaveLength(1);
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-structure')),
  ).toHaveLength(1);
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-questions')),
  ).toHaveLength(1);
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-qc')),
  ).toHaveLength(0);
  const structureRow = db
    .prepare(
      `SELECT status, payload_json FROM parse_checkpoints WHERE job_id='job-1' AND stage='prep' AND item_key='chapter:chapter-1:stage2-structure'`,
    )
    .get() as { status: string; payload_json: string };
  expect(structureRow.status).toBe('completed');
  const structurePayload = JSON.parse(structureRow.payload_json) as {
    clusters: { claim: string }[];
    edges: unknown[];
    questions: unknown[];
  };
  expect(structurePayload.clusters[0]?.claim).toBe('主动回忆有助于巩固记忆。');
  expect(structurePayload.edges).toEqual([]);
  expect(structurePayload.questions).toEqual([]);
  expect(
    db
      .prepare(
        `SELECT status FROM parse_checkpoints WHERE job_id='job-1' AND stage='prep' AND item_key='chapter:chapter-1:stage2'`,
      )
      .get(),
  ).toEqual({ status: 'failed' });

  await run(gateway, 2);
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-extract')),
  ).toHaveLength(1);
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-structure')),
  ).toHaveLength(1);
  const questionCalls = calls.filter((call) =>
    call.prompt.includes('Task prep-questions'),
  );
  expect(questionCalls).toHaveLength(2);
  expect(questionCalls[0]!.requestId).toBe(questionCalls[1]!.requestId);
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-qc')),
  ).toHaveLength(1);
  expect(
    db
      .prepare(
        'SELECT status, total_objects FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({ status: 'ready', total_objects: 3 });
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
  expect(
    db
      .prepare(
        `SELECT status FROM parse_checkpoints WHERE job_id='job-1' AND stage='prep' AND item_key='chapter:chapter-1:stage2'`,
      )
      .get(),
  ).toEqual({ status: 'completed' });
  expect(
    db
      .prepare(
        `SELECT status FROM parse_checkpoints WHERE job_id='job-1' AND stage='qc' AND item_key='chapter:chapter-1:qc'`,
      )
      .get(),
  ).toEqual({ status: 'completed' });
});

it('repairs failed questions with prep-questions without regenerating structure', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const calls: Call[] = [];
  let qcCalls = 0;
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-qc')) {
      qcCalls += 1;
      const answer = prepAnswer(prompt);
      if (qcCalls === 1 && 'verdicts' in answer && answer.verdicts) {
        const verdict = answer.verdicts.find(
          (item) => item.questionKey === 'check',
        )!;
        verdict.answerableFromBook = false;
      }
      return answer;
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-structure')),
  ).toHaveLength(1);
  const questionCalls = calls.filter((call) =>
    call.prompt.includes('Task prep-questions'),
  );
  expect(questionCalls).toHaveLength(2);
  expect(questionCalls[1]!.prompt).toContain('repairFailures');
  expect(questionCalls[1]!.prompt).toContain('Task prep-questions');
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-qc')),
  ).toHaveLength(2);
  expect(
    calls.some((call) => call.prompt.includes('Task prep-cluster-questions')),
  ).toBe(false);
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get('chapter-1'),
  ).toEqual({ status: 'ready' });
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
});

it('gives schema correction calls a distinct request suffix', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const calls: Call[] = [];
  let malformed = false;
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-extract') && !malformed) {
      malformed = true;
      return { objects: 'invalid' };
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  const extractCalls = calls.filter((call) =>
    call.prompt.includes('Task prep-extract'),
  );
  expect(extractCalls).toHaveLength(2);
  expect(extractCalls[1]!.prompt).toContain('Correct validation errors');
  expect(extractCalls[1]!.requestId).not.toBe(extractCalls[0]!.requestId);
  expect(
    extractCalls[1]!.requestId.startsWith(extractCalls[0]!.requestId),
  ).toBe(true);
  expect(extractCalls[1]!.requestId.length).toBeGreaterThan(
    extractCalls[0]!.requestId.length,
  );
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get('chapter-1'),
  ).toEqual({ status: 'ready' });
});

it.each([
  ['Chinese', '本章考察了哪些遗传证据，又提出了怎样的能力假说？'],
  ['English', 'In this chapter, what evidence does the author propose?'],
])(
  'drops %s meta-narrative pre-reading stems without repair and keeps chapter ready',
  async (_language, metaStem) => {
    const { db, run } = setupPipeline([sourceText]);
    const calls: Call[] = [];
    const gateway = makeGateway((prompt) => {
      if (prompt.includes('Task prep-questions')) {
        const answer = prepAnswer(prompt);
        if ('questions' in answer && answer.questions) {
          const warmup = answer.questions.find(
            (question) => question.questionType === 'pre_reading',
          );
          if (warmup) warmup.stem = metaStem;
        }
        return answer;
      }
      return prepAnswer(prompt);
    }, calls);
    await run(gateway, 1);
    const questionCalls = calls.filter((call) =>
      call.prompt.includes('Task prep-questions'),
    );
    expect(questionCalls).toHaveLength(1);
    expect(
      db
        .prepare("SELECT stem FROM questions WHERE question_type='pre_reading'")
        .all(),
    ).toEqual([]);
    expect(
      db
        .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
        .get('chapter-1'),
    ).toEqual({ status: 'ready' });
  },
);

it('drops a pre-reading question that uses meta-narrative framing without repair or partial status', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const calls: Call[] = [];
  const metaStem = '本节作者提出了怎样的假说？';
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-questions')) {
      const answer = prepAnswer(prompt);
      if ('questions' in answer && answer.questions)
        for (const question of answer.questions)
          if (question.questionType === 'pre_reading') question.stem = metaStem;
      return answer;
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-questions')),
  ).toHaveLength(1);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE question_type='pre_reading'",
      )
      .get()?.n,
  ).toBe(0);
  expect(
    JSON.stringify(db.prepare('SELECT stem FROM questions').all()),
  ).not.toContain(metaStem);
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get('chapter-1'),
  ).toEqual({ status: 'ready' });
});

it('drops a pre-reading question rejected by semantic QC without repair and keeps chapter ready', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const calls: Call[] = [];
  let qcCalls = 0;
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-qc')) {
      qcCalls++;
      const answer = prepAnswer(prompt);
      if ('verdicts' in answer && answer.verdicts) {
        const verdict = answer.verdicts.find(
          (item) => item.questionKey === 'warmup',
        );
        if (verdict) {
          verdict.guessableBeforeReading = false;
          verdict.reason = 'Requires reading the chapter first.';
        }
      }
      return answer;
    }
    if (prompt.includes('Task prep-questions')) {
      const answer = prepAnswer(prompt);
      if (
        'questions' in answer &&
        answer.questions &&
        !prompt.includes('repairFailures')
      ) {
        const warmup = answer.questions.find(
          (question) =>
            question.questionType === 'pre_reading' &&
            question.questionKey === 'warmup',
        );
        if (warmup) warmup.stem = '为什么间隔练习更有效？';
      }
      return answer;
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  expect(qcCalls).toBe(1);
  expect(
    calls.find((call) => call.prompt.includes('repairFailures')),
  ).toBeUndefined();
  expect(
    db
      .prepare("SELECT stem FROM questions WHERE question_type='pre_reading'")
      .all(),
  ).toEqual([]);
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get('chapter-1'),
  ).toEqual({ status: 'ready' });
});

it('drops a pre-reading question whose semantic QC fails and leaves non-pre-reading questions intact', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const calls: Call[] = [];
  let qcCalls = 0;
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-qc')) {
      qcCalls++;
      const answer = prepAnswer(prompt);
      if ('verdicts' in answer && answer.verdicts)
        for (const verdict of answer.verdicts)
          if (verdict.questionKey === 'warmup') {
            verdict.guessableBeforeReading = false;
            verdict.reason = 'Not guessable before reading.';
          }
      return answer;
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  expect(qcCalls).toBe(1);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE question_type='pre_reading'",
      )
      .get()?.n,
  ).toBe(0);
  expect(db.prepare('SELECT count(*) AS n FROM questions').get()?.n).toBe(4);
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get('chapter-1'),
  ).toEqual({ status: 'ready' });
});

it('repairs a cluster checkpoint rejected by semantic QC as not textAnswerable and adopts the rewrite when retry passes', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const calls: Call[] = [];
  let qcCalls = 0;
  const drawingStem = '请画一张人类记忆演化图并说明每一层画法。';
  const rewrittenStem = '主动回忆为何能比被动重读更有效巩固记忆？';
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-qc')) {
      qcCalls++;
      const answer = prepAnswer(prompt);
      if (qcCalls === 1 && 'verdicts' in answer && answer.verdicts) {
        const verdict = answer.verdicts.find(
          (item) => item.questionKey === 'check',
        );
        if (verdict) {
          verdict.textAnswerable = false;
          verdict.reason = 'Requires drawing a diagram instead of plain text.';
        }
      }
      return answer;
    }
    if (prompt.includes('Task prep-questions')) {
      const answer = prepAnswer(prompt);
      if ('questions' in answer && answer.questions) {
        const check = answer.questions.find(
          (question) => question.questionKey === 'check',
        );
        if (check)
          check.stem = prompt.includes('repairFailures')
            ? rewrittenStem
            : drawingStem;
      }
      return answer;
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  expect(qcCalls).toBe(2);
  const repairCall = calls.find((call) =>
    call.prompt.includes('repairFailures'),
  );
  expect(repairCall?.prompt).toContain(
    'Requires drawing a diagram instead of plain text.',
  );
  expect(repairCall?.prompt).toContain('textAnswerable=false');
  expect(
    db
      .prepare(
        "SELECT stem FROM questions WHERE question_type='cluster_checkpoint'",
      )
      .all(),
  ).toEqual([{ stem: rewrittenStem }]);
  expect(
    db
      .prepare('SELECT count(*) AS n FROM argument_clusters WHERE chapter_id=?')
      .get('chapter-1')?.n,
  ).toBe(1);
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get('chapter-1'),
  ).toEqual({ status: 'ready' });
});

it('retains the repaired question and its cluster when only textAnswerable remains false after repair', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const calls: Call[] = [];
  let qcCalls = 0;
  const drawingStem = '请画出记忆巩固流程表并列举全部四个要素。';
  const borderlineRewrite = '请依次说明主动回忆、练习与记忆巩固之间的关系。';
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-qc')) {
      qcCalls++;
      const answer = prepAnswer(prompt);
      if ('verdicts' in answer && answer.verdicts) {
        const verdict = answer.verdicts.find(
          (item) => item.questionKey === 'check',
        );
        if (verdict) {
          verdict.textAnswerable = false;
          verdict.reason = 'Still slightly borderline for short prose.';
        }
      }
      return answer;
    }
    if (prompt.includes('Task prep-questions')) {
      const answer = prepAnswer(prompt);
      if ('questions' in answer && answer.questions) {
        const check = answer.questions.find(
          (question) => question.questionKey === 'check',
        );
        if (check)
          check.stem = prompt.includes('repairFailures')
            ? borderlineRewrite
            : drawingStem;
      }
      return answer;
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  expect(qcCalls).toBe(2);
  expect(
    calls.filter((call) => call.prompt.includes('Task prep-questions')),
  ).toHaveLength(2);
  expect(
    db
      .prepare(
        "SELECT stem FROM questions WHERE question_type='cluster_checkpoint'",
      )
      .all(),
  ).toEqual([{ stem: borderlineRewrite }]);
  expect(
    db
      .prepare('SELECT count(*) AS n FROM argument_clusters WHERE chapter_id=?')
      .get('chapter-1')?.n,
  ).toBe(1);
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get('chapter-1'),
  ).toEqual({ status: 'ready' });
});

it('drops the cluster checkpoint question while keeping its cluster when a hard QC error accompanies textAnswerable=false after repair', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const calls: Call[] = [];
  let qcCalls = 0;
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-qc')) {
      qcCalls++;
      const answer = prepAnswer(prompt);
      if ('verdicts' in answer && answer.verdicts) {
        const verdict = answer.verdicts.find(
          (item) => item.questionKey === 'check',
        );
        if (verdict) {
          verdict.textAnswerable = false;
          verdict.answerableFromBook = false;
          verdict.reason = 'Requires drawing and outside-book facts.';
        }
      }
      return answer;
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  // 3rd QC call verifies the fallback single_checkpoint generated when 0 cluster_checkpoints pass.
  expect(qcCalls).toBe(3);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE question_type='cluster_checkpoint'",
      )
      .get()?.n,
  ).toBe(0);
  expect(
    db
      .prepare('SELECT count(*) AS n FROM argument_clusters WHERE chapter_id=?')
      .get('chapter-1')?.n,
  ).toBe(1);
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
});

it('regenerates only questions for questions_only while preserving structure and history', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const calls: Call[] = [];
  const gateway = makeGateway((prompt) => prepAnswer(prompt), calls);
  await run(gateway, 1);
  const objects = () =>
    db.prepare('SELECT * FROM knowledge_objects ORDER BY id').all();
  const clusters = () =>
    db.prepare('SELECT * FROM argument_clusters ORDER BY id').all();
  const units = () =>
    db.prepare('SELECT * FROM reading_units ORDER BY id').all();
  const oldQuestions = db.prepare('SELECT id FROM questions ORDER BY id').all();
  const objectsBefore = objects();
  const clustersBefore = clusters();
  const unitsBefore = units();
  const { objectId: _objectId, clusterId } = {
    objectId: String(
      (objectsBefore[0] as { id?: string } | undefined)?.id ?? '',
    ),
    clusterId: String(
      (clustersBefore[0] as { id?: string } | undefined)?.id ?? '',
    ),
  };
  db.prepare(
    `INSERT INTO notes(id,book_id,chapter_id,type,body,anchor_kind,created_at,updated_at)
     VALUES('note-1','book-1','chapter-1','margin','锚定笔记','book','now','now')`,
  ).run();
  db.prepare(
    `INSERT INTO learning_sessions(id,book_id,chapter_id,stage,started_at,updated_at)
     VALUES('chapter-1','book-1','chapter-1','post_apply','now','now')`,
  ).run();
  db.prepare(
    `INSERT INTO learning_events(id,session_id,book_id,chapter_id,cluster_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,answer_text,started_at,local_day,created_at)
     VALUES('event-1','chapter-1','book-1','chapter-1',?,?,'checkpoint','manual','{"stem":"旧题"}','我的回答','now','today','now')`,
  ).run(
    clusterId,
    JSON.stringify([
      String((objectsBefore[0] as { id?: string } | undefined)?.id ?? ''),
    ]),
  );
  db.prepare(
    `INSERT INTO review_items(id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,created_at,updated_at)
     VALUES(?,?,?,'{}','now','partial','hard','now','now')`,
  ).run(
    String((objectsBefore[0] as { id?: string } | undefined)?.id ?? ''),
    'book-1',
    String((objectsBefore[0] as { id?: string } | undefined)?.id ?? ''),
  );
  const historyRows = () =>
    ['notes', 'learning_events', 'review_items'].map((table) =>
      db.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),
    );
  const historyBefore = historyRows();
  const before = calls.length;
  await run(gateway, 2, { jobId: 'job-2', questionsOnly: true });
  const rerunCalls = calls.slice(before);
  expect(
    rerunCalls.some((call) => call.prompt.includes('Task prep-extract')),
  ).toBe(false);
  expect(
    rerunCalls.some((call) => call.prompt.includes('Task prep-structure')),
  ).toBe(false);
  expect(
    rerunCalls.filter((call) => call.prompt.includes('Task prep-questions')),
  ).toHaveLength(1);
  expect(
    rerunCalls.filter((call) => call.prompt.includes('Task prep-qc')),
  ).toHaveLength(1);
  expect(objects()).toEqual(objectsBefore);
  expect(clusters()).toEqual(clustersBefore);
  expect(units()).toEqual(unitsBefore);
  expect(historyRows()).toEqual(historyBefore);
  const regenerated = db
    .prepare('SELECT id FROM questions ORDER BY id')
    .all() as Array<{ id: string }>;
  expect(regenerated).toHaveLength(5);
  const oldIds = new Set(
    oldQuestions.map((row) => String((row as { id: string }).id)),
  );
  expect(regenerated.every((row) => !oldIds.has(row.id))).toBe(true);
  expect(
    db
      .prepare(
        'SELECT status,prep_mode FROM chapter_prep_states WHERE chapter_id=?',
      )
      .get('chapter-1'),
  ).toEqual({ status: 'ready', prep_mode: 'full' });
  expect(
    db
      .prepare('SELECT count(*) AS n FROM questions WHERE cluster_id=?')
      .get(clusterId)?.n,
  ).toBe(1);
});

it('recomputes a persisted chunk when its input hash no longer matches', async () => {
  const { db, run } = setupPipeline([longPage(), longPage()]);
  const calls: Call[] = [];
  let failChunkTwo = true;
  const gateway = makeGateway((prompt) => {
    const page = Number(prompt.match(/\[Page (\d+)\]/)?.[1]);
    if (prompt.includes('Task prep-extract') && page === 2 && failChunkTwo) {
      failChunkTwo = false;
      throw hardTimeout();
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  const changed = `${sourceText} ${'changed '.repeat(1000)}`;
  db.prepare(
    `UPDATE book_pages SET canonical_text=?, char_count=? WHERE book_id='book-1' AND physical_page=1`,
  ).run(changed, changed.length);
  await run(gateway, 2);
  const extractCalls = calls.filter((call) =>
    call.prompt.includes('Task prep-extract'),
  );
  expect(
    extractCalls.filter((call) => call.prompt.includes('[Page 1]')),
  ).toHaveLength(2);
  expect(
    extractCalls.filter((call) => call.prompt.includes('[Page 2]')),
  ).toHaveLength(2);
  expect(extractCalls).toHaveLength(4);
  expect(
    db
      .prepare('SELECT status FROM chapter_prep_states WHERE chapter_id=?')
      .get('chapter-1'),
  ).toEqual({ status: 'ready' });
});

it('sorts stage 1 reading units strictly by start anchor (then end anchor) before assigning unit_index', async () => {
  const page1 = 'First sentence opens chapter. Second sentence continues idea.';
  const page2 = 'Third sentence closes chapter.';
  const { db, run } = setupPipeline([page1, page2]);
  const calls: Call[] = [];
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-extract')) {
      return {
        readingUnits: [
          {
            title: 'Page 2 unit',
            startAnchor: { physicalPage: 2, quote: 'Third sentence' },
            endAnchor: { physicalPage: 2, quote: 'closes chapter.' },
          },
          {
            title: 'Page 1 wider unit',
            startAnchor: { physicalPage: 1, quote: 'First sentence' },
            endAnchor: { physicalPage: 1, quote: 'Second sentence' },
          },
          {
            title: 'Page 1 later offset',
            startAnchor: { physicalPage: 1, quote: 'Second sentence' },
            endAnchor: { physicalPage: 1, quote: 'continues idea.' },
          },
          {
            title: 'Page 1 shorter unit',
            startAnchor: { physicalPage: 1, quote: 'First sentence' },
            endAnchor: { physicalPage: 1, quote: 'opens chapter.' },
          },
        ],
        objects: ['Concept A', 'Concept B', 'Concept C'].map(
          (statement, index) => ({
            statement,
            objectKey: `o${index}`,
            objectType: 'concept',
            importance: 5 - index,
            anchors: [{ physicalPage: 1, quote: 'First sentence' }],
          }),
        ),
        edges: [],
      };
    }
    if (prompt.includes('Task prep-structure'))
      return { clusters: [], edges: [] };
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!);
    if (prompt.includes('Task prep-qc')) {
      return {
        verdicts: input.questions.map((q: { questionKey: string }) => ({
          questionKey: q.questionKey,
          answerableFromBook: true,
          noAnswerLeakage: true,
          guessableBeforeReading: true,
          textAnswerable: true,
          reason: 'ok',
        })),
      };
    }
    const objId = input.objects[0].objectId;
    return {
      questions: [
        {
          questionKey: 'warmup',
          questionType: 'pre_reading',
          stem: 'What might happen?',
          answerPoints: [{ objectId: objId, text: 'ans' }],
          coverageObjectIds: [objId],
          evidenceAnchors: [{ physicalPage: 1, quote: 'First sentence' }],
        },
        {
          questionKey: 'single',
          questionType: 'single_checkpoint',
          stem: 'Explain the idea.',
          answerPoints: [{ objectId: objId, text: 'ans' }],
          coverageObjectIds: [objId],
          evidenceAnchors: [{ physicalPage: 1, quote: 'First sentence' }],
        },
        ...input.objects.map((object: { objectId: string }, index: number) => ({
          questionKey: `v${index}`,
          questionType: 'variant',
          stem: `Variant ${index}?`,
          answerPoints: [{ objectId: object.objectId, text: 'ans' }],
          coverageObjectIds: [object.objectId],
          evidenceAnchors: [{ physicalPage: 1, quote: 'First sentence' }],
        })),
      ],
    };
  }, calls);
  await run(gateway, 1);
  const units = db
    .prepare(
      'SELECT id, unit_index, title, start_physical_page, end_physical_page FROM reading_units ORDER BY unit_index',
    )
    .all();
  expect(units).toEqual([
    {
      id: 'chapter-1_u0',
      unit_index: 0,
      title: 'Page 1 shorter unit',
      start_physical_page: 1,
      end_physical_page: 1,
    },
    {
      id: 'chapter-1_u1',
      unit_index: 1,
      title: 'Page 1 wider unit',
      start_physical_page: 1,
      end_physical_page: 1,
    },
    {
      id: 'chapter-1_u2',
      unit_index: 2,
      title: 'Page 1 later offset',
      start_physical_page: 1,
      end_physical_page: 1,
    },
    {
      id: 'chapter-1_u3',
      unit_index: 3,
      title: 'Page 2 unit',
      start_physical_page: 2,
      end_physical_page: 2,
    },
  ]);
});

it('sorts stage 2 argument clusters strictly by earliest anchor (then end anchor, importance desc) and assigns continuous cluster_seq', async () => {
  const page1 = 'Alpha opens the proof. Beta refines the mechanism.';
  const page2 = 'Gamma concludes the argument.';
  const { db, run } = setupPipeline([page1, page2]);
  const calls: Call[] = [];
  const gateway = makeGateway((prompt) => {
    const input = JSON.parse(prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!);
    if (prompt.includes('Task prep-extract')) {
      return {
        readingUnits: [
          {
            title: 'U1',
            startAnchor: { physicalPage: 1, quote: 'Alpha opens' },
            endAnchor: { physicalPage: 2, quote: 'concludes the argument.' },
          },
        ],
        objects: ['Obj 1', 'Obj 2', 'Obj 3'].map((statement, index) => ({
          statement,
          objectKey: `o${index}`,
          objectType: 'concept',
          importance: 5,
          anchors: [{ physicalPage: 1, quote: 'Alpha opens' }],
        })),
        edges: [],
      };
    }
    if (prompt.includes('Task prep-qc')) {
      return {
        verdicts: input.questions.map((q: { questionKey: string }) => ({
          questionKey: q.questionKey,
          answerableFromBook: true,
          noAnswerLeakage: q.questionKey !== 'q_beta',
          guessableBeforeReading: true,
          textAnswerable: true,
          reason: q.questionKey === 'q_beta' ? 'leaks answer' : 'ok',
        })),
      };
    }
    const objIds: string[] = input.objects.map(
      (object: { objectId: string }) => object.objectId,
    );
    if (prompt.includes('Task prep-structure')) {
      return {
        clusters: [
          {
            clusterKey: 'c_page2_high',
            claim: 'Page 2 high importance claim',
            importance: 5,
            childObjectIds: objIds,
            unitIds: input.units.map((u: { unitId: string }) => u.unitId),
            anchors: [{ physicalPage: 2, quote: 'Gamma concludes' }],
          },
          {
            clusterKey: 'c_page1_alpha_low',
            claim: 'Page 1 alpha low importance claim',
            importance: 3,
            childObjectIds: objIds,
            unitIds: input.units.map((u: { unitId: string }) => u.unitId),
            anchors: [{ physicalPage: 1, quote: 'Alpha opens' }],
          },
          {
            clusterKey: 'c_page1_alpha_high',
            claim: 'Page 1 alpha high importance claim',
            importance: 5,
            childObjectIds: objIds,
            unitIds: input.units.map((u: { unitId: string }) => u.unitId),
            anchors: [{ physicalPage: 1, quote: 'Alpha opens' }],
          },
          {
            clusterKey: 'c_page1_alpha_wider',
            claim: 'Page 1 alpha wider span claim',
            importance: 5,
            childObjectIds: objIds,
            unitIds: input.units.map((u: { unitId: string }) => u.unitId),
            anchors: [
              { physicalPage: 1, quote: 'Alpha opens the proof.' },
              { physicalPage: 1, quote: 'Beta refines the mechanism.' },
            ],
          },
          {
            clusterKey: 'c_page1_beta',
            claim: 'Page 1 beta mid claim',
            importance: 4,
            childObjectIds: objIds,
            unitIds: input.units.map((u: { unitId: string }) => u.unitId),
            anchors: [{ physicalPage: 1, quote: 'Beta refines' }],
          },
        ],
        edges: [],
      };
    }
    return {
      questions: [
        {
          questionKey: 'warmup',
          questionType: 'pre_reading',
          stem: 'What might happen?',
          answerPoints: [{ objectId: objIds[0], text: 'ans' }],
          coverageObjectIds: [objIds[0]],
          evidenceAnchors: [{ physicalPage: 1, quote: 'Alpha opens' }],
        },
        ...(input.clusters ?? []).map((cluster: { clusterKey: string }) => ({
          questionKey:
            cluster.clusterKey === 'c_page1_beta'
              ? 'q_beta'
              : `q_${cluster.clusterKey}`,
          questionType: 'cluster_checkpoint',
          clusterKey: cluster.clusterKey,
          stem: `Explain ${cluster.clusterKey}`,
          answerPoints: objIds.map((objectId) => ({ objectId, text: 'ans' })),
          coverageObjectIds: objIds,
          evidenceAnchors: [{ physicalPage: 1, quote: 'Alpha opens' }],
        })),
        ...objIds.map((objectId, index) => ({
          questionKey: `v${index}`,
          questionType: 'variant',
          stem: `Variant ${index}?`,
          answerPoints: [{ objectId, text: 'ans' }],
          coverageObjectIds: [objectId],
          evidenceAnchors: [{ physicalPage: 1, quote: 'Alpha opens' }],
        })),
      ],
    };
  }, calls);
  await run(gateway, 1);
  expect(
    db
      .prepare(
        'SELECT status, total_clusters, usable_clusters, error_code FROM chapter_prep_states',
      )
      .get(),
  ).toMatchObject({
    status: 'partial_available',
    total_clusters: 5,
    usable_clusters: 4,
  });
  const rows = db
    .prepare(
      'SELECT cluster_seq, claim, importance FROM argument_clusters ORDER BY cluster_seq',
    )
    .all();
  // D75: c_page1_beta's checkpoint question is rejected by QC, yet all 5 clusters persist with contiguous cluster_seq 0..4.
  expect(rows).toEqual([
    {
      cluster_seq: 0,
      claim: 'Page 1 alpha high importance claim',
      importance: 5,
    },
    {
      cluster_seq: 1,
      claim: 'Page 1 alpha low importance claim',
      importance: 3,
    },
    {
      cluster_seq: 2,
      claim: 'Page 1 alpha wider span claim',
      importance: 5,
    },
    {
      cluster_seq: 3,
      claim: 'Page 1 beta mid claim',
      importance: 4,
    },
    {
      cluster_seq: 4,
      claim: 'Page 2 high importance claim',
      importance: 5,
    },
  ]);
});

it('persists pre_reading_map_json from v4 questions+stance, drops failing stance, and preserves old map on questions_only rerun', async () => {
  const { db, run } = setupPipeline([sourceText]);
  const stance = {
    questionKey: 'stance-1',
    stem: '反复重读和自我测试哪个更能留住记忆？',
    options: [
      { key: 'A', label: '反复重读' },
      { key: 'B', label: '自我测试' },
      { key: 'C', label: '暂无直觉' },
    ],
  };
  const calls: Call[] = [];
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-questions')) {
      const answer = prepAnswer(prompt) as Record<string, unknown>;
      const qs = (answer.questions as Array<Record<string, unknown>>) ?? [];
      const base = qs.find((q) => q.questionType === 'pre_reading')!;
      return {
        questions: [
          ...qs.filter((q) => q.questionType !== 'pre_reading'),
          { ...base, questionKey: 'pr-1', stem: '为什么回忆比反复看更费力？' },
          { ...base, questionKey: 'pr-2', stem: '多久回顾一次最合适？' },
        ],
        stance,
      };
    }
    if (prompt.includes('Task prep-qc')) {
      const answer = prepAnswer(prompt) as {
        verdicts: Array<Record<string, unknown>>;
      };
      expect(prompt).toContain('stance-1');
      return {
        verdicts: [
          ...answer.verdicts,
          {
            questionKey: 'stance-1',
            answerableFromBook: true,
            noAnswerLeakage: true,
            guessableBeforeReading: true,
            textAnswerable: true,
            reason: null,
          },
        ],
      };
    }
    return prepAnswer(prompt);
  }, calls);
  await run(gateway, 1);
  const row = db
    .prepare(
      'SELECT status, pre_reading_map_json FROM chapter_prep_states WHERE chapter_id=?',
    )
    .get('chapter-1') as { status: string; pre_reading_map_json: string };
  expect(row.status).toBe('ready');
  const map = JSON.parse(row.pre_reading_map_json);
  expect(map.schemaVer).toBe(1);
  expect(map.promptVersion).toBe('prep-questions.v5');
  expect(map.questions).toHaveLength(2);
  expect(map.stance).toEqual(stance);
  expect(
    db
      .prepare(
        "SELECT count(*) AS n FROM questions WHERE question_type='pre_reading'",
      )
      .get()?.n,
  ).toBe(2);

  // Rerun questions_only with no pre_reading questions and no stance: old map must be preserved.
  const rerunGateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-questions')) {
      const answer = prepAnswer(prompt) as {
        questions: Array<Record<string, unknown>>;
      };
      return {
        questions: answer.questions.filter(
          (q) => q.questionType !== 'pre_reading',
        ),
        stance: null,
      };
    }
    return prepAnswer(prompt);
  }, []);
  await run(rerunGateway, 2, { questionsOnly: true });
  const afterRerun = db
    .prepare(
      'SELECT status, pre_reading_map_json FROM chapter_prep_states WHERE chapter_id=?',
    )
    .get('chapter-1') as { status: string; pre_reading_map_json: string };
  expect(afterRerun.status).toBe('ready');
  expect(JSON.parse(afterRerun.pre_reading_map_json)).toEqual(map);

  // Separate chapter/db: failing stance QC sets stance=null without affecting status.
  const second = setupPipeline([sourceText]);
  const badStanceGateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-questions')) {
      const answer = prepAnswer(prompt) as Record<string, unknown>;
      return { ...answer, stance };
    }
    if (prompt.includes('Task prep-qc')) {
      const answer = prepAnswer(prompt) as {
        verdicts: Array<Record<string, unknown>>;
      };
      return {
        verdicts: [
          ...answer.verdicts,
          {
            questionKey: 'stance-1',
            answerableFromBook: true,
            noAnswerLeakage: false,
            guessableBeforeReading: true,
            textAnswerable: true,
            reason: 'leaks answer',
          },
        ],
      };
    }
    return prepAnswer(prompt);
  }, []);
  await second.run(badStanceGateway, 1);
  const badRow = second.db
    .prepare(
      'SELECT status, pre_reading_map_json FROM chapter_prep_states WHERE chapter_id=?',
    )
    .get('chapter-1') as { status: string; pre_reading_map_json: string };
  expect(badRow.status).toBe('ready');
  const badMap = JSON.parse(badRow.pre_reading_map_json);
  expect(badMap.stance).toBeNull();
  expect(badMap.questions).toHaveLength(1);
});

it('injects cognitiveArchetype into prep-questions (full, questions_only, repair) and cognitiveArchetype + clusterSizes into prep-qc-chapter alongside stance', async () => {
  const { db, run } = setupPipeline([sourceText]);
  db.prepare(
    `UPDATE books SET cognitive_archetype = 'system_tech' WHERE id = 'book-1'`,
  ).run();
  const stance = {
    questionKey: 'stance-1',
    stem: 'Before reading, how would you trade off recall effort?',
    options: [
      { key: 'A', label: 'Prefer effortless rereading' },
      { key: 'B', label: 'Prefer active retrieval' },
      { key: 'C', label: '暂无直觉' },
    ],
  };
  const calls: Call[] = [];
  let firstQc = true;
  const gateway = makeGateway((prompt) => {
    if (prompt.includes('Task prep-questions')) {
      const answer = prepAnswer(prompt) as {
        questions: Array<Record<string, unknown>>;
      };
      return { ...answer, stance };
    }
    if (prompt.includes('Task prep-qc') && firstQc) {
      firstQc = false;
      const answer = prepAnswer(prompt) as {
        verdicts: Array<Record<string, unknown>>;
      };
      return {
        verdicts: answer.verdicts.map((v) =>
          v.questionKey === 'check'
            ? {
                ...v,
                textAnswerable: false,
                reason: '缺少作答维度骨架',
              }
            : v,
        ),
      };
    }
    return prepAnswer(prompt);
  }, calls);

  await run(gateway, 1);

  const parseInput = (prompt: string) =>
    JSON.parse(
      prompt.slice(prompt.indexOf('INPUT JSON\n') + 'INPUT JSON\n'.length),
    ) as Record<string, unknown>;

  const questionCalls = calls.filter((c) =>
    c.prompt.includes('Task prep-questions'),
  );
  // Full call + repair call.
  expect(questionCalls.length).toBeGreaterThanOrEqual(2);
  for (const call of questionCalls) {
    expect(parseInput(call.prompt).cognitiveArchetype).toBe('system_tech');
  }
  const repairCall = questionCalls.find((c) =>
    Boolean(parseInput(c.prompt).repairFailures),
  );
  expect(repairCall).toBeDefined();
  expect(parseInput(repairCall!.prompt).cognitiveArchetype).toBe('system_tech');

  const qcCalls = calls.filter((c) => c.prompt.includes('Task prep-qc'));
  expect(qcCalls.length).toBeGreaterThanOrEqual(1);
  const firstQcInput = parseInput(qcCalls[0]!.prompt);
  expect(firstQcInput.cognitiveArchetype).toBe('system_tech');
  expect(firstQcInput.stance).toEqual(stance);
  expect(firstQcInput.clusterSizes).toMatchObject({ current: 3 });

  // Rerun questions_only after archetype changes to 'methodology'.
  db.prepare(
    `UPDATE books SET cognitive_archetype = 'methodology' WHERE id = 'book-1'`,
  ).run();
  const rerunCalls: Call[] = [];
  await run(
    makeGateway((prompt) => prepAnswer(prompt), rerunCalls),
    1,
    {
      jobId: 'job-2',
      questionsOnly: true,
    },
  );
  const rerunQuestionCall = rerunCalls.find((c) =>
    c.prompt.includes('Task prep-questions'),
  );
  expect(rerunQuestionCall).toBeDefined();
  expect(parseInput(rerunQuestionCall!.prompt).cognitiveArchetype).toBe(
    'methodology',
  );
});
