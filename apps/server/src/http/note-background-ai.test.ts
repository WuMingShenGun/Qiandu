import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Socket } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createManualClock,
  type NoteCategory,
  type QuoteAnchor,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { holdRequest } from '../../test/controlled-io.ts';
import { createQianduServer } from './server.ts';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

const quote = 'shared subject';
const primaryText = `${quote} in the original chapter. ${'A condition for growth. '.repeat(4)}`;
const body = '这里的 shared subject 为什么只能在特定条件下成立？';
const draft = {
  comparison: '另一段呈现了不同的适用观点。',
  conditions: '这一观点仅在特定前提下成立。',
  summary: '另一段呈现了不同的适用观点。这一观点仅在特定前提下成立。',
  citations: [{ physicalPage: 1, quote: 'original chapter' }],
};
const anchor: QuoteAnchor = {
  kind: 'quote',
  physicalPage: 1,
  printedPage: 'i',
  layerType: 'native',
  startOffset: 0,
  endOffset: quote.length,
  quote,
  contextBefore: '',
  contextAfter: '',
};

interface Call {
  model: string;
  messages: Array<{
    content: string | { type: string; image_url?: { url: string } }[];
  }>;
}

async function setup(debounceMs: number | 'default' = 1, timeoutMs?: number) {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-note-ai-'));
  const clock = createManualClock('2026-12-14T12:00:00Z');
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    clock,
    dataDir: root,
    webDistDir: root,
    noteAiDebounceMs: debounceMs === 'default' ? undefined : debounceMs,
    gateway: { maxRetries: 0, defaultTimeoutMs: timeoutMs },
  });
  const { url } = await server.start();
  const calls: Call[] = [];
  const replies: { classify: unknown; research: unknown } = {
    classify: { substantial: true, category: 'question' },
    research: draft,
  };
  const stub = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const call: Call = JSON.parse(raw);
    calls.push(call);
    const pending = raw.includes('批注分类')
      ? replies.classify
      : replies.research;
    const answer = await (typeof pending === 'function'
      ? pending(call)
      : pending);
    if (answer === null) {
      res.writeHead(503).end();
      return;
    }
    const content =
      typeof answer === 'string' ? answer : JSON.stringify(answer);
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        choices: [
          { message: { role: 'assistant', content }, finish_reason: 'stop' },
        ],
      }),
    );
  });
  await new Promise<void>((done) => stub.listen(0, '127.0.0.1', done));
  cleanup.push(() => {
    stub.closeAllConnections();
    stub.close();
  });
  cleanup.push(() => server.stop());
  const address = stub.address();
  if (!address || typeof address === 'string') throw new Error('No model port');
  async function request(
    path: string,
    data?: unknown,
    method = data ? 'POST' : 'GET',
  ) {
    const response = await fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    const result = await response.json();
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  }
  await request('/v1/providers', {
    id: 'loop',
    displayName: 'Local',
    defaultProtocol: 'openai-chat',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: 'fixture-local-model-key',
  });
  const addModel = (tier: string, image = false, modelId = tier) =>
    request('/v1/models', {
      providerId: 'loop',
      modelId,
      tier,
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
      inputModalities: image ? ['text', 'image'] : ['text'],
    });
  await addModel('fast');
  await request('/v1/settings/privacy', { allowAiReadNotes: true }, 'PATCH');
  const db = server.getDatabase()!.db;
  const notes = server.getNoteService()!;
  for (const [id, text] of [
    ['ours', primaryText],
    ['other', `${quote} in a foreign chapter`],
  ] as const) {
    const now = clock.toIsoString();
    db.prepare(
      `INSERT INTO books(id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,
      reading_mode,sub_genre,page_count,import_status,created_at,updated_at)
      VALUES(?,?,?,'notes.pdf',100,'books/notes.pdf','reflective','philosophy',1,'readable',?,?)`,
    ).run(id, id, id, now, now);
    db.prepare(
      `INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,
      canonical_text,paragraphs_json,has_native_text,char_count,extracted_at)
      VALUES(?,1,'native','i',?,'[]',1,?,?)`,
    ).run(id, text, text.length, now);
    server.getHybridRetrievalService()!.indexBook(id);
  }
  writeFileSync(
    join(root, 'books/notes.pdf'),
    buildValidPdfFixture({
      pages: [{ lines: [{ text: primaryText, y: 700 }] }],
    }),
  );
  const search = vi.spyOn(server.getHybridRetrievalService()!, 'searchBooks');
  const web = vi.spyOn(server.getWebSearchService()!, 'search');
  const invoke = vi.spyOn(server.getGatewayService()!, 'invoke');
  const create = (text = body, category?: NoteCategory) =>
    notes.createNote('ours', {
      type: 'margin',
      bookId: 'ours',
      body: text,
      anchor,
      category,
    }).id;
  const snapshot = (id: string) =>
    db.prepare('SELECT last_ai_body_snapshot FROM notes WHERE id=?').get(id)
      ?.last_ai_body_snapshot;
  const finished = (id: string) =>
    vi.waitFor(() => {
      const note = notes.getNote(id);
      expect(snapshot(id)).toBe(note.body);
      const mode = db
        .prepare('SELECT reading_mode FROM books WHERE id=?')
        .get(note.bookId)?.reading_mode;
      if (
        mode === 'reflective' &&
        (note.category === 'question' || note.category === 'disagree')
      )
        expect(note.aiDraft).toBeTruthy();
    });
  const usage = () =>
    db
      .prepare('SELECT task_type,status FROM model_usage_logs ORDER BY rowid')
      .all();
  return {
    root,
    db,
    server,
    clock,
    notes,
    create,
    snapshot,
    finished,
    calls,
    search,
    web,
    request,
    replies,
    addModel,
    usage,
    invoke,
  };
}

it('runs classification and research through ACP with zero tool calls', async () => {
  const { root, db, server, request, create, finished, notes, calls, usage } =
    await setup();
  const log = join(root, 'note-acp.log');
  db.exec("UPDATE model_catalog SET enabled=0 WHERE provider_id='loop'");
  await request('/v1/acp/providers', {
    id: 'note-acp',
    driver: 'agy',
    displayName: 'Note ACP',
    command: process.execPath,
    args: [join(import.meta.dirname, '../../test/mock-acp-cli.mjs'), 'acp'],
    envRaw: `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_TRIGGER_GUARDRAILS=1\nMOCK_ACP_NOTE_LOG="${log}"`,
  });
  expect(await request('/v1/acp/providers/note-acp/test', {})).toMatchObject({
    ok: true,
    toolCallCount: 0,
  });
  await request('/v1/models', {
    providerId: 'note-acp',
    modelId: 'gemini-2.5-pro',
    tier: 'fast',
    contextWindow: 64000,
    maxOutput: 8192,
    enabled: true,
    inputModalities: ['text'],
  });
  const id = create();
  await finished(id);
  expect(notes.getNote(id).aiDraft).toBeTruthy();
  expect(calls).toEqual([]);
  expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
    'classify',
    'research',
  ]);
  expect(usage().map((item) => item.task_type)).toEqual([
    'classify',
    'research',
  ]);
  const acquired = await server
    .getAcpProcessManager()!
    .acquireProcess('note-acp');
  try {
    expect(acquired.process.client.getGuardrailStats().toolCallCount).toBe(0);
  } finally {
    acquired.release();
  }
});

it.each(['classify', 'research'])(
  'rejects only the ACP %s step reporting a tool event and preserves concurrent chat',
  async (task) => {
    const {
      root,
      db,
      server,
      request,
      create,
      finished,
      notes,
      calls,
      usage,
      snapshot,
      invoke,
    } = await setup();
    const id = create(
      'shared subject 这一条原先已合法分类和研究的批注。',
      'question',
    );
    await finished(id);
    const existing = notes.getNote(id);
    expect(existing.aiDraft).toBeTruthy();
    const usageStart = usage().length;
    const currentUsage = () => usage().slice(usageStart);
    invoke.mockClear();
    calls.length = 0;
    const log = join(root, 'guardrail.log');
    const canceled = join(root, 'canceled.log');
    db.exec("UPDATE model_catalog SET enabled=0 WHERE provider_id='loop'");
    await request('/v1/acp/providers', {
      id: 'note-acp',
      driver: 'agy',
      displayName: 'Note ACP',
      command: process.execPath,
      allowFallback: true,
      args: [join(import.meta.dirname, '../../test/mock-acp-cli.mjs'), 'acp'],
      envRaw: `MOCK_ACP_NO_AUTH=1\nMOCK_ACP_TRIGGER_GUARDRAILS=1\nMOCK_ACP_NOTE_LOG="${log}"\nMOCK_ACP_CANCEL_LOG="${canceled}"\nMOCK_ACP_NOTE_TOOL_TASK=${task}`,
    });
    expect(await request('/v1/acp/providers/note-acp/test', {})).toMatchObject({
      ok: true,
      toolCallCount: 0,
    });
    await request('/v1/models', {
      providerId: 'note-acp',
      modelId: 'gemini-2.5-pro',
      tier: 'fast',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
      inputModalities: ['text', 'image'],
    });
    await request('/v1/models', {
      providerId: 'loop',
      modelId: 'gemini-2.5-pro',
      tier: 'standard',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
      inputModalities: ['text', 'image'],
    });
    await request(
      '/v1/models/routing-defaults',
      {
        slots: [
          {
            tier: 'fast',
            catalogModelId: 'note-acp/gemini-2.5-pro',
            reasoningLevel: null,
          },
        ],
      },
      'PUT',
    );
    notes.updateNote(id, { body: '这张图表 shared subject 的前提是什么？' });
    const safeQuote = 'original chapter';
    const safe = notes.createNote('ours', {
      type: 'margin',
      bookId: 'ours',
      body: 'ConcurrentSafe shared subject 有哪些适用条件？',
      anchor: {
        ...anchor,
        quote: safeQuote,
        startOffset: primaryText.indexOf(safeQuote),
        endOffset: primaryText.indexOf(safeQuote) + safeQuote.length,
      },
    }).id;
    expect(safe).not.toBe(id);
    await finished(safe);
    await vi.waitFor(() =>
      expect(currentUsage()).toContainEqual({
        task_type: task,
        status: 'failed',
      }),
    );
    expect(invoke).toHaveBeenCalledTimes(task === 'classify' ? 3 : 4);
    await vi.waitFor(() =>
      expect(readFileSync(canceled, 'utf8').trim().split('\n')).toHaveLength(1),
    );
    expect(notes.getNote(id)).toMatchObject({
      category: 'question',
      categorySource: 'manual',
      aiDraft: task === 'classify' ? existing.aiDraft : null,
    });
    expect(snapshot(id)).toBe(
      task === 'classify' ? existing.body : notes.getNote(id).body,
    );
    expect(
      currentUsage().filter(
        (row) => row.status === 'succeeded' && row.task_type === task,
      ),
    ).toHaveLength(1);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(
      task === 'classify' ? 3 : 4,
    );
    expect(calls).toEqual([]);
    expect(db.prepare('SELECT * FROM gateway_idempotency').all()).toEqual([]);
    const acquired = await server
      .getAcpProcessManager()!
      .acquireProcess('note-acp');
    try {
      expect(acquired.process.client.getGuardrailStats()).toMatchObject({
        toolCallCount: 1,
      });
    } finally {
      acquired.release();
    }
  },
);

it('does not write a query embedding body after revocation on an established socket', async () => {
  const { request, create, search, calls, notes, snapshot, db } =
    await setup('default');
  const inputs: string[] = [];
  const vector = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    inputs.push(JSON.parse(raw).input);
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }));
  });
  await new Promise<void>((resolve) => vector.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => {
    vector.closeAllConnections();
    vector.close();
  });
  const address = vector.address();
  if (!address || typeof address === 'string')
    throw new Error('No vector port');
  await request(
    '/v1/settings/embedding',
    {
      preset: 'custom',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      modelId: 'vector',
      enabled: true,
      isLocal: false,
      dimensions: 64,
      apiKey: 'local-vector-fixture-key',
    },
    'PATCH',
  );
  await vi.waitFor(async () =>
    expect(await request('/v1/settings/embedding/status')).toMatchObject({
      status: 'completed',
      indexedChunks: 2,
    }),
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const id = create('VerifyOrdering shared subject 的成立条件是什么？');
  await vi.waitFor(async () =>
    expect(await request('/v1/settings/embedding/status')).toMatchObject({
      status: 'completed',
      indexedNotes: 1,
    }),
  );
  expect(inputs).toContain(`${notes.getNote(id).body}\n${quote}`);
  const emit = Socket.prototype.emit;
  let revoked = false;
  vi.spyOn(Socket.prototype, 'emit').mockImplementation(function (
    this: Socket,
    event: string | symbol,
    ...args: unknown[]
  ) {
    if (
      search.mock.calls.length &&
      !revoked &&
      event === 'connect' &&
      this.remotePort === address.port
    ) {
      expect(this.bytesWritten).toBe(0);
      revoked = true;
      db.exec('UPDATE runtime_settings SET auto_classify_notes=0');
    }
    return Reflect.apply(emit, this, [event, ...args]);
  });
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  await vi.waitFor(() => expect(revoked).toBe(true));
  await search.mock.results[0]?.value;
  expect(calls).toHaveLength(1);
  expect(inputs).not.toContain(`${quote} ${notes.getNote(id).body}`);
  expect(notes.getNote(id).aiDraft).toBeNull();
  expect(snapshot(id)).toBe(notes.getNote(id).body);
});

it.each(['replace', 'clear', 'text'])(
  'revalidates citations when the current chapter changes via %s',
  async (change) => {
    const { db, server, replies, calls, create, notes, usage } = await setup();
    db.exec(`INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
    VALUES('old','ours',0,'Old',1,1,'i','i','outline',1,'today')`);
    server.getHybridRetrievalService()!.indexBook('ours');
    const hold = Promise.withResolvers<unknown>();
    replies.research = hold.promise;
    const id = create();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    db.exec("DELETE FROM book_chapters WHERE id='old'");
    if (change === 'replace')
      db.exec(`INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
    VALUES('new','ours',0,'New',1,1,'i','i','outline',1,'today')`);
    if (change === 'text')
      db.exec(
        "UPDATE book_pages SET canonical_text='changed text',char_count=12 WHERE book_id='ours'",
      );
    server.getHybridRetrievalService()!.indexBook('ours');
    hold.resolve(draft);
    await vi.waitFor(() => expect(usage()).toHaveLength(2));
    if (change === 'text') expect(notes.getNote(id).aiDraft).toBeNull();
    else
      await vi.waitFor(() =>
        expect(notes.getNote(id).aiDraft?.citations[0]?.chapterId).toBe(
          change === 'replace' ? 'new' : null,
        ),
      );
  },
);

it('keeps superseded words local across a revoked-permission interval', async () => {
  const { db, create, notes, calls, finished, invoke } = await setup('default');
  db.exec("UPDATE books SET reading_mode='cognitive'");
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const id = create('OLD_ONLY_PRIVATE_WORDS 这一版被删除的独有原话。');
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  await finished(id);
  db.exec('UPDATE runtime_settings SET allow_ai_read_notes=0');
  notes.updateNote(id, { body: '权限关闭期间替换了整个批注。' });
  db.exec('UPDATE runtime_settings SET allow_ai_read_notes=1');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(invoke).toHaveBeenCalledTimes(1);
  notes.updateNote(id, {
    body: '现在改成关于 shared subject 的全新问题，并且仅允许发送当前批注。',
  });
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  await finished(id);
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[1])).not.toContain('OLD_ONLY_PRIVATE_WORDS');
  expect(JSON.stringify(calls[1])).not.toContain('previousBody');
});

it('debounces each annotation for ten seconds, skips tiny changes, and never researches cognitive notes', async () => {
  const { db, create, notes, calls, search, finished, usage, invoke } =
    await setup('default');
  db.exec("UPDATE books SET reading_mode='cognitive'");
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const id = create('草稿');
  await vi.advanceTimersByTimeAsync(9_000);
  notes.updateNote(id, { body });
  await vi.advanceTimersByTimeAsync(9_999);
  expect(calls).toHaveLength(0);
  expect(invoke).not.toHaveBeenCalled();
  expect(usage()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  vi.useRealTimers();
  await finished(id);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(usage()).toEqual([{ task_type: 'classify', status: 'succeeded' }]);
  expect(notes.getNote(id)).toMatchObject({
    category: 'question',
    categorySource: 'ai',
    aiDraft: null,
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  notes.updateNote(id, { body: body.replace('？', '。') });
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(calls).toHaveLength(1);
  expect(search).not.toHaveBeenCalled();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  notes.updateNote(id, {
    body: '这次讨论全新的论点以及论证在另一种背景中的适用边界。',
  });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(invoke).toHaveBeenCalledTimes(2);
  vi.useRealTimers();
  await finished(id);
  expect(calls).toHaveLength(2);
  expect(usage()).toEqual([
    { task_type: 'classify', status: 'succeeded' },
    { task_type: 'classify', status: 'succeeded' },
  ]);
});

it.each(['category-debounce', 'body-and-category', 'research-category'])(
  'classifies one body version once across %s',
  async (timing) => {
    const { create, notes, calls, replies, usage } = await setup('default');
    const hold = Promise.withResolvers<unknown>();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const id = create(timing === 'body-and-category' ? '' : body);
    if (timing === 'category-debounce') {
      notes.updateNote(id, { category: 'thought' });
      notes.updateNote(id, { category: 'question' });
    }
    if (timing === 'body-and-category')
      notes.updateNote(id, { body, category: 'thought' });
    if (timing === 'research-category') replies.research = hold.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    if (timing === 'research-category') {
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      replies.research = draft;
      notes.updateNote(id, { category: 'disagree' });
      hold.resolve(draft);
    }
    await vi.waitFor(() =>
      expect(notes.getNote(id)).toMatchObject({
        category:
          timing === 'body-and-category'
            ? 'thought'
            : timing === 'research-category'
              ? 'disagree'
              : 'question',
        categorySource: 'manual',
      }),
    );
    await vi.waitFor(() =>
      expect(
        usage().filter((row) => row.task_type === 'classify'),
      ).toHaveLength(1),
    );
    if (timing !== 'body-and-category')
      await vi.waitFor(() =>
        expect(notes.getNote(id).aiDraft?.category).toBe(
          timing === 'research-category' ? 'disagree' : 'question',
        ),
      );
    expect(
      calls.filter((call) => JSON.stringify(call).includes('批注分类')),
    ).toHaveLength(1);
  },
);

it.each(['no-hits', 'invalid-citation', 'timeout'])(
  'keeps the classification baseline after %s and filters punctuation locally',
  async (failure) => {
    const {
      create,
      replies,
      notes,
      usage,
      invoke,
      search,
      snapshot,
      finished,
    } = await setup('default', 100);
    if (failure === 'no-hits') search.mockResolvedValue([]);
    if (failure === 'invalid-citation')
      replies.research = { ...draft, citations: [{ physicalPage: 7, quote }] };
    const hold = Promise.withResolvers<unknown>();
    if (failure === 'timeout') replies.research = hold.promise;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const id = create();
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(snapshot(id)).toBe(body));
    if (failure !== 'no-hits')
      await vi.waitFor(() => expect(usage()).toHaveLength(2));
    const count = invoke.mock.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    notes.updateNote(id, { body: body.replace('？', '。') });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invoke).toHaveBeenCalledTimes(count);
    vi.useRealTimers();
    expect(notes.getNote(id).aiDraft).toBeNull();
    hold.resolve(draft);
    search.mockRestore();
    replies.research = draft;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    notes.updateNote(id, {
      body: '这是针对 shared subject 完全不同的条件和适用背景提出的新问题。',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    await finished(id);
    expect(invoke).toHaveBeenCalledTimes(count + 2);
  },
);

it('limits long queries, scopes retrieval to this book, and exposes only verified citations in both reads', async () => {
  const {
    db,
    server,
    create,
    notes,
    calls,
    search,
    web,
    finished,
    request,
    usage,
  } = await setup();
  const hits = await server.getHybridRetrievalService()!.searchBooks(quote);
  expect(new Set(hits.map((hit) => hit.bookId))).toEqual(
    new Set(['ours', 'other']),
  );
  search.mockClear();
  const id = create('重复文本'.repeat(800) + body);
  await finished(id);
  expect(search).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
    bookId: 'ours',
    signal: expect.any(AbortSignal),
    isCurrent: expect.any(Function),
  });
  expect(search.mock.calls[0]![0].length).toBeLessThanOrEqual(2048);
  expect(calls.map((call) => call.model)).toEqual(['fast', 'fast']);
  expect(usage().map((item) => item.task_type)).toEqual([
    'classify',
    'research',
  ]);
  expect(db.prepare('SELECT * FROM gateway_idempotency').all()).toEqual([]);
  expect(JSON.stringify(calls[1])).toContain('哲学经典');
  expect(JSON.stringify(calls[1])).not.toMatch(/foreign chapter|image_url/);
  expect(web).not.toHaveBeenCalled();
  const note = notes.getNote(id);
  expect(note).toMatchObject({
    categorySource: 'ai',
    aiDraft: {
      title: 'AI 对这个疑问的整理',
      visionUsed: false,
      bookId: 'ours',
      citations: [
        { physicalPage: 1, printedPage: 'i', quote: 'original chapter' },
      ],
    },
  });
  expect(await request(`/v1/notes/${id}`)).toEqual({ note });
  expect(await request('/v1/books/ours/notes')).toMatchObject({
    notes: [note],
  });
  expect(notes.updateNote(id, { category: 'question' }).categorySource).toBe(
    'manual',
  );
  expect(notes.updateNote(id, { category: 'thought' }).aiDraft).toBeNull();
  expect(
    db.prepare('SELECT count(*) AS count FROM note_ai_drafts').get()?.count,
  ).toBe(0);
});

it('locks manual disagreements through edits, refreshes on substantial changes only and clears on empty/delete', async () => {
  const {
    clock,
    create,
    notes,
    calls,
    replies,
    finished,
    addModel,
    request,
    snapshot,
  } = await setup();
  await addModel('standard');
  await request(
    '/v1/settings/privacy',
    { researchEnhancedMode: true },
    'PATCH',
  );
  const id = create(body, 'disagree');
  await finished(id);
  expect(notes.getNote(id)).toMatchObject({
    category: 'disagree',
    categorySource: 'manual',
    aiDraft: { category: 'disagree' },
  });
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[1])).toContain('禁止站队');
  clock.advanceBy(2000);
  replies.research = {
    ...draft,
    comparison: '另一段适用于不同前提。',
    conditions: '这里还有另一种条件。',
    summary: '另一段适用于不同前提。这里还有另一种条件。',
  };
  notes.updateNote(id, { body: '完全不同的反对意见，需要重新找对照材料。' });
  await finished(id);
  expect(notes.getNote(id).aiDraft?.summary).toBe(
    '另一段适用于不同前提。这里还有另一种条件。',
  );
  replies.classify = { substantial: false, category: 'thought' };
  notes.updateNote(id, { body: '重新措辞同一个异议，并没有改变原有的意思。' });
  await finished(id);
  expect(calls.map((call) => call.model)).toEqual([
    'fast',
    'standard',
    'fast',
    'standard',
    'fast',
  ]);
  expect(notes.updateNote(id, { body: ' ' }).aiDraft).toBeNull();
  expect(snapshot(id)).toBeNull();
  replies.classify = { substantial: true, category: 'question' };
  notes.updateNote(id, { body });
  await finished(id);
  expect(notes.getNote(id).aiDraft).toBeTruthy();
  const deleted = notes.deleteNote(id);
  expect(notes.undoDeleteNote(id, deleted.undoToken).note.aiDraft).toBeNull();
});

it.each([
  'same-tier',
  'vision',
  'text',
  'low-text',
  'scan',
  'missing-pdf',
  'visual-failure',
  'enhanced',
  'enhanced-empty',
  'enhanced-text',
])(
  'uses single-page rendering and %s routing only on visual clues',
  async (route) => {
    const { db, replies, request, addModel, create, notes, calls, finished } =
      await setup();
    if (route !== 'text') await addModel('vision', true);
    if (route === 'same-tier') await addModel('fast', true, 'fast-image');
    if (route === 'low-text')
      db.exec("UPDATE book_pages SET char_count=25 WHERE book_id='ours'");
    if (route === 'scan')
      db.exec(`INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
    SELECT book_id,physical_page,'ocr',printed_page,canonical_text,paragraphs_json,0,char_count,width,height,extracted_at FROM book_pages WHERE book_id='ours'`);
    if (route === 'missing-pdf')
      db.exec("UPDATE books SET original_pdf_path='books/missing.pdf'");
    if (route === 'visual-failure')
      replies.research = (call: Call) =>
        call.model === 'vision' ? null : draft;
    if (route.startsWith('enhanced')) {
      if (route !== 'enhanced-empty')
        await addModel('standard', route === 'enhanced');
      await request(
        '/v1/settings/privacy',
        { researchEnhancedMode: true },
        'PATCH',
      );
    }
    const id = create(
      route === 'low-text' || route === 'scan'
        ? body
        : '这张图表能说明 shared subject 的条件吗？',
    );
    await finished(id);
    const visual =
      route !== 'text' && route !== 'missing-pdf' && route !== 'visual-failure';
    expect(calls.map((call) => call.model)).toEqual(
      route === 'visual-failure'
        ? ['fast', 'vision', 'fast']
        : [
            'fast',
            route === 'same-tier'
              ? 'fast-image'
              : route === 'enhanced'
                ? 'standard'
                : visual
                  ? 'vision'
                  : 'fast',
          ],
    );
    const images =
      JSON.stringify(calls).match(/data:image\/png;base64,iVBOR/gu) ?? [];
    expect(images).toHaveLength(visual || route === 'visual-failure' ? 1 : 0);
    expect(notes.getNote(id).aiDraft?.visionUsed).toBe(visual);
  },
);

it.each(['deleted', 'disabled'])(
  'rejects a %s explicitly bound enhanced model on visual notes',
  async (failure) => {
    const { request, addModel, create, usage, notes, calls } = await setup();
    await addModel('standard', true);
    await addModel('vision', true);
    const id = 'loop/standard';
    await request(
      '/v1/models/routing-defaults',
      {
        slots: [{ tier: 'standard', catalogModelId: id, reasoningLevel: null }],
      },
      'PUT',
    );
    if (failure === 'deleted')
      await request(
        `/v1/models/${encodeURIComponent(id)}`,
        undefined,
        'DELETE',
      );
    else
      await request(
        `/v1/models/${encodeURIComponent(id)}`,
        { enabled: false },
        'PATCH',
      );
    await request(
      '/v1/settings/privacy',
      { researchEnhancedMode: true },
      'PATCH',
    );
    const noteId = create('这张图表 shared subject 在什么前提下成立？');
    await vi.waitFor(() => expect(usage()).toHaveLength(1));
    expect(notes.getNote(noteId).aiDraft).toBeNull();
    expect(calls.map((call) => call.model)).toEqual(['fast']);
  },
);

const verdict =
  '另一种观点认为资源有限。如果供给固定，作者是对的，读者是错的。';

it.each([
  verdict,
  '另一种观点认为资源有限。如果供给固定，作者是对的。',
  '另一种观点认为资源有限。如果供给固定，读者是错的。',
  '另一种观点认为资源有限。如果供给固定，读者是错的，作者是对的。',
  '另一种观点认为资源有限。如果供给固定，您是对的，我是错的。',
  '另一种观点认为资源有限。如果供给固定，她是错的，我们是对的。',
  '另一种观点认为资源有限。如果供给固定，他是对的，她们是错的。',
  '另一种观点认为资源有限。如果供给固定，是对的是作者。',
  '另一种观点认为资源有限。如果供给固定，是错的是读者。',
  '另一种观点认为资源有限。如果供给固定，是对的。',
  '另一种观点认为资源有限。如果供给固定，是错的。',
  '另一种观点认为你是错的。如果供给固定，需求会受限。',
  '另一种观点认为他们是对的。如果供给固定，需求会受限。',
  '另一种观点认为资源有限。如果供给固定，这一判断是对的。',
  '另一种观点认为资源有限。如果供给固定，这一判断是错的。',
  '读者完全错了。作者的观点才是对的。',
  '您的理解是错误的。作者的判断才是对的。',
  '他的说法显然不对。我们应该支持作者。',
  '我认为读者错了。这一观点在任何条件下都正确。',
  'The reader is wrong. The author is right.',
  '另一种观点认为读者完全错了。只有支持作者才是对的。',
  '另一段说明您的理解是错误的。在这个前提下作者的观点才是对的。',
  '不同的观点认为他们错了。在这个条件下我们应该支持作者。',
])(
  'silently rejects disagreement verdict %s with real citations',
  async (summary) => {
    const { create, replies, usage, notes, calls, db, snapshot } =
      await setup();
    replies.research = {
      ...draft,
      summary,
      comparison: summary.split(/(?<=[。.])/u)[0],
      conditions: summary
        .split(/(?<=[。.])/u)
        .slice(1)
        .join(''),
    };
    const id = create(body, 'disagree');
    await vi.waitFor(() =>
      expect(usage()).toEqual([
        { task_type: 'classify', status: 'succeeded' },
        { task_type: 'research', status: 'succeeded' },
      ]),
    );
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1])).toContain('禁止站队');
    expect(snapshot(id)).toBe(body);
    expect(notes.getNote(id)).toMatchObject({
      body,
      category: 'disagree',
      categorySource: 'manual',
      aiDraft: null,
    });
    expect(db.prepare('SELECT * FROM note_ai_drafts').all()).toEqual([]);
  },
);

it('rejects a verdict only for disagreements and preserves the question draft', async () => {
  const { create, replies, notes, finished, usage, calls, db } = await setup();
  replies.research = {
    ...draft,
    comparison: '另一种观点认为资源有限。',
    conditions: '如果供给固定，作者是对的，读者是错的。',
    summary: verdict,
  };
  const existingId = create(body, 'question');
  await finished(existingId);
  const existing = notes.getNote(existingId);
  expect(existing.aiDraft?.summary).toBe(verdict);
  const id = create(body, 'disagree');
  const original = notes.getNote(id);
  await vi.waitFor(() => expect(usage()).toHaveLength(4));
  expect(calls).toHaveLength(4);
  expect(JSON.stringify(calls[3])).toContain('禁止站队');
  expect(notes.getNote(id)).toEqual(original);
  expect(notes.getNote(existingId)).toEqual(existing);
  expect(db.prepare('SELECT note_id FROM note_ai_drafts').all()).toEqual([
    { note_id: existingId },
  ]);
});

it.each(['comparison', 'conditions'])(
  'requires disagreement %s content',
  async (missing) => {
    const { create, replies, usage, notes } = await setup();
    replies.research = { ...draft, [missing]: '' };
    const id = create(body, 'disagree');
    await vi.waitFor(() => expect(usage()).toHaveLength(2));
    expect(notes.getNote(id).aiDraft).toBeNull();
  },
);

it.each([2, 3, 4])(
  'accepts only two or three neutral disagreement sentences, observed %s',
  async (sentences) => {
    const { create, replies, usage, notes, finished } = await setup();
    const comparison = '另一种观点认为资源有限。';
    const conditions =
      sentences === 2
        ? '如果供给固定，错峰使用可能减少对资源的争夺。'
        : sentences === 3
          ? '这一观点仅在特定前提下成立。如果条件改变，适用范围也随之改变。'
          : '这一观点仅在特定前提下成立。如果条件改变，适用范围也随之改变。另一处还有其他条件。';
    replies.research = {
      ...draft,
      comparison,
      conditions,
      summary: comparison + conditions,
    };
    const id = create(body, 'disagree');
    if (sentences < 4) {
      await finished(id);
      expect(notes.getNote(id).aiDraft).toMatchObject({
        summary: comparison + conditions,
        citations: draft.citations,
      });
    } else {
      await vi.waitFor(() => expect(usage()).toHaveLength(2));
      expect(notes.getNote(id).aiDraft).toBeNull();
    }
  },
);

it('preserves a manual category selected while classification is in flight', async () => {
  const { create, replies, calls, notes, finished } = await setup(20);
  const hold = holdRequest<Call, unknown>();
  replies.classify = hold.handle;
  const id = create();
  expect(await hold.started).toEqual(calls[0]);
  expect(calls).toHaveLength(1);
  notes.updateNote(id, { category: 'disagree' });
  hold.release({ substantial: true, category: 'thought' });
  await finished(id);
  expect(notes.getNote(id)).toMatchObject({
    category: 'disagree',
    categorySource: 'manual',
    aiDraft: { category: 'disagree' },
  });
  expect(calls).toHaveLength(2);
});

it('preserves classification after research timeout and retries only after substantial edits', async () => {
  const { create, replies, calls, notes, snapshot, usage, finished } =
    await setup(1, 100);
  const hold = Promise.withResolvers<unknown>();
  replies.research = hold.promise;
  const id = create();
  await vi.waitFor(() =>
    expect(usage()).toContainEqual({ task_type: 'research', status: 'failed' }),
  );
  expect(calls).toHaveLength(2);
  expect(snapshot(id)).toBe(body);
  expect(notes.getNote(id).aiDraft).toBeNull();
  hold.resolve(draft);
  replies.research = draft;
  notes.updateNote(id, { body: '重新讨论 shared subject 的其他限制条件。' });
  await finished(id);
  expect(notes.getNote(id).aiDraft).toBeTruthy();
});

it.each([
  ['biography', '人生教训'],
  ['memoir', '臆测动机'],
  ['philosophy', '歧义分支'],
  ['literature', '禁止解释人物情感'],
  ['undecided', '体裁不确定'],
])('injects the %s material guardrails', async (genre, expected) => {
  const { db, create, finished, calls } = await setup();
  db.prepare("UPDATE books SET sub_genre=? WHERE id='ours'").run(genre!);
  const id = create();
  await finished(id);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.messages[0]!.content).toContain(expected);
});

it('discards a delayed classification when another edit arrives before the result', async () => {
  const { create, replies, calls, notes, finished, usage, snapshot } =
    await setup(20);
  const hold = holdRequest<Call, unknown>();
  replies.classify = hold.handle;
  const id = create();
  expect(await hold.started).toEqual(calls[0]);
  expect(calls).toHaveLength(1);
  replies.classify = { substantial: true, category: 'connection' };
  notes.updateNote(id, { body: '新联想' });
  hold.release({ substantial: true, category: 'question' });
  expect(snapshot(id)).toBeNull();
  await finished(id);
  expect(calls).toHaveLength(2);
  expect(usage()[0]).toMatchObject({ status: 'canceled' });
  expect(notes.getNote(id)).toMatchObject({
    body: '新联想',
    category: 'connection',
    aiDraft: null,
  });
});

it('keeps highlights, insights and all four denied gates out of model requests', async () => {
  const { db, notes, create, calls, finished } = await setup(10);
  db.exec(`INSERT INTO notes(id,book_id,type,body,anchor_kind,created_at,updated_at)
    VALUES('insight','ours','insight','读者原话','book','today','today')`);
  notes.updateNote('insight', { body: '补写原话' });
  create('');
  for (const [table, column] of [
    ['runtime_settings', 'ai_enabled'],
    ['runtime_settings', 'allow_ai_read_notes'],
    ['runtime_settings', 'auto_classify_notes'],
    ['books', 'allow_outbound_content'],
  ]) {
    db.exec(`UPDATE ${table} SET ${column}=0`);
    create();
    await new Promise((done) => setTimeout(done, 30));
    db.exec(`UPDATE ${table} SET ${column}=1`);
  }
  const id = create();
  await finished(id);
  expect(calls).toHaveLength(2);
});

it.each([
  'bad-category',
  'parse',
  'upstream',
  'bad-page',
  'bad-quote',
  'one-sentence',
  'judge',
])(
  'silently rejects %s and retains only successful classification',
  async (failure) => {
    const { create, notes, replies, usage, snapshot, calls } = await setup();
    if (failure === 'bad-category')
      replies.classify = { substantial: true, category: 'other' };
    if (failure === 'parse') replies.classify = '{';
    if (failure === 'upstream') replies.classify = null;
    if (failure === 'bad-page')
      replies.research = { ...draft, citations: [{ physicalPage: 2, quote }] };
    if (failure === 'bad-quote')
      replies.research = {
        ...draft,
        citations: [{ physicalPage: 1, quote: 'foreign chapter' }],
      };
    if (failure === 'one-sentence')
      replies.research = { ...draft, summary: '只有一句。' };
    if (failure === 'judge')
      replies.research = { ...draft, summary: '事实上就是这样。你错了。' };
    const id = create(body, failure === 'judge' ? 'disagree' : undefined);
    const expectedCalls = ['bad-category', 'parse', 'upstream'].includes(
      failure,
    )
      ? 1
      : 2;
    await vi.waitFor(() => expect(usage()).toHaveLength(expectedCalls));
    expect(calls).toHaveLength(expectedCalls);
    expect(snapshot(id)).toBe(expectedCalls === 1 ? null : body);
    expect(notes.getNote(id).aiDraft).toBeNull();
    if (expectedCalls === 1) expect(notes.getNote(id).category).toBeNull();
  },
);

it.each(['edit', 'global', 'book', 'delete', 'clear', 'manual', 'trash'])(
  'cancels late research on %s, even after permission returns',
  async (action) => {
    const {
      db,
      server,
      create,
      notes,
      replies,
      calls,
      usage,
      snapshot,
      finished,
    } = await setup();
    const hold = Promise.withResolvers<unknown>();
    replies.research = hold.promise;
    const id = create();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(snapshot(id)).toBe(body);
    if (action === 'edit') {
      replies.classify = { substantial: true, category: 'thought' };
      notes.updateNote(id, { body: '新正文' });
    }
    if (action === 'global')
      db.exec(
        'UPDATE runtime_settings SET allow_ai_read_notes=0; UPDATE runtime_settings SET allow_ai_read_notes=1',
      );
    if (action === 'book')
      db.exec(
        'UPDATE books SET allow_outbound_content=0; UPDATE books SET allow_outbound_content=1',
      );
    if (action === 'delete') notes.deleteNote(id);
    if (action === 'clear') notes.updateNote(id, { body: '' });
    if (action === 'manual') notes.updateNote(id, { category: 'connection' });
    if (action === 'trash') server.getBookService()!.softDeleteBook('ours');
    hold.resolve(draft);
    await vi.waitFor(() =>
      expect(usage()).toContainEqual({
        task_type: 'research',
        status: 'canceled',
      }),
    );
    if (action === 'edit') {
      await finished(id);
      expect(notes.getNote(id)).toMatchObject({
        body: '新正文',
        category: 'thought',
      });
    } else expect(snapshot(id)).toBe(action === 'clear' ? null : body);
    if (action === 'manual')
      expect(notes.getNote(id)).toMatchObject({
        category: 'connection',
        categorySource: 'manual',
      });
    expect(db.prepare('SELECT * FROM note_ai_drafts').all()).toEqual([]);
  },
);
