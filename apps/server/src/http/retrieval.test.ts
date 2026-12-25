import { mkdtempSync, rmSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { randomInt, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Socket } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import {
  buildJobEventsRoute,
  createManualClock,
  SOFT_DELETE_RETENTION_MS,
  type CapabilitiesResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { blockWrites, holdRequest } from '../../test/controlled-io.ts';
import { createQianduServer, type QianduServerOptions } from './server.ts';
import { withImmediateTransaction } from '../db/database.ts';
import {
  allowedProvider,
  localEndpoint,
  publicAddress,
} from '../retrieval/outbound.ts';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup(options: Partial<QianduServerOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-retrieval-'));
  const clock = createManualClock('2026-12-12T00:00:00.000Z');
  const logs: string[] = [];
  const log = (message: string) => logs.push(message);
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: join(root, 'web'),
    clock,
    logger: { warn: log, error: log, info: log },
    ...options,
  });
  cleanup.push(async () => {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  });
  let { url } = await server.start();
  async function restart() {
    await server.stop();
    url = (await server.start()).url;
    return server.getDatabase()!.db;
  }
  async function api(
    path: string,
    method = 'GET',
    body?: unknown,
    status = 200,
  ) {
    const response = await fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  }
  async function upload(text: string | string[], allowed = true) {
    const response = await fetch(
      `${url}/v1/books?readingMode=reflective&allowOutboundContent=${allowed}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/pdf',
          'x-filename': 'Book.pdf',
        },
        body: Uint8Array.from(
          buildValidPdfFixture({
            pages: (Array.isArray(text) ? text : [text]).map((page) =>
              page
                ? { lines: [{ text: page, y: 700 }] }
                : { lines: [], scannedImage: {} },
            ),
            outlines: [{ title: 'Start', pageNumber: 1 }],
          }),
        ),
      },
    );
    expect(response.status).toBe(201);
    const { book, job } = (await response.json()) as UploadBookResponse;
    await (await fetch(url + buildJobEventsRoute(job!.id))).text();
    expect(
      server.getParseJobQueue()!.getLatestJobForBook(book.id)?.status,
    ).toBe('succeeded');
    return book.id;
  }
  return {
    server,
    clock,
    get url() {
      return url;
    },
    logs,
    api,
    upload,
    restart,
    db: server.getDatabase()!.db,
    notes: server.getNoteService()!,
    retrieval: server.getHybridRetrievalService()!,
  };
}

function margin(bookId: string, body = '我的体悟', quote = '逻辑') {
  return {
    bookId,
    type: 'margin' as const,
    body,
    anchor: {
      kind: 'quote' as const,
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native' as const,
      startOffset: 0,
      endOffset: quote.length,
      quote,
      contextBefore: '',
      contextAfter: 'private-context',
    },
  };
}

async function stub(
  handler: (req: IncomingMessage, res: ServerResponse, raw: string) => void,
  connected?: (socket: Socket) => void,
) {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    handler(req, res, raw);
  });
  if (connected) server.on('connection', connected);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  return `http://127.0.0.1:${address.port}`;
}

it('replaces OCR chunks and tokens on repeated recognition and keeps original offsets', async () => {
  let source = '旧文'.repeat(250) + '\n\n' + 'word '.repeat(240);
  const completed: string[] = [];
  const { api, upload, url, db, retrieval, logs } = await setup({
    parseQueueHooks: {
      onOcrFinished: ({ bookId }) => completed.push(bookId),
    },
    ocrEngine: {
      kind: 'paddleocr',
      async recognizePage() {
        return {
          canonicalText: source,
          paragraphs: source.split('\n\n').map((text, index) => ({
            text,
            index,
            startOffset: source.indexOf(text),
            endOffset: source.indexOf(text) + text.length,
            yTop: 1,
            yBottom: 2,
            fontSize: 12,
            lineCount: 1,
          })),
          wordBoxes: [],
          pageWidth: 200,
          pageHeight: 200,
          model: 'PP-OCRv6',
        };
      },
      async testConnection() {
        throw new Error('unexpected test');
      },
    },
  });
  await api('/v1/ocr/settings', 'PUT', {
    enabled: true,
    baseUrl: 'http://127.0.0.1:9999',
    apiKey: randomUUID(),
  });
  const bookId = await upload('');
  expect(
    db
      .prepare(
        'SELECT start_offset,end_offset FROM book_chunks ORDER BY chunk_index',
      )
      .all(),
  ).toEqual([
    { start_offset: 0, end_offset: 500 },
    { start_offset: 502, end_offset: 1701 },
  ]);
  source = '新文';
  const priorHooks = completed.length;
  db.exec(
    `CREATE TEMP TRIGGER fail_chunk BEFORE INSERT ON book_chunks BEGIN SELECT RAISE(ABORT, 'index unavailable'); END;`,
  );
  for (let round = 0; round < 2; round++) {
    const result = (await api(
      `/v1/books/${bookId}/ocr`,
      'POST',
      { pages: [1] },
      202,
    )) as { job: { id: string } };
    await (await fetch(url + buildJobEventsRoute(result.job.id))).text();
    if (round === 0) {
      expect(completed.slice(priorHooks)).toEqual([bookId]);
      expect(logs.join()).toContain('原文索引更新失败');
      expect(db.prepare('SELECT * FROM book_chunks').all()).toEqual([]);
      expect(db.prepare('SELECT * FROM book_chunks_fts').all()).toEqual([]);
      db.exec('DROP TRIGGER fail_chunk');
      expect(await retrieval.searchBooks('新文')).toMatchObject([
        { text: '新文' },
      ]);
    }
    expect(db.prepare('SELECT * FROM book_chunks_fts').all()).toHaveLength(1);
    expect(await retrieval.searchBooks('旧文')).toEqual([]);
    expect(await retrieval.searchBooks('新文')).toMatchObject([
      { layerType: 'ocr', text: '新文' },
    ]);
  }
});

const embedding = '/v1/settings/embedding';
it('embeds only the changed OCR page and repairs a missing layer after restart', async () => {
  const inputs: string[] = [];
  const baseUrl = await stub((_request, response, raw) => {
    const { input, dimensions } = JSON.parse(raw);
    inputs.push(input);
    response.end(
      JSON.stringify({ data: [{ embedding: Array(dimensions).fill(1) }] }),
    );
  });
  let first = '旧文';
  const { api, upload, url, db, server, clock } = await setup({
    ocrEngine: {
      kind: 'paddleocr',
      async recognizePage({ filename }) {
        return {
          canonicalText: filename === 'page-1.png' ? first : '保留第二页',
          paragraphs: [],
          wordBoxes: [],
          pageWidth: 200,
          pageHeight: 200,
          model: 'PP-OCRv6',
        };
      },
      async testConnection() {
        throw new Error('unexpected test');
      },
    },
  });
  await api('/v1/ocr/settings', 'PUT', {
    enabled: true,
    baseUrl,
    apiKey: randomUUID(),
  });
  const bookId = await upload(['', '']);
  await api(embedding, 'PATCH', {
    preset: 'custom',
    baseUrl,
    enabled: true,
    dimensions: 64,
    isLocal: false,
    apiKey: randomUUID(),
  });
  const complete = () =>
    vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: 2,
      }),
    );
  await complete();
  expect(inputs.splice(0).sort()).toEqual(['旧文', '保留第二页'].sort());
  async function recognize() {
    const result = (await api(
      `/v1/books/${bookId}/ocr`,
      'POST',
      { pages: [1] },
      202,
    )) as { job: { id: string } };
    await (await fetch(url + buildJobEventsRoute(result.job.id))).text();
    expect(server.getParseJobQueue()!.getLatestJobForBook(bookId)?.status).toBe(
      'succeeded',
    );
  }
  first = '替换第一页';
  await recognize();
  await complete();
  expect(inputs.splice(0)).toEqual([first]);
  await recognize();
  await complete();
  expect(inputs).toEqual([]);
  const beforeRollback = await api(embedding + '/status');
  clock.advanceBy(1000);
  expect(() =>
    withImmediateTransaction(db, () => {
      db.prepare(
        `UPDATE book_pages SET canonical_text='回滚' WHERE book_id=? AND physical_page=1 AND layer_type='ocr'`,
      ).run(bookId);
      expect(
        db.prepare('SELECT physical_page FROM pending_chunk_pages').all(),
      ).toEqual([{ physical_page: 1 }]);
      expect(db.prepare('SELECT * FROM book_chunks_fts').all()).toHaveLength(1);
      throw new Error('rollback');
    }),
  ).toThrow('rollback');
  expect(db.prepare('SELECT status FROM embedding_index_state').get()).toEqual({
    status: 'completed',
  });
  expect(await api(embedding + '/status')).toEqual(beforeRollback);
  expect(db.prepare('SELECT * FROM pending_chunk_pages').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM book_chunks_fts').all()).toHaveLength(2);
  expect(
    db.prepare('SELECT chunk_id FROM chunk_embeddings').all(),
  ).toHaveLength(2);
  db.exec(
    `CREATE TEMP TRIGGER fail_chunk BEFORE INSERT ON book_chunks BEGIN SELECT RAISE(ABORT, 'index unavailable'); END;`,
  );
  first = '重启恢复';
  await recognize();
  await vi.waitFor(async () =>
    expect(await api(embedding + '/status')).toMatchObject({
      status: 'running',
    }),
  );
  expect(inputs).toEqual([]);
  expect(db.prepare('SELECT text FROM book_chunks').all()).toEqual([
    { text: '保留第二页' },
  ]);
  expect(
    db.prepare('SELECT count(*) AS count FROM chunk_embeddings').get(),
  ).toEqual({ count: 1 });
  await server.stop();
  await server.start();
  const restarted = server.getDatabase()!.db;
  await vi.waitFor(() =>
    expect(
      restarted
        .prepare('SELECT status,indexed_chunks FROM embedding_index_state')
        .get(),
    ).toEqual({ status: 'completed', indexed_chunks: 2 }),
  );
  expect(inputs).toEqual([first]);
  const matches = restarted.prepare(
    'SELECT count(*) AS hits FROM book_chunks_fts WHERE book_chunks_fts MATCH ?',
  );
  expect(matches.get('替换')).toEqual({ hits: 0 });
  expect(matches.get('恢复')).toEqual({ hits: 1 });
  expect(matches.get('保留')).toEqual({ hits: 1 });
});

it.each(['pages', 'global'] as const)(
  'recovers an embedding schedule write failure through the %s entrypoint',
  async (entrypoint) => {
    const inputs: string[] = [];
    const baseUrl = await stub((_request, response, raw) => {
      inputs.push(JSON.parse(raw).input);
      response.end(
        JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }),
      );
    });
    const { api, upload, db } = await setup();
    const bookId = await upload('original page', entrypoint === 'pages');
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      dimensions: 64,
      isLocal: false,
      apiKey: randomUUID(),
    });
    await vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: entrypoint === 'pages' ? 1 : 0,
      }),
    );
    let attempts = 0;
    db.function('count_attempt', () => ++attempts);
    db.exec(`CREATE TEMP TRIGGER fail_schedule BEFORE UPDATE ON embedding_index_state
      BEGIN SELECT count_attempt(); SELECT RAISE(ABORT, 'schedule unavailable'); END;`);
    if (entrypoint === 'pages') {
      withImmediateTransaction(db, () => {
        db.prepare(
          'UPDATE book_pages SET canonical_text=? WHERE book_id=? AND physical_page=1',
        ).run('latest page', bookId);
      });
    } else {
      await api(`/v1/books/${bookId}`, 'PATCH', { allowOutboundContent: true });
    }
    await Promise.resolve();
    expect(attempts).toBe(1);
    expect(db.prepare('SELECT kind FROM embedding_changes').all()).toEqual([
      { kind: entrypoint === 'global' ? 'recovery' : 'pages' },
    ]);
    expect(await api(embedding + '/status')).toMatchObject({
      status: 'running',
    });
    if (entrypoint === 'pages') {
      expect(
        db.prepare('SELECT physical_page FROM pending_chunk_pages').all(),
      ).toEqual([{ physical_page: 1 }]);
      await vi.waitFor(() => expect(attempts).toBe(2), { timeout: 2000 });
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'running',
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(attempts).toBe(2);
    }
    expect(inputs.splice(0)).toEqual(
      entrypoint === 'pages' ? ['original page'] : [],
    );
    expect(
      db.prepare('SELECT status FROM embedding_index_state').get(),
    ).toEqual({ status: 'completed' });
    db.exec('DROP TRIGGER fail_schedule');
    const latest = entrypoint === 'pages' ? 'latest page' : 'original page';
    await vi.waitFor(
      () => {
        expect(
          db
            .prepare(
              `SELECT c.text FROM book_chunks c JOIN chunk_embeddings e
        ON c.id=e.chunk_id AND c.content_hash=e.content_hash JOIN embedding_index_state s
        ON s.config_fingerprint=e.config_fingerprint WHERE s.status='completed' AND s.indexed_chunks=1`,
            )
            .all(),
        ).toEqual([{ text: latest }]);
      },
      { timeout: 3000 },
    );
    expect(inputs).toEqual([latest]);
    expect(db.prepare('SELECT * FROM pending_chunk_pages').all()).toEqual([]);
    expect(
      db.prepare('SELECT count(*) AS count FROM embedding_changes').get(),
    ).toEqual({
      count: 0,
    });
  },
);

it.each(['persistent', 'first write only'] as const)(
  'recovers a new book after a chunk insert failure (%s)',
  async (fault) => {
    const persistent = fault === 'persistent';
    const inputs: string[] = [];
    const vector = JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] });
    let delayed: ServerResponse | undefined;
    const baseUrl = await stub((_request, response, raw) => {
      const { input } = JSON.parse(raw);
      inputs.push(input);
      if (!persistent && input === 'new page') delayed = response;
      else response.end(vector);
    });
    const { api, upload, db, logs, clock } = await setup();
    const existing = persistent ? [] : ['existing page'];
    if (existing.length) await upload(existing);
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      dimensions: 64,
      isLocal: false,
      apiKey: randomUUID(),
    });
    await vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: existing.length,
      }),
    );
    expect(inputs).toEqual(existing);
    let attempts = 0;
    db.function('reject_chunk', () => (++attempts === 1 || persistent ? 1 : 0));
    db.exec(`CREATE TEMP TRIGGER fail_chunks BEFORE INSERT ON book_chunks
      WHEN reject_chunk() BEGIN SELECT RAISE(ABORT, 'chunks unavailable'); END;`);
    const pages = persistent
      ? ['new first page', 'new second page']
      : ['new page'];
    const bookId = await upload(pages);
    expect(logs.join()).toContain('原文索引更新失败');
    expect(attempts).toBeGreaterThan(0);
    expect(
      db
        .prepare(
          'SELECT import_status,allow_outbound_content FROM books WHERE id=?',
        )
        .get(bookId),
    ).toEqual({ import_status: 'readable', allow_outbound_content: 1 });
    expect(await api(embedding + '/status')).toMatchObject({
      status: 'running',
    });
    if (persistent) {
      await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));
      expect(inputs).toEqual([]);
      expect(
        db
          .prepare(
            'SELECT physical_page FROM pending_chunk_pages ORDER BY physical_page',
          )
          .all(),
      ).toEqual([{ physical_page: 1 }, { physical_page: 2 }]);
      expect(db.prepare('SELECT * FROM book_chunks_fts').all()).toEqual([]);
      expect(db.prepare('SELECT * FROM chunk_embeddings').all()).toEqual([]);
      db.exec('DROP TRIGGER fail_chunks');
    } else {
      await vi.waitFor(() => expect(delayed).toBeDefined());
      expect(attempts).toBe(2);
      delayed!.end(vector);
    }
    const total = existing.length + pages.length;
    await vi.waitFor(
      () =>
        expect(
          db
            .prepare(
              'SELECT status,indexed_chunks,total_chunks FROM embedding_index_state',
            )
            .get(),
        ).toEqual({
          status: 'completed',
          indexed_chunks: total,
          total_chunks: total,
        }),
      { timeout: 3000 },
    );
    expect(inputs).toEqual([...existing, ...pages]);
    expect(db.prepare('SELECT * FROM pending_chunk_pages').all()).toEqual([]);
    expect(
      db
        .prepare(
          `SELECT c.text FROM book_chunks c
      JOIN book_chunks_fts f ON f.chunk_id=c.id AND f.book_id=c.book_id
      JOIN chunk_embeddings e ON e.chunk_id=c.id AND e.content_hash=c.content_hash
      WHERE c.book_id=? AND f.tokens MATCH 'new' AND length(e.vector)=256 ORDER BY c.physical_page`,
        )
        .all(bookId),
    ).toEqual(pages.map((text) => ({ text })));
    const completed = await api(embedding + '/status');
    clock.advanceBy(1000);
    expect(() =>
      withImmediateTransaction(db, () => {
        db.prepare("UPDATE books SET import_status='parsing' WHERE id=?").run(
          bookId,
        );
        db.prepare("UPDATE books SET import_status='readable' WHERE id=?").run(
          bookId,
        );
        expect(db.prepare('SELECT kind FROM embedding_changes').all()).toEqual([
          { kind: 'pages' },
        ]);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(db.prepare('SELECT * FROM embedding_changes').all()).toEqual([]);
    expect(await api(embedding + '/status')).toEqual(completed);
    expect(inputs).toEqual([...existing, ...pages]);
  },
);

it('recovers local chunk creation without another edit or reindex', async () => {
  const inputs: string[] = [];
  const baseUrl = await stub((_request, response, raw) => {
    inputs.push(JSON.parse(raw).input);
    response.end(JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }));
  });
  const { api, upload, db } = await setup();
  const bookId = await upload(['first page', 'second page']);
  withImmediateTransaction(db, () => {
    db.prepare(
      'UPDATE book_pages SET canonical_text=? WHERE book_id=? AND physical_page=1',
    ).run('latest first page', bookId);
  });
  let attempts = 0;
  db.function('chunk_attempt', () => ++attempts);
  db.exec(`CREATE TEMP TRIGGER fail_chunks BEFORE INSERT ON book_chunks
    BEGIN SELECT chunk_attempt(); SELECT RAISE(ABORT, 'chunks unavailable'); END;`);
  await api(embedding, 'PATCH', {
    preset: 'custom',
    baseUrl,
    enabled: true,
    dimensions: 64,
  });
  await vi.waitFor(() => expect(attempts).toBe(1));
  expect(await api(embedding + '/status')).toMatchObject({
    status: expect.stringMatching(/^(failed|running)$/),
  });
  expect(inputs).toEqual([]);
  expect(
    db.prepare('SELECT physical_page FROM pending_chunk_pages').all(),
  ).toEqual([{ physical_page: 1 }]);
  db.exec('DROP TRIGGER fail_chunks');
  await vi.waitFor(
    async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: 2,
        totalChunks: 2,
      }),
    { timeout: 3000 },
  );
  expect(inputs).toEqual(['latest first page', 'second page']);
  expect(
    db
      .prepare(
        `SELECT c.text FROM book_chunks c JOIN chunk_embeddings e
    ON c.id=e.chunk_id AND c.content_hash=e.content_hash ORDER BY c.physical_page`,
      )
      .all(),
  ).toEqual([{ text: 'latest first page' }, { text: 'second page' }]);
  expect(db.prepare('SELECT * FROM pending_chunk_pages').all()).toEqual([]);
});

it.each(['chunk_embeddings', 'note_embeddings'] as const)(
  'retries local %s insertion with the returned vector and continues the latest work',
  async (table) => {
    const inputs: string[] = [];
    const baseUrl = await stub((_request, response, raw) => {
      inputs.push(JSON.parse(raw).input);
      response.end(
        JSON.stringify({
          data: [{ embedding: Array(64).fill(inputs.length) }],
        }),
      );
    });
    const { api, upload, db, notes } = await setup();
    const bookId = await upload(['first page', 'second page']);
    notes.createNote(bookId, margin(bookId, 'my note', 'first'));
    await api('/v1/settings/privacy', 'PATCH', { allowAiReadNotes: true });
    using failure = blockWrites(db, table);
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      dimensions: 64,
    });
    await vi.waitFor(() => expect(failure.attempts).toBe(1));
    expect(await api(embedding + '/status')).toMatchObject({
      status: expect.stringMatching(/^(failed|running)$/),
    });
    const sent =
      table === 'chunk_embeddings'
        ? ['first page']
        : ['first page', 'second page', 'my note\nfirst'];
    expect(inputs).toEqual(sent);
    expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
    await vi.waitFor(() => expect(failure.attempts).toBe(2), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(failure.attempts).toBe(2);
    expect(inputs).toEqual(sent);
    failure.restore();
    await vi.waitFor(
      async () =>
        expect(await api(embedding + '/status')).toMatchObject({
          status: 'completed',
          indexedChunks: 2,
          totalChunks: 2,
          indexedNotes: 1,
          totalNotes: 1,
        }),
      { timeout: 3000 },
    );
    expect(inputs).toEqual(['first page', 'second page', 'my note\nfirst']);
    expect(
      db
        .prepare(
          `SELECT c.text,e.vector FROM book_chunks c JOIN chunk_embeddings e
      ON c.id=e.chunk_id AND c.content_hash=e.content_hash ORDER BY c.physical_page`,
        )
        .all()
        .map((row) => [
          row.text,
          Buffer.from(row.vector as Uint8Array).readFloatLE(),
        ]),
    ).toEqual([
      ['first page', 1],
      ['second page', 2],
    ]);
    const vector = db
      .prepare('SELECT vector,includes_quote FROM note_embeddings')
      .get()!;
    expect(vector.includes_quote).toBe(1);
    expect(Buffer.from(vector.vector as Uint8Array).readFloatLE()).toBe(3);
  },
);

it.each(['edit', 'revoke', 'config', 'stop'] as const)(
  'discards the buffered vector on %s during local write backoff',
  async (action) => {
    const inputs: string[] = [];
    const baseUrl = await stub((_request, response, raw) => {
      inputs.push(JSON.parse(raw).input);
      response.end(
        JSON.stringify({
          data: [{ embedding: Array(64).fill(inputs.length) }],
        }),
      );
    });
    const { api, upload, db, server, logs } = await setup();
    const bookId = await upload('old page');
    using failure = blockWrites(db, 'chunk_embeddings');
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      dimensions: 64,
      isLocal: false,
      apiKey: randomUUID(),
    });
    await vi.waitFor(() => expect(logs.join()).toContain('向量索引暂不可写'));
    expect(inputs).toEqual(['old page']);
    expect(db.prepare('SELECT * FROM chunk_embeddings').all()).toEqual([]);
    expect(failure.attempts).toBeGreaterThan(0);
    failure.restore();
    if (action === 'stop') {
      db.exec('BEGIN IMMEDIATE');
      await server.stop();
      expect(db.isOpen).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(inputs).toEqual(['old page']);
      return;
    }
    if (action === 'edit') {
      withImmediateTransaction(db, () => {
        db.prepare(
          'UPDATE book_pages SET canonical_text=? WHERE book_id=?',
        ).run('new page', bookId);
      });
    } else if (action === 'revoke') {
      await api(`/v1/books/${bookId}`, 'PATCH', {
        allowOutboundContent: false,
      });
    } else await api(embedding, 'PATCH', { modelId: 'new-model' });
    await vi.waitFor(
      async () =>
        expect(await api(embedding + '/status')).toMatchObject({
          status: 'completed',
          indexedChunks: action === 'revoke' ? 0 : 1,
        }),
      { timeout: 3000 },
    );
    expect(inputs).toEqual(
      action === 'edit'
        ? ['old page', 'new page']
        : action === 'config'
          ? ['old page', 'old page']
          : ['old page'],
    );
    expect(
      db
        .prepare('SELECT vector FROM chunk_embeddings')
        .all()
        .map((row) => Buffer.from(row.vector as Uint8Array).readFloatLE()),
    ).toEqual(action === 'revoke' ? [] : [2]);
    expect(
      db
        .prepare(
          `SELECT count(*) AS count FROM chunk_embeddings e
      JOIN embedding_index_state s ON e.config_fingerprint=s.config_fingerprint`,
        )
        .get(),
    ).toEqual({
      count: action === 'revoke' ? 0 : 1,
    });
  },
);

it.each([429, 401])(
  'keeps a persisted %i failure across restart and new imports until explicit reindex',
  async (statusCode) => {
    const inputs: string[] = [];
    const baseUrl = await stub((_request, response, raw) => {
      inputs.push(JSON.parse(raw).input);
      if (inputs.length === 1) return response.writeHead(statusCode).end('{}');
      response.end(
        JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }),
      );
    });
    const { api, upload, db, restart, clock } = await setup();
    const bookId = await upload('original page');
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      dimensions: 64,
      isLocal: false,
      apiKey: randomUUID(),
    });
    const state = 'SELECT * FROM embedding_index_state';
    await vi.waitFor(() =>
      expect(db.prepare(state).get()).toMatchObject({
        status: 'failed',
        last_error: '服务请求失败，请检查地址、密钥和服务状态。',
      }),
    );
    const persisted = db.prepare(state).get();
    const failed = await api(embedding + '/status');
    expect(inputs).toEqual(['original page']);
    clock.advanceBy(1000);
    const reopened = await restart();
    expect(await api(embedding + '/status')).toEqual(failed);
    await api(embedding, 'PATCH', { dimensions: 64 });
    withImmediateTransaction(reopened, () => {
      reopened
        .prepare('UPDATE book_pages SET canonical_text=? WHERE book_id=?')
        .run('latest page', bookId);
    });
    const added = await upload('another book');
    expect(
      reopened
        .prepare(
          "SELECT book_id FROM book_chunks_fts WHERE book_chunks_fts MATCH 'another'",
        )
        .get(),
    ).toEqual({ book_id: added });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(inputs).toEqual(['original page']);
    expect(await api(embedding + '/status')).toEqual(failed);
    expect(reopened.prepare(state).get()).toEqual(persisted);
    await api(embedding + '/reindex', 'POST', {}, 202);
    await vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: 2,
        lastError: null,
      }),
    );
    expect(inputs.slice(1).sort()).toEqual(['another book', 'latest page']);
  },
);

it.each([null, '向量索引初始化失败。', '向量索引写入失败，请重试。'])(
  'resumes unfinished local chunk work on startup with last error %s',
  async (lastError) => {
    const inputs: string[] = [];
    const baseUrl = await stub((_request, response, raw) => {
      inputs.push(JSON.parse(raw).input);
      response.end(
        JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }),
      );
    });
    const { api, upload, db, restart, logs } = await setup();
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      dimensions: 64,
    });
    await vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
      }),
    );
    db.exec(`CREATE TEMP TRIGGER fail_chunks BEFORE INSERT ON book_chunks
      BEGIN SELECT RAISE(ABORT, 'chunks unavailable'); END;`);
    await upload('unfinished page');
    await vi.waitFor(() => expect(logs.join()).toContain('向量索引暂不可写'));
    expect(
      db.prepare('SELECT status FROM embedding_index_state').get(),
    ).toEqual({ status: 'running' });
    expect(inputs).toEqual([]);
    if (lastError)
      db.prepare(
        "UPDATE embedding_index_state SET status='failed',last_error=?",
      ).run(lastError);
    const reopened = await restart();
    await vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: 1,
        lastError: null,
      }),
    );
    expect(reopened.prepare('SELECT * FROM pending_chunk_pages').all()).toEqual(
      [],
    );
    expect(inputs).toEqual(['unfinished page']);
  },
);

it.each(['configuration', 'book grant'] as const)(
  'recovers a persisted upstream failure on an explicit %s change',
  async (change) => {
    const inputs: string[] = [];
    let recovered = false;
    const baseUrl = await stub((_request, response, raw) => {
      const { input, dimensions } = JSON.parse(raw);
      inputs.push(input);
      if (!recovered) return response.writeHead(429).end('{}');
      response.end(
        JSON.stringify({ data: [{ embedding: Array(dimensions).fill(2) }] }),
      );
    });
    const { api, upload, db } = await setup();
    const bookId = await upload('old page');
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      dimensions: 64,
      isLocal: false,
      apiKey: randomUUID(),
    });
    await vi.waitFor(() =>
      expect(
        db.prepare('SELECT status FROM embedding_index_state').get(),
      ).toEqual({ status: 'failed' }),
    );
    if (change === 'book grant')
      await api(`/v1/books/${bookId}`, 'PATCH', {
        allowOutboundContent: false,
      });
    withImmediateTransaction(db, () => {
      db.prepare('UPDATE book_pages SET canonical_text=? WHERE book_id=?').run(
        'latest page',
        bookId,
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(inputs).toEqual(['old page']);
    expect(await api(embedding + '/status')).toMatchObject({
      status: 'failed',
    });
    recovered = true;
    if (change === 'book grant')
      await api(`/v1/books/${bookId}`, 'PATCH', { allowOutboundContent: true });
    else await api(embedding, 'PATCH', { dimensions: 128 });
    await vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: 1,
        lastError: null,
      }),
    );
    expect(inputs).toEqual(['old page', 'latest page']);
    expect(
      db
        .prepare(
          `SELECT c.text,e.dimensions FROM book_chunks c JOIN chunk_embeddings e
      ON c.id=e.chunk_id AND c.content_hash=e.content_hash`,
        )
        .all(),
    ).toEqual([
      {
        text: 'latest page',
        dimensions: change === 'configuration' ? 128 : 64,
      },
    ]);
  },
);

it('cancels a pending request on config change and stops retries before closing SQLite', async () => {
  const replies: ServerResponse[] = [];
  const baseUrl = await stub((_request, response) => replies.push(response));
  const { api, upload, db, server } = await setup();
  await upload('first page');
  await api(embedding, 'PATCH', {
    preset: 'custom',
    baseUrl,
    enabled: true,
    dimensions: 64,
  });
  await vi.waitFor(() => expect(replies).toHaveLength(1));
  expect(replies[0]!.destroyed).toBe(false);
  db.exec(`CREATE TEMP TRIGGER fail_schedule BEFORE UPDATE ON embedding_index_state
    BEGIN SELECT RAISE(ABORT, 'schedule unavailable'); END;`);
  expect(() =>
    withImmediateTransaction(db, () => {
      db.exec('UPDATE runtime_settings SET ai_enabled=0 WHERE id=1');
      expect(db.prepare('SELECT kind FROM embedding_changes').all()).toEqual([
        { kind: 'global' },
      ]);
      throw new Error('rollback');
    }),
  ).toThrow('rollback');
  expect(await api(embedding + '/status')).toMatchObject({
    status: 'running',
    totalChunks: 1,
    canReindex: true,
  });
  expect(db.prepare('SELECT * FROM embedding_changes').all()).toEqual([]);
  expect(replies[0]!.destroyed).toBe(false);
  await api(embedding, 'PATCH', { modelId: 'new-model' });
  await vi.waitFor(() => expect(replies[0]!.destroyed).toBe(true));
  expect(await api(embedding + '/status')).toMatchObject({ status: 'running' });
  expect(db.prepare('SELECT * FROM chunk_embeddings').all()).toEqual([]);
  await server.stop();
  expect(db.isOpen).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(replies).toHaveLength(1);
});

it.each(['snapshot', 'progress', 'completion'] as const)(
  'recovers a failed %s status write without resending a cached vector',
  async (stage) => {
    const inputs: string[] = [];
    const baseUrl = await stub((_request, response, raw) => {
      inputs.push(JSON.parse(raw).input);
      response.end(
        JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }),
      );
    });
    const { api, db, upload, logs } = await setup();
    await upload('first page');
    const conditions = {
      snapshot:
        "NEW.status='running' AND NEW.total_chunks=1 AND NEW.indexed_chunks=0",
      progress: "NEW.status='running' AND NEW.indexed_chunks=1",
      completion: "NEW.status='completed'",
    };
    db.exec(`CREATE TEMP TRIGGER fail_progress BEFORE UPDATE ON embedding_index_state
      WHEN ${conditions[stage]} BEGIN SELECT RAISE(ABORT, 'status unavailable'); END;`);
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      dimensions: 64,
    });
    await vi.waitFor(() =>
      expect(logs.join()).toContain('向量索引状态暂不可写'),
    );
    expect(inputs).toEqual(stage === 'snapshot' ? [] : ['first page']);
    expect(await api(embedding + '/status')).toMatchObject({
      status: 'running',
    });
    db.exec('DROP TRIGGER fail_progress');
    await vi.waitFor(
      () =>
        expect(
          db
            .prepare('SELECT status,indexed_chunks FROM embedding_index_state')
            .get(),
        ).toEqual({ status: 'completed', indexed_chunks: 1 }),
      { timeout: 3000 },
    );
    expect(inputs).toEqual(['first page']);
  },
);

it.each([
  { statusCode: 429, refreshInFlight: true },
  { statusCode: 401, refreshInFlight: true },
  { statusCode: 429, refreshInFlight: false },
  { statusCode: 401, refreshInFlight: false },
])(
  'does not retry a failed embedding after an unrelated page refresh ($statusCode, in-flight $refreshInFlight)',
  async ({ statusCode, refreshInFlight }) => {
    const inputs: string[] = [];
    let delayed: ServerResponse | undefined;
    let recovered = false;
    const baseUrl = await stub((_request, response, raw) => {
      inputs.push(JSON.parse(raw).input);
      if (recovered)
        return response.end(
          JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }),
        );
      if (inputs.length === 1) {
        delayed = response;
        return;
      }
      response.statusCode = statusCode;
      response.end('{}');
    });
    const { api, upload, db, logs, retrieval, notes } = await setup();
    const bookId = await upload(['first page', 'second page']);
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      dimensions: 64,
    });
    await vi.waitFor(() => expect(inputs).toEqual(['first page']));
    if (refreshInFlight)
      withImmediateTransaction(db, () => {
        db.prepare(
          'UPDATE book_pages SET canonical_text=? WHERE book_id=? AND physical_page=2',
        ).run('updated second page', bookId);
      });
    if (statusCode === 401 && refreshInFlight)
      db.exec(`CREATE TEMP TRIGGER fail_error BEFORE UPDATE ON embedding_index_state
      WHEN NEW.status='failed' BEGIN SELECT RAISE(ABORT, 'cannot record failure'); END;`);
    delayed!.writeHead(statusCode).end('{}');
    await vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'failed',
        lastError: '服务请求失败，请检查地址、密钥和服务状态。',
      }),
    );
    if (statusCode === 401 && refreshInFlight) {
      expect(
        db.prepare('SELECT status FROM embedding_index_state').get(),
      ).toEqual({ status: 'running' });
      withImmediateTransaction(db, () => {
        db.prepare(
          'UPDATE book_pages SET canonical_text=? WHERE book_id=? AND physical_page=2',
        ).run('latest second page', bookId);
      });
      expect(inputs).toEqual(['first page']);
      db.exec('DROP TRIGGER fail_error');
    }
    await vi.waitFor(
      () =>
        expect(
          db
            .prepare('SELECT status,last_error FROM embedding_index_state')
            .get(),
        ).toEqual({
          status: 'failed',
          last_error: '服务请求失败，请检查地址、密钥和服务状态。',
        }),
      { timeout: 3000 },
    );
    expect(inputs).toEqual(['first page']);
    expect(logs.join()).toContain('检索服务请求失败');
    expect(logs.join()).toContain('向量索引重建失败');
    withImmediateTransaction(db, () => {
      db.prepare(
        'UPDATE book_pages SET canonical_text=? WHERE book_id=? AND physical_page=2',
      ).run('latest unrelated second page', bookId);
    });
    expect(
      db.prepare('SELECT physical_page FROM pending_chunk_pages').all(),
    ).toEqual([{ physical_page: 2 }]);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(inputs).toEqual(['first page']);
    expect(await api(embedding + '/status')).toMatchObject({
      status: 'failed',
      lastError: '服务请求失败，请检查地址、密钥和服务状态。',
    });
    expect(await retrieval.searchBooks('latest')).toMatchObject([
      { text: 'latest unrelated second page' },
    ]);
    notes.createNote(bookId, margin(bookId, 'unrelated note', 'first'));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(inputs).toEqual(['first page']);
    expect(await api(embedding + '/status')).toMatchObject({
      status: 'failed',
      lastError: '服务请求失败，请检查地址、密钥和服务状态。',
    });
    withImmediateTransaction(db, () => {
      db.prepare(
        'UPDATE book_pages SET canonical_text=? WHERE book_id=? AND physical_page=1',
      ).run('latest first page', bookId);
    });
    recovered = true;
    await api(embedding + '/reindex', 'POST', {}, 202);
    await vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: 2,
        lastError: null,
      }),
    );
    expect(inputs).toEqual([
      'first page',
      'latest first page',
      'latest unrelated second page',
    ]);
  },
);

it('recovers a stale before-send cancellation while a separate SQLite connection holds the write lock', async () => {
  const { api, upload, db, logs } = await setup();
  const bookId = await upload('original page');
  expect(db.prepare('PRAGMA journal_mode').get()).toEqual({
    journal_mode: 'wal',
  });
  db.exec('PRAGMA busy_timeout=30');
  const lock = new DatabaseSync(db.location()!, { timeout: 30 });
  cleanup.push(async () => {
    if (lock.isTransaction) lock.exec('ROLLBACK');
    lock.close();
  });
  const inputs: string[] = [];
  let connections = 0;
  let cancelled = false;
  const baseUrl = await stub(
    (_request, response, raw) => {
      inputs.push(JSON.parse(raw).input);
      response.end(
        JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }),
      );
    },
    (socket) => {
      if (++connections !== 1) return;
      socket.once('close', () => {
        cancelled = true;
      });
      withImmediateTransaction(db, () => {
        db.prepare(
          'UPDATE book_pages SET canonical_text=? WHERE book_id=? AND physical_page=1',
        ).run('latest page', bookId);
      });
      lock.exec('BEGIN IMMEDIATE');
    },
  );
  await api(embedding, 'PATCH', {
    preset: 'custom',
    baseUrl,
    enabled: true,
    dimensions: 64,
  });
  await vi.waitFor(() => expect(cancelled).toBe(true));
  expect(connections).toBe(1);
  expect(lock.isTransaction).toBe(true);
  expect(inputs).toEqual([]);
  expect(await api(embedding + '/status')).toMatchObject({
    status: 'running',
    lastError: null,
  });
  expect(db.prepare('SELECT kind FROM embedding_changes').all()).toEqual([
    { kind: 'pages' },
  ]);
  lock.exec('ROLLBACK');
  await vi.waitFor(
    async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: 1,
        totalChunks: 1,
        lastError: null,
      }),
    { timeout: 3000 },
  );
  expect(inputs).toEqual(['latest page']);
  expect(logs.join()).not.toContain('检索服务请求失败');
  expect(logs.join()).not.toContain('向量索引重建失败');
  expect(connections).toBe(2);
  expect(db.prepare('SELECT * FROM pending_chunk_pages').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM embedding_changes').all()).toEqual([]);
  expect(
    db
      .prepare(
        `SELECT c.text FROM book_chunks c JOIN chunk_embeddings e
    ON c.id=e.chunk_id AND c.content_hash=e.content_hash`,
      )
      .all(),
  ).toEqual([{ text: 'latest page' }]);
});

it.each([
  { page: 1, finishBook: false },
  { page: 1, finishBook: true },
  { page: 2, finishBook: false },
  { page: 2, finishBook: true },
])(
  'refreshes page $page during a delayed first embedding (finish hook $finishBook)',
  async ({ page, finishBook }) => {
    const inputs: string[] = [];
    const replies: ServerResponse[] = [];
    const baseUrl = await stub((_request, response, raw) => {
      inputs.push(JSON.parse(raw).input);
      replies.push(response);
    });
    const { api, db, upload, retrieval } = await setup();
    const bookId = await upload(['first page', 'second page']);
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      dimensions: 64,
    });
    await vi.waitFor(() => expect(inputs).toEqual(['first page']));
    const update = db.prepare(
      'UPDATE book_pages SET canonical_text=? WHERE book_id=? AND physical_page=?',
    );
    if (finishBook && page === 2) {
      expect(() =>
        withImmediateTransaction(db, () => {
          expect(update.run('discarded', bookId, 1).changes).toBe(1);
          throw new Error('rollback');
        }),
      ).toThrow('rollback');
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'running',
        totalChunks: 2,
      });
    }
    withImmediateTransaction(db, () => {
      expect(update.run('revised page', bookId, page).changes).toBe(1);
    });
    if (finishBook) retrieval.indexBook(bookId);
    const reply = (index: number) =>
      replies[index]!.end(
        JSON.stringify({ data: [{ embedding: Array(64).fill(index + 1) }] }),
      );
    const vectors =
      db.prepare(`SELECT c.text, e.vector FROM book_chunks c JOIN chunk_embeddings e
    ON c.id=e.chunk_id AND c.content_hash=e.content_hash ORDER BY c.physical_page`);
    reply(0);
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(inputs[1]).toBe(page === 2 ? 'revised page' : 'second page');
    expect(vectors.all().map((row) => row.text)).toEqual(
      page === 2 ? ['first page'] : [],
    );
    reply(1);
    if (page === 1) {
      await vi.waitFor(() => expect(replies).toHaveLength(3));
      expect(inputs[2]).toBe('revised page');
      reply(2);
    }
    await vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: 2,
        totalChunks: 2,
      }),
    );
    expect(inputs.filter((input) => input === 'first page')).toHaveLength(1);
    expect(
      vectors
        .all()
        .map((row) => [
          row.text,
          Buffer.from(row.vector as Uint8Array).readFloatLE(),
        ]),
    ).toEqual(
      page === 2
        ? [
            ['first page', 1],
            ['revised page', 2],
          ]
        : [
            ['revised page', 3],
            ['second page', 2],
          ],
    );
  },
);

it.each([
  { scope: 'book', unavailable: false },
  { scope: 'AI', unavailable: false },
  { scope: 'book', unavailable: true },
  { scope: 'AI', unavailable: true },
])(
  'aborts a pending embedding when $scope permission is revoked (state unavailable $unavailable)',
  async ({ scope, unavailable }) => {
    const hold = holdRequest<ServerResponse, string>();
    const baseUrl = await stub((_request, response) => {
      const controller = new AbortController();
      response.once('close', () => controller.abort());
      void hold.handle(response, controller.signal).then(
        (body) => response.end(body),
        () => response.destroy(),
      );
    });
    const { api, upload, db } = await setup();
    const bookId = await upload('first page');
    await api(embedding, 'PATCH', {
      preset: 'custom',
      baseUrl,
      enabled: true,
      isLocal: false,
      apiKey: randomUUID(),
    });
    const reply = await hold.started;
    expect(reply.destroyed).toBe(false);
    using failure = unavailable
      ? blockWrites(db, 'embedding_index_state', 'UPDATE')
      : undefined;
    if (scope === 'book')
      await api(`/v1/books/${bookId}`, 'PATCH', {
        allowOutboundContent: false,
      });
    else await api('/v1/settings/ai-enabled', 'PATCH', { aiEnabled: false });
    await hold.canceled;
    expect(reply.destroyed).toBe(true);
    if (failure) {
      expect(db.prepare('SELECT kind FROM embedding_changes').all()).toEqual([
        { kind: 'global' },
      ]);
      expect(await api(embedding + '/status')).toMatchObject({
        status: scope === 'book' ? 'running' : 'idle',
        canReindex: scope === 'book',
      });
      expect(failure.attempts).toBeGreaterThan(0);
      failure.restore();
      await vi.waitFor(
        () =>
          expect(db.prepare('SELECT * FROM embedding_changes').all()).toEqual(
            [],
          ),
        { timeout: 3000 },
      );
    }
    await vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: scope === 'book' ? 'completed' : 'idle',
        indexedChunks: 0,
      }),
    );
    expect(db.prepare('SELECT * FROM chunk_embeddings').all()).toEqual([]);
    expect(hold.calls).toBe(1);
  },
);

it('keeps identical PATCHes incremental and discards pending embeddings on key rotation', async () => {
  const requests: ServerResponse[] = [];
  const keys: string[] = [];
  const baseUrl = await stub((request, response) => {
    keys.push(request.headers.authorization!);
    requests.push(response);
  });
  const { api, upload, db } = await setup();
  await upload('only page');
  const config = {
    preset: 'custom',
    baseUrl,
    dimensions: 64,
    enabled: true,
    apiKey: randomUUID(),
  };
  const stamp = () =>
    db.prepare('SELECT config_fingerprint FROM embedding_index_state').get()!
      .config_fingerprint;
  const send = (index: number, value: number) =>
    requests[index]!.end(
      JSON.stringify({ data: [{ embedding: Array(64).fill(value) }] }),
    );
  const complete = () =>
    vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
        indexedChunks: 1,
      }),
    );
  await api(embedding, 'PATCH', config);
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  const original = stamp();
  await api(embedding, 'PATCH', config);
  expect(stamp()).toBe(original);
  send(0, 1);
  await complete();
  await api(embedding, 'PATCH', config);
  await complete();
  expect(keys).toEqual([`Bearer ${config.apiKey}`]);
  const second = randomUUID();
  await api(embedding, 'PATCH', { apiKey: second });
  await vi.waitFor(() => expect(requests).toHaveLength(2));
  const interim = stamp();
  expect(interim).not.toBe(original);
  const third = randomUUID();
  await api(embedding, 'PATCH', { apiKey: third });
  expect(stamp()).not.toBe(interim);
  send(1, 2);
  await vi.waitFor(() => expect(requests).toHaveLength(3));
  expect(
    db.prepare('SELECT config_fingerprint FROM chunk_embeddings').get()
      ?.config_fingerprint,
  ).toBe(original);
  send(2, 3);
  await complete();
  expect(keys.slice(1)).toEqual([`Bearer ${second}`, `Bearer ${third}`]);
  expect(
    db.prepare('SELECT config_fingerprint FROM chunk_embeddings').get()
      ?.config_fingerprint,
  ).toBe(stamp());
});

it('limits local exemptions to explicit local addresses and requires HTTPS for external providers', async () => {
  for (const literal of [
    'localhost',
    '127.0.0.1',
    '[::1]',
    [10, 0, 0, 2].join('.'),
    '[fd00::1]',
  ]) {
    const url = new URL(`http://${literal}`);
    expect(localEndpoint(url)).toBe(true);
    expect(allowedProvider(url)).toBe(true);
  }
  expect(localEndpoint(new URL('https://example.org'))).toBe(false);
  expect(allowedProvider(new URL('https://example.org'))).toBe(true);
  expect(publicAddress('1.1.1.1')).toBe(true);
  for (const address of [
    '::1',
    '::ffff:127.0.0.1',
    'fe80::1',
    'fd00::1',
    '169.254.1.1',
    '192.0.2.1',
  ]) {
    expect(publicAddress(address)).toBe(false);
  }
  const { api, db } = await setup();
  const baseUrl = 'http://example.org';
  const config = { preset: 'custom', baseUrl, isLocal: true, enabled: true };
  await api(embedding, 'PATCH', config, 400);
  await api(embedding + '/test', 'POST', config, 400);
  await api(
    embedding,
    'PATCH',
    { ...config, baseUrl: 'https://example.org' },
    400,
  );
  await api('/v1/settings/web-search', 'POST', { preset: 'exa', baseUrl }, 400);
  db.prepare(
    `UPDATE embedding_settings SET enabled=1,preset='custom',is_local=1,base_url=?`,
  ).run(baseUrl);
  expect(await api(embedding + '/reindex', 'POST', {})).toMatchObject({
    canReindex: false,
    status: 'idle',
  });
});

it('excludes legacy HTTP providers from capabilities and selects a valid backup until repaired', async () => {
  const { api, db, server } = await setup();
  let hits = 0;
  const baseUrl = await stub((_request, response) => {
    hits++;
    response.end(
      JSON.stringify({
        results: [{ title: 'backup', url: 'https://example.org' }],
      }),
    );
  });
  await api(
    '/v1/providers',
    'POST',
    {
      id: 'loop',
      displayName: 'Local',
      defaultProtocol: 'openai-chat',
      baseUrl,
      apiKey: randomUUID(),
    },
    201,
  );
  await api(
    '/v1/models',
    'POST',
    {
      providerId: 'loop',
      modelId: 'reader',
      tier: 'standard',
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
    },
    201,
  );
  const chat = async () =>
    ((await api('/v1/capabilities')) as CapabilitiesResponse).features.freeChat;
  const service = server.getWebSearchService()!;
  const primary = service.save({
    preset: 'custom',
    baseUrl,
    enabled: true,
    isDefault: true,
  });
  await api(embedding, 'PATCH', {
    preset: 'custom',
    baseUrl,
    apiKey: randomUUID(),
    isLocal: false,
  });
  db.exec(`UPDATE embedding_settings SET enabled=1,base_url='http://example.org';
           UPDATE web_search_providers SET base_url='http://example.org';`);
  const unavailable = { available: false, reason: 'provider_not_configured' };
  const available = { available: true, reason: null };
  expect(await chat()).toMatchObject({
    ...available,
    sub: { semanticSearch: unavailable, webSearch: unavailable },
  });
  expect(await api(embedding + '/reindex', 'POST', {})).toMatchObject({
    status: 'idle',
    canReindex: false,
  });
  expect(await service.search('阅读')).toEqual([]);
  const backup = service.save({ preset: 'custom', baseUrl, enabled: true });
  expect((await chat()).sub.webSearch).toEqual(available);
  expect(await service.search('阅读')).toMatchObject([{ title: 'backup' }]);
  expect(hits).toBe(1);
  service.remove(backup.id);
  await api(`/v1/settings/web-search/${primary.id}`, 'PATCH', {
    baseUrl: 'https://example.org',
  });
  await api(embedding, 'PATCH', {
    baseUrl: 'https://example.org',
    apiKey: randomUUID(),
  });
  expect(await chat()).toMatchObject({
    ...available,
    sub: { semanticSearch: available, webSearch: available },
  });
  expect(await api(embedding + '/status')).toMatchObject({ canReindex: true });
});

it('keeps retrieval keys scoped to requests and preserves JSON fields', async () => {
  const { api, server, logs } = await setup();
  const draft = randomUUID();
  const failed = randomUUID();
  let hits = 0;
  const baseUrl = await stub((request, response) => {
    if (request.headers.authorization === `Bearer ${draft}`) hits++;
    response.writeHead(401).end(draft);
  });
  const failure = await api(
    embedding + '/test',
    'POST',
    { preset: 'custom', baseUrl, apiKey: draft },
    502,
  );
  expect(hits).toBe(1);
  expect(logs.join()).toContain('检索服务请求失败');
  expect(JSON.stringify([logs, failure])).not.toContain(draft);
  await api(
    '/v1/settings/web-search',
    'POST',
    { preset: 'exa', baseUrl, apiKey: failed, authHeader: null },
    400,
  );
  const redactor = server.getRedactor();
  expect(redactor.redactKnownSecrets(draft + failed)).toBe(draft + failed);
  for (const literal of [
    'zhipu-embedding-3',
    'provider_not_configured',
    'https://api.deepseek.com',
  ]) {
    await api(embedding, 'PATCH', { apiKey: literal });
    expect(redactor.redactKnownSecrets(literal)).toBe(literal);
  }
  expect(await api(embedding)).toMatchObject({
    preset: 'zhipu-embedding-3',
    enabled: false,
    dimensions: 1024,
  });
  await api(embedding, 'PATCH', { apiKey: draft });
  const saved = await api(embedding);
  expect(saved).toMatchObject({
    enabled: false,
    hasApiKey: true,
    apiKeyMasked: '****' + draft.slice(-4),
    dimensions: 1024,
  });
  expect(JSON.stringify(saved)).not.toContain(draft);
  const web = '/v1/settings/web-search';
  const displayName = 'custom-search-v2-local';
  const provider = (await api(
    web,
    'POST',
    {
      preset: 'custom',
      baseUrl,
      displayName,
      apiKey: displayName,
    },
    201,
  )) as { id: string };
  expect(provider).toMatchObject({ displayName });
  expect(redactor.redactKnownSecrets(displayName)).toBe(displayName);
  await api(`${web}/${provider.id}`, 'PATCH', { apiKey: null });
  expect(await api(`${web}/${provider.id}`)).toMatchObject({
    displayName,
    hasApiKey: false,
  });
});

it('round-trips public configuration after a mistaken key, rotation and removal', async () => {
  const { api, server, logs, upload } = await setup();
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const key = Array.from(
    { length: 48 },
    () => letters[randomInt(letters.length)],
  ).join('');
  const authorizations: string[] = [];
  const baseUrl = await stub((request, response) => {
    authorizations.push(request.headers.authorization!);
    response.writeHead(401).end(key);
  });
  const settings = {
    preset: 'custom',
    baseUrl,
    modelId: 'text-embedding-3-small',
  };
  await upload('synthetic page');
  await api(embedding, 'PATCH', settings);
  for (const apiKey of [settings.modelId, key, null]) {
    const saved = await api(embedding, 'PATCH', { apiKey });
    const read = await api(embedding);
    expect(saved).toMatchObject({ ...settings, hasApiKey: !!apiKey });
    expect(read).toEqual(saved);
    expect(server.getRedactor().redactKnownSecrets(settings.modelId)).toBe(
      settings.modelId,
    );
    if (apiKey === key) {
      const failure = await api(embedding + '/test', 'POST', {}, 502);
      expect(authorizations).toEqual([`Bearer ${key}`]);
      expect(failure).toMatchObject({ error: { code: 'UPSTREAM_ERROR' } });
      await api(embedding, 'PATCH', { enabled: true });
      await vi.waitFor(async () =>
        expect(await api(embedding + '/status')).toMatchObject({
          status: 'failed',
          lastError: expect.any(String),
        }),
      );
      expect(authorizations).toEqual([`Bearer ${key}`, `Bearer ${key}`]);
      expect(logs.join()).toContain('检索服务请求失败');
      expect(logs.join()).toContain('向量索引重建失败');
      expect(
        JSON.stringify([
          saved,
          read,
          failure,
          await api(embedding + '/status'),
          logs,
        ]),
      ).not.toContain(key);
      await api(embedding, 'PATCH', { enabled: false });
    }
  }
});

it('keeps raw local index exceptions out of logs, status and persisted errors', async () => {
  const { api, upload, db, logs } = await setup();
  const key = randomUUID();
  let hits = 0;
  const baseUrl = await stub((request, response) => {
    if (request.headers.authorization === `Bearer ${key}`) hits++;
    response.end(JSON.stringify({ data: [{ embedding: Array(64).fill(1) }] }));
  });
  await upload('first page');
  db.exec(`CREATE TEMP TRIGGER reject_vector BEFORE INSERT ON chunk_embeddings
    BEGIN SELECT RAISE(ABORT, '${key}'); END;`);
  await api(embedding, 'PATCH', {
    preset: 'custom',
    baseUrl,
    enabled: true,
    dimensions: 64,
    apiKey: key,
  });
  await vi.waitFor(async () =>
    expect(await api(embedding + '/status')).toMatchObject({
      status: 'running',
      lastError: null,
    }),
  );
  await vi.waitFor(() => expect(logs.join()).toContain('向量索引暂不可写'));
  expect(hits).toBe(1);
  const failure = db
    .prepare('SELECT last_error FROM embedding_index_state')
    .get();
  expect(
    JSON.stringify([logs, failure, await api(embedding + '/status')]),
  ).not.toContain(key);
});

it('distinguishes cancelled connection tests from valid empty responses', async () => {
  const { api, server } = await setup();
  const service = server.getWebSearchService()!;
  const pending: ServerResponse[] = [];
  const baseUrl = await stub((_request, response) => pending.push(response));
  const provider = service.save({ preset: 'custom', baseUrl, enabled: true });
  const route = `/v1/settings/web-search/${provider.id}/test`;
  const empty = api(route, 'POST', {});
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  pending.shift()!.end(JSON.stringify({ results: [] }));
  expect(await empty).toEqual({ ok: true, resultCount: 0 });
  for (const change of [
    () => service.save({ enabled: false }, provider.id),
    () => service.remove(provider.id),
  ]) {
    const cancelled = api(route, 'POST', {}, 409);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    change();
    expect(await cancelled).toMatchObject({
      error: {
        code: 'SUBMISSION_CONFLICT',
        message: expect.stringContaining('重试'),
      },
    });
    pending.shift()!.end(JSON.stringify({ results: [] }));
  }
});

it('discards delayed searches across provider revisions, default changes and deletion', async () => {
  const { server } = await setup();
  const service = server.getWebSearchService()!;
  const responses: ServerResponse[] = [];
  const baseUrl = await stub((_request, response) => responses.push(response));
  const provider = service.save({
    preset: 'exa',
    baseUrl,
    apiKey: randomUUID(),
    enabled: true,
  });
  const other = service.save({
    preset: 'exa',
    baseUrl,
    apiKey: randomUUID(),
    enabled: true,
  });
  for (const change of [
    () => service.save({ authPrefix: 'Token' }, provider.id),
    () => service.save({ isDefault: true }, other.id),
    () => service.save({ enabled: false }, other.id),
    () => service.remove(provider.id),
  ]) {
    const pending = service.search('阅读');
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    change();
    responses.shift()!.end(
      JSON.stringify({
        results: [{ title: 'old', url: 'https://example.org' }],
      }),
    );
    expect(await pending).toEqual([]);
  }
});
it('manages search defaults, tests real requests, ignores legacy enableFetch without direct fetches and refuses credential redirects', async () => {
  const key = randomUUID();
  const hits: string[] = [];
  const targets = [
    'http://127.0.0.1',
    `https://${[10, 0, 0, 1].join('.')}`,
    'http://169.254.1.1',
    `https://${[192, 168, 1, 1].join('.')}`,
    'http://[::1]',
    `http://[::ffff:${[192, 168, 0, 1].join('.')}]`,
    'ftp://1.1.1.1',
    'https://192.0.2.1/page',
  ];
  const baseUrl = await stub((req, res, raw) => {
    const path = req.url!;
    hits.push(path);
    if (path === '/redirect') {
      res.writeHead(307, { location: '/unexpected' }).end(key);
      return;
    }
    if (path === '/page') {
      res.end('<html><body>fetched-page-body</body></html>');
      return;
    }
    if (
      path === '/search' &&
      req.headers['x-api-key'] === key &&
      req.method === 'POST' &&
      JSON.parse(raw).query
    )
      res.end(
        JSON.stringify({
          results: [{ url: 'https://1.1.1.1', title: 'Exa', text: key }],
        }),
      );
    else if (
      path === '/v1/tools/search' &&
      req.headers.authorization === `Bearer ${key}` &&
      JSON.parse(raw).query
    )
      res.end(
        JSON.stringify({
          results: [
            {
              url: `${baseUrl}/page`,
              title: 'DirectTarget',
              summary: 'summary',
            },
            ...targets.map((url) => ({
              url,
              title: 'DeepSeek',
              summary: 'summary',
            })),
          ],
        }),
      );
    else if (
      path.startsWith('/custom?') &&
      req.headers['x-test'] === `Token ${key}`
    )
      res.end(
        JSON.stringify({
          results: [
            { url: 'https://1.1.1.1', title: 'Custom', snippet: 'result' },
          ],
        }),
      );
    else res.writeHead(400).end(key);
  });
  const { api, server, db, logs } = await setup();
  const path = '/v1/settings/web-search';
  async function add(body: Record<string, unknown>) {
    const saved = (await api(
      path,
      'POST',
      { baseUrl, apiKey: key, enabled: true, isDefault: true, ...body },
      201,
    )) as { id: string; enableFetch: boolean };
    expect(saved).toMatchObject({
      apiKeyMasked: '****' + key.slice(-4),
      enabled: true,
      isDefault: true,
    });
    expect(JSON.stringify(saved)).not.toContain(key);
    expect(await api(`${path}/${saved.id}/test`, 'POST', {})).toMatchObject({
      ok: true,
    });
    return { path: `${path}/${saved.id}`, id: saved.id, saved };
  }
  const exa = await add({ preset: 'exa', enableFetch: true });
  expect(exa.saved.enableFetch).toBe(false);
  const service = server.getWebSearchService()!;
  const results = await service.search('阅读');
  expect(results).toMatchObject([{ title: 'Exa', snippet: '[REDACTED]' }]);
  expect(JSON.stringify(results)).not.toContain(key);
  const deep = await add({ preset: 'deepseek-search', enableFetch: true });
  expect(deep.saved.enableFetch).toBe(false);
  // Simulate a historical database record with enable_fetch = 1.
  db.prepare(
    'UPDATE web_search_providers SET enable_fetch = 1 WHERE id = ?',
  ).run(deep.id);
  expect(await api(deep.path)).toMatchObject({
    id: deep.id,
    enableFetch: true,
  });
  expect(await api(exa.path)).toMatchObject({ isDefault: false });
  expect(await service.search('阅读', 10)).toContainEqual(
    expect.objectContaining({ title: 'DirectTarget', snippet: 'summary' }),
  );
  expect(await api(`${deep.path}/test`, 'POST', {})).toMatchObject({
    ok: true,
  });
  expect(hits.filter((hit) => hit.endsWith('/search'))).toHaveLength(5);
  expect(hits).not.toContain('/page');
  expect(hits.filter((hit) => hit.endsWith('/fetch'))).toHaveLength(0);
  expect(logs.join()).not.toContain('已保留搜索摘要');
  // Unrelated patch on a legacy enable_fetch = 1 row succeeds and normalizes enableFetch to false.
  expect(
    await api(deep.path, 'PATCH', { displayName: 'DeepSeek Legacy' }),
  ).toMatchObject({
    displayName: 'DeepSeek Legacy',
    enableFetch: false,
  });
  const custom = await add({
    preset: 'custom',
    baseUrl: baseUrl + '/custom',
    httpMethod: 'GET',
    authHeader: 'X-Test',
    authPrefix: 'Token',
  });
  expect(await service.search('阅读')).toMatchObject([{ title: 'Custom' }]);
  await api(custom.path, 'PATCH', {
    baseUrl: baseUrl + '/redirect',
    httpMethod: 'POST',
    apiKey: key,
  });
  const failure = await api(custom.path + '/test', 'POST', {}, 502);
  expect(failure).toMatchObject({ error: { code: 'UPSTREAM_ERROR' } });
  expect(hits).toContain('/redirect');
  expect(hits).not.toContain('/unexpected');
  expect(logs.length).toBeGreaterThan(0);
  expect(
    JSON.stringify([
      logs,
      failure,
      await api(path),
      db.prepare('SELECT * FROM web_search_providers').all(),
    ]),
  ).not.toContain(key);
  await api(custom.path, 'DELETE');
  await api(custom.path, 'GET', undefined, 404);
  await api(deep.path, 'PATCH', { enabled: false });
  expect(await service.search('阅读')).toMatchObject([{ title: 'Exa' }]);
});
it('validates real vectors, fuses independent ranks, reuses unchanged vectors and checks A12 on both paths', async () => {
  const key = randomUUID();
  const sent: string[] = [];
  let broken = false;
  let wrongLength = false;
  const endpoint = await stub((req, res, raw) => {
    const { input, dimensions } = JSON.parse(raw);
    if (
      req.url !== '/v1/embeddings' ||
      req.headers.authorization !== `Bearer ${key}`
    ) {
      res.writeHead(401).end();
      return;
    }
    sent.push(input);
    const vector = Array(dimensions).fill(0);
    vector[0] = input === 'logic' ? 0 : input.includes('logic') ? 0.6 : 1;
    if (input.includes('logic')) vector[1] = 0.8;
    if (broken) vector[0] = null;
    if (wrongLength) vector.pop();
    res.end(JSON.stringify({ data: [{ embedding: vector }] }));
  });
  const { api, upload, notes, retrieval, db, url, logs } = await setup();
  expect(await api(embedding)).toMatchObject({
    enabled: false,
    dimensions: 1024,
    modelId: 'embedding-3',
  });
  await api(embedding, 'PATCH', { dimensions: 1 }, 400);
  expect(
    (await fetch(url + embedding, { method: 'PATCH', body: '{}' })).status,
  ).toBe(415);
  await api(embedding, 'PATCH', { apiKey: 'a'.repeat(66000) }, 413);
  const book = await upload('逻辑 logic');
  await upload('another concept');
  const denied = await upload('秘密 forbidden', false);
  notes.createNote(denied, margin(denied, '私人想法', '秘密'));
  notes.createNote(book, margin(book));
  const config = {
    preset: 'custom',
    modelId: 'vector',
    baseUrl: endpoint + '/v1',
    apiKey: key,
    dimensions: 64,
  };
  expect(await api(embedding + '/test', 'POST', config)).toMatchObject({
    ok: true,
    dimensions: 64,
  });
  expect(await api(embedding)).toMatchObject({ hasApiKey: false });
  broken = true;
  await api(embedding + '/test', 'POST', config, 502);
  broken = false;
  wrongLength = true;
  await api(embedding + '/test', 'POST', config, 502);
  wrongLength = false;
  const saved = await api(embedding, 'PATCH', config);
  expect(saved).toMatchObject({
    isLocal: true,
    apiKeyMasked: '****' + key.slice(-4),
  });
  expect(JSON.stringify(saved)).not.toContain(key);
  await api(embedding, 'PATCH', { isLocal: false, enabled: true });
  const status = () => api(embedding + '/status');
  const complete = async (indexedNotes: number) =>
    vi.waitFor(async () =>
      expect(await status()).toMatchObject({
        status: 'completed',
        indexedChunks: 2,
        indexedNotes,
      }),
    );
  await complete(0);
  expect(sent.join()).not.toMatch(/体悟|想法|秘密|forbidden/);
  await api('/v1/settings/privacy', 'PATCH', { allowAiReadNotes: true });
  await complete(2);
  expect(sent).toContain('私人想法');
  expect(sent.join()).not.toMatch(/秘密|private-context|forbidden/);
  expect(
    db.prepare('SELECT length(vector) AS bytes FROM note_embeddings').all(),
  ).toEqual([{ bytes: 256 }, { bytes: 256 }]);
  const before = sent.length;
  await api(embedding + '/reindex', 'POST', {}, 202);
  await complete(2);
  expect(sent).toHaveLength(before);
  const fused = await retrieval.searchBooks('逻辑');
  expect(
    fused.map((item) => item.text),
    JSON.stringify({ logs, sent }),
  ).toEqual(['逻辑 logic', 'another concept']);
  expect(
    await retrieval.searchBooks('concept', { bookId: book }),
  ).toMatchObject([{ bookId: book }]);
  broken = true;
  expect(await retrieval.searchBooks('逻辑')).toHaveLength(1);
  const old = (await status()) as { configFingerprint: string };
  await api(embedding, 'PATCH', { dimensions: 128 });
  await vi.waitFor(async () =>
    expect(await status()).toMatchObject({
      status: 'failed',
      lastError: expect.any(String),
    }),
  );
  expect(await retrieval.searchBooks('逻辑')).toHaveLength(1);
  broken = false;
  await api(embedding + '/reindex', 'POST', {}, 202);
  await complete(2);
  expect(
    ((await status()) as { configFingerprint: string }).configFingerprint,
  ).not.toBe(old.configFingerprint);
  expect(
    db.prepare('SELECT DISTINCT dimensions FROM chunk_embeddings').all(),
  ).toEqual([{ dimensions: 128 }]);
  await api(`/v1/books/${book}`, 'PATCH', { allowOutboundContent: false });
  expect(await retrieval.searchNotes('logic')).toEqual([]);
  expect(await retrieval.searchBooks('logic', { bookId: book })).toEqual([]);
  await api('/v1/settings/privacy', 'PATCH', { allowAiReadNotes: false });
  const previous = sent.length;
  expect(await retrieval.searchNotes('私人想法')).toEqual([]);
  expect(sent.length).toBe(previous);
  expect(logs.length).toBeGreaterThan(0);
  expect(JSON.stringify(logs)).not.toContain(key);
  expect(
    JSON.stringify(db.prepare('SELECT * FROM embedding_settings').get()),
  ).not.toContain(key);
});

it('indexes parsed pages before first query, repairs a legacy book and separates local notes from AI evidence', async () => {
  const { db, api, upload, notes, retrieval, server, url } = await setup();
  const bookId = await upload('逻辑 reasoning');
  expect(db.prepare('SELECT * FROM book_chunks_fts').all()).toHaveLength(1);
  const chunks = () =>
    db.prepare('SELECT id,content_hash FROM book_chunks').all();
  const first = chunks();
  const queue = server.getParseJobQueue()!;
  const job = queue.enqueueParseJob(bookId);
  await (await fetch(url + buildJobEventsRoute(job.id))).text();
  expect(queue.getLatestJobForBook(bookId)?.status).toBe('succeeded');
  expect(chunks()).toEqual(first);
  expect(db.prepare('SELECT * FROM book_chunks_fts').all()).toHaveLength(1);
  expect(await retrieval.searchBooks('逻辑', { bookId })).toMatchObject([
    {
      bookId,
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      startOffset: 0,
      chapterId: expect.any(String),
    },
  ]);
  db.exec('DELETE FROM book_chunks; DELETE FROM book_chunks_fts');
  expect(await retrieval.searchBooks('REASONING')).toHaveLength(1);
  expect(await retrieval.searchBooks('辑')).toHaveLength(1);
  const note = notes.createNote(bookId, margin(bookId));
  notes.createNotesBatch(bookId, [margin(bookId, '观察'), margin(bookId, '')]);
  expect(retrieval.searchLocalNotes('逻辑')).toHaveLength(3);
  expect(await retrieval.searchNotes('体悟')).toEqual([]);
  await api('/v1/settings/privacy', 'PATCH', { allowAiReadNotes: true });
  expect(await retrieval.searchNotes('逻辑')).toHaveLength(3);
  await api('/v1/books/' + bookId, 'PATCH', { allowOutboundContent: false });
  expect(await retrieval.searchBooks('逻辑')).toEqual([]);
  expect(await retrieval.searchNotes('随笔 逻辑')).toEqual([]);
  expect(await retrieval.searchNotes('辑')).toEqual([]);
  const safe = await retrieval.searchNotes('体悟');
  expect(safe).toMatchObject([{ id: note.id, body: '我的体悟', quote: null }]);
  expect(JSON.stringify(safe)).not.toMatch(/逻辑|private-context/);
  notes.updateNote(note.id, { body: 'Memory' });
  expect(retrieval.searchLocalNotes('体悟')).toEqual([]);
  expect(retrieval.searchLocalNotes('memory')).toHaveLength(1);
  const { undoToken } = notes.deleteNote(note.id);
  expect(
    db.prepare('SELECT * FROM notes_fts WHERE note_id=?').get(note.id),
  ).toBeUndefined();
  expect(await retrieval.searchNotes('memory')).toEqual([]);
  notes.undoDeleteNote(note.id, undoToken);
  expect(await retrieval.searchNotes('memory')).toHaveLength(1);
  notes.reanchorNote(note.id, {
    anchor: margin(bookId, '', 'reasoning').anchor,
  });
  expect(retrieval.searchLocalNotes('reasoning')).toHaveLength(1);
  expect(retrieval.searchLocalNotes('逻辑')).toHaveLength(2);
});

it('backfills existing notes on restart and rolls back indexed notes with a failed batch', async () => {
  const { server, upload, db, notes, retrieval } = await setup();
  const bookId = await upload('逻辑 reasoning');
  notes.createNote(bookId, margin(bookId));
  expect(() =>
    notes.createNotesBatch(bookId, [
      margin(bookId, 'rolled back'),
      margin(bookId, 'bad', 'missing'),
    ]),
  ).toThrow();
  expect(retrieval.searchLocalNotes('rolled')).toEqual([]);
  expect(() =>
    withImmediateTransaction(db, () => {
      db.prepare(
        `INSERT INTO notes(id,book_id,type,body,anchor_kind,anchor_status,created_at,updated_at) VALUES('trusted',?,'insight','card body','book','anchored','now','now')`,
      ).run(bookId);
      expect(retrieval.searchLocalNotes('card')).toHaveLength(1);
      throw new Error('rollback');
    }),
  ).toThrow('rollback');
  expect(retrieval.searchLocalNotes('card')).toEqual([]);
  db.exec('DELETE FROM notes_fts');
  await server.stop();
  await server.start();
  expect(
    server.getHybridRetrievalService()!.searchLocalNotes('逻辑'),
  ).toHaveLength(1);
  expect(await server.getHybridRetrievalService()!.searchNotes('体悟')).toEqual(
    [],
  );
});

it('invalidates in-flight queries and indexing immediately after revocation, global shutdown and hard purge', async () => {
  const key = randomUUID();
  let delayed = false;
  const waiting: Array<() => void> = [];
  const inputs: string[] = [];
  const endpoint = await stub((req, res, raw) => {
    const { input, dimensions } = JSON.parse(raw);
    expect(req.headers.authorization).toBe(`Bearer ${key}`);
    inputs.push(input);
    const send = () =>
      res.end(
        JSON.stringify({
          data: [{ embedding: [1, ...Array(dimensions - 1).fill(0)] }],
        }),
      );
    if (delayed) waiting.push(send);
    else send();
  });
  const { api, server, clock, upload, retrieval, notes, db } = await setup();
  const bookId = await upload('logic secret');
  notes.createNote(bookId, margin(bookId, 'my body', 'logic'));
  await api('/v1/settings/privacy', 'PATCH', { allowAiReadNotes: true });
  await api(embedding, 'PATCH', {
    preset: 'custom',
    baseUrl: endpoint + '/v1',
    modelId: 'test',
    apiKey: key,
    dimensions: 64,
    isLocal: false,
    enabled: true,
  });
  const complete = () =>
    vi.waitFor(async () =>
      expect(await api(embedding + '/status')).toMatchObject({
        status: 'completed',
      }),
    );
  await complete();
  expect(
    db.prepare('SELECT includes_quote FROM note_embeddings').get(),
  ).toEqual({ includes_quote: 1 });
  delayed = true;
  const query = retrieval.searchNotes('logic');
  await vi.waitFor(() => expect(waiting).toHaveLength(1));
  await api(`/v1/books/${bookId}`, 'PATCH', { allowOutboundContent: false });
  expect(
    db.prepare('SELECT * FROM note_embeddings WHERE includes_quote=1').all(),
  ).toEqual([]);
  waiting.shift()!();
  expect(await query).toEqual([]);
  delayed = false;
  waiting.splice(0).forEach((release) => release());
  await api(embedding + '/reindex', 'POST', {}, 202);
  await complete();
  expect(
    db.prepare('SELECT includes_quote FROM note_embeddings').get(),
  ).toEqual({ includes_quote: 0 });
  const beforeLocal = inputs.length;
  expect(
    db.prepare('SELECT * FROM chunk_embeddings WHERE book_id=?').all(bookId),
  ).toEqual([]);
  await api(embedding, 'PATCH', { isLocal: true });
  await complete();
  expect(inputs.slice(beforeLocal)).toContain('logic secret');
  expect(
    db
      .prepare(
        `SELECT c.text FROM chunk_embeddings e JOIN book_chunks c ON c.id=e.chunk_id AND c.content_hash=e.content_hash JOIN embedding_index_state s ON e.config_fingerprint=s.config_fingerprint WHERE e.book_id=?`,
      )
      .all(bookId),
  ).toEqual([{ text: 'logic secret' }]);
  expect(await retrieval.searchBooks('logic', { bookId })).toEqual([]);
  await api('/v1/settings/privacy', 'PATCH', { allowAiReadNotes: false });
  expect(db.prepare('SELECT * FROM note_embeddings').all()).toEqual([]);
  await api('/v1/settings/ai-enabled', 'PATCH', { aiEnabled: false });
  expect(await api(embedding + '/reindex', 'POST', {})).toMatchObject({
    status: 'idle',
    canReindex: false,
    indexedChunks: 0,
    totalChunks: 0,
    indexedNotes: 0,
    totalNotes: 0,
  });
  const sent = inputs.length;
  expect(await retrieval.searchBooks('logic')).toEqual([]);
  expect(await retrieval.searchNotes('body')).toEqual([]);
  expect(inputs.length).toBe(sent);
  expect(retrieval.searchLocalNotes('logic')).toHaveLength(1);
  await api('/v1/settings/ai-enabled', 'PATCH', { aiEnabled: true });
  await complete();
  delayed = true;
  await api(embedding, 'PATCH', { dimensions: 128 });
  await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
  await api(`/v1/books/${bookId}`, 'DELETE');
  expect(await retrieval.searchBooks('logic')).toEqual([]);
  expect(retrieval.searchLocalNotes('body')).toEqual([]);
  clock.advanceBy(SOFT_DELETE_RETENTION_MS + 1);
  const purged = server.purgeExpiredBooks();
  expect(purged.purgedBookIds).toContain(bookId);
  delayed = false;
  waiting.splice(0).forEach((release) => release());
  await complete();
  for (const table of [
    'books',
    'notes',
    'book_chunks',
    'chunk_embeddings',
    'note_embeddings',
    'notes_fts',
    'book_chunks_fts',
  ]) {
    expect(db.prepare(`SELECT * FROM ${table}`).all(), table).toEqual([]);
  }
});
