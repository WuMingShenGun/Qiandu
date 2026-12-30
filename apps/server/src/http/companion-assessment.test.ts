import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  canonicalizeAnchorText,
  buildCompanionConfirmRoute,
  buildCompanionThreadRoute,
  buildCompanionThreadsRoute,
  buildCompanionTurnRoute,
  createManualClock,
  type BookTakeawaysResponse,
  type CompanionConfirmResponse,
  type CompanionStreamEvent,
  type CompanionThreadResponse,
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
let gradeVerdicts: Record<string, 'hit' | 'partial' | 'missed'>;
let gradeCopyDetected: boolean;
let gradeFeedback: string;
let ifThenExtraction: { title: string; body: string } | null;

function pageText(page: number) {
  return `第${page}页原文：旁路缓存的一致性依赖先更新数据库再删除缓存，否则并发读请求会把旧值回填进缓存并持续返回过期数据。`;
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
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at,source_language,qa_language,cognitive_archetype,reading_goal,active_l2_denominator)
     VALUES ('book','hash','伴读评估书','book.pdf',1,'books/book.pdf','cognitive','undecided',1,12,'readable',?,?,'zh','zh','system_tech','把主动回忆用到日常学习',10)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES ('ch1','book',1,'第一章 旁路缓存',1,2,3,'2','3','outline',1,?,'content',1,2,3),
       ('ch2','book',2,'第二章 记忆提取',1,4,6,'4','6','outline',1,?,'content',1,4,6),
       ('ch3','book',3,'第三章 交叉练习',1,7,8,'7','8','outline',1,?,'content',1,7,8)`,
  ).run(NOW, NOW, NOW);
  const insertPage = db.prepare(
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
  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,pre_reading_map_json,total_clusters,usable_clusters,total_objects,prepared_at,updated_at)
     VALUES ('ch1','book','ready','full',NULL,1,1,2,?,?),
       ('ch2','book','ready','full',NULL,2,2,3,?,?),
       ('ch3','book','ready','full',NULL,1,1,1,?,?)`,
  ).run(NOW, NOW, NOW, NOW, NOW, NOW);
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES ('u1','book','ch1',0,?,?,2,3,10,?),
       ('u2','book','ch2',0,?,?,4,5,10,?),
       ('u3','book','ch2',1,?,?,6,6,10,?),
       ('u4','book','ch3',0,?,?,7,8,10,?)`,
  ).run(
    JSON.stringify(anchor(2)),
    JSON.stringify(anchor(3)),
    NOW,
    JSON.stringify(anchor(4)),
    JSON.stringify(anchor(5)),
    NOW,
    JSON.stringify(anchor(6)),
    JSON.stringify(anchor(6)),
    NOW,
    JSON.stringify(anchor(7)),
    JSON.stringify(anchor(8)),
    NOW,
  );
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES ('c1','book','ch1',0,'旁路缓存先更新数据库再删缓存',?,?,?, '[]',5,0,0,?,?),
       ('c2a','book','ch2',0,'主动回忆比重复阅读更牢固',?,?,?, '[]',5,0,0,?,?),
       ('c2b','book','ch2',1,'间隔提取能延长记忆保持',?,?,?, '[]',4,0,0,?,?),
       ('c3','book','ch3',0,'交叉练习提升迁移能力',?,?,?, '[]',4,0,0,?,?)`,
  ).run(
    JSON.stringify([anchor(2)]),
    JSON.stringify(['u1']),
    JSON.stringify(['o1', 'o2']),
    NOW,
    NOW,
    JSON.stringify([anchor(4)]),
    JSON.stringify(['u2']),
    JSON.stringify(['o3', 'o4']),
    NOW,
    NOW,
    JSON.stringify([anchor(6)]),
    JSON.stringify(['u3']),
    JSON.stringify(['o5']),
    NOW,
    NOW,
    JSON.stringify([anchor(7)]),
    JSON.stringify(['u4']),
    JSON.stringify(['o6']),
    NOW,
    NOW,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?, 'book', ?, ?, 'claim', ?, ?, 'candidate', ?, 0, 1, ?, ?)`,
  );
  const objects: Array<[string, string, number, string, number, number]> = [
    ['o1', 'ch1', 0, '旁路缓存先更新数据库再删缓存', 5, 2],
    ['o2', 'ch1', 1, '删除缓存失败时需要重试', 4, 3],
    ['o3', 'ch2', 0, '主动回忆比重读更牢固', 5, 4],
    ['o4', 'ch2', 1, '间隔提取延长保持', 4, 5],
    ['o5', 'ch2', 2, '合上书复述检验理解', 4, 6],
    ['o6', 'ch3', 0, '交叉练习提升迁移', 4, 7],
  ];
  for (const [id, chapterId, seq, statement, importance, page] of objects)
    insertObject.run(
      id,
      chapterId,
      seq,
      statement,
      JSON.stringify([anchor(page)]),
      importance,
      NOW,
      NOW,
    );
}

beforeEach(async () => {
  clock.set('2026-12-29T12:00:00.000Z');
  root = mkdtempSync(join(tmpdir(), 'qiandu-companion-assess-'));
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
  gradeVerdicts = {};
  gradeCopyDetected = false;
  gradeFeedback = '抓住了核心逻辑，还可以再补一句边界条件。';
  ifThenExtraction = null;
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
    const content = stubText(prompt, input);
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
    });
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

function stubText(prompt: string, input: Record<string, unknown>): string {
  if (prompt.includes('# Companion grade v1')) {
    if (input.scenario === 'chapter_closing_if_then') {
      return JSON.stringify({
        feedback: ifThenExtraction
          ? '这个行动触发器很具体。'
          : '可以用「如果……我就……」来定一条行动触发器。',
        copyDetected: false,
        pointJudgments: [],
        extractedIfThen: ifThenExtraction,
      });
    }
    const objects =
      (input.coverageObjects as Array<{ objectId: string }> | undefined) ?? [];
    return JSON.stringify({
      feedback: gradeFeedback,
      copyDetected: gradeCopyDetected,
      pointJudgments: objects.map((object) => {
        const verdict = gradeVerdicts[object.objectId] ?? 'hit';
        return {
          objectId: object.objectId,
          verdict,
          evidence: '用自己的话说明了核心机制。',
          gap: verdict === 'hit' ? '' : '还差关键条件。',
          evidenceAnchors: [],
        };
      }),
      extractedIfThen: null,
    });
  }
  const hintLevel = String(input.hintLevel ?? 'none');
  if (hintLevel !== 'none')
    return input.cursorPhase === 'chapter_closing'
      ? `提示(${hintLevel})：回想本章的核心漏点。`
      : `提示(${hintLevel})：想想并发读写交错的顺序。`;
  const challenge = input.challengeTarget as { label?: string } | null;
  const cluster = input.cluster as { claim?: string } | null;
  const beat = input.beat as { beatIndex?: number } | null;
  switch (input.cursorPhase) {
    case 'beat_predict':
      return `预测：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1} 段的困境是什么？`;
    case 'beat_debrief':
      return `对撞：${cluster?.claim ?? ''} 揭底。`;
    case 'cluster_challenge':
      return `过招：请用自己的话讲清 ${challenge?.label ?? cluster?.claim ?? ''}`;
    case 'chapter_closing':
      if (input.closingStage === 'rescue_recall')
        return '漏点回忆：本章还有没拿下的核心要点，试着说说。';
      if (input.closingStage === 'if_then')
        return '收束：把这一章用到你的日常场景里，如果遇到什么场景，你会怎么做？';
      return '收束：本章完成。';
    default:
      return `回复：${String(input.cursorPhase)}`;
  }
}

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
  if (expected >= 200 && result.status !== 200) {
    expect(result.status, result.raw).toBe(expected);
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

async function reachChallenge(threadId: string) {
  await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
  await turn(threadId, {
    action: 'message',
    text: '我猜并发读会把旧值回填回来',
  });
  const finished = await turn(threadId, { action: 'read_done' });
  expect(finished.done.cursor.phase).toBe('cluster_challenge');
  return finished.done;
}

async function reachCoachExplainChallenge(threadId: string) {
  await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
  const revealed = await turn(threadId, {
    action: 'message',
    text: '我猜并发读会把旧值回填回来',
  });
  expect(revealed.done.cursor.phase).toBe('cluster_challenge');
  return revealed.done;
}

const count = (sql: string, ...params: Array<string | number>) =>
  Number((db.prepare(sql).get(...params) as { n: number }).n);

function fsrsCounts() {
  return {
    reviewItems: count('SELECT count(*) AS n FROM review_items'),
    reviewLogs: count('SELECT count(*) AS n FROM review_logs'),
    confirmed: count(
      'SELECT count(*) AS n FROM learning_events WHERE confirmed_at IS NOT NULL',
    ),
  };
}

function threadRow(threadId: string) {
  return db
    .prepare('SELECT * FROM companion_threads WHERE id=?')
    .get(threadId) as {
    cursor_phase: string;
    active_hint_level: string;
    pending_confirm_event_id: string | null;
  };
}

function messageRows(threadId: string) {
  return db
    .prepare(
      'SELECT * FROM companion_messages WHERE thread_id=? ORDER BY seq ASC',
    )
    .all(threadId) as Array<{
    id: string;
    role: string;
    kind: string;
    content: string;
    structured_payload_json: string | null;
    learning_event_id: string | null;
  }>;
}

describe('companion assessment, inline confirm, and chapter closing', () => {
  it('advances four-tier hints through direction, keywords, half_answer, and verified full_answer without writing FSRS', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachChallenge(threadId);

    const levels: string[] = [];
    for (let step = 1; step <= 4; step++) {
      const result = await turn(threadId, { action: 'request_hint' });
      const hint = result.done.messages.find((m) => m.kind === 'hint')!;
      levels.push(hint.structuredPayload?.hint?.level ?? '');
      expect(hint.structuredPayload?.hint).toEqual({
        level: ['direction', 'keywords', 'half_answer', 'full_answer'][
          step - 1
        ],
        step,
        total: 4,
      });
      if (step < 4) {
        expect(result.done.cursor.activeHintLevel).toBe(
          ['direction', 'keywords', 'half_answer'][step - 1],
        );
        expect(result.done.cursor.phase).toBe('cluster_challenge');
        expect(hint.structuredPayload?.hint?.level).not.toBe('full_answer');
      } else {
        expect(result.done.cursor.activeHintLevel).toBe('none');
        expect(result.done.cursor.phase).toBe('chapter_closing');
        const cards = hint.structuredPayload?.jumpCards ?? [];
        expect(cards.length).toBeGreaterThan(0);
        const first = cards[0]!;
        expect(first.physicalPage).toBe(2);
        expect(first.excerpt).toContain('旁路缓存的一致性');
        expect(canonicalizeAnchorText(pageText(2))).toContain(first.excerpt);
        expect(first.targetHashUrl).toContain('/books/book/read');
        expect(first.chapterId).toBe('ch1');
        // Full reveal is an escape hatch: no confirm card, no review writes.
        expect(result.done.pendingConfirmDraft).toBeNull();
        expect(
          result.done.messages.some((m) => m.kind === 'confirm_card'),
        ).toBe(false);
      }
    }
    expect(levels).toEqual([
      'direction',
      'keywords',
      'half_answer',
      'full_answer',
    ]);
    const hintPrompts = hits.filter(
      (entry) =>
        entry.prompt.includes('# Companion coach v1') &&
        entry.input.hintRequest === true,
    );
    expect(hintPrompts.map((entry) => entry.input.hintLevel)).toEqual([
      'direction',
      'keywords',
      'half_answer',
      'full_answer',
    ]);
    for (const entry of hintPrompts)
      expect(entry.rawBody.tools).toBeUndefined();
    expect(fsrsCounts()).toEqual({
      reviewItems: 0,
      reviewLogs: 0,
      confirmed: 0,
    });
    const objects = db
      .prepare(
        "SELECT status FROM knowledge_objects WHERE book_id='book' AND chapter_id='ch1' ORDER BY id",
      )
      .all() as Array<{ status: string }>;
    expect(objects.map((row) => row.status)).toEqual([
      'candidate',
      'candidate',
    ]);
    // Chapter closing detected the unjudged core points and opened a rescue round.
    const rescue = (await getThread(threadId)).messages.find(
      (m) =>
        m.kind === 'challenge' &&
        m.structuredPayload?.challenge?.kind === 'rescue',
    );
    expect(rescue?.structuredPayload?.challenge).toMatchObject({
      kind: 'rescue',
      objectIds: ['o1', 'o2'],
    });
  });

  it('caps half_answer ratings at hard, persists drafts across reloads, and confirms with D45 adjustments, idempotent replay, and conflict guards', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachChallenge(threadId);
    for (let step = 0; step < 3; step++)
      await turn(threadId, { action: 'request_hint' });

    const graded = await turn(threadId, {
      action: 'message',
      text: '先更新数据库再删除缓存，删除失败就重试，避免旧值回填。',
    });
    const readyFrame = graded.frames.find(
      (frame) => frame.type === 'confirm_card_ready',
    );
    expect(readyFrame).toBeDefined();
    const draft = graded.done.pendingConfirmDraft;
    expect(draft).not.toBeNull();
    expect(draft!.challenge).toMatchObject({
      kind: 'cluster',
      clusterId: 'c1',
    });
    expect(draft!.hintLevel).toBe('half_answer');
    expect(draft!.answerMode).toBe('free_text');
    expect(draft!.points.map((point) => point.objectId)).toEqual(['o1', 'o2']);
    for (const point of draft!.points) {
      expect(point.verdict).toBe('hit');
      expect(point.suggestedRating).toBe('hard');
      expect(point.previews.accept.finalRating).toBe('hard');
      expect(point.previews.downgrade_one.finalRating).toBe('again');
      expect(point.previews.disable.finalRating).toBeNull();
      expect(point.previews.disable.stateWrite).toBe(false);
    }
    const confirmCardMessage = graded.done.messages.find(
      (m) => m.kind === 'confirm_card',
    )!;
    expect(confirmCardMessage.learningEventId).toBe(draft!.eventId);
    expect(confirmCardMessage.structuredPayload?.confirmCard?.eventId).toBe(
      draft!.eventId,
    );

    // Reload from scratch: pending draft is fully recoverable.
    const reloaded = await getThread(threadId);
    expect(reloaded.cursor.phase).toBe('cluster_confirm');
    expect(reloaded.pendingConfirmDraft).toEqual(draft);
    expect(threadRow(threadId).pending_confirm_event_id).toBe(draft!.eventId);
    const eventRow = db
      .prepare('SELECT * FROM learning_events WHERE id=?')
      .get(draft!.eventId) as {
      confirmed_at: string | null;
      pending_draft_json: string | null;
      answer_mode: string;
      hint_level: string;
      question_id: string;
      cluster_id: string;
    };
    expect(eventRow.confirmed_at).toBeNull();
    expect(eventRow.pending_draft_json).not.toBeNull();
    expect(eventRow.answer_mode).toBe('free_text');
    expect(eventRow.hint_level).toBe('half_answer');
    expect(eventRow.question_id).toBe('companion-cluster:c1');
    expect(eventRow.cluster_id).toBe('c1');
    expect(fsrsCounts().reviewItems).toBe(0);

    // Reject upgrade / Easy submissions before confirming.
    await confirm(
      threadId,
      {
        eventId: draft!.eventId,
        requestId: 'bad-easy',
        adjustments: { o1: 'easy' },
      },
      400,
    );
    await confirm(
      threadId,
      {
        eventId: draft!.eventId,
        requestId: 'bad-upgrade',
        adjustments: { o1: 'upgrade' },
      },
      400,
    );
    await confirm(
      threadId,
      {
        eventId: draft!.eventId,
        requestId: 'bad-unknown',
        adjustments: { unknown: 'accept' },
      },
      400,
    );

    const confirmed = await confirm(threadId, {
      eventId: draft!.eventId,
      requestId: 'confirm-1',
      adjustments: { o1: 'disable', o2: 'downgrade_one' },
    });
    expect(confirmed.confirmation).toMatchObject({
      eventId: draft!.eventId,
      idempotentReplay: false,
    });
    const resultO1 = confirmed.confirmation.results.find(
      (result) => result.objectId === 'o1',
    )!;
    const resultO2 = confirmed.confirmation.results.find(
      (result) => result.objectId === 'o2',
    )!;
    expect(resultO1).toMatchObject({
      stateWrite: false,
      finalRating: null,
      finalStatus: 'disabled',
    });
    expect(resultO2).toMatchObject({
      stateWrite: true,
      finalRating: 'again',
      ratingSource: 'user_downgraded',
    });
    expect(confirmed.detail.pendingConfirmDraft).toBeNull();
    expect(confirmed.detail.cursor.activeHintLevel).toBe('none');
    expect(confirmed.detail.cursor.phase).toBe('chapter_closing');
    expect(threadRow(threadId).pending_confirm_event_id).toBeNull();
    expect(threadRow(threadId).active_hint_level).toBe('none');
    const confirmedEvent = db
      .prepare('SELECT * FROM learning_events WHERE id=?')
      .get(draft!.eventId) as {
      confirmed_at: string | null;
      request_id: string | null;
      state_write: number;
      pending_draft_json: string | null;
    };
    expect(confirmedEvent.confirmed_at).not.toBeNull();
    expect(confirmedEvent.request_id).toBe('confirm-1');
    expect(confirmedEvent.state_write).toBe(1);
    expect(confirmedEvent.pending_draft_json).toBeNull();
    expect(
      db
        .prepare(
          "SELECT status FROM knowledge_objects WHERE id='o1' AND book_id='book'",
        )
        .get(),
    ).toEqual({ status: 'disabled' });
    expect(
      db
        .prepare(
          "SELECT status FROM knowledge_objects WHERE id='o2' AND book_id='book'",
        )
        .get(),
    ).toEqual({ status: 'judged' });
    const reviewItems = db
      .prepare('SELECT knowledge_object_id, last_rating FROM review_items')
      .all() as Array<{ knowledge_object_id: string; last_rating: string }>;
    expect(reviewItems).toEqual([
      { knowledge_object_id: 'o2', last_rating: 'again' },
    ]);
    const logs = db
      .prepare(
        'SELECT learning_event_id, rating, rating_source FROM review_logs',
      )
      .all() as Array<{
      learning_event_id: string;
      rating: string;
      rating_source: string;
    }>;
    expect(logs).toEqual([
      {
        learning_event_id: draft!.eventId,
        rating: 'again',
        rating_source: 'user_downgraded',
      },
    ]);
    const cardAfter = messageRows(threadId).find(
      (row) => row.kind === 'confirm_card',
    )!;
    const cardPayload = JSON.parse(
      cardAfter.structured_payload_json!,
    ) as Record<string, unknown>;
    expect(
      (cardPayload.confirmCard as { confirmed?: { details: unknown[] } })
        .confirmed?.details,
    ).toMatchObject([
      { objectId: 'o1', adjustment: 'disable', finalRating: null },
      { objectId: 'o2', adjustment: 'downgrade_one', finalRating: 'again' },
    ]);

    // Idempotent replay with identical payload returns the same confirmation.
    const messageCount = messageRows(threadId).length;
    const replay = await confirm(threadId, {
      eventId: draft!.eventId,
      requestId: 'confirm-1',
      adjustments: { o1: 'disable', o2: 'downgrade_one' },
    });
    expect(replay.confirmation.idempotentReplay).toBe(true);
    expect(replay.confirmation.results).toEqual(confirmed.confirmation.results);
    expect(messageRows(threadId)).toHaveLength(messageCount);
    expect(count('SELECT count(*) AS n FROM review_logs')).toBe(1);

    // Same requestId with changed adjustments conflicts.
    await confirm(
      threadId,
      {
        eventId: draft!.eventId,
        requestId: 'confirm-1',
        adjustments: { o1: 'disable', o2: 'accept' },
      },
      409,
    );
    // A fresh requestId cannot confirm an already-cleared pending event.
    await confirm(
      threadId,
      { eventId: draft!.eventId, requestId: 'confirm-2' },
      409,
    );
  });

  it('injects canonicalTerms, detects verbatim copy deterministically as partial, and records coach_guided mode', async () => {
    const detail = await createThread({ trackMode: 'coach_explain' });
    const threadId = detail.thread.id;
    await reachCoachExplainChallenge(threadId);
    const answer = `${pageText(2)}${pageText(3)}`;
    const graded = await turn(threadId, { action: 'message', text: answer });
    const gradeHit = hits.find((entry) =>
      entry.prompt.includes('# Companion grade v1'),
    )!;
    expect(gradeHit.input.canonicalTerms).toEqual(
      expect.arrayContaining(['旁路缓存先更新数据库再删缓存']),
    );
    expect(String(gradeHit.input.unitSourceText)).toContain(pageText(2));
    expect(gradeHit.input.scenario).toBe('cluster_challenge');
    expect(gradeHit.rawBody.tools).toBeUndefined();
    const draft = graded.done.pendingConfirmDraft!;
    expect(draft.answerMode).toBe('coach_guided');
    for (const point of draft.points) {
      expect(point.verdict).toBe('partial');
      expect(point.verbatimCopyDetected).toBe(true);
      expect(point.suggestedRating).toBe('hard');
      expect(point.feedback).toContain('用自己的话');
    }
    expect(draft.overallFeedback).toContain('用自己的话');
  });

  it('treats model copyDetected as a stable partial downgrade even for short matches', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachChallenge(threadId);
    gradeCopyDetected = true;
    const graded = await turn(threadId, {
      action: 'message',
      text: '我的理解是先把库写好再删缓存，不然会被并发读回填。',
    });
    const draft = graded.done.pendingConfirmDraft!;
    for (const point of draft.points) {
      expect(point.verdict).toBe('partial');
      expect(point.verbatimCopyDetected).toBe(true);
    }
  });

  it('never writes FSRS through skip, confirm-skip, or rescue skip escape hatches', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachChallenge(threadId);
    const skipped = await turn(threadId, { action: 'skip' });
    expect(skipped.done.cursor.phase).toBe('chapter_closing');
    expect(
      skipped.done.messages.some(
        (m) => m.structuredPayload?.challenge?.kind === 'rescue',
      ),
    ).toBe(true);
    const skipRescue = await turn(threadId, { action: 'skip' });
    expect(skipRescue.done.cursor.phase).toBe('chapter_closing');
    expect(
      skipRescue.done.messages.some(
        (m) => m.structuredPayload?.closingStage === 'if_then',
      ),
    ).toBe(true);
    const skipIfThen = await turn(threadId, { action: 'skip' });
    expect(skipIfThen.done.cursor.phase).toBe('chapter_done');
    expect(fsrsCounts()).toEqual({
      reviewItems: 0,
      reviewLogs: 0,
      confirmed: 0,
    });

    const detail2 = await createThread();
    const threadId2 = detail2.thread.id;
    await reachChallenge(threadId2);
    const graded = await turn(threadId2, {
      action: 'message',
      text: '先更新数据库再删除缓存，失败就重试。',
    });
    const eventId = graded.done.pendingConfirmDraft!.eventId;
    const discarded = await turn(threadId2, { action: 'skip' });
    expect(discarded.done.cursor.phase).toBe('chapter_closing');
    expect(discarded.done.pendingConfirmDraft).toBeNull();
    const eventRow = db
      .prepare(
        'SELECT confirmed_at, pending_draft_json FROM learning_events WHERE id=?',
      )
      .get(eventId) as {
      confirmed_at: string | null;
      pending_draft_json: string | null;
    };
    expect(eventRow.confirmed_at).toBeNull();
    expect(eventRow.pending_draft_json).toBeNull();
    const card = messageRows(threadId2).find(
      (row) => row.kind === 'confirm_card',
    )!;
    expect(
      JSON.parse(card.structured_payload_json!).confirmCard.superseded,
    ).toBe(true);
    expect(fsrsCounts()).toEqual({
      reviewItems: 0,
      reviewLogs: 0,
      confirmed: 0,
    });
    await confirm(threadId2, { eventId, requestId: 'confirm-discarded' }, 409);
  });

  it('rolls back the whole confirm transaction on write failure and succeeds on retry', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachChallenge(threadId);
    const graded = await turn(threadId, {
      action: 'message',
      text: '先更新数据库再删除缓存，失败就重试。',
    });
    const eventId = graded.done.pendingConfirmDraft!.eventId;
    const beforeMessages = messageRows(threadId).length;
    const beforeCursor = threadRow(threadId);

    {
      using failure = blockWrites(db, 'review_items');
      const response = await fetch(
        url + buildCompanionConfirmRoute('book', threadId),
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ eventId, requestId: 'retry-confirm' }),
        },
      );
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(failure.attempts).toBeGreaterThan(0);
    }
    expect(messageRows(threadId)).toHaveLength(beforeMessages);
    expect(threadRow(threadId)).toEqual(beforeCursor);
    const failedEvent = db
      .prepare(
        'SELECT confirmed_at, pending_draft_json FROM learning_events WHERE id=?',
      )
      .get(eventId) as {
      confirmed_at: string | null;
      pending_draft_json: string | null;
    };
    expect(failedEvent.confirmed_at).toBeNull();
    expect(failedEvent.pending_draft_json).not.toBeNull();
    expect(fsrsCounts()).toEqual({
      reviewItems: 0,
      reviewLogs: 0,
      confirmed: 0,
    });
    const statuses = db
      .prepare(
        "SELECT status FROM knowledge_objects WHERE book_id='book' AND chapter_id='ch1' ORDER BY id",
      )
      .all() as Array<{ status: string }>;
    expect(statuses.map((row) => row.status)).toEqual([
      'candidate',
      'candidate',
    ]);

    const retried = await confirm(threadId, {
      eventId,
      requestId: 'retry-confirm',
    });
    expect(retried.confirmation.idempotentReplay).toBe(false);
    expect(retried.confirmation.results.every((r) => r.stateWrite)).toBe(true);
    expect(fsrsCounts()).toEqual({
      reviewItems: 2,
      reviewLogs: 2,
      confirmed: 1,
    });
  });

  it('runs a rescue recall for weak chapter points, confirms FSRS, then persists If-Then takeaways', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachChallenge(threadId);
    const skipped = await turn(threadId, { action: 'skip' });
    const rescueTargets = skipped.done.messages.find(
      (m) => m.structuredPayload?.challenge?.kind === 'rescue',
    )!;
    expect(rescueTargets.structuredPayload?.challenge).toMatchObject({
      kind: 'rescue',
      objectIds: ['o1', 'o2'],
    });
    expect(skipped.done.cursor.phase).toBe('chapter_closing');
    expect(fsrsCounts().confirmed).toBe(0);

    const rescued = await turn(threadId, {
      action: 'message',
      text: '先写数据库再删缓存，删除失败时重试，防止旧值回填。',
    });
    const rescueGradeHit = [...hits]
      .reverse()
      .find((entry) => entry.prompt.includes('# Companion grade v1'))!;
    expect(rescueGradeHit.input.scenario).toBe('rescue_recall');
    expect(
      (rescueGradeHit.input.coverageObjects as Array<{ objectId: string }>).map(
        (object) => object.objectId,
      ),
    ).toEqual(['o1', 'o2']);
    const rescueDraft = rescued.done.pendingConfirmDraft!;
    expect(rescueDraft.challenge.kind).toBe('rescue');
    expect(rescueDraft.points.map((point) => point.objectId)).toEqual([
      'o1',
      'o2',
    ]);

    const confirmedRescue = await confirm(threadId, {
      eventId: rescueDraft.eventId,
      requestId: 'confirm-rescue',
    });
    expect(confirmedRescue.detail.cursor.phase).toBe('chapter_closing');
    expect(confirmedRescue.detail.pendingConfirmDraft).toBeNull();
    expect(fsrsCounts()).toEqual({
      reviewItems: 2,
      reviewLogs: 2,
      confirmed: 1,
    });
    const ifThenPrompt = confirmedRescue.detail.messages
      .filter((m) => m.kind === 'closing')
      .at(-1);
    expect(ifThenPrompt?.structuredPayload?.closingStage).toBe('if_then');
    expect(
      confirmedRescue.detail.messages.some(
        (m) =>
          m.kind === 'challenge' &&
          m.structuredPayload?.challenge?.kind === 'rescue' &&
          m.seq > (rescueTargets.seq ?? 0),
      ),
    ).toBe(false);

    ifThenExtraction = {
      title: '缓存排查',
      body: '如果下次遇到缓存脏读，我就先检查写库和删除缓存的顺序。',
    };
    const finished = await turn(threadId, {
      action: 'message',
      text: '如果下次遇到缓存脏读，我就先检查写库和删除缓存的顺序。',
    });
    expect(finished.done.cursor.phase).toBe('chapter_done');
    const doneClosing = finished.done.messages.find(
      (m) =>
        m.kind === 'closing' && m.structuredPayload?.closingStage === 'done',
    )!;
    expect(doneClosing.structuredPayload?.takeaway).toMatchObject({
      kind: 'if_then',
      title: '缓存排查',
    });
    expect(doneClosing.structuredPayload?.chapterContinuation).toMatchObject({
      nextChapterId: 'ch2',
      isLastChapter: false,
    });
    const takeawayRow = db
      .prepare(
        "SELECT takeaway_json FROM learning_events WHERE book_id='book' AND takeaway_json IS NOT NULL",
      )
      .get() as { takeaway_json: string };
    const payload = JSON.parse(takeawayRow.takeaway_json) as {
      schemaVer: number;
      kind: string;
      title: string;
      body: string;
      source: {
        chapterId: string;
        objectIds: string[];
        noteId: string | null;
        anchorPage: number;
      };
    };
    expect(payload).toMatchObject({
      schemaVer: 1,
      kind: 'if_then',
      title: '缓存排查',
      source: {
        chapterId: 'ch1',
        objectIds: ['o1', 'o2'],
        noteId: null,
        anchorPage: 2,
      },
    });
    const takeaways = await api<BookTakeawaysResponse>(
      '/v1/books/book/takeaways',
    );
    expect(takeaways.items).toHaveLength(1);
    expect(takeaways.items[0]).toMatchObject({
      kind: 'if_then',
      title: '缓存排查',
      body: '如果下次遇到缓存脏读，我就先检查写库和删除缓存的顺序。',
      chapterTitle: '第一章 旁路缓存',
    });
    expect(takeaways.countsByKind.if_then).toBe(1);
  });

  it('routes spoken hint requests to the next hint tier', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachChallenge(threadId);
    const hinted = await turn(threadId, {
      action: 'message',
      text: '提示一下',
    });
    expect(hinted.done.cursor.activeHintLevel).toBe('direction');
    const hint = hinted.done.messages.find((m) => m.kind === 'hint')!;
    expect(hint.structuredPayload?.hint).toEqual({
      level: 'direction',
      step: 1,
      total: 4,
    });
    expect(hinted.done.messages[0]!.structuredPayload?.action).toBe(
      'request_hint',
    );
  });

  it('applies downgradeAll to every judged point', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await reachChallenge(threadId);
    const graded = await turn(threadId, {
      action: 'message',
      text: '先更新数据库再删除缓存，失败就重试。',
    });
    const eventId = graded.done.pendingConfirmDraft!.eventId;
    const confirmed = await confirm(threadId, {
      eventId,
      requestId: 'confirm-downgrade-all',
      downgradeAll: true,
    });
    expect(confirmed.confirmation.results).toMatchObject([
      { objectId: 'o1', finalRating: 'hard', ratingSource: 'user_downgraded' },
      { objectId: 'o2', finalRating: 'hard', ratingSource: 'user_downgraded' },
    ]);
    const logs = db
      .prepare(
        'SELECT rating, rating_source FROM review_logs ORDER BY rowid ASC',
      )
      .all() as Array<{ rating: string; rating_source: string }>;
    expect(logs).toEqual([
      { rating: 'hard', rating_source: 'user_downgraded' },
      { rating: 'hard', rating_source: 'user_downgraded' },
    ]);
  });

  it('skips rescue when all core points are judged and falls back to rule-based If-Then extraction', async () => {
    const detail = await createThread({ chapterId: 'ch2' });
    const threadId = detail.thread.id;
    await turn(threadId, { action: 'select_stance', stanceKey: 'A' });

    // First cluster c2a (single beat).
    await turn(threadId, { action: 'message', text: '先凭直觉猜一猜' });
    let current = await turn(threadId, { action: 'read_done' });
    expect(current.done.cursor.phase).toBe('cluster_challenge');
    let graded = await turn(threadId, {
      action: 'message',
      text: '主动回忆比重读更牢固，因为要自己重建。',
    });
    let confirmed = await confirm(threadId, {
      eventId: graded.done.pendingConfirmDraft!.eventId,
      requestId: 'confirm-c2a',
    });
    expect(confirmed.detail.cursor.phase).toBe('beat_predict');
    expect(confirmed.detail.cursor.clusterId).toBe('c2b');

    // Second cluster c2b.
    await turn(threadId, { action: 'message', text: '间隔练习让我记得更久' });
    current = await turn(threadId, { action: 'read_done' });
    expect(current.done.cursor.phase).toBe('cluster_challenge');
    graded = await turn(threadId, {
      action: 'message',
      text: '隔开时间再提取一次能延长记忆。',
    });
    confirmed = await confirm(threadId, {
      eventId: graded.done.pendingConfirmDraft!.eventId,
      requestId: 'confirm-c2b',
    });
    expect(confirmed.detail.cursor.phase).toBe('chapter_closing');
    expect(
      confirmed.detail.messages.some(
        (m) => m.structuredPayload?.challenge?.kind === 'rescue',
      ),
    ).toBe(false);
    expect(
      confirmed.detail.messages.filter((m) => m.kind === 'closing').at(-1)
        ?.structuredPayload?.closingStage,
    ).toBe('if_then');

    ifThenExtraction = null;
    const finished = await turn(threadId, {
      action: 'message',
      text: '每当学完一节，我就合上书复述一遍。',
    });
    expect(finished.done.cursor.phase).toBe('chapter_done');
    const row = db
      .prepare(
        "SELECT takeaway_json FROM learning_events WHERE book_id='book' AND takeaway_json IS NOT NULL",
      )
      .get() as { takeaway_json: string };
    expect(JSON.parse(row.takeaway_json)).toMatchObject({
      kind: 'if_then',
      title: '个人行动触发器',
      body: expect.stringContaining('每当学完一节'),
      source: { chapterId: 'ch2' },
    });
  });
});
