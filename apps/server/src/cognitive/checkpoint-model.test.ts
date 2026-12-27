import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  createManualClock,
  VERDICT_FINALIZING_STATUS,
  VERDICT_RETRY_STATUS,
  type CheckpointStreamEvent,
  type GatewayStreamEvent,
} from '@qiandu/shared';
import { openDatabase } from '../db/database.ts';
import type { ModelGatewayService } from '../models/gateway-service.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { checkpointModel } from './checkpoint-model.ts';
import { createCheckpointStore } from './checkpoint-store.ts';

const source = 'Memory becomes more durable through repeated retrieval.';
const nudge = '回答大段接近原文摘抄，试着用自己的话概括效果更好';
const dirs: string[] = [];
const openDatabases: Array<{ close(): void }> = [];

afterEach(() => {
  while (openDatabases.length) openDatabases.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup(
  reply: (prompt: string) => string,
  replyThought: (call: number) => string | null = () => 'weighing the answer',
  thoughtOnlyInDeltas = false,
) {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-checkpoint-model-'));
  dirs.push(dir);
  const clock = createManualClock('2026-12-20T12:00:00.000Z');
  const database = openDatabase({ dataDir: initializeDataDir(dir), clock });
  openDatabases.push(database);
  const { db } = database;
  const anchor = {
    kind: 'quote',
    physicalPage: 1,
    printedPage: '1',
    layerType: 'native',
    quote: source,
    startOffset: 0,
    endOffset: source.length,
    contextBefore: '',
    contextAfter: '',
  };
  db.exec(`
    INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,created_at,updated_at)
    VALUES ('book','hash','Recall','book.pdf',1,'books/book.pdf','now','now');
    INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
    VALUES ('chapter','book',0,'One',1,1,'1','1','outline',1,'now');
    INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,extracted_at)
    VALUES ('book',1,'native','1','${source}','[]',1,'now');
    INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,created_at,updated_at)
    VALUES ('one','book','chapter','claim','Repeated retrieval makes memory durable.','${JSON.stringify([anchor])}','now','now');
    INSERT INTO questions(id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
    VALUES ('single','book','chapter',NULL,'single_checkpoint','Why does retrieval matter?','[{"objectId":"one","text":"Retrieval strengthens memory."}]','["one"]','${JSON.stringify([anchor])}','now');
  `);
  const prompts: { prompt: string; taskType: string; requestId: string }[] = [];
  const invokeOptions: Array<{
    readonly signal?: AbortSignal;
    readonly onEvent?: (event: GatewayStreamEvent) => void;
  }> = [];
  let calls = 0;
  const gateway = {
    invoke: async (
      request: {
        readonly requestId: string;
        readonly taskType: string;
        readonly messages: readonly { readonly content: unknown }[];
      },
      options?: {
        readonly signal?: AbortSignal;
        readonly onEvent?: (event: GatewayStreamEvent) => void;
      },
    ) => {
      const prompt = String(request.messages[0]?.content ?? '');
      prompts.push({
        prompt,
        taskType: request.taskType,
        requestId: request.requestId,
      });
      invokeOptions.push(options ?? {});
      const text = reply(prompt);
      const thought = replyThought(++calls);
      if (options?.onEvent) {
        if (thought)
          for (const char of thought)
            options.onEvent({ type: 'thought_delta', text: char });
        for (let index = 0; index < text.length; index += 3)
          options.onEvent({
            type: 'text_delta',
            text: text.slice(index, index + 3),
          });
      }
      return {
        requestId: request.requestId,
        text,
        thought: thoughtOnlyInDeltas ? '' : (thought ?? undefined),
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheHitTokens: 0,
          cacheWriteTokens: 0,
          usageEstimated: true,
        },
        execution: {
          modelId: 'reader',
          providerName: 'Local',
          reasoningLevel: null,
        },
        latencyMs: 1,
        idempotentReplay: false,
      };
    },
  } as unknown as ModelGatewayService;
  const runtime = {
    db,
    clock,
    gateway,
    appRoot: resolve(import.meta.dirname, '../..'),
  };
  const item = createCheckpointStore(runtime).get('book', 'single');
  const model = checkpointModel(runtime, 'book', item, { requestId: 'req-1' });
  return { db, model, prompts, invokeOptions };
}

const verdict = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    overallFeedback: 'You explained the mechanism.',
    pointJudgments: [
      {
        objectId: 'one',
        verdict: 'hit',
        feedback: 'Clear.',
        verbatimCopyDetected: false,
        evidenceAnchors: [{ physicalPage: 1, quote: source }],
      },
    ],
    ...overrides,
  });

it('sends cumulative answers with thread history and returns the Markdown lead-in', async () => {
  const { model, prompts } = setup(
    () => `你抓住了核心机制。\n\n\`\`\`qiandu-verdict\n${verdict()}\n\`\`\``,
  );
  const history = [
    { role: 'reader', intent: 'answer', content: 'I think it helps a bit.' },
    { role: 'assistant', intent: 'grade_feedback', content: 'Say more.' },
  ] as const;
  const graded = await model.grade(
    'Retrieval makes memory last longer.',
    history,
  );
  expect(prompts).toHaveLength(1);
  const input = JSON.parse(prompts[0]!.prompt.split('INPUT JSON\n')[1]!);
  expect(input).toMatchObject({
    questionId: 'single',
    stem: 'Why does retrieval matter?',
    qaLanguage: 'zh',
    data: {
      answerText: 'Retrieval makes memory last longer.',
      conversationHistory: history,
    },
  });
  expect(graded.overallFeedback).toBe('你抓住了核心机制。');
  expect(graded.pointJudgments).toMatchObject([
    { objectId: 'one', verdict: 'hit', verbatimCopyDetected: false },
  ]);
});

it('keeps legacy pure JSON output and ignores a model copy flag on short quotes', async () => {
  const { model } = setup(() =>
    verdict({
      pointJudgments: [
        {
          objectId: 'one',
          verdict: 'hit',
          feedback: 'Clear.',
          verbatimCopyDetected: true,
          evidenceAnchors: [{ physicalPage: 1, quote: source }],
        },
      ],
    }),
  );
  const graded = await model.grade('Repeated retrieval makes memory durable.');
  expect(graded.overallFeedback).toBe('You explained the mechanism.');
  expect(graded.pointJudgments[0]).toMatchObject({
    verdict: 'hit',
    verbatimCopyDetected: false,
    feedback: 'Clear.',
  });
});

it('caps a copied passage once with the gentle nudge', async () => {
  const { model } = setup(() => verdict());
  const graded = await model.grade(source);
  expect(graded.pointJudgments[0]).toMatchObject({
    verdict: 'partial',
    verbatimCopyDetected: true,
    feedback: `Clear. ${nudge}`,
    suggestedRating: 'hard',
  });
  const repeated = await model.grade(source);
  expect(repeated.pointJudgments[0]!.feedback).toBe(`Clear. ${nudge}`);
});

it('answers follow-up questions as Markdown without grading', async () => {
  const { model, prompts } = setup(
    () => '关键是提取本身改变了记忆的巩固方式（p. 1）。你更想弄清哪一步？',
  );
  const reply = await model.followup({
    question: '为什么提取会改变记忆？',
    conversationHistory: [
      { role: 'reader', intent: 'answer', content: 'It makes memory durable.' },
    ],
    verdict: { overallFeedback: '抓住了核心机制。' },
  });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatchObject({ taskType: 'learn', requestId: 'req-1' });
  expect(prompts[0]!.prompt).toContain('# Learn checkpoint followup');
  const input = JSON.parse(prompts[0]!.prompt.split('INPUT JSON\n')[1]!);
  expect(input.data).toEqual({
    question: '为什么提取会改变记忆？',
    conversationHistory: [
      { role: 'reader', intent: 'answer', content: 'It makes memory durable.' },
    ],
    verdict: { overallFeedback: '抓住了核心机制。' },
  });
  expect(reply).toMatchObject({
    text: '关键是提取本身改变了记忆的巩固方式（p. 1）。你更想弄清哪一步？',
    thought: 'weighing the answer',
  });
});

it('streams thought and safe Markdown while hiding the verdict fence', async () => {
  const { model, invokeOptions } = setup(
    () => `你抓住了核心机制。\n\n\`\`\`qiandu-verdict\n${verdict()}\n\`\`\``,
  );
  const events: CheckpointStreamEvent[] = [];
  const controller = new AbortController();
  const graded = await model.grade(
    'Repeated retrieval makes memory durable.',
    undefined,
    {
      signal: controller.signal,
      onEvent: (event) => events.push(event),
    },
  );
  expect(invokeOptions[0]?.signal).toBe(controller.signal);
  expect(graded.thought).toBe('weighing the answer');
  expect(
    events
      .filter((event) => event.type === 'thought_delta')
      .map((event) => (event.type === 'thought_delta' ? event.text : ''))
      .join(''),
  ).toBe('weighing the answer');
  const feedback = events
    .filter((event) => event.type === 'text_delta')
    .map((event) => (event.type === 'text_delta' ? event.text : ''))
    .join('');
  expect(feedback.trim()).toBe('你抓住了核心机制。');
  expect(
    events
      .filter((event) => event.type === 'status')
      .map((event) => (event.type === 'status' ? event.message : '')),
  ).toEqual([VERDICT_FINALIZING_STATUS]);
  for (const event of events) {
    if (event.type === 'status') continue;
    const text = 'text' in event ? event.text : '';
    expect(text).not.toContain('qiandu-verdict');
    expect(text).not.toContain('overallFeedback');
  }
});

it('withholds pure JSON output and retries invalid structured output once', async () => {
  let attempts = 0;
  const { model, prompts, invokeOptions } = setup((prompt) => {
    attempts++;
    if (attempts === 1)
      return JSON.stringify({ overallFeedback: 'missing points' });
    expect(prompt).toContain('Correct validation errors');
    return `Checked.\n\n\`\`\`qiandu-verdict\n${verdict()}\n\`\`\``;
  });
  const events: CheckpointStreamEvent[] = [];
  const graded = await model.grade(
    'Repeated retrieval makes memory durable.',
    undefined,
    {
      onEvent: (event) => events.push(event),
    },
  );
  expect(prompts).toHaveLength(2);
  expect(invokeOptions[1]?.onEvent).toBeTypeOf('function');
  expect(graded.thought).toBe('weighing the answer');
  expect(graded.overallFeedback).toBe('Checked.');
  const statuses = events
    .filter((event) => event.type === 'status')
    .map((event) => (event.type === 'status' ? event.message : ''));
  expect(statuses).toEqual([
    VERDICT_FINALIZING_STATUS,
    VERDICT_RETRY_STATUS,
    VERDICT_FINALIZING_STATUS,
  ]);
  const text = events
    .filter((event) => event.type === 'text_delta')
    .map((event) => (event.type === 'text_delta' ? event.text : ''))
    .join('');
  expect(text).toBe('Checked.\n\n');
  expect(text).not.toContain('{');
  expect(JSON.stringify(events)).not.toContain('missing points');
  expect(JSON.stringify(events)).not.toContain('qiandu-verdict');
});

it('does not carry thought from a discarded retry attempt', async () => {
  let attempts = 0;
  const { model } = setup(
    () => {
      attempts++;
      if (attempts === 1)
        return JSON.stringify({ overallFeedback: 'missing points' });
      return `Checked.\n\n\`\`\`qiandu-verdict\n${verdict()}\n\`\`\``;
    },
    (call) => (call === 1 ? 'discarded thought' : null),
  );
  const graded = await model.grade('Repeated retrieval makes memory durable.');
  expect(graded.thought).toBeNull();
});

it('normalizes non-thinking follow-up thought to null and keeps the streamed fallback', async () => {
  const silent = setup(
    () => '先说结论，再解释机制（p. 1）。',
    () => '',
  );
  expect(
    (await silent.model.followup({ question: '为什么提取会改变记忆？' }))
      .thought,
  ).toBeNull();

  const streamed = setup(
    () => '先说结论，再解释机制（p. 1）。',
    () => 'streamed only',
    true,
  );
  const events: CheckpointStreamEvent[] = [];
  const reply = await streamed.model.followup(
    { question: '为什么提取会改变记忆？' },
    { onEvent: (event) => events.push(event) },
  );
  expect(reply.thought).toBe('streamed only');
  expect(
    events
      .filter((event) => event.type === 'thought_delta')
      .map((event) => (event.type === 'thought_delta' ? event.text : ''))
      .join(''),
  ).toBe('streamed only');
});

it('injects canonicalTerms from answerPoints, L2 statements, and active L1 cluster claims into grading prompts without flagging homophone paraphrases as verbatim copies', async () => {
  const chineseSource =
    '认知负荷理论指出，工作记忆的容量十分有限，减少无关的外在负荷才能把注意资源留给核心图式建构与长期记忆巩固。';
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-checkpoint-model-'));
  dirs.push(dir);
  const clock = createManualClock('2026-12-20T12:00:00.000Z');
  const database = openDatabase({ dataDir: initializeDataDir(dir), clock });
  openDatabases.push(database);
  const { db } = database;
  const anchor = {
    kind: 'quote',
    physicalPage: 1,
    printedPage: '1',
    layerType: 'native',
    quote: chineseSource,
    startOffset: 0,
    endOffset: chineseSource.length,
    contextBefore: '',
    contextAfter: '',
  };
  db.exec(`
    INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,created_at,updated_at)
    VALUES ('book','hash','Recall','book.pdf',1,'books/book.pdf','now','now');
    INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
    VALUES ('chapter','book',0,'One',1,1,'1','1','outline',1,'now');
    INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,extracted_at)
    VALUES ('book',1,'native','1','${chineseSource}','[]',1,'now');
    INSERT INTO knowledge_objects(id,book_id,chapter_id,object_type,statement,anchors_json,created_at,updated_at)
    VALUES ('obj-1','book','chapter','claim','「工作记忆」容量有限，需控外在负荷','${JSON.stringify([anchor])}','now','now');
    INSERT INTO argument_clusters(id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,is_orphaned,created_at,updated_at)
    VALUES
      ('c-active','book','chapter',0,'「认知负荷」决定图式建构效率','[]','[]','["obj-1"]','[]',0,'now','now'),
      ('c-orphan','book','chapter',1,'孤立废簇术语不应注入','[]','[]','["obj-1"]','[]',1,'now','now'),
      ('c-other','book','chapter',2,'其他对象术语不应注入','[]','[]','["other"]','[]',0,'now','now');
    INSERT INTO questions(id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
    VALUES ('q1','book','chapter','c-active','single_checkpoint','为什么要减少外在负荷？','[{"objectId":"obj-1","text":"降低「外在负荷」与 FSRS 无关干扰"}]','["obj-1"]','${JSON.stringify([anchor])}','now');
  `);
  const prompts: string[] = [];
  const gateway = {
    invoke: async (request: {
      readonly requestId: string;
      readonly messages: readonly { readonly content: unknown }[];
    }) => {
      prompts.push(String(request.messages[0]?.content ?? ''));
      return {
        requestId: request.requestId,
        text: JSON.stringify({
          overallFeedback: '理解准确，注：书中标准写法为『认知负荷』。',
          pointJudgments: [
            {
              objectId: 'obj-1',
              verdict: 'hit',
              feedback: '抓住了工作记忆容量受限的因果关系。',
              verbatimCopyDetected: false,
              evidenceAnchors: [{ physicalPage: 1, quote: chineseSource }],
            },
          ],
        }),
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheHitTokens: 0,
          cacheWriteTokens: 0,
          usageEstimated: true,
        },
        execution: {
          modelId: 'reader',
          providerName: 'Local',
          reasoningLevel: null,
        },
        latencyMs: 1,
        idempotentReplay: false,
      };
    },
  } as unknown as ModelGatewayService;
  const runtime = {
    db,
    clock,
    gateway,
    appRoot: resolve(import.meta.dirname, '../..'),
  };
  const item = createCheckpointStore(runtime).get('book', 'q1');
  const model = checkpointModel(runtime, 'book', item, { requestId: 'req-h1' });
  const graded = await model.grade(
    '因为工作记忆装不下太多东西，降低多余的认知富荷才能让大脑把力气花在真正建立知识框架上。',
  );
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('# Learn checkpoint grade v2');
  expect(prompts[0]).toContain('canonicalTerms');
  const input = JSON.parse(prompts[0]!.split('INPUT JSON\n')[1]!);
  expect(input.canonicalTerms).toContain('外在负荷');
  expect(input.canonicalTerms).toContain('FSRS');
  expect(input.canonicalTerms).toContain('工作记忆');
  expect(input.canonicalTerms).toContain('认知负荷');
  expect(input.canonicalTerms).not.toContain('孤立废簇术语不应注入');
  expect(input.canonicalTerms).not.toContain('其他对象术语不应注入');
  expect(input.canonicalTerms.indexOf('外在负荷')).toBeLessThan(
    input.canonicalTerms.indexOf('工作记忆'),
  );
  expect(input.canonicalTerms.indexOf('工作记忆')).toBeLessThan(
    input.canonicalTerms.indexOf('认知负荷'),
  );
  expect(graded.pointJudgments[0]).toMatchObject({
    verdict: 'hit',
    verbatimCopyDetected: false,
  });
});

it('injects data.crossChapterLink and returns a JumpCard only when the linked peer chapter is already read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-checkpoint-cross-'));
  dirs.push(dir);
  const clock = createManualClock('2026-12-27T08:00:00.000Z');
  const database = openDatabase({ dataDir: initializeDataDir(dir), clock });
  openDatabases.push(database);
  const { db } = database;
  const now = clock.toIsoString();
  const makeAnchor = (page: number, quote: string) => ({
    kind: 'quote',
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native',
    quote,
    startOffset: 0,
    endOffset: quote.length,
    contextBefore: '',
    contextAfter: '',
  });
  const ch2Quote = 'Prior claim in chapter two.';
  const ch15Quote = 'Current claim in chapter fifteen.';
  const ch18Quote = 'Future unread claim in chapter eighteen.';
  const ch2Anchor = makeAnchor(2, ch2Quote);
  const ch15Anchor = makeAnchor(15, ch15Quote);
  const ch18Anchor = makeAnchor(18, ch18Quote);

  db.exec(`
    INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,created_at,updated_at)
    VALUES ('book','hash','CrossBook','cross.pdf',1,'books/cross.pdf','cognitive','${now}','${now}');
    INSERT INTO book_chapters (id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled)
    VALUES
      ('ch2','book',0,'Chapter 2',2,2,'2','2','outline',1,'${now}','content',1),
      ('ch15','book',1,'Chapter 15',15,15,'15','15','outline',1,'${now}','content',1),
      ('ch18','book',2,'Chapter 18',18,18,'18','18','outline',1,'${now}','content',1);
    INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,extracted_at)
    VALUES
      ('book',2,'native','2','${ch2Quote}','[]',1,'${now}'),
      ('book',15,'native','15','${ch15Quote}','[]',1,'${now}'),
      ('book',18,'native','18','${ch18Quote}','[]',1,'${now}');
    INSERT INTO knowledge_objects (id,book_id,chapter_id,object_type,statement,anchors_json,created_at,updated_at)
    VALUES ('o15','book','ch15','claim','Current mechanism.','${JSON.stringify([ch15Anchor])}','${now}','${now}');
    INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,created_at,updated_at)
    VALUES
      ('c2','book','ch2',0,'Chapter two claim','${JSON.stringify([ch2Anchor])}','[]','[]','[]',4,'${now}','${now}'),
      ('c15','book','ch15',0,'Chapter fifteen claim','${JSON.stringify([ch15Anchor])}','[]','["o15"]','[]',5,'${now}','${now}'),
      ('c18','book','ch18',0,'Chapter eighteen unread claim','${JSON.stringify([ch18Anchor])}','[]','[]','[]',5,'${now}','${now}');
    INSERT INTO questions (id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
    VALUES ('q15','book','ch15','c15','cluster_checkpoint','Explain chapter fifteen claim?','[{"objectId":"o15","text":"Current mechanism."}]','["o15"]','${JSON.stringify([ch15Anchor])}','${now}');
    INSERT INTO knowledge_edges (id,book_id,layer,source_id,target_id,edge_type,evidence_anchor_json,created_at)
    VALUES
      ('e18','book','l1','c15','c18','rebuttal','${JSON.stringify(ch15Anchor)}','${now}'),
      ('e2','book','l1','c2','c15','problem_answer','${JSON.stringify(ch15Anchor)}','${now}');
  `);

  const prompts: string[] = [];
  const gateway = {
    async invoke(request: { messages: Array<{ content: string }> }) {
      prompts.push(request.messages[0]!.content);
      return {
        text: JSON.stringify({
          overallFeedback: 'Good.',
          pointJudgments: [
            {
              objectId: 'o15',
              verdict: 'hit',
              feedback: 'Clear.',
              verbatimCopyDetected: false,
              evidenceAnchors: [{ physicalPage: 15, quote: ch15Quote }],
            },
          ],
        }),
        thought: null,
        execution: {
          modelId: 'reader',
          providerName: 'Local',
          reasoningLevel: null,
        },
        latencyMs: 1,
        idempotentReplay: false,
      };
    },
  } as unknown as ModelGatewayService;
  const runtime = {
    db,
    clock,
    gateway,
    appRoot: resolve(import.meta.dirname, '../..'),
  };
  const item = createCheckpointStore(runtime).get('book', 'q15');

  // 1. Neither ch2 nor ch18 read yet -> no crossChapterLink, no jumpCards
  const first = await checkpointModel(runtime, 'book', item, {
    requestId: 'req-cross-1',
  }).grade('My answer.');
  const firstInput = JSON.parse(prompts[0]!.split('INPUT JSON\n')[1]!);
  expect(firstInput.data.crossChapterLink).toBeUndefined();
  expect(first.jumpCards).toEqual([]);

  // 2. Mark ch2 as read; ch18 remains unread -> ch2 injected, ch18 NOT spoiled!
  db.prepare(
    `INSERT INTO learning_events (
       id,book_id,chapter_id,event_type,trigger_reason,object_ids_json,
       question_snapshot_json,answer_text,answer_mode,confirmed_at,
       started_at,created_at,local_day,tz_offset
     ) VALUES ('ev-ch2','book','ch2','checkpoint','cluster_end','[]','{}','done','free_text',?,?,?,'2026-12-27',480)`,
  ).run(now, now, now);

  const second = await checkpointModel(runtime, 'book', item, {
    requestId: 'req-cross-2',
  }).grade('My answer.');
  const secondInput = JSON.parse(prompts[1]!.split('INPUT JSON\n')[1]!);
  expect(secondInput.data.crossChapterLink).toEqual({
    priorChapterId: 'ch2',
    priorChapterTitle: 'Chapter 2',
    priorClusterClaim: 'Chapter two claim',
    relationType: 'problem_answer',
    priorAnchor: {
      physicalPage: 2,
      quote: ch2Quote,
    },
  });
  expect(second.jumpCards).toHaveLength(1);
  expect(second.jumpCards[0]).toMatchObject({
    kind: 'book_chunk',
    bookId: 'book',
    chapterId: 'ch2',
    chapterTitle: 'Chapter 2',
    physicalPage: 2,
    excerpt: ch2Quote,
    targetHashUrl: '#/books/book/read?page=2',
  });
});
