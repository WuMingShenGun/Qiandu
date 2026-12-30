import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCompanionBacktrackRoute,
  buildCompanionConfirmRoute,
  buildCompanionOverviewRoute,
  buildCompanionThreadRoute,
  buildCompanionThreadsRoute,
  buildCompanionTurnRoute,
  createManualClock,
  type CompanionBacktrackResponse,
  type CompanionConfirmResponse,
  type CompanionMessageRecord,
  type CompanionOverviewResponse,
  type CompanionStreamEvent,
  type CompanionThreadResponse,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from './server.ts';

const clock = createManualClock('2026-12-29T12:00:00.000Z');
const NOW = '2026-12-29T00:00:00.000Z';
const headers = { 'content-type': 'application/json' };
const turnHeaders = {
  'content-type': 'application/json',
  accept: 'text/event-stream',
};

let root: string;
let server: QianduServer;
let stub: Server;
let url: string;
let db: DatabaseSync;
let hits: Array<{
  readonly prompt: string;
  readonly input: Record<string, unknown>;
  readonly rawBody: Record<string, unknown>;
}>;
let toolCallNext: boolean;

function pageText(page: number) {
  return page === 2 || page === 3
    ? `第${page}页原文：旁路缓存的一致性依赖先更新数据库再删除缓存，延迟双删可以兜底防止旧值回填。`
    : `第${page}页原文：这一段只记录阅读进度与普通说明文字，不涉及其他主题。`;
}

function anchor(page: number) {
  const quote = pageText(page);
  return {
    kind: 'quote' as const,
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native' as const,
    startOffset: 0,
    endOffset: quote.length,
    quote,
    contextBefore: '',
    contextAfter: '',
  };
}

function stubReply(prompt: string, input: Record<string, unknown>) {
  if (prompt.includes('# Companion grade v1')) {
    if (input.scenario === 'chapter_closing_if_then') {
      return JSON.stringify({
        feedback: '记下了你的行动触发器。',
        copyDetected: false,
        pointJudgments: [],
        extractedIfThen: {
          title: '缓存排查',
          body: '如果遇到缓存脏读，我就先检查写库顺序。',
        },
      });
    }
    const objects =
      (input.coverageObjects as Array<{ objectId: string }> | undefined) ?? [];
    return JSON.stringify({
      feedback: '说清了核心机制。',
      copyDetected: false,
      pointJudgments: objects.map((object) => ({
        objectId: object.objectId,
        verdict: 'hit',
        evidence: '说清了核心机制。',
        gap: '',
        evidenceAnchors: [],
      })),
      extractedIfThen: null,
    });
  }
  if (prompt.includes('# Companion interjection v1')) {
    const evidenceText = String(input.evidenceText ?? '');
    if (input.readerNote && evidenceText.includes('[N1]'))
      return '这条批注问的是延迟双删的用意 [N1]。答完这句，我们回到刚才暂停的主线继续。';
    if (evidenceText.includes('[B1]'))
      return '延迟双删是在删除缓存后再延迟删一次兜底 [B1]。答完这句，我们回到刚才暂停的主线继续。';
    return '本轮材料没有直接涉及这一点。答完这句，我们回到刚才暂停的主线继续。';
  }
  const hintLevel = String(input.hintLevel ?? 'none');
  if (hintLevel !== 'none') return `提示(${hintLevel})。`;
  const cluster = input.cluster as { claim?: string } | null;
  const beat = input.beat as { beatIndex?: number; beatTotal?: number } | null;
  const challenge = input.challengeTarget as { label?: string } | null;
  switch (input.cursorPhase) {
    case 'beat_predict':
      return `预测：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段。`;
    case 'beat_debrief':
      return `对撞：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段。`;
    case 'cluster_challenge':
      return `过招：请讲清 ${challenge?.label ?? cluster?.claim ?? ''}`;
    case 'chapter_closing':
      return '收束：本章完成。';
    default:
      return `回复：${String(input.cursorPhase)}`;
  }
}

async function readUpstreamBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of req)
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  } catch {
    return '';
  }
  return Buffer.concat(chunks).toString('utf8');
}

function seedBook(
  database: NonNullable<ReturnType<QianduServer['getDatabase']>>['db'],
) {
  database
    .prepare(
      `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at,source_language,qa_language,cognitive_archetype,reading_goal,active_l2_denominator)
       VALUES ('book','hash','伴读协作书','book.pdf',1,'books/book.pdf','cognitive','undecided',1,12,'readable',?,?,'zh','zh','system_tech','把主动回忆用到日常学习',10)`,
    )
    .run(NOW, NOW);
  database
    .prepare(
      `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
       VALUES ('ch1','book',1,'第一章 旁路缓存',1,2,7,'2','7','outline',1,?,'content',1,2,7),
         ('ch2','book',2,'第二章 记忆提取',1,8,11,'8','11','outline',1,?,'content',1,8,11)`,
    )
    .run(NOW, NOW);
  const insertPage = database.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES ('book',?,'native',?,?,'[]',1,?,600,800,?)`,
  );
  for (let page = 1; page <= 12; page++)
    insertPage.run(
      page,
      String(page),
      pageText(page),
      pageText(page).length,
      NOW,
    );
  database
    .prepare(
      `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,pre_reading_map_json,total_clusters,usable_clusters,total_objects,prepared_at,updated_at)
       VALUES ('ch1','book','ready','full',NULL,2,2,5,?,?),
         ('ch2','book','ready','full',NULL,0,0,2,?,?)`,
    )
    .run(NOW, NOW, NOW, NOW);
  database
    .prepare(
      `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
       VALUES ('u1','book','ch1',0,?,?,2,2,10,?),
         ('u2','book','ch1',1,?,?,3,3,10,?),
         ('u3','book','ch1',2,?,?,6,6,10,?),
         ('v1','book','ch2',0,?,?,8,8,10,?),
         ('v2','book','ch2',1,?,?,9,9,10,?)`,
    )
    .run(
      JSON.stringify(anchor(2)),
      JSON.stringify(anchor(2)),
      NOW,
      JSON.stringify(anchor(3)),
      JSON.stringify(anchor(3)),
      NOW,
      JSON.stringify(anchor(6)),
      JSON.stringify(anchor(6)),
      NOW,
      JSON.stringify(anchor(8)),
      JSON.stringify(anchor(8)),
      NOW,
      JSON.stringify(anchor(9)),
      JSON.stringify(anchor(9)),
      NOW,
    );
  database
    .prepare(
      `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
       VALUES ('c_late','book','ch1',0,'先删缓存存在并发旧值回填',?,?,?, '[]',4,0,0,?,?),
         ('c_early','book','ch1',5,'旁路缓存先更新数据库再删缓存',?,?,?, '[]',5,0,0,?,?)`,
    )
    .run(
      JSON.stringify([anchor(6)]),
      JSON.stringify(['u3']),
      JSON.stringify(['o3', 'o4']),
      NOW,
      NOW,
      JSON.stringify([anchor(2)]),
      JSON.stringify(['u1', 'u2']),
      JSON.stringify(['o1', 'o2']),
      NOW,
      NOW,
    );
  const insertObject = database.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?, 'book', ?, ?, 'claim', ?, ?, ?, ?, 0, 1, ?, ?)`,
  );
  insertObject.run(
    'o1',
    'ch1',
    0,
    '先更新数据库',
    JSON.stringify([anchor(2)]),
    'candidate',
    5,
    NOW,
    NOW,
  );
  insertObject.run(
    'o2',
    'ch1',
    1,
    '再删除缓存',
    JSON.stringify([anchor(3)]),
    'candidate',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o3',
    'ch1',
    2,
    '延迟双删兜底',
    JSON.stringify([anchor(6)]),
    'scheduled',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o4',
    'ch1',
    3,
    '删除失败重试',
    JSON.stringify([anchor(6)]),
    'candidate',
    3,
    NOW,
    NOW,
  );
  insertObject.run(
    'o_iso',
    'ch1',
    4,
    '并发读回填旧值',
    JSON.stringify([anchor(5)]),
    'scheduled',
    3,
    NOW,
    NOW,
  );
  const insertReview = database.prepare(
    `INSERT INTO review_items (id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,state_version,created_at,updated_at)
     VALUES (?, 'book', ?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  insertReview.run(
    'ri-o3',
    'o3',
    JSON.stringify({
      stability: 10,
      difficulty: 5,
      elapsedDays: 0,
      scheduledDays: 10,
      reps: 1,
      lapses: 0,
      state: 2,
      lastReview: '2026-12-29T12:00:00.000Z',
      due: '2027-01-08T00:00:00.000Z',
    }),
    '2027-01-08T00:00:00.000Z',
    'hit',
    'good',
    NOW,
    NOW,
  );
  insertReview.run(
    'ri-iso',
    'o_iso',
    JSON.stringify({
      stability: 2,
      difficulty: 6,
      elapsedDays: 0,
      scheduledDays: 2,
      reps: 1,
      lapses: 0,
      state: 2,
      lastReview: '2026-12-29T12:00:00.000Z',
      due: '2027-01-05T00:00:00.000Z',
    }),
    '2027-01-05T00:00:00.000Z',
    'partial',
    'hard',
    NOW,
    NOW,
  );
  const insertNote = database.prepare(
    `INSERT INTO notes (id,book_id,type,body,category,anchor_kind,physical_page,printed_page,layer_type,start_offset,end_offset,quote,context_before,context_after,chapter_id,anchor_status,deleted_at,created_at,updated_at)
     VALUES (?, 'book', 'margin', ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, 'anchored', ?, ?, ?)`,
  );
  insertNote.run(
    'n_d2',
    '我反对“先删缓存”的说法',
    'disagree',
    'quote',
    2,
    '2',
    'native',
    10,
    14,
    '旁路缓存',
    'ch1',
    null,
    NOW,
    NOW,
  );
  insertNote.run(
    'n_q2',
    '延迟双删是不是要删两次？',
    'question',
    'quote',
    3,
    '3',
    'native',
    4,
    8,
    '延迟双删',
    'ch1',
    null,
    NOW,
    NOW,
  );
  insertNote.run(
    'n_chapter',
    '整章疑问：缓存一致性到底靠什么保证？',
    'question',
    'chapter',
    null,
    null,
    null,
    null,
    null,
    null,
    'ch1',
    null,
    NOW,
    NOW,
  );
  insertNote.run(
    'n_thought',
    '只是随手想法',
    'thought',
    'quote',
    2,
    '2',
    'native',
    0,
    4,
    '第2页原',
    'ch1',
    null,
    NOW,
    NOW,
  );
  insertNote.run(
    'n_deleted',
    '已删除的疑问',
    'question',
    'quote',
    2,
    '2',
    'native',
    0,
    4,
    '第2页原',
    'ch1',
    NOW,
    NOW,
    NOW,
  );
  insertNote.run(
    'n_ch2',
    '第二章的疑问',
    'question',
    'quote',
    8,
    '8',
    'native',
    0,
    4,
    '第8页原',
    'ch2',
    null,
    NOW,
    NOW,
  );
  database
    .prepare(
      `INSERT INTO notes (id,book_id,type,body,category,anchor_kind,physical_page,printed_page,layer_type,start_offset,end_offset,quote,context_before,context_after,chapter_id,anchor_status,deleted_at,created_at,updated_at)
       VALUES ('n_insight','book','insight','体悟卡不是页边批注','question','quote',2,'2','native',0,4,'第2页原','','', 'ch1','anchored',NULL,?,?)`,
    )
    .run(NOW, NOW);
}

beforeEach(async () => {
  clock.set('2026-12-29T12:00:00.000Z');
  root = mkdtempSync(join(tmpdir(), 'qiandu-companion-collab-'));
  server = createQianduServer({
    clock,
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: root,
    gateway: { maxRetries: 0 },
  });
  url = (await server.start()).url;
  db = server.getDatabase()!.db;
  seedBook(db);
  hits = [];
  toolCallNext = false;
  stub = createServer(async (req, res) => {
    const raw = await readUpstreamBody(req);
    if (!raw) {
      if (!res.writableEnded) res.end();
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      res.writeHead(400).end();
      return;
    }
    const messages = body.messages as Array<{ content?: string }>;
    const prompt = String(messages?.[0]?.content ?? '');
    const input = JSON.parse(
      prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
    ) as Record<string, unknown>;
    hits.push({ prompt, input, rawBody: body });
    const content = stubReply(prompt, input);
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
    });
    if (toolCallNext) {
      toolCallNext = false;
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'do_book_action', arguments: '{}' },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'tool_calls' }],
        })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
      return;
    }
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '思考中' } }] })}\n\n`,
    );
    for (let index = 0; index < content.length; index += 24)
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: content.slice(index, index + 24) } }],
        })}\n\n`,
      );
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      })}\n\n`,
    );
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const address = stub.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  const configured = await fetch(`${url}/v1/providers`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'loop',
      displayName: 'Local',
      defaultProtocol: 'openai-chat',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: randomUUID(),
    }),
  });
  expect(configured.status).toBe(201);
  const model = await fetch(`${url}/v1/models`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      providerId: 'loop',
      modelId: 'reader',
      tier: 'standard',
      reasoningLevels: ['medium', 'high'],
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
    }),
  });
  expect(model.status).toBe(201);
});

afterEach(async () => {
  await server.stop();
  stub?.closeAllConnections();
  await new Promise<void>((resolve) => stub.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

async function api<Result = unknown>(
  path: string,
  options: {
    readonly method?: string;
    readonly body?: unknown;
    readonly expected?: number;
  } = {},
): Promise<Result> {
  const method =
    options.method ?? (options.body === undefined ? 'GET' : 'POST');
  const response = await fetch(url + path, {
    method,
    headers,
    ...(options.body === undefined
      ? {}
      : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  const expected = options.expected ?? 200;
  if (response.status !== expected)
    throw new Error(
      `Expected HTTP ${expected} for ${method} ${path}, got ${response.status}: ${text}`,
    );
  if (expected >= 400)
    expect(parsed).toMatchObject({
      error: {
        code:
          (
            {
              400: 'VALIDATION_ERROR',
              403: 'FORBIDDEN',
              404: 'NOT_FOUND',
              409: 'SUBMISSION_CONFLICT',
              422: 'VALIDATION_ERROR',
              503: 'MODEL_UNAVAILABLE',
            } as Record<number, string>
          )[expected] ?? expect.any(String),
      },
    });
  return parsed as Result;
}

interface SseFrame {
  readonly type: string;
  readonly data: CompanionStreamEvent;
}

function parseSse(raw: string): SseFrame[] {
  return raw
    .split('\n\n')
    .filter((frame) => frame.includes('data: '))
    .map((frame) => ({
      type: /^event:\s*(.+)$/m.exec(frame)?.[1]?.trim() ?? '',
      data: JSON.parse(
        frame.slice(frame.indexOf('data: ') + 6).trim(),
      ) as CompanionStreamEvent,
    }));
}

async function streamTurn(threadId: string, body: Record<string, unknown>) {
  const response = await fetch(
    url + buildCompanionTurnRoute('book', threadId),
    {
      method: 'POST',
      headers: turnHeaders,
      body: JSON.stringify({ requestId: randomUUID(), ...body }),
    },
  );
  const contentType = response.headers.get('content-type') ?? '';
  const raw = await response.text();
  return {
    status: response.status,
    contentType,
    raw,
    frames: contentType.includes('text/event-stream') ? parseSse(raw) : [],
    json: contentType.includes('application/json')
      ? (JSON.parse(raw) as Record<string, unknown>)
      : null,
  };
}

async function turn(
  threadId: string,
  body: Record<string, unknown>,
  expected = 200,
) {
  const result = await streamTurn(threadId, body);
  if (expected >= 400) {
    expect(result.status, result.raw).toBe(expected);
    expect(result.contentType).toContain('application/json');
    expect(result.json).toMatchObject({
      error: {
        code:
          (
            {
              400: 'VALIDATION_ERROR',
              403: 'FORBIDDEN',
              404: 'NOT_FOUND',
              409: 'SUBMISSION_CONFLICT',
              422: 'QUALITY_GATE_FAILED',
              503: 'MODEL_UNAVAILABLE',
            } as Record<number, string>
          )[expected] ?? expect.any(String),
      },
    });
    return undefined as never;
  }
  expect(result.status, result.raw).toBe(200);
  expect(result.contentType).toContain('text/event-stream');
  const done = result.frames.find((frame) => frame.type === 'done');
  expect(done, result.raw).toBeDefined();
  expect(done!.data.type).toBe('done');
  return {
    done: done!.data as Extract<CompanionStreamEvent, { type: 'done' }>,
    frames: result.frames,
  };
}

async function createThread(body: Record<string, unknown> = {}) {
  const created = await api<CompanionThreadResponse>(
    buildCompanionThreadsRoute('book'),
    { body, expected: 201 },
  );
  return created.detail;
}

async function getThread(threadId: string) {
  const response = await api<CompanionThreadResponse>(
    buildCompanionThreadRoute('book', threadId),
  );
  return response.detail;
}

async function confirm(
  threadId: string,
  body: Record<string, unknown>,
  expected = 200,
) {
  return api<CompanionConfirmResponse>(
    buildCompanionConfirmRoute('book', threadId),
    { body, expected },
  );
}

const count = (sql: string, ...params: Array<string | number>) =>
  Number((db.prepare(sql).get(...params) as { n: number }).n);

function threadRow(threadId: string) {
  return db
    .prepare('SELECT * FROM companion_threads WHERE id=?')
    .get(threadId) as Record<string, unknown>;
}

function messageRows(threadId: string) {
  return db
    .prepare(
      'SELECT * FROM companion_messages WHERE thread_id=? ORDER BY seq ASC',
    )
    .all(threadId) as Array<{
    id: string;
    seq: number;
    role: string;
    kind: string;
    content: string;
    structured_payload_json: string | null;
    cursor_snapshot_json: string | null;
    request_id: string | null;
  }>;
}

function stateCounts() {
  return {
    learningEvents: count('SELECT count(*) AS n FROM learning_events'),
    reviewItems: count('SELECT count(*) AS n FROM review_items'),
    reviewLogs: count('SELECT count(*) AS n FROM review_logs'),
  };
}

function pendingLearningEventCount() {
  return count(
    'SELECT count(*) AS n FROM learning_events WHERE confirmed_at IS NULL',
  );
}

function verifiedBookCard(message: CompanionMessageRecord) {
  const cards = message.structuredPayload?.jumpCards ?? [];
  expect(cards.length).toBeGreaterThan(0);
  const card = cards[0]!;
  expect(card).toMatchObject({
    marker: '[B1]',
    kind: 'book_chunk',
    bookId: 'book',
    chapterId: 'ch1',
  });
  expect(card.targetHashUrl).toContain('#/books/book');
  expect(card.physicalPage).not.toBeNull();
  expect(card.excerpt).toBe(pageText(card.physicalPage!).slice(0, 160));
  return card;
}

async function reachClusterChallenge(threadId: string) {
  await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
  await turn(threadId, {
    action: 'message',
    text: '我猜并发读会把旧值回填回来',
  });
  await turn(threadId, { action: 'read_done' });
  const second = await turn(threadId, {
    action: 'message',
    text: '第二拍直觉',
  });
  expect(second.done.cursor.phase).toBe('beat_reading');
  const finished = await turn(threadId, { action: 'read_done' });
  expect(finished.done.cursor.phase).toBe('cluster_challenge');
  return finished.done;
}

async function reachIfThenClosing(threadId: string) {
  await reachClusterChallenge(threadId);
  const nextCluster = await turn(threadId, { action: 'skip' });
  expect(nextCluster.done.cursor.phase).toBe('beat_predict');
  const reading = await turn(threadId, { action: 'skip' });
  expect(reading.done.cursor.phase).toBe('beat_reading');
  const rescue = await turn(threadId, { action: 'skip' });
  expect(rescue.done.cursor.phase).toBe('chapter_closing');
  const ifThen = await turn(threadId, { action: 'skip' });
  expect(ifThen.done.cursor.phase).toBe('chapter_closing');
  const last = ifThen.done.messages.at(-1);
  expect(last?.kind).toBe('closing');
  expect(last?.structuredPayload?.closingStage).toBe('if_then');
  return ifThen.done;
}

describe('companion interjections, backtracking, and chapter overview', () => {
  it('answers stateless interjections with verified jump cards and zero cursor or review side effects', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
    const beforeRow = threadRow(threadId);
    const beforeCounts = stateCounts();
    const beforeMessages = messageRows(threadId).length;
    expect(beforeRow.cursor_phase).toBe('beat_predict');

    const selection = {
      content: pageText(2),
      physicalPage: 2,
      anchor: anchor(2),
    };
    const first = await turn(threadId, {
      requestId: 'interject-1',
      action: 'interjection',
      text: '这段原文里的延迟双删是什么意思？',
      selectionQuote: selection,
    });
    expect(first.done.cursor.phase).toBe('beat_predict');
    expect(first.done.messages.map((message) => message.kind)).toEqual([
      'interjection_q',
      'interjection_a',
    ]);
    const [question, answer] = first.done.messages;
    expect(question!.role).toBe('user');
    expect(question!.content).toBe('这段原文里的延迟双删是什么意思？');
    expect(question!.structuredPayload?.action).toBe('interjection');
    expect(question!.structuredPayload?.selectionQuote?.content).toBe(
      pageText(2),
    );
    expect(answer!.content).toContain('[B1]');
    const cards = answer!.structuredPayload?.jumpCards ?? [];
    expect(cards.length).toBeGreaterThan(0);
    expect(cards[0]).toMatchObject({
      marker: '[B1]',
      kind: 'book_chunk',
      bookId: 'book',
      physicalPage: 2,
      excerpt: pageText(2).slice(0, 160),
    });
    const jumpEvent = first.frames.find((frame) => frame.type === 'jump_cards');
    expect(jumpEvent?.data.type).toBe('jump_cards');
    if (jumpEvent?.data.type === 'jump_cards')
      expect(jumpEvent.data.jumpCards).toEqual(cards);
    expect(first.frames.some((frame) => frame.type === 'text_delta')).toBe(
      true,
    );
    // Both messages keep the unchanged paused cursor snapshot.
    for (const message of first.done.messages) {
      expect(message.cursorSnapshot?.phase).toBe('beat_predict');
      expect(message.cursorSnapshot?.activeHintLevel).toBe('none');
      expect(message.cursorSnapshot?.clusterId).toBe('c_early');
    }
    // Upstream prompt got local retrieval evidence, selection quote, mainline,
    // and pure chat with zero tools.
    const hit = hits.at(-1)!;
    expect(hit.prompt).toContain('# Companion interjection v1');
    expect(hit.input.qaLanguage).toBe('zh');
    expect(String(hit.input.mainlineSummary)).toContain('直觉预测');
    expect(String(hit.input.evidenceText)).toContain('[B1]');
    expect(String(hit.input.evidenceText)).toContain('延迟双删');
    expect(hit.input.selectionQuote).toMatchObject({
      content: pageText(2),
      physicalPage: 2,
    });
    expect(hit.rawBody.tools).toBeUndefined();

    // Zero side effects on thread, cursor, hints, retries, learning events or FSRS.
    expect(threadRow(threadId)).toEqual(beforeRow);
    expect(stateCounts()).toEqual(beforeCounts);
    expect(messageRows(threadId)).toHaveLength(beforeMessages + 2);
    expect(threadRow(threadId).active_hint_level).toBe('none');

    // Replay returns the same messages with no new model call; changed payload conflicts.
    const hitsBeforeReplay = hits.length;
    const replay = await turn(threadId, {
      requestId: 'interject-1',
      action: 'interjection',
      text: '这段原文里的延迟双删是什么意思？',
      selectionQuote: selection,
    });
    expect(replay.done.messages.map((message) => message.id)).toEqual(
      first.done.messages.map((message) => message.id),
    );
    expect(hits).toHaveLength(hitsBeforeReplay);
    await turn(
      threadId,
      {
        requestId: 'interject-1',
        action: 'interjection',
        text: '换个问题',
        selectionQuote: selection,
      },
      409,
    );

    // Mainline continues untouched: predict guess advances to reading beat.
    const reading = await turn(threadId, {
      action: 'message',
      text: '我猜并发读会把旧值回填回来',
    });
    expect(reading.done.cursor.phase).toBe('beat_reading');

    // Auto-detected free-text interjection during beat_reading leaves reading beat intact.
    const auto = await turn(threadId, {
      action: 'message',
      text: '顺便问一下，原文里的旁路缓存是什么意思？',
    });
    expect(auto.done.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'u1',
    });
    expect(auto.done.messages.map((message) => message.kind)).toEqual([
      'interjection_q',
      'interjection_a',
    ]);
    expect(hits.at(-1)!.prompt).toContain('# Companion interjection v1');
    expect(
      messageRows(threadId).filter((row) => row.kind === 'debrief'),
    ).toHaveLength(0);
    expect(stateCounts()).toEqual(beforeCounts);

    // A consecutive interjection still summarizes the paused mainline prompt,
    // not the previous interjection answer.
    const consecutive = await turn(threadId, {
      action: 'interjection',
      text: '再问一句，旁路缓存这个概念怎么理解？',
    });
    expect(consecutive.done.cursor.phase).toBe('beat_reading');
    const consecutiveSummary = String(hits.at(-1)!.input.mainlineSummary ?? '');
    expect(consecutiveSummary).toContain('现在读这一小段');
    expect(consecutiveSummary).not.toContain('回到刚才暂停的主线');
    expect(stateCounts()).toEqual(beforeCounts);

    // Explicit interjection during cluster_challenge preserves the challenge cursor.
    await turn(threadId, { action: 'read_done' });
    const secondReading = await turn(threadId, {
      action: 'message',
      text: '第二拍直觉',
    });
    expect(secondReading.done.cursor.phase).toBe('beat_reading');
    const atChallenge = await turn(threadId, { action: 'read_done' });
    expect(atChallenge.done.cursor.phase).toBe('cluster_challenge');
    const rowAtChallenge = threadRow(threadId);
    const challengeInterjection = await turn(threadId, {
      action: 'interjection',
      text: '顺便问一下，延迟双删这个术语怎么理解？',
    });
    expect(challengeInterjection.done.cursor.phase).toBe('cluster_challenge');
    expect(challengeInterjection.done.messages.map((m) => m.kind)).toEqual([
      'interjection_q',
      'interjection_a',
    ]);
    expect(threadRow(threadId)).toEqual(rowAtChallenge);
    expect(stateCounts()).toEqual(beforeCounts);

    // Note pull-in includes the reader note as verified [N1] evidence.
    const noteInterjection = await turn(threadId, {
      action: 'interjection',
      text: '聊聊这条批注：延迟双删是不是要删两次？',
      noteId: 'n_q2',
    });
    const noteHit = hits.at(-1)!;
    expect(noteHit.input.readerNote).toMatchObject({
      category: 'question',
      body: '延迟双删是不是要删两次？',
    });
    expect(String(noteHit.input.evidenceText)).toContain('[N1]');
    const noteCards =
      noteInterjection.done.messages[1]!.structuredPayload?.jumpCards ?? [];
    expect(noteCards[0]).toMatchObject({
      marker: '[N1]',
      kind: 'note',
      noteId: 'n_q2',
      bookId: 'book',
    });
    expect(threadRow(threadId)).toEqual(rowAtChallenge);
    expect(stateCounts()).toEqual(beforeCounts);

    // Chapter-anchored notes fall back to the verified chapter start page.
    const chapterNoteInterjection = await turn(threadId, {
      action: 'interjection',
      text: '聊聊这条章节批注：缓存一致性到底靠什么保证？',
      noteId: 'n_chapter',
    });
    const chapterNoteCards =
      chapterNoteInterjection.done.messages[1]!.structuredPayload?.jumpCards ??
      [];
    expect(chapterNoteCards[0]).toMatchObject({
      marker: '[N1]',
      kind: 'note',
      noteId: 'n_chapter',
      chapterId: 'ch1',
      bookId: 'book',
      physicalPage: 2,
    });
    expect(chapterNoteCards[0]!.targetHashUrl).toContain('#/books/book');
    expect(threadRow(threadId)).toEqual(rowAtChallenge);
    expect(stateCounts()).toEqual(beforeCounts);

    // Missing note is 404; empty interjection is 400.
    await turn(
      threadId,
      { action: 'interjection', text: '问个问题', noteId: 'missing' },
      404,
    );
    await turn(threadId, { action: 'interjection', text: '   ' }, 400);

    // Privacy gate blocks outbound content before any interjection call or write.
    const hitsBeforeGate = hits.length;
    const messagesBeforeGate = messageRows(threadId).length;
    db.prepare(
      "UPDATE books SET allow_outbound_content=0 WHERE id='book'",
    ).run();
    await turn(
      threadId,
      { action: 'interjection', text: '原文这句话是什么意思？' },
      403,
    );
    expect(hits).toHaveLength(hitsBeforeGate);
    expect(messageRows(threadId)).toHaveLength(messagesBeforeGate);
    db.prepare(
      "UPDATE books SET allow_outbound_content=1 WHERE id='book'",
    ).run();

    // tool_call = 0 rejects upstream tool calls without persisting partial state.
    toolCallNext = true;
    const toolResult = await streamTurn(threadId, {
      action: 'interjection',
      text: '工具调用测试是什么意思？',
    });
    if (toolResult.status === 200)
      expect(toolResult.frames.at(-1)?.type).toBe('error');
    else expect([422, 503]).toContain(toolResult.status);
    expect(toolResult.raw).not.toContain('"DELETED"');
    expect(hits.at(-1)!.rawBody.tools).toBeUndefined();
    expect(messageRows(threadId)).toHaveLength(messagesBeforeGate);
    expect(threadRow(threadId)).toEqual(rowAtChallenge);
  }, 60000);

  it('forks non-destructively from a user message and gates confirmed re-answers through baseline recomputation and conflict checks', async () => {
    const detail = await createThread();
    const sourceThreadId = detail.thread.id;
    await reachClusterChallenge(sourceThreadId);
    const firstAnswerText = '先写库再删缓存，避免并发读回填旧值';
    const graded = await turn(sourceThreadId, {
      action: 'message',
      text: firstAnswerText,
    });
    const firstDraft = graded.done.pendingConfirmDraft!;
    expect(firstDraft.hasPriorConfirmed).toBe(false);
    expect(firstDraft.updateBlockedReason).toBeNull();
    expect(firstDraft.points.map((point) => point.objectId)).toEqual([
      'o1',
      'o2',
    ]);
    const confirmed = await confirm(sourceThreadId, {
      eventId: firstDraft.eventId,
      requestId: 'confirm-original',
    });
    expect(confirmed.confirmation.idempotentReplay).toBe(false);
    expect(confirmed.detail.cursor.phase).toBe('beat_predict');
    const rootEventId = firstDraft.eventId;
    const rootConfirmedAt = confirmed.confirmation.confirmedAt;
    const answerMessage = messageRows(sourceThreadId).find(
      (row) =>
        row.role === 'user' &&
        row.kind === 'coach_turn' &&
        row.content === firstAnswerText,
    )!;
    expect(answerMessage).toBeDefined();
    const firstReps = db
      .prepare(
        `SELECT ri.knowledge_object_id AS objectId,
           json_extract(ri.fsrs_state_json, '$.reps') AS reps
         FROM review_items ri WHERE ri.book_id='book'
         ORDER BY ri.knowledge_object_id`,
      )
      .all() as Array<{ objectId: string; reps: number }>;
    expect(firstReps).toEqual([
      { objectId: 'o1', reps: 1 },
      { objectId: 'o2', reps: 1 },
      { objectId: 'o3', reps: 1 },
      { objectId: 'o_iso', reps: 1 },
    ]);
    expect(count('SELECT count(*) AS n FROM review_logs')).toBe(2);

    // Validation and source immutability.
    const assistantOpening = messageRows(sourceThreadId).find(
      (row) => row.role === 'assistant',
    )!;
    await api(buildCompanionBacktrackRoute('book', sourceThreadId), {
      body: { beforeMessageId: assistantOpening.id },
      expected: 400,
    });
    await api(buildCompanionBacktrackRoute('book', sourceThreadId), {
      body: { beforeMessageId: 'missing-message' },
      expected: 404,
    });
    await api(buildCompanionBacktrackRoute('book', 'missing-thread'), {
      body: { beforeMessageId: answerMessage.id },
      expected: 404,
    });
    await api(buildCompanionBacktrackRoute('book', sourceThreadId), {
      body: { beforeMessageId: answerMessage.id, unknown: true },
      expected: 400,
    });
    const sourceMessagesBefore = messageRows(sourceThreadId);
    const sourceRowBefore = threadRow(sourceThreadId);
    const sourceDetailBefore = await getThread(sourceThreadId);

    const forkedResponse = await api<CompanionBacktrackResponse>(
      buildCompanionBacktrackRoute('book', sourceThreadId),
      { body: { beforeMessageId: answerMessage.id }, expected: 201 },
    );
    const fork = forkedResponse.detail;
    expect(fork.thread.id).not.toBe(sourceThreadId);
    expect(fork.thread.title).toBe('第一章 旁路缓存（分叉）');
    expect(fork.thread.parentThreadId).toBe(sourceThreadId);
    expect(fork.thread.forkedBeforeMessageId).toBe(answerMessage.id);
    expect(fork.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: 'c_early',
      unitId: 'u2',
      activeHintLevel: 'none',
    });
    expect(fork.pendingConfirmDraft).toBeNull();
    const expectedCopied = sourceMessagesBefore.filter(
      (row) => row.seq < answerMessage.seq,
    );
    expect(fork.messages.map((message) => message.seq)).toEqual(
      expectedCopied.map((row) => row.seq),
    );
    expect(fork.messages.every((message) => message.requestId === null)).toBe(
      true,
    );
    expect(fork.messages.map((message) => message.content)).toEqual(
      expectedCopied.map((row) => row.content),
    );
    expect(
      fork.messages.some((message) => message.content === firstAnswerText),
    ).toBe(false);
    // Source thread messages, cursor and pending state are untouched.
    expect(messageRows(sourceThreadId)).toEqual(sourceMessagesBefore);
    expect(threadRow(sourceThreadId)).toEqual(sourceRowBefore);
    expect(await getThread(sourceThreadId)).toEqual(sourceDetailBefore);
    expect(
      count(
        'SELECT count(*) AS n FROM companion_messages WHERE thread_id=? AND request_id IS NOT NULL',
        fork.thread.id,
      ),
    ).toBe(0);
    expect(
      (
        db
          .prepare(
            'SELECT count(*) AS n FROM companion_messages WHERE thread_id=?',
          )
          .get(sourceThreadId) as { n: number }
      ).n,
    ).toBe(sourceMessagesBefore.length);

    // Re-answer the same confirmed argument in the fork: draft flags prior confirmation.
    const regraded = await turn(fork.thread.id, {
      action: 'message',
      text: '先更新数据库再删缓存，失败就重试',
    });
    const secondDraft = regraded.done.pendingConfirmDraft!;
    expect(secondDraft.eventId).not.toBe(rootEventId);
    expect(secondDraft.hasPriorConfirmed).toBe(true);
    expect(secondDraft.updateBlockedReason).toBeNull();
    expect(secondDraft.challenge).toMatchObject({
      kind: 'cluster',
      clusterId: 'c_early',
    });
    await confirm(
      fork.thread.id,
      { eventId: secondDraft.eventId, requestId: 'confirm-fork-no-flag' },
      409,
    );
    const stillUnconfirmed = db
      .prepare(
        'SELECT confirmed_at FROM learning_events WHERE id=? AND book_id=?',
      )
      .get(secondDraft.eventId, 'book') as { confirmed_at: string | null };
    expect(stillUnconfirmed.confirmed_at).toBeNull();

    // Explicit updateConfirmed recomputes from the root baseline without stacking reps.
    const updated = await confirm(fork.thread.id, {
      eventId: secondDraft.eventId,
      requestId: 'confirm-fork-update',
      updateConfirmed: true,
    });
    expect(updated.confirmation.idempotentReplay).toBe(false);
    const chainRows = db
      .prepare(
        `SELECT id, confirmed_at, supersedes, superseded_by
         FROM learning_events WHERE book_id='book'
           AND id IN (?, ?) ORDER BY rowid`,
      )
      .all(rootEventId, secondDraft.eventId) as Array<{
      id: string;
      confirmed_at: string | null;
      supersedes: string | null;
      superseded_by: string | null;
    }>;
    expect(chainRows).toEqual([
      {
        id: rootEventId,
        confirmed_at: rootConfirmedAt,
        supersedes: null,
        superseded_by: secondDraft.eventId,
      },
      {
        id: secondDraft.eventId,
        confirmed_at: expect.any(String),
        supersedes: rootEventId,
        superseded_by: null,
      },
    ]);
    const afterReps = db
      .prepare(
        `SELECT ri.knowledge_object_id AS objectId,
           json_extract(ri.fsrs_state_json, '$.reps') AS reps
         FROM review_items ri WHERE ri.book_id='book'
         ORDER BY ri.knowledge_object_id`,
      )
      .all() as Array<{ objectId: string; reps: number }>;
    expect(afterReps).toEqual([
      { objectId: 'o1', reps: 1 },
      { objectId: 'o2', reps: 1 },
      { objectId: 'o3', reps: 1 },
      { objectId: 'o_iso', reps: 1 },
    ]);
    expect(count('SELECT count(*) AS n FROM review_logs')).toBe(4);

    // An out-of-chain newer review log blocks another explicit update with 409.
    const secondFork = await api<CompanionBacktrackResponse>(
      buildCompanionBacktrackRoute('book', sourceThreadId),
      { body: { beforeMessageId: answerMessage.id }, expected: 201 },
    );
    const thirdRegraded = await turn(secondFork.detail.thread.id, {
      action: 'message',
      text: '我再用自己的话讲一遍：先写库再删缓存。',
    });
    const thirdDraft = thirdRegraded.done.pendingConfirmDraft!;
    expect(thirdDraft.hasPriorConfirmed).toBe(true);
    expect(thirdDraft.updateBlockedReason).toBeNull();
    const item = db
      .prepare(
        "SELECT id FROM review_items WHERE book_id='book' AND knowledge_object_id='o1'",
      )
      .get() as { id: string };
    db.prepare(
      `INSERT INTO review_logs (id,book_id,review_item_id,learning_event_id,rating,rating_source,scheduler_before_json,scheduler_after_json,local_day,reviewed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      randomUUID(),
      'book',
      item.id,
      null,
      'good',
      'user_self_rated',
      '{}',
      '{}',
      '2026-12-30',
      '2026-12-30T00:00:00.000Z',
    );
    const blockedDetail = await getThread(secondFork.detail.thread.id);
    expect(blockedDetail.pendingConfirmDraft?.hasPriorConfirmed).toBe(true);
    expect(blockedDetail.pendingConfirmDraft?.updateBlockedReason).toContain(
      '确认后已有新的复习记录',
    );
    const reviewBefore = db
      .prepare('SELECT * FROM review_items ORDER BY knowledge_object_id')
      .all();
    await confirm(
      secondFork.detail.thread.id,
      {
        eventId: thirdDraft.eventId,
        requestId: 'confirm-blocked',
        updateConfirmed: true,
      },
      409,
    );
    expect(
      db
        .prepare('SELECT * FROM review_items ORDER BY knowledge_object_id')
        .all(),
    ).toEqual(reviewBefore);
    expect(
      db
        .prepare(
          'SELECT confirmed_at FROM learning_events WHERE id=? AND book_id=?',
        )
        .get(thirdDraft.eventId, 'book'),
    ).toEqual({ confirmed_at: null });
    expect(count('SELECT count(*) AS n FROM review_logs')).toBe(5);
  }, 60000);

  it('aggregates ordered cluster progress, live mastery, question annotations and synthesis state read-only', async () => {
    const overviewPath = buildCompanionOverviewRoute('book', 'ch1');
    const countsBefore = {
      ...stateCounts(),
      notes: count('SELECT count(*) AS n FROM notes'),
    };
    const notesBefore = db
      .prepare('SELECT id, updated_at, body FROM notes ORDER BY id')
      .all();
    const hitsBefore = hits.length;
    const overview = await api<CompanionOverviewResponse>(overviewPath);
    expect(overview).toMatchObject({
      bookId: 'book',
      chapterId: 'ch1',
      chapterTitle: '第一章 旁路缓存',
    });
    expect(overview.clusters.map((cluster) => cluster.clusterId)).toEqual([
      'c_early',
      'c_late',
    ]);
    expect(overview.clusters.map((cluster) => cluster.orderIndex)).toEqual([
      1, 2,
    ]);
    const early = overview.clusters[0]!;
    expect(early).toMatchObject({
      claim: '旁路缓存先更新数据库再删缓存',
      status: 'not_started',
      coveredPointCount: 2,
      evaluatedPointCount: 0,
    });
    expect(early.points.map((point) => point.objectId)).toEqual(['o1', 'o2']);
    expect(early.points[0]).toMatchObject({
      status: 'candidate',
      masteryScore: null,
      masteryColor: 'gray',
      dueAt: null,
      lastVerdict: null,
    });
    const late = overview.clusters[1]!;
    expect(late).toMatchObject({
      claim: '先删缓存存在并发旧值回填',
      status: 'in_progress',
      coveredPointCount: 2,
      evaluatedPointCount: 1,
    });
    const scheduled = late.points.find((point) => point.objectId === 'o3')!;
    expect(scheduled).toMatchObject({
      status: 'scheduled',
      dueAt: '2027-01-08T00:00:00.000Z',
      lastVerdict: 'hit',
    });
    expect(scheduled.masteryScore).not.toBeNull();
    expect(scheduled.masteryScore!).toBeGreaterThan(0);
    expect(['gray', 'green', 'yellow', 'red']).toContain(
      scheduled.masteryColor,
    );
    expect(late.points.find((point) => point.objectId === 'o4')).toMatchObject({
      status: 'candidate',
      dueAt: null,
      lastVerdict: null,
      masteryScore: null,
    });
    expect(overview.isolatedObjects).toHaveLength(1);
    expect(overview.isolatedObjects[0]).toMatchObject({
      objectId: 'o_iso',
      status: 'scheduled',
      dueAt: '2027-01-05T00:00:00.000Z',
      lastVerdict: 'partial',
    });
    expect(overview.isolatedObjects[0]!.masteryScore).not.toBeNull();
    expect(overview.questionNotes.map((note) => note.noteId)).toEqual([
      'n_d2',
      'n_q2',
      'n_chapter',
    ]);
    expect(overview.questionNotes.map((note) => note.category)).toEqual([
      'disagree',
      'question',
      'question',
    ]);
    expect(overview.questionNotes[0]).toMatchObject({
      body: '我反对“先删缓存”的说法',
      quote: '旁路缓存',
      physicalPage: 2,
      printedPage: '2',
      anchorKind: 'quote',
    });
    expect(overview.questionNotes[1]).toMatchObject({
      noteId: 'n_q2',
      physicalPage: 3,
      quote: '延迟双删',
    });
    expect(overview.questionNotes[2]).toMatchObject({
      noteId: 'n_chapter',
      anchorKind: 'chapter',
      physicalPage: null,
    });
    expect(overview.synthesis.bookScope).toMatchObject({
      scopeKind: 'book',
      totalChapterCount: 2,
      preparedChapterCount: 2,
      completedChapterCount: 0,
      unlocked: false,
      canStartManually: false,
    });
    expect(
      overview.synthesis.scopes.some((scope) => scope.scopeKind === 'book'),
    ).toBe(true);

    // Strictly read-only: no AI call, no learning/review writes, untouched notes.
    expect(hits).toHaveLength(hitsBefore);
    expect({
      ...stateCounts(),
      notes: count('SELECT count(*) AS n FROM notes'),
    }).toEqual(countsBefore);
    expect(
      db.prepare('SELECT id, updated_at, body FROM notes ORDER BY id').all(),
    ).toEqual(notesBefore);

    await api(buildCompanionOverviewRoute('book', 'missing'), {
      expected: 404,
    });
    await api(buildCompanionOverviewRoute('missing', 'ch1'), {
      expected: 404,
    });
    await api(buildCompanionOverviewRoute('book', 'ch2'), { expected: 200 });
  });

  it('grades genuine answers and chapter If-Then closing replies without hijacking them as interjections', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachClusterChallenge(threadId);

    const firstAnswer = await turn(threadId, {
      action: 'message',
      text: '旁路缓存是什么意思呢？用我自己的话讲就是先更新数据库再删除缓存。',
    });
    expect(firstAnswer.done.cursor.phase).toBe('cluster_confirm');
    expect(firstAnswer.done.pendingConfirmDraft).not.toBeNull();
    expect(
      firstAnswer.done.messages.map((message) => message.kind),
    ).not.toEqual(expect.arrayContaining(['interjection_q']));
    expect(firstAnswer.done.messages.map((message) => message.kind)).toContain(
      'confirm_card',
    );
    expect(hits.at(-1)!.prompt).toContain('# Companion grade v1');
    expect(hits.at(-1)!.input.scenario).toBe('cluster_challenge');

    const secondAnswerText =
      '延迟双删怎么理解？就是删除缓存后延迟再删一次兜底。';
    const secondAnswer = await turn(threadId, {
      action: 'message',
      text: secondAnswerText,
    });
    expect(secondAnswer.done.cursor.phase).toBe('cluster_confirm');
    expect(secondAnswer.done.pendingConfirmDraft).not.toBeNull();
    expect(hits.at(-1)!.prompt).toContain('# Companion grade v1');
    expect(hits.at(-1)!.input.answerText).toBe(secondAnswerText);
    expect(
      messageRows(threadId).filter(
        (row) => row.kind === 'interjection_q' || row.kind === 'interjection_a',
      ),
    ).toHaveLength(0);

    const closingThreadId = (await createThread()).thread.id;
    await reachIfThenClosing(closingThreadId);
    const ifThenText =
      '如果复习时忘了这个概念，我会先想它怎么解释，再翻书确认。';
    const ifThen = await turn(closingThreadId, {
      action: 'message',
      text: ifThenText,
    });
    expect(ifThen.done.cursor.phase).toBe('chapter_done');
    expect(ifThen.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'closing',
    ]);
    // Reaching chapter_done also triggers the chapter milestone digest call.
    const ifThenGrade = [...hits]
      .reverse()
      .find((hit) => hit.prompt.startsWith('# Companion grade v1'));
    expect(ifThenGrade).toBeDefined();
    expect(ifThenGrade!.input.scenario).toBe('chapter_closing_if_then');
    expect(
      hits.some((hit) => hit.prompt.startsWith('# Companion milestone v1')),
    ).toBe(true);
    expect(
      messageRows(closingThreadId).filter(
        (row) => row.kind === 'interjection_q' || row.kind === 'interjection_a',
      ),
    ).toHaveLength(0);
    const takeaway = db
      .prepare(
        `SELECT answer_text AS answerText, takeaway_json AS takeawayJson
         FROM learning_events
         WHERE book_id='book' AND event_type='post_apply'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get() as { answerText: string; takeawayJson: string | null } | undefined;
    expect(takeaway).toBeDefined();
    expect(takeaway!.answerText).toBe(ifThenText);
    expect(JSON.parse(takeaway!.takeawayJson ?? 'null')).toMatchObject({
      kind: 'if_then',
      title: '缓存排查',
    });
  }, 60000);

  it('keeps only completed-chapter milestone digests when forking a multi-chapter thread', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachIfThenClosing(threadId);
    const completed = await turn(threadId, {
      action: 'message',
      text: '如果复习时忘了这个概念，我会先想它怎么解释，再翻书确认。',
    });
    expect(completed.done.cursor.phase).toBe('chapter_done');
    const continuation = await turn(threadId, {
      action: 'continue_next_chapter',
    });
    expect(continuation.done.cursor.chapterId).toBe('ch2');

    const completedAt = clock.toIsoString();
    const ch1Digest = {
      chapterId: 'ch1',
      chapterTitle: '第一章 旁路缓存',
      completedAt,
      chapterSummary: '第一章已读完。',
      readerGoals: ['把主动回忆用到日常学习'],
      masteredTakeaways: ['先更新数据库再删缓存'],
      openConfusions: [],
      ifThenTriggers: [],
    };
    const ch2Digest = {
      chapterId: 'ch2',
      chapterTitle: '第二章 记忆提取',
      completedAt,
      chapterSummary: '分叉点之后才读完的章节。',
      readerGoals: [],
      masteredTakeaways: [],
      openConfusions: [],
      ifThenTriggers: [],
    };
    db.prepare(
      'UPDATE companion_threads SET milestone_digests_json=? WHERE id=?',
    ).run(JSON.stringify([ch1Digest, ch2Digest]), threadId);

    const ch2Turn = await turn(threadId, {
      action: 'message',
      text: '第二章我准备好了',
    });
    expect(ch2Turn.done.cursor.chapterId).toBe('ch2');
    const target = messageRows(threadId).find(
      (row) => row.role === 'user' && row.content === '第二章我准备好了',
    )!;
    expect(target).toBeDefined();
    const sourceRowBefore = threadRow(threadId);
    const forked = await api<CompanionBacktrackResponse>(
      buildCompanionBacktrackRoute('book', threadId),
      { body: { beforeMessageId: target.id }, expected: 201 },
    );
    const fork = forked.detail;
    expect(fork.cursor.chapterId).toBe('ch2');
    expect(
      JSON.parse(String(threadRow(fork.thread.id).milestone_digests_json)),
    ).toEqual([ch1Digest]);
    expect(threadRow(threadId)).toEqual(sourceRowBefore);
    expect(
      fork.messages.some(
        (message) =>
          message.kind === 'closing' &&
          message.cursorSnapshot?.chapterId === 'ch1' &&
          message.cursorSnapshot?.phase === 'chapter_done',
      ),
    ).toBe(true);
  }, 60000);

  it('reopens cluster_challenge and supersedes pending confirm cards when forking during cluster_confirm', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachClusterChallenge(threadId);
    const graded = await turn(threadId, {
      action: 'message',
      text: '先写库再删缓存，避免并发读回填旧值',
    });
    expect(graded.done.cursor.phase).toBe('cluster_confirm');
    expect(graded.done.pendingConfirmDraft).not.toBeNull();
    const interjection = await turn(threadId, {
      action: 'interjection',
      text: '顺便问一下，延迟双删是什么意思？',
    });
    expect(interjection.done.cursor.phase).toBe('cluster_confirm');
    const targetRow = messageRows(threadId).at(-2)!;
    expect(targetRow.role).toBe('user');
    expect(JSON.parse(String(targetRow.cursor_snapshot_json)).phase).toBe(
      'cluster_confirm',
    );
    const sourceMessagesBefore = messageRows(threadId);
    const sourceRowBefore = threadRow(threadId);
    const sourceDetailBefore = await getThread(threadId);

    const forked = await api<CompanionBacktrackResponse>(
      buildCompanionBacktrackRoute('book', threadId),
      { body: { beforeMessageId: targetRow.id }, expected: 201 },
    );
    const fork = forked.detail;
    expect(fork.thread.id).not.toBe(threadId);
    expect(fork.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: 'c_early',
      activeHintLevel: 'none',
    });
    expect(fork.pendingConfirmDraft).toBeNull();
    const copiedCards = fork.messages.filter(
      (message) => message.kind === 'confirm_card',
    );
    expect(copiedCards).toHaveLength(1);
    expect(copiedCards[0]!.structuredPayload?.confirmCard?.superseded).toBe(
      true,
    );
    expect(
      copiedCards[0]!.structuredPayload?.confirmCard?.confirmed,
    ).toBeFalsy();
    // Source thread stays untouched.
    expect(messageRows(threadId)).toEqual(sourceMessagesBefore);
    expect(threadRow(threadId)).toEqual(sourceRowBefore);
    expect(await getThread(threadId)).toEqual(sourceDetailBefore);

    // The fork is immediately answerable and gets a fresh actionable card.
    const regraded = await turn(fork.thread.id, {
      action: 'message',
      text: '重新讲一遍：先更新数据库再删除缓存。',
    });
    expect(regraded.done.cursor.phase).toBe('cluster_confirm');
    const newDraft = regraded.done.pendingConfirmDraft!;
    expect(newDraft).not.toBeNull();
    const newCard = regraded.done.messages.find(
      (message) => message.kind === 'confirm_card',
    );
    expect(newCard?.structuredPayload?.confirmCard).toMatchObject({
      eventId: newDraft.eventId,
    });
    expect(newCard?.structuredPayload?.confirmCard?.superseded).toBeUndefined();
  }, 60000);

  it('routes un-cued short questions to stateless interjections across phases', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
    expect(threadRow(threadId).cursor_phase).toBe('beat_predict');

    // beat_predict: an un-cued question must not become the reader's guess.
    const predictRow = threadRow(threadId);
    const predictCounts = stateCounts();
    const predictPending = pendingLearningEventCount();
    const atPredict = await turn(threadId, {
      action: 'message',
      text: '旁路缓存为什么能防止回填？',
    });
    expect(atPredict.done.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: 'c_early',
      unitId: 'u1',
    });
    expect(atPredict.done.messages.map((message) => message.kind)).toEqual([
      'interjection_q',
      'interjection_a',
    ]);
    expect(atPredict.done.messages[0]!.structuredPayload?.action).toBe(
      'interjection',
    );
    expect(atPredict.done.messages[0]!.cursorSnapshot?.phase).toBe(
      'beat_predict',
    );
    expect(atPredict.done.pendingConfirmDraft).toBeNull();
    expect(hits.at(-1)!.prompt).toContain('# Companion interjection v1');
    expect(hits.at(-1)!.input.cursorPhase).toBe('beat_predict');
    expect(threadRow(threadId)).toEqual(predictRow);
    expect(threadRow(threadId).active_hint_level).toBe('none');
    expect(stateCounts()).toEqual(predictCounts);
    expect(pendingLearningEventCount()).toBe(predictPending);
    expect(
      messageRows(threadId).filter(
        (row) =>
          row.role === 'user' &&
          row.kind === 'coach_turn' &&
          JSON.parse(String(row.cursor_snapshot_json)).phase === 'beat_predict',
      ),
    ).toHaveLength(0);
    verifiedBookCard(atPredict.done.messages[1]!);

    // A real prediction still advances to beat_reading and is the remembered
    // prediction (not the earlier question).
    const prediction = '我猜并发读会把旧值回填回来';
    const toReading = await turn(threadId, {
      action: 'message',
      text: prediction,
    });
    expect(toReading.done.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'u1',
    });

    // beat_reading: un-cued question leaves the reading beat intact.
    const readingRow = threadRow(threadId);
    const readingCounts = stateCounts();
    const readingPending = pendingLearningEventCount();
    const atReading = await turn(threadId, {
      action: 'message',
      text: '这里说的旁路缓存是什么意思？',
    });
    expect(atReading.done.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'u1',
    });
    expect(atReading.done.messages.map((message) => message.kind)).toEqual([
      'interjection_q',
      'interjection_a',
    ]);
    expect(atReading.done.messages[0]!.structuredPayload?.action).toBe(
      'interjection',
    );
    expect(atReading.done.messages[0]!.cursorSnapshot?.phase).toBe(
      'beat_reading',
    );
    expect(atReading.done.messages[0]!.cursorSnapshot?.activeHintLevel).toBe(
      'none',
    );
    expect(hits.at(-1)!.prompt).toContain('# Companion interjection v1');
    expect(hits.at(-1)!.input.cursorPhase).toBe('beat_reading');
    expect(threadRow(threadId)).toEqual(readingRow);
    expect(stateCounts()).toEqual(readingCounts);
    expect(pendingLearningEventCount()).toBe(readingPending);
    expect(
      messageRows(threadId).filter((row) => row.kind === 'debrief'),
    ).toHaveLength(0);
    verifiedBookCard(atReading.done.messages[1]!);

    // The following debrief prompt still receives the real prediction as
    // previousPrediction, proving the interjection did not rewrite it.
    const hitsBeforeDebrief = hits.length;
    const debrief = await turn(threadId, { action: 'read_done' });
    expect(debrief.done.cursor.phase).toBe('beat_predict');
    const debriefHit = hits
      .slice(hitsBeforeDebrief)
      .find((hit) => hit.input.cursorPhase === 'beat_debrief');
    expect(debriefHit?.input.previousPrediction).toBe(prediction);

    // Beat 2: predict -> reading -> cluster_challenge.
    const secondPrediction = '第二拍猜测延迟双删';
    const secondReading = await turn(threadId, {
      action: 'message',
      text: secondPrediction,
    });
    expect(secondReading.done.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'u2',
    });
    const atChallenge = await turn(threadId, { action: 'read_done' });
    expect(atChallenge.done.cursor.phase).toBe('cluster_challenge');

    // cluster_challenge: un-cued questions neither grade nor create pending
    // learning events.
    for (const question of [
      '这里说的旁路缓存是什么意思？',
      '旁路缓存为什么能防止回填？',
    ]) {
      const challengeRow = threadRow(threadId);
      const challengeCounts = stateCounts();
      const challengePending = pendingLearningEventCount();
      const atChallengeQuestion = await turn(threadId, {
        action: 'message',
        text: question,
      });
      expect(atChallengeQuestion.done.cursor.phase).toBe('cluster_challenge');
      expect(
        atChallengeQuestion.done.messages.map((message) => message.kind),
      ).toEqual(['interjection_q', 'interjection_a']);
      expect(
        atChallengeQuestion.done.messages[0]!.structuredPayload?.action,
      ).toBe('interjection');
      expect(atChallengeQuestion.done.messages[0]!.cursorSnapshot?.phase).toBe(
        'cluster_challenge',
      );
      expect(atChallengeQuestion.done.pendingConfirmDraft).toBeNull();
      expect(hits.at(-1)!.prompt).toContain('# Companion interjection v1');
      expect(hits.at(-1)!.input.cursorPhase).toBe('cluster_challenge');
      expect(threadRow(threadId)).toEqual(challengeRow);
      expect(stateCounts()).toEqual(challengeCounts);
      expect(pendingLearningEventCount()).toBe(challengePending);
      verifiedBookCard(atChallengeQuestion.done.messages[1]!);
    }
    expect(
      messageRows(threadId).filter((row) => row.kind === 'confirm_card'),
    ).toHaveLength(0);
    // A later hint coach call still sees the second beat's prediction.
    const hint = await turn(threadId, { action: 'request_hint' });
    expect(hint.done.cursor.phase).toBe('cluster_challenge');
    expect(hits.at(-1)!.input.cursorPhase).toBe('cluster_challenge');
    expect(hits.at(-1)!.input.previousPrediction).toBe(secondPrediction);

    // chapter_closing (If-Then stage): an un-cued question must not become the
    // If-Then takeaway or finish the chapter.
    const closingThreadId = (await createThread()).thread.id;
    await reachIfThenClosing(closingThreadId);
    expect(threadRow(closingThreadId).cursor_phase).toBe('chapter_closing');
    const closingRow = threadRow(closingThreadId);
    const closingCounts = stateCounts();
    const closingPending = pendingLearningEventCount();
    const closingMessageCount = messageRows(closingThreadId).length;
    const closingReplies = messageRows(closingThreadId).filter(
      (row) => row.kind === 'closing',
    ).length;
    const atClosing = await turn(closingThreadId, {
      action: 'message',
      text: '这里说的旁路缓存是什么意思？',
    });
    expect(atClosing.done.cursor.phase).toBe('chapter_closing');
    expect(atClosing.done.messages.map((message) => message.kind)).toEqual([
      'interjection_q',
      'interjection_a',
    ]);
    expect(atClosing.done.messages[0]!.structuredPayload?.action).toBe(
      'interjection',
    );
    expect(atClosing.done.messages[0]!.cursorSnapshot?.phase).toBe(
      'chapter_closing',
    );
    expect(atClosing.done.messages[0]!.cursorSnapshot?.activeHintLevel).toBe(
      'none',
    );
    expect(hits.at(-1)!.prompt).toContain('# Companion interjection v1');
    expect(hits.at(-1)!.prompt).not.toContain('# Companion grade v1');
    expect(hits.at(-1)!.input.cursorPhase).toBe('chapter_closing');
    expect(threadRow(closingThreadId)).toEqual(closingRow);
    expect(threadRow(closingThreadId).active_hint_level).toBe('none');
    expect(stateCounts()).toEqual(closingCounts);
    expect(pendingLearningEventCount()).toBe(closingPending);
    expect(messageRows(closingThreadId)).toHaveLength(closingMessageCount + 2);
    expect(
      messageRows(closingThreadId).filter((row) => row.kind === 'closing'),
    ).toHaveLength(closingReplies);
    verifiedBookCard(atClosing.done.messages[1]!);
  }, 60000);

  it('routes lead-cued questions with declarative words to stateless interjections', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
    const toReading = await turn(threadId, {
      action: 'message',
      text: '我猜并发读会把旧值回填回来',
    });
    expect(toReading.done.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'u1',
    });

    const leadQuestions = [
      '顺便问一下，并发读回填旧值是因为什么？',
      '请问一下，这里说的我自己的话该怎么理解？',
      '请问，为什么我会看到旧值？',
      '顺便问一下，如果缓存没删成功就重试对吗？',
    ];
    const expectInterjection = async (question: string, phase: string) => {
      const beforeRow = threadRow(threadId);
      const beforeCounts = stateCounts();
      const beforePending = pendingLearningEventCount();
      const beforeMessages = messageRows(threadId).length;
      const result = await turn(threadId, {
        action: 'message',
        text: question,
      });
      expect(result.done.cursor.phase).toBe(phase);
      expect(result.done.messages.map((message) => message.kind)).toEqual([
        'interjection_q',
        'interjection_a',
      ]);
      expect(result.done.messages[0]!.content).toBe(question);
      expect(result.done.messages[0]!.structuredPayload?.action).toBe(
        'interjection',
      );
      expect(result.done.messages[0]!.cursorSnapshot?.phase).toBe(phase);
      expect(result.done.messages[0]!.cursorSnapshot?.activeHintLevel).toBe(
        'none',
      );
      expect(result.done.pendingConfirmDraft).toBeNull();
      const hit = hits.at(-1)!;
      expect(hit.prompt).toContain('# Companion interjection v1');
      expect(hit.prompt).not.toContain('# Companion grade v1');
      expect(hit.input.cursorPhase).toBe(phase);
      expect(hit.input.readerMessage).toBe(question);
      expect(threadRow(threadId)).toEqual(beforeRow);
      expect(threadRow(threadId).active_hint_level).toBe('none');
      expect(stateCounts()).toEqual(beforeCounts);
      expect(pendingLearningEventCount()).toBe(beforePending);
      expect(messageRows(threadId)).toHaveLength(beforeMessages + 2);
      expect(result.done.messages[1]!.role).toBe('assistant');
      expect(result.done.messages[1]!.kind).toBe('interjection_a');
      return result;
    };

    for (const question of leadQuestions)
      await expectInterjection(question, 'beat_reading');
    expect(threadRow(threadId).cursor_phase).toBe('beat_reading');

    // Advance through beat 2 to cluster_challenge and repeat the lead questions.
    await turn(threadId, { action: 'read_done' });
    expect(threadRow(threadId).cursor_phase).toBe('beat_predict');
    const secondReading = await turn(threadId, {
      action: 'message',
      text: '第二拍直觉',
    });
    expect(secondReading.done.cursor.phase).toBe('beat_reading');
    const atChallenge = await turn(threadId, { action: 'read_done' });
    expect(atChallenge.done.cursor.phase).toBe('cluster_challenge');

    for (const question of leadQuestions)
      await expectInterjection(question, 'cluster_challenge');
    expect(threadRow(threadId).cursor_phase).toBe('cluster_challenge');
    expect(stateCounts().learningEvents).toBe(0);
    expect(pendingLearningEventCount()).toBe(0);
    expect(
      messageRows(threadId).filter((row) => row.kind === 'confirm_card'),
    ).toHaveLength(0);
  }, 60000);

  it('keeps tentative guesses and question-shaped challenge answers on the mainline', async () => {
    // beat_predict: a guess-shaped question is recorded as the prediction.
    const predictThreadId = (await createThread()).thread.id;
    await turn(predictThreadId, { action: 'select_stance', stanceKey: 'A' });
    expect(threadRow(predictThreadId).cursor_phase).toBe('beat_predict');
    const hitsBeforeGuess = hits.length;
    const guess = '我猜是因为缓存还没过期？';
    const guessTurn = await turn(predictThreadId, {
      action: 'message',
      text: guess,
    });
    expect(guessTurn.done.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'u1',
    });
    expect(guessTurn.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'reading_task',
    ]);
    expect(guessTurn.done.messages[0]!.content).toBe(guess);
    expect(guessTurn.done.messages[0]!.structuredPayload?.action).toBe(
      'message',
    );
    expect(guessTurn.done.messages[0]!.cursorSnapshot?.phase).toBe(
      'beat_predict',
    );
    expect(hits).toHaveLength(hitsBeforeGuess);
    expect(
      messageRows(predictThreadId).filter(
        (row) => row.kind === 'interjection_q' || row.kind === 'interjection_a',
      ),
    ).toHaveLength(0);
    const hitsBeforeDebrief = hits.length;
    const debrief = await turn(predictThreadId, { action: 'read_done' });
    expect(debrief.done.cursor.phase).toBe('beat_predict');
    const debriefHit = hits
      .slice(hitsBeforeDebrief)
      .find((hit) => hit.input.cursorPhase === 'beat_debrief');
    expect(debriefHit?.input.previousPrediction).toBe(guess);

    // cluster_challenge: a question-shaped tentative answer is still graded.
    const challengeThreadId = (await createThread()).thread.id;
    await reachClusterChallenge(challengeThreadId);
    const pendingBefore = pendingLearningEventCount();
    const tentative = '先更新数据库再删除缓存？';
    const graded = await turn(challengeThreadId, {
      action: 'message',
      text: tentative,
    });
    expect(graded.done.cursor.phase).toBe('cluster_confirm');
    expect(graded.done.pendingConfirmDraft).not.toBeNull();
    expect(graded.done.messages.map((message) => message.kind)).toContain(
      'confirm_card',
    );
    expect(graded.done.messages.map((message) => message.kind)).not.toContain(
      'interjection_q',
    );
    const gradeHit = hits.at(-1)!;
    expect(gradeHit.prompt).toContain('# Companion grade v1');
    expect(gradeHit.input.scenario).toBe('cluster_challenge');
    expect(gradeHit.input.answerText).toBe(tentative);
    expect(pendingLearningEventCount()).toBe(pendingBefore + 1);
    expect(threadRow(challengeThreadId).cursor_phase).toBe('cluster_confirm');
    expect(
      threadRow(challengeThreadId).pending_confirm_event_id,
    ).not.toBeNull();
    expect(
      messageRows(challengeThreadId).filter(
        (row) => row.kind === 'interjection_q' || row.kind === 'interjection_a',
      ),
    ).toHaveLength(0);
  }, 60000);

  it('routes broad un-cued interrogatives across all phases while keeping declarative 呢 guesses on the mainline', async () => {
    const samples = [
      '旁路缓存怎么防止回填？',
      '这句怎么解释？',
      '旁路缓存是不是要删两次？',
      '这里说的旁路缓存是什么意思',
    ];
    const expectInterjection = async (
      threadId: string,
      phase: string,
      text: string,
    ) => {
      const rowBefore = threadRow(threadId);
      const countsBefore = stateCounts();
      const result = await turn(threadId, { action: 'message', text });
      expect(result.done.cursor.phase).toBe(phase);
      expect(result.done.messages.map((message) => message.kind)).toEqual([
        'interjection_q',
        'interjection_a',
      ]);
      expect(threadRow(threadId)).toEqual(rowBefore);
      expect(stateCounts()).toEqual(countsBefore);
    };
    const threadId = (await createThread()).thread.id;
    for (const sample of samples)
      await expectInterjection(threadId, 'chapter_opening', sample);
    await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
    for (const sample of samples)
      await expectInterjection(threadId, 'beat_predict', sample);
    await turn(threadId, {
      action: 'message',
      text: '我猜并发读会把旧值回填回来',
    });
    for (const sample of samples)
      await expectInterjection(threadId, 'beat_reading', sample);
    await turn(threadId, { action: 'read_done' });
    expect(threadRow(threadId).cursor_phase).toBe('beat_predict');
    await turn(threadId, { action: 'message', text: '第二拍直觉' });
    await turn(threadId, { action: 'read_done' });
    expect(threadRow(threadId).cursor_phase).toBe('cluster_challenge');
    for (const sample of samples)
      await expectInterjection(threadId, 'cluster_challenge', sample);
    await turn(threadId, { action: 'skip' });
    await turn(threadId, { action: 'skip' });
    await turn(threadId, { action: 'skip' });
    expect(threadRow(threadId).cursor_phase).toBe('chapter_closing');
    await turn(threadId, { action: 'skip' });
    const closingRow = threadRow(threadId);
    expect(closingRow.cursor_phase).toBe('chapter_closing');
    for (const sample of samples)
      await expectInterjection(threadId, 'chapter_closing', sample);
    const closingMessage = (await getThread(threadId)).messages
      .filter((message) => message.kind === 'closing')
      .at(-1);
    expect(closingMessage?.structuredPayload?.closingStage).toBe('if_then');

    // Declarative guesses ending in 呢 stay on the mainline in beat_predict.
    for (const guess of ['应该是先删缓存呢', '是因为缓存没删呢']) {
      const guessThreadId = (await createThread()).thread.id;
      await turn(guessThreadId, { action: 'select_stance', stanceKey: 'A' });
      const guessed = await turn(guessThreadId, {
        action: 'message',
        text: guess,
      });
      expect(guessed.done.cursor.phase).toBe('beat_reading');
      expect(guessed.done.messages.map((message) => message.kind)).toEqual([
        'coach_turn',
        'reading_task',
      ]);
      expect(guessed.done.pendingConfirmDraft).toBeNull();
      expect(
        messageRows(guessThreadId).filter(
          (row) =>
            row.kind === 'interjection_q' || row.kind === 'interjection_a',
        ),
      ).toHaveLength(0);
    }
  }, 60000);

  it('keeps declarative statements with question-like characters and definition nouns on the mainline', async () => {
    for (const statement of [
      '哪怕缓存没过期也要先删',
      '几乎每次并发读都会回填旧值',
    ]) {
      const threadId = (await createThread()).thread.id;
      await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
      expect(threadRow(threadId).cursor_phase).toBe('beat_predict');
      const guessed = await turn(threadId, {
        action: 'message',
        text: statement,
      });
      expect(guessed.done.cursor.phase).toBe('beat_reading');
      expect(guessed.done.messages.map((message) => message.kind)).toEqual([
        'coach_turn',
        'reading_task',
      ]);
      expect(
        messageRows(threadId).filter(
          (row) =>
            row.kind === 'interjection_q' || row.kind === 'interjection_a',
        ),
      ).toHaveLength(0);
    }

    const challengeThreadId = (await createThread()).thread.id;
    await reachClusterChallenge(challengeThreadId);
    const graded = await turn(challengeThreadId, {
      action: 'message',
      text: '这个定义的来源是论文第三章',
    });
    expect(graded.done.cursor.phase).toBe('cluster_confirm');
    expect(graded.done.pendingConfirmDraft).not.toBeNull();
    expect(graded.done.messages.map((message) => message.kind)).toContain(
      'confirm_card',
    );
    expect(hits.at(-1)!.prompt).toContain('# Companion grade v1');
    expect(
      messageRows(challengeThreadId).filter(
        (row) => row.kind === 'interjection_q' || row.kind === 'interjection_a',
      ),
    ).toHaveLength(0);
  }, 60000);

  it('treats question-form oral commands as mainline commands and handles oral light opening and If-Then skip', async () => {
    const lightThreadId = (await createThread()).thread.id;
    const light = await turn(lightThreadId, {
      action: 'message',
      text: '可以切轻度模式吗？',
    });
    expect(light.done.cursor).toMatchObject({
      phase: 'chapter_opening',
      intensity: 'light',
    });
    expect(light.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'coach_turn',
      'opening',
    ]);
    const lightOpening = light.done.messages.at(-1)!;
    expect(lightOpening.content).toContain('轻度模式');
    expect(
      lightOpening.content
        .split(/[。！？!?\n]+/)
        .map((part) => part.trim())
        .filter(Boolean).length,
    ).toBeLessThanOrEqual(3);
    expect(lightOpening.structuredPayload?.stancePrompt).toBeUndefined();
    expect(
      light.done.messages.some((message) => message.kind === 'interjection_q'),
    ).toBe(false);
    const started = await turn(lightThreadId, { action: 'skip' });
    expect(started.done.cursor).toMatchObject({
      phase: 'beat_reading',
      intensity: 'light',
    });

    const escapeThreadId = (await createThread()).thread.id;
    await reachClusterChallenge(escapeThreadId);
    const countsBefore = stateCounts();
    const pendingBefore = pendingLearningEventCount();
    const escape = await turn(escapeThreadId, {
      action: 'message',
      text: '直接揭底吗？',
    });
    expect(escape.done.messages[0]!.structuredPayload?.action).toBe(
      'escape_reveal',
    );
    expect(
      escape.done.messages.some((message) => message.kind === 'interjection_q'),
    ).toBe(false);
    expect(
      escape.done.messages.some((message) => message.kind === 'confirm_card'),
    ).toBe(false);
    expect(stateCounts()).toEqual(countsBefore);
    expect(pendingLearningEventCount()).toBe(pendingBefore);

    const jumpThreadId = (await createThread()).thread.id;
    const jumped = await turn(jumpThreadId, {
      action: 'message',
      text: '可以从当前这页开始读吗？',
      currentPhysicalPage: 10,
    });
    expect(jumped.done.cursor.chapterId).toBe('ch2');
    expect(
      jumped.done.messages.some((message) => message.kind === 'jump_in'),
    ).toBe(true);
    expect(
      jumped.done.messages.some((message) => message.kind === 'interjection_q'),
    ).toBe(false);

    const jumpIntroThread = await createThread({ physicalPage: 10 });
    expect(jumpIntroThread.cursor.phase).toBe('jump_in_intro');
    await turn(jumpIntroThread.thread.id, {
      action: 'interjection',
      text: '这里说的旁路缓存是什么意思？',
    });
    expect(String(hits.at(-1)!.input.mainlineSummary)).toContain(
      '正在做空降定位开场',
    );

    const closingThreadId = (await createThread()).thread.id;
    await reachIfThenClosing(closingThreadId);
    const skipped = await turn(closingThreadId, {
      action: 'message',
      text: '跳过这一步',
    });
    expect(skipped.done.cursor.phase).toBe('chapter_done');
    expect(skipped.done.messages.at(-1)!.kind).toBe('transition');
    expect(
      count(
        'SELECT count(*) AS n FROM learning_events WHERE takeaway_json IS NOT NULL',
      ),
    ).toBe(0);
  }, 60000);

  it('excludes stale argument clusters from companion plans, jump-in placement and chapter overview', async () => {
    db.prepare(
      `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
       VALUES ('o_stale_child','book','ch1',9,'claim','陈旧论点下的知识点',?,'candidate',4,0,1,?,?)`,
    ).run(JSON.stringify([anchor(5)]), NOW, NOW);
    db.prepare(
      `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
       VALUES ('c_stale','book','ch1',9,'陈旧论证簇不该出现',?,?,?, '[]',5,1,0,?,?)`,
    ).run(
      JSON.stringify([anchor(5)]),
      JSON.stringify(['u3']),
      JSON.stringify(['o_stale_child']),
      NOW,
      NOW,
    );
    const detail = await createThread({ chapterId: 'ch1' });
    const opening = detail.messages[0]!;
    expect(
      opening.structuredPayload?.argumentTeasers?.map(
        (teaser) => teaser.clusterId,
      ),
    ).toEqual(['c_early', 'c_late']);
    expect(
      opening.structuredPayload?.argumentTeasers?.some(
        (teaser) => teaser.claim === '陈旧论证簇不该出现',
      ),
    ).toBe(false);
    const jumped = await createThread({ physicalPage: 6 });
    expect(jumped.cursor.clusterId).toBe('c_late');
    expect(jumped.messages[0]!.content).not.toContain('陈旧论证簇不该出现');
    expect(jumped.messages[0]!.structuredPayload?.jumpIn?.clusterId).toBe(
      'c_late',
    );
    const overview = await api<CompanionOverviewResponse>(
      buildCompanionOverviewRoute('book', 'ch1'),
    );
    expect(overview.clusters.map((cluster) => cluster.clusterId)).toEqual([
      'c_early',
      'c_late',
    ]);
    expect(
      overview.isolatedObjects.some(
        (object) => object.objectId === 'o_stale_child',
      ),
    ).toBe(true);
  }, 60000);
});
