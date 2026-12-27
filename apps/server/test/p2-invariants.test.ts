import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  createManualClock,
  SOFT_DELETE_RETENTION_MS,
  type ChatThreadRecord,
  type CreateNotesResponse,
  type ReflectiveDialogueResponse,
  type SaveInsightResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { p2Fixture } from '../../../scripts/lib/p2-fixture.ts';
import { createQianduServer } from '../src/http/server.ts';
import { buildValidPdfFixture } from './pdf-fixture.ts';
import { sourceText } from './prep-model.ts';

async function setup(resources: AsyncDisposableStack) {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-p2-'));
  resources.defer(() => rmSync(root, { recursive: true, force: true }));
  const clock = createManualClock('2026-12-15T12:00:00Z');
  const logs: string[] = [];
  const log = (message: string) => logs.push(message);
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: root,
    clock,
    purgeSweepIntervalMs: 0,
    noteAiDebounceMs: 25,
    gateway: { maxRetries: 0 },
    logger: { warn: log, info: log, error: log },
  });
  const { url } = await server.start();
  resources.defer(() => server.stop());
  const fixture = await p2Fixture(url, resources);
  const { api } = fixture;
  async function upload(text: string, allowed = true) {
    const { book, job } = await api<UploadBookResponse>(
      `books?readingMode=reflective&subGenre=philosophy&allowOutboundContent=${allowed}`,
      buildValidPdfFixture({
        pages: [{ lines: [{ text, y: 670 }] }],
        outlines: [{ title: 'Practice', pageNumber: 1 }],
      }),
      'POST',
      201,
    );
    await api(`jobs/${job!.id}/events`);
    return book.id;
  }
  const annotate = (book: string, body: string, quote: string) =>
    api<CreateNotesResponse>(
      `books/${book}/notes`,
      {
        type: 'margin',
        body,
        anchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          startOffset: 0,
          endOffset: quote.length,
          quote,
          contextBefore: '',
          contextAfter: '',
        },
      },
      'POST',
      201,
    );
  return {
    ...fixture,
    db: server.getDatabase()!.db,
    server,
    clock,
    logs,
    upload,
    annotate,
    url,
  };
}

it('keeps parser, field validation and persistence errors distinct on settings PATCH', async () => {
  await using resources = new AsyncDisposableStack();
  const { api, url, db } = await setup(resources);
  const path = 'settings/privacy';
  const initial = await api(path);
  const unsupported = await fetch(`${url}/v1/${path}`, {
    method: 'PATCH',
    body: '{}',
  });
  expect(unsupported.status).toBe(415);
  expect(await unsupported.json()).toMatchObject({
    error: { code: 'VALIDATION_ERROR' },
  });
  for (const [value, status] of [
    ['bad', 400],
    ['x'.repeat(65536), 413],
  ] as const)
    expect(
      await api(path, { allowAiReadNotes: value }, 'PATCH', status),
    ).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  db.exec(
    `CREATE TEMP TRIGGER reject_privacy BEFORE UPDATE OF allow_ai_read_notes ON runtime_settings BEGIN SELECT RAISE(ABORT,'write failed'); END`,
  );
  expect(
    await api(path, { allowAiReadNotes: true }, 'PATCH', 500),
  ).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
  expect(await api(path)).toEqual(initial);
});

it('keeps local quote search independent of note consent and restricts every private OR term to the body', async () => {
  await using resources = new AsyncDisposableStack();
  const { api, server, upload, annotate, prompts } = await setup(resources);
  const book = await upload('privatephrase unpublished page', false);
  const { note } = await annotate(book, '读者感悟', 'privatephrase');
  const retrieval = server.getHybridRetrievalService()!;
  for (const term of ['感悟', 'privatephrase'])
    expect(await api(`notes?q=${encodeURIComponent(term)}`)).toMatchObject({
      notes: [{ id: note.id }],
    });
  expect(await retrieval.searchNotes('感悟')).toEqual([]);
  await api('settings/privacy', { allowAiReadNotes: true }, 'PATCH');
  expect(await retrieval.searchNotes('absent privatephrase')).toEqual([]);
  expect(await retrieval.searchNotes('absent 感悟')).toMatchObject([
    { id: note.id, quote: null, physicalPage: null },
  ]);
  expect(
    await api(
      `books/${book}/selection-query`,
      {
        content: 'selected private text',
        physicalPage: 1,
        requestId: randomUUID(),
      },
      'POST',
      403,
    ),
  ).toMatchObject({ error: { reason: 'book_not_authorized' } });
  const { thread } = await api<{ thread: ChatThreadRecord }>(
    'chat/threads',
    { kind: 'free_chat', bookId: book },
    'POST',
    201,
  );
  await api(`chat/threads/${thread.id}/messages`, {
    content: '感悟',
    physicalPage: 1,
    useNoteSearch: true,
    requestId: randomUUID(),
  });
  const mainPrompts = prompts.filter(
    (prompt) => !prompt.includes('local-search-query.v1'),
  );
  expect(prompts).toHaveLength(2);
  expect(mainPrompts).toHaveLength(1);
  expect(mainPrompts[0]).toContain('读者感悟');
  for (const prompt of prompts) {
    expect(prompt).not.toMatch(/privatephrase|unpublished/);
  }
});

it('carries a real trace through drafting, insight search and library chat, then purges only its book after seven days', async () => {
  await using resources = new AsyncDisposableStack();
  const {
    api,
    baseUrl,
    key,
    clock,
    db,
    prompts,
    searches,
    vectors,
    failedEmbeddings,
    failureMarker,
    logs,
    upload,
    annotate,
  } = await setup(resources);
  const embedding = {
    preset: 'custom',
    baseUrl: baseUrl + '/v1',
    modelId: 'vector',
    dimensions: 64,
    apiKey: key,
    enabled: true,
    isLocal: false,
  };
  const failure = await api(
    'settings/embedding/test',
    { ...embedding, modelId: 'fail-probe' },
    'POST',
    502,
  );
  expect(failedEmbeddings).toEqual([
    { input: '连接测试', model: 'fail-probe' },
  ]);
  expect(logs.join()).toContain('检索服务请求失败');
  expect(failure).toMatchObject({ error: { code: 'UPSTREAM_ERROR' } });
  expect(JSON.stringify(failure)).not.toContain(key);
  expect(logs.join()).not.toContain(key);
  expect(JSON.stringify(failure)).not.toContain(failureMarker);
  expect(logs.join()).not.toContain(failureMarker);
  await api('settings/embedding', embedding, 'PATCH');
  await api(
    'settings/web-search',
    {
      preset: 'deepseek-search',
      baseUrl,
      apiKey: key,
      enabled: true,
      isDefault: true,
    },
    'POST',
    201,
  );
  await api('settings/privacy', { allowAiReadNotes: true }, 'PATCH');
  const first = await upload(sourceText);
  const other = await upload('Active recall in a foreign chapter.');
  prompts.length = 0;
  const open = () =>
    api<ReflectiveDialogueResponse>(`books/${first}/reflective/dialogue`, {});
  expect(await open()).toMatchObject({
    isEmptyState: true,
    thread: null,
    openingMessage: null,
  });
  expect(prompts).toHaveLength(0);
  const body = '这里的 Active recall 为什么有效？';
  const { note } = await annotate(first, body, sourceText);
  const count = (table: string, id = first) =>
    Number(
      db
        .prepare(`SELECT count(*) AS total FROM ${table} WHERE book_id=?`)
        .get(id)!.total,
    );
  await vi.waitFor(() => expect(count('note_ai_drafts')).toBe(1), {
    timeout: 5000,
  });
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain('批注分类');
  expect(prompts[1]).toContain(sourceText);
  expect(prompts[1]).not.toContain('foreign chapter');
  expect(searches).toEqual([]);
  const opening = await open();
  expect(opening.thread?.openingTrace).toMatchObject({
    source: 'annotation',
    quote: sourceText,
  });
  expect(opening.openingText).toContain(body);
  expect(JSON.stringify(opening)).not.toMatch(
    /停留|时长|回读|dwell|reread|foreign chapter/i,
  );
  expect(prompts).toHaveLength(2);
  const linked = opening.thread!.id;
  const path = `chat/threads/${linked}`;
  const content = '自己的独特感悟';
  await api(`${path}/messages`, { content, requestId: randomUUID() });
  const reader = db
    .prepare("SELECT id FROM chat_messages WHERE thread_id=? AND role='user'")
    .get(linked)!;
  expect(
    await api(
      `${path}/save-insight`,
      { messageId: opening.openingMessage!.id },
      'POST',
      400,
    ),
  ).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  const saved = await api<SaveInsightResponse>(
    `${path}/save-insight`,
    { messageId: reader.id },
    'POST',
    201,
  );
  expect(saved.note.body).toBe(content);
  expect(
    db
      .prepare('SELECT note_id FROM notes_fts WHERE note_id=?')
      .all(saved.note.id),
  ).toEqual([{ note_id: saved.note.id }]);
  expect(await api(`notes?q=${encodeURIComponent('独特')}`)).toMatchObject({
    notes: [{ id: saved.note.id, type: 'insight', body: content }],
  });
  await annotate(other, '其他笔记', 'Active recall');
  await vi.waitFor(
    () =>
      expect([
        count('note_embeddings'),
        count('note_embeddings', other),
      ]).toEqual([2, 1]),
    { timeout: 5000 },
  );
  const { thread } = await api<{ thread: ChatThreadRecord }>(
    'chat/threads',
    { kind: 'free_chat' },
    'POST',
    201,
  );
  const query = {
    requestId: randomUUID(),
    content: 'Active recall',
    useWebSearch: true,
    useNoteSearch: true,
  };
  const send = () => api<string>(`chat/threads/${thread.id}/messages`, query);
  const response = await send();
  expect(response).toContain('book_chunk');
  expect(searches).toEqual([query.content]);
  expect(vectors).toContain(query.content);
  const reply = () =>
    db
      .prepare(
        "SELECT content,model_meta_json,jump_cards_json FROM chat_messages WHERE thread_id=? AND role='assistant'",
      )
      .get(thread.id);
  expect(reply()?.model_meta_json).toContain(first);
  expect(reply()?.model_meta_json).toContain(note.id);
  expect(reply()?.jump_cards_json).not.toContain('B99');
  const tables = [
    'book_chunks',
    'notes',
    'note_ai_drafts',
    'chunk_embeddings',
    'note_embeddings',
    'chat_threads',
    'notes_fts',
    'book_chunks_fts',
  ];
  const retained = [
    'book_chunks',
    'notes',
    'chunk_embeddings',
    'note_embeddings',
    'notes_fts',
    'book_chunks_fts',
  ];
  for (const table of tables) expect(count(table), table).toBeGreaterThan(0);
  for (const table of retained)
    expect(count(table, other), table).toBeGreaterThan(0);
  const messages = () =>
    db.prepare('SELECT id FROM chat_messages WHERE thread_id=?').all(linked);
  expect(messages()).toHaveLength(3);
  const usage = () =>
    db
      .prepare(
        "SELECT * FROM model_usage_logs WHERE task_type='chat' AND status='succeeded'",
      )
      .all();
  const before = usage();
  expect(before).toHaveLength(2);
  await api(`books/${first}`, undefined, 'DELETE');
  clock.advanceBy(SOFT_DELETE_RETENTION_MS - 1);
  expect(await api('books/purge-expired', {})).toMatchObject({
    purgedCount: 0,
  });
  clock.advanceBy(1);
  expect(await api('books/purge-expired', {})).toMatchObject({
    purgedBookIds: [first],
  });
  for (const table of tables) expect(count(table), table).toBe(0);
  for (const table of retained)
    expect(count(table, other), table).toBeGreaterThan(0);
  expect(messages()).toEqual([]);
  expect(reply()).toEqual({
    content: '引用的书籍已永久删除',
    model_meta_json: null,
    jump_cards_json: '[]',
  });
  expect(db.prepare('SELECT * FROM gateway_idempotency').all()).toEqual([]);
  const hits = prompts.length;
  const replay = await send();
  expect(replay).toContain('引用的书籍已永久删除');
  expect(replay).not.toContain(sourceText);
  expect(prompts).toHaveLength(hits);
  expect(usage()).toEqual(before);
  expect(logs.join()).not.toContain(key);
}, 15000);
