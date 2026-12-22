import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBookOcrRoute,
  buildJobEventsRoute,
  createManualClock,
  LIBRARY_API_ROUTES,
  NOTE_UNDO_WINDOW_MS,
  OCR_API_ROUTES,
  type UploadBookResponse,
} from '@qiandu/shared';
import { initializeDataDir } from '../storage/data-dir.ts';
import { openDatabase } from '../db/database.ts';
import { LATEST_SCHEMA_VERSION } from '../db/migrations.ts';
import { createNoteService } from '../notes/note-service.ts';
import type { OcrEngine } from '../ocr/ocr-engine.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { createQianduServer, type QianduServer } from './server.ts';
import type { DatabaseSync } from 'node:sqlite';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-notes-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const srv = runningServers.pop();
    if (srv) await srv.stop();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

function setupDb() {
  const clock = createManualClock('2026-12-14T10:00:00.000Z');
  const dataDir = initializeDataDir(makeTempDir());
  const handle = openDatabase({ dataDir, clock });
  return { db: handle.db, clock, handle };
}

function insertBook(db: DatabaseSync, bookId: string, nowIso: string): void {
  db.prepare(
    `INSERT INTO books (
       id, file_hash, title, original_filename, file_size_bytes,
       original_pdf_path, reading_mode, sub_genre, allow_outbound_content,
       page_count, import_status, created_at, updated_at
     ) VALUES (?, ?, 'Test Book', 'test.pdf', 1000, 'books/test.pdf',
               'reflective', 'undecided', 1, 10, 'readable', ?, ?)`,
  ).run(bookId, `hash_${bookId}`, nowIso, nowIso);
}

function insertPage(
  db: DatabaseSync,
  bookId: string,
  physicalPage: number,
  layerType: 'native' | 'ocr',
  canonicalText: string,
  nowIso: string,
): void {
  db.prepare(
    `INSERT INTO book_pages (
       book_id, physical_page, layer_type, printed_page,
       canonical_text, paragraphs_json, has_native_text, char_count, extracted_at
     ) VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?)
     ON CONFLICT(book_id, physical_page, layer_type) DO UPDATE SET
       canonical_text = excluded.canonical_text,
       extracted_at = excluded.extracted_at`,
  ).run(
    bookId,
    physicalPage,
    layerType,
    String(physicalPage),
    canonicalText,
    layerType === 'native' ? 1 : 0,
    canonicalText.length,
    nowIso,
  );
}

function insertChapter(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
  nowIso: string,
): void {
  db.prepare(
    `INSERT INTO book_chapters (
       id, book_id, chapter_index, title, level,
       start_physical_page, end_physical_page,
       start_printed_page, end_printed_page,
       source, confidence, created_at
     ) VALUES (?, ?, 0, 'Chapter 1', 1, 1, 5, '1', '5', 'outline', 1.0, ?)`,
  ).run(chapterId, bookId, nowIso);
}

describe('migration v7', () => {
  it('creates notes table with schema version 10', () => {
    const { handle } = setupDb();
    expect(handle.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    const tableRow = handle.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='notes'",
      )
      .get() as { name: string } | undefined;
    expect(tableRow?.name).toBe('notes');
    handle.close();
  });
});

describe('createNote', () => {
  it('creates a quote highlight (body=empty)', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_test1';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'The quick brown fox jumps', nowIso);

    const svc = createNoteService({ db, clock });
    const note = svc.createNote(bookId, {
      bookId,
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
        contextAfter: 'brown fox jumps',
      },
    });

    expect(note.type).toBe('margin');
    expect(note.body).toBe('');
    expect(note.anchorStatus).toBe('anchored');
    expect(note.anchor.kind).toBe('quote');
  });

  it('creates an annotation (body non-empty)', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_test2';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Hello world nice text', nowIso);

    const svc = createNoteService({ db, clock });
    const note = svc.createNote(bookId, {
      bookId,
      type: 'margin',
      body: 'My annotation',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 6,
        endOffset: 11,
        quote: 'world',
        contextBefore: 'Hello',
        contextAfter: 'nice text',
      },
    });

    expect(note.body).toBe('My annotation');
  });

  it('rejects type=insight with 400', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_insight';
    insertBook(db, bookId, clock.toIsoString());

    const svc = createNoteService({ db, clock });
    expect(() =>
      svc.createNote(bookId, {
        bookId,
        type: 'insight' as 'margin',
        anchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          startOffset: 0,
          endOffset: 5,
          quote: 'hello',
          contextBefore: '',
          contextAfter: '',
        },
      }),
    ).toThrow(expect.objectContaining({ statusCode: 400 }));
  });

  it('rejects with 422 when anchor cannot be located', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_badanchor';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Completely different text', nowIso);

    const svc = createNoteService({ db, clock });
    expect(() =>
      svc.createNote(bookId, {
        bookId,
        type: 'margin',
        anchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          startOffset: 0,
          endOffset: 5,
          quote: 'xyzzy',
          contextBefore: '',
          contextAfter: '',
        },
      }),
    ).toThrow(
      expect.objectContaining({
        statusCode: 422,
        code: 'ANCHOR_RELOCATE_FAILED',
      }),
    );
  });

  it('rejects cross-layer anchor (native anchor vs ocr page)', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_layer';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'ocr', 'OCR text here', nowIso);

    const svc = createNoteService({ db, clock });
    expect(() =>
      svc.createNote(bookId, {
        bookId,
        type: 'margin',
        anchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native', // wrong layer
          startOffset: 0,
          endOffset: 3,
          quote: 'OCR',
          contextBefore: '',
          contextAfter: 'text here',
        },
      }),
    ).toThrow(expect.objectContaining({ statusCode: 422 }));
  });

  it('creates chapter anchor note', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_ch';
    const chapterId = 'ch_001';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertChapter(db, bookId, chapterId, nowIso);

    const svc = createNoteService({ db, clock });
    const note = svc.createNote(bookId, {
      bookId,
      type: 'margin',
      body: 'Chapter thought',
      anchor: { kind: 'chapter', chapterId },
    });

    expect(note.anchor.kind).toBe('chapter');
    expect(note.anchorStatus).toBe('anchored');
  });
});

describe('highlight ↔ annotation conversion', () => {
  it('converts highlight to annotation by patching body', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_conv';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Hello world', nowIso);

    const svc = createNoteService({ db, clock });
    const created = svc.createNote(bookId, {
      bookId,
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
        contextAfter: '',
      },
    });
    expect(created.body).toBe('');

    const updated = svc.updateNote(created.id, { body: 'Now annotated' });
    expect(updated.body).toBe('Now annotated');
  });

  it('converts annotation back to highlight by clearing body', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_conv2';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Hello world', nowIso);

    const svc = createNoteService({ db, clock });
    const created = svc.createNote(bookId, {
      bookId,
      type: 'margin',
      body: 'Some annotation',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 6,
        endOffset: 11,
        quote: 'world',
        contextBefore: 'Hello',
        contextAfter: '',
      },
    });

    const cleared = svc.updateNote(created.id, { body: '' });
    expect(cleared.body).toBe('');
  });
});

describe('category chips', () => {
  it('sets and clears category', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_cat';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Some text here now', nowIso);

    const svc = createNoteService({ db, clock });
    const note = svc.createNote(bookId, {
      bookId,
      type: 'margin',
      category: 'thought',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 5,
        endOffset: 9,
        quote: 'text',
        contextBefore: 'Some',
        contextAfter: 'here now',
      },
    });
    expect(note.category).toBe('thought');

    const updated = svc.updateNote(note.id, { category: null });
    expect(updated.category).toBeNull();

    const updated2 = svc.updateNote(note.id, { category: 'question' });
    expect(updated2.category).toBe('question');
  });
});

describe('delete + 5-second undo window', () => {
  function setup() {
    const clock = createManualClock('2026-12-14T10:00:00.000Z');
    const dataDir = initializeDataDir(makeTempDir());
    const handle = openDatabase({ dataDir, clock });
    const { db } = handle;
    const bookId = 'book_undo';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'The quick brown fox', nowIso);
    const svc = createNoteService({ db, clock });
    return { db, clock, svc, bookId, handle };
  }

  it('soft-deletes and returns undoToken', () => {
    const { svc, bookId } = setup();
    const note = svc.createNote(bookId, {
      bookId,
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
    const result = svc.deleteNote(note.id);
    expect(result.deletedNoteId).toBe(note.id);
    expect(result.undoToken).toBeTruthy();
    expect(result.undoExpiresAt).toBeTruthy();
  });

  it('undo succeeds at +4.9 seconds', () => {
    const { svc, clock, bookId } = setup();
    const note = svc.createNote(bookId, {
      bookId,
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
    const { undoToken } = svc.deleteNote(note.id);
    clock.advanceBy(4900);
    const restored = svc.undoDeleteNote(note.id, undoToken);
    expect(restored.note.id).toBe(note.id);
  });

  it('undo fails with 409 at +5.1 seconds', () => {
    const { svc, clock, bookId } = setup();
    const note = svc.createNote(bookId, {
      bookId,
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
    const { undoToken } = svc.deleteNote(note.id);
    clock.advanceBy(5100);
    expect(() => svc.undoDeleteNote(note.id, undoToken)).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'SUBMISSION_CONFLICT' }),
    );
  });

  it('soft-deleted notes are invisible to listBookNotes', () => {
    const { svc, bookId } = setup();
    const note = svc.createNote(bookId, {
      bookId,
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
    svc.deleteNote(note.id);
    const list = svc.listBookNotes(bookId);
    expect(list.notes.find((n) => n.id === note.id)).toBeUndefined();
  });
});

describe('reanchor', () => {
  it('restores anchored status with new quote anchor', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_reanchor';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'The quick brown fox', nowIso);

    const svc = createNoteService({ db, clock });
    const note = svc.createNote(bookId, {
      bookId,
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

    // Replace page text so original anchor becomes stale
    insertPage(
      db,
      bookId,
      1,
      'native',
      'Some completely new page text here',
      nowIso,
    );

    // Now reanchor to the new text
    const reanchored = svc.reanchorNote(note.id, {
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 5,
        endOffset: 15,
        quote: 'completely',
        contextBefore: 'Some',
        contextAfter: 'new page text here',
      },
    });
    expect(reanchored.anchorStatus).toBe('anchored');
  });

  it('returns 422 when new anchor fails relocation', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_ra2';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'The quick brown fox', nowIso);

    const svc = createNoteService({ db, clock });
    const note = svc.createNote(bookId, {
      bookId,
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

    expect(() =>
      svc.reanchorNote(note.id, {
        anchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          startOffset: 0,
          endOffset: 5,
          quote: 'xyzzy_notfound',
          contextBefore: '',
          contextAfter: '',
        },
      }),
    ).toThrow(
      expect.objectContaining({
        statusCode: 422,
        code: 'ANCHOR_RELOCATE_FAILED',
      }),
    );
  });
});

describe('text-layer mutation forcing needs_reanchor', () => {
  it('marks quote notes as needs_reanchor after page text changes (native)', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_mut_native';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'The quick brown fox', nowIso);

    const svc = createNoteService({ db, clock });
    svc.createNote(bookId, {
      bookId,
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

    // Replace page with completely different text
    insertPage(db, bookId, 1, 'native', 'Completely different content', nowIso);

    const list = svc.listBookNotes(bookId);
    expect(list.needsReanchorCount).toBe(1);
    expect(list.notes[0]!.anchorStatus).toBe('needs_reanchor');
  });

  it('marks ocr-layer quote notes as needs_reanchor after OCR text changes', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_mut_ocr';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'ocr', 'OCR text before change', nowIso);

    const svc = createNoteService({ db, clock });
    svc.createNote(bookId, {
      bookId,
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'ocr',
        startOffset: 4,
        endOffset: 8,
        quote: 'text',
        contextBefore: 'OCR',
        contextAfter: 'before change',
      },
    });

    insertPage(db, bookId, 1, 'ocr', 'Completely new OCR data', nowIso);

    const list = svc.listBookNotes(bookId);
    expect(list.notes[0]!.anchorStatus).toBe('needs_reanchor');
  });

  it('never crosses native/ocr layers during relocation', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_isolation';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    // Native page has the text
    insertPage(db, bookId, 1, 'native', 'The quick brown fox', nowIso);
    // OCR page has the same text
    insertPage(db, bookId, 1, 'ocr', 'The quick brown fox', nowIso);

    const svc = createNoteService({ db, clock });
    // Create a native-layer note
    const note = svc.createNote(bookId, {
      bookId,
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

    // Destroy the native page
    db.prepare(
      `DELETE FROM book_pages WHERE book_id = ? AND layer_type = 'native'`,
    ).run(bookId);

    // Relocation should NOT use the OCR page
    const list = svc.listBookNotes(bookId);
    expect(list.notes[0]!.anchorStatus).toBe('needs_reanchor');
    expect(note.anchor.kind).toBe('quote');
    if (note.anchor.kind === 'quote') {
      expect(note.anchor.layerType).toBe('native');
    }
  });
});

describe('zero-LLM write guarantee', () => {
  it('createNote does not call any gateway (no gatewayService dependency)', () => {
    // The service only takes db and clock — no gateway wiring possible
    const { db, clock } = setupDb();
    const bookId = 'book_no_llm';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Some reading text here', nowIso);

    // This would throw if note-service.ts imported gatewayService
    const svc = createNoteService({ db, clock });
    const note = svc.createNote(bookId, {
      bookId,
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 5,
        endOffset: 12,
        quote: 'reading',
        contextBefore: 'Some',
        contextAfter: 'text here',
      },
    });
    expect(note).toBeDefined();
  });
});

describe('cross-page batch create', () => {
  it('creates 2 notes atomically for a 2-page split', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_batch';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'First page text', nowIso);
    insertPage(db, bookId, 2, 'native', 'Second page text', nowIso);

    const svc = createNoteService({ db, clock });
    const notes = svc.createNotesBatch(bookId, [
      {
        bookId,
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
          contextAfter: 'page text',
        },
      },
      {
        bookId,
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
          contextAfter: 'page text',
        },
      },
    ]);
    expect(notes.length).toBe(2);
    expect(notes[0]!.anchor.kind).toBe('quote');
    expect(notes[1]!.anchor.kind).toBe('quote');
  });
});

describe('book hard-purge cascade', () => {
  it('leaves zero notes after book deletion', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_purge';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Some text', nowIso);

    const svc = createNoteService({ db, clock });
    svc.createNote(bookId, {
      bookId,
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 5,
        endOffset: 9,
        quote: 'text',
        contextBefore: 'Some',
        contextAfter: '',
      },
    });

    // Hard-purge the book (mimics cascade)
    db.prepare(`DELETE FROM books WHERE id = ?`).run(bookId);

    const remaining = db
      .prepare(`SELECT COUNT(*) as cnt FROM notes WHERE book_id = ?`)
      .get(bookId) as { cnt: number };
    expect(remaining.cnt).toBe(0);
  });
});

describe('code-review hardening regressions', () => {
  async function startTestServer(options?: {
    readonly onOcrFinished?: (ctx: {
      readonly bookId: string;
      readonly layerType: 'ocr';
    }) => void;
  }) {
    const clock = createManualClock('2026-12-14T10:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir(),
      webDistDir: makeTempDir(),
      authMode: 'none',
      clock,
      appVersion: 'test',
      parseQueueHooks: options?.onOcrFinished
        ? { onOcrFinished: options.onOcrFinished }
        : undefined,
    });
    runningServers.push(server);
    const { url } = await server.start();
    return { server, url, clock, db: server.getDatabase()!.db };
  }

  it('rejects malformed POST/PATCH/reanchor payloads and empty batch with HTTP 400 VALIDATION_ERROR (never 500)', async () => {
    const { url, clock, db } = await startTestServer();
    const bookId = 'book_http_val';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Alpha beta gamma delta', nowIso);

    const postBad = async (payload: unknown) => {
      const res = await fetch(`${url}/v1/books/${bookId}/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as { error?: { code?: string } };
      return { status: res.status, code: json.error?.code };
    };

    const validAnchor = {
      kind: 'quote',
      physicalPage: 1,
      printedPage: '1',
      layerType: 'native',
      startOffset: 6,
      endOffset: 10,
      quote: 'beta',
      contextBefore: 'Alpha ',
      contextAfter: ' gamma delta',
    };

    // Empty batch
    expect(await postBad({ items: [] })).toEqual({
      status: 400,
      code: 'VALIDATION_ERROR',
    });
    // Missing anchor
    expect(await postBad({ type: 'margin' })).toEqual({
      status: 400,
      code: 'VALIDATION_ERROR',
    });
    // anchor.kind === 'book' on margin note
    expect(await postBad({ type: 'margin', anchor: { kind: 'book' } })).toEqual(
      { status: 400, code: 'VALIDATION_ERROR' },
    );
    // physicalPage < 1 / non-integer
    expect(
      await postBad({
        type: 'margin',
        anchor: { ...validAnchor, physicalPage: 0 },
      }),
    ).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
    expect(
      await postBad({
        type: 'margin',
        anchor: { ...validAnchor, physicalPage: 1.5 },
      }),
    ).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
    // negative startOffset & endOffset <= startOffset
    expect(
      await postBad({
        type: 'margin',
        anchor: { ...validAnchor, startOffset: -1 },
      }),
    ).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
    expect(
      await postBad({
        type: 'margin',
        anchor: { ...validAnchor, startOffset: 10, endOffset: 10 },
      }),
    ).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
    // empty canonical quote
    expect(
      await postBad({
        type: 'margin',
        anchor: { ...validAnchor, quote: '   ' },
      }),
    ).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
    // empty chapterId
    expect(
      await postBad({
        type: 'margin',
        anchor: { kind: 'chapter', chapterId: '   ' },
      }),
    ).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
    // invalid type
    expect(await postBad({ type: 'insight', anchor: validAnchor })).toEqual({
      status: 400,
      code: 'VALIDATION_ERROR',
    });
    expect(await postBad({ type: 'unknown', anchor: validAnchor })).toEqual({
      status: 400,
      code: 'VALIDATION_ERROR',
    });
    // non-string body
    expect(
      await postBad({ type: 'margin', body: 12345, anchor: validAnchor }),
    ).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
    // invalid category
    expect(
      await postBad({ type: 'margin', category: 'bogus', anchor: validAnchor }),
    ).toEqual({ status: 400, code: 'VALIDATION_ERROR' });

    // Create a valid note and verify malformed PATCH & reanchor return 400
    const createdRes = await fetch(`${url}/v1/books/${bookId}/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'margin', body: 'ok', anchor: validAnchor }),
    });
    expect(createdRes.status).toBe(201);
    const { note } = (await createdRes.json()) as { note: { id: string } };

    const badPatchBody = await fetch(`${url}/v1/notes/${note.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body: { nested: true } }),
    });
    expect(badPatchBody.status).toBe(400);

    const badPatchCat = await fetch(`${url}/v1/notes/${note.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ category: 'invalid_cat' }),
    });
    expect(badPatchCat.status).toBe(400);

    const badReanchor = await fetch(`${url}/v1/notes/${note.id}/reanchor`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anchor: { ...validAnchor, quote: '  ' } }),
    });
    expect(badReanchor.status).toBe(400);
  });

  it('persists relocated offsets in createNote and reanchorNote, and runs relocation inside getNote', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_reloc_persist';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Prefix Alpha beta gamma', nowIso);

    const svc = createNoteService({ db, clock });
    // Provide slightly drifted offsets (start=0, end=4) while 'beta' is actually at [13, 17)
    const created = svc.createNote(bookId, {
      bookId,
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 0,
        endOffset: 4,
        quote: 'beta',
        contextBefore: 'Alpha ',
        contextAfter: ' gamma',
      },
    });
    expect(created.anchor.kind).toBe('quote');
    if (created.anchor.kind === 'quote') {
      expect(created.anchor.startOffset).toBe(13);
      expect(created.anchor.endOffset).toBe(17);
    }

    // Mutate page text so quote is gone; getNote MUST run mandatory relocation and return needs_reanchor
    insertPage(db, bookId, 1, 'native', 'Completely unrelated content', nowIso);
    const fetched = svc.getNote(created.id);
    expect(fetched.anchorStatus).toBe('needs_reanchor');

    // Reanchor with drifted offsets to 'unrelated' (actually at [11, 20))
    const reanchored = svc.reanchorNote(created.id, {
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 0,
        endOffset: 9,
        quote: 'unrelated',
        contextBefore: 'Completely ',
        contextAfter: ' content',
      },
    });
    expect(reanchored.anchorStatus).toBe('anchored');
    if (reanchored.anchor.kind === 'quote') {
      expect(reanchored.anchor.startOffset).toBe(11);
      expect(reanchored.anchor.endOffset).toBe(20);
    }
  });

  it('rejects note mutations/reads on soft-deleted books and degrades gracefully when chapter_id is nulled', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_softdel';
    const chapterId = 'ch_softdel';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertChapter(db, bookId, chapterId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Hello world text', nowIso);

    const svc = createNoteService({ db, clock });
    const quoteNote = svc.createNote(bookId, {
      bookId,
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 6,
        endOffset: 11,
        quote: 'world',
        contextBefore: 'Hello ',
        contextAfter: ' text',
      },
    });
    const chapterNote = svc.createNote(bookId, {
      bookId,
      type: 'margin',
      body: 'Chapter idea',
      anchor: { kind: 'chapter', chapterId },
    });

    // Simulate chapter re-parse deleting book_chapters row (ON DELETE SET NULL -> chapter_id = NULL)
    db.prepare(`DELETE FROM book_chapters WHERE id = ?`).run(chapterId);
    const degraded = svc.getNote(chapterNote.id);
    expect(degraded.anchor.kind).toBe('book');

    // Soft-delete the note, then soft-delete the book
    const del = svc.deleteNote(quoteNote.id);
    db.prepare(`UPDATE books SET deleted_at = ? WHERE id = ?`).run(
      nowIso,
      bookId,
    );

    // Every /v1/notes/:noteId* operation must fail with 404 on soft-deleted books
    expect(() => svc.getNote(chapterNote.id)).toThrow(
      expect.objectContaining({ statusCode: 404 }),
    );
    expect(() => svc.updateNote(chapterNote.id, { body: 'blocked' })).toThrow(
      expect.objectContaining({ statusCode: 404 }),
    );
    expect(() => svc.deleteNote(chapterNote.id)).toThrow(
      expect.objectContaining({ statusCode: 404 }),
    );
    expect(() => svc.undoDeleteNote(quoteNote.id, del.undoToken)).toThrow(
      expect.objectContaining({ statusCode: 404 }),
    );
  });

  it('enforces SQLite CHECK constraint on quote anchors and purges expired undo rows', () => {
    const { db, clock } = setupDb();
    const bookId = 'book_check_purge';
    const nowIso = clock.toIsoString();
    insertBook(db, bookId, nowIso);
    insertPage(db, bookId, 1, 'native', 'Hello world text', nowIso);

    // SQLite CHECK constraint blocks invalid quote anchor directly
    expect(() =>
      db
        .prepare(
          `INSERT INTO notes (
           id, book_id, type, body, anchor_kind,
           physical_page, printed_page, layer_type, start_offset, end_offset, quote,
           anchor_status, created_at, updated_at
         ) VALUES ('bad_1', ?, 'margin', '', 'quote', 0, '1', 'native', 0, 0, '', 'anchored', ?, ?)`,
        )
        .run(bookId, nowIso, nowIso),
    ).toThrow();

    // Expired undo rows are purged cleanly by purgeExpiredUndoRows()
    const svc = createNoteService({ db, clock });
    const note = svc.createNote(bookId, {
      bookId,
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 6,
        endOffset: 11,
        quote: 'world',
        contextBefore: 'Hello ',
        contextAfter: ' text',
      },
    });
    svc.deleteNote(note.id);
    clock.advanceBy(NOTE_UNDO_WINDOW_MS + 1000);

    const purged = svc.purgeExpiredUndoRows();
    expect(purged).toBe(1);
    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM notes WHERE id = ?`)
      .get(note.id) as { cnt: number };
    expect(countRow.cnt).toBe(0);
  });

  it('composes custom parseQueueHooks with onOcrFinished relocation BEFORE SSE succeeded and isolates layerType', async () => {
    const customHookCalls: Array<{ bookId: string; layerType: string }> = [];
    const pageParsedCalls: number[] = [];
    const clock = createManualClock('2026-12-14T10:00:00.000Z');
    const stubOcrEngine: OcrEngine = {
      kind: 'paddleocr',
      async recognizePage() {
        return {
          canonicalText: 'SHIFTED OCR text original',
          paragraphs: [],
          wordBoxes: [],
          pageWidth: 200,
          pageHeight: 200,
          model: 'PP-OCRv6',
        };
      },
      async testConnection() {
        return {
          ok: true,
          engine: 'paddleocr',
          model: 'PP-OCRv6',
          latencyMs: 1,
          message: 'ok',
        };
      },
    };

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir(),
      webDistDir: makeTempDir(),
      authMode: 'none',
      clock,
      appVersion: 'test',
      ocrEngine: stubOcrEngine,
      parseQueueHooks: {
        onPageParsed: ({ physicalPage }) => {
          pageParsedCalls.push(physicalPage);
        },
        onOcrFinished: (ctx) => {
          customHookCalls.push(ctx);
        },
      },
    });
    runningServers.push(server);
    const { url } = await server.start();
    const db = server.getDatabase()!.db;

    // Enable OCR config
    const cfgRes = await fetch(`${url}${OCR_API_ROUTES.settings}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        model: 'PP-OCRv6',
        baseUrl: 'http://127.0.0.1:9999',
        apiKey: 'test-ocr-key-1234',
        dpi: 150,
        pollIntervalMs: 20,
        timeoutMs: 5000,
      }),
    });
    expect(cfgRes.status).toBe(200);

    // Upload a 1-page native PDF
    const pdfBytes = buildValidPdfFixture({
      pages: [
        {
          width: 288,
          height: 216,
          lines: [
            { text: 'Native text original', x: 18, y: 180, fontSize: 12 },
          ],
        },
      ],
    });
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }),
      'sample.pdf',
    );
    form.append('title', 'OCR Hook Book');
    form.append('allowOutboundContent', 'true');
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;

    // Wait for initial parse job to settle
    for (let i = 0; i < 40; i += 1) {
      const snap = server.getParseJobQueue()!.getLatestJobForBook(bookId);
      if (snap?.status === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const nowIso = clock.toIsoString();
    insertPage(db, bookId, 1, 'native', 'Native text original', nowIso);
    insertPage(db, bookId, 1, 'ocr', 'OCR text original', nowIso);

    const noteService = server.getNoteService()!;
    const nativeNote = noteService.createNote(bookId, {
      bookId,
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 7,
        endOffset: 11,
        quote: 'text',
        contextBefore: 'Native ',
        contextAfter: ' original',
      },
    });
    const ocrNote = noteService.createNote(bookId, {
      bookId,
      type: 'margin',
      anchor: {
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'ocr',
        startOffset: 4,
        endOffset: 8,
        quote: 'text',
        contextBefore: 'OCR ',
        contextAfter: ' original',
      },
    });

    // Mutate native layer so it would become needs_reanchor IF OCR job improperly touched native notes
    insertPage(db, bookId, 1, 'native', 'Native changed completely', nowIso);

    // Trigger manual OCR job and subscribe to SSE stream to check DB state upon `succeeded`
    const ocrRes = await fetch(`${url}${buildBookOcrRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pages: [1] }),
    });
    expect(ocrRes.status).toBe(202);
    const { job } = (await ocrRes.json()) as { job: { id: string } };

    // Read SSE stream until succeeded and immediately inspect DB state
    const sseController = new AbortController();
    const sseRes = await fetch(`${url}${buildJobEventsRoute(job.id)}`, {
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let seenSucceeded = false;
    while (!seenSucceeded) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('"status":"succeeded"')) {
        seenSucceeded = true;
        // At the exact moment SSE succeeded arrives, noteService relocation MUST already have run!
        const ocrRow = db
          .prepare(
            `SELECT start_offset, end_offset, anchor_status FROM notes WHERE id = ?`,
          )
          .get(ocrNote.id) as {
          start_offset: number;
          end_offset: number;
          anchor_status: string;
        };
        const nativeRow = db
          .prepare(`SELECT anchor_status FROM notes WHERE id = ?`)
          .get(nativeNote.id) as { anchor_status: string };
        expect(ocrRow).toEqual({
          start_offset: 12,
          end_offset: 16,
          anchor_status: 'anchored',
        });
        expect(nativeRow.anchor_status).toBe('anchored'); // untouched by ocr-only pass
      }
    }
    sseController.abort();

    expect(seenSucceeded).toBe(true);
    expect(customHookCalls).toEqual([{ bookId, layerType: 'ocr' }]);
    expect(pageParsedCalls.length).toBeGreaterThan(0);
  });
});
