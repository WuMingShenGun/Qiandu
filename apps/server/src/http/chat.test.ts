import { createServer, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createManualClock,
  SOFT_DELETE_RETENTION_MS,
  type ChatThreadRecord,
  type ChatMessageRecord,
  type HttpProtocol,
  type ModelInvokeResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { holdRequest } from '../../test/controlled-io.ts';
import { LATEST_SCHEMA_VERSION } from '../db/migrations.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const servers: QianduServer[] = [];
const upstreams: Server[] = [];
const roots: string[] = [];
const headers = { 'content-type': 'application/json' };
const clock = createManualClock('2026-12-14T12:00:00.000Z');
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const server of upstreams.splice(0))
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

async function startServer(maxRetries: number, serverClock = clock) {
  const root = mkdtempSync(join(tmpdir(), 'reflective-http-'));
  roots.push(root);
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(root, 'data'),
    webDistDir: join(root, 'web'),
    authMode: 'none',
    clock: serverClock,
    gateway: { maxRetries, defaultTaskTypeLimit: 10 },
    acp: { idleSweepIntervalMs: 0 },
  });
  servers.push(server);
  let { url } = await server.start();
  async function reopen() {
    await server.stop();
    url = (await server.start()).url;
    return server.getDatabase()!.db;
  }
  const db = server.getDatabase()!.db;
  async function request(
    path: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
  ) {
    return fetch(`${url}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  return { server, root, url, db, request, reopen };
}

async function fixture(maxRetries = 0, serverClock = clock) {
  const context = await startServer(maxRetries, serverClock);
  const { db, request } = context;
  const now = serverClock.toIsoString();
  db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at)
    VALUES ('book','hash','合成体悟书','fixture.pdf',1,'books/fixture.pdf','reflective','literature',1,2,'readable',?,?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
    VALUES ('chapter','book',0,'第一章',1,1,2,'1','2','outline',1,?)`,
  ).run(now);
  const quote = '原来句子。';
  db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,height,extracted_at)
    VALUES ('book',1,'ocr','1',?,?,0,?,850,?)`,
  ).run(
    quote,
    JSON.stringify([
      {
        index: 0,
        text: quote,
        startOffset: 0,
        endOffset: quote.length,
        yTop: 30,
        yBottom: 80,
        fontSize: 12,
        lineCount: 1,
      },
    ]),
    quote.length,
    now,
  );
  expect(
    (
      await request(
        '/v1/books/book/progress',
        { currentPhysicalPage: 1 },
        'PUT',
      )
    ).status,
  ).toBe(200);
  async function open() {
    const response = await request('/v1/books/book/reflective/dialogue', {
      chapterId: 'chapter',
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { thread: ChatThreadRecord }).thread;
  }
  const thread = await open();
  return { ...context, open, thread };
}

async function acpFixture() {
  const context = await fixture();
  const { request, root, db } = context;
  const promptLog = join(root, 'prompt.log');
  const cancelLog = join(root, 'cancel.log');
  expect(
    (
      await request('/v1/acp/providers', {
        id: 'mock',
        driver: 'agy',
        displayName: 'Local mock',
        command: process.execPath,
        args: [join(import.meta.dirname, '../../test/mock-acp-cli.mjs'), 'acp'],
        envRaw: `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_PROMPT_LOG="${promptLog}"\nMOCK_ACP_CANCEL_LOG="${cancelLog}"`,
      })
    ).status,
  ).toBe(201);
  const tested = await request('/v1/acp/providers/mock/test', {});
  expect(((await tested.json()) as { ok: boolean }).ok).toBe(true);
  const refreshed = await request('/v1/acp/providers/mock/refresh-models', {});
  expect(refreshed.status).toBe(200);
  const models = (
    (await refreshed.json()) as { syncedCatalogModels: Array<{ id: string }> }
  ).syncedCatalogModels;
  expect(models.length).toBeGreaterThan(0);
  for (const model of models)
    expect(
      (
        await request(
          `/v1/models/${encodeURIComponent(model.id)}/confirm-capabilities`,
          { enable: true },
        )
      ).status,
    ).toBe(200);
  const model = 'mock/gemini-2.5-pro';
  const logLines = (path: string) =>
    existsSync(path)
      ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean)
      : [];
  const prompts = () => logLines(promptLog);
  const cancels = () => logLines(cancelLog);
  async function waitPrompts(count: number) {
    await expect.poll(() => prompts().length, { timeout: 4000 }).toBe(count);
  }
  const basePrompts = prompts().length;
  expect(basePrompts).toBeGreaterThan(0);
  expect(
    db
      .prepare(
        "SELECT auth_status FROM acp_provider_configs WHERE provider_id='mock'",
      )
      .get()?.auth_status,
  ).toBe('logged_in');
  return { ...context, model, prompts, cancels, waitPrompts, basePrompts };
}

function frames(raw: string): Array<{
  type: string;
  requestId?: string;
  message?: ChatMessageRecord;
  text?: string;
  queries?: string[];
  reason?: string;
  error?: unknown;
}> {
  return raw
    .split('\n\n')
    .filter((block) => block.includes('data: '))
    .map((block) => JSON.parse(block.slice(block.indexOf('data: ') + 6)));
}

describe('reflective HTTP boundary regressions', () => {
  it('rejects invalid reasoning and missing threads before SSE or persistence', async () => {
    const { request, thread, db } = await fixture();
    for (const reasoningLevel of [undefined, 'minimal', 'xhigh']) {
      const missing = await request('/v1/chat/threads/missing/messages', {
        requestId: 'missing',
        content: 'hello',
        reasoningLevel,
      });
      expect(missing.status).toBe(404);
    }
    const bad = await request(`/v1/chat/threads/${thread.id}/messages`, {
      requestId: 'bad',
      content: 'hello',
      reasoningLevel: ['low'],
    });
    expect([
      bad.status,
      db.prepare("SELECT * FROM chat_messages WHERE role='user'").all().length,
    ]).toEqual([400, 0]);
  });
  it('rejects raw types, duplicate fields, invalid paths, query ambiguity and pre-stream failures without writing', async () => {
    const { url, db, request, thread } = await fixture();
    const path = `/v1/chat/threads/${thread.id}`;
    const badCreates = [
      { kind: ['reflective_dialogue'], bookId: 'book' },
      { kind: 'reflective_dialogue', bookId: '' },
      { kind: 'reflective_dialogue', chapterId: '' },
      { kind: 'free_chat', scope: ['book'] },
      { kind: 'free_chat', scope: 'book' },
      { kind: 'free_chat', bookId: 3 },
      { kind: 'free_chat', title: [] },
      { kind: 'free_chat', bookId: 'book', chapterId: 'unknown' },
    ];
    const threadCount = db
      .prepare('SELECT count(*) AS count FROM chat_threads')
      .get()?.count;
    for (const body of badCreates) {
      const response = await request('/v1/chat/threads', body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: 'VALIDATION_ERROR' },
      });
    }
    for (const query of [
      'bookId=',
      'bookId=book&bookId=book',
      'bookId=%00',
      'other=book',
    ])
      expect((await request(`/v1/chat/threads?${query}`)).status).toBe(400);
    for (const query of [
      'chapterId=',
      'chapterId=chapter',
      'chapterId=chapter&chapterId=chapter',
    ])
      expect(
        (await request(`/v1/books/book/reflective/dialogue?${query}`, {}))
          .status,
      ).toBe(400);
    for (const body of [
      { chapterId: ['chapter'] },
      { chapterId: '' },
      { chapterId: '/' },
      { chapterId: null },
    ])
      expect(
        (await request('/v1/books/book/reflective/dialogue', body)).status,
      ).toBe(400);
    const messageCount = db
      .prepare('SELECT count(*) AS count FROM chat_messages')
      .get()?.count;
    for (const [target, body, status] of [
      [
        '/v1/chat/threads/missing/messages',
        { requestId: 'a', content: 'hello' },
        404,
      ],
      [
        '/v1/chat/threads/%2F/messages',
        { requestId: 'a', content: 'hello' },
        400,
      ],
      [
        '/v1/chat/threads/%00/messages',
        { requestId: 'a', content: 'hello' },
        400,
      ],
      [
        '/v1/chat/threads/%E0%A4%A/messages',
        { requestId: 'a', content: 'hello' },
        400,
      ],
      [
        `${path}/messages`,
        { requestId: 'a'.repeat(201), content: 'hello' },
        400,
      ],
      [`${path}/messages`, { requestId: ['a'], content: 'hello' }, 400],
      [
        `${path}/messages`,
        { requestId: 'a', content: 'hello', reasoningLevel: ['low'] },
        400,
      ],
      [
        `${path}/messages`,
        { requestId: 'a', content: 'hello', reasoningLevel: 'bogus' },
        400,
      ],
      [
        `${path}/messages`,
        { requestId: 'a', content: 'hello', model: [] },
        400,
      ],
      [
        `${path}/messages`,
        { requestId: 'a', content: 'hello', providerId: '' },
        400,
      ],
      [`${path}/messages`, { requestId: 'a', content: ' ' }, 400],
      [`${path}/cancel`, { requestId: ' '.repeat(2) }, 400],
      [`${path}/cancel`, { requestId: 'a'.repeat(201) }, 400],
      [`${path}/save-insight`, { messageId: [] }, 400],
    ] as const) {
      const response = await request(target, body);
      expect(response.status, `${target} ${JSON.stringify(body)}`).toBe(status);
      expect(response.headers.get('content-type')).toContain(
        'application/json',
      );
      expect(await response.json()).toMatchObject({
        error: { code: status === 404 ? 'NOT_FOUND' : 'VALIDATION_ERROR' },
      });
    }
    for (const body of [
      '{"kind":"free_chat","kind":"reflective_dialogue"}',
      '{"k\\u0069nd":"free_chat","kind":"free_chat"}',
    ])
      expect(
        (
          await fetch(`${url}/v1/chat/threads`, {
            method: 'POST',
            headers,
            body,
          })
        ).status,
      ).toBe(400);
    expect(
      (
        await fetch(`${url}${path}/messages`, {
          method: 'POST',
          headers,
          body: '{"requestId":"a","requestId":"b","content":"hello"}',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${url}${path}/messages`, {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: '{}',
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await request(`${path}/messages`, {
          requestId: 'oversized',
          content: 'x'.repeat(70000),
        })
      ).status,
    ).toBe(413);
    expect(
      db.prepare('SELECT count(*) AS count FROM chat_threads').get()?.count,
    ).toBe(threadCount);
    expect(
      db.prepare('SELECT count(*) AS count FROM chat_messages').get()?.count,
    ).toBe(messageCount);
    db.exec('UPDATE runtime_settings SET ai_enabled=0 WHERE id=1');
    expect(
      (
        await request(`${path}/messages`, {
          requestId: 'off',
          content: 'hello',
        })
      ).status,
    ).toBe(503);
    db.exec(
      'UPDATE runtime_settings SET ai_enabled=1 WHERE id=1; UPDATE books SET allow_outbound_content=0',
    );
    expect(
      (
        await request(`${path}/messages`, {
          requestId: 'denied',
          content: 'hello',
        })
      ).status,
    ).toBe(403);
    expect(
      db.prepare('SELECT count(*) AS count FROM chat_messages').get()?.count,
    ).toBe(messageCount);
    const library = await request('/v1/chat/threads', { kind: 'free_chat' });
    const libraryId = ((await library.json()) as { thread: { id: string } })
      .thread.id;
    expect(
      (
        await request(`/v1/chat/threads/${libraryId}/messages`, {
          requestId: 'free-chat-without-model',
          content: 'hello',
        })
      ).status,
    ).toBe(503);
    expect(
      db
        .prepare('SELECT 1 FROM chat_messages WHERE thread_id=?')
        .get(libraryId),
    ).toBeUndefined();
  });

  it('hides soft-deleted parent threads on every route and restores their complete history', async () => {
    const { request, db, thread } = await fixture();
    const libraryResponse = await request('/v1/chat/threads', {
      kind: 'free_chat',
    });
    const library = (
      (await libraryResponse.json()) as { thread: ChatThreadRecord }
    ).thread;
    const path = `/v1/chat/threads/${thread.id}`;
    db.prepare(
      `INSERT INTO chat_messages (id,thread_id,role,content,citations_json,jump_cards_json,web_sources_json,created_at) VALUES ('reader',?,'user','我的体悟','[]','[]','[]',?)`,
    ).run(thread.id, clock.toIsoString());
    const history = await (await request(path)).json();
    expect((await request('/v1/books/book', undefined, 'DELETE')).status).toBe(
      200,
    );
    expect(
      db.prepare("SELECT deleted_at FROM books WHERE id='book'").get()
        ?.deleted_at,
    ).toBeTruthy();
    expect(
      (
        (await (await request('/v1/chat/threads')).json()) as {
          threads: ChatThreadRecord[];
        }
      ).threads.map((item) => item.id),
    ).toEqual([library.id]);
    expect(
      (
        (await (await request('/v1/chat/threads?bookId=book')).json()) as {
          threads: ChatThreadRecord[];
        }
      ).threads,
    ).toEqual([]);
    for (const [target, body, method] of [
      [path, undefined, 'GET'],
      [path, undefined, 'DELETE'],
      [`${path}/messages`, { requestId: 'deleted', content: 'hello' }, 'POST'],
      [`${path}/cancel`, {}, 'POST'],
      [`${path}/save-insight`, { messageId: 'reader' }, 'POST'],
      ['/v1/books/book/reflective/dialogue', {}, 'POST'],
    ] as const) {
      const response = await request(target, body, method);
      expect(response.status, target).toBe(404);
      expect(await response.json()).toMatchObject({
        error: { code: 'NOT_FOUND' },
      });
    }
    expect(db.prepare('SELECT * FROM chat_threads').all()).toHaveLength(2);
    expect(db.prepare('SELECT * FROM chat_messages').all()).toHaveLength(2);
    expect((await request(`/v1/chat/threads/${library.id}`)).status).toBe(200);
    expect((await request('/v1/books/book/restore', {})).status).toBe(200);
    expect(await (await request(path)).json()).toEqual(history);
    expect(
      (
        (await (await request('/v1/chat/threads?bookId=book')).json()) as {
          threads: ChatThreadRecord[];
        }
      ).threads,
    ).toHaveLength(1);
  });

  it('rejects book-external pages without progress mutation and saves genuine chapter fallback', async () => {
    const { db, request, thread, open } = await fixture();
    const prior = db.prepare('SELECT * FROM reading_progress').all();
    const outside = await request(
      '/v1/books/book/progress',
      {
        currentPhysicalPage: 2,
        scrollRatio: 0.9,
        visiblePageRanges: [
          { physicalPage: 2, topRatio: 0.9, bottomRatio: 1 },
          { physicalPage: 3, topRatio: 0, bottomRatio: 0.25 },
        ],
      },
      'PUT',
    );
    expect(outside.status).toBe(422);
    expect(db.prepare('SELECT * FROM reading_progress').all()).toEqual(prior);
    for (const currentPhysicalPage of [0, 777, 2.5, '2', [2]]) {
      const response = await request(
        '/v1/books/book/progress',
        { currentPhysicalPage },
        'PUT',
      );
      expect([400, 422]).toContain(response.status);
      expect(await response.json()).toMatchObject({
        error: { code: 'VALIDATION_ERROR' },
      });
      expect(db.prepare('SELECT * FROM reading_progress').all()).toEqual(prior);
    }
    db.exec('UPDATE books SET page_count=0');
    expect(
      (
        await request(
          '/v1/books/book/progress',
          { currentPhysicalPage: 777 },
          'PUT',
        )
      ).status,
    ).toBe(422);
    expect(db.prepare('SELECT * FROM reading_progress').all()).toEqual(prior);
    db.exec('UPDATE books SET page_count=2');
    db.prepare(
      `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,extracted_at) VALUES ('book',2,'native','2','','[]',?)`,
    ).run(clock.toIsoString());
    expect(
      (
        await request(
          '/v1/books/book/progress',
          { currentPhysicalPage: 2 },
          'PUT',
        )
      ).status,
    ).toBe(200);
    const blank = await open();
    expect(blank.openingTrace).toMatchObject({
      source: 'pause_point',
      chapterId: 'chapter',
      physicalPage: 2,
      quote: '',
      anchorKind: 'chapter',
    });
    expect(blank.id).not.toBe(thread.id);
    db.prepare(
      `INSERT INTO chat_messages (id,thread_id,role,content,citations_json,jump_cards_json,web_sources_json,created_at) VALUES ('blank-reader',?,'user','无字页感受','[]','[]','[]',?)`,
    ).run(blank.id, clock.toIsoString());
    const saved = await request(`/v1/chat/threads/${blank.id}/save-insight`, {
      messageId: 'blank-reader',
    });
    expect(saved.status).toBe(201);
    expect(await saved.json()).toMatchObject({
      note: { anchor: { kind: 'chapter', chapterId: 'chapter' } },
    });
  });

  it('preserves the opening OCR quote through relocation and returns 422 for replacement or removed layers', async () => {
    const { db, request, thread } = await fixture();
    expect(thread.openingTrace?.quote).toBe('原来句子。');
    db.prepare(
      `INSERT INTO chat_messages (id,thread_id,role,content,citations_json,jump_cards_json,web_sources_json,created_at) VALUES ('reader',?,'user','我的体悟','[]','[]','[]',?)`,
    ).run(thread.id, clock.toIsoString());
    const save = () =>
      request(`/v1/chat/threads/${thread.id}/save-insight`, {
        messageId: 'reader',
      });
    const normal = await save();
    expect(normal.status).toBe(201);
    expect(await normal.json()).toMatchObject({
      note: {
        anchor: {
          kind: 'quote',
          quote: '原来句子。',
          startOffset: 0,
          endOffset: 5,
        },
      },
    });
    db.exec("UPDATE book_pages SET canonical_text='替换句子。'");
    const replaced = await save();
    expect(replaced.status).toBe(422);
    expect(await replaced.json()).toMatchObject({
      error: { code: 'ANCHOR_RELOCATE_FAILED' },
    });
    expect(db.prepare('SELECT quote FROM notes').all()).toEqual([
      { quote: '原来句子。' },
    ]);
    db.exec("UPDATE book_pages SET canonical_text='新前言。原来句子。'");
    const relocated = await save();
    expect(relocated.status).toBe(201);
    expect(await relocated.json()).toMatchObject({
      note: { anchor: { quote: '原来句子。', startOffset: 4, endOffset: 9 } },
    });
    db.exec('DELETE FROM book_pages');
    const missing = await save();
    expect(missing.status).toBe(422);
    expect(await missing.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR' },
    });
    expect(db.prepare('SELECT * FROM notes').all()).toHaveLength(2);
    db.exec(
      `CREATE TEMP TRIGGER fail_save BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT,'unknown failure'); END`,
    );
    db.exec(`UPDATE chat_threads SET opening_trace_json=NULL`);
    expect((await save()).status).toBe(500);
  });

  async function registerLoopback(
    request: Awaited<ReturnType<typeof startServer>>['request'],
    respond: (response: ServerResponse, content: string) => void,
    protocol: HttpProtocol = 'openai-chat',
    fallback = false,
  ) {
    const payloads: Array<{
      messages: Array<{ role: string; content: string }>;
    }> = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      payloads.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.setHeader('content-type', 'text/event-stream');
      respond(res, payloads.at(-1)!.messages?.at(-1)?.content ?? '');
    });
    upstreams.push(upstream);
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    for (const providerId of fallback ? ['local', 'backup'] : ['local']) {
      expect(
        (
          await request('/v1/providers', {
            id: providerId,
            allowFallback: fallback,
            displayName: 'Loopback',
            defaultProtocol: protocol,
            baseUrl,
            apiKey: 'local-test-key-high-entropy-123456789',
          })
        ).status,
      ).toBe(201);
      const created = await request('/v1/models', {
        providerId,
        modelId: 'local-model',
        contextWindow: 32000,
        maxOutput: 4096,
        reasoningLevels: ['low'],
      });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({
        model: { reasoningLevels: ['low'], enabled: true },
      });
    }
    return payloads;
  }

  async function loopback(
    respond: (response: ServerResponse, content: string) => void,
    protocol: HttpProtocol = 'openai-chat',
    fallback = false,
    serverClock = clock,
  ) {
    const context = await fixture(1, serverClock);
    const payloads = await registerLoopback(
      context.request,
      respond,
      protocol,
      fallback,
    );
    return {
      ...context,
      payloads,
      path: `/v1/chat/threads/${context.thread.id}`,
    };
  }

  const textFrame = `data: ${JSON.stringify({ choices: [{ delta: { content: '听见了。' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`;
  const doneFrame = 'data: [DONE]\n\n';

  function independentRequest(
    input: { requestId: string; model: string },
    messages: Array<{ role: string; content: string }>,
    bookId?: string,
  ) {
    return {
      requestId: input.requestId,
      model: input.model,
      taskType: 'chat',
      messages,
      ...(bookId ? { bookId } : {}),
    };
  }

  async function freeThread(
    request: Awaited<ReturnType<typeof fixture>>['request'],
    bookId?: string,
  ) {
    const response = await request('/v1/chat/threads', {
      kind: 'free_chat',
      bookId,
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { thread: ChatThreadRecord }).thread;
  }

  function useLegacyGateway(context: Awaited<ReturnType<typeof loopback>>) {
    const gateway = context.server.getGatewayService()!;
    const invoke = gateway.invoke;
    vi.spyOn(gateway, 'assertRequestAvailable').mockImplementation(() => {});
    vi.spyOn(gateway, 'invoke').mockImplementation(async (input, options) => {
      const response = await invoke(input, { ...options, ephemeral: false });
      context.db
        .prepare(
          `UPDATE gateway_idempotency SET response_json=json_remove(response_json,'$.cacheOrigin') WHERE request_id=?`,
        )
        .run(input.requestId);
      return response;
    });
  }

  async function legacyGateway(serverClock = clock) {
    let held: ServerResponse | undefined;
    const context = await loopback(
      (res, content) => {
        expect(context.server.getDatabase()!.db.isTransaction).toBe(false);
        res.write(textFrame);
        if (content === '撤权 原来' && !held) held = res;
        else if (content === '撤权 原来') res.end(doneFrame);
        else
          res.end(textFrame.replace('听见了。', '原来句子。 [B1]') + doneFrame);
      },
      'openai-chat',
      false,
      serverClock,
    );
    useLegacyGateway(context);
    return {
      ...context,
      finish: () =>
        held!.end(
          textFrame.replace('听见了。', '原来句子。 revoked') + doneFrame,
        ),
    };
  }

  it.each([
    ['reflective', 'retry'],
    ['reflective', 'in-flight'],
    ['free', 'retry'],
    ['free', 'in-flight'],
  ])(
    'preserves a shared legacy %s result after %s and upgrade',
    async (kind, flow) => {
      const hold = holdRequest<ServerResponse, string>();
      const serverClock = createManualClock(clock.toIsoString());
      const context = await loopback(
        (response) => {
          if (flow === 'retry' && context.payloads.length === 1)
            response.writeHead(400).end();
          else {
            response.write(
              textFrame.replace(
                '听见了。',
                `Answer ${context.payloads.length}`,
              ),
            );
            if (flow === 'in-flight' && context.payloads.length === 2)
              void hold.handle(response).then((body) => response.end(body));
            else response.end(doneFrame);
          }
        },
        'openai-chat',
        false,
        serverClock,
      );
      const { request, server, db, reopen, payloads, open } = context;
      useLegacyGateway(context);
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(
        LATEST_SCHEMA_VERSION,
      );
      const thread =
        kind === 'reflective'
          ? context.thread
          : await freeThread(request, 'book');
      const path = `/v1/chat/threads/${thread.id}`;
      const input = {
        requestId: 'shared',
        model: 'local-model',
        content: 'No evidence available',
      };
      serverClock.advanceBy(100);
      if (flow === 'retry') {
        expect((await request(`${path}/messages`, input)).status).toBe(503);
        expect(
          db
            .prepare('SELECT role FROM chat_messages WHERE request_id=?')
            .get(input.requestId),
        ).toEqual({ role: 'user' });
      } else {
        const seed =
          kind === 'reflective'
            ? await open()
            : await freeThread(request, 'book');
        expect(
          await (
            await request(`/v1/chat/threads/${seed.id}/messages`, {
              ...input,
              requestId: 'seed',
            })
          ).text(),
        ).toContain('event: done');
      }
      expect(payloads).toHaveLength(1);
      const external = independentRequest(
        input,
        payloads[0]!.messages,
        kind === 'reflective' ? 'book' : undefined,
      );
      expect(external.messages[0]!.role).toBe('system');
      serverClock.advanceBy(100);
      const active = request('/v1/models/invoke', external);
      let chat: Promise<Response>;
      if (flow === 'in-flight') {
        await hold.started;
        serverClock.advanceBy(100);
        chat = request(`${path}/messages`, input);
        await vi.waitFor(() =>
          expect(
            db
              .prepare('SELECT role FROM chat_messages WHERE request_id=?')
              .get(input.requestId),
          ).toEqual({ role: 'user' }),
        );
        serverClock.advanceBy(100);
        hold.release(doneFrame);
      } else {
        expect((await active).status).toBe(200);
        serverClock.advanceBy(100);
        chat = request(`${path}/messages`, input);
      }
      const original = (await (await active).json()) as ModelInvokeResponse;
      expect(original).toMatchObject({
        idempotentReplay: false,
        text: 'Answer 2',
      });
      const answer = frames(await (await chat).text()).at(-1);
      expect(answer).toMatchObject({
        type: 'done',
        message: { content: original.text },
      });
      expect(payloads).toHaveLength(2);
      expect(payloads[1]!.messages).toEqual(external.messages);
      if (kind === 'reflective')
        db.prepare(
          `UPDATE chat_messages SET model_meta_json=json_remove(model_meta_json,'$.replyTo','$.requestOptions') WHERE thread_id=? AND model_meta_json IS NOT NULL`,
        ).run(thread.id);
      const messages = db
        .prepare(
          'SELECT role,content,model_meta_json FROM chat_messages WHERE thread_id=? ORDER BY rowid',
        )
        .all(thread.id);
      expect(messages.at(-2)).toMatchObject({
        role: 'user',
        content: input.content,
      });
      expect(messages.at(-1)).toMatchObject({
        role: 'assistant',
        content: original.text,
      });
      const cached = db
        .prepare('SELECT * FROM gateway_idempotency WHERE request_id=?')
        .get(input.requestId)!;
      const stored = JSON.parse(String(cached.response_json));
      expect(stored).toEqual(original);
      expect(original).not.toHaveProperty('cacheOrigin');
      const meta = JSON.parse(String(messages.at(-1)!.model_meta_json));
      expect(meta).toMatchObject({
        execution: stored.execution,
        usage: stored.usage,
      });
      expect(meta.replyTo).toBe(
        kind === 'reflective' ? undefined : input.requestId,
      );
      const usage = db
        .prepare('SELECT * FROM model_usage_logs ORDER BY rowid')
        .all();
      expect(
        usage
          .filter((row) => row.request_id === input.requestId)
          .map((row) => row.status),
      ).toEqual(flow === 'retry' ? ['failed', 'succeeded'] : ['succeeded']);
      const replay = async () => {
        const result = await request('/v1/models/invoke', external);
        expect(result.status).toBe(200);
        const replayed = (await result.json()) as ModelInvokeResponse;
        expect(replayed).toEqual({
          ...original,
          idempotentReplay: true,
        });
        expect(payloads).toHaveLength(2);
        expect(
          server
            .getDatabase()!
            .db.prepare('SELECT * FROM model_usage_logs ORDER BY rowid')
            .all(),
        ).toEqual(usage);
        expect(
          server
            .getDatabase()!
            .db.prepare('SELECT * FROM gateway_idempotency WHERE request_id=?')
            .get(input.requestId),
        ).toEqual(cached);
      };
      await replay();
      await reopen();
      await replay();
      expect(
        frames(await (await request(`${path}/messages`, input)).text()).at(-1),
      ).toMatchObject({
        type: 'done',
        message: { id: answer!.message!.id, content: original.text },
      });
      expect(
        (
          await request('/v1/models/invoke', {
            ...external,
            messages: [{ role: 'user', content: 'different' }],
          })
        ).status,
      ).toBe(409);
      expect((await request(path, undefined, 'DELETE')).status).toBe(200);
      await replay();
      const upgraded = server.getDatabase()!.db;
      server.getHybridRetrievalService()!.indexBook('book');
      upgraded.exec(`INSERT INTO notes (id,book_id,type,body,anchor_kind,created_at,updated_at)
        VALUES ('trace','book','insight','My memory trace','book','now','now')`);
      for (const table of ['book_chunks_fts', 'notes_fts'])
        expect(upgraded.prepare(`SELECT book_id FROM ${table}`).all()).toEqual([
          { book_id: 'book' },
        ]);
      if (external.bookId) {
        upgraded.exec('UPDATE books SET allow_outbound_content=0');
        expect((await request('/v1/models/invoke', external)).status).toBe(403);
        upgraded.exec('UPDATE books SET allow_outbound_content=1');
      }
      expect(
        (await request('/v1/books/book', undefined, 'DELETE')).status,
      ).toBe(200);
      if (external.bookId)
        expect((await request('/v1/models/invoke', external)).status).toBe(404);
      serverClock.advanceBy(SOFT_DELETE_RETENTION_MS);
      expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['book']);
      if (external.bookId) {
        expect(
          (
            await request('/v1/models/invoke', {
              ...external,
              requestId: 'fresh',
            })
          ).status,
        ).toBe(404);
        upgraded.exec('UPDATE runtime_settings SET ai_enabled=0');
        expect((await request('/v1/models/invoke', external)).status).toBe(503);
        upgraded.exec('UPDATE runtime_settings SET ai_enabled=1');
      }
      for (const table of [
        'books',
        'book_pages',
        'chat_threads',
        'chat_messages',
        'book_chunks',
        'book_chunks_fts',
        'notes',
        'notes_fts',
      ])
        expect(upgraded.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
      await replay();
      await reopen();
      await replay();
    },
  );

  it.each(['thread', 'book'])(
    'protects paired but ambiguous v9 answers across reopen and %s deletion',
    async (cleanup) => {
      const { request, db, thread, server, reopen, payloads } =
        await legacyGateway();
      const book = await freeThread(request, 'book');
      const library = await freeThread(request);
      for (const conversation of [thread, book, library]) {
        const response = await request(
          `/v1/chat/threads/${conversation.id}/messages`,
          {
            requestId: conversation.id,
            content: '原来',
            model: 'local-model',
          },
        );
        expect(await response.text()).toContain('event: done');
      }
      db.prepare(
        `UPDATE chat_messages SET model_meta_json=json_remove(model_meta_json,'$.replyTo','$.requestOptions') WHERE thread_id=? AND model_meta_json IS NOT NULL`,
      ).run(thread.id);
      db.exec(
        `UPDATE chat_messages SET model_meta_json=json_remove(model_meta_json,'$.sources.noteBookIds') WHERE role='assistant' AND model_meta_json IS NOT NULL`,
      );
      expect(payloads).toHaveLength(3);
      expect(
        db
          .prepare(
            `SELECT json_extract(model_meta_json,'$.replyTo') AS reply FROM chat_messages WHERE role='assistant' AND model_meta_json IS NOT NULL ORDER BY rowid`,
          )
          .all(),
      ).toEqual([{ reply: null }, { reply: book.id }, { reply: library.id }]);
      expect(
        db
          .prepare(
            `SELECT model_meta_json FROM chat_messages WHERE thread_id=? AND role='assistant'`,
          )
          .get(library.id)?.model_meta_json,
      ).toContain('"bookIds":["book"]');
      const prior = db
        .prepare('SELECT * FROM gateway_idempotency ORDER BY rowid')
        .all();
      expect(prior).toHaveLength(3);
      for (const row of prior)
        expect(row.response_json).toContain('原来句子。');
      const upgraded = await reopen();
      expect(upgraded.prepare('PRAGMA user_version').get()?.user_version).toBe(
        LATEST_SCHEMA_VERSION,
      );
      for (const conversation of [thread, book, library]) {
        const response = await request(
          `/v1/chat/threads/${conversation.id}/messages`,
          {
            requestId: conversation.id,
            content: '原来',
            model: 'local-model',
          },
        );
        expect(await response.text()).toContain('原来句子。');
        if (cleanup === 'thread')
          expect(
            (
              await request(
                `/v1/chat/threads/${conversation.id}`,
                undefined,
                'DELETE',
              )
            ).status,
          ).toBe(200);
      }
      if (cleanup === 'book') {
        upgraded.exec("UPDATE books SET deleted_at='expired',purge_after_ms=1");
        expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['book']);
        expect(
          upgraded
            .prepare(
              `SELECT content,model_meta_json,jump_cards_json FROM chat_messages WHERE thread_id=? AND role='assistant'`,
            )
            .get(library.id),
        ).toEqual({
          content: '引用的书籍已永久删除',
          model_meta_json: null,
          jump_cards_json: '[]',
        });
        expect(upgraded.prepare('SELECT * FROM books').all()).toEqual([]);
        expect(upgraded.prepare('SELECT id FROM chat_threads').all()).toEqual([
          { id: library.id },
        ]);
        expect(
          upgraded
            .prepare('SELECT id FROM chat_messages WHERE thread_id<>?')
            .all(library.id),
        ).toEqual([]);
      } else {
        expect(upgraded.prepare('SELECT * FROM chat_messages').all()).toEqual(
          [],
        );
      }
      expect(payloads).toHaveLength(3);
      expect(
        upgraded.prepare('SELECT * FROM model_usage_logs').all(),
      ).toHaveLength(3);
      expect(
        upgraded
          .prepare('SELECT * FROM gateway_idempotency ORDER BY rowid')
          .all(),
      ).toEqual(prior);
    },
  );

  it.each(['reflective', 'selection'])(
    'protects an exact interrupted v9 %s payload without a paired answer',
    async (kind) => {
      const serverClock = createManualClock(clock.toIsoString());
      const { request, db, thread, reopen, payloads } =
        await legacyGateway(serverClock);
      const path =
        kind === 'reflective'
          ? `/v1/chat/threads/${thread.id}/messages`
          : '/v1/books/book/selection-query';
      const input = {
        requestId: `pending-${kind}`,
        content: '原来句子。第一个问题',
        model: 'local-model',
        ...(kind === 'selection' ? { physicalPage: 1 } : {}),
      };
      expect(await (await request(path, input)).text()).toContain(
        'event: done',
      );
      expect(payloads).toHaveLength(1);
      expect(
        db.prepare('SELECT response_json FROM gateway_idempotency').get()
          ?.response_json,
      ).toContain('原来句子。');
      db.exec(`DELETE FROM chat_messages WHERE role='assistant' AND model_meta_json IS NOT NULL;
      UPDATE chat_threads SET locked=0,model_id=NULL,reasoning_level=NULL;
      UPDATE books SET allow_outbound_content=0`);
      if (kind === 'reflective')
        db.exec(
          `UPDATE chat_messages SET model_meta_json=json_remove(model_meta_json,'$.requestOptions') WHERE role='user'`,
        );
      const prior = db.prepare('SELECT * FROM gateway_idempotency').get();
      const usage = db.prepare('SELECT * FROM model_usage_logs').all();
      expect(usage).toMatchObject([{ status: 'succeeded' }]);
      const external = independentRequest(input, payloads[0]!.messages, 'book');
      const upgraded = await reopen();
      expect((await request(path, input)).status).toBe(403);
      expect(payloads).toHaveLength(1);
      upgraded.exec('UPDATE books SET allow_outbound_content=1');
      const retry = await request(path, input);
      expect(retry.status).toBe(409);
      expect(await retry.text()).not.toContain('听见了。');
      expect(payloads).toHaveLength(1);
      expect(
        upgraded.prepare('SELECT * FROM gateway_idempotency').all(),
      ).toEqual([prior]);
      expect(
        (await request('/v1/books/book', undefined, 'DELETE')).status,
      ).toBe(200);
      serverClock.advanceBy(SOFT_DELETE_RETENTION_MS);
      expect(
        await (await request('/v1/books/purge-expired', {})).json(),
      ).toMatchObject({ purgedBookIds: ['book'] });
      const reopened = await reopen();
      expect(reopened.prepare('SELECT * FROM chat_messages').all()).toEqual([]);
      const replay = await request('/v1/models/invoke', external);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({
        ...JSON.parse(String(prior!.response_json)),
        idempotentReplay: true,
      });
      expect(payloads).toHaveLength(1);
      expect(reopened.prepare('SELECT * FROM model_usage_logs').all()).toEqual(
        usage,
      );
      expect(
        reopened.prepare('SELECT * FROM gateway_idempotency').all(),
      ).toEqual([prior]);
    },
  );

  it('retains ambiguous paired and revoked gateway rows from the same v9 database', async () => {
    const { request, db, server, reopen, payloads, finish } =
      await legacyGateway();
    const selection = {
      requestId: 'legacy-selection',
      content: '原来句子。第一个问题',
      physicalPage: 1,
      model: 'local-model',
    };
    expect(
      await (await request('/v1/books/book/selection-query', selection)).text(),
    ).toContain('event: done');
    const thread = await freeThread(request);
    const path = `/v1/chat/threads/${thread.id}/messages`;
    const pending = {
      requestId: 'legacy-pending',
      content: '撤权 原来',
      model: 'local-model',
    };
    const response = await request(path, pending);
    expect(payloads).toHaveLength(2);
    expect(payloads[1]!.messages[0]!.content).toContain('原来句子。');
    db.exec('UPDATE books SET allow_outbound_content=0');
    finish();
    expect(await response.text()).toContain('book_not_authorized');
    expect(
      db
        .prepare('SELECT role FROM chat_messages WHERE thread_id=?')
        .all(thread.id),
    ).toEqual([{ role: 'user' }]);
    expect(
      db
        .prepare(
          `SELECT response_json FROM gateway_idempotency WHERE instr(response_json,'原来句子。')>0`,
        )
        .all(),
    ).toHaveLength(2);
    const prior = db
      .prepare('SELECT * FROM gateway_idempotency ORDER BY rowid')
      .all();
    expect(prior[1]?.response_json).toContain('revoked');
    const upgraded = await reopen();
    expect(
      upgraded
        .prepare('SELECT * FROM gateway_idempotency ORDER BY rowid')
        .all(),
    ).toEqual(prior);
    expect(
      (await request('/v1/books/book/selection-query', selection)).status,
    ).toBe(403);
    const retry = await request(path, pending);
    const result = await retry.text();
    expect(retry.status, result).toBe(409);
    expect(result).not.toContain('revoked');
    expect(payloads).toHaveLength(2);
    const fresh = await request(path, { ...pending, requestId: 'fresh' });
    expect(await fresh.text()).toContain('event: done');
    upgraded.exec('UPDATE books SET allow_outbound_content=1');
    expect(
      await (await request('/v1/books/book/selection-query', selection)).text(),
    ).toContain('event: done');
    upgraded.exec("UPDATE books SET deleted_at='expired',purge_after_ms=1");
    expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['book']);
    expect(
      upgraded
        .prepare('SELECT * FROM gateway_idempotency ORDER BY rowid')
        .all(),
    ).toEqual(prior);
    expect(payloads).toHaveLength(3);
    expect(JSON.stringify(payloads[2])).not.toContain('原来句子。');
    expect(
      JSON.stringify(upgraded.prepare('SELECT * FROM chat_messages').all()),
    ).not.toContain('原来句子。');
  });

  it('leaves an unverifiable v9 library result untouched when its original evidence is gone', async () => {
    const { request, db, server, reopen, payloads, finish } =
      await legacyGateway();
    const thread = await freeThread(request);
    const path = `/v1/chat/threads/${thread.id}/messages`;
    const pending = {
      requestId: 'unknown-source',
      content: '撤权 原来',
      model: 'local-model',
    };
    const response = await request(path, pending);
    expect(payloads[0]!.messages[0]!.content).toContain('原来句子。');
    db.exec('UPDATE books SET allow_outbound_content=0');
    finish();
    expect(await response.text()).toContain('book_not_authorized');
    const prior = db.prepare('SELECT * FROM gateway_idempotency').get();
    expect(prior?.response_json).toContain('revoked');
    db.exec("UPDATE book_pages SET canonical_text='已更换的文字'");
    expect(db.prepare('SELECT * FROM book_chunks').all()).toEqual([]);
    const upgraded = await reopen();
    const retry = await request(path, pending);
    expect(retry.status).toBe(409);
    expect(await retry.text()).not.toContain('revoked');
    upgraded.exec("UPDATE books SET deleted_at='expired',purge_after_ms=1");
    expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['book']);
    expect(upgraded.prepare('SELECT * FROM gateway_idempotency').all()).toEqual(
      [prior],
    );
    expect(payloads).toHaveLength(1);
  });

  it('does not claim a later invoke with identical text, execution, usage, timestamp and ID', async () => {
    const { request, thread, reopen, payloads } = await loopback((res) =>
      res.end(textFrame + doneFrame),
    );
    const path = `/v1/chat/threads/${thread.id}`;
    const input = {
      requestId: 'same-answer',
      content: '原来',
      model: 'local-model',
    };
    expect(await (await request(`${path}/messages`, input)).text()).toContain(
      'event: done',
    );
    const external = {
      requestId: input.requestId,
      model: input.model,
      taskType: 'chat',
      messages: [{ role: 'user', content: 'other' }],
    };
    expect((await request('/v1/models/invoke', external)).status).toBe(200);
    expect(payloads).toHaveLength(2);
    await reopen();
    expect((await request(path, undefined, 'DELETE')).status).toBe(200);
    expect(
      await (await request('/v1/models/invoke', external)).json(),
    ).toMatchObject({ idempotentReplay: true });
    expect(payloads).toHaveLength(2);
  });

  it('preserves an identical independent invoke across restart, thread deletion and book purge', async () => {
    const serverClock = createManualClock(clock.toIsoString());
    const { server, request, db, url, reopen } = await startServer(
      0,
      serverClock,
    );
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(
      LATEST_SCHEMA_VERSION,
    );
    const payloads = await registerLoopback(request, (response) => {
      if (payloads.length === 1) response.writeHead(400).end();
      else response.end(textFrame + doneFrame);
    });
    const upload = await fetch(
      `${url}/v1/books?readingMode=reflective&allowOutboundContent=true`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/pdf',
          'x-filename': 'Synthetic.pdf',
        },
        body: Uint8Array.from(
          buildValidPdfFixture({
            pages: [{ lines: [{ text: 'Synthetic page', y: 720 }] }],
          }),
        ),
      },
    );
    expect(upload.status).toBe(201);
    const { book, job } = (await upload.json()) as UploadBookResponse;
    await (await request(`/v1/jobs/${job!.id}/events`)).text();
    const thread = await freeThread(request, book.id);
    const path = `/v1/chat/threads/${thread.id}`;
    const input = {
      requestId: 'same',
      model: 'local-model',
      content: 'No evidence available',
    };
    expect((await request(`${path}/messages`, input)).status).toBe(503);
    expect(await (await request(path)).json()).toMatchObject({
      messages: [{ role: 'user', content: input.content }],
    });
    expect(payloads).toHaveLength(1);
    const { messages } = payloads[0]!;
    expect(messages.map(({ role }) => role)).toEqual(['system', 'user']);
    const external = independentRequest(input, messages);
    const invoke = async () => {
      const result = await request('/v1/models/invoke', external);
      expect(result.status).toBe(200);
      return (await result.json()) as ModelInvokeResponse;
    };
    const original = await invoke();
    expect(original).toMatchObject({
      idempotentReplay: false,
      text: '听见了。',
    });
    expect(original).not.toHaveProperty('cacheOrigin');
    expect(payloads[1]!.messages).toEqual(messages);
    expect(
      db
        .prepare(
          'SELECT status FROM model_usage_logs WHERE request_id=? ORDER BY rowid',
        )
        .all(input.requestId),
    ).toEqual([{ status: 'failed' }, { status: 'succeeded' }]);
    const cached = db
      .prepare('SELECT * FROM gateway_idempotency WHERE request_id=?')
      .get(input.requestId);
    expect(cached?.response_json).toContain('听见了。');
    expect(JSON.parse(String(cached?.response_json))).toMatchObject({
      cacheOrigin: 'persistent',
    });
    const replay = async () => {
      const result = await invoke();
      expect({ result, hits: payloads.length }).toEqual({
        result: { ...original, idempotentReplay: true },
        hits: 2,
      });
      expect(
        server
          .getDatabase()!
          .db.prepare(
            "SELECT count(*) AS total FROM model_usage_logs WHERE request_id=? AND status='succeeded'",
          )
          .get(input.requestId)?.total,
      ).toBe(1);
    };
    const conflict = async () => {
      const retry = await request(`${path}/messages`, input);
      expect(retry.status).toBe(409);
      expect(await retry.json()).toMatchObject({
        error: { code: 'SUBMISSION_CONFLICT' },
      });
      expect(payloads).toHaveLength(2);
    };
    await replay();
    await conflict();
    const upgraded = await reopen();
    expect(upgraded.prepare('SELECT * FROM gateway_idempotency').all()).toEqual(
      [cached],
    );
    await replay();
    await conflict();
    expect((await request(path, undefined, 'DELETE')).status).toBe(200);
    await replay();
    expect(
      (await request(`/v1/books/${book.id}`, undefined, 'DELETE')).status,
    ).toBe(200);
    serverClock.advanceBy(SOFT_DELETE_RETENTION_MS);
    expect(
      await (await request('/v1/books/purge-expired', {})).json(),
    ).toMatchObject({ purgedBookIds: [book.id] });
    await replay();
    expect(upgraded.prepare('SELECT * FROM gateway_idempotency').all()).toEqual(
      [cached],
    );
    await reopen();
    await replay();
  });

  it.each(['legacy', 'after upgrade', 'after retry'])(
    'protects an independent invoke matching a v9 pending user (%s)',
    async (timing) => {
      const failures = timing === 'after retry' ? 2 : 1;
      const { request, payloads, db, reopen } = await loopback((response) => {
        if (payloads.length <= failures) response.writeHead(400).end();
        else response.end(textFrame + doneFrame);
      });
      const thread = await freeThread(request);
      const path = `/v1/chat/threads/${thread.id}/messages`;
      const input = {
        requestId: 'pending',
        model: 'local-model',
        content: 'No evidence available',
      };
      expect((await request(path, input)).status).toBe(503);
      if (timing !== 'legacy') await reopen();
      if (timing === 'after retry')
        expect((await request(path, input)).status).toBe(503);
      const external = independentRequest(input, payloads[0]!.messages);
      expect((await request('/v1/models/invoke', external)).status).toBe(200);
      expect(payloads).toHaveLength(failures + 1);
      for (const payload of payloads)
        expect(payload.messages).toEqual(external.messages);
      if (timing === 'legacy')
        db.exec(
          `UPDATE gateway_idempotency SET response_json=json_remove(response_json,'$.cacheOrigin')`,
        );
      const upgraded = await reopen();
      expect(
        upgraded
          .prepare(
            `SELECT json_extract(response_json,'$.cacheOrigin') AS origin FROM gateway_idempotency`,
          )
          .all(),
      ).toEqual([{ origin: timing === 'legacy' ? null : 'persistent' }]);
      expect((await request(path, input)).status).toBe(409);
      expect(
        await (await request('/v1/models/invoke', external)).json(),
      ).toMatchObject({ idempotentReplay: true, text: '听见了。' });
      expect(payloads).toHaveLength(failures + 1);
    },
  );

  it('preserves an independent v9 invoke colliding with an unfinished user across restart and deletion', async () => {
    const { request, db, server, reopen, payloads } = await legacyGateway();
    const thread = await freeThread(request, 'book');
    const path = `/v1/chat/threads/${thread.id}`;
    const input = {
      requestId: 'ambiguous',
      content: '原来',
      model: 'local-model',
    };
    const external = {
      requestId: input.requestId,
      model: input.model,
      taskType: 'chat',
      messages: [{ role: 'user', content: input.content }],
    };
    expect((await request('/v1/models/invoke', external)).status).toBe(200);
    db.prepare(
      `INSERT INTO chat_messages(id,thread_id,role,content,model_meta_json,request_id,created_at) VALUES('orphan',?,'user',?,?,?,?)`,
    ).run(
      thread.id,
      input.content,
      JSON.stringify({
        requestFingerprint: JSON.stringify({
          threadId: thread.id,
          content: input.content,
          model: input.model,
        }),
        requestOptions: { model: input.model },
      }),
      input.requestId,
      clock.toIsoString(),
    );
    const upgraded = await reopen();
    expect((await request(`${path}/messages`, input)).status).toBe(409);
    expect((await request(path, undefined, 'DELETE')).status).toBe(200);
    upgraded.exec("UPDATE books SET deleted_at='expired',purge_after_ms=1");
    expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['book']);
    expect(
      await (await request('/v1/models/invoke', external)).json(),
    ).toMatchObject({ idempotentReplay: true });
    expect(payloads).toHaveLength(1);
  });

  it('rejects a successful stream after revocation, retries with fresh evidence and purges every response copy', async () => {
    let held: ServerResponse | undefined;
    const { request, db, payloads, server } = await loopback((res) => {
      expect(db.isTransaction).toBe(false);
      res.write(textFrame);
      held = res;
    });
    const thread = await freeThread(request);
    const path = `/v1/chat/threads/${thread.id}/messages`;
    const input = {
      requestId: 'tail-revoked',
      content: '原来',
      model: 'local-model',
    };
    const response = await request(path, input);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.messages[0]!.content).toContain('原来句子');
    db.exec('UPDATE books SET allow_outbound_content=0');
    held!.end(textFrame.replace('听见了。', '原来句子。 [B1]') + doneFrame);
    const raw = await response.text();
    expect(raw).toContain('book_not_authorized');
    expect(raw).not.toContain('event: done');
    expect(
      db.prepare('SELECT response_json FROM gateway_idempotency').all(),
    ).toEqual([]);
    const retried = await request(path, input);
    expect(retried.status).toBe(200);
    held!.end(textFrame + doneFrame);
    expect(await retried.text()).toContain('event: done');
    expect(payloads).toHaveLength(2);
    expect(JSON.stringify(payloads[1])).not.toContain('原来句子');
    expect(payloads[1]!.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
    ]);
    expect(await (await request(path, input)).text()).toContain('event: done');
    expect(payloads).toHaveLength(2);
    expect(db.prepare('SELECT status FROM model_usage_logs').all()).toEqual([
      { status: 'succeeded' },
      { status: 'succeeded' },
    ]);
    db.exec("UPDATE books SET deleted_at='expired',purge_after_ms=1");
    expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['book']);
    expect(
      JSON.stringify(db.prepare('SELECT * FROM chat_messages').all()),
    ).not.toContain('原来句子');
    expect(db.prepare('SELECT * FROM gateway_idempotency').all()).toEqual([]);
  });

  it('retains independent note ownership through history after the note itself is physically removed', async () => {
    const { request, db, payloads, server } = await loopback((res, question) =>
      res.end(
        textFrame.replace(
          '听见了。',
          question === 'trace'
            ? 'My memory trace unmarked'
            : 'Historical trace retained',
        ) + doneFrame,
      ),
    );
    db.exec(`UPDATE runtime_settings SET allow_ai_read_notes=1;
      UPDATE books SET allow_outbound_content=0;
      INSERT INTO notes (id,book_id,type,body,anchor_kind,created_at,updated_at) VALUES ('trace','book','insight','My memory trace','book','now','now')`);
    const thread = await freeThread(request);
    const unrelated = await freeThread(request);
    const path = `/v1/chat/threads/${thread.id}/messages`;
    const first = frames(
      await (
        await request(path, {
          requestId: 'body-only',
          content: 'trace',
          useNoteSearch: true,
          model: 'local-model',
        })
      ).text(),
    ).at(-1)!.message!;
    expect(first.jumpCards).toEqual([]);
    expect(payloads[0]!.messages[0]!.content).toContain('My memory trace');
    expect(payloads[0]!.messages[0]!.content).not.toContain('原来句子');
    const second = frames(
      await (
        await request(path, {
          requestId: 'history-body',
          content: 'continue',
          model: 'local-model',
        })
      ).text(),
    ).at(-1)!.message!;
    expect(
      payloads[1]!.messages.some(
        (message) => message.content === first.content,
      ),
    ).toBe(true);
    const other = frames(
      await (
        await request(`/v1/chat/threads/${unrelated.id}/messages`, {
          requestId: 'unrelated',
          content: 'hello',
          model: 'local-model',
        })
      ).text(),
    ).at(-1)!.message!;
    expect((await request('/v1/notes/trace', undefined, 'DELETE')).status).toBe(
      200,
    );
    db.exec("UPDATE notes SET undo_expires_at='2000-01-01T00:00:00.000Z'");
    expect((await request('/v1/books/book/notes')).status).toBe(200);
    expect(db.prepare("SELECT * FROM notes WHERE id='trace'").all()).toEqual(
      [],
    );
    db.exec("UPDATE books SET deleted_at='expired',purge_after_ms=1");
    expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['book']);
    for (const message of [first, second]) {
      expect(
        db
          .prepare(
            'SELECT content,model_meta_json,jump_cards_json FROM chat_messages WHERE id=?',
          )
          .get(message.id),
      ).toEqual({
        content: '引用的书籍已永久删除',
        model_meta_json: null,
        jump_cards_json: '[]',
      });
    }
    expect(
      db.prepare('SELECT content FROM chat_messages WHERE id=?').get(other.id)
        ?.content,
    ).toBe(other.content);
    expect(
      JSON.stringify(db.prepare('SELECT * FROM chat_messages').all()),
    ).not.toContain('My memory trace');
    expect(
      db
        .prepare(
          "SELECT m.id FROM chat_messages m,json_each(m.model_meta_json,'$.sources.noteBookIds') source WHERE source.value='book'",
        )
        .all(),
    ).toEqual([]);
    expect(
      db
        .prepare(
          "SELECT m.id FROM chat_messages m,json_each(m.model_meta_json,'$.sources.noteIds') source WHERE source.value='trace'",
        )
        .all(),
    ).toEqual([]);
    expect(db.prepare('SELECT * FROM gateway_idempotency').all()).toEqual([]);
  });

  it.each(['thread', 'book'])(
    'never claims another interface result after a conflict followed by %s cleanup',
    async (cleanup) => {
      const { request, db, payloads, server } = await loopback((res) =>
        res.end(textFrame + doneFrame),
      );
      const original = {
        requestId: 'external-result',
        taskType: 'chat',
        model: 'local-model',
        messages: [{ role: 'user', content: 'independent invocation' }],
      };
      expect((await request('/v1/models/invoke', original)).status).toBe(200);
      const thread = await freeThread(request, 'book');
      expect(
        (
          await request(`/v1/chat/threads/${thread.id}/messages`, {
            requestId: original.requestId,
            content: 'different content',
            model: 'local-model',
          })
        ).status,
      ).toBe(409);
      expect(
        db
          .prepare('SELECT * FROM chat_messages WHERE thread_id=?')
          .all(thread.id),
      ).toEqual([]);
      if (cleanup === 'thread')
        expect(
          (await request(`/v1/chat/threads/${thread.id}`, undefined, 'DELETE'))
            .status,
        ).toBe(200);
      else {
        db.exec("UPDATE books SET deleted_at='expired',purge_after_ms=1");
        expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['book']);
      }
      expect(
        await (await request('/v1/models/invoke', original)).json(),
      ).toMatchObject({ idempotentReplay: true });
      expect(payloads).toHaveLength(1);
      expect(
        db.prepare('SELECT request_id FROM gateway_idempotency').all(),
      ).toEqual([{ request_id: original.requestId }]);
    },
  );

  it.each(['unchanged', 'same-page', 'cross-page', 'private-body'])(
    'verifies the actual note quotation and anchor version at stream completion (%s)',
    async (change) => {
      let held: ServerResponse | undefined;
      const { request, db, payloads } = await loopback((res) => {
        res.write(textFrame);
        held = res;
      });
      db.exec(`UPDATE runtime_settings SET allow_ai_read_notes=1;
      UPDATE book_pages SET canonical_text='Active recall strengthens memory through practice.';
      INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,height,extracted_at) VALUES ('book',2,'ocr','2','Other Page 2','[]',0,12,850,'now');
      INSERT INTO notes (id,book_id,type,body,anchor_kind,physical_page,printed_page,layer_type,start_offset,end_offset,quote,created_at,updated_at) VALUES ('trace','book','margin','','quote',1,'1','ocr',0,13,'Active recall','now','now')`);
      if (change === 'private-body')
        db.exec(
          "UPDATE books SET allow_outbound_content=0; UPDATE notes SET body='Active reader body'",
        );
      const thread = await freeThread(request);
      const response = await request(`/v1/chat/threads/${thread.id}/messages`, {
        requestId: `anchor-${change}`,
        content: 'Active',
        useNoteSearch: true,
        model: 'local-model',
      });
      expect(payloads).toHaveLength(1);
      expect(payloads[0]!.messages[0]!.content).toContain(
        change === 'private-body'
          ? '[N1] {"body":"Active reader body"}'
          : '[N1] {"body":"","quote":"Active recall"}',
      );
      if (change === 'private-body')
        expect(payloads[0]!.messages[0]!.content).not.toContain(
          'Active recall',
        );
      if (change === 'same-page' || change === 'cross-page') {
        const cross = change === 'cross-page';
        const result = await request('/v1/notes/trace/reanchor', {
          anchor: {
            kind: 'quote',
            physicalPage: cross ? 2 : 1,
            printedPage: cross ? '2' : '1',
            layerType: 'ocr',
            startOffset: cross ? 0 : 14,
            endOffset: cross ? 12 : 25,
            quote: cross ? 'Other Page 2' : 'strengthens',
            contextBefore: '',
            contextAfter: '',
          },
        });
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({
          note: {
            anchorStatus: 'anchored',
            anchor: {
              physicalPage: cross ? 2 : 1,
              startOffset: cross ? 0 : 14,
              endOffset: cross ? 12 : 25,
            },
          },
        });
      }
      held!.end(textFrame.replace('听见了。', '[N1]') + doneFrame);
      const answer = frames(await response.text()).at(-1)!.message!;
      if (change === 'same-page' || change === 'cross-page')
        expect(answer.jumpCards).toEqual([]);
      else
        expect(answer.jumpCards).toMatchObject([
          {
            marker: '[N1]',
            excerpt:
              change === 'private-body'
                ? 'Active reader body'
                : 'Active recall',
            physicalPage: 1,
          },
        ]);
      expect(
        JSON.parse(
          String(
            db
              .prepare('SELECT jump_cards_json FROM chat_messages WHERE id=?')
              .get(answer.id)?.jump_cards_json,
          ),
        ),
      ).toEqual(answer.jumpCards);
    },
  );

  it('rejects an identical in-flight independent payload before recording a new user', async () => {
    let held: ServerResponse | undefined;
    const { request, db, payloads, reopen } = await loopback((response) => {
      response.write(textFrame);
      if (payloads.length === 2) held = response;
      else response.end(doneFrame);
    });
    const seed = await freeThread(request, 'book');
    const thread = await freeThread(request, 'book');
    const input = {
      requestId: 'same',
      model: 'local-model',
      content: 'No evidence available',
    };
    expect(
      await (
        await request(`/v1/chat/threads/${seed.id}/messages`, {
          ...input,
          requestId: 'seed',
        })
      ).text(),
    ).toContain('event: done');
    expect(payloads).toHaveLength(1);
    const external = independentRequest(input, payloads[0]!.messages);
    const active = await request('/v1/models/invoke', {
      ...external,
      stream: true,
    });
    expect(active.status).toBe(200);
    expect(held).toBeDefined();
    expect(payloads[1]!.messages).toEqual(external.messages);
    const conflict = await request(
      `/v1/chat/threads/${thread.id}/messages`,
      input,
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { code: 'SUBMISSION_CONFLICT' },
    });
    expect(
      db
        .prepare('SELECT id FROM chat_messages WHERE thread_id=?')
        .all(thread.id),
    ).toEqual([]);
    held!.end(doneFrame);
    expect(await active.text()).toContain('event: done');
    const upgraded = await reopen();
    expect(
      await (await request('/v1/models/invoke', external)).json(),
    ).toMatchObject({ idempotentReplay: true, text: '听见了。' });
    expect(payloads).toHaveLength(2);
    expect(
      upgraded
        .prepare('SELECT status FROM model_usage_logs WHERE request_id=?')
        .all(input.requestId),
    ).toEqual([{ status: 'succeeded' }]);
  });

  it('rejects a gateway invocation still in flight before recording chat or selection history', async () => {
    let held: ServerResponse | undefined;
    const { request, db, payloads } = await loopback((response) => {
      response.write(textFrame);
      held = response;
    });
    const requestId = 'shared-flight';
    const original = {
      requestId,
      taskType: 'chat',
      model: 'local-model',
      stream: true,
      messages: [{ role: 'user', content: 'other operation' }],
    };
    const active = await request('/v1/models/invoke', original);
    expect(payloads).toHaveLength(1);
    const thread = await freeThread(request);
    const conflict = {
      requestId,
      model: 'local-model',
      content: 'different question',
    };
    expect(
      (await request(`/v1/chat/threads/${thread.id}/messages`, conflict))
        .status,
    ).toBe(409);
    expect(
      (
        await request('/v1/books/book/selection-query', {
          ...conflict,
          physicalPage: 1,
        })
      ).status,
    ).toBe(409);
    expect(
      db
        .prepare('SELECT id FROM chat_messages WHERE request_id=?')
        .all(requestId),
    ).toEqual([]);
    held!.end(doneFrame);
    expect(await active.text()).toContain('event: done');
    expect(
      (await request('/v1/models/invoke', { ...original, stream: false }))
        .status,
    ).toBe(200);
    expect(payloads).toHaveLength(1);
  });

  it('keeps library text but filters trashed source cards on history and replay until restoration', async () => {
    const { request, db, payloads } = await loopback((response) =>
      response.end(textFrame.replace('听见了。', '引用 [B1] [N1]') + doneFrame),
    );
    db.exec(`UPDATE runtime_settings SET allow_ai_read_notes=1;
      INSERT INTO notes (id,book_id,type,body,anchor_kind,created_at,updated_at) VALUES ('trace','book','insight','原来笔记','book','now','now')`);
    const thread = await freeThread(request);
    const path = `/v1/chat/threads/${thread.id}`;
    const input = {
      requestId: 'soft-source',
      content: '原来',
      useNoteSearch: true,
      model: 'local-model',
    };
    const send = async () =>
      frames(await (await request(`${path}/messages`, input)).text()).at(-1)!
        .message!;
    const history = async () =>
      (
        (await (await request(path)).json()) as {
          messages: ChatMessageRecord[];
        }
      ).messages.at(-1);
    const original = await send();
    expect(original.jumpCards).toHaveLength(2);
    expect((await request('/v1/books/book', undefined, 'DELETE')).status).toBe(
      200,
    );
    for (const value of [await history(), await send()])
      expect(value).toEqual({ ...original, jumpCards: [] });
    expect((await request('/v1/books/book/restore', {})).status).toBe(200);
    expect(await history()).toEqual(original);
    expect(await send()).toEqual(original);
    expect(payloads).toHaveLength(1);
  });

  it('rolls back failed chat completion without creating a gateway success and reuses the original reader turn', async () => {
    const { request, db, payloads } = await loopback((response) =>
      response.end(textFrame + doneFrame),
    );
    const thread = await freeThread(request);
    const path = `/v1/chat/threads/${thread.id}/messages`;
    const input = {
      requestId: 'failed-completion',
      content: '原来',
      model: 'local-model',
    };
    db.exec(
      "CREATE TEMP TRIGGER reject_chat_answer BEFORE INSERT ON chat_messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT,'synthetic completion failure'); END",
    );
    expect(await (await request(path, input)).text()).toContain('event: error');
    expect(
      db
        .prepare('SELECT role FROM chat_messages WHERE thread_id=?')
        .all(thread.id),
    ).toEqual([{ role: 'user' }]);
    expect(db.prepare('SELECT * FROM gateway_idempotency').all()).toEqual([]);
    db.exec('DROP TRIGGER reject_chat_answer');
    expect(await (await request(path, input)).text()).toContain('event: done');
    expect(
      db
        .prepare(
          'SELECT role FROM chat_messages WHERE thread_id=? ORDER BY rowid',
        )
        .all(thread.id),
    ).toEqual([{ role: 'user' }, { role: 'assistant' }]);
    expect(payloads).toHaveLength(2);
    expect(payloads[1]!.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
    ]);
  });

  it.each(['invalid-search', 'gateway-race'])(
    'handles optional search before model text without claiming another result (%s)',
    async (mode) => {
      let searchResponse: ServerResponse | undefined;
      const { request, db, payloads } = await loopback((response) =>
        response.end(textFrame + doneFrame),
      );
      const search = createServer(async (req, res) => {
        for await (const chunk of req) void chunk;
        searchResponse = res;
      });
      upstreams.push(search);
      await new Promise<void>((resolve) =>
        search.listen(0, '127.0.0.1', resolve),
      );
      const baseUrl = `http://127.0.0.1:${(search.address() as AddressInfo).port}`;
      expect(
        (
          await request('/v1/settings/web-search', {
            preset: 'deepseek-search',
            baseUrl,
            apiKey: randomUUID(),
            enabled: true,
            isDefault: true,
          })
        ).status,
      ).toBe(201);
      const thread = await freeThread(request);
      const path = `/v1/chat/threads/${thread.id}`;
      const input = {
        requestId: 'search-race',
        content: 'question',
        model: 'local-model',
        useWebSearch: true,
      };
      const pending = request(`${path}/messages`, input);
      await expect.poll(() => !!searchResponse).toBe(true);
      expect(db.isTransaction).toBe(false);
      const original = {
        requestId: input.requestId,
        taskType: 'chat',
        model: 'local-model',
        messages: [{ role: 'user', content: 'independent request' }],
      };
      if (mode === 'gateway-race')
        expect((await request('/v1/models/invoke', original)).status).toBe(200);
      searchResponse!.end(
        JSON.stringify({
          results:
            mode === 'invalid-search'
              ? [
                  {
                    title: 'invalid',
                    url: 'javascript:alert(1)',
                    snippet: 'ignored',
                  },
                ]
              : [],
        }),
      );
      const response = await pending;
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain(
        'text/event-stream',
      );
      const streamEvents = frames(await response.text());
      expect(streamEvents[0]).toEqual({
        type: 'web_search',
        queries: ['question'],
      });
      expect(streamEvents.at(-1)).toMatchObject({
        type: 'error',
        requestId: input.requestId,
      });
      const nonQueryPayloads = payloads.filter(
        (item) => !item.messages[0]?.content.includes('web-search-query'),
      );
      if (mode === 'invalid-search') expect(nonQueryPayloads).toHaveLength(0);
      else {
        expect(
          db
            .prepare('SELECT id FROM chat_messages WHERE thread_id=?')
            .all(thread.id),
        ).toEqual([]);
        expect((await request(path, undefined, 'DELETE')).status).toBe(200);
        expect(
          await (await request('/v1/models/invoke', original)).json(),
        ).toMatchObject({ idempotentReplay: true });
        expect(nonQueryPayloads).toHaveLength(1);
      }
    },
  );

  it('locks a selection atomically, replays it once and forks only on request while rechecking book policy', async () => {
    const { request, db, payloads, url } = await loopback((res) =>
      res.end(textFrame + doneFrame),
    );
    const path = '/v1/books/book/selection-query';
    const input = {
      requestId: 'select',
      physicalPage: 1,
      content: '片段内容只在授权可读',
      model: 'local-model',
    };
    const blank = (route: string) =>
      fetch(url + route, { method: 'POST', headers, body: '  ' });
    expect((await blank(path)).status).toBe(400);
    for (const bad of [
      { content: '123456😀' },
      { physicalPage: 3 },
      { physicalPage: '1' },
      { reasoningLevel: 'high' },
      { useWebSearch: true },
    ])
      expect((await request(path, { ...input, ...bad })).status).toBe(400);
    db.exec(
      'UPDATE books SET allow_outbound_content=0; UPDATE runtime_settings SET ai_enabled=0',
    );
    expect(await (await request(path, input)).json()).toMatchObject({
      error: { reason: 'ai_off' },
    });
    db.exec('UPDATE runtime_settings SET ai_enabled=1');
    expect(await (await request(path, input)).json()).toMatchObject({
      error: { reason: 'book_not_authorized' },
    });
    expect(
      db
        .prepare("SELECT * FROM chat_threads WHERE kind='selection_query'")
        .all(),
    ).toHaveLength(0);
    expect(payloads).toHaveLength(0);
    db.exec('UPDATE books SET allow_outbound_content=1');
    const answer = frames(await (await request(path, input)).text()).at(
      -1,
    )?.message;
    expect(answer?.content).toBe('听见了。');
    expect(
      frames(await (await request(path, input)).text()).at(-1)?.message,
    ).toEqual(answer);
    expect((await request(path, { ...input, physicalPage: 2 })).status).toBe(
      409,
    );
    expect(payloads).toHaveLength(1);
    expect(JSON.stringify(payloads[0])).toContain('原来句子。');
    const threadPath = `/v1/chat/threads/${answer!.threadId}`;
    expect(await (await request(threadPath)).json()).toMatchObject({
      thread: { locked: true, kind: 'selection_query' },
    });
    expect(
      (
        await request(threadPath + '/messages', {
          requestId: 'follow',
          content: '继续',
        })
      ).status,
    ).toBe(400);
    const fork = threadPath + '/fork-free-chat';
    expect((await blank(fork)).status).toBe(400);
    expect(
      db.prepare("SELECT * FROM chat_threads WHERE kind='free_chat'").all(),
    ).toHaveLength(0);
    const result = await request(fork, {});
    expect(result.status).toBe(201);
    const { thread } = (await result.json()) as { thread: ChatThreadRecord };
    expect(thread).toMatchObject({
      kind: 'free_chat',
      locked: false,
      selectionContext: { content: input.content, physicalPage: 1 },
    });
    const send = (requestId: string) =>
      request(`/v1/chat/threads/${thread.id}/messages`, {
        requestId,
        content: '通用问题',
        model: 'local-model',
        physicalPage: 1,
      });
    expect(await (await send('first')).text()).toContain('event: done');
    expect(JSON.stringify(payloads[1])).toContain(input.content);
    db.exec('UPDATE books SET allow_outbound_content=0');
    expect((await request(fork, {})).status).toBe(403);
    expect(await (await send('second')).text()).toContain('event: done');
    expect(payloads).toHaveLength(3);
    expect(JSON.stringify(payloads[2])).not.toMatch(/原来句子|片段内容|听见了/);
    expect(payloads[2]?.messages.at(-1)?.content).toBe('通用问题');
  });

  it('combines vector and FTS results with optional notes and web, verifies cited records and drops revoked context', async () => {
    const { request, db, payloads, server } = await loopback((res) =>
      res.end(
        textFrame.replace(
          '听见了。',
          '上次回答 [B1] 第999页 [B2] [B1] [N1] [W1] [B99] [W2]',
        ) + doneFrame,
      ),
    );
    const queries: string[] = [];
    const vectors: string[] = [];
    const upstream = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/embeddings') {
        vectors.push(body.input);
        res.end(JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }));
        return;
      }
      queries.push(body.query);
      res.end(
        JSON.stringify({
          results: [
            {
              title: '网页',
              url: 'https://example.org/page',
              snippet: '网页摘要',
            },
            { title: '伪造', url: 'javascript:alert(1)' },
          ],
        }),
      );
    });
    upstreams.push(upstream);
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    db.exec(`INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,allow_outbound_content,page_count,import_status,created_at,updated_at)
      SELECT 'other','other','第二本',original_filename,file_size_bytes,original_pdf_path,reading_mode,1,page_count,import_status,created_at,updated_at FROM books WHERE id='book';
      INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,allow_outbound_content,page_count,import_status,created_at,updated_at)
      SELECT 'private','private','不可外发',original_filename,file_size_bytes,original_pdf_path,reading_mode,0,page_count,import_status,created_at,updated_at FROM books WHERE id='book';
      INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,height,extracted_at) VALUES ('other',2,'native','ii','不同的内容','[]',1,5,850,'now'),('private',1,'ocr','1','原来私密正文','[]',0,6,850,'now');
      INSERT INTO notes (id,book_id,type,body,anchor_kind,physical_page,printed_page,layer_type,start_offset,end_offset,quote,created_at,updated_at) VALUES ('my-note','private','margin','原来个人想法','quote',1,'1','ocr',0,6,'原来私密引文','now','now');
      UPDATE runtime_settings SET allow_ai_read_notes=1;`);
    expect(
      (
        await request(
          '/v1/settings/embedding',
          {
            preset: 'custom',
            baseUrl: baseUrl + '/v1',
            modelId: 'vector',
            dimensions: 64,
            apiKey: randomUUID(),
            enabled: true,
            isLocal: false,
          },
          'PATCH',
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await request(
          '/v1/settings/web-search',
          {
            preset: 'deepseek-search',
            baseUrl,
            apiKey: randomUUID(),
            enabled: true,
            isDefault: true,
          },
          'POST',
        )
      ).status,
    ).toBe(201);
    await expect
      .poll(
        () =>
          db.prepare('SELECT count(*) AS count FROM chunk_embeddings').get()
            ?.count,
      )
      .toBe(2);
    const { thread } = (await (
      await request('/v1/chat/threads', {
        kind: 'free_chat',
        bookId: 'private',
      })
    ).json()) as { thread: ChatThreadRecord };
    const path = `/v1/chat/threads/${thread.id}/messages`;
    const content = '原来 ' + '长'.repeat(2400) + '末尾只给模型';
    const input = {
      requestId: 'mixed',
      scope: 'library',
      content,
      model: 'local-model',
      useNoteSearch: true,
      useWebSearch: true,
    };
    for (const bad of [
      { useNoteSearch: 1 },
      { useWebSearch: 'true' },
      { scope: 'all' },
    ])
      expect((await request(path, { ...input, ...bad })).status).toBe(400);
    const response = await request(path, input);
    const raw = await response.text();
    expect(raw).toContain('event: done');
    const answer = frames(raw).at(-1)!.message!;
    expect(queries).toEqual([content.slice(0, 128)]);
    expect(vectors).toContain(queries[0]);
    expect(vectors.join()).not.toMatch(/私密|末尾只给模型/);
    expect(payloads).toHaveLength(2);
    expect(payloads[0]).not.toHaveProperty('tools');
    expect(JSON.stringify(payloads[0])).not.toMatch(/私密|不可外发/);
    expect(payloads[1]).not.toHaveProperty('tools');
    expect(payloads[1]!.messages.at(-1)!.content).toBe(content);
    const prompt = payloads[1]!.messages[0]!.content;
    for (const text of [
      '原来句子',
      '不同的内容',
      '个人想法',
      '网页摘要',
      '[B1]',
      '[N1]',
      '[W1]',
    ])
      expect(prompt).toContain(text);
    expect(prompt).not.toMatch(/私密|伪造|javascript:/);
    expect(answer.jumpCards).toHaveLength(3);
    expect(answer.jumpCards.map((card) => card.targetHashUrl)).toEqual(
      expect.arrayContaining([
        '#/books/book/read?page=1&startOffset=0&endOffset=5&layerType=ocr',
        '#/books/other/read?page=2&startOffset=0&endOffset=5&layerType=native',
        '#/books/private/read?page=1&noteId=my-note',
      ]),
    );
    expect(answer.webSources).toMatchObject([
      { url: 'https://example.org/page', marker: '[W1]' },
    ]);
    expect(answer.webSearchQueries).toEqual([content.slice(0, 128)]);
    expect(
      frames(await (await request(path, input)).text()).at(-1)?.message,
    ).toEqual(answer);
    for (const change of [
      { scope: 'book' },
      { useWebSearch: false },
      { useNoteSearch: false },
      { physicalPage: 1 },
    ])
      expect((await request(path, { ...input, ...change })).status).toBe(409);
    db.exec(
      'UPDATE runtime_settings SET allow_ai_read_notes=0; UPDATE web_search_providers SET enabled=0',
    );
    const before = vectors.length;
    expect(
      await (
        await request(path, {
          ...input,
          requestId: 'no-search',
          scope: 'book',
          physicalPage: 1,
          content: '原来',
        })
      ).text(),
    ).toContain('event: done');
    expect(queries).toHaveLength(1);
    expect(vectors).toHaveLength(before);
    expect(payloads).toHaveLength(3);
    expect(JSON.stringify(payloads[2])).not.toMatch(
      /上次回答|私密|个人想法|网页摘要|不同的内容|原来句子/,
    );
    db.exec(
      "UPDATE books SET deleted_at='expired', purge_after_ms=1 WHERE id='other'",
    );
    expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['other']);
    expect(
      db
        .prepare('SELECT content,jump_cards_json FROM chat_messages WHERE id=?')
        .get(answer.id),
    ).toEqual({ content: '引用的书籍已永久删除', jump_cards_json: '[]' });
    expect(
      db
        .prepare(
          "SELECT request_id FROM gateway_idempotency WHERE request_id IN ('mixed','no-search')",
        )
        .all(),
    ).toEqual([]);
  });

  it.each(['book', 'note'])(
    'does not resend a pending free chat after %s permission changes',
    async (policy) => {
      const { request, db, payloads } = await loopback((res) => {
        db.exec(
          policy === 'book'
            ? 'UPDATE books SET allow_outbound_content=0'
            : 'UPDATE runtime_settings SET allow_ai_read_notes=0',
        );
        res.writeHead(503, { 'retry-after': '0' });
        res.end('temporarily unavailable');
      });
      db.exec(`UPDATE runtime_settings SET allow_ai_read_notes=1;
      INSERT INTO notes (id,book_id,type,body,anchor_kind,created_at,updated_at) VALUES ('detail','book','insight','原来笔记正文','book','now','now')`);
      const { thread } = (await (
        await request('/v1/chat/threads', { kind: 'free_chat' })
      ).json()) as { thread: ChatThreadRecord };
      const response = await request(`/v1/chat/threads/${thread.id}/messages`, {
        requestId: 'revoked',
        content: '原来',
        useNoteSearch: true,
        model: 'local-model',
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: {
          reason:
            policy === 'book' ? 'book_not_authorized' : 'feature_disabled',
        },
      });
      expect(payloads).toHaveLength(1);
      expect(payloads[0]?.messages[0]?.content).toContain('原来笔记正文');
      expect(payloads[0]?.messages[0]?.content).toContain('原来句子');
      expect(
        db
          .prepare('SELECT role FROM chat_messages WHERE thread_id=?')
          .all(thread.id),
      ).toEqual([{ role: 'user' }]);
    },
  );

  it('validates model selection before persistence and permits corrected replay', async () => {
    const { request, path, db, payloads } = await loopback((res) =>
      res.end(textFrame + doneFrame),
    );
    const send = (body: object) => request(`${path}/messages`, body);
    const input = {
      requestId: 'invalid',
      content: '读者原话',
      model: 'local-model',
      providerId: 'local',
      reasoningLevel: 'low',
    };
    for (const selection of [
      { reasoningLevel: 'max' },
      { model: 'missing' },
      { providerId: 'missing' },
    ]) {
      const response = await send({ ...input, ...selection });
      expect(response.status).toBe('reasoningLevel' in selection ? 400 : 503);
      expect(await response.json()).toMatchObject({
        error: {
          code:
            'reasoningLevel' in selection
              ? 'VALIDATION_ERROR'
              : 'MODEL_UNAVAILABLE',
        },
      });
      expect(
        db.prepare("SELECT * FROM chat_messages WHERE role='user'").all(),
      ).toEqual([]);
      expect(db.prepare('SELECT * FROM model_usage_logs').all()).toEqual([]);
      expect(payloads).toHaveLength(0);
    }
    expect(
      (
        await send({
          ...input,
          requestId: 'rejected',
          content: '被拒正文',
          reasoningLevel: 'max',
        })
      ).status,
    ).toBe(400);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await send(input);
      expect(result.status).toBe(200);
      expect(await result.text()).toContain('event: done');
    }
    const next = await send({
      requestId: 'next',
      content: '下一条',
      model: 'local-model',
      providerId: 'local',
      reasoningLevel: 'low',
    });
    expect(next.status).toBe(200);
    expect(await next.text()).toContain('event: done');
    expect(payloads).toHaveLength(2);
    expect(
      payloads[0]!.messages.filter((message) => message.role === 'user'),
    ).toEqual([{ role: 'user', content: input.content }]);
    expect(
      payloads[1]!.messages.filter((message) => message.role === 'user'),
    ).toEqual([
      { role: 'user', content: input.content },
      { role: 'user', content: '下一条' },
    ]);
    expect(JSON.stringify(payloads)).not.toContain('被拒正文');
    expect(db.prepare('SELECT status FROM model_usage_logs').all()).toEqual([
      { status: 'succeeded' },
      { status: 'succeeded' },
    ]);
  });

  it('rejects blank openings and cancels without interrupting an active response', async () => {
    let activeResponse: ServerResponse | undefined;
    const { request, url, db, path, payloads } = await loopback((res) => {
      activeResponse = res;
      res.write(textFrame);
    });
    const dialogue = '/v1/books/book/reflective/dialogue';
    expect((await request(dialogue, {})).status).toBe(200);
    const stream = await request(`${path}/messages`, {
      requestId: 'in-flight',
      content: '继续',
      model: 'local-model',
    });
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    expect(payloads).toHaveLength(1);
    for (const route of [dialogue, `${path}/cancel`])
      for (const body of ['   ', '']) {
        const response = await fetch(url + route, {
          headers,
          method: 'POST',
          body,
        });
        expect.soft(response.status).toBe(400);
        expect
          .soft(await response.json())
          .toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
      }
    activeResponse!.end(doneFrame);
    expect(frames(await stream.text()).map((frame) => frame.type)).toEqual([
      'text_delta',
      'done',
    ]);
    expect(db.prepare('SELECT * FROM chat_threads').all()).toHaveLength(2);
    expect(db.prepare('SELECT * FROM chat_messages').all()).toHaveLength(4);
    expect(await (await request(`${path}/cancel`, {})).json()).toEqual({
      canceled: false,
      requestId: null,
    });
  });

  const frame = (payload: object) => `data: ${JSON.stringify(payload)}\n\n`;
  const call = {
    type: 'function_call',
    call_id: 'test',
    name: 'noop',
    arguments: '{}',
  };
  const customToolCall = {
    type: 'custom_tool_call',
    call_id: 'custom-test',
    name: 'noop',
    input: 'hello',
  };
  const block = { type: 'tool_use', id: 'test', name: 'noop', input: {} };
  const serverToolBlock = {
    type: 'server_tool_use',
    id: 'server-test',
    name: 'web_search',
    input: { query: 'hello' },
  };
  const functionPart = { functionCall: { name: 'noop', args: {} } };
  const itemAdded = { type: 'response.output_item.added', item: call };
  const customItemAdded = {
    type: 'response.output_item.added',
    item: customToolCall,
  };
  const completed = {
    type: 'response.completed',
    response: { output: [call] },
  };
  const customCompleted = {
    type: 'response.completed',
    response: {
      output: [
        {
          type: 'message',
          content: [{ type: 'output_text', text: 'ignored' }],
        },
        customToolCall,
      ],
    },
  };
  const blockStart = { type: 'content_block_start', content_block: block };
  const serverBlockStart = {
    type: 'content_block_start',
    content_block: serverToolBlock,
  };
  const stop = { type: 'message_delta', delta: { stop_reason: 'tool_use' } };

  it.each([
    ['openai-chat', 'json', { choices: [{ message: { tool_calls: [call] } }] }],
    ['openai-responses', 'json', { output: [call] }],
    ['openai-responses', 'json', { output: [customToolCall] }],
    ['openai-responses', 'sse', itemAdded],
    ['openai-responses', 'sse', completed],
    ['openai-responses', 'sse', customItemAdded],
    ['openai-responses', 'sse', customCompleted],
    [
      'openai-responses',
      'sse',
      { type: 'response.function_call_arguments.delta', delta: '{}' },
    ],
    ['anthropic-messages', 'json', { type: 'message', content: [block] }],
    [
      'anthropic-messages',
      'json',
      { type: 'message', content: [serverToolBlock] },
    ],
    ['anthropic-messages', 'sse', blockStart],
    ['anthropic-messages', 'sse', serverBlockStart],
    [
      'anthropic-messages',
      'sse',
      {
        type: 'content_block_delta',
        delta: { type: 'input_json_delta', partial_json: '{}' },
      },
    ],
    ['anthropic-messages', 'sse', stop],
    [
      'gemini',
      'json',
      {
        candidates: [
          { finishReason: 'STOP' },
          { content: { parts: [functionPart] } },
        ],
      },
    ],
  ] as const)(
    'rejects isolated %s %s tool markers only for chat (%#)',
    async (protocol, encoding, payload) => {
      const { request, payloads, db } = await loopback((res) => {
        if (encoding === 'json')
          res.setHeader('content-type', 'application/json');
        res.end(encoding === 'sse' ? frame(payload) : JSON.stringify(payload));
      }, protocol);
      const invoke = (taskType: 'chat' | 'prep') =>
        request('/v1/models/invoke', {
          requestId: taskType,
          taskType,
          model: 'local-model',
          messages: [{ role: 'user', content: 'hello' }],
        });
      expect((await invoke('chat')).status).toBe(503);
      expect((await invoke('prep')).status).toBe(200);
      expect(payloads).toHaveLength(2);
      expect(
        db
          .prepare(
            'SELECT task_type,status,error_code FROM model_usage_logs ORDER BY rowid',
          )
          .all(),
      ).toEqual([
        {
          task_type: 'chat',
          status: 'failed',
          error_code: 'HTTP_TOOL_CALL_FORBIDDEN',
        },
        { task_type: 'prep', status: 'succeeded', error_code: null },
      ]);
    },
  );

  describe.each([
    {
      protocol: 'openai-chat',
      text: textFrame,
      tools: `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"test","type":"function","function":{"name":"noop","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n${doneFrame}`,
      done: doneFrame,
    },
    {
      protocol: 'openai-responses',
      text: frame({ type: 'response.output_text.delta', delta: '听见了。' }),
      tools: frame(itemAdded) + frame(completed),
      done: frame({
        type: 'response.completed',
        response: { status: 'completed' },
      }),
    },
    {
      protocol: 'openai-responses',
      text: frame({ type: 'response.output_text.delta', delta: '听见了。' }),
      tools: frame(customItemAdded) + frame(customCompleted),
      done: frame({
        type: 'response.completed',
        response: { status: 'completed' },
      }),
    },
    {
      protocol: 'anthropic-messages',
      text: frame({
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: '听见了。' },
      }),
      tools:
        frame(blockStart) +
        frame({ type: 'content_block_stop' }) +
        frame(stop) +
        frame({ type: 'message_stop' }),
      done: frame({ type: 'message_stop' }),
    },
    {
      protocol: 'anthropic-messages',
      text: frame({
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: '听见了。' },
      }),
      tools:
        frame(serverBlockStart) +
        frame({ type: 'content_block_stop' }) +
        frame(stop) +
        frame({ type: 'message_stop' }),
      done: frame({ type: 'message_stop' }),
    },
    {
      protocol: 'gemini',
      text: frame({
        candidates: [{ content: { parts: [{ text: '听见了。' }] } }],
      }),
      tools: frame({
        candidates: [
          {
            content: { parts: [functionPart] },
            finishReason: 'STOP',
          },
        ],
      }),
      done: frame({ candidates: [{ finishReason: 'STOP' }] }),
    },
  ] as const)('$protocol pure chat', ({ protocol, text, tools, done }) => {
    it.each([false, true])(
      'refuses tool frames without retry or fallback (prior text: %s)',
      async (priorText) => {
        const { request, path, payloads, db } = await loopback(
          (res) => {
            if (priorText) res.write(text);
            res.end(tools);
          },
          protocol,
          true,
        );
        const response = await request(`${path}/messages`, {
          requestId: 'tools',
          model: 'local-model',
          providerId: 'local',
          content: '倾听',
        });
        if (priorText) {
          expect(response.status).toBe(200);
          expect(frames(await response.text())).toMatchObject([
            { type: 'text_delta' },
            { type: 'error', requestId: 'tools' },
          ]);
        } else {
          expect(response.status).toBe(503);
          expect(await response.json()).toMatchObject({
            error: { code: 'MODEL_UNAVAILABLE', retryable: false },
          });
        }
        expect(payloads).toHaveLength(1);
        expect(payloads[0]).not.toHaveProperty('tools');
        expect(
          db.prepare('SELECT role FROM chat_messages ORDER BY rowid').all(),
        ).toEqual([{ role: 'assistant' }, { role: 'user' }]);
        expect(
          db
            .prepare(
              'SELECT provider_id,protocol,status,error_code FROM model_usage_logs',
            )
            .all(),
        ).toEqual([
          {
            provider_id: 'local',
            protocol,
            status: 'failed',
            error_code: 'HTTP_TOOL_CALL_FORBIDDEN',
          },
        ]);
      },
    );
    it('persists normal text and succeeds once', async () => {
      const { request, path, payloads, db } = await loopback(
        (res) => res.end(text + done),
        protocol,
      );
      const response = await request(`${path}/messages`, {
        requestId: 'normal',
        model: 'local-model',
        providerId: 'local',
        content: '倾听',
      });
      expect(response.status).toBe(200);
      expect(frames(await response.text())).toMatchObject([
        { type: 'text_delta', text: '听见了。' },
        { type: 'done', message: { role: 'assistant', content: '听见了。' } },
      ]);
      expect(payloads).toHaveLength(1);
      expect(payloads[0]).not.toHaveProperty('tools');
      expect(
        db.prepare('SELECT protocol,status FROM model_usage_logs').all(),
      ).toEqual([{ protocol, status: 'succeeded' }]);
      expect(
        db
          .prepare(
            'SELECT role,content FROM chat_messages ORDER BY rowid DESC LIMIT 1',
          )
          .get(),
      ).toEqual({ role: 'assistant', content: '听见了。' });
    });
  });

  it('breaks timestamp ties by insertion order for threads and chapter annotations', async () => {
    const { db, request, open } = await fixture();
    const now = clock.toIsoString();
    for (const id of ['zz-first', 'aa-second']) {
      db.prepare(
        `INSERT INTO chat_threads (id,kind,title,created_at,updated_at) VALUES (?,'free_chat','thread',?,?)`,
      ).run(id, now, now);
      db.prepare(
        `INSERT INTO notes (id,book_id,type,body,anchor_kind,chapter_id,created_at,updated_at) VALUES (?,'book','margin',?,'chapter','chapter',?,?)`,
      ).run(id, id, now, now);
    }
    const { threads } = (await (await request('/v1/chat/threads')).json()) as {
      threads: ChatThreadRecord[];
    };
    expect
      .soft(threads.slice(0, 2).map((thread) => thread.id))
      .toEqual(['aa-second', 'zz-first']);
    expect((await open()).openingTrace).toMatchObject({
      noteId: 'aa-second',
      noteBody: 'aa-second',
    });
  });

  it('sends distinct five-genre listening instructions and shared constraints to a real loopback model', async () => {
    const { request, db, open, payloads } = await loopback((res, content) => {
      res.write(textFrame);
      if (content === '流中失败')
        res.write(`data: {"error":{"message":"stream failure"}}\n\n`);
      res.end(doneFrame);
    });
    for (const [genre, distinct] of [
      ['biography', '人物的选择'],
      ['memoir', '记忆与读者自身经历'],
      ['philosophy', '概念、歧义'],
      ['literature', '意象和联想'],
      ['undecided', '不预设体裁'],
    ] as const) {
      db.prepare('UPDATE books SET sub_genre=?').run(genre);
      const thread = await open();
      const content =
        genre === 'memoir' ? '我自己的感受'.repeat(1000) : '我自己的感受';
      const result = await request(`/v1/chat/threads/${thread.id}/messages`, {
        requestId: `genre-${genre}`,
        content,
        model: 'local-model',
      });
      expect(result.status).toBe(200);
      expect(await result.text()).toContain('event: done');
      expect(payloads.at(-1)?.messages.at(-1)?.content).toBe(content);
      expect(payloads.at(-1)).not.toHaveProperty('tools');
      const system = payloads
        .at(-1)!
        .messages.find((message) => message.role === 'system')!.content;
      expect(system).toContain(distinct);
      expect(system).toContain('最多提出一个开放问题');
      expect(system).toContain('不自动结束对话，不限制对话轮数或回复长度');
      expect(system).toContain('不请求或调用任何工具');
      expect(system).toContain('不替读者写体悟卡');
    }
    expect(payloads).toHaveLength(5);
    expect(
      new Set(payloads.map((payload) => payload.messages[0]!.content)).size,
    ).toBe(5);
    const thread = await open();
    const failed = await request(`/v1/chat/threads/${thread.id}/messages`, {
      requestId: ' stream ',
      content: '流中失败',
      model: 'local-model',
    });
    expect(failed.status).toBe(200);
    expect(frames(await failed.text())).toMatchObject([
      { type: 'text_delta' },
      { type: 'error', requestId: 'stream' },
    ]);
    expect(
      db
        .prepare(
          'SELECT role FROM chat_messages WHERE thread_id=? ORDER BY rowid',
        )
        .all(thread.id),
    ).toEqual([{ role: 'assistant' }, { role: 'user' }]);
  });

  const thoughtFrame = (text: string) =>
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: text } }] })}\n\n`;

  it('streams and persists thought across free chat, selection query and reflective dialogue plus restart', async () => {
    const thought = '先分析问题，再组织回答。';
    const { request, db, thread, reopen, payloads } = await loopback((res) => {
      res.write(thoughtFrame('先分析问题，'));
      res.write(thoughtFrame('再组织回答。'));
      res.write(textFrame);
      res.end(doneFrame);
    });
    async function send(
      path: string,
      requestId: string,
      content: string,
      extra: Record<string, unknown> = {},
    ) {
      const response = await request(path, {
        requestId,
        content,
        model: 'local-model',
        ...extra,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain(
        'text/event-stream',
      );
      const events = frames(await response.text());
      expect(events.map((event) => event.type)).toEqual([
        'thought_delta',
        'thought_delta',
        'text_delta',
        'done',
      ]);
      expect(
        events
          .filter((event) => event.type === 'thought_delta')
          .map((event) => event.text ?? '')
          .join(''),
      ).toBe(thought);
      expect(events[2]?.type).toBe('text_delta');
      expect(events[2]?.text).toBeTruthy();
      const done = events.at(-1)!;
      expect(done.message?.thought).toBe(thought);
      return done.message!;
    }
    const reflective = await send(
      `/v1/chat/threads/${thread.id}/messages`,
      'reflective-thought',
      '我想到自己的一次经历。',
    );
    const free = await freeThread(request);
    const freeMessage = await send(
      `/v1/chat/threads/${free.id}/messages`,
      'free-thought',
      '自由对话里也要看到思考。',
    );
    const selection = await send(
      '/v1/books/book/selection-query',
      'selection-thought',
      '原来句子里的重要内容',
      { physicalPage: 1 },
    );
    expect(payloads).toHaveLength(3);
    for (const id of [thread.id, free.id, selection.threadId]) {
      const rows = db
        .prepare(
          'SELECT role,thought FROM chat_messages WHERE thread_id=? ORDER BY rowid',
        )
        .all(id) as Array<{ role: string; thought: string | null }>;
      expect(rows.at(-1), id).toEqual({
        role: 'assistant',
        thought,
      });
      expect(
        rows.slice(0, -1).every((row) => row.thought === null),
        id,
      ).toBe(true);
    }
    expect(reflective.thought).toBe(thought);
    expect(freeMessage.thought).toBe(thought);
    const reopened = await reopen();
    expect(
      reopened
        .prepare(
          "SELECT DISTINCT thought FROM chat_messages WHERE role='assistant' AND thought IS NOT NULL",
        )
        .all(),
    ).toEqual([{ thought }]);
    for (const id of [thread.id, free.id, selection.threadId]) {
      const history = (await (
        await request(`/v1/chat/threads/${id}`)
      ).json()) as { messages: ChatMessageRecord[] };
      expect(history.messages.at(-1), id).toMatchObject({
        role: 'assistant',
        content: '听见了。',
        thought,
      });
    }
  });

  it('stores null thought when the model emits no reasoning', async () => {
    const { request, db, thread } = await loopback((res) =>
      res.end(textFrame + doneFrame),
    );
    const response = await request(`/v1/chat/threads/${thread.id}/messages`, {
      requestId: 'no-thought',
      content: '普通回复也可以。',
      model: 'local-model',
    });
    expect(response.status).toBe(200);
    const events = frames(await response.text());
    expect(events.map((event) => event.type)).toEqual(['text_delta', 'done']);
    expect(events.at(-1)?.message?.thought).toBeNull();
    expect(
      db
        .prepare(
          "SELECT thought FROM chat_messages WHERE request_id='no-thought'",
        )
        .get(),
    ).toEqual({ thought: null });
  });

  it('cancels mid-thought without persisting a partial assistant message and retries cleanly', async () => {
    const hold = holdRequest<ServerResponse, string>();
    let calls = 0;
    const { request, db, path } = await loopback((res) => {
      calls++;
      if (calls === 1) {
        res.write(thoughtFrame('正在思考，'));
        void hold.handle(res).then((tail) => {
          if (!res.destroyed) res.end(tail);
        });
        return;
      }
      res.write(thoughtFrame('重新思考完成。'));
      res.write(textFrame);
      res.end(doneFrame);
    });
    const body = {
      requestId: 'cancel-thought',
      content: '继续这段对话。',
      model: 'local-model',
    };
    const pending = request(`${path}/messages`, body);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const canceled = await request(`${path}/cancel`, {
      requestId: 'cancel-thought',
    });
    expect(canceled.status).toBe(200);
    expect(await canceled.json()).toMatchObject({
      canceled: true,
      requestId: 'cancel-thought',
    });
    const raw = await response.text();
    const events = frames(raw);
    expect(events).toEqual([
      { type: 'thought_delta', text: '正在思考，' },
      { type: 'canceled', requestId: 'cancel-thought' },
    ]);
    expect(raw).not.toContain('event: done');
    hold.release(doneFrame);
    const threadId = path.split('/').at(-1)!;
    const afterCancel = db
      .prepare(
        'SELECT role,content,thought FROM chat_messages WHERE thread_id=? ORDER BY rowid',
      )
      .all(threadId) as Array<{
      role: string;
      content: string;
      thought: string | null;
    }>;
    expect(afterCancel.at(-1)).toEqual({
      role: 'user',
      content: body.content,
      thought: null,
    });
    expect(
      afterCancel.some(
        (row) =>
          row.role === 'assistant' &&
          (row.content === '听见了。' || row.thought !== null),
      ),
    ).toBe(false);
    const retry = await request(`${path}/messages`, body);
    expect(retry.status).toBe(200);
    const retried = frames(await retry.text());
    expect(retried.map((event) => event.type)).toEqual([
      'thought_delta',
      'text_delta',
      'done',
    ]);
    expect(retried.at(-1)?.message?.thought).toBe('重新思考完成。');
    const afterRetry = db
      .prepare(
        'SELECT role,content,thought FROM chat_messages WHERE thread_id=? ORDER BY rowid',
      )
      .all(threadId);
    expect(afterRetry).toHaveLength(afterCancel.length + 1);
    expect(afterRetry.at(-1)).toEqual({
      role: 'assistant',
      content: '听见了。',
      thought: '重新思考完成。',
    });
  });

  it('clears persisted thought when a sourced book is permanently purged', async () => {
    const { request, db, server } = await loopback((res) =>
      res.end(textFrame + doneFrame),
    );
    const thread = await freeThread(request);
    db.prepare(
      `INSERT INTO chat_messages (id,thread_id,role,content,thought,citations_json,jump_cards_json,web_sources_json,model_meta_json,created_at)
       VALUES ('cited',?,'assistant','引用这本书的回答','不应保留的思考','[]','[]','[]',?,'now')`,
    ).run(thread.id, JSON.stringify({ sources: { bookIds: ['book'] } }));
    db.exec("UPDATE books SET deleted_at='expired', purge_after_ms=1");
    expect(server.purgeExpiredBooks().purgedBookIds).toEqual(['book']);
    expect(
      db
        .prepare("SELECT content,thought FROM chat_messages WHERE id='cited'")
        .get(),
    ).toEqual({ content: '引用的书籍已永久删除', thought: null });
  });

  it('filters chat threads by bookId and keeps library threads out of book lists', async () => {
    const { request, db, thread } = await fixture();
    db.prepare(
      `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at)
       SELECT 'other','other-hash','第二本书',original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at FROM books WHERE id='book'`,
    ).run();
    const bookThread = await freeThread(request, 'book');
    const otherThread = await freeThread(request, 'other');
    const libraryThread = await freeThread(request);
    expect(
      db.prepare('SELECT id FROM books WHERE id=?').get('other'),
    ).toBeTruthy();
    const bookList = await request('/v1/chat/threads?bookId=book');
    expect(bookList.status).toBe(200);
    expect(
      ((await bookList.json()) as { threads: ChatThreadRecord[] }).threads
        .map((item) => item.id)
        .sort(),
    ).toEqual([thread.id, bookThread.id].sort());
    const otherList = await request('/v1/chat/threads?bookId=other');
    expect(otherList.status).toBe(200);
    expect(
      ((await otherList.json()) as { threads: ChatThreadRecord[] }).threads.map(
        (item) => item.id,
      ),
    ).toEqual([otherThread.id]);
    const allList = await request('/v1/chat/threads');
    expect(allList.status).toBe(200);
    expect(
      ((await allList.json()) as { threads: ChatThreadRecord[] }).threads
        .map((item) => item.id)
        .sort(),
    ).toEqual(
      [thread.id, bookThread.id, otherThread.id, libraryThread.id].sort(),
    );
    expect((await request('/v1/chat/threads?bookId=')).status).toBe(400);
    expect(
      (await request('/v1/chat/threads?bookId=book&bookId=other')).status,
    ).toBe(400);
  });

  it('cancels an active stream before deleting its thread and preserves saved insight cards', async () => {
    const hold = holdRequest<ServerResponse, string>();
    let upstreamClosed = false;
    const { request, db, thread, payloads } = await loopback((response) => {
      const controller = new AbortController();
      response.on('close', () => {
        if (!response.writableEnded) {
          upstreamClosed = true;
          controller.abort();
        }
      });
      response.write(textFrame);
      void hold.handle(response, controller.signal).then(
        (tail) => {
          if (!response.destroyed) response.end(tail);
        },
        () => undefined,
      );
    });
    db.prepare(
      `INSERT INTO chat_messages (id,thread_id,role,content,citations_json,jump_cards_json,web_sources_json,created_at) VALUES ('reader',?,'user','我的体悟','[]','[]','[]',?)`,
    ).run(thread.id, clock.toIsoString());
    const saved = await request(`/v1/chat/threads/${thread.id}/save-insight`, {
      messageId: 'reader',
    });
    expect(saved.status).toBe(201);
    const insight = (
      (await saved.json()) as {
        note: { id: string; type: string; body: string };
      }
    ).note;
    expect(insight).toMatchObject({ type: 'insight', body: '我的体悟' });
    const stream = request(`/v1/chat/threads/${thread.id}/messages`, {
      requestId: 'delete-during-stream',
      content: '继续生成',
      model: 'local-model',
    });
    await hold.started;
    expect(payloads).toHaveLength(1);
    expect(
      db
        .prepare(
          "SELECT count(*) AS count FROM chat_messages WHERE thread_id=? AND role='user'",
        )
        .get(thread.id)?.count,
    ).toBe(2);
    const deleted = await request(
      `/v1/chat/threads/${thread.id}`,
      undefined,
      'DELETE',
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deletedThreadId: thread.id });
    await hold.canceled;
    expect(upstreamClosed).toBe(true);
    const raw = await (await stream).text();
    expect(raw).not.toContain('event: done');
    expect(
      db.prepare('SELECT 1 FROM chat_threads WHERE id=?').get(thread.id),
    ).toBeUndefined();
    expect(
      db
        .prepare(
          'SELECT count(*) AS count FROM chat_messages WHERE thread_id=?',
        )
        .get(thread.id)?.count,
    ).toBe(0);
    expect(
      db
        .prepare('SELECT id,book_id,type,body FROM notes WHERE id=?')
        .get(insight.id),
    ).toEqual({
      id: insight.id,
      book_id: 'book',
      type: 'insight',
      body: '我的体悟',
    });
    const fetched = await request(`/v1/notes/${insight.id}`);
    expect(fetched.status).toBe(200);
    expect(
      ((await fetched.json()) as { note: { id: string; body: string } }).note,
    ).toMatchObject({ id: insight.id, body: '我的体悟' });
    expect(
      (await request(`/v1/chat/threads/${thread.id}`, undefined, 'DELETE'))
        .status,
    ).toBe(404);
  });

  it('releases the gateway provider slot to zero after an SSE client disconnects mid-stream', async () => {
    const hold = holdRequest<ServerResponse, string>();
    let upstreamClosed = false;
    const { server, url, thread } = await loopback((response) => {
      const controller = new AbortController();
      response.on('close', () => {
        if (!response.writableEnded) {
          upstreamClosed = true;
          controller.abort();
        }
      });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(textFrame);
      void hold.handle(response, controller.signal).then(
        (tail) => {
          if (!response.destroyed) response.end(tail);
        },
        () => undefined,
      );
    });

    const clientController = new AbortController();
    const responsePromise = fetch(
      `${url}/v1/chat/threads/${thread.id}/messages`,
      {
        method: 'POST',
        headers,
        signal: clientController.signal,
        body: JSON.stringify({
          requestId: 'client-disconnect-slot-release',
          content: '慢流断连测试',
          model: 'local-model',
        }),
      },
    );

    await hold.started;
    const response = await responsePromise;
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);

    const gateway = server.getGatewayService()!;
    expect(
      Object.values(gateway.getConcurrencySnapshot().activeByProvider).reduce(
        (sum, count) => sum + count,
        0,
      ),
    ).toBe(1);

    clientController.abort();
    await reader.cancel().catch(() => undefined);
    await hold.canceled;
    expect(upstreamClosed).toBe(true);

    // Wait briefly for server res.once('close') -> gateway finally -> permit.release().
    const deadline = Date.now() + 1000;
    while (
      Object.keys(gateway.getConcurrencySnapshot().activeByProvider).length >
        0 &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(gateway.getConcurrencySnapshot().activeByProvider).toEqual({});
    expect(gateway.getConcurrencySnapshot().queued).toBe(0);
  });

  it('generates 1-2 web search queries via fast tier, deduplicates parallel results, emits SSE web_search, persists metadata and keeps book/note retrieval on original question', async () => {
    const context = await fixture(0);
    const { request, db, reopen } = context;
    const llmPayloads: Array<{
      model: string;
      tools?: unknown;
      messages: Array<{ role: string; content: string }>;
    }> = [];
    const searchQueries: string[] = [];
    const embeddingInputs: string[] = [];
    let inflightSearches = 0;
    let maxParallelSearches = 0;
    let releaseFirstSearch: (() => void) | undefined;
    const bothInFlight = new Promise<void>((resolve) => {
      releaseFirstSearch = resolve;
    });

    const longQuery = '比较一 ' + '超'.repeat(140);
    const expectedQuery1 = Array.from(longQuery).slice(0, 128).join('');
    const expectedQuery2 = '认知革命 农业革命 差异';

    const llmUpstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as {
        model: string;
        tools?: unknown;
        messages: Array<{ role: string; content: string }>;
      };
      llmPayloads.push(payload);
      res.setHeader('content-type', 'text/event-stream');
      const system = payload.messages[0]?.content ?? '';
      if (system.includes('web-search-query')) {
        const json = JSON.stringify({
          queries: [longQuery, expectedQuery2, '第三条应被丢弃'],
        });
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: json } }], usage: { prompt_tokens: 12, completion_tokens: 8 } })}\n\n${doneFrame}`,
        );
        return;
      }
      res.end(
        textFrame.replace('听见了。', '综合来源 [W1] [W2] [W3] [W4]。') +
          doneFrame,
      );
    });
    upstreams.push(llmUpstream);
    await new Promise<void>((resolve) =>
      llmUpstream.listen(0, '127.0.0.1', resolve),
    );
    const llmBaseUrl = `http://127.0.0.1:${(llmUpstream.address() as AddressInfo).port}/v1`;

    const searchUpstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        query?: string;
        input?: string;
      };
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/embeddings') {
        embeddingInputs.push(body.input ?? '');
        res.end(JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }));
        return;
      }
      const query = body.query ?? '';
      searchQueries.push(query);
      inflightSearches += 1;
      maxParallelSearches = Math.max(maxParallelSearches, inflightSearches);
      if (inflightSearches === 2) releaseFirstSearch?.();
      else
        await Promise.race([
          bothInFlight,
          new Promise((r) => setTimeout(r, 400)),
        ]);
      inflightSearches -= 1;
      if (query === expectedQuery1) {
        res.end(
          JSON.stringify({
            results: [
              {
                title: '结果一',
                url: 'https://example.org/shared/?b=2&a=1#section',
                snippet: '共享摘要一',
              },
              {
                title: '结果二',
                url: 'https://example.org/only-q1',
                snippet: '仅来自词一',
              },
              {
                title: '结果三',
                url: 'https://example.org/q1-extra',
                snippet: '词一额外结果',
              },
            ],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          results: [
            {
              title: '重复规范URL',
              url: 'https://EXAMPLE.ORG/shared?a=1&b=2',
              snippet: '应被去重',
            },
            {
              title: '结果四',
              url: 'https://example.org/only-q2',
              snippet: '仅来自词二',
            },
            {
              title: '结果五',
              url: 'https://example.org/q2-extra',
              snippet: '词二额外结果',
            },
          ],
        }),
      );
    });
    upstreams.push(searchUpstream);
    await new Promise<void>((resolve) =>
      searchUpstream.listen(0, '127.0.0.1', resolve),
    );
    const searchBaseUrl = `http://127.0.0.1:${(searchUpstream.address() as AddressInfo).port}`;

    expect(
      (
        await request('/v1/providers', {
          id: 'multi',
          displayName: 'Multi Tier',
          defaultProtocol: 'openai-chat',
          baseUrl: llmBaseUrl,
          apiKey: 'multi-tier-test-key-high-entropy-123456789',
        })
      ).status,
    ).toBe(201);
    const fastCreated = await request('/v1/models', {
      providerId: 'multi',
      modelId: 'fast-model',
      tier: 'fast',
      contextWindow: 32000,
      maxOutput: 4096,
      reasoningLevels: ['low'],
    });
    expect(fastCreated.status).toBe(201);
    const fastModelId = (
      (await fastCreated.json()) as { model: { id: string } }
    ).model.id;
    const standardCreated = await request('/v1/models', {
      providerId: 'multi',
      modelId: 'chat-model',
      tier: 'standard',
      contextWindow: 32000,
      maxOutput: 4096,
      reasoningLevels: ['low'],
    });
    expect(standardCreated.status).toBe(201);
    const standardModelId = (
      (await standardCreated.json()) as { model: { id: string } }
    ).model.id;
    expect(
      (
        await request(
          '/v1/models/routing-defaults',
          {
            slots: [
              { tier: 'fast', catalogModelId: fastModelId },
              { tier: 'standard', catalogModelId: standardModelId },
            ],
          },
          'PUT',
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await request(
          '/v1/settings/embedding',
          {
            preset: 'custom',
            baseUrl: `${searchBaseUrl}/v1`,
            modelId: 'vector',
            dimensions: 64,
            apiKey: randomUUID(),
            enabled: true,
            isLocal: false,
          },
          'PATCH',
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await request('/v1/settings/web-search', {
          preset: 'deepseek-search',
          baseUrl: searchBaseUrl,
          apiKey: randomUUID(),
          enabled: true,
          isDefault: true,
        })
      ).status,
    ).toBe(201);

    const thread = await freeThread(request, 'book');
    db.prepare(
      `UPDATE chat_threads SET selection_context_json=? WHERE id=?`,
    ).run(
      JSON.stringify({ content: '选段中的核心论证', physicalPage: 1 }),
      thread.id,
    );
    // Insert a legacy assistant message without webSearchQueries to verify backward compatibility
    db.prepare(
      `INSERT INTO chat_messages (id,thread_id,role,content,citations_json,jump_cards_json,web_sources_json,model_meta_json,created_at)
       VALUES ('legacy-u',?,'user','之前的问题','[]','[]','[]',NULL,'2026-12-14T11:59:00.000Z'),
              ('legacy-a',?,'assistant','之前的回答','[]','[]','[]',?,'2026-12-14T11:59:01.000Z')`,
    ).run(
      thread.id,
      thread.id,
      JSON.stringify({
        sources: { bookIds: ['book'], noteIds: [], noteBookIds: [] },
      }),
    );

    const question = '这两个观点和当前选段有什么区别？';
    const res = await request(`/v1/chat/threads/${thread.id}/messages`, {
      requestId: 'ai-web-search-1',
      content: question,
      physicalPage: 1,
      scope: 'book',
      useWebSearch: true,
    });
    expect(res.status).toBe(200);
    const events = frames(await res.text());
    const webSearchIndex = events.findIndex(
      (event) => event.type === 'web_search',
    );
    const textIndex = events.findIndex((event) => event.type === 'text_delta');
    expect(webSearchIndex).toBeGreaterThanOrEqual(0);
    expect(textIndex).toBeGreaterThan(webSearchIndex);
    expect(events[webSearchIndex]).toEqual({
      type: 'web_search',
      queries: [expectedQuery1, expectedQuery2],
    });
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    expect(done?.message?.webSearchQueries).toEqual([
      expectedQuery1,
      expectedQuery2,
    ]);
    // Verify fast tier used for query generation and local search rewrite, standard tier for main chat, tool_call = 0
    const localRewritePayload = llmPayloads.find((item) =>
      item.messages[0]?.content.includes('local-search-query.v1'),
    );
    const webQueryPayload = llmPayloads.find((item) =>
      item.messages[0]?.content.includes('web-search-query'),
    );
    const chatPayload = llmPayloads.find((item) => item.model === 'chat-model');
    expect(llmPayloads).toHaveLength(3);
    expect(localRewritePayload?.model).toBe('fast-model');
    expect(localRewritePayload).not.toHaveProperty('tools');
    expect(webQueryPayload?.model).toBe('fast-model');
    expect(webQueryPayload).not.toHaveProperty('tools');
    expect(chatPayload?.model).toBe('chat-model');
    expect(chatPayload).not.toHaveProperty('tools');
    const queryGenUserText = webQueryPayload?.messages.at(-1)?.content ?? '';
    expect(queryGenUserText).toContain('合成体悟书');
    expect(queryGenUserText).toContain('第一章');
    expect(queryGenUserText).toContain('选段中的核心论证');
    expect(queryGenUserText).toContain('之前的问题');
    // Parallel execution + deduplication + 4-result cap
    expect(maxParallelSearches).toBe(2);
    expect(searchQueries.sort()).toEqual(
      [expectedQuery1, expectedQuery2].sort(),
    );
    expect(done?.message?.webSources).toHaveLength(4);
    expect(done?.message?.webSources.map((item) => item.marker)).toEqual([
      '[W1]',
      '[W2]',
      '[W3]',
      '[W4]',
    ]);
    expect(
      done?.message?.webSources.filter((item) => item.title === '重复规范URL'),
    ).toHaveLength(0);
    expect(
      done?.message?.webSources.some(
        (item) => item.url === 'https://example.org/only-q2',
      ),
    ).toBe(true);
    // Book retrieval stayed on original question
    expect(embeddingInputs).toContain(question);
    expect(embeddingInputs).not.toContain(expectedQuery2);

    // Persisted on thread reload and across server restart, while legacy message omits webSearchQueries
    await reopen();
    const reloaded = (await (
      await request(`/v1/chat/threads/${thread.id}`)
    ).json()) as { messages: ChatMessageRecord[] };
    const legacy = reloaded.messages.find((item) => item.id === 'legacy-a');
    expect(legacy?.webSearchQueries).toBeUndefined();
    const persisted = reloaded.messages.at(-1);
    expect(persisted?.webSearchQueries).toEqual([
      expectedQuery1,
      expectedQuery2,
    ]);
  });

  it('falls back from unavailable fast tier to current session model, falls back to truncated question on query-gen failure, and enforces A12 isolation', async () => {
    let queryGenBehavior: 'ok' | 'error' | 'invalid-json' = 'ok';
    const llmPayloads: Array<{
      model: string;
      tools?: unknown;
      messages: Array<{ role: string; content: string }>;
    }> = [];
    const searchQueries: string[] = [];

    const context = await fixture(0);
    const { request, db } = context;

    const llmUpstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as {
        model: string;
        tools?: unknown;
        messages: Array<{ role: string; content: string }>;
      };
      llmPayloads.push(payload);
      const system = payload.messages[0]?.content ?? '';
      if (system.includes('web-search-query')) {
        if (queryGenBehavior === 'error') {
          res.writeHead(502).end('upstream query gen error');
          return;
        }
        res.setHeader('content-type', 'text/event-stream');
        const content =
          queryGenBehavior === 'invalid-json'
            ? 'not valid json at all'
            : JSON.stringify({ queries: ['会话回退精准检索词'] });
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n${doneFrame}`,
        );
        return;
      }
      res.setHeader('content-type', 'text/event-stream');
      res.end(textFrame.replace('听见了。', '基于网页回答 [W1]。') + doneFrame);
    });
    upstreams.push(llmUpstream);
    await new Promise<void>((resolve) =>
      llmUpstream.listen(0, '127.0.0.1', resolve),
    );
    const llmBaseUrl = `http://127.0.0.1:${(llmUpstream.address() as AddressInfo).port}/v1`;

    const searchUpstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        query: string;
      };
      searchQueries.push(body.query);
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          results: [
            {
              title: '回退搜索结果',
              url: 'https://example.org/fallback',
              snippet: '摘要',
            },
          ],
        }),
      );
    });
    upstreams.push(searchUpstream);
    await new Promise<void>((resolve) =>
      searchUpstream.listen(0, '127.0.0.1', resolve),
    );
    const searchBaseUrl = `http://127.0.0.1:${(searchUpstream.address() as AddressInfo).port}`;

    // Register ONLY a standard-tier model (no fast-tier model available)
    expect(
      (
        await request('/v1/providers', {
          id: 'std-only',
          displayName: 'Standard Only',
          defaultProtocol: 'openai-chat',
          baseUrl: llmBaseUrl,
          apiKey: 'std-only-test-key-high-entropy-123456789',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await request('/v1/models', {
          providerId: 'std-only',
          modelId: 'session-model',
          tier: 'standard',
          contextWindow: 32000,
          maxOutput: 4096,
          reasoningLevels: ['low'],
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await request('/v1/settings/web-search', {
          preset: 'deepseek-search',
          baseUrl: searchBaseUrl,
          apiKey: randomUUID(),
          enabled: true,
          isDefault: true,
        })
      ).status,
    ).toBe(201);

    // 1. Unauthorized book: fast unavailable -> falls back to session-model, and A12 isolates unauthorized book metadata/selection
    db.exec(`INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,allow_outbound_content,page_count,import_status,created_at,updated_at)
      SELECT 'secret-book','secret-hash','机密书名不可外发',original_filename,file_size_bytes,original_pdf_path,reading_mode,0,page_count,import_status,created_at,updated_at FROM books WHERE id='book';
      INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
      VALUES ('secret-ch','secret-book',0,'机密章节标题',1,1,1,'1','1','outline',1,'now');
      INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,height,extracted_at)
      VALUES ('secret-book',1,'native','1','机密正文内容不可外发','[]',1,10,850,'now');`);

    const secretThread = await freeThread(request, 'secret-book');
    db.prepare(
      `UPDATE chat_threads SET selection_context_json=? WHERE id=?`,
    ).run(
      JSON.stringify({ content: '机密选段不可外发', physicalPage: 1 }),
      secretThread.id,
    );

    const res1 = await request(`/v1/chat/threads/${secretThread.id}/messages`, {
      requestId: 'fallback-session-a12',
      content: '现代认知心理学如何评价工作记忆容量？',
      model: 'session-model',
      physicalPage: 1,
      scope: 'book',
      useWebSearch: true,
    });
    expect(res1.status).toBe(200);
    const events1 = frames(await res1.text());
    expect(events1.find((e) => e.type === 'web_search')).toEqual({
      type: 'web_search',
      queries: ['会话回退精准检索词'],
    });
    expect(events1.at(-1)?.message?.webSearchQueries).toEqual([
      '会话回退精准检索词',
    ]);
    expect(searchQueries).toEqual(['会话回退精准检索词']);
    expect(llmPayloads[0]?.model).toBe('session-model');
    expect(llmPayloads[0]).not.toHaveProperty('tools');
    expect(JSON.stringify(llmPayloads[0])).not.toMatch(
      /机密书名不可外发|机密章节标题|机密正文内容不可外发|机密选段不可外发/,
    );

    // 2. Query-gen model returns 502 error -> silently falls back to truncated original question (<= 128 code points)
    queryGenBehavior = 'error';
    const veryLongQuestion = '长问题前缀😀' + '字'.repeat(160);
    const expectedTruncated = Array.from(veryLongQuestion)
      .slice(0, 128)
      .join('');
    const res2 = await request(`/v1/chat/threads/${secretThread.id}/messages`, {
      requestId: 'fallback-on-error',
      content: veryLongQuestion,
      model: 'session-model',
      useWebSearch: true,
    });
    expect(res2.status).toBe(200);
    const events2 = frames(await res2.text());
    expect(events2.find((e) => e.type === 'web_search')).toEqual({
      type: 'web_search',
      queries: [expectedTruncated],
    });
    expect(events2.at(-1)?.type).toBe('done');
    expect(events2.at(-1)?.message?.webSearchQueries).toEqual([
      expectedTruncated,
    ]);
    expect(searchQueries.at(-1)).toBe(expectedTruncated);

    // 3. Query-gen model returns invalid JSON -> silently falls back to truncated original question
    queryGenBehavior = 'invalid-json';
    const res3 = await request(`/v1/chat/threads/${secretThread.id}/messages`, {
      requestId: 'fallback-on-bad-json',
      content: '短问题兜底',
      model: 'session-model',
      useWebSearch: true,
    });
    expect(res3.status).toBe(200);
    const events3 = frames(await res3.text());
    expect(events3.find((e) => e.type === 'web_search')).toEqual({
      type: 'web_search',
      queries: ['短问题兜底'],
    });
    expect(events3.at(-1)?.type).toBe('done');
    expect(events3.at(-1)?.message?.webSearchQueries).toEqual(['短问题兜底']);
  });

  it('returns 403 and makes zero web search requests when book outbound consent or allow_ai_read_notes is revoked during query generation', async () => {
    const context = await fixture(0);
    const { request, db } = context;
    let searchCalls = 0;
    let queryGenEntered: (() => void) | undefined;
    let releaseQueryGen: (() => void) | undefined;
    let waitForQueryGen = new Promise<void>((resolve) => {
      queryGenEntered = resolve;
    });
    let holdQueryGen = new Promise<void>((resolve) => {
      releaseQueryGen = resolve;
    });
    const resetBarrier = () => {
      waitForQueryGen = new Promise<void>((resolve) => {
        queryGenEntered = resolve;
      });
      holdQueryGen = new Promise<void>((resolve) => {
        releaseQueryGen = resolve;
      });
    };

    const llmUpstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as {
        messages: Array<{ role: string; content: string }>;
      };
      const system = payload.messages[0]?.content ?? '';
      res.setHeader('content-type', 'text/event-stream');
      if (system.includes('web-search-query')) {
        queryGenEntered?.();
        await holdQueryGen;
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ queries: ['不应发起的检索'] }) } }] })}\n\n${doneFrame}`,
        );
        return;
      }
      res.end(textFrame + doneFrame);
    });
    upstreams.push(llmUpstream);
    await new Promise<void>((resolve) =>
      llmUpstream.listen(0, '127.0.0.1', resolve),
    );
    const llmBaseUrl = `http://127.0.0.1:${(llmUpstream.address() as AddressInfo).port}/v1`;

    const searchUpstream = createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain
      }
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/embeddings') {
        res.end(JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }));
        return;
      }
      searchCalls += 1;
      res.end(
        JSON.stringify({
          results: [
            {
              title: '不应被调用',
              url: 'https://example.org/should-not-happen',
              snippet: 'blocked',
            },
          ],
        }),
      );
    });
    upstreams.push(searchUpstream);
    await new Promise<void>((resolve) =>
      searchUpstream.listen(0, '127.0.0.1', resolve),
    );
    const searchBaseUrl = `http://127.0.0.1:${(searchUpstream.address() as AddressInfo).port}`;

    expect(
      (
        await request('/v1/providers', {
          id: 'revoke-provider',
          displayName: 'Revoke Test',
          defaultProtocol: 'openai-chat',
          baseUrl: llmBaseUrl,
          apiKey: 'revoke-test-key-high-entropy-1234567890',
        })
      ).status,
    ).toBe(201);
    const fastCreated = await request('/v1/models', {
      providerId: 'revoke-provider',
      modelId: 'fast-model',
      tier: 'fast',
      contextWindow: 32000,
      maxOutput: 4096,
      reasoningLevels: ['low'],
    });
    expect(fastCreated.status).toBe(201);
    const fastModelId = (
      (await fastCreated.json()) as { model: { id: string } }
    ).model.id;
    const standardCreated = await request('/v1/models', {
      providerId: 'revoke-provider',
      modelId: 'chat-model',
      tier: 'standard',
      contextWindow: 32000,
      maxOutput: 4096,
      reasoningLevels: ['low'],
    });
    expect(standardCreated.status).toBe(201);
    const standardModelId = (
      (await standardCreated.json()) as { model: { id: string } }
    ).model.id;
    expect(
      (
        await request(
          '/v1/models/routing-defaults',
          {
            slots: [
              { tier: 'fast', catalogModelId: fastModelId },
              { tier: 'standard', catalogModelId: standardModelId },
            ],
          },
          'PUT',
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await request('/v1/settings/web-search', {
          preset: 'deepseek-search',
          baseUrl: searchBaseUrl,
          apiKey: randomUUID(),
          enabled: true,
          isDefault: true,
        })
      ).status,
    ).toBe(201);

    // Case 1: revoke book outbound consent while query generation is in flight.
    const bookThread = await freeThread(request, 'book');
    const bookPending = request(`/v1/chat/threads/${bookThread.id}/messages`, {
      requestId: 'revoke-book-in-flight',
      content: '关于本书的联网问题',
      physicalPage: 1,
      scope: 'book',
      useWebSearch: true,
    });
    await waitForQueryGen;
    db.prepare(
      "UPDATE books SET allow_outbound_content=0 WHERE id='book'",
    ).run();
    releaseQueryGen?.();
    const bookRes = await bookPending;
    expect(bookRes.status).toBe(403);
    expect(searchCalls).toBe(0);

    // Case 2: revoke allow_ai_read_notes while query generation is in flight on a thread with note history.
    resetBarrier();
    db.prepare(
      "UPDATE books SET allow_outbound_content=1 WHERE id='book'",
    ).run();
    db.prepare(
      'UPDATE runtime_settings SET allow_ai_read_notes=1 WHERE id=1',
    ).run();
    db.prepare(
      `INSERT INTO notes (id,book_id,type,body,anchor_kind,chapter_id,created_at,updated_at)
       VALUES ('hist-note','book','margin','历史笔记内容','chapter','chapter','now','now')`,
    ).run();
    const noteThread = await freeThread(request, 'book');
    db.prepare(
      `INSERT INTO chat_messages (id,thread_id,role,content,citations_json,jump_cards_json,web_sources_json,model_meta_json,created_at)
       VALUES ('nu',?,'user','之前的问题','[]','[]','[]',NULL,'2026-12-14T11:59:00.000Z'),
              ('na',?,'assistant','基于笔记的回答','[]','[]','[]',?,'2026-12-14T11:59:01.000Z')`,
    ).run(
      noteThread.id,
      noteThread.id,
      JSON.stringify({
        sources: {
          bookIds: [],
          noteIds: ['hist-note'],
          noteBookIds: ['book'],
        },
      }),
    );
    const notePending = request(`/v1/chat/threads/${noteThread.id}/messages`, {
      requestId: 'revoke-notes-in-flight',
      content: '关于笔记的联网问题',
      physicalPage: 1,
      scope: 'book',
      useNoteSearch: true,
      useWebSearch: true,
    });
    await waitForQueryGen;
    db.prepare(
      'UPDATE runtime_settings SET allow_ai_read_notes=0 WHERE id=1',
    ).run();
    releaseQueryGen?.();
    const noteRes = await notePending;
    expect(noteRes.status).toBe(403);
    expect(searchCalls).toBe(0);
  });
});

describe('reflective real ACP chat lifecycle', () => {
  it('runs selection and free chat through the mock ACP pure chat guardrail', async () => {
    const { request, model, prompts, basePrompts, cancels, db } =
      await acpFixture();
    const selected = frames(
      await (
        await request('/v1/books/book/selection-query', {
          model,
          requestId: 'acp-select',
          physicalPage: 1,
          content: '这里是八个字以上',
        })
      ).text(),
    ).at(-1)?.message;
    expect(selected?.modelMeta?.providerId).toBe('mock');
    const { thread } = (await (
      await request(`/v1/chat/threads/${selected!.threadId}/fork-free-chat`, {})
    ).json()) as { thread: ChatThreadRecord };
    const send = (content: string, requestId: string) =>
      request(`/v1/chat/threads/${thread.id}/messages`, {
        model,
        content,
        requestId,
      });
    expect(await (await send('原来', 'acp-free')).text()).toContain(
      'event: done',
    );
    // selection (1) + free-chat local-search-query (1) + free-chat (1)
    expect(prompts()).toHaveLength(basePrompts + 3);
    expect(cancels()).toHaveLength(0);
    const blocked = await send('CHAT_TOOL_CALL', 'acp-tool');
    expect(await blocked.text()).not.toContain('event: done');
    // + local-search-query (1, canceled by guardrail) + free-chat (1, canceled by guardrail)
    expect(prompts()).toHaveLength(basePrompts + 5);
    expect(cancels()).toHaveLength(2);
    expect(
      db
        .prepare(
          "SELECT error_code FROM model_usage_logs WHERE request_id='acp-tool'",
        )
        .get()?.error_code,
    ).toBe('ACP_TOOL_CALL_FORBIDDEN');
  });
  it('normalizes cancellation, conflict and replay IDs, permits retry and cancels disconnects', async () => {
    const {
      request,
      url,
      db,
      thread,
      model,
      prompts,
      cancels,
      waitPrompts,
      basePrompts,
    } = await acpFixture();
    const path = `/v1/chat/threads/${thread.id}`;
    const body = {
      requestId: ' turn1 ',
      content: 'HOLD_MS:500 我想继续',
      model,
    };
    const pending = request(`${path}/messages`, body);
    await waitPrompts(basePrompts + 1);
    const repeated = request(`${path}/messages`, body);
    const busy = await request(`${path}/messages`, {
      ...body,
      requestId: 'other',
    });
    const conflicting = await request(`${path}/messages`, {
      ...body,
      content: 'changed',
    });
    const canceled = await request(`${path}/cancel`, { requestId: ' turn1 ' });
    expect(await canceled.json()).toMatchObject({
      canceled: true,
      requestId: 'turn1',
    });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({
      error: { code: 'SUBMISSION_CONFLICT' },
    });
    expect(conflicting.status).toBe(409);
    for (const response of await Promise.all([pending, repeated])) {
      expect(response.status).toBe(200);
      const events = frames(await response.text());
      expect(events.at(-1)).toEqual({ type: 'canceled', requestId: 'turn1' });
      expect(
        events.every(
          (event) =>
            event.type === 'canceled' ||
            (event.type === 'thought_delta' && event.text === 'holding...'),
        ),
      ).toBe(true);
    }
    await expect.poll(() => cancels().length).toBe(1);
    expect(cancels()[0]).toBe(prompts().at(-1));
    const retry = await request(`${path}/messages`, body);
    expect(frames(await retry.text()).at(-1)?.type).toBe('done');
    const countAfterRetry = prompts().length;
    const replay = await request(`${path}/messages`, body);
    expect(frames(await replay.text()).at(-1)?.type).toBe('done');
    expect(prompts().length).toBe(countAfterRetry);
    expect(
      db
        .prepare("SELECT request_id FROM chat_messages WHERE role='user'")
        .all(),
    ).toEqual([{ request_id: 'turn1' }]);
    const disconnected = new AbortController();
    const lost = fetch(`${url}${path}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        requestId: 'disconnect',
        content: 'HOLD_MS:500 disconnected',
        model,
      }),
      signal: disconnected.signal,
    }).catch((error) => error);
    await waitPrompts(countAfterRetry + 1);
    disconnected.abort();
    await lost;
    await expect.poll(() => cancels().length).toBe(2);
    await expect
      .poll(
        () =>
          db
            .prepare(
              "SELECT status FROM model_usage_logs WHERE request_id='disconnect'",
            )
            .get()?.status,
      )
      .toBe('canceled');
    expect(
      db
        .prepare(
          'SELECT role FROM chat_messages WHERE thread_id=? ORDER BY rowid',
        )
        .all(thread.id)
        .map((row) => row.role),
    ).toEqual(['assistant', 'user', 'assistant', 'user']);
    const recovered = await request(`${path}/messages`, {
      requestId: 'disconnect',
      content: 'HOLD_MS:500 disconnected',
      model,
    });
    expect(frames(await recovered.text()).at(-1)?.type).toBe('done');
  });

  it('cancels a tool-violating session once with no successful message, usage or resend, while a concurrent session succeeds', async () => {
    const {
      request,
      db,
      thread,
      open,
      model,
      prompts,
      cancels,
      waitPrompts,
      basePrompts,
    } = await acpFixture();
    const normal = await open();
    db.exec(`INSERT INTO notes (id, book_id, type, body, anchor_kind, chapter_id, created_at, updated_at)
      VALUES ('annotation','book','margin','仅在授权时发送','chapter','chapter','now','now');
      UPDATE runtime_settings SET allow_ai_read_notes=0`);
    const annotated = await open();
    expect(annotated.openingTrace?.source).toBe('annotation');
    const unsafePath = `/v1/chat/threads/${annotated.id}/messages`;
    const unsafeBody = {
      requestId: 'violation',
      content: 'CHAT_TOOL_CALL',
      model,
    };
    const denied = await request(unsafePath, unsafeBody);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(prompts()).toHaveLength(basePrompts);
    expect(
      db
        .prepare('SELECT role FROM chat_messages WHERE thread_id=?')
        .all(annotated.id),
    ).toEqual([{ role: 'assistant' }]);
    db.exec('UPDATE runtime_settings SET allow_ai_read_notes=1');
    const safePending = request(`/v1/chat/threads/${normal.id}/messages`, {
      requestId: 'safe',
      content: 'HOLD_MS:300 ConcurrentSafe',
      model,
    });
    await waitPrompts(basePrompts + 1);
    const unsafe = await request(unsafePath, unsafeBody);
    expect(unsafe.status).toBe(503);
    expect(await unsafe.json()).toMatchObject({
      error: {
        code: 'MODEL_UNAVAILABLE',
        message: expect.stringContaining('guardrail'),
      },
    });
    const safe = await safePending;
    expect(frames(await safe.text()).at(-1)?.type).toBe('done');
    await expect.poll(() => cancels().length).toBe(1);
    expect(prompts()).toHaveLength(basePrompts + 2);
    expect(cancels()[0]).toBe(prompts().at(-1));
    expect(cancels()).not.toContain(prompts()[basePrompts]);
    expect(
      db
        .prepare('SELECT role FROM chat_messages WHERE thread_id=?')
        .all(thread.id),
    ).toEqual([{ role: 'assistant' }]);
    expect(
      db
        .prepare(
          'SELECT role FROM chat_messages WHERE thread_id=? ORDER BY rowid',
        )
        .all(annotated.id)
        .map((row) => row.role),
    ).toEqual(['assistant', 'user']);
    expect(
      db
        .prepare(
          "SELECT status,error_code FROM model_usage_logs WHERE request_id='violation'",
        )
        .all(),
    ).toEqual([{ status: 'failed', error_code: 'ACP_TOOL_CALL_FORBIDDEN' }]);
    expect(
      db
        .prepare("SELECT status FROM model_usage_logs WHERE request_id='safe'")
        .all(),
    ).toEqual([{ status: 'succeeded' }]);
  });

  it('rewrites homophone typos via local-search-query before free-chat retrieval to produce JumpCard, and silently falls back on >4s timeout', async () => {
    const { db, request } = await fixture();
    const now = clock.toIsoString();
    const targetText =
      '认知失调是指个体持有相互冲突的信念或行为时产生的心理不适感，通常通过调整态度来解决。';
    db.prepare(
      `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,height,extracted_at)
       VALUES ('book',2,'native','2',?,'[]',1,?,850,?)`,
    ).run(targetText, targetText.length, now);
    db.prepare('UPDATE book_chapters SET end_physical_page=2 WHERE id=?').run(
      'chapter',
    );

    const sseDone = 'data: [DONE]\n\n';
    let rewriteMode: 'ok' | 'timeout' = 'ok';
    const rewritePrompts: string[] = [];
    const llmUpstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString()) as {
        messages: Array<{ role: string; content: string }>;
      };
      const firstContent = payload.messages[0]?.content ?? '';
      res.setHeader('content-type', 'text/event-stream');
      if (firstContent.includes('local-search-query.v1')) {
        rewritePrompts.push(firstContent);
        if (rewriteMode === 'timeout') {
          const timer = setTimeout(() => {
            if (!res.destroyed && !res.writableEnded) {
              res.end(
                `data: ${JSON.stringify({ choices: [{ delta: { content: '{}' } }] })}\n\n${sseDone}`,
              );
            }
          }, 5_000);
          res.on('close', () => clearTimeout(timer));
          return;
        }
        const json = JSON.stringify({
          rewrittenQuery: '为什么会出现认知失调及其解决机制',
          ftsTerms: ['认知失调', '解决'],
          correctedHomophones: [{ from: '任知师调', to: '认知失调' }],
        });
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: json } }], usage: { prompt_tokens: 10, completion_tokens: 10 } })}\n\n${sseDone}`,
        );
        return;
      }
      const hasRetrievedChunk = firstContent.includes('认知失调');
      const reply = hasRetrievedChunk
        ? '书中解释了认知失调的成因与缓解方式 [B1]。'
        : '已收到你的提问。';
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }], usage: { prompt_tokens: 12, completion_tokens: 8 } })}\n\n${sseDone}`,
      );
    });
    upstreams.push(llmUpstream);
    await new Promise<void>((resolve) =>
      llmUpstream.listen(0, '127.0.0.1', resolve),
    );
    const llmBaseUrl = `http://127.0.0.1:${(llmUpstream.address() as AddressInfo).port}/v1`;

    expect(
      (
        await request('/v1/providers', {
          id: 'homophone-provider',
          displayName: 'Homophone Test',
          defaultProtocol: 'openai-chat',
          baseUrl: llmBaseUrl,
          apiKey: 'homophone-test-key-high-entropy-1234567890',
        })
      ).status,
    ).toBe(201);
    const fastCreated = await request('/v1/models', {
      providerId: 'homophone-provider',
      modelId: 'fast-model',
      tier: 'fast',
      contextWindow: 32000,
      maxOutput: 4096,
      reasoningLevels: ['low'],
    });
    expect(fastCreated.status).toBe(201);
    const fastModelId = (
      (await fastCreated.json()) as { model: { id: string } }
    ).model.id;
    const standardCreated = await request('/v1/models', {
      providerId: 'homophone-provider',
      modelId: 'chat-model',
      tier: 'standard',
      contextWindow: 32000,
      maxOutput: 4096,
      reasoningLevels: ['low'],
    });
    expect(standardCreated.status).toBe(201);
    const standardModelId = (
      (await standardCreated.json()) as { model: { id: string } }
    ).model.id;
    expect(
      (
        await request(
          '/v1/models/routing-defaults',
          {
            slots: [
              { tier: 'fast', catalogModelId: fastModelId },
              { tier: 'standard', catalogModelId: standardModelId },
            ],
          },
          'PUT',
        )
      ).status,
    ).toBe(200);

    const threadRes = await request('/v1/chat/threads', {
      kind: 'free_chat',
      bookId: 'book',
    });
    expect(threadRes.status).toBe(201);
    const thread = ((await threadRes.json()) as { thread: ChatThreadRecord })
      .thread;
    db.prepare(
      `INSERT INTO chat_messages (id,thread_id,role,content,citations_json,jump_cards_json,web_sources_json,model_meta_json,created_at)
       VALUES ('prev-u',?,'user','上一章讨论了什么核心概念？','[]','[]','[]',NULL,'2026-12-14T11:59:00.000Z'),
              ('prev-a',?,'assistant','讨论了认知失调。','[]','[]','[]',?,'2026-12-14T11:59:01.000Z')`,
    ).run(
      thread.id,
      thread.id,
      JSON.stringify({
        sources: { bookIds: ['book'], noteIds: [], noteBookIds: [] },
      }),
    );

    // 1. Homophone rewrite recalls chunk on page 2 (without pinning physicalPage=2) and attaches verified JumpCard.
    const okRes = await request(`/v1/chat/threads/${thread.id}/messages`, {
      requestId: 'homophone-ok-1',
      content: '为什么会出现任知师调，它怎么解决？',
      scope: 'book',
    });
    expect(okRes.status).toBe(200);
    const okDone = frames(await okRes.text()).at(-1);
    expect(okDone?.type).toBe('done');
    expect(rewritePrompts).toHaveLength(1);
    expect(rewritePrompts[0]).toContain('任知师调');
    expect(rewritePrompts[0]).toContain('讨论了认知失调');
    expect(okDone?.message?.jumpCards).toEqual([
      expect.objectContaining({
        marker: '[B1]',
        kind: 'book_chunk',
        bookId: 'book',
        physicalPage: 2,
        excerpt: expect.stringContaining('认知失调'),
      }),
    ]);

    // 2. >4s hung local-search-query aborts cleanly at ~4s and free-chat still returns 200.
    rewriteMode = 'timeout';
    const started = Date.now();
    const fallbackRes = await request(
      `/v1/chat/threads/${thread.id}/messages`,
      {
        requestId: 'homophone-timeout-1',
        content: '任知师调的例子有哪些？',
        physicalPage: 1,
        scope: 'book',
      },
    );
    expect(fallbackRes.status).toBe(200);
    const fallbackDone = frames(await fallbackRes.text()).at(-1);
    expect(fallbackDone?.type).toBe('done');
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(3_900);
    expect(elapsed).toBeLessThan(4_900);
  }, 15_000);
});
