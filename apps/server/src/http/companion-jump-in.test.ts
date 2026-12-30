import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCompanionThreadRoute,
  buildCompanionThreadsRoute,
  buildCompanionTurnRoute,
  createManualClock,
  type CompanionConfirmResponse,
  type CompanionThreadResponse,
  type CompanionStreamEvent,
} from '@qiandu/shared';
import { createQianduServer, type QianduServer } from './server.ts';

const NOW = '2026-12-29T12:00:00.000Z';
const headers = { 'content-type': 'application/json' };
const turnHeaders = {
  'content-type': 'application/json',
  accept: 'text/event-stream',
};

let clock: ReturnType<typeof createManualClock>;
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
  return `第${page}页原文：缓存与记忆的一致性需要主动复述来检验。`;
}

function anchor(page: number) {
  return {
    kind: 'quote' as const,
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native' as const,
    startOffset: 0,
    endOffset: pageText(page).length,
    quote: pageText(page),
    contextBefore: '',
    contextAfter: '',
  };
}

function coachText(input: Record<string, unknown>) {
  const cluster = input.cluster as { claim?: string } | null;
  const beat = input.beat as { beatIndex?: number; beatTotal?: number } | null;
  const challenge = input.challengeTarget as { label?: string } | null;
  switch (input.cursorPhase) {
    case 'jump_in_intro':
      return '空降定位：这里是当前论点切入的一小段核心张力。先看这一小段，再一起拆开关键转折。';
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

function milestoneJson(input: Record<string, unknown>) {
  const chapter = input.chapter as { title?: string } | null;
  const title = chapter?.title ?? '本章';
  return JSON.stringify({
    chapterSummary: `完成了《${title}》的核心矛盾梳理`,
    readerGoals: ['把主动回忆用到日常学习'],
    masteredTakeaways: ['先更新数据库再删除缓存'],
    openConfusions: ['延迟双删的边界还没吃透'],
    ifThenTriggers: ['如果遇到缓存不一致就先检查写库顺序'],
  });
}

function gradeJson(input: Record<string, unknown>) {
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
      evidence: '用自己的话说明了核心要点。',
      gap: '',
      evidenceAnchors: [],
    })),
    extractedIfThen: null,
  });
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
     VALUES ('book','hash','伴读进阶书','book.pdf',1,'books/book.pdf','cognitive','undecided',1,13,'readable',?,?,'zh','zh','system_tech','把主动回忆用到日常学习')`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES ('front','book',0,'扉页',1,1,1,'1','1','outline',1,?,'front_matter',0,NULL,NULL),
       ('ch1','book',1,'第一章 基础',1,2,4,'2','4','outline',1,?,'content',1,2,4),
       ('ch2','book',2,'第二章 进阶',1,7,11,'7','11','outline',1,?,'content',1,7,11),
       ('ch3','book',3,'第三章 未备课',1,12,12,'12','12','outline',1,?,'content',1,12,12),
       ('ch4','book',4,'第四章 需识别',1,13,13,'13','13','outline',1,?,'content',1,13,13)`,
  ).run(NOW, NOW, NOW, NOW, NOW);
  const insertPage = db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES ('book',?,'native',?,?,'[]',1,?,600,800,?)`,
  );
  for (let page = 1; page <= 13; page++)
    insertPage.run(
      page,
      String(page),
      pageText(page),
      pageText(page).length,
      NOW,
    );
  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,pre_reading_map_json,total_clusters,usable_clusters,total_objects,prepared_at,updated_at)
     VALUES ('ch1','book','ready','full',NULL,1,1,3,?,?),
       ('ch2','book','ready','full',NULL,2,2,3,?,?),
       ('ch4','book','needs_ocr','full',NULL,0,0,0,NULL,?)`,
  ).run(NOW, NOW, NOW, NOW, NOW);
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES ('u1','book','ch1',0,?,?,2,3,10,?),
       ('u2','book','ch1',1,?,?,4,4,10,?),
       ('v1','book','ch2',0,?,?,7,8,10,?),
       ('v2','book','ch2',1,?,?,9,10,10,?),
       ('v3','book','ch2',2,?,?,11,11,10,?)`,
  ).run(
    JSON.stringify(anchor(2)),
    JSON.stringify(anchor(3)),
    NOW,
    JSON.stringify(anchor(4)),
    JSON.stringify(anchor(4)),
    NOW,
    JSON.stringify(anchor(7)),
    JSON.stringify(anchor(8)),
    NOW,
    JSON.stringify(anchor(9)),
    JSON.stringify(anchor(10)),
    NOW,
    JSON.stringify(anchor(11)),
    JSON.stringify(anchor(11)),
    NOW,
  );
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES ('c1','book','ch1',0,'基础论点甲',?,?,?, '[]',4,0,0,?,?),
       ('c2a','book','ch2',0,'进阶论点甲',?,?,?, '[]',4,0,0,?,?),
       ('c2b','book','ch2',1,'进阶论点乙',?,?,?, '[]',4,0,0,?,?)`,
  ).run(
    JSON.stringify([anchor(2)]),
    JSON.stringify(['u1', 'u2']),
    JSON.stringify(['o1', 'o2', 'o3']),
    NOW,
    NOW,
    JSON.stringify([anchor(7)]),
    JSON.stringify(['v1']),
    JSON.stringify(['o4']),
    NOW,
    NOW,
    JSON.stringify([anchor(10)]),
    JSON.stringify(['v2', 'v3']),
    JSON.stringify(['o5', 'o6']),
    NOW,
    NOW,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?,'book',?,?,'claim',?,?,?,?,0,1,?,?)`,
  );
  insertObject.run(
    'o1',
    'ch1',
    0,
    '基础知识点一',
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
    '基础知识点二',
    JSON.stringify([anchor(4)]),
    'scheduled',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o3',
    'ch1',
    2,
    '基础知识点三',
    JSON.stringify([anchor(4)]),
    'scheduled',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o4',
    'ch2',
    0,
    '进阶知识点甲',
    JSON.stringify([anchor(7)]),
    'candidate',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o5',
    'ch2',
    1,
    '进阶知识点乙',
    JSON.stringify([anchor(10)]),
    'candidate',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o6',
    'ch2',
    2,
    '进阶知识点丙',
    JSON.stringify([anchor(10)]),
    'scheduled',
    4,
    NOW,
    NOW,
  );
  db.prepare(
    `INSERT INTO knowledge_edges (id,book_id,layer,source_id,target_id,edge_type,evidence_anchor_json,created_at)
     VALUES ('e1','book','l2','o1','o5','dependency',?,?),
       ('e2','book','l2','o2','o6','support',?,?),
       ('e3','book','l2','o3','o5','contrast',?,?),
       ('e4','book','l1','c1','c2b','premise_conclusion',?,?)`,
  ).run(
    JSON.stringify(anchor(2)),
    NOW,
    JSON.stringify(anchor(4)),
    NOW,
    JSON.stringify(anchor(4)),
    NOW,
    JSON.stringify(anchor(2)),
    NOW,
  );
  db.prepare(
    `INSERT INTO review_items (id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,state_version,created_at,updated_at)
     VALUES ('ri-o2','book','o2',?,'2027-06-01T00:00:00.000Z','hit','good',1,?,?),
       ('ri-o3','book','o3',?,'2025-12-29T00:00:00.000Z','missed','again',1,?,?)`,
  ).run(
    JSON.stringify({
      stability: 1000,
      difficulty: 5,
      elapsedDays: 0,
      scheduledDays: 365,
      reps: 2,
      lapses: 0,
      state: 2,
      lastReview: NOW,
      due: '2027-06-01T00:00:00.000Z',
    }),
    NOW,
    NOW,
    JSON.stringify({
      stability: 1,
      difficulty: 7,
      elapsedDays: 365,
      scheduledDays: 1,
      reps: 2,
      lapses: 1,
      state: 2,
      lastReview: '2025-01-01T00:00:00.000Z',
      due: '2025-12-29T00:00:00.000Z',
    }),
    NOW,
    NOW,
  );
  db.prepare(
    `INSERT INTO learning_events (id,book_id,chapter_id,cluster_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,answer_text,answer_mode,confirmed_at,state_write,started_at,local_day,created_at)
     VALUES ('le-archive','book','ch1','c1','["o1"]','checkpoint','cluster_end','{}','旧记录','free_text',?,1,?,'2026-12-29',?)`,
  ).run(NOW, NOW, NOW);
}

beforeEach(async () => {
  clock = createManualClock(NOW);
  root = mkdtempSync(join(tmpdir(), 'qiandu-companion-jump-'));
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
    const content = prompt.startsWith('# Companion milestone v1')
      ? milestoneJson(input)
      : prompt.includes('# Companion grade v1')
        ? gradeJson(input)
        : coachText(input);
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
      `data: ${JSON.stringify({
        choices: [{ delta: { reasoning_content: '思考中' } }],
      })}\n\n`,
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

async function turn(threadId: string, body: Record<string, unknown>) {
  const result = await streamTurn(threadId, body);
  expect(result.status, result.raw).toBe(200);
  const done = result.frames.find((frame) => frame.type === 'done');
  expect(done, result.raw).toBeDefined();
  return done!.data.type === 'done' ? done!.data : (undefined as never);
}

async function confirmEvent(threadId: string, eventId: string) {
  return api<CompanionConfirmResponse>(
    `${buildCompanionThreadRoute('book', threadId)}/confirm`,
    { body: { eventId, requestId: randomUUID() } },
  );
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

const count = (sql: string, ...params: Array<string | number>) =>
  Number(
    (
      db.prepare(sql).get(...params) as {
        n: number;
      }
    ).n,
  );

function cursorRow(threadId: string) {
  return db
    .prepare(
      `SELECT cursor_chapter_id, cursor_cluster_id, cursor_unit_id, cursor_phase
       FROM companion_threads WHERE id=?`,
    )
    .get(threadId);
}

function messageCount(threadId: string) {
  return count(
    'SELECT count(*) AS n FROM companion_messages WHERE thread_id=?',
    threadId,
  );
}

function milestoneDigests(threadId: string) {
  const row = db
    .prepare('SELECT milestone_digests_json FROM companion_threads WHERE id=?')
    .get(threadId) as { milestone_digests_json: string };
  return JSON.parse(row.milestone_digests_json) as Array<
    Record<string, unknown>
  >;
}

describe('companion arbitrary-page jump-in, 1-hop prerequisites and milestone compression', () => {
  it('jumps explicitly and by natural language to a mid-chapter reading unit without touching earlier clusters, injecting three-state prerequisites and verified JumpCards', async () => {
    const detail = await createThread({ chapterId: 'ch1' });
    const threadId = detail.thread.id;
    const learningEventsBefore = count(
      'SELECT count(*) AS n FROM learning_events',
    );
    const reviewItemsBefore = count('SELECT count(*) AS n FROM review_items');

    const explicit = await streamTurn(threadId, {
      requestId: 'jump-explicit',
      action: 'jump_to_page',
      currentPhysicalPage: 10,
    });
    expect(explicit.status).toBe(200);
    const doneFrame = explicit.frames.find((frame) => frame.type === 'done');
    expect(doneFrame?.data.type).toBe('done');
    const jumped =
      doneFrame!.data.type === 'done' ? doneFrame!.data : (undefined as never);
    expect(jumped.cursor).toMatchObject({
      chapterId: 'ch2',
      chapterTitle: '第二章 进阶',
      clusterId: 'c2b',
      clusterIndex: 2,
      clusterTotal: 2,
      unitId: 'v2',
      beatIndex: 1,
      beatTotal: 2,
      phase: 'beat_predict',
      physicalPage: 9,
    });
    expect(jumped.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'jump_in',
      'prediction',
    ]);
    const jumpUser = jumped.messages[0]!;
    expect(jumpUser.structuredPayload).toMatchObject({
      action: 'jump_to_page',
      physicalPage: 10,
    });
    expect(jumpUser.cursorSnapshot).toMatchObject({
      chapterId: 'ch1',
      phase: 'chapter_opening',
    });
    const jumpIntro = jumped.messages[1]!;
    expect(jumpIntro.role).toBe('assistant');
    expect(
      jumpIntro.content.split('。').filter((part) => part.trim()),
    ).toHaveLength(2);
    expect(jumpIntro.structuredPayload?.jumpIn).toMatchObject({
      physicalPage: 10,
      chapterId: 'ch2',
      chapterTitle: '第二章 进阶',
      clusterId: 'c2b',
      clusterClaim: '进阶论点乙',
      clusterIndex: 2,
      clusterTotal: 2,
      beatIndex: 1,
      beatTotal: 2,
      startPhysicalPage: 9,
      endPhysicalPage: 10,
    });
    const prerequisites = jumpIntro.structuredPayload?.prerequisites ?? [];
    expect(prerequisites.map((item) => [item.id, item.state])).toEqual([
      ['o1', 'unlearned'],
      ['c1', 'weak_or_fading'],
      ['o2', 'mastered'],
      ['o3', 'weak_or_fading'],
    ]);
    expect(prerequisites.find((item) => item.id === 'o1')?.marker).toBe('[B1]');
    const cards = jumpIntro.structuredPayload?.jumpCards ?? [];
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card).toMatchObject({
      id: 'o1',
      marker: '[B1]',
      kind: 'book_chunk',
      bookId: 'book',
      bookTitle: '伴读进阶书',
      chapterId: 'ch1',
      chapterTitle: '第一章 基础',
      physicalPage: 2,
      printedPage: '2',
      excerpt: pageText(2),
      targetHashUrl: `#/books/book/read?page=2&startOffset=0&endOffset=${pageText(2).length}&layerType=native`,
    });
    const pageRow = db
      .prepare(
        `SELECT canonical_text FROM book_pages
         WHERE book_id='book' AND physical_page=2 AND layer_type='native'`,
      )
      .get() as { canonical_text: string };
    expect(pageRow.canonical_text).toContain(card.excerpt);
    expect(card.excerpt).toBe(
      pageRow.canonical_text.slice(
        Number(/startOffset=(\d+)/.exec(card.targetHashUrl)?.[1]),
        Number(/endOffset=(\d+)/.exec(card.targetHashUrl)?.[1]),
      ),
    );
    const jumpCardsFrame = explicit.frames.find(
      (frame) => frame.type === 'jump_cards',
    );
    expect(
      jumpCardsFrame?.data.type === 'jump_cards'
        ? jumpCardsFrame.data.jumpCards
        : null,
    ).toEqual(cards);
    const prediction = jumped.messages[2]!;
    expect(prediction.cursorSnapshot).toMatchObject({
      chapterId: 'ch2',
      phase: 'beat_predict',
      clusterId: 'c2b',
    });

    const jumpHit = hits.find(
      (hit) => hit.input.cursorPhase === 'jump_in_intro',
    );
    expect(jumpHit).toBeDefined();
    expect(jumpHit!.rawBody.tools).toBeUndefined();
    expect(jumpHit!.input).toMatchObject({
      qaLanguage: 'zh',
      cognitiveArchetype: 'system_tech',
      trackMode: 'read_guided',
      intensity: 'standard',
      cursorPhase: 'jump_in_intro',
    });
    expect(
      (jumpHit!.input.prerequisites as Array<Record<string, unknown>>).map(
        (item) => [item.id, item.state, item.marker],
      ),
    ).toEqual([
      ['o1', 'unlearned', '[B1]'],
      ['c1', 'weak_or_fading', null],
      ['o2', 'mastered', null],
      ['o3', 'weak_or_fading', null],
    ]);
    expect(jumpHit!.input.jumpIn).toMatchObject({
      physicalPage: 10,
      clusterId: 'c2b',
      clusterIndex: 2,
      beatIndex: 1,
    });
    const afterJumpPredictHits = hits.filter(
      (hit) => hit.input.cursorPhase === 'beat_predict',
    );
    expect(afterJumpPredictHits).toHaveLength(1);
    expect(afterJumpPredictHits[0]!.input.prerequisites).toEqual([]);

    // Earlier chapters, clusters and learning ledgers remain untouched.
    expect(
      jumped.messages.some((message) => message.kind === 'challenge'),
    ).toBe(false);
    expect(
      jumped.messages.some(
        (message) =>
          message.role === 'user' &&
          message.structuredPayload?.action === 'skip',
      ),
    ).toBe(false);
    expect(count('SELECT count(*) AS n FROM learning_events')).toBe(
      learningEventsBefore,
    );
    expect(count('SELECT count(*) AS n FROM review_items')).toBe(
      reviewItemsBefore,
    );
    expect(messageCount(threadId)).toBe(4);

    // Natural language jump-in on the current physical page.
    const natural = await streamTurn(threadId, {
      requestId: 'jump-natural',
      action: 'message',
      text: '我想从当前这页开始读',
      currentPhysicalPage: 4,
    });
    const naturalDone = natural.frames.find((frame) => frame.type === 'done');
    const naturalResult =
      naturalDone?.data.type === 'done'
        ? naturalDone.data
        : (undefined as never);
    expect(naturalResult.cursor).toMatchObject({
      chapterId: 'ch1',
      clusterId: 'c1',
      clusterIndex: 1,
      clusterTotal: 1,
      unitId: 'u2',
      beatIndex: 2,
      beatTotal: 2,
      phase: 'beat_predict',
    });
    expect(naturalResult.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'jump_in',
      'prediction',
    ]);
    expect(naturalResult.messages[0]!.content).toBe('我想从当前这页开始读');
    expect(
      naturalResult.messages[1]!.content.split('。').filter((part) =>
        part.trim(),
      ),
    ).toHaveLength(2);

    // Landing on the first beat of a chapter plays the normal chapter opening.
    const chapterStart = await turn(threadId, {
      requestId: 'jump-chapter-start',
      action: 'message',
      text: '从第 7 页开始读',
    });
    expect(chapterStart.cursor).toMatchObject({
      chapterId: 'ch2',
      phase: 'chapter_opening',
      clusterId: null,
      unitId: null,
    });
    expect(chapterStart.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'opening',
    ]);
    expect(
      chapterStart.messages[1]!.structuredPayload?.contradictionMap,
    ).toBeDefined();
  });

  it('returns honest guidance with redirect suggestions for non-body, unprepared, needs-OCR and uncovered pages without mutating the cursor', async () => {
    const detail = await createThread({ chapterId: 'ch2' });
    const threadId = detail.thread.id;
    const before = cursorRow(threadId);
    const hitsBefore = hits.length;

    const frontMatter = await turn(threadId, {
      requestId: 'honest-front',
      action: 'jump_to_page',
      currentPhysicalPage: 1,
    });
    expect(frontMatter.cursor).toMatchObject({
      chapterId: 'ch2',
      phase: 'chapter_opening',
    });
    expect(frontMatter.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'jump_in',
    ]);
    const frontNotice = frontMatter.messages[1]!;
    expect(frontNotice.structuredPayload?.honestNotice).toContain('前置辅文');
    expect(frontNotice.structuredPayload?.honestNotice).toContain(
      '不在正文伴读范围',
    );
    expect(frontNotice.structuredPayload?.redirect).toEqual({
      chapterId: 'ch1',
      chapterTitle: '第一章 基础',
      physicalPage: 2,
      action: 'jump',
    });
    expect(cursorRow(threadId)).toEqual(before);

    const notPrepared = await turn(threadId, {
      requestId: 'honest-prepare',
      action: 'jump_to_page',
      currentPhysicalPage: 12,
    });
    expect(notPrepared.messages[1]!.structuredPayload?.honestNotice).toContain(
      '还没有完成备课',
    );
    expect(notPrepared.messages[1]!.structuredPayload?.redirect).toEqual({
      chapterId: 'ch3',
      chapterTitle: '第三章 未备课',
      physicalPage: null,
      action: 'prepare',
    });
    expect(cursorRow(threadId)).toEqual(before);

    const needsOcr = await turn(threadId, {
      requestId: 'honest-ocr',
      action: 'jump_to_page',
      currentPhysicalPage: 13,
    });
    expect(needsOcr.messages[1]!.structuredPayload?.honestNotice).toContain(
      '文字识别',
    );
    expect(needsOcr.messages[1]!.structuredPayload?.redirect).toEqual({
      chapterId: 'ch2',
      chapterTitle: '第二章 进阶',
      physicalPage: 11,
      action: 'jump',
    });
    expect(cursorRow(threadId)).toEqual(before);

    const uncovered = await turn(threadId, {
      requestId: 'honest-gap',
      action: 'jump_to_page',
      currentPhysicalPage: 5,
    });
    expect(uncovered.messages[1]!.structuredPayload?.honestNotice).toContain(
      '不在这本书的任何章节范围内',
    );
    expect(uncovered.messages[1]!.structuredPayload?.redirect).toEqual({
      chapterId: 'ch1',
      chapterTitle: '第一章 基础',
      physicalPage: 4,
      action: 'jump',
    });
    expect(cursorRow(threadId)).toEqual(before);

    const natural = await turn(threadId, {
      requestId: 'honest-natural',
      action: 'message',
      text: '从当前这页开始读',
      currentPhysicalPage: 1,
    });
    expect(natural.messages[1]!.structuredPayload?.honestNotice).toContain(
      '前置辅文',
    );
    expect(cursorRow(threadId)).toEqual(before);
    expect(hits).toHaveLength(hitsBefore);

    // Creating a thread directly on an unprepared or off-body page stays honest.
    const frontThread = await createThread({ physicalPage: 1 });
    expect(frontThread.cursor).toMatchObject({
      chapterId: 'front',
      phase: 'chapter_done',
      clusterId: null,
    });
    expect(frontThread.messages).toHaveLength(1);
    expect(frontThread.messages[0]!.kind).toBe('jump_in');
    expect(frontThread.messages[0]!.structuredPayload?.honestNotice).toContain(
      '前置辅文',
    );
    expect(frontThread.messages[0]!.structuredPayload?.redirect).toMatchObject({
      chapterId: 'ch1',
      physicalPage: 2,
      action: 'jump',
    });
    const unpreparedThread = await createThread({ physicalPage: 12 });
    expect(
      unpreparedThread.messages[0]!.structuredPayload?.honestNotice,
    ).toContain('还没有完成备课');
    expect(
      unpreparedThread.messages[0]!.structuredPayload?.redirect,
    ).toMatchObject({ chapterId: 'ch3', action: 'prepare' });
  });

  it('injects three-state prerequisites on sequential cross-chapter entry, persists chapter milestone digests, keeps model context bounded, and preserves full history', async () => {
    const detail = await createThread({ chapterId: 'ch1' });
    const threadId = detail.thread.id;

    // Drive chapter 1 (standard mode) to chapter_done.
    await turn(threadId, {
      requestId: 'seq-1',
      action: 'select_stance',
      stanceKey: 'A',
    });
    await turn(threadId, {
      requestId: 'seq-2',
      action: 'message',
      text: '第一拍直觉',
    });
    await turn(threadId, { requestId: 'seq-3', action: 'read_done' });
    await turn(threadId, {
      requestId: 'seq-4',
      action: 'message',
      text: '第二拍直觉',
    });
    await turn(threadId, { requestId: 'seq-5', action: 'read_done' });
    const ch1RescueOffer = await turn(threadId, {
      requestId: 'seq-6',
      action: 'skip',
    });
    expect(ch1RescueOffer.cursor.phase).toBe('chapter_closing');
    expect(
      ch1RescueOffer.messages.at(-1)?.structuredPayload?.challenge,
    ).toMatchObject({ kind: 'rescue' });
    const ch1Closing = await turn(threadId, {
      requestId: 'seq-6-rescue',
      action: 'skip',
    });
    expect(ch1Closing.messages.at(-1)?.structuredPayload?.closingStage).toBe(
      'if_then',
    );
    const ch1Finished = await turn(threadId, {
      requestId: 'seq-6-finish',
      action: 'message',
      text: '如果遇到缓存不一致，我就先检查写库顺序',
    });
    expect(ch1Finished.cursor.phase).toBe('chapter_done');
    const afterCh1 = milestoneDigests(threadId);
    expect(afterCh1).toHaveLength(1);
    expect(afterCh1[0]).toMatchObject({
      chapterId: 'ch1',
      chapterTitle: '第一章 基础',
      chapterSummary: '完成了《第一章 基础》的核心矛盾梳理',
      readerGoals: ['把主动回忆用到日常学习'],
      masteredTakeaways: ['先更新数据库再删除缓存'],
      openConfusions: ['延迟双删的边界还没吃透'],
      ifThenTriggers: ['如果遇到缓存不一致就先检查写库顺序'],
    });
    const milestoneHit = hits.find(
      (hit) =>
        hit.rawBody.messages &&
        hit.prompt.startsWith('# Companion milestone v1'),
    );
    expect(milestoneHit).toBeDefined();
    expect(milestoneHit!.rawBody.tools).toBeUndefined();
    expect(milestoneHit!.input.chapter).toMatchObject({
      chapterId: 'ch1',
      title: '第一章 基础',
    });

    // Continue into chapter 2 and reach the second cluster (c2b).
    await turn(threadId, {
      requestId: 'seq-7',
      action: 'continue_next_chapter',
    });
    await turn(threadId, {
      requestId: 'seq-8',
      action: 'select_stance',
      stanceKey: 'A',
    });
    await turn(threadId, {
      requestId: 'seq-9',
      action: 'message',
      text: '进阶论点甲直觉',
    });
    await turn(threadId, { requestId: 'seq-10', action: 'read_done' });
    const enteringC2a = await turn(threadId, {
      requestId: 'seq-11',
      action: 'message',
      text: '进阶论点甲复述',
    });
    expect(enteringC2a.cursor).toMatchObject({
      chapterId: 'ch2',
      clusterId: 'c2a',
      phase: 'cluster_confirm',
    });
    const c2aConfirmed = await confirmEvent(
      threadId,
      enteringC2a.pendingConfirmDraft!.eventId,
    );
    expect(c2aConfirmed.detail.cursor).toMatchObject({
      chapterId: 'ch2',
      clusterId: 'c2b',
      clusterIndex: 2,
      clusterTotal: 2,
      phase: 'beat_predict',
      unitId: 'v2',
      beatIndex: 1,
      beatTotal: 2,
    });
    const c2bPrediction = [...c2aConfirmed.detail.messages]
      .reverse()
      .find((message) => message.kind === 'prediction')!;
    expect(c2bPrediction.structuredPayload?.prerequisites).toMatchObject([
      { id: 'o1', state: 'unlearned', marker: '[B1]' },
      { id: 'c1', state: 'weak_or_fading', marker: null },
      { id: 'o2', state: 'mastered', marker: null },
      { id: 'o3', state: 'weak_or_fading', marker: null },
    ]);
    expect(c2bPrediction.structuredPayload?.jumpCards).toHaveLength(1);
    const c2bHit = [...hits]
      .reverse()
      .find(
        (hit) =>
          hit.input.cursorPhase === 'beat_predict' &&
          (hit.input.cluster as { clusterId?: string } | null)?.clusterId ===
            'c2b' &&
          hit.input.prerequisites &&
          (hit.input.prerequisites as unknown[]).length > 0,
      );
    expect(c2bHit).toBeDefined();
    expect(
      (c2bHit!.input.prerequisites as Array<Record<string, unknown>>).map(
        (item) => item.state,
      ),
    ).toEqual(['unlearned', 'weak_or_fading', 'mastered', 'weak_or_fading']);

    // Finish chapter 2 so two milestone digests are persisted.
    await turn(threadId, {
      requestId: 'seq-12',
      action: 'message',
      text: '进阶论点乙第一拍直觉',
    });
    await turn(threadId, { requestId: 'seq-13', action: 'read_done' });
    await turn(threadId, {
      requestId: 'seq-14',
      action: 'message',
      text: '进阶论点乙第二拍直觉',
    });
    await turn(threadId, { requestId: 'seq-15', action: 'read_done' });
    const ch2Challenge = await turn(threadId, {
      requestId: 'seq-16',
      action: 'message',
      text: '进阶论点乙复述',
    });
    expect(ch2Challenge.cursor.phase).toBe('cluster_confirm');
    const ch2Confirmed = await confirmEvent(
      threadId,
      ch2Challenge.pendingConfirmDraft!.eventId,
    );
    expect(ch2Confirmed.detail.cursor.phase).toBe('chapter_closing');
    const ch2Done = await turn(threadId, {
      requestId: 'seq-16-finish',
      action: 'skip',
    });
    expect(ch2Done.cursor.phase).toBe('chapter_done');
    const afterCh2 = milestoneDigests(threadId);
    expect(afterCh2.map((item) => item.chapterId)).toEqual(['ch1', 'ch2']);
    expect(afterCh2[1]).toMatchObject({
      chapterTitle: '第二章 进阶',
      chapterSummary: '完成了《第二章 进阶》的核心矛盾梳理',
    });

    // Full raw history is preserved for the reader.
    const fullDetail = await getThread(threadId);
    const dbMessageCount = messageCount(threadId);
    expect(fullDetail.messages).toHaveLength(dbMessageCount);
    expect(fullDetail.messages.length).toBeGreaterThan(20);
    expect(fullDetail.messages.map((message) => message.seq)).toEqual(
      fullDetail.messages.map((_, index) => index + 1),
    );

    // A later jump turn sends a strictly bounded context upstream.
    const boundedTurn = await turn(threadId, {
      requestId: 'seq-17',
      action: 'jump_to_page',
      currentPhysicalPage: 10,
    });
    expect(boundedTurn.cursor).toMatchObject({
      chapterId: 'ch2',
      clusterId: 'c2b',
      phase: 'beat_predict',
    });
    const boundedHit = [...hits]
      .reverse()
      .find((hit) => hit.input.cursorPhase === 'jump_in_intro');
    expect(boundedHit).toBeDefined();
    const milestoneInputs = boundedHit!.input.milestoneDigests as Array<
      Record<string, unknown>
    >;
    expect(JSON.stringify(milestoneInputs).length).toBeLessThanOrEqual(1200);
    expect(milestoneInputs.map((item) => item.chapterId)).toEqual([
      'ch1',
      'ch2',
    ]);
    const recent = boundedHit!.input.recentMessages as Array<
      Record<string, string>
    >;
    expect(recent.length).toBeGreaterThan(0);
    expect(recent.length).toBeLessThanOrEqual(8);
    expect(JSON.stringify(recent).length).toBeLessThanOrEqual(2000);
    expect(
      recent.every((item) => !(item.content ?? '').includes('第一拍直觉')),
    ).toBe(true);
    expect(
      String(boundedHit!.input.unitSourceText ?? '').length,
    ).toBeLessThanOrEqual(4500);
    expect(boundedHit!.rawBody.tools).toBeUndefined();
    expect(
      hits.every(
        (hit) =>
          hit.rawBody.tools === undefined && !hit.prompt.includes('"tools"'),
      ),
    ).toBe(true);
  });

  it('supports physicalPage creation and PATCH, jump_in_intro continuation, unauthorized blocking, and tool_call = 0 rollback', async () => {
    const created = await createThread({ physicalPage: 10 });
    const threadId = created.thread.id;
    expect(hits).toHaveLength(0);
    expect(created.cursor).toMatchObject({
      chapterId: 'ch2',
      chapterTitle: '第二章 进阶',
      clusterId: 'c2b',
      clusterIndex: 2,
      clusterTotal: 2,
      unitId: 'v2',
      beatIndex: 1,
      beatTotal: 2,
      phase: 'jump_in_intro',
      physicalPage: 9,
    });
    expect(created.messages).toHaveLength(1);
    const jumpMessage = created.messages[0]!;
    expect(jumpMessage.kind).toBe('jump_in');
    expect(
      jumpMessage.content.split('。').filter((part) => part.trim()),
    ).toHaveLength(2);
    expect(jumpMessage.structuredPayload?.jumpIn).toMatchObject({
      physicalPage: 10,
      clusterId: 'c2b',
    });
    expect(jumpMessage.structuredPayload?.prerequisites).toHaveLength(4);
    expect(jumpMessage.structuredPayload?.jumpCards).toHaveLength(1);

    // Continuing from jump_in_intro enters the target beat and injects prerequisites.
    const continued = await streamTurn(threadId, {
      requestId: 'create-jump-continue',
      action: 'message',
      text: '开始这一段',
    });
    const continueDone = continued.frames.find(
      (frame) => frame.type === 'done',
    );
    const continueResult =
      continueDone?.data.type === 'done'
        ? continueDone.data
        : (undefined as never);
    expect(continueResult.cursor).toMatchObject({
      chapterId: 'ch2',
      clusterId: 'c2b',
      phase: 'beat_predict',
    });
    const prediction = continueResult.messages.find(
      (message) => message.kind === 'prediction',
    )!;
    expect(prediction.structuredPayload?.prerequisites).toHaveLength(4);
    expect(prediction.structuredPayload?.jumpCards).toHaveLength(1);
    const continueHit = [...hits]
      .reverse()
      .find((hit) => hit.input.cursorPhase === 'beat_predict');
    expect(continueHit).toBeDefined();
    expect(
      (continueHit!.input.prerequisites as Array<Record<string, unknown>>).map(
        (item) => item.state,
      ),
    ).toEqual(['unlearned', 'weak_or_fading', 'mastered', 'weak_or_fading']);

    // PATCH to an off-body page explains honestly and preserves the cursor.
    const beforePatchCursor = cursorRow(threadId);
    const beforePatchMessages = messageCount(threadId);
    const patchedUnavailable = await api<CompanionThreadResponse>(
      buildCompanionThreadRoute('book', threadId),
      { method: 'PATCH', body: { physicalPage: 1 } },
    );
    expect(patchedUnavailable.detail.cursor).toMatchObject({
      chapterId: 'ch2',
      clusterId: 'c2b',
      phase: 'beat_predict',
    });
    expect(cursorRow(threadId)).toEqual(beforePatchCursor);
    expect(messageCount(threadId)).toBe(beforePatchMessages + 1);
    const unavailableMessage = patchedUnavailable.detail.messages.at(-1)!;
    expect(unavailableMessage.kind).toBe('jump_in');
    expect(unavailableMessage.structuredPayload?.honestNotice).toContain(
      '前置辅文',
    );
    expect(unavailableMessage.structuredPayload?.redirect).toMatchObject({
      chapterId: 'ch1',
      physicalPage: 2,
      action: 'jump',
    });

    // PATCH to a prepared mid-chapter page deterministically relocates the cursor.
    const patchedReady = await api<CompanionThreadResponse>(
      buildCompanionThreadRoute('book', threadId),
      { method: 'PATCH', body: { physicalPage: 4 } },
    );
    expect(patchedReady.detail.cursor).toMatchObject({
      chapterId: 'ch1',
      clusterId: 'c1',
      clusterIndex: 1,
      clusterTotal: 1,
      unitId: 'u2',
      beatIndex: 2,
      beatTotal: 2,
      phase: 'jump_in_intro',
    });
    const patchedMessage = patchedReady.detail.messages.at(-1)!;
    expect(patchedMessage.kind).toBe('jump_in');
    expect(patchedMessage.content).toContain('空降到《第一章 基础》第 4 页');
    expect(patchedMessage.structuredPayload?.jumpIn).toMatchObject({
      physicalPage: 4,
      clusterId: 'c1',
      beatIndex: 2,
    });

    // Validation errors for invalid page payloads.
    const missingPage = await streamTurn(threadId, {
      requestId: 'missing-jump-page',
      action: 'jump_to_page',
    });
    expect(missingPage.status).toBe(400);
    await api(buildCompanionThreadRoute('book', threadId), {
      method: 'PATCH',
      body: { physicalPage: 0 },
      expected: 400,
    });
    await api(buildCompanionThreadRoute('book', threadId), {
      method: 'PATCH',
      body: { chapterId: 'ch1', physicalPage: 2 },
      expected: 400,
    });
    await api(buildCompanionThreadsRoute('book'), {
      body: { physicalPage: 99 },
      expected: 400,
    });

    // Outbound authorization blocks jump turns before any model call or write.
    db.prepare('UPDATE books SET allow_outbound_content=0 WHERE id=?').run(
      'book',
    );
    const beforeBlockedMessages = messageCount(threadId);
    const beforeBlockedCursor = cursorRow(threadId);
    const blocked = await streamTurn(threadId, {
      requestId: 'blocked-jump',
      action: 'jump_to_page',
      currentPhysicalPage: 10,
    });
    expect(blocked.status).toBe(403);
    expect(blocked.json).toMatchObject({
      error: { code: 'FORBIDDEN', reason: 'book_not_authorized' },
    });
    expect(messageCount(threadId)).toBe(beforeBlockedMessages);
    expect(cursorRow(threadId)).toEqual(beforeBlockedCursor);
    db.prepare('UPDATE books SET allow_outbound_content=1 WHERE id=?').run(
      'book',
    );

    // tool_call = 0 rejects jump-in generations without persisting partial state.
    const beforeToolMessages = messageCount(threadId);
    const beforeToolCursor = cursorRow(threadId);
    toolCallNext = true;
    const toolCall = await streamTurn(threadId, {
      requestId: 'tool-jump',
      action: 'jump_to_page',
      currentPhysicalPage: 10,
    });
    expect(toolCall.status).toBe(200);
    const terminal = toolCall.frames.at(-1);
    expect(terminal?.type).toBe('error');
    expect(
      terminal?.data.type === 'error' && terminal.data.error.error.code,
    ).toBe('MODEL_UNAVAILABLE');
    expect(messageCount(threadId)).toBe(beforeToolMessages);
    expect(cursorRow(threadId)).toEqual(beforeToolCursor);
    expect(hits.at(-1)!.rawBody.tools).toBeUndefined();
    const retry = await turn(threadId, {
      requestId: 'tool-jump',
      action: 'jump_to_page',
      currentPhysicalPage: 10,
    });
    expect(retry.cursor).toMatchObject({
      chapterId: 'ch2',
      clusterId: 'c2b',
      phase: 'beat_predict',
    });
  });

  it('never emits reading_task for coach_explain jump-in creation, PATCH, or jump_in_intro skip', async () => {
    const created = await createThread({
      physicalPage: 10,
      trackMode: 'coach_explain',
      intensity: 'light',
    });
    expect(created.cursor.phase).toBe('jump_in_intro');
    expect(created.messages[0]!.kind).toBe('jump_in');
    expect(created.messages[0]!.structuredPayload?.readingTask).toBeUndefined();
    expect(created.messages[0]!.content).not.toContain('我读完了');
    const skipped = await turn(created.thread.id, { action: 'skip' });
    expect(skipped.messages.some((m) => m.kind === 'reading_task')).toBe(false);
    expect(skipped.cursor.phase).toBe('beat_debrief');
    expect(skipped.messages.map((m) => m.kind)).toEqual([
      'coach_turn',
      'debrief',
    ]);

    const patched = await api<CompanionThreadResponse>(
      buildCompanionThreadRoute('book', created.thread.id),
      {
        method: 'PATCH',
        body: {
          physicalPage: 10,
          trackMode: 'coach_explain',
          intensity: 'light',
        },
      },
    );
    expect(patched.detail.cursor.phase).toBe('jump_in_intro');
    const patchedJump = patched.detail.messages.at(-1)!;
    expect(patchedJump.kind).toBe('jump_in');
    expect(patchedJump.structuredPayload?.readingTask).toBeUndefined();

    const createdStandard = await createThread({
      physicalPage: 10,
      trackMode: 'coach_explain',
    });
    expect(createdStandard.cursor.phase).toBe('jump_in_intro');
    const skipStandard = await turn(createdStandard.thread.id, {
      action: 'skip',
    });
    expect(skipStandard.messages.some((m) => m.kind === 'reading_task')).toBe(
      false,
    );
    expect(skipStandard.cursor.phase).toBe('beat_predict');
    expect(skipStandard.messages.map((m) => m.kind)).toEqual([
      'coach_turn',
      'prediction',
    ]);
  });

  it('writes updated settings into unavailable-page PATCH cursor snapshots', async () => {
    const thread = await createThread();
    const patched = await api<CompanionThreadResponse>(
      buildCompanionThreadRoute('book', thread.thread.id),
      {
        method: 'PATCH',
        body: {
          physicalPage: 1,
          trackMode: 'coach_explain',
          intensity: 'light',
        },
      },
    );
    expect(patched.detail.cursor).toMatchObject({
      trackMode: 'coach_explain',
      intensity: 'light',
    });
    const unavailable = patched.detail.messages.at(-1)!;
    expect(unavailable.kind).toBe('jump_in');
    expect(unavailable.structuredPayload?.honestNotice).toContain('前置辅文');
    expect(unavailable.cursorSnapshot).toMatchObject({
      trackMode: 'coach_explain',
      intensity: 'light',
      phase: thread.cursor.phase,
      chapterId: thread.cursor.chapterId,
    });
  });

  it('injects one-hop prerequisites for zero-cluster chapter sequential and deterministic jump-in entries', async () => {
    db.prepare(
      `UPDATE book_chapters SET end_physical_page=13, prep_end_physical_page=13 WHERE id='ch3' AND book_id='book'`,
    ).run();
    db.prepare(
      `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,pre_reading_map_json,total_clusters,usable_clusters,total_objects,prepared_at,updated_at)
       VALUES ('ch3','book','ready','full',NULL,0,0,2,?,?)`,
    ).run(NOW, NOW);
    db.prepare(
      `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
       VALUES ('u3','book','ch3',0,?,?,12,12,10,?),
         ('u4','book','ch3',1,?,?,13,13,10,?)`,
    ).run(
      JSON.stringify(anchor(12)),
      JSON.stringify(anchor(12)),
      NOW,
      JSON.stringify(anchor(13)),
      JSON.stringify(anchor(13)),
      NOW,
    );
    const insertObject = db.prepare(
      `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
       VALUES (?,'book','ch3',?,'claim',?,?,'candidate',4,0,1,?,?)`,
    );
    insertObject.run(
      'o7',
      0,
      '零簇章孤立知识点一',
      JSON.stringify([anchor(12)]),
      NOW,
      NOW,
    );
    insertObject.run(
      'o8',
      1,
      '零簇章孤立知识点二',
      JSON.stringify([anchor(13)]),
      NOW,
      NOW,
    );
    db.prepare(
      `INSERT INTO knowledge_edges (id,book_id,layer,source_id,target_id,edge_type,evidence_anchor_json,created_at)
       VALUES ('e_zero','book','l2','o4','o7','dependency',?,?)`,
    ).run(JSON.stringify(anchor(7)), NOW);

    const sequential = await createThread({ chapterId: 'ch3' });
    expect(sequential.cursor.clusterId).toBeNull();
    const started = await turn(sequential.thread.id, {
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(started.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: null,
    });
    const predictHit = hits.at(-1)!;
    expect(predictHit.input.cursorPhase).toBe('beat_predict');
    expect(predictHit.input.prerequisites).toEqual([
      expect.objectContaining({
        kind: 'l2',
        id: 'o4',
        state: 'unlearned',
        relation: 'dependency',
        marker: '[B1]',
      }),
    ]);

    const jumped = await createThread({ physicalPage: 13 });
    expect(jumped.cursor).toMatchObject({
      chapterId: 'ch3',
      clusterId: null,
      phase: 'jump_in_intro',
    });
    const jumpMessage = jumped.messages[0]!;
    expect(jumpMessage.kind).toBe('jump_in');
    expect(jumpMessage.structuredPayload?.prerequisites).toEqual([
      expect.objectContaining({
        kind: 'l2',
        id: 'o4',
        state: 'unlearned',
        relation: 'dependency',
      }),
    ]);
    expect(jumpMessage.structuredPayload?.jumpCards).toHaveLength(1);
  });
});
