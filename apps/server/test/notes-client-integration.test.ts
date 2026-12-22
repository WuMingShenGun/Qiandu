import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createManualClock, NOTE_UNDO_WINDOW_MS } from '@qiandu/shared';
import { ApiClientError } from '../../web/src/lib/auth-client.ts';
import {
  createCapabilitiesClient,
  type FetchLike,
} from '../../web/src/lib/capabilities-client.ts';
import { createNotesClient } from '../../web/src/lib/notes-client.ts';
import {
  createInMemoryIdbFactory,
  createOfflineCache,
} from '../../web/src/lib/offline-cache.ts';
import { createQianduServer, type QianduServer } from '../src/http/server.ts';
import type { DatabaseSync } from 'node:sqlite';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSameOriginFetch(baseUrl: string): FetchLike {
  let cookiePair: string | null = null;
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookiePair !== null) {
      headers.set('cookie', cookiePair);
    }
    const response = await fetch(`${baseUrl}${input}`, {
      ...init,
      headers,
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) {
      if (setCookie.includes('Max-Age=0')) {
        cookiePair = null;
      } else {
        const match = /qiandu_session=([^;]+)/.exec(setCookie);
        if (match?.[1]) {
          cookiePair = `qiandu_session=${match[1]}`;
        }
      }
    }
    return response;
  };
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const s = runningServers.pop();
    if (s) await s.stop();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

async function startServer(authMode: 'none' | 'password' = 'none') {
  const clock = createManualClock('2026-12-14T10:00:00.000Z');
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: makeTempDir('qiandu-nc-data-'),
    webDistDir: makeTempDir('qiandu-nc-web-'),
    authMode,
    clock,
    appVersion: 'test',
  });
  runningServers.push(server);
  const { url } = await server.start();
  const fetchFn = createSameOriginFetch(url);
  return { server, fetchFn, url, clock };
}

async function insertBookAndPage(
  db: DatabaseSync,
  bookId: string,
  nowIso: string,
  canonicalText = 'The quick brown fox jumps over the lazy dog',
) {
  db.prepare(
    `INSERT INTO books (
       id, file_hash, title, original_filename, file_size_bytes,
       original_pdf_path, reading_mode, sub_genre, allow_outbound_content,
       page_count, import_status, created_at, updated_at
     ) VALUES (?, ?, 'Test', 'test.pdf', 1000, 'books/test.pdf',
               'reflective', 'undecided', 1, 5, 'readable', ?, ?)`,
  ).run(bookId, `hash_${bookId}`, nowIso, nowIso);

  db.prepare(
    `INSERT INTO book_pages (
       book_id, physical_page, layer_type, printed_page,
       canonical_text, paragraphs_json, has_native_text, char_count, extracted_at
     ) VALUES (?, 1, 'native', '1', ?, '[]', 1, ?, ?)`,
  ).run(bookId, canonicalText, canonicalText.length, nowIso);
}

describe('notes client integration', () => {
  it('creates a highlight and lists it back', async () => {
    const { fetchFn, server, clock } = await startServer();
    const db = server.getDatabase()!.db;
    const bookId = 'book_int1';
    insertBookAndPage(db, bookId, clock.toIsoString());

    const client = createNotesClient(fetchFn);
    const created = await client.createNote(bookId, {
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 4,
        endOffset: 9,
        quote: 'quick',
        contextBefore: 'The',
        contextAfter: 'brown fox jumps over the lazy dog',
      },
    });

    expect(created.note.body).toBe('');
    expect(created.wasSplit).toBe(false);

    const list = await client.listBookNotes(bookId);
    expect(list.notes.length).toBe(1);
    expect(list.notes[0]!.id).toBe(created.note.id);
  });

  it('lists all-book notes with local body and quote search filters', async () => {
    const { fetchFn, server, clock } = await startServer();
    const db = server.getDatabase()!.db;
    const bookId = 'book_list01';
    insertBookAndPage(
      db,
      bookId,
      clock.toIsoString(),
      'The quick fox 书中原句',
    );
    db.prepare("UPDATE books SET title='Reading Notes' WHERE id=?").run(bookId);
    const client = createNotesClient(fetchFn);
    const quote = await client.createNote(bookId, {
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 20,
        endOffset: 24,
        quote: '书中原句',
        contextBefore: 'The quick fox ',
        contextAfter: '',
      },
    });
    const body = await client.updateNote(quote.note.id, {
      body: '我想到书房里的阅读习惯',
      category: 'thought',
    });
    for (let index = 0; index < 24; index += 1) {
      await client.createNote(bookId, {
        type: 'margin',
        anchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          startOffset: 20,
          endOffset: 24,
          quote: '书中原句',
          contextBefore: 'The quick fox ',
          contextAfter: '',
        },
      });
    }
    const byBody = await client.listNotes({ q: '书' });
    expect(byBody.notes.map((note) => note.id)).toContain(body.id);
    expect(byBody.notes[0]?.matchedSnippets?.length).toBeGreaterThan(0);
    expect(
      (await client.listNotes({ q: '原句' })).notes.map((note) => note.id),
    ).toContain(body.id);
    expect((await client.listNotes({ q: '原句' })).notes).toHaveLength(25);
    expect(
      (
        await client.listNotes({
          category: 'thought',
          hasBody: true,
          noteKind: 'annotation',
          bookId,
        })
      ).notes,
    ).toHaveLength(1);
    expect(
      (await client.listNotes({ category: 'uncategorized' })).notes,
    ).toHaveLength(24);
  });

  it('preserves positional order, draft mapping, local privacy and delete lifecycle across books', async () => {
    const { fetchFn, server, clock, url } = await startServer();
    const db = server.getDatabase()!.db;
    const now = clock.toIsoString();
    await insertBookAndPage(db, 'book_order_a', now, 'Alpha private 引文');
    await insertBookAndPage(db, 'book_order_b', now, 'Beta foreign 引文');
    db.exec(
      `UPDATE books SET allow_outbound_content=0; UPDATE runtime_settings SET ai_enabled=0,allow_ai_read_notes=0`,
    );
    db.prepare(
      `INSERT INTO book_pages(book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,extracted_at) VALUES ('book_order_a',3,'native','3','Later passage','[]',1,13,?)`,
    ).run(now);
    for (const [id, index, page] of [
      ['chapter_one', 0, 1],
      ['chapter_two', 1, 3],
    ] as const) {
      db.prepare(
        `INSERT INTO book_chapters(id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at) VALUES (?,'book_order_a',?, ?,1,?,?,?,?,'outline',1,?)`,
      ).run(id, index, id, page, page, String(page), String(page), now);
    }
    const client = createNotesClient(fetchFn);
    const create = async (
      bookId: string,
      page: number,
      quote: string,
      offset: number,
    ) =>
      (
        await client.createNote(bookId, {
          type: 'margin',
          anchor: {
            kind: 'quote',
            physicalPage: page,
            printedPage: String(page),
            layerType: 'native',
            startOffset: offset,
            endOffset: offset + quote.length,
            quote,
            contextBefore: '',
            contextAfter: '',
          },
        })
      ).note;
    const later = await create('book_order_a', 3, 'Later', 0);
    const privateNote = await create('book_order_a', 1, 'private', 6);
    const first = await create('book_order_a', 1, 'Alpha', 0);
    const foreign = await create('book_order_b', 1, 'foreign', 5);
    await client.updateNote(privateNote.id, {
      body: 'Body-only 阅读记录',
      category: 'question',
    });
    db.prepare(
      `INSERT INTO note_ai_drafts(note_id,book_id,category,title,summary,citations_json,created_at,updated_at) VALUES (?,'book_order_a','question','参考整理','第一句。第二句。',?, ?,?)`,
    ).run(
      privateNote.id,
      JSON.stringify([{ physicalPage: 1, printedPage: '1', quote: 'private' }]),
      now,
      now,
    );
    db.prepare(
      `INSERT INTO notes(id,book_id,type,body,anchor_kind,created_at,updated_at) VALUES ('insight_order','book_order_a','insight','全书体悟记录','book',?,?)`,
    ).run(now, now);
    const expected = [first.id, privateNote.id, later.id, 'insight_order'];
    const single = (await client.listNotes({ bookId: 'book_order_a' })).notes;
    expect(single.map((note) => note.id)).toEqual(expected);
    expect(single.map((note) => note.chapterIndex)).toEqual([0, 0, 1, null]);
    expect((await client.listNotes({})).notes.map((note) => note.id)).toEqual([
      ...expected,
      foreign.id,
    ]);
    expect(
      (await client.listNotes({ q: 'Alpha Beta' })).notes.map(
        (note) => note.id,
      ),
    ).toEqual([first.id]);
    expect(
      (await client.listNotes({ q: 'private' })).notes.map((note) => note.id),
    ).toEqual([privateNote.id]);
    expect(
      (await client.listNotes({ q: '阅读' })).notes.map((note) => note.id),
    ).toEqual([privateNote.id]);
    expect(
      (await client.listNotes({ q: '阅' })).notes.map((note) => note.id),
    ).toEqual([privateNote.id]);
    expect(
      (await client.listNotes({ q: '记录' })).notes.map((note) => note.id),
    ).toEqual([privateNote.id, 'insight_order']);
    expect((await client.listNotes({ q: '% " OR * --' })).notes).toEqual([]);
    const combined = (
      await client.listNotes({
        bookId: 'book_order_a',
        noteKind: 'annotation',
        category: 'question',
        hasBody: true,
        anchorStatus: 'anchored',
        q: 'private',
      })
    ).notes;
    expect(combined).toHaveLength(1);
    expect(combined[0]).toMatchObject({
      id: privateNote.id,
      categorySource: 'manual',
      aiDraft: { title: '参考整理' },
    });
    expect(
      (await client.listNotes({ noteKind: 'insight' })).notes[0],
    ).toMatchObject({
      id: 'insight_order',
      anchor: { kind: 'book' },
      chapterIndex: null,
    });
    expect(
      (
        await client.listNotes({ category: 'uncategorized', hasBody: false })
      ).notes.map((note) => note.id),
    ).toEqual([first.id, later.id, foreign.id]);
    const deletion = await client.deleteNote(privateNote.id);
    expect((await client.listNotes({ q: 'private' })).notes).toEqual([]);
    await client.undoDeleteNote(privateNote.id, {
      undoToken: deletion.undoToken,
    });
    expect((await client.listNotes({ q: 'private' })).notes[0]).toMatchObject({
      id: privateNote.id,
      aiDraft: null,
    });
    db.exec(
      `UPDATE book_pages SET canonical_text='Gone' WHERE book_id='book_order_a' AND physical_page=3`,
    );
    expect(
      (await client.listNotes({ anchorStatus: 'needs_reanchor' })).notes.map(
        (note) => note.id,
      ),
    ).toEqual([later.id]);
    const expired = await client.deleteNote(later.id);
    clock.advanceBy(NOTE_UNDO_WINDOW_MS + 1);
    expect(
      (await client.listNotes({ bookId: 'book_order_a' })).notes.map(
        (note) => note.id,
      ),
    ).not.toContain(later.id);
    await expect(
      client.undoDeleteNote(later.id, { undoToken: expired.undoToken }),
    ).rejects.toMatchObject({ status: 404 });
    server.getBookService()!.softDeleteBook('book_order_a');
    expect((await client.listNotes({ q: 'private' })).notes).toEqual([]);
    await expect(
      client.listNotes({ bookId: 'book_order_a' }),
    ).rejects.toMatchObject({ status: 404 });
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      const response = await fetch(`${url}/v1/notes/${privateNote.id}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(method === 'PATCH' ? { body: '{"body":"forbidden"}' } : {}),
      });
      expect(response.status).toBe(404);
    }
    clock.advanceBy(8 * 24 * 60 * 60 * 1000);
    expect(
      server.getBookService()!.purgeExpiredBooks().verifiedZeroResidue,
    ).toBe(true);
    for (const table of ['notes', 'notes_fts', 'note_ai_drafts'])
      expect(
        db
          .prepare(
            `SELECT count(*) AS count FROM ${table} WHERE book_id='book_order_a'`,
          )
          .get()?.count,
      ).toBe(0);
    expect((await client.listNotes({})).notes.map((note) => note.id)).toEqual([
      foreign.id,
    ]);
  });

  it('authenticates before validating queries and returns structured boundary errors', async () => {
    const secured = await startServer('password');
    expect((await fetch(`${secured.url}/v1/notes?hasBody=bad`)).status).toBe(
      401,
    );
    const { url } = await startServer();
    for (const query of [
      'hasBody=1',
      'noteKind=chapter',
      'category=ai',
      'anchorStatus=bad',
      'bookId=..',
      'bookId=a%2Fb',
      'q=a&q=b',
      'q=%00',
      'aiReply=true',
      `q=${'a'.repeat(2049)}`,
    ]) {
      const response = await fetch(`${url}/v1/notes?${query}`);
      expect(response.status, query).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: 'VALIDATION_ERROR' },
      });
    }
    for (const [headers, body, status] of [
      [{ 'content-type': 'text/plain' }, '{}', 415],
      [{ 'content-type': 'application/json' }, '{', 400],
    ] as const) {
      const response = await fetch(`${url}/v1/notes/note_missing`, {
        method: 'PATCH',
        headers,
        body,
      });
      expect(response.status).toBe(status);
    }
    expect((await fetch(`${url}/v1/notes`, { method: 'POST' })).status).toBe(
      405,
    );
  });

  it('updates body from empty to non-empty (highlight → annotation)', async () => {
    const { fetchFn, server, clock } = await startServer();
    const db = server.getDatabase()!.db;
    const bookId = 'book_int2';
    insertBookAndPage(db, bookId, clock.toIsoString());

    const client = createNotesClient(fetchFn);
    const { note } = await client.createNote(bookId, {
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 4,
        endOffset: 9,
        quote: 'quick',
        contextBefore: 'The',
        contextAfter: 'brown fox',
      },
    });

    const updated = await client.updateNote(note.id, { body: 'My note here' });
    expect(updated.body).toBe('My note here');
  });

  it('delete + undo within 5 seconds', async () => {
    const { fetchFn, server, clock } = await startServer();
    const db = server.getDatabase()!.db;
    const bookId = 'book_int3';
    insertBookAndPage(db, bookId, clock.toIsoString());

    const client = createNotesClient(fetchFn);
    const { note } = await client.createNote(bookId, {
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 4,
        endOffset: 9,
        quote: 'quick',
        contextBefore: 'The',
        contextAfter: 'brown fox',
      },
    });

    const del = await client.deleteNote(note.id);
    expect(del.undoToken).toBeTruthy();

    // Note is invisible in listing now
    const list = await client.listBookNotes(bookId);
    expect(list.notes.find((n) => n.id === note.id)).toBeUndefined();

    // Undo succeeds
    const restored = await client.undoDeleteNote(note.id, {
      undoToken: del.undoToken,
    });
    expect(restored.note.id).toBe(note.id);
  });

  it('reanchor succeeds with valid new selection', async () => {
    const { fetchFn, server, clock } = await startServer();
    const db = server.getDatabase()!.db;
    const bookId = 'book_int4';
    insertBookAndPage(db, bookId, clock.toIsoString(), 'Hello world foo bar');

    const client = createNotesClient(fetchFn);
    const { note } = await client.createNote(bookId, {
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 6,
        endOffset: 11,
        quote: 'world',
        contextBefore: 'Hello',
        contextAfter: 'foo bar',
      },
    });

    const reanchored = await client.reanchorNote(note.id, {
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 12,
        endOffset: 15,
        quote: 'foo',
        contextBefore: 'world',
        contextAfter: 'bar',
      },
    });
    expect(reanchored.anchorStatus).toBe('anchored');
  });

  it('batch create returns wasSplit=true for 2 items', async () => {
    const { fetchFn, server, clock } = await startServer();
    const db = server.getDatabase()!.db;
    const bookId = 'book_int5';
    const nowIso = clock.toIsoString();
    insertBookAndPage(db, bookId, nowIso, 'First page content');
    db.prepare(
      `INSERT INTO book_pages (
         book_id, physical_page, layer_type, printed_page,
         canonical_text, paragraphs_json, has_native_text, char_count, extracted_at
       ) VALUES (?, 2, 'native', '2', 'Second page content', '[]', 1, 20, ?)`,
    ).run(bookId, nowIso);

    const client = createNotesClient(fetchFn);
    const result = await client.createNotesBatch(bookId, [
      {
        type: 'margin',
        anchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          startOffset: 0,
          endOffset: 5,
          quote: 'First',
          contextBefore: '',
          contextAfter: 'page content',
        },
      },
      {
        type: 'margin',
        anchor: {
          kind: 'quote',
          physicalPage: 2,
          printedPage: '2',
          layerType: 'native',
          startOffset: 0,
          endOffset: 6,
          quote: 'Second',
          contextBefore: '',
          contextAfter: 'page content',
        },
      },
    ]);

    expect(result.wasSplit).toBe(true);
    expect(result.notes.length).toBe(2);
  });

  it('sends credentials=same-origin and accept=application/json, preserves ApiClientError.code, invalidates capabilities on 401, and maps cached offline notes', async () => {
    const { fetchFn, server, clock } = await startServer();
    const db = server.getDatabase()!.db;
    const bookId = 'book_int6';
    insertBookAndPage(
      db,
      bookId,
      clock.toIsoString(),
      'Alpha beta gamma delta',
    );

    const seenInits: Array<{
      url: string;
      credentials?: string;
      accept: string | null;
    }> = [];
    const spyingFetch: FetchLike = async (input, init) => {
      const headers = new Headers(init?.headers);
      seenInits.push({
        url: input,
        credentials: init?.credentials,
        accept: headers.get('accept'),
      });
      return fetchFn(input, init);
    };

    const offlineCache = createOfflineCache(createInMemoryIdbFactory());
    const client = createNotesClient(spyingFetch, { offlineCache });

    const created = await client.createNote(bookId, {
      type: 'margin',
      body: 'Cached body',
      category: 'thought',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 6,
        endOffset: 10,
        quote: 'beta',
        contextBefore: 'Alpha ',
        contextAfter: ' gamma delta',
      },
    });

    await client.listBookNotes(bookId);

    expect(seenInits.length).toBeGreaterThanOrEqual(2);
    for (const call of seenInits) {
      expect(call.credentials).toBe('same-origin');
      expect(call.accept).toBe('application/json');
    }

    // Verify flattened CachedReadOnlyNote fields stored in IndexedDB
    const cached = await offlineCache.getNotes(bookId);
    expect(cached).toHaveLength(1);
    expect(cached[0]).toMatchObject({
      id: created.note.id,
      bookId,
      physicalPage: 1,
      printedPage: '1',
      quote: 'beta',
      body: 'Cached body',
      category: 'thought',
      anchorStatus: 'anchored',
      chapterId: null,
    });

    // Verify 422 ANCHOR_RELOCATE_FAILED preserves ApiClientError.code/category/retryable
    await expect(
      client.reanchorNote(created.note.id, {
        anchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          startOffset: 0,
          endOffset: 5,
          quote: 'nonexistent_quote',
          contextBefore: '',
          contextAfter: '',
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ApiClientError &&
        err.status === 422 &&
        err.code === 'ANCHOR_RELOCATE_FAILED' &&
        err.retryable === false
      );
    });

    // Verify 409 SUBMISSION_CONFLICT after 5s undo expiration
    const del = await client.deleteNote(created.note.id);
    clock.advanceBy(NOTE_UNDO_WINDOW_MS + 100);
    await expect(
      client.undoDeleteNote(created.note.id, { undoToken: del.undoToken }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof ApiClientError &&
        err.status === 409 &&
        err.code === 'SUBMISSION_CONFLICT'
      );
    });

    // Verify 401 invalidates capabilities client
    const caps = createCapabilitiesClient({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            generatedAt: clock.toIsoString(),
            authMode: 'none',
            aiEnabled: false,
            features: {
              ocr: { available: false, reason: 'ai_off' },
              prep: { available: false, reason: 'ai_off' },
              checkpoint: { available: false, reason: 'ai_off' },
              annotateClassify: { available: false, reason: 'ai_off' },
              review: { available: false, reason: 'ai_off' },
              freeChat: {
                available: false,
                reason: 'ai_off',
                sub: {
                  webSearch: { available: false, reason: 'ai_off' },
                  noteSearch: { available: false, reason: 'ai_off' },
                  semanticSearch: { available: false, reason: 'ai_off' },
                  pageControl: { available: false, reason: 'ai_off' },
                },
              },
            },
            models: [],
            limits: {
              dailyNew: 15,
              dailyTotal: 30,
              perBookRatio: 0.75,
              prepMaxParallel: 3,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    await caps.get();
    expect(caps.peek()).not.toBeNull();

    const unauthClient = createNotesClient(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'UNAUTHORIZED',
              category: 'auth',
              message: 'Unauthorized',
              retryable: false,
            },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
      { capabilities: caps },
    );

    await expect(unauthClient.listBookNotes(bookId)).rejects.toMatchObject({
      status: 401,
      code: 'UNAUTHORIZED',
      category: 'auth',
    });
    expect(caps.peek()).toBeNull();
  });
});
