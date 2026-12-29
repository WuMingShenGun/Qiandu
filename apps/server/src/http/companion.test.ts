import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCompanionCancelRoute,
  buildCompanionConfirmRoute,
  buildCompanionThreadRoute,
  buildCompanionThreadsRoute,
  buildCompanionTurnRoute,
  createManualClock,
  type CompanionConfirmResponse,
  type CompanionThreadResponse,
  type CompanionThreadsResponse,
  type CompanionStreamEvent,
} from '@qiandu/shared';
import { blockWrites } from '../../test/controlled-io.ts';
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
let hold: {
  readonly started: PromiseWithResolvers<Record<string, unknown>>;
  readonly release: PromiseWithResolvers<void>;
} | null;
let streamChunkSize: number;

function pageText(page: number) {
  return `第${page}页原文：缓存与记忆的一致性需要主动复述来检验。`;
}

function anchor(page: number, start = 0, end = pageText(page).length) {
  const quote = pageText(page).slice(start, end);
  return {
    kind: 'quote' as const,
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native' as const,
    startOffset: start,
    endOffset: end,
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
        extractedIfThen: null,
      });
    }
    const objects =
      (input.coverageObjects as Array<{ objectId: string }> | undefined) ?? [];
    return JSON.stringify({
      feedback: `评判：${String(input.answerText ?? '').slice(0, 24)}`,
      copyDetected: false,
      pointJudgments: objects.map((object) => ({
        objectId: object.objectId,
        verdict: 'hit',
        evidence: '说清了核心要点。',
        gap: '',
        evidenceAnchors: [],
      })),
      extractedIfThen: null,
    });
  }
  if (String(input.hintLevel ?? 'none') !== 'none')
    return `提示(${String(input.hintLevel)})。`;
  return phaseText(input);
}

function phaseText(input: Record<string, unknown>) {
  const cluster = input.cluster as { claim?: string } | null;
  const beat = input.beat as { beatIndex?: number; beatTotal?: number } | null;
  const challenge = input.challengeTarget as { label?: string } | null;
  switch (input.cursorPhase) {
    case 'beat_predict':
      return `预测：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段的困境是什么？`;
    case 'beat_debrief':
      return `对撞：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段揭底。`;
    case 'cluster_challenge':
      return `过招：${challenge?.label ?? cluster?.claim ?? ''}`;
    case 'chapter_closing':
      return '收束：本章完成，可以继续下一章。';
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

function seedBook(db: DatabaseSync) {
  db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at,source_language,qa_language,cognitive_archetype,reading_goal)
     VALUES ('book','hash','伴读书','book.pdf',1,'books/book.pdf','cognitive','undecided',1,12,'readable',?,?,'zh','zh','system_tech','把主动回忆用到日常学习')`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES ('front','book',0,'扉页',1,1,1,'1','1','outline',1,?,'front_matter',0,NULL,NULL),
       ('ch1','book',1,'第一章 缓存一致性',1,2,7,'2','7','outline',1,?,'content',1,2,7),
       ('ch2','book',2,'第二章 记忆提取',1,8,11,'8','11','outline',1,?,'content',1,8,11)`,
  ).run(NOW, NOW, NOW);
  const insertPage = db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES ('book',?,'native',?,?,'[]',1,?,600,800,?)`,
  );
  for (let page = 1; page <= 12; page++) {
    insertPage.run(
      page,
      String(page),
      pageText(page),
      pageText(page).length,
      NOW,
    );
  }
  const map = {
    schemaVer: 1,
    promptVersion: 'prep-questions.v5',
    generatedAt: NOW,
    questions: [
      {
        questionKey: 'q1',
        stem: '为什么先删缓存再写库会读到旧值？',
        whyItMatters: '很多人以为先删缓存就万事大吉',
        evidenceAnchors: [anchor(2)],
      },
    ],
    stance: {
      questionKey: 's1',
      stem: '你凭直觉觉得先删缓存安全吗？',
      options: [
        { key: 'A', label: '安全，删除后自然读到新值' },
        { key: 'B', label: '不安全，并发下会被旧值回填' },
        { key: 'C', label: '暂无直觉' },
      ],
    },
  };
  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,pre_reading_map_json,total_clusters,usable_clusters,total_objects,prepared_at,updated_at)
     VALUES ('ch1','book','ready','full',?,2,2,5,?,?),
       ('ch2','book','ready','full',NULL,0,0,3,?,?)`,
  ).run(JSON.stringify(map), NOW, NOW, NOW, NOW);
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES ('u1','book','ch1',0,?,?,2,3,10,?),
       ('u2','book','ch1',1,?,?,4,4,10,?),
       ('u3','book','ch1',2,?,?,5,5,10,?),
       ('u4','book','ch1',3,?,?,6,6,10,?),
       ('u5','book','ch1',4,?,?,7,7,10,?),
       ('v1','book','ch2',0,?,?,8,9,10,?),
       ('v2','book','ch2',1,?,?,10,11,10,?)`,
  ).run(
    JSON.stringify(anchor(2)),
    JSON.stringify(anchor(3)),
    NOW,
    JSON.stringify(anchor(4)),
    JSON.stringify(anchor(4)),
    NOW,
    JSON.stringify(anchor(5)),
    JSON.stringify(anchor(5)),
    NOW,
    JSON.stringify(anchor(6)),
    JSON.stringify(anchor(6)),
    NOW,
    JSON.stringify(anchor(7)),
    JSON.stringify(anchor(7)),
    NOW,
    JSON.stringify(anchor(8)),
    JSON.stringify(anchor(9)),
    NOW,
    JSON.stringify(anchor(10)),
    JSON.stringify(anchor(11)),
    NOW,
  );
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES ('c_late','book','ch1',0,'先删缓存存在并发旧值回填',?,?,?, '[]',4,0,0,?,?),
       ('c_early','book','ch1',5,'旁路缓存先更新数据库再删缓存',?,?,?, '[]',5,0,0,?,?)`,
  ).run(
    JSON.stringify([anchor(6), anchor(7)]),
    JSON.stringify(['u4', 'u5']),
    JSON.stringify(['o4', 'o5']),
    NOW,
    NOW,
    JSON.stringify([anchor(2)]),
    JSON.stringify(['u1', 'u2', 'u3']),
    JSON.stringify(['o1', 'o2', 'o3']),
    NOW,
    NOW,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?, 'book', ?, ?, 'claim', ?, ?, 'candidate', ?, 0, 1, ?, ?)`,
  );
  insertObject.run(
    'o1',
    'ch1',
    0,
    '先更新数据库',
    JSON.stringify([anchor(2)]),
    5,
    NOW,
    NOW,
  );
  insertObject.run(
    'o2',
    'ch1',
    1,
    '再删除缓存',
    JSON.stringify([anchor(4)]),
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o3',
    'ch1',
    2,
    '避免旧值回填',
    JSON.stringify([anchor(5)]),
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
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o5',
    'ch1',
    4,
    '延迟双删',
    JSON.stringify([anchor(7)]),
    3,
    NOW,
    NOW,
  );
  insertObject.run(
    'iso_low',
    'ch2',
    0,
    '重复阅读容易产生熟悉错觉',
    JSON.stringify([anchor(8)]),
    2,
    NOW,
    NOW,
  );
  insertObject.run(
    'iso_high',
    'ch2',
    1,
    '主动回忆比重复阅读更牢固',
    JSON.stringify([anchor(9)]),
    5,
    NOW,
    NOW,
  );
  insertObject.run(
    'iso_mid',
    'ch2',
    2,
    '间隔提取能延长记忆保持',
    JSON.stringify([anchor(10)]),
    4,
    NOW,
    NOW,
  );
  // Archive + learning ledger rows that companion deletion must never touch.
  db.prepare(
    `INSERT INTO checkpoint_threads (id,book_id,chapter_id,question_id,seq,title,is_confirmed,created_at,updated_at)
     VALUES ('ct-archive','book','ch1','q-archive',1,'旧回顾线程',1,?,?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO checkpoint_messages (id,thread_id,book_id,role,intent,content,created_at)
     VALUES ('cm-archive','ct-archive','book','user','answer','旧回答',?)`,
  ).run(NOW);
  db.prepare(
    `INSERT INTO learning_events (id,book_id,chapter_id,cluster_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,answer_text,answer_mode,confirmed_at,state_write,started_at,local_day,created_at,takeaway_json)
     VALUES ('le-archive','book','ch1','c_early','["o1"]','checkpoint','cluster_end','{}','确认过','free_text',?,1,?,'2026-12-29',?,?)`,
  ).run(
    NOW,
    NOW,
    NOW,
    JSON.stringify({
      schemaVer: 1,
      kind: 'if_then',
      title: '保留收获',
      body: '如果遇到缓存问题，我就先检查写库顺序。',
      source: {
        chapterId: 'ch1',
        objectIds: ['o2'],
        noteId: null,
        anchorPage: 2,
      },
    }),
  );
  db.prepare(
    `INSERT INTO review_items (id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,state_version,created_at,updated_at)
     VALUES ('ri-archive','book','o1','{"stability":1,"difficulty":5,"elapsedDays":0,"scheduledDays":1,"reps":1,"lapses":0,"state":0,"lastReview":null,"due":"2027-01-01T00:00:00.000Z"}','2027-01-01T00:00:00Z','hit','good',1,?,?)`,
  ).run(NOW, NOW);
}

beforeEach(async () => {
  clock.set('2026-12-29T12:00:00.000Z');
  root = mkdtempSync(join(tmpdir(), 'qiandu-companion-'));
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
  hold = null;
  streamChunkSize = 24;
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
    const currentHold = hold;
    if (currentHold) currentHold.started.resolve(input);
    const content = stubReply(prompt, input);
    if (currentHold) await currentHold.release.promise;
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
    const pieces: string[] = [];
    for (let index = 0; index < content.length; index += streamChunkSize)
      pieces.push(content.slice(index, index + streamChunkSize));
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { reasoning_content: '思考中' } }],
      })}\n\n`,
    );
    for (const piece of pieces)
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: piece } }],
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
  hold?.release.resolve();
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
        code: (
          {
            400: 'VALIDATION_ERROR',
            403: 'FORBIDDEN',
            404: 'NOT_FOUND',
            409: 'SUBMISSION_CONFLICT',
            422: 'VALIDATION_ERROR',
            503: 'MODEL_UNAVAILABLE',
          } as Record<number, string>
        )[expected],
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

async function streamTurn(
  threadId: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const response = await fetch(
    url + buildCompanionTurnRoute('book', threadId),
    {
      method: 'POST',
      headers: turnHeaders,
      body: JSON.stringify({ requestId: randomUUID(), ...body }),
      signal,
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
  if (expected >= 400 && result.status !== 200) {
    expect(result.status, result.raw).toBe(expected);
    expect(result.contentType).toContain('application/json');
    expect(result.json).toMatchObject({
      error: {
        code: (
          {
            400: 'VALIDATION_ERROR',
            403: 'FORBIDDEN',
            404: 'NOT_FOUND',
            409: 'SUBMISSION_CONFLICT',
            422: 'QUALITY_GATE_FAILED',
            503: 'MODEL_UNAVAILABLE',
          } as Record<number, string>
        )[expected],
      },
    });
    return undefined as never;
  }
  expect(result.status, result.raw).toBe(200);
  expect(result.contentType).toContain('text/event-stream');
  const done = result.frames.find((frame) => frame.type === 'done');
  expect(done, result.raw).toBeDefined();
  expect(done!.data.type).toBe('done');
  return done!.data.type === 'done' ? done!.data : (undefined as never);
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

async function confirmTurn(
  threadId: string,
  eventId: string,
  body: Record<string, unknown> = {},
): Promise<CompanionConfirmResponse> {
  return api<CompanionConfirmResponse>(
    buildCompanionConfirmRoute('book', threadId),
    { body: { eventId, requestId: randomUUID(), ...body } },
  );
}

const count = (sql: string, ...params: Array<string | number>) =>
  Number(
    (
      db.prepare(sql).get(...params) as {
        n: number;
      }
    ).n,
  );

function messagesFor(threadId: string) {
  return db
    .prepare(
      'SELECT * FROM companion_messages WHERE thread_id=? ORDER BY seq ASC',
    )
    .all(threadId) as Array<{
    seq: number;
    role: string;
    kind: string;
    content: string;
    structured_payload_json: string | null;
    cursor_snapshot_json: string | null;
  }>;
}

function threadRow(threadId: string) {
  return db
    .prepare('SELECT * FROM companion_threads WHERE id=?')
    .get(threadId) as {
    cursor_chapter_id: string | null;
    cursor_cluster_id: string | null;
    cursor_unit_id: string | null;
    cursor_phase: string;
    updated_at: string;
  };
}

describe('companion dialogue flow HTTP + SSE', () => {
  it('creates, lists, loads, renames, reconfigures, switches chapters, and validates thread CRUD', async () => {
    expect(
      (await api<CompanionThreadsResponse>(buildCompanionThreadsRoute('book')))
        .threads,
    ).toEqual([]);

    const detail = await createThread();
    expect(detail.messages).toHaveLength(1);
    expect(detail.thread.title).toBe('第一章 缓存一致性');
    expect(detail.cursor).toMatchObject({
      phase: 'chapter_opening',
      trackMode: 'read_guided',
      intensity: 'standard',
      chapterId: 'ch1',
      chapterTitle: '第一章 缓存一致性',
      clusterTotal: 2,
      beatIndex: null,
      physicalPage: 2,
    });
    expect(detail.activeBeatSpan).toBeNull();
    expect(detail.needsLessonUpgrade).toBe(true);
    const opening = detail.messages[0]!;
    expect(opening).toMatchObject({
      role: 'assistant',
      seq: 1,
      kind: 'opening',
    });
    expect(opening.structuredPayload?.contradictionMap).toEqual({
      coreQuestion: '你凭直觉觉得先删缓存安全吗？',
      targetMisconception: '很多人以为先删缓存就万事大吉',
    });
    expect(opening.structuredPayload?.argumentTeasers).toEqual([
      {
        clusterId: 'c_early',
        claim: '旁路缓存先更新数据库再删缓存',
        physicalPage: 2,
      },
      {
        clusterId: 'c_late',
        claim: '先删缓存存在并发旧值回填',
        physicalPage: 6,
      },
    ]);
    expect(opening.structuredPayload?.stancePrompt).toEqual({
      question: '你凭直觉觉得先删缓存安全吗？',
      options: [
        { key: 'A', label: '安全，删除后自然读到新值' },
        { key: 'B', label: '不安全，并发下会被旧值回填' },
      ],
      skipLabel: '暂无直觉',
    });
    expect(opening.content).toContain('很多人以为先删缓存就万事大吉');
    expect(opening.content).toContain('你凭直觉觉得先删缓存安全吗？');
    expect(opening.content).not.toMatch(/分钟|倒计时|FSRS|L1|L2/);

    const listed = await api<CompanionThreadsResponse>(
      buildCompanionThreadsRoute('book'),
    );
    expect(listed.threads).toHaveLength(1);
    expect(listed.threads[0]).toMatchObject({
      id: detail.thread.id,
      title: '第一章 缓存一致性',
      cursor: { chapterTitle: '第一章 缓存一致性', phase: 'chapter_opening' },
    });

    const renamed = await api<CompanionThreadResponse>(
      buildCompanionThreadRoute('book', detail.thread.id),
      {
        method: 'PATCH',
        body: {
          title: '  我的缓存主线  ',
          trackMode: 'coach_explain',
          intensity: 'light',
        },
      },
    );
    expect(renamed.detail.thread.title).toBe('我的缓存主线');
    expect(renamed.detail.cursor).toMatchObject({
      trackMode: 'coach_explain',
      intensity: 'light',
    });

    const switched = await api<CompanionThreadResponse>(
      buildCompanionThreadRoute('book', detail.thread.id),
      { method: 'PATCH', body: { chapterId: 'ch2' } },
    );
    expect(switched.detail.cursor).toMatchObject({
      chapterId: 'ch2',
      chapterTitle: '第二章 记忆提取',
      phase: 'chapter_opening',
      clusterId: null,
      unitId: null,
      clusterTotal: 0,
      intensity: 'light',
    });
    expect(switched.detail.messages).toHaveLength(2);
    const switchedOpening = switched.detail.messages[1]!;
    expect(switchedOpening.kind).toBe('opening');
    expect(switchedOpening.content).toContain(
      '已把这条对话切到《第二章 记忆提取》',
    );
    expect(switchedOpening.content).toContain('按原文顺序一小段一小段读过去');
    expect(switchedOpening.structuredPayload?.stancePrompt).toBeUndefined();

    const ch2Thread = await createThread({
      chapterId: 'ch2',
      title: '记忆提取专线',
      intensity: 'standard',
    });
    expect(ch2Thread.thread.title).toBe('记忆提取专线');
    expect(ch2Thread.cursor.chapterId).toBe('ch2');
    expect(
      ch2Thread.messages[0]!.structuredPayload?.stancePrompt,
    ).toMatchObject({
      question: '主动回忆比重复阅读更牢固',
    });

    await api(buildCompanionThreadsRoute('missing'), { expected: 404 });
    await api(buildCompanionThreadRoute('book', 'missing'), { expected: 404 });
    await api(buildCompanionThreadsRoute('book'), {
      body: { unknown: true },
      expected: 400,
    });
    await api(buildCompanionThreadRoute('book', detail.thread.id), {
      method: 'PATCH',
      body: { title: '   ' },
      expected: 400,
    });
    await api(buildCompanionThreadRoute('book', detail.thread.id), {
      method: 'PATCH',
      body: { trackMode: 'telepathy' },
      expected: 400,
    });
    await api(buildCompanionThreadRoute('book', detail.thread.id), {
      method: 'PATCH',
      body: { chapterId: 'not-this-book' },
      expected: 422,
    });
    await api(buildCompanionThreadsRoute('book'), {
      body: { chapterId: 'not-this-book' },
      expected: 422,
    });
  });

  it('orders opening argument teasers by each cluster earliest anchor even when stored anchors_json is unsorted', async () => {
    db.prepare(
      `UPDATE argument_clusters SET anchors_json=? WHERE id='c_late'`,
    ).run(JSON.stringify([anchor(7), anchor(2, 18, 22), anchor(2, 5, 10)]));
    db.prepare(
      `UPDATE argument_clusters SET anchors_json=? WHERE id='c_early'`,
    ).run(JSON.stringify([anchor(2, 12, 16)]));
    const samePageOffset = await createThread();
    const samePageOpening = samePageOffset.messages[0]!;
    expect(samePageOpening.structuredPayload?.argumentTeasers).toEqual([
      {
        clusterId: 'c_late',
        claim: '先删缓存存在并发旧值回填',
        physicalPage: 2,
      },
      {
        clusterId: 'c_early',
        claim: '旁路缓存先更新数据库再删缓存',
        physicalPage: 2,
      },
    ]);
    expect(samePageOpening.content).toContain(
      '1. 先删缓存存在并发旧值回填（第 2 页）',
    );
    expect(samePageOpening.content).toContain(
      '2. 旁路缓存先更新数据库再删缓存（第 2 页）',
    );

    db.prepare(
      `UPDATE argument_clusters SET anchors_json=? WHERE id='c_late'`,
    ).run(JSON.stringify([anchor(7), anchor(2)]));
    db.prepare(
      `UPDATE argument_clusters SET anchors_json=? WHERE id='c_early'`,
    ).run(JSON.stringify([anchor(5)]));
    const differentPages = await createThread();
    const differentPageOpening = differentPages.messages[0]!;
    expect(differentPageOpening.structuredPayload?.argumentTeasers).toEqual([
      {
        clusterId: 'c_late',
        claim: '先删缓存存在并发旧值回填',
        physicalPage: 2,
      },
      {
        clusterId: 'c_early',
        claim: '旁路缓存先更新数据库再删缓存',
        physicalPage: 5,
      },
    ]);
    expect(differentPageOpening.content).toContain(
      '1. 先删缓存存在并发旧值回填（第 2 页）',
    );
    expect(differentPageOpening.content).toContain(
      '2. 旁路缓存先更新数据库再删缓存（第 5 页）',
    );
  });

  it('deletes only the companion thread and messages, never archive threads, learning events, review items, or takeaways', async () => {
    const detail = await createThread();
    const before = {
      events: count('SELECT count(*) AS n FROM learning_events'),
      reviews: count('SELECT count(*) AS n FROM review_items'),
      takeaways: count(
        'SELECT count(*) AS n FROM learning_events WHERE takeaway_json IS NOT NULL',
      ),
      checkpoints: count('SELECT count(*) AS n FROM checkpoint_threads'),
      checkpointMessages: count(
        'SELECT count(*) AS n FROM checkpoint_messages',
      ),
      messages: count('SELECT count(*) AS n FROM companion_messages'),
    };
    const deleted = await api<{ deletedThreadId: string }>(
      buildCompanionThreadRoute('book', detail.thread.id),
      { method: 'DELETE' },
    );
    expect(deleted).toEqual({ deletedThreadId: detail.thread.id });
    await api(buildCompanionThreadRoute('book', detail.thread.id), {
      expected: 404,
    });
    expect(count('SELECT count(*) AS n FROM companion_messages')).toBe(0);
    expect(count('SELECT count(*) AS n FROM companion_threads')).toBe(0);
    expect(count('SELECT count(*) AS n FROM learning_events')).toBe(
      before.events,
    );
    expect(count('SELECT count(*) AS n FROM review_items')).toBe(
      before.reviews,
    );
    expect(
      count(
        'SELECT count(*) AS n FROM learning_events WHERE takeaway_json IS NOT NULL',
      ),
    ).toBe(before.takeaways);
    expect(count('SELECT count(*) AS n FROM checkpoint_threads')).toBe(
      before.checkpoints,
    );
    expect(count('SELECT count(*) AS n FROM checkpoint_messages')).toBe(
      before.checkpointMessages,
    );
    expect(before.messages).toBeGreaterThan(0);
    const event = db
      .prepare(
        'SELECT answer_text, takeaway_json FROM learning_events WHERE id=?',
      )
      .get('le-archive') as { answer_text: string; takeaway_json: string };
    expect(event.answer_text).toBe('确认过');
    expect(JSON.parse(event.takeaway_json)).toMatchObject({
      title: '保留收获',
    });
  });

  it('drives the full guided loop across sorted multi-beat clusters, chapter closing, and next-chapter continuation', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;

    const stance = await turn(threadId, {
      requestId: 'stance-1',
      action: 'select_stance',
      stanceKey: 'A',
      currentPhysicalPage: 2,
    });
    expect(stance.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: 'c_early',
      clusterIndex: 1,
      clusterTotal: 2,
      unitId: 'u1',
      beatIndex: 1,
      beatTotal: 3,
      physicalPage: 2,
    });
    expect(stance.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'prediction',
    ]);
    expect(stance.activeBeatSpan).toMatchObject({
      startPhysicalPage: 2,
      endPhysicalPage: 3,
      beatIndex: 1,
      beatTotal: 3,
      clusterIndex: 1,
      clusterTotal: 2,
      clusterId: 'c_early',
      unitId: 'u1',
    });
    expect(stance.messages[0]!.cursorSnapshot?.phase).toBe('chapter_opening');
    expect(stance.messages[1]!.modelMeta).toMatchObject({
      modelUsed: 'reader',
      providerName: 'Local',
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.prompt).toContain('# Companion coach v1');
    expect(hits[0]!.rawBody.tools).toBeUndefined();
    expect(hits[0]!.input).toMatchObject({
      qaLanguage: 'zh',
      cognitiveArchetype: 'system_tech',
      trackMode: 'read_guided',
      intensity: 'standard',
      cursorPhase: 'beat_predict',
      readingGoal: '把主动回忆用到日常学习',
    });
    expect(String(hits[0]!.input.unitSourceText)).toContain(pageText(2));
    const detailAfterStance = await getThread(threadId);
    expect(detailAfterStance.messages).toHaveLength(3);
    expect(detailAfterStance.activeBeatSpan?.startAnchor).toEqual(anchor(2));
    expect(detailAfterStance.activeBeatSpan?.endAnchor).toEqual(anchor(3));
    expect(detailAfterStance.needsLessonUpgrade).toBe(true);

    const guessHits = hits.length;
    const reading = await turn(threadId, {
      requestId: 'guess-1',
      action: 'message',
      text: '我猜先删缓存后，旧值会被并发读回填',
    });
    expect(reading.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'u1',
      beatIndex: 1,
      beatTotal: 3,
    });
    expect(reading.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'reading_task',
    ]);
    expect(reading.messages[1]!.structuredPayload?.readingTask).toMatchObject({
      startPhysicalPage: 2,
      endPhysicalPage: 3,
      beatIndex: 1,
      beatTotal: 3,
      clusterIndex: 1,
      clusterTotal: 2,
      clusterId: 'c_early',
      unitId: 'u1',
      startAnchor: anchor(2),
      endAnchor: anchor(3),
    });
    expect(reading.messages[1]!.content).toContain('PDF 第 2–3 页');
    expect(reading.messages[1]!.content).toContain('论点 1/2 · 第 1/3 段');
    expect(reading.messages[1]!.content).not.toMatch(/分钟|倒计时/);
    expect(reading.activeBeatSpan).not.toBeNull();
    expect(hits).toHaveLength(guessHits);

    const firstReadDone = await turn(threadId, {
      requestId: 'read-1',
      action: 'read_done',
    });
    expect(firstReadDone.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: 'c_early',
      unitId: 'u2',
      beatIndex: 2,
      beatTotal: 3,
    });
    expect(firstReadDone.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'debrief',
      'prediction',
    ]);
    expect(firstReadDone.messages[1]!.cursorSnapshot?.phase).toBe(
      'beat_debrief',
    );
    expect(firstReadDone.messages[2]!.cursorSnapshot?.phase).toBe(
      'beat_predict',
    );
    expect(hits).toHaveLength(guessHits + 2);
    expect(hits[guessHits]!.prompt).toContain(
      '我猜先删缓存后，旧值会被并发读回填',
    );

    const secondReadDone = await turn(threadId, {
      requestId: 'read-2',
      action: 'skip',
    });
    expect(secondReadDone.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'u2',
    });
    const thirdReadDone = await turn(threadId, {
      requestId: 'read-3',
      action: 'read_done',
    });
    expect(thirdReadDone.cursor).toMatchObject({
      phase: 'beat_predict',
      unitId: 'u3',
      beatIndex: 3,
      beatTotal: 3,
    });
    // Skip prediction directly to reading, then finish the final beat.
    const skipPredict = await turn(threadId, {
      requestId: 'skip-predict',
      action: 'skip',
      text: '跳过预测',
    });
    expect(skipPredict.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'u3',
    });
    expect(skipPredict.messages.some((m) => m.kind === 'prediction')).toBe(
      false,
    );
    const finalBeatRead = await turn(threadId, {
      requestId: 'read-4',
      action: 'read_done',
    });
    expect(finalBeatRead.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: 'c_early',
      clusterIndex: 1,
      clusterTotal: 2,
    });
    expect(finalBeatRead.activeBeatSpan).toBeNull();
    expect(finalBeatRead.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'debrief',
      'challenge',
    ]);
    expect(finalBeatRead.messages[2]!.structuredPayload?.challenge).toEqual({
      kind: 'cluster',
      clusterId: 'c_early',
      objectId: null,
      label: '旁路缓存先更新数据库再删缓存',
    });

    const challengeAnswer = await turn(threadId, {
      requestId: 'challenge-1',
      action: 'message',
      text: '先写库再删缓存，避免并发读回填旧值',
    });
    expect(challengeAnswer.cursor).toMatchObject({
      phase: 'cluster_confirm',
      clusterId: 'c_early',
      clusterIndex: 1,
      clusterTotal: 2,
    });
    expect(challengeAnswer.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'coach_turn',
      'confirm_card',
    ]);
    const firstDraft = challengeAnswer.pendingConfirmDraft!;
    expect(firstDraft.challenge).toMatchObject({
      kind: 'cluster',
      clusterId: 'c_early',
    });
    expect(firstDraft.points.map((point) => point.objectId)).toEqual([
      'o1',
      'o2',
      'o3',
    ]);
    expect(
      challengeAnswer.messages.find((m) => m.kind === 'confirm_card')!
        .learningEventId,
    ).toBe(firstDraft.eventId);
    const confirmedFirst = await confirmTurn(threadId, firstDraft.eventId);
    expect(confirmedFirst.confirmation.idempotentReplay).toBe(false);
    expect(confirmedFirst.detail.pendingConfirmDraft).toBeNull();
    expect(confirmedFirst.detail.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: 'c_late',
      clusterIndex: 2,
      clusterTotal: 2,
      unitId: 'u4',
      beatIndex: 1,
      beatTotal: 2,
      physicalPage: 6,
    });

    const flow: Array<{
      readonly body: Record<string, unknown>;
      readonly phase: string;
      readonly unitId?: string | null;
    }> = [
      {
        body: { action: 'read_done' },
        phase: 'beat_reading',
        unitId: 'u4',
      },
      {
        body: { action: 'read_done' },
        phase: 'beat_predict',
        unitId: 'u5',
      },
      {
        body: { action: 'read_done' },
        phase: 'beat_reading',
        unitId: 'u5',
      },
      {
        body: { action: 'read_done' },
        phase: 'cluster_challenge',
        unitId: 'u5',
      },
    ];
    for (const [index, step] of flow.entries()) {
      const result = await turn(threadId, {
        requestId: `flow-${index}`,
        ...step.body,
      });
      expect(result.cursor.phase).toBe(step.phase);
      if (step.unitId) expect(result.cursor.unitId).toBe(step.unitId);
    }

    const lastChallenge = await turn(threadId, {
      requestId: 'challenge-2',
      action: 'message',
      text: '延迟双删再兜底',
    });
    expect(lastChallenge.cursor.phase).toBe('cluster_confirm');
    expect(lastChallenge.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'coach_turn',
      'confirm_card',
    ]);
    const lastDraft = lastChallenge.pendingConfirmDraft!;
    expect(lastDraft.points.map((point) => point.objectId)).toEqual([
      'o4',
      'o5',
    ]);
    const confirmedLast = await confirmTurn(threadId, lastDraft.eventId);
    expect(confirmedLast.detail.cursor.phase).toBe('chapter_closing');
    expect(
      confirmedLast.detail.messages.some(
        (m) => m.structuredPayload?.challenge?.kind === 'rescue',
      ),
    ).toBe(false);
    const closing = confirmedLast.detail.messages
      .filter((message) => message.kind === 'closing')
      .at(-1)!;
    expect(closing.structuredPayload?.closingStage).toBe('if_then');
    expect(closing.structuredPayload?.chapterContinuation).toEqual({
      nextChapterId: 'ch2',
      nextChapterTitle: '第二章 记忆提取',
      isLastChapter: false,
    });

    const nextChapter = await turn(threadId, {
      requestId: 'continue-2',
      action: 'continue_next_chapter',
    });
    expect(nextChapter.cursor).toMatchObject({
      chapterId: 'ch2',
      chapterTitle: '第二章 记忆提取',
      phase: 'chapter_opening',
      clusterId: null,
      unitId: null,
      clusterTotal: 0,
    });
    expect(nextChapter.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'opening',
    ]);
    expect(nextChapter.messages[1]!.content).toContain(
      '我们继续读下一章《第二章 记忆提取》',
    );
    expect(
      nextChapter.messages[1]!.structuredPayload?.contradictionMap,
    ).toEqual({
      coreQuestion: '主动回忆比重复阅读更牢固',
      targetMisconception:
        '先别急着下结论——带着自己的直觉去读，看看原文在哪里推翻或修正它。',
    });
    const finalDetail = await getThread(threadId);
    expect(finalDetail.messages.length).toBeGreaterThan(20);
    expect(finalDetail.messages.map((message) => message.seq)).toEqual(
      finalDetail.messages.map((_, index) => index + 1),
    );
  });

  it('degrades zero-cluster chapters into unit reading beats plus single-point orphan checks and last-chapter closing', async () => {
    const detail = await createThread({
      chapterId: 'ch2',
      intensity: 'light',
    });
    const threadId = detail.thread.id;
    // Light mode opening skips the prior stance prompt.
    expect(detail.messages[0]!.structuredPayload?.stancePrompt).toBeUndefined();
    expect(detail.messages[0]!.content).toContain('轻度模式');

    const start = await turn(threadId, {
      requestId: 'ch2-start',
      action: 'skip',
    });
    // Light mode skips beat_predict and goes straight to a reading task.
    expect(start.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'v1',
      beatIndex: 1,
      beatTotal: 2,
    });
    expect(start.messages.map((m) => m.kind)).toEqual([
      'coach_turn',
      'reading_task',
    ]);
    expect(hits).toHaveLength(0);

    const finishV1 = await turn(threadId, {
      requestId: 'ch2-v1',
      action: 'read_done',
    });
    expect(finishV1.cursor).toMatchObject({
      phase: 'beat_reading',
      unitId: 'v2',
      beatIndex: 2,
      beatTotal: 2,
    });
    expect(finishV1.messages.map((m) => m.kind)).toEqual([
      'coach_turn',
      'debrief',
      'reading_task',
    ]);

    const finishV2 = await turn(threadId, {
      requestId: 'ch2-v2',
      action: 'read_done',
    });
    expect(finishV2.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: null,
      unitId: null,
    });
    expect(finishV2.activeBeatSpan).toBeNull();
    expect(finishV2.messages.map((m) => m.kind)).toEqual([
      'coach_turn',
      'debrief',
      'challenge',
    ]);
    expect(finishV2.messages[2]!.structuredPayload?.challenge).toEqual({
      kind: 'orphan',
      clusterId: null,
      objectId: 'iso_high',
      label: '主动回忆比重复阅读更牢固',
    });

    const answerFirst = await turn(threadId, {
      requestId: 'ch2-orphan-1',
      action: 'message',
      text: '主动回忆时要合上书自己重建',
    });
    expect(answerFirst.cursor).toMatchObject({
      phase: 'cluster_confirm',
      clusterId: null,
    });
    expect(answerFirst.messages.map((m) => m.kind)).toEqual([
      'coach_turn',
      'coach_turn',
      'confirm_card',
    ]);
    const firstOrphanDraft = answerFirst.pendingConfirmDraft!;
    expect(firstOrphanDraft.challenge).toMatchObject({
      kind: 'orphan',
      objectId: 'iso_high',
    });
    const confirmedFirstOrphan = await confirmTurn(
      threadId,
      firstOrphanDraft.eventId,
    );
    expect(confirmedFirstOrphan.detail.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: null,
    });
    expect(
      confirmedFirstOrphan.detail.messages
        .filter((m) => m.kind === 'challenge')
        .at(-1)!.structuredPayload?.challenge,
    ).toEqual({
      kind: 'orphan',
      clusterId: null,
      objectId: 'iso_mid',
      label: '间隔提取能延长记忆保持',
    });

    const answerSecond = await turn(threadId, {
      requestId: 'ch2-orphan-2',
      action: 'message',
      text: '隔一天再自测一次',
    });
    expect(answerSecond.cursor.phase).toBe('cluster_confirm');
    const secondOrphanDraft = answerSecond.pendingConfirmDraft!;
    const confirmedSecondOrphan = await confirmTurn(
      threadId,
      secondOrphanDraft.eventId,
    );
    expect(confirmedSecondOrphan.detail.cursor.phase).toBe('chapter_closing');
    expect(
      confirmedSecondOrphan.detail.messages.some(
        (m) => m.structuredPayload?.challenge?.kind === 'rescue',
      ),
    ).toBe(false);
    const closing = confirmedSecondOrphan.detail.messages.find(
      (m) => m.kind === 'closing',
    )!;
    expect(closing.structuredPayload?.closingStage).toBe('if_then');
    expect(closing.structuredPayload?.chapterContinuation).toEqual({
      nextChapterId: null,
      nextChapterTitle: null,
      isLastChapter: true,
    });

    const noNext = await turn(threadId, {
      requestId: 'ch2-continue',
      action: 'continue_next_chapter',
    });
    expect(noNext.cursor.phase).toBe('chapter_done');
    expect(noNext.messages.map((m) => m.kind)).toEqual([
      'coach_turn',
      'transition',
    ]);
    expect(noNext.messages[1]!.content).toContain('已经是最后一章了');
  });

  it('skips a reading beat without generating a debrief and skips a cluster challenge to the next cluster', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await turn(threadId, {
      requestId: 'skip-stance',
      action: 'select_stance',
      stanceKey: 'A',
    });
    await turn(threadId, {
      requestId: 'skip-guess',
      action: 'message',
      text: '直觉猜测',
    });
    const skipped = await turn(threadId, {
      requestId: 'skip-read',
      action: 'skip',
    });
    expect(skipped.cursor).toMatchObject({
      phase: 'beat_predict',
      unitId: 'u2',
      beatIndex: 2,
    });
    expect(skipped.messages.map((m) => m.kind)).toEqual([
      'coach_turn',
      'prediction',
    ]);
    expect(skipped.messages.some((m) => m.kind === 'debrief')).toBe(false);

    // Drive straight to the cluster challenge then skip it.
    await turn(threadId, { requestId: 's2', action: 'skip' });
    await turn(threadId, { requestId: 's3', action: 'read_done' });
    expect(threadRow(threadId).cursor_phase).toBe('beat_predict');
    await turn(threadId, { requestId: 's4', action: 'skip' });
    const atChallenge = await turn(threadId, {
      requestId: 's5',
      action: 'read_done',
    });
    expect(atChallenge.cursor.phase).toBe('cluster_challenge');
    const skippedChallenge = await turn(threadId, {
      requestId: 's6',
      action: 'skip',
    });
    expect(skippedChallenge.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: 'c_late',
      unitId: 'u4',
    });
    expect(
      skippedChallenge.messages.some(
        (m) => m.kind === 'challenge' && m.role === 'assistant',
      ),
    ).toBe(false);
  });

  it('replays completed requestIds idempotently, rejects mismatched payloads, and coalesces in-flight duplicates', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    const requestId = 'idem-1';
    const body = { requestId, action: 'select_stance', stanceKey: 'B' };
    const first = await turn(threadId, body);
    const rowsAfterFirst = messagesFor(threadId).length;
    const hitsAfterFirst = hits.length;
    const replay = await turn(threadId, body);
    expect(replay.messages.map((m) => m.id)).toEqual(
      first.messages.map((m) => m.id),
    );
    expect(messagesFor(threadId)).toHaveLength(rowsAfterFirst);
    expect(hits).toHaveLength(hitsAfterFirst);

    await turn(threadId, { ...body, stanceKey: 'A' }, 409);
    await turn(threadId, { requestId, action: 'skip' }, 409);

    // Concurrent duplicate requestId while a model response is held.
    const thread2 = await createThread();
    hold = {
      started: Promise.withResolvers<Record<string, unknown>>(),
      release: Promise.withResolvers<void>(),
    };
    const concurrentId = 'idem-concurrent';
    const concurrentBody = {
      requestId: concurrentId,
      action: 'select_stance',
      stanceKey: 'A',
    };
    const firstPair = streamTurn(thread2.thread.id, concurrentBody);
    await hold.started.promise;
    const secondPair = streamTurn(thread2.thread.id, concurrentBody);
    // A different requestId on the same busy thread conflicts immediately.
    const busy = await streamTurn(thread2.thread.id, {
      requestId: 'busy-other',
      action: 'skip',
    });
    expect(busy.status).toBe(409);
    expect(busy.json).toMatchObject({
      error: { code: 'SUBMISSION_CONFLICT' },
    });
    const hitsWhileHeld = hits.length;
    hold.release.resolve();
    const [firstStream, secondStream] = await Promise.all([
      firstPair,
      secondPair,
    ]);
    for (const stream of [firstStream, secondStream]) {
      expect(stream.status).toBe(200);
      expect(stream.frames.some((frame) => frame.type === 'done')).toBe(true);
    }
    expect(hits.length).toBe(hitsWhileHeld);
    const userMessages = messagesFor(thread2.thread.id).filter(
      (row) => row.role === 'user',
    );
    expect(userMessages).toHaveLength(1);
    expect(
      messagesFor(thread2.thread.id).filter((row) => row.kind === 'prediction'),
    ).toHaveLength(1);
    hold = null;
  });

  it('cancel endpoint and client disconnect abort in-flight turns with zero dirty messages or cursor drift, then allow retry', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    const beforeMessages = messagesFor(threadId).length;
    const beforeCursor = threadRow(threadId);

    hold = {
      started: Promise.withResolvers<Record<string, unknown>>(),
      release: Promise.withResolvers<void>(),
    };
    const requestId = 'cancel-1';
    const pending = streamTurn(threadId, {
      requestId,
      action: 'select_stance',
      stanceKey: 'A',
    });
    await hold.started.promise;
    const wrongCancel = await api<{ canceled: boolean; requestId: string }>(
      buildCompanionCancelRoute('book', threadId),
      { body: { requestId: 'someone-else' } },
    );
    expect(wrongCancel).toEqual({ canceled: false, requestId: 'someone-else' });
    const canceled = await api<{ canceled: boolean; requestId: string }>(
      buildCompanionCancelRoute('book', threadId),
      { body: { requestId } },
    );
    expect(canceled).toEqual({ canceled: true, requestId });
    hold.release.resolve();
    const result = await pending;
    expect(result.status).toBe(200);
    const terminal = result.frames.at(-1);
    expect(terminal?.type).toBe('canceled');
    expect(messagesFor(threadId)).toHaveLength(beforeMessages);
    expect(threadRow(threadId)).toEqual(beforeCursor);
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({
      foreign_keys: 1,
    });

    // Retry the same requestId after cancel succeeds cleanly.
    hold = null;
    const retried = await turn(threadId, {
      requestId,
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(retried.cursor.phase).toBe('beat_predict');
    const messagesAfterRetry = messagesFor(threadId).length;
    expect(messagesAfterRetry).toBe(beforeMessages + 2);

    // Move to the reading task so the next turn invokes the coach model.
    await turn(threadId, { requestId: 'disconnect-prep', action: 'skip' });
    const messagesBeforeDisconnect = messagesFor(threadId).length;
    // Client disconnect (AbortSignal) aborts mid-stream without persisting.
    hold = {
      started: Promise.withResolvers<Record<string, unknown>>(),
      release: Promise.withResolvers<void>(),
    };
    const controller = new AbortController();
    const aborted = streamTurn(
      threadId,
      { requestId: 'disconnect-1', action: 'read_done' },
      controller.signal,
    );
    await hold.started.promise;
    const cursorBeforeDisconnect = threadRow(threadId);
    controller.abort(new DOMException('Client left.', 'AbortError'));
    await expect(aborted).rejects.toThrow();
    hold.release.resolve();
    await expect
      .poll(() => messagesFor(threadId).length)
      .toBe(messagesBeforeDisconnect);
    expect(threadRow(threadId)).toEqual(cursorBeforeDisconnect);
    hold = null;

    await api(buildCompanionCancelRoute('book', 'missing'), {
      body: {},
      expected: 404,
    });
  });

  it('rolls back cleanly on local write failures and recovers when the same turn is retried', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await turn(threadId, {
      requestId: 'atomic-stance',
      action: 'select_stance',
      stanceKey: 'A',
    });
    const beforeMessages = messagesFor(threadId).length;
    const beforeCursor = threadRow(threadId);

    {
      using failure = blockWrites(db, 'companion_messages', 'INSERT');
      const result = await streamTurn(threadId, {
        requestId: 'atomic-retry',
        action: 'message',
        text: '触发写入失败',
      });
      expect(result.status).toBe(200);
      const terminal = result.frames.at(-1);
      expect(terminal?.type).toBe('error');
      expect(failure.attempts).toBeGreaterThan(0);
      expect(messagesFor(threadId)).toHaveLength(beforeMessages);
      expect(threadRow(threadId)).toEqual(beforeCursor);
    }

    {
      using failure = blockWrites(db, 'companion_threads', 'UPDATE');
      const result = await streamTurn(threadId, {
        requestId: 'atomic-retry',
        action: 'message',
        text: '触发游标更新失败',
      });
      const terminal = result.frames.at(-1);
      expect(terminal?.type).toBe('error');
      expect(failure.attempts).toBeGreaterThan(0);
      expect(messagesFor(threadId)).toHaveLength(beforeMessages);
      expect(threadRow(threadId)).toEqual(beforeCursor);
    }

    const retry = await turn(threadId, {
      requestId: 'atomic-retry',
      action: 'message',
      text: '恢复后重试',
    });
    expect(retry.cursor.phase).toBe('beat_reading');
    expect(messagesFor(threadId)).toHaveLength(beforeMessages + 2);
  });

  it('keeps readable history when AI is off or outbound content is unauthorized, while blocking turns with structured error codes', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;

    db.prepare('UPDATE books SET allow_outbound_content=0 WHERE id=?').run(
      'book',
    );
    await api<CompanionThreadsResponse>(buildCompanionThreadsRoute('book'));
    const denied = await streamTurn(threadId, {
      requestId: 'gate-1',
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(denied.status).toBe(403);
    expect(denied.contentType).toContain('application/json');
    expect(denied.json).toMatchObject({
      error: { code: 'FORBIDDEN', reason: 'book_not_authorized' },
    });
    expect(messagesFor(threadId)).toHaveLength(1);
    expect(threadRow(threadId).cursor_phase).toBe('chapter_opening');

    db.prepare('UPDATE books SET allow_outbound_content=1 WHERE id=?').run(
      'book',
    );
    db.prepare('UPDATE runtime_settings SET ai_enabled=0 WHERE id=1').run();
    const detailWhileOffline = await getThread(threadId);
    expect(detailWhileOffline.messages).toHaveLength(1);
    const off = await streamTurn(threadId, {
      requestId: 'gate-2',
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(off.status).toBe(503);
    expect(off.contentType).toContain('application/json');
    expect(off.json).toMatchObject({
      error: { code: 'MODEL_UNAVAILABLE', reason: 'ai_off' },
    });
    expect(messagesFor(threadId)).toHaveLength(1);
    expect(threadRow(threadId).cursor_phase).toBe('chapter_opening');
    expect(hits).toHaveLength(0);

    db.prepare('UPDATE runtime_settings SET ai_enabled=1 WHERE id=1').run();
    const recovered = await turn(threadId, {
      requestId: 'gate-3',
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(recovered.cursor.phase).toBe('beat_predict');
  });

  it('enforces tool_call = 0 on companion chat taskType invocations without persisting partial state', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    toolCallNext = true;
    const result = await streamTurn(threadId, {
      requestId: 'tool-call-1',
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(result.status).toBe(200);
    expect(result.contentType).toContain('text/event-stream');
    const terminal = result.frames.at(-1);
    expect(terminal?.type).toBe('error');
    if (terminal?.type === 'error')
      expect(
        terminal.data.type === 'error' && terminal.data.error.error.code,
      ).toBe('MODEL_UNAVAILABLE');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.rawBody.tools).toBeUndefined();
    expect(messagesFor(threadId)).toHaveLength(1);
    expect(threadRow(threadId).cursor_phase).toBe('chapter_opening');

    const retry = await turn(threadId, {
      requestId: 'tool-call-1',
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(retry.cursor.phase).toBe('beat_predict');
    expect(messagesFor(threadId)).toHaveLength(3);
  });
});
