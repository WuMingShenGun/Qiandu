import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCompanionConfirmRoute,
  buildCompanionThreadRoute,
  buildCompanionThreadsRoute,
  buildCompanionTurnRoute,
  canonicalizeAnchorText,
  createManualClock,
  type CompanionConfirmResponse,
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
let hold: {
  readonly started: PromiseWithResolvers<Record<string, unknown>>;
  readonly release: PromiseWithResolvers<void>;
} | null;

function pageText(page: number) {
  return `第${page}页原文：先更新数据库再删除缓存，避免并发读回填旧值；间隔提取能延长记忆保持。`;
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

function seedBook(db: DatabaseSync) {
  db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at,source_language,qa_language,cognitive_archetype,reading_goal,active_l2_denominator)
     VALUES ('book','hash','双轨伴读书','book.pdf',1,'books/book.pdf','cognitive','undecided',1,10,'readable',?,?,'zh','zh','system_tech','把主动回忆用到日常学习',10)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES ('ch1','book',1,'第一章 旁路缓存',1,2,6,'2','6','outline',1,?,'content',1,2,6),
       ('ch2','book',2,'第二章 记忆提取',1,8,8,'8','8','outline',1,?,'content',1,8,8)`,
  ).run(NOW, NOW);
  const insertPage = db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES ('book',?,'native',?,?,'[]',1,?,600,800,?)`,
  );
  for (let page = 1; page <= 10; page++)
    insertPage.run(
      page,
      String(page),
      pageText(page),
      pageText(page).length,
      NOW,
    );
  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,pre_reading_map_json,total_clusters,usable_clusters,total_objects,prepared_at,updated_at)
     VALUES ('ch1','book','ready','full',NULL,2,2,4,?,?),
       ('ch2','book','ready','full',NULL,1,1,1,?,?)`,
  ).run(NOW, NOW, NOW, NOW);
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES ('u1','book','ch1',0,?,?,2,3,10,?),
       ('u2','book','ch1',1,?,?,4,5,10,?),
       ('u3','book','ch1',2,?,?,6,6,10,?),
       ('u4','book','ch2',0,?,?,8,8,10,?)`,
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
    JSON.stringify(anchor(8)),
    JSON.stringify(anchor(8)),
    NOW,
  );
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES ('c_low','book','ch1',0,'低重要度铺垫论点',?,?,?, '[]',3,0,0,?,?),
       ('c_core','book','ch1',1,'核心论点先更新数据库再删缓存',?,?,?, '[]',5,0,0,?,?),
       ('c_ch2','book','ch2',0,'第二章核心论点',?,?,?, '[]',4,0,0,?,?)`,
  ).run(
    JSON.stringify([anchor(2)]),
    JSON.stringify(['u1']),
    JSON.stringify(['o_low1', 'o_low2']),
    NOW,
    NOW,
    JSON.stringify([anchor(4)]),
    JSON.stringify(['u2', 'u3']),
    JSON.stringify(['o_core1', 'o_core2']),
    NOW,
    NOW,
    JSON.stringify([anchor(8)]),
    JSON.stringify(['u4']),
    JSON.stringify(['o_ch2']),
    NOW,
    NOW,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?, 'book', ?, ?, 'claim', ?, ?, 'candidate', ?, 0, 1, ?, ?)`,
  );
  const objects: Array<[string, string, number, string, number, number]> = [
    ['o_low1', 'ch1', 0, '低重要度要点一', 3, 2],
    ['o_low2', 'ch1', 1, '低重要度要点二', 3, 3],
    ['o_core1', 'ch1', 2, '先更新数据库', 5, 4],
    ['o_core2', 'ch1', 3, '再删除缓存并重试', 4, 6],
    ['o_ch2', 'ch2', 0, '第二章要点', 4, 8],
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

function stubText(prompt: string, input: Record<string, unknown>): string {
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
      feedback: '说清了核心机制，还可以再补一句边界条件。',
      copyDetected: false,
      pointJudgments: objects.map((object) => ({
        objectId: object.objectId,
        verdict: 'hit',
        evidence: '用自己的话说明了核心机制。',
        gap: '',
        evidenceAnchors: [],
      })),
      extractedIfThen: null,
    });
  }
  if (input.escapeReveal === true) {
    const target = input.challengeTarget as { label?: string } | null;
    return `揭底：${target?.label ?? '这一段'} 的关键是先更新数据库再删缓存，避免旧值回填。`;
  }
  if (String(input.hintLevel ?? 'none') !== 'none')
    return `提示(${String(input.hintLevel)})：想想并发读写交错的顺序。`;
  const cluster = input.cluster as { claim?: string } | null;
  const beat = input.beat as { beatIndex?: number; beatTotal?: number } | null;
  const challenge = input.challengeTarget as { label?: string } | null;
  switch (input.cursorPhase) {
    case 'beat_predict':
      return `情境预测：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段为什么会让直觉失灵？`;
    case 'beat_debrief':
      return `拆讲：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段的核心机制是先写库再删缓存。`;
    case 'cluster_challenge': {
      const label = challenge?.label ?? cluster?.claim ?? '';
      return input.lightCoreChallenge === true
        ? `轻复述：用一句话说说「${label}」的关键顺序。`
        : `过招：请用自己的话讲清「${label}」。`;
    }
    case 'chapter_closing':
      if (input.closingStage === 'rescue_recall')
        return '漏点回忆：本章还有没拿下的核心要点，试着说说。';
      if (input.lightOptionalIfThen === true)
        return '可选收束：如果遇到缓存脏读，你会先检查哪一步？';
      return '收束：把这一章用到你的日常场景里，如果遇到什么场景，你会怎么做？';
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

beforeEach(async () => {
  clock.set('2026-12-29T12:00:00.000Z');
  root = mkdtempSync(join(tmpdir(), 'qiandu-companion-dual-'));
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
    const currentHold =
      hold && prompt.includes('# Companion coach v1') ? hold : null;
    if (currentHold) currentHold.started.resolve(input);
    const content = stubText(prompt, input);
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

async function patchThread(threadId: string, body: Record<string, unknown>) {
  const response = await api<CompanionThreadResponse>(
    buildCompanionThreadRoute('book', threadId),
    { method: 'PATCH', body },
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
    track_mode: string;
    temp_track_override: string | null;
    intensity: string;
    cursor_phase: string;
    cursor_cluster_id: string | null;
    pending_confirm_event_id: string | null;
  };
}

function objectStatuses() {
  return (
    db
      .prepare(
        "SELECT id, status FROM knowledge_objects WHERE book_id='book' ORDER BY id",
      )
      .all() as Array<{ id: string; status: string }>
  ).map((row) => `${row.id}:${row.status}`);
}

async function reachCoachChallenge(threadId: string) {
  await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
  const revealed = await turn(threadId, {
    action: 'message',
    text: '我猜并发读会把旧值回填回来',
  });
  expect(revealed.done.cursor.phase).toBe('cluster_challenge');
  return revealed.done;
}

async function reachGuidedClusterConfirm(threadId: string) {
  await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
  await turn(threadId, { action: 'message', text: '我猜并发读会回填旧值' });
  await turn(threadId, { action: 'read_done' });
  const graded = await turn(threadId, {
    action: 'message',
    text: '先更新数据库再删除缓存，避免旧值回填。',
  });
  expect(graded.done.cursor.phase).toBe('cluster_confirm');
  return graded.done;
}

function expectJumpCardsVerified(
  cards: ReadonlyArray<{
    readonly physicalPage: number | null;
    readonly excerpt: string;
    readonly targetHashUrl: string;
    readonly chapterId: string | null;
  }>,
) {
  expect(cards.length).toBeGreaterThan(0);
  for (const card of cards) {
    expect(card.physicalPage).not.toBeNull();
    const page = card.physicalPage!;
    expect(page).toBeGreaterThanOrEqual(2);
    expect(canonicalizeAnchorText(pageText(page))).toContain(card.excerpt);
    expect(card.targetHashUrl).toContain('/books/book/read');
    expect(card.chapterId).toBe('ch1');
  }
}

describe('companion dual-track coach_explain, escape hatches and light mode', () => {
  it('scopes the temporary bubble override to the current cluster, verifies Jump Cards, and restores the durable track', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    const stance = await turn(threadId, {
      action: 'select_stance',
      stanceKey: 'A',
      currentPhysicalPage: 3,
    });
    expect(stance.done.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: 'c_low',
      trackMode: 'read_guided',
      tempTrackOverride: null,
    });
    expect(hits.at(-1)!.input.readerPhysicalPage).toBe(3);
    const guess = await turn(threadId, {
      action: 'message',
      text: '我猜并发读会把旧值回填回来',
      currentPhysicalPage: 3,
    });
    expect(guess.done.cursor.phase).toBe('beat_reading');
    expect(
      guess.done.messages.some((message) => message.kind === 'reading_task'),
    ).toBe(true);

    const hitsBefore = hits.length;
    const explained = await turn(threadId, {
      action: 'temp_coach_explain',
      currentPhysicalPage: 3,
    });
    expect(explained.done.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: 'c_low',
      trackMode: 'read_guided',
      tempTrackOverride: 'coach_explain',
    });
    expect(
      explained.done.messages.some(
        (message) => message.kind === 'reading_task',
      ),
    ).toBe(false);
    const debrief = explained.done.messages.find(
      (message) => message.kind === 'debrief',
    )!;
    expect(debrief.structuredPayload?.jumpCards?.length).toBeGreaterThan(0);
    expectJumpCardsVerified(debrief.structuredPayload!.jumpCards!);
    const jumpFrames = explained.frames.filter(
      (frame) => frame.data.type === 'jump_cards',
    );
    expect(jumpFrames).toHaveLength(1);
    expect(jumpFrames[0]!.data).toEqual({
      type: 'jump_cards',
      jumpCards: debrief.structuredPayload!.jumpCards,
    });
    const explainHit = hits
      .slice(hitsBefore)
      .find((entry) => entry.input.cursorPhase === 'beat_debrief')!;
    expect(explainHit.input).toMatchObject({
      trackMode: 'coach_explain',
      coachExplain: true,
      cursorPhase: 'beat_debrief',
      readerPhysicalPage: 3,
    });
    expect(explainHit.rawBody.tools).toBeUndefined();
    expect(threadRow(threadId)).toMatchObject({
      track_mode: 'read_guided',
      temp_track_override: 'coach_explain',
    });

    const graded = await turn(threadId, {
      action: 'message',
      text: '先更新数据库再删除缓存，避免旧值回填。',
    });
    const draft = graded.done.pendingConfirmDraft!;
    expect(draft.answerMode).toBe('coach_guided');
    const confirmed = await confirm(threadId, {
      eventId: draft.eventId,
      requestId: 'confirm-temp',
    });
    expect(confirmed.confirmation.idempotentReplay).toBe(false);
    const event = db
      .prepare(
        'SELECT answer_mode, confirmed_at FROM learning_events WHERE id=?',
      )
      .get(draft.eventId) as {
      answer_mode: string;
      confirmed_at: string | null;
    };
    expect(event.answer_mode).toBe('coach_guided');
    expect(event.confirmed_at).not.toBeNull();
    expect(fsrsCounts()).toMatchObject({ reviewItems: 2, reviewLogs: 2 });
    expect(confirmed.detail.cursor).toMatchObject({
      clusterId: 'c_core',
      clusterIndex: 2,
      phase: 'beat_predict',
      beatIndex: 1,
      beatTotal: 2,
      trackMode: 'read_guided',
      tempTrackOverride: null,
    });
    expect(threadRow(threadId)).toMatchObject({
      track_mode: 'read_guided',
      temp_track_override: null,
    });
    expect(hits.at(-1)!.input.trackMode).toBe('read_guided');
    expect(
      (await getThread(threadId)).messages.filter(
        (message) => message.kind === 'reading_task',
      ),
    ).toHaveLength(1);
  });

  it('PATCH trackMode persists the durable switch, clears temporary overrides, and explains multi-beat clusters with coach_guided FSRS writes', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    const patched = await patchThread(threadId, { trackMode: 'coach_explain' });
    expect(patched.cursor).toMatchObject({
      trackMode: 'coach_explain',
      tempTrackOverride: null,
    });
    expect(threadRow(threadId).track_mode).toBe('coach_explain');

    const start = await turn(threadId, {
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(start.done.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: 'c_low',
    });
    expect(
      start.done.messages.some((message) => message.kind === 'reading_task'),
    ).toBe(false);
    const revealed = await turn(threadId, {
      action: 'message',
      text: '我猜并发读会把旧值回填回来',
    });
    expect(revealed.done.cursor.phase).toBe('cluster_challenge');
    expect(
      revealed.done.messages.some((message) => message.kind === 'reading_task'),
    ).toBe(false);
    const skipLow = await turn(threadId, { action: 'skip' });
    expect(skipLow.done.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: 'c_core',
      unitId: 'u2',
      beatIndex: 1,
      beatTotal: 2,
    });
    expect(skipLow.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'prediction',
    ]);

    const beatHits = hits.length;
    const firstBeat = await turn(threadId, {
      action: 'message',
      text: '我猜第一段在讲先写库',
    });
    expect(firstBeat.done.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: 'c_core',
      unitId: 'u3',
      beatIndex: 2,
      beatTotal: 2,
    });
    expect(firstBeat.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'debrief',
      'prediction',
    ]);
    const firstDebrief = firstBeat.done.messages.find(
      (message) => message.kind === 'debrief',
    )!;
    expectJumpCardsVerified(firstDebrief.structuredPayload!.jumpCards!);
    expect(firstBeat.frames.some((frame) => frame.type === 'jump_cards')).toBe(
      true,
    );
    expect(
      firstBeat.done.messages.some(
        (message) => message.kind === 'reading_task',
      ),
    ).toBe(false);
    const beatPrompts = hits
      .slice(beatHits)
      .filter((entry) => entry.prompt.includes('# Companion coach v1'));
    expect(beatPrompts.length).toBeGreaterThan(0);
    expect(
      beatPrompts.every((entry) => entry.input.trackMode === 'coach_explain'),
    ).toBe(true);
    expect(
      beatPrompts.every((entry) => entry.rawBody.tools === undefined),
    ).toBe(true);

    const finalBeat = await turn(threadId, {
      action: 'message',
      text: '我猜第二段在讲删缓存和重试',
    });
    expect(finalBeat.done.cursor.phase).toBe('cluster_challenge');
    expect(finalBeat.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'debrief',
      'challenge',
    ]);
    expectJumpCardsVerified(
      finalBeat.done.messages.find((message) => message.kind === 'debrief')!
        .structuredPayload!.jumpCards!,
    );

    const graded = await turn(threadId, {
      action: 'message',
      text: '先更新数据库，再删除缓存，删失败就重试，避免并发读回填旧值。',
    });
    const draft = graded.done.pendingConfirmDraft!;
    expect(draft).toMatchObject({
      answerMode: 'coach_guided',
      challenge: { kind: 'cluster', clusterId: 'c_core' },
    });
    const confirmed = await confirm(threadId, {
      eventId: draft.eventId,
      requestId: 'confirm-persistent',
    });
    expect(confirmed.confirmation.idempotentReplay).toBe(false);
    const event = db
      .prepare(
        'SELECT answer_mode, confirmed_at FROM learning_events WHERE id=?',
      )
      .get(draft.eventId) as {
      answer_mode: string;
      confirmed_at: string | null;
    };
    expect(event.answer_mode).toBe('coach_guided');
    expect(event.confirmed_at).not.toBeNull();
    const logs = db
      .prepare(
        `SELECT rl.learning_event_id AS eventId, ri.knowledge_object_id AS objectId
         FROM review_logs rl JOIN review_items ri ON ri.id = rl.review_item_id
         WHERE rl.book_id='book' ORDER BY objectId ASC`,
      )
      .all() as Array<{ eventId: string; objectId: string }>;
    expect(logs).toEqual([
      { eventId: draft.eventId, objectId: 'o_core1' },
      { eventId: draft.eventId, objectId: 'o_core2' },
    ]);
    expect(confirmed.detail.cursor.phase).toBe('chapter_closing');
    const threadMessages = (await getThread(threadId)).messages;
    expect(
      threadMessages.some((message) => message.kind === 'reading_task'),
    ).toBe(false);
    const closing = threadMessages
      .filter((message) => message.kind === 'closing')
      .at(-1)!;
    expect(closing.structuredPayload?.closingStage).toBe('if_then');
  });

  it('clears a temporary override when PATCH changes the durable trackMode', async () => {
    const detail = await createThread();
    const threadId = detail.thread.id;
    await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
    await turn(threadId, { action: 'message', text: '我猜旧值会被回填' });
    const explained = await turn(threadId, { action: 'temp_coach_explain' });
    expect(explained.done.cursor.tempTrackOverride).toBe('coach_explain');
    const patched = await patchThread(threadId, { trackMode: 'coach_explain' });
    expect(patched.cursor).toMatchObject({
      trackMode: 'coach_explain',
      tempTrackOverride: null,
    });
    expect(threadRow(threadId)).toMatchObject({
      track_mode: 'coach_explain',
      temp_track_override: null,
    });
    const back = await patchThread(threadId, { trackMode: 'read_guided' });
    expect(back.cursor).toMatchObject({
      trackMode: 'read_guided',
      tempTrackOverride: null,
    });
  });

  it('routes oral and explicit escape hatches through reveal transitions with zero FSRS writes', async () => {
    const phrases = ['直接揭底不用考我', '不用考我，直接讲完', '跳过考核'];
    for (const phrase of phrases) {
      const detail = await createThread({ trackMode: 'coach_explain' });
      const threadId = detail.thread.id;
      await reachCoachChallenge(threadId);
      const beforeHits = hits.length;
      const escaped = await turn(threadId, {
        action: 'message',
        text: phrase,
      });
      expect(escaped.done.pendingConfirmDraft).toBeNull();
      expect(
        escaped.done.messages.some(
          (message) => message.kind === 'confirm_card',
        ),
      ).toBe(false);
      const reveal = escaped.done.messages.find(
        (message) =>
          message.role === 'assistant' &&
          message.kind === 'coach_turn' &&
          message.structuredPayload?.jumpCards?.length,
      );
      expect(reveal?.content).toContain('揭底');
      expectJumpCardsVerified(reveal!.structuredPayload!.jumpCards!);
      expect(escaped.frames.some((frame) => frame.type === 'jump_cards')).toBe(
        true,
      );
      expect(escaped.done.cursor.phase).toBe('beat_predict');
      const escapeHit = hits
        .slice(beforeHits)
        .find((entry) => entry.input.escapeReveal === true)!;
      expect(escapeHit.input.hintLevel).toBe('full_answer');
      expect(escapeHit.rawBody.tools).toBeUndefined();
      expect(fsrsCounts()).toEqual({
        reviewItems: 0,
        reviewLogs: 0,
        confirmed: 0,
      });
      expect(objectStatuses()).toEqual([
        'o_ch2:candidate',
        'o_core1:candidate',
        'o_core2:candidate',
        'o_low1:candidate',
        'o_low2:candidate',
      ]);
    }

    const skipDetail = await createThread({ trackMode: 'coach_explain' });
    await reachCoachChallenge(skipDetail.thread.id);
    const skipped = await turn(skipDetail.thread.id, { action: 'skip' });
    expect(skipped.done.cursor.phase).toBe('beat_predict');
    expect(fsrsCounts()).toEqual({
      reviewItems: 0,
      reviewLogs: 0,
      confirmed: 0,
    });
    expect(
      (await getThread(skipDetail.thread.id)).messages.some(
        (message) => message.kind === 'confirm_card',
      ),
    ).toBe(false);

    const confirmDetail = await createThread({ trackMode: 'coach_explain' });
    const confirmThreadId = confirmDetail.thread.id;
    await reachCoachChallenge(confirmThreadId);
    const graded = await turn(confirmThreadId, {
      action: 'message',
      text: '先更新数据库再删除缓存，失败就重试。',
    });
    const eventId = graded.done.pendingConfirmDraft!.eventId;
    const discarded = await turn(confirmThreadId, {
      action: 'message',
      text: '跳过考核',
    });
    expect(discarded.done.pendingConfirmDraft).toBeNull();
    expect(
      discarded.done.messages.some(
        (message) => message.kind === 'confirm_card',
      ),
    ).toBe(false);
    const event = db
      .prepare(
        'SELECT confirmed_at, pending_draft_json FROM learning_events WHERE id=?',
      )
      .get(eventId) as {
      confirmed_at: string | null;
      pending_draft_json: string | null;
    };
    expect(event).toEqual({ confirmed_at: null, pending_draft_json: null });
    const cardRow = db
      .prepare(
        "SELECT structured_payload_json FROM companion_messages WHERE thread_id=? AND kind='confirm_card'",
      )
      .get(confirmThreadId) as { structured_payload_json: string };
    expect(
      JSON.parse(cardRow.structured_payload_json).confirmCard.superseded,
    ).toBe(true);
    expect(fsrsCounts()).toEqual({
      reviewItems: 0,
      reviewLogs: 0,
      confirmed: 0,
    });
    await confirm(
      confirmThreadId,
      { eventId, requestId: 'confirm-after-escape' },
      409,
    );
  });

  for (const phrase of [
    '我先讲一下我的理解：先更新数据库再删除缓存，避免旧值回填。',
    '我先讲讲我的理解',
    '书上直接讲了先写库再删缓存',
    '作者直接讲了这套机制',
  ]) {
    it(`grades a genuine answer instead of escaping: ${phrase}`, async () => {
      const detail = await createThread({ trackMode: 'coach_explain' });
      const threadId = detail.thread.id;
      await reachCoachChallenge(threadId);
      const hitsBefore = hits.length;
      const graded = await turn(threadId, {
        action: 'message',
        text: phrase,
      });
      const turnHits = hits.slice(hitsBefore);
      expect(turnHits.some((entry) => entry.input.escapeReveal === true)).toBe(
        false,
      );
      const gradeHit = turnHits.find((entry) =>
        entry.prompt.includes('# Companion grade v1'),
      );
      expect(gradeHit?.input.answerText).toBe(phrase);
      expect(gradeHit?.rawBody.tools).toBeUndefined();
      const draft = graded.done.pendingConfirmDraft;
      expect(draft).not.toBeNull();
      expect(draft).toMatchObject({
        answerMode: 'coach_guided',
        challenge: { kind: 'cluster', clusterId: 'c_low' },
      });
      expect(
        graded.done.messages.some((message) => message.kind === 'confirm_card'),
      ).toBe(true);
      expect(graded.frames.some((frame) => frame.type === 'jump_cards')).toBe(
        false,
      );
      const confirmed = await confirm(threadId, {
        eventId: draft!.eventId,
        requestId: `confirm-genuine-${randomUUID()}`,
      });
      expect(confirmed.confirmation.idempotentReplay).toBe(false);
      const event = db
        .prepare(
          'SELECT answer_mode, confirmed_at FROM learning_events WHERE id=?',
        )
        .get(draft!.eventId) as {
        answer_mode: string;
        confirmed_at: string | null;
      };
      expect(event.answer_mode).toBe('coach_guided');
      expect(event.confirmed_at).not.toBeNull();
      expect(fsrsCounts()).toMatchObject({ reviewItems: 2, reviewLogs: 2 });
    });
  }

  it('clears a temporary coach override when a zero-cluster chapter advances units or enters an orphan challenge', async () => {
    db.prepare(
      `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
       VALUES ('ch3','book',3,'第三章 孤立要点',1,9,10,'9','10','outline',1,?,'content',1,9,10)`,
    ).run(NOW);
    db.prepare(
      `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,pre_reading_map_json,total_clusters,usable_clusters,total_objects,prepared_at,updated_at)
       VALUES ('ch3','book','ready','full',NULL,0,0,3,?,?)`,
    ).run(NOW, NOW);
    db.prepare(
      `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
       VALUES ('u_ch3_1','book','ch3',0,?,?,9,9,10,?),
         ('u_ch3_2','book','ch3',1,?,?,10,10,10,?)`,
    ).run(
      JSON.stringify(anchor(9)),
      JSON.stringify(anchor(9)),
      NOW,
      JSON.stringify(anchor(10)),
      JSON.stringify(anchor(10)),
      NOW,
    );
    const insertObject = db.prepare(
      `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
       VALUES (?, 'book', 'ch3', ?, 'claim', ?, ?, 'candidate', ?, 0, 1, ?, ?)`,
    );
    const objects: Array<[string, number, string, number, number]> = [
      ['o_ch3_1', 0, '孤立要点一', 4, 9],
      ['o_ch3_2', 1, '孤立要点二', 4, 9],
      ['o_ch3_3', 2, '孤立要点三', 3, 10],
    ];
    for (const [id, seq, statement, importance, page] of objects)
      insertObject.run(
        id,
        seq,
        statement,
        JSON.stringify([anchor(page)]),
        importance,
        NOW,
        NOW,
      );

    const detail = await createThread({ chapterId: 'ch3' });
    const threadId = detail.thread.id;
    await turn(threadId, { action: 'select_stance', stanceKey: 'A' });
    expect(threadRow(threadId)).toMatchObject({
      cursor_phase: 'beat_predict',
      cursor_cluster_id: null,
    });

    const firstExplain = await turn(threadId, { action: 'temp_coach_explain' });
    expect(firstExplain.done.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: null,
      unitId: 'u_ch3_2',
      beatIndex: 2,
      beatTotal: 2,
      tempTrackOverride: null,
    });
    expect(threadRow(threadId).temp_track_override).toBeNull();

    const secondExplain = await turn(threadId, {
      action: 'temp_coach_explain',
    });
    expect(secondExplain.done.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: null,
      unitId: null,
      tempTrackOverride: null,
    });
    expect(threadRow(threadId).temp_track_override).toBeNull();
    expect(
      secondExplain.done.messages.some(
        (message) =>
          message.kind === 'challenge' &&
          message.structuredPayload?.challenge?.kind === 'orphan',
      ),
    ).toBe(true);
  });

  it('switches intensity via oral commands and trims light mode openings, beats, clusters and closing', async () => {
    db.prepare(
      `INSERT INTO knowledge_edges (id,book_id,layer,source_id,target_id,edge_type,evidence_anchor_json,created_at)
       VALUES ('e_low_core','book','l2','o_low1','o_core1','dependency',?,?)`,
    ).run(JSON.stringify(anchor(2)), NOW);
    const toggled = await createThread();
    const toggledId = toggled.thread.id;
    const hitsBefore = hits.length;
    const light = await turn(toggledId, {
      action: 'message',
      text: '今天累了',
    });
    expect(light.done.cursor.intensity).toBe('light');
    expect(light.done.messages.at(-1)!.content).toContain('轻度模式');
    expect(hits).toHaveLength(hitsBefore);
    const standard = await turn(toggledId, {
      action: 'message',
      text: '恢复标准模式',
    });
    expect(standard.done.cursor.intensity).toBe('standard');
    expect(standard.done.messages.at(-1)!.content).toContain('标准模式');
    expect(hits).toHaveLength(hitsBefore);
    const oralLight = await turn(toggledId, {
      action: 'message',
      text: '少考我点',
    });
    expect(oralLight.done.cursor.intensity).toBe('light');
    expect(hits).toHaveLength(hitsBefore);
    const exitLight = await turn(toggledId, {
      action: 'message',
      text: '退出轻度模式',
    });
    expect(exitLight.done.cursor.intensity).toBe('standard');

    const patchedLight = await patchThread(toggledId, { intensity: 'light' });
    expect(patchedLight.cursor.intensity).toBe('light');
    const patchedStandard = await patchThread(toggledId, {
      intensity: 'standard',
    });
    expect(patchedStandard.cursor.intensity).toBe('standard');

    const detail = await createThread({ intensity: 'light' });
    const threadId = detail.thread.id;
    const opening = detail.messages[0]!;
    const openingSentences = opening.content
      .split(/[。！？!?\n]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    expect(openingSentences.length).toBeLessThanOrEqual(3);
    expect(opening.content).toContain('轻度模式');
    expect(opening.structuredPayload?.stancePrompt).toBeUndefined();
    expect(opening.structuredPayload?.argumentTeasers).toBeUndefined();
    expect(opening.structuredPayload?.contradictionMap).toBeDefined();

    const hitsBeforeStart = hits.length;
    const started = await turn(threadId, { action: 'skip' });
    expect(started.done.cursor).toMatchObject({
      phase: 'beat_reading',
      clusterId: 'c_low',
      unitId: 'u1',
      intensity: 'light',
    });
    expect(started.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'reading_task',
    ]);
    expect(hits).toHaveLength(hitsBeforeStart);

    const finishLow = await turn(threadId, { action: 'read_done' });
    expect(finishLow.done.cursor).toMatchObject({
      phase: 'beat_reading',
      clusterId: 'c_core',
      unitId: 'u2',
      beatIndex: 1,
      beatTotal: 2,
      intensity: 'light',
    });
    expect(finishLow.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'debrief',
      'reading_task',
    ]);
    const lowDebriefHit = hits.at(-1)!;
    expect(lowDebriefHit.input).toMatchObject({
      intensity: 'light',
      trackMode: 'read_guided',
      cursorPhase: 'beat_debrief',
    });
    expect(
      (await getThread(threadId)).messages.some(
        (message) => message.kind === 'challenge',
      ),
    ).toBe(false);
    expect(fsrsCounts()).toEqual({
      reviewItems: 0,
      reviewLogs: 0,
      confirmed: 0,
    });

    const finishCoreBeat1 = await turn(threadId, { action: 'read_done' });
    expect(finishCoreBeat1.done.cursor).toMatchObject({
      phase: 'beat_reading',
      clusterId: 'c_core',
      unitId: 'u3',
      beatIndex: 2,
      beatTotal: 2,
    });
    const corePrereqHit = hits.at(-1)!;
    expect(corePrereqHit.input.cursorPhase).toBe('beat_debrief');
    expect(corePrereqHit.input.prerequisites).toEqual([
      expect.objectContaining({
        kind: 'l2',
        id: 'o_low1',
        state: 'unlearned',
        relation: 'dependency',
        marker: '[B1]',
      }),
    ]);
    const finishCore = await turn(threadId, { action: 'read_done' });
    expect(
      (hits.at(-1)!.input.prerequisites as Array<Record<string, unknown>>) ??
        [],
    ).toHaveLength(0);
    expect(finishCore.done.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: 'c_core',
    });
    expect(finishCore.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'debrief',
      'challenge',
    ]);
    const lightChallengeHit = hits
      .filter(
        (entry) =>
          entry.input.cursorPhase === 'cluster_challenge' &&
          entry.input.lightCoreChallenge === true,
      )
      .at(-1)!;
    expect(lightChallengeHit).toBeDefined();
    expect(
      finishCore.done.messages.find((message) => message.kind === 'challenge')!
        .content,
    ).toContain('轻复述');

    const graded = await turn(threadId, {
      action: 'message',
      text: '先写库再删缓存，删失败要重试。',
    });
    expect(graded.done.pendingConfirmDraft).not.toBeNull();
    const confirmed = await confirm(threadId, {
      eventId: graded.done.pendingConfirmDraft!.eventId,
      requestId: 'confirm-light-core',
    });
    expect(confirmed.detail.cursor.phase).toBe('chapter_closing');
    const afterConfirm = await getThread(threadId);
    expect(
      afterConfirm.messages.some(
        (message) =>
          message.role === 'assistant' &&
          message.kind === 'challenge' &&
          message.structuredPayload?.challenge?.kind === 'rescue',
      ),
    ).toBe(false);
    const closing = afterConfirm.messages
      .filter((message) => message.kind === 'closing')
      .at(-1)!;
    expect(closing.structuredPayload?.closingStage).toBe('if_then');
    const closingHit = hits
      .filter(
        (entry) =>
          entry.input.cursorPhase === 'chapter_closing' &&
          entry.input.closingStage === 'if_then',
      )
      .at(-1)!;
    expect(closingHit.input).toMatchObject({
      intensity: 'light',
      lightOptionalIfThen: true,
      skipCrossDomainStitch: true,
    });
    expect(objectStatuses()).toEqual([
      'o_ch2:candidate',
      'o_core1:judged',
      'o_core2:judged',
      'o_low1:candidate',
      'o_low2:candidate',
    ]);
    expect(fsrsCounts()).toMatchObject({ reviewItems: 2, reviewLogs: 2 });

    const skippedClosing = await turn(threadId, { action: 'skip' });
    expect(skippedClosing.done.cursor.phase).toBe('chapter_done');
    expect(skippedClosing.done.messages.map((message) => message.kind)).toEqual(
      ['coach_turn', 'transition'],
    );
    const transition = skippedClosing.done.messages.at(-1)!;
    expect(transition.structuredPayload?.chapterContinuation).toEqual({
      nextChapterId: 'ch2',
      nextChapterTitle: '第二章 记忆提取',
      isLastChapter: false,
    });
  });

  it('skips beat predictions and paces explanations per beat when light mode meets coach_explain', async () => {
    const detail = await createThread({
      trackMode: 'coach_explain',
      intensity: 'light',
    });
    const threadId = detail.thread.id;
    const started = await turn(threadId, { action: 'skip' });
    expect(started.done.cursor).toMatchObject({
      phase: 'beat_debrief',
      clusterId: 'c_low',
      unitId: 'u1',
      intensity: 'light',
      trackMode: 'coach_explain',
      tempTrackOverride: null,
    });
    expect(started.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'debrief',
    ]);
    expectJumpCardsVerified(
      started.done.messages.find((message) => message.kind === 'debrief')!
        .structuredPayload!.jumpCards!,
    );
    expect(hits.at(-1)!.input).toMatchObject({
      cursorPhase: 'beat_debrief',
      trackMode: 'coach_explain',
      intensity: 'light',
    });

    const nextCluster = await turn(threadId, { action: 'read_done' });
    expect(nextCluster.done.cursor).toMatchObject({
      phase: 'beat_debrief',
      clusterId: 'c_core',
      unitId: 'u2',
      beatIndex: 1,
      beatTotal: 2,
    });
    expect(nextCluster.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'debrief',
    ]);
    const nextBeat = await turn(threadId, { action: 'read_done' });
    expect(nextBeat.done.cursor).toMatchObject({
      phase: 'beat_debrief',
      clusterId: 'c_core',
      unitId: 'u3',
      beatIndex: 2,
      beatTotal: 2,
    });
    const toChallenge = await turn(threadId, { action: 'read_done' });
    expect(toChallenge.done.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: 'c_core',
    });
    expect(toChallenge.done.messages.map((message) => message.kind)).toEqual([
      'coach_turn',
      'challenge',
    ]);
    const threadMessages = (await getThread(threadId)).messages;
    expect(
      threadMessages.some(
        (message) =>
          message.kind === 'reading_task' || message.kind === 'prediction',
      ),
    ).toBe(false);
    const graded = await turn(threadId, {
      action: 'message',
      text: '先写库再删缓存，失败就重试。',
    });
    expect(graded.done.pendingConfirmDraft?.answerMode).toBe('coach_guided');
    const confirmed = await confirm(threadId, {
      eventId: graded.done.pendingConfirmDraft!.eventId,
      requestId: 'confirm-light-coach',
    });
    expect(confirmed.detail.cursor.phase).toBe('chapter_closing');
    const closing = (await getThread(threadId)).messages
      .filter((message) => message.kind === 'closing')
      .at(-1)!;
    expect(closing.structuredPayload?.closingStage).toBe('if_then');
  });

  it('rejects confirm with 409 when trackMode or intensity changes during the confirm await', async () => {
    // Drive to the chapter's core cluster so switching to light mid-confirm
    // keeps the pending draft (non-core clusters intentionally retract).
    const intensityThread = await createThread({
      trackMode: 'coach_explain',
    });
    await turn(intensityThread.thread.id, {
      action: 'select_stance',
      stanceKey: 'A',
    });
    await turn(intensityThread.thread.id, {
      action: 'message',
      text: '我猜并发读会把旧值回填回来',
    });
    const skipLow = await turn(intensityThread.thread.id, { action: 'skip' });
    expect(skipLow.done.cursor).toMatchObject({
      phase: 'beat_predict',
      clusterId: 'c_core',
    });
    await turn(intensityThread.thread.id, {
      action: 'message',
      text: '我猜第一段在讲先写库',
    });
    await turn(intensityThread.thread.id, {
      action: 'message',
      text: '我猜第二段在讲删缓存和重试',
    });
    const gradedOne = await turn(intensityThread.thread.id, {
      action: 'message',
      text: '先更新数据库再删除缓存。',
    });
    expect(gradedOne.done.cursor.phase).toBe('cluster_confirm');
    const eventOne = gradedOne.done.pendingConfirmDraft!.eventId;
    hold = {
      started: Promise.withResolvers<Record<string, unknown>>(),
      release: Promise.withResolvers<void>(),
    };
    const racedOne = confirm(intensityThread.thread.id, {
      eventId: eventOne,
      requestId: 'race-intensity',
    });
    await hold.started.promise;
    const patchedIntensity = await patchThread(intensityThread.thread.id, {
      intensity: 'light',
    });
    expect(patchedIntensity.cursor.intensity).toBe('light');
    hold.release.resolve();
    await expect(racedOne).rejects.toThrow(/got 409/);
    hold = null;
    expect(threadRow(intensityThread.thread.id)).toMatchObject({
      intensity: 'light',
      pending_confirm_event_id: eventOne,
    });
    expect(fsrsCounts()).toEqual({
      reviewItems: 0,
      reviewLogs: 0,
      confirmed: 0,
    });
    const retried = await confirm(intensityThread.thread.id, {
      eventId: eventOne,
      requestId: 'race-intensity-retry',
    });
    expect(retried.confirmation.idempotentReplay).toBe(false);
    expect(retried.detail.cursor.intensity).toBe('light');
    expect(fsrsCounts()).toMatchObject({ reviewItems: 2, reviewLogs: 2 });

    const trackThread = await createThread({ chapterId: 'ch2' });
    const gradedTwo = await reachGuidedClusterConfirm(trackThread.thread.id);
    const eventTwo = gradedTwo.pendingConfirmDraft!.eventId;
    hold = {
      started: Promise.withResolvers<Record<string, unknown>>(),
      release: Promise.withResolvers<void>(),
    };
    const racedTwo = confirm(trackThread.thread.id, {
      eventId: eventTwo,
      requestId: 'race-track',
    });
    await hold.started.promise;
    const patchedTrack = await patchThread(trackThread.thread.id, {
      trackMode: 'coach_explain',
    });
    expect(patchedTrack.cursor.trackMode).toBe('coach_explain');
    hold.release.resolve();
    await expect(racedTwo).rejects.toThrow(/got 409/);
    hold = null;
    expect(threadRow(trackThread.thread.id)).toMatchObject({
      track_mode: 'coach_explain',
      pending_confirm_event_id: eventTwo,
    });
    const retriedTrack = await confirm(trackThread.thread.id, {
      eventId: eventTwo,
      requestId: 'race-track-retry',
    });
    expect(retriedTrack.confirmation.idempotentReplay).toBe(false);
    expect(threadRow(trackThread.thread.id)).toMatchObject({
      track_mode: 'coach_explain',
    });
    expect(retriedTrack.detail.cursor.phase).toBe('chapter_closing');
    expect((await getThread(trackThread.thread.id)).messages.at(-1)!.kind).toBe(
      'closing',
    );
  });

  it('blocks outbound content when unauthorized and enforces tool_call = 0 without dirty writes', async () => {
    const detail = await createThread({ trackMode: 'coach_explain' });
    const threadId = detail.thread.id;
    db.prepare(
      "UPDATE books SET allow_outbound_content=0 WHERE id='book'",
    ).run();
    const denied = await streamTurn(threadId, {
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(denied.status).toBe(403);
    expect(denied.json).toMatchObject({
      error: { code: 'FORBIDDEN', reason: 'book_not_authorized' },
    });
    expect(hits).toHaveLength(0);
    expect((await getThread(threadId)).messages).toHaveLength(1);
    expect(threadRow(threadId).cursor_phase).toBe('chapter_opening');

    db.prepare(
      "UPDATE books SET allow_outbound_content=1 WHERE id='book'",
    ).run();
    toolCallNext = true;
    const toolTurn = await streamTurn(threadId, {
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(toolTurn.status).toBe(200);
    const terminal = toolTurn.frames.at(-1);
    expect(terminal?.type).toBe('error');
    if (terminal?.data.type === 'error')
      expect(terminal.data.error.error.code).toBe('MODEL_UNAVAILABLE');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.rawBody.tools).toBeUndefined();
    expect((await getThread(threadId)).messages).toHaveLength(1);
    expect(threadRow(threadId).cursor_phase).toBe('chapter_opening');

    const retry = await turn(threadId, {
      action: 'select_stance',
      stanceKey: 'A',
    });
    expect(retry.done.cursor.phase).toBe('beat_predict');
  });

  it('clears pending drafts and advances past non-core challenges when switching to light mid-challenge via oral command or header PATCH', async () => {
    const oralThread = (await createThread()).thread.id;
    await turn(oralThread, { action: 'select_stance', stanceKey: 'A' });
    await turn(oralThread, { action: 'message', text: '我猜先删缓存会出问题' });
    const atLowChallenge = await turn(oralThread, { action: 'read_done' });
    expect(atLowChallenge.done.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: 'c_low',
    });
    const oralLight = await turn(oralThread, {
      action: 'message',
      text: '今天累了，切到轻度模式',
    });
    expect(oralLight.done.cursor).toMatchObject({
      intensity: 'light',
      phase: 'beat_reading',
      clusterId: 'c_core',
      unitId: 'u2',
      beatIndex: 1,
    });
    expect(
      oralLight.done.messages.some(
        (message) => message.kind === 'reading_task',
      ),
    ).toBe(true);
    expect(
      (await getThread(oralThread)).messages.filter(
        (message) =>
          message.kind === 'challenge' &&
          message.structuredPayload?.challenge?.clusterId === 'c_low',
      ),
    ).toHaveLength(1);

    const patchThreadId = (await createThread()).thread.id;
    await turn(patchThreadId, { action: 'select_stance', stanceKey: 'A' });
    await turn(patchThreadId, {
      action: 'message',
      text: '我猜先删缓存会出问题',
    });
    await turn(patchThreadId, { action: 'read_done' });
    const confirmTurn = await turn(patchThreadId, {
      action: 'message',
      text: '先删缓存确实会被并发读回填旧值',
    });
    expect(confirmTurn.done.cursor.phase).toBe('cluster_confirm');
    expect(confirmTurn.done.pendingConfirmDraft).not.toBeNull();
    const pendingEventId = confirmTurn.done.pendingConfirmDraft!.eventId;
    const patched = await patchThread(patchThreadId, { intensity: 'light' });
    expect(patched.cursor).toMatchObject({
      intensity: 'light',
      phase: 'beat_reading',
      clusterId: 'c_core',
      unitId: 'u2',
    });
    expect(patched.pendingConfirmDraft).toBeNull();
    const lastMessage = patched.messages.at(-1)!;
    expect(lastMessage.kind).toBe('reading_task');
    const pendingEvent = db
      .prepare('SELECT pending_draft_json FROM learning_events WHERE id=?')
      .get(pendingEventId) as { pending_draft_json: string | null };
    expect(pendingEvent.pending_draft_json).toBeNull();
    const oldConfirmCard = patched.messages.find(
      (message) =>
        message.kind === 'confirm_card' &&
        message.structuredPayload?.confirmCard?.eventId === pendingEventId,
    );
    expect(oldConfirmCard?.structuredPayload?.confirmCard?.superseded).toBe(
      true,
    );
    expect(fsrsCounts()).toMatchObject({ reviewItems: 0, reviewLogs: 0 });
  });

  it('advances durable coach_explain light mode to beat_debrief with verified jump cards instead of reading_task', async () => {
    const challengeThreadId = (
      await createThread({ trackMode: 'coach_explain' })
    ).thread.id;
    await reachCoachChallenge(challengeThreadId);
    expect(threadRow(challengeThreadId).cursor_phase).toBe('cluster_challenge');
    const challengePatched = await patchThread(challengeThreadId, {
      intensity: 'light',
    });
    expect(challengePatched.cursor).toMatchObject({
      intensity: 'light',
      phase: 'beat_debrief',
      clusterId: 'c_core',
      unitId: 'u2',
      beatIndex: 1,
      beatTotal: 2,
      trackMode: 'coach_explain',
      tempTrackOverride: null,
    });
    expect(challengePatched.cursor.phase).not.toBe('beat_reading');
    expect(threadRow(challengeThreadId)).toMatchObject({
      track_mode: 'coach_explain',
      temp_track_override: null,
      cursor_phase: 'beat_debrief',
      intensity: 'light',
    });
    const challengeLast = challengePatched.messages.at(-1)!;
    expect(challengeLast.kind).toBe('debrief');
    expect(
      challengePatched.messages.some(
        (message) => message.kind === 'reading_task',
      ),
    ).toBe(false);
    expectJumpCardsVerified(challengeLast.structuredPayload?.jumpCards ?? []);
    expect(fsrsCounts()).toEqual({
      reviewItems: 0,
      reviewLogs: 0,
      confirmed: 0,
    });

    const confirmThreadId = (await createThread({ trackMode: 'coach_explain' }))
      .thread.id;
    await reachCoachChallenge(confirmThreadId);
    const graded = await turn(confirmThreadId, {
      action: 'message',
      text: '先更新数据库再删除缓存，失败就重试。',
    });
    expect(graded.done.cursor.phase).toBe('cluster_confirm');
    const pendingEventId = graded.done.pendingConfirmDraft!.eventId;
    const patched = await patchThread(confirmThreadId, {
      intensity: 'light',
    });
    expect(patched.cursor).toMatchObject({
      intensity: 'light',
      phase: 'beat_debrief',
      clusterId: 'c_core',
      unitId: 'u2',
      trackMode: 'coach_explain',
      tempTrackOverride: null,
    });
    expect(patched.pendingConfirmDraft).toBeNull();
    const pendingEvent = db
      .prepare('SELECT pending_draft_json FROM learning_events WHERE id=?')
      .get(pendingEventId) as { pending_draft_json: string | null };
    expect(pendingEvent.pending_draft_json).toBeNull();
    const oldConfirmCard = patched.messages.find(
      (message) =>
        message.kind === 'confirm_card' &&
        message.structuredPayload?.confirmCard?.eventId === pendingEventId,
    );
    expect(oldConfirmCard?.structuredPayload?.confirmCard?.superseded).toBe(
      true,
    );
    const lastMessage = patched.messages.at(-1)!;
    expect(lastMessage.kind).toBe('debrief');
    expect(lastMessage.kind).not.toBe('reading_task');
    expect(
      patched.messages.some((message) => message.kind === 'reading_task'),
    ).toBe(false);
    expectJumpCardsVerified(lastMessage.structuredPayload?.jumpCards ?? []);
    expect(fsrsCounts()).toEqual({
      reviewItems: 0,
      reviewLogs: 0,
      confirmed: 0,
    });
  });
});
