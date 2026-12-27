import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { tokenizeForFts, type Clock, type PdfParagraph } from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';

export function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

const indexedConnections = new WeakSet<DatabaseSync>();
function noteIndexTriggerSql(): string {
  const insert = `SELECT retrieval_changed(); INSERT INTO notes_fts(note_id,book_id,body_tokens,quote_tokens)
    SELECT NEW.id, NEW.book_id, note_tokens(NEW.body), note_tokens(NEW.quote) WHERE NEW.deleted_at IS NULL`;
  const remove = `SELECT retrieval_changed(); DELETE FROM notes_fts WHERE note_id=OLD.id;
    DELETE FROM note_embeddings WHERE note_id=OLD.id`;
  return `
    CREATE TEMP TRIGGER IF NOT EXISTS index_new_note AFTER INSERT ON notes BEGIN ${insert}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS index_changed_note AFTER UPDATE OF body,quote,deleted_at ON notes
      WHEN NEW.body IS NOT OLD.body OR NEW.quote IS NOT OLD.quote OR NEW.deleted_at IS NOT OLD.deleted_at
      BEGIN ${remove}; ${insert}; END;
    CREATE TEMP TRIGGER IF NOT EXISTS unindex_note AFTER DELETE ON notes BEGIN ${remove}; END;
  `;
}

export function installNoteIndex(db: DatabaseSync) {
  if (indexedConnections.has(db)) return;
  db.function('note_tokens', { deterministic: true }, (value) =>
    tokenizeForFts(String(value ?? '')),
  );
  db.function('retrieval_changed', () => null);
  db.function('retrieval_pages_changed', () => null);
  withImmediateTransaction(db, () =>
    db.exec(`
    ${noteIndexTriggerSql()}
    INSERT INTO notes_fts(note_id,book_id,body_tokens,quote_tokens)
      SELECT id,book_id,note_tokens(body),note_tokens(quote) FROM notes
      WHERE deleted_at IS NULL AND id NOT IN (SELECT note_id FROM notes_fts);
  `),
  );
  indexedConnections.add(db);
}

/**
 * Reinstall TEMP triggers on `notes` after a table rebuild (e.g. Schema v21).
 * When the connection was already indexed, only the dropped TEMP triggers are
 * recreated so caller-installed `retrieval_changed` listeners are preserved.
 */
export function reinstallNoteIndexTriggers(db: DatabaseSync): void {
  if (!indexedConnections.has(db)) {
    installNoteIndex(db);
    return;
  }
  db.exec(`
    DROP TRIGGER IF EXISTS temp.index_new_note;
    DROP TRIGGER IF EXISTS temp.index_changed_note;
    DROP TRIGGER IF EXISTS temp.unindex_note;
    ${noteIndexTriggerSql()}
  `);
}

function* splitPage(text: string, paragraphs: PdfParagraph[]) {
  const boundaries = new Set(
    paragraphs.map((paragraph) => paragraph.endOffset),
  );
  const units = [...text.matchAll(/[a-zA-Z0-9]+|\S/gu)];
  for (let first = 0; first < units.length;) {
    let weight = 0;
    let end = first;
    let lastBoundary = first;
    while (end < units.length) {
      const unit = units[end++]!;
      weight += /^[a-zA-Z0-9]/.test(unit[0]) ? 2 : 1;
      if (boundaries.has(unit.index + unit[0].length)) lastBoundary = end;
      if (
        weight >= 650 ||
        (weight >= 450 && boundaries.has(unit.index + unit[0].length))
      )
        break;
    }
    if (weight >= 650 && lastBoundary > first) end = lastBoundary;
    const startOffset = units[first]!.index;
    const last = units[end - 1]!;
    const endOffset = last.index + last[0].length;
    yield { startOffset, endOffset, text: text.slice(startOffset, endOffset) };
    first = end;
  }
}

export function createLocalIndex(db: DatabaseSync, clock: Clock) {
  const oldLayer = `book_id=OLD.book_id AND physical_page=OLD.physical_page AND layer_type=OLD.layer_type`;
  const invalidate = `DELETE FROM book_chunks_fts WHERE book_id=OLD.book_id
      AND chunk_id IN (SELECT id FROM book_chunks WHERE ${oldLayer});
    DELETE FROM book_chunks WHERE ${oldLayer};
    SELECT retrieval_pages_changed();`;
  db.exec(`CREATE TEMP VIEW IF NOT EXISTS pending_chunk_pages AS
      SELECT p.book_id,p.physical_page,p.layer_type FROM book_pages p
      WHERE (p.layer_type='ocr' OR p.has_native_text=1) AND p.canonical_text<>''
        AND NOT EXISTS (SELECT 1 FROM book_chunks c WHERE c.book_id=p.book_id
          AND c.physical_page=p.physical_page AND c.layer_type=p.layer_type);
    CREATE TEMP TRIGGER IF NOT EXISTS index_readable_book AFTER UPDATE OF import_status ON books
      WHEN NEW.import_status='readable' AND OLD.import_status IS NOT NEW.import_status AND NEW.deleted_at IS NULL
      BEGIN SELECT retrieval_pages_changed(); END;
    CREATE TEMP TRIGGER IF NOT EXISTS invalidate_page_INSERT AFTER INSERT ON book_pages
      WHEN EXISTS (SELECT 1 FROM books WHERE id=NEW.book_id AND import_status='readable' AND deleted_at IS NULL)
      BEGIN SELECT retrieval_pages_changed(); END;
    CREATE TEMP TRIGGER IF NOT EXISTS invalidate_page_UPDATE AFTER UPDATE ON book_pages
      WHEN (NEW.book_id,NEW.physical_page,NEW.layer_type,NEW.canonical_text,NEW.paragraphs_json,NEW.printed_page,NEW.has_native_text)
        IS NOT (OLD.book_id,OLD.physical_page,OLD.layer_type,OLD.canonical_text,OLD.paragraphs_json,OLD.printed_page,OLD.has_native_text)
      BEGIN ${invalidate} END;
    CREATE TEMP TRIGGER IF NOT EXISTS invalidate_page_DELETE AFTER DELETE ON book_pages
      WHEN EXISTS (SELECT 1 FROM book_chunks WHERE ${oldLayer})
      BEGIN ${invalidate} END;`);
  function indexBook(bookId: string) {
    withImmediateTransaction(db, () => {
      if (
        !db
          .prepare(
            "SELECT 1 FROM books WHERE id=? AND deleted_at IS NULL AND import_status='readable'",
          )
          .get(bookId)
      )
        return;
      const obsolete = new Set(
        db
          .prepare('SELECT id FROM book_chunks WHERE book_id=?')
          .all(bookId)
          .map((row) => row.id),
      );
      db.prepare('DELETE FROM book_chunks_fts WHERE book_id=?').run(bookId);
      const save =
        db.prepare(`INSERT INTO book_chunks(id,book_id,chapter_id,physical_page,printed_page,layer_type,chunk_index,start_offset,end_offset,text,content_hash,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET chapter_id=excluded.chapter_id,
        printed_page=excluded.printed_page,start_offset=excluded.start_offset,end_offset=excluded.end_offset,
        text=excluded.text,content_hash=excluded.content_hash`);
      const saveTokens = db.prepare(
        'INSERT INTO book_chunks_fts(chunk_id,book_id,tokens) VALUES(?,?,?)',
      );
      const now = clock.toIsoString();
      for (const page of db
        .prepare(
          `SELECT physical_page,printed_page,layer_type,canonical_text,paragraphs_json,
        (SELECT id FROM book_chapters c WHERE c.book_id=p.book_id AND p.physical_page BETWEEN c.start_physical_page AND c.end_physical_page
        ORDER BY level DESC,chapter_index DESC LIMIT 1) AS chapter_id
        FROM book_pages p WHERE book_id=? AND (layer_type='ocr' OR has_native_text=1)`,
        )
        .iterate(bookId)) {
        let index = 0;
        for (const chunk of splitPage(
          String(page.canonical_text),
          JSON.parse(String(page.paragraphs_json)),
        )) {
          const id = `${bookId}:${page.physical_page}:${page.layer_type}:${index}`;
          obsolete.delete(id);
          save.run(
            id,
            bookId,
            page.chapter_id!,
            page.physical_page!,
            page.printed_page!,
            page.layer_type!,
            index++,
            chunk.startOffset,
            chunk.endOffset,
            chunk.text,
            digest(chunk.text),
            now,
          );
          saveTokens.run(id, bookId, tokenizeForFts(chunk.text));
        }
      }
      const remove = db.prepare('DELETE FROM book_chunks WHERE id=?');
      for (const id of obsolete) remove.run(id!);
      db.prepare(
        `DELETE FROM chunk_embeddings WHERE book_id=? AND content_hash<>(SELECT content_hash FROM book_chunks WHERE id=chunk_id)`,
      ).run(bookId);
    });
  }

  function ensureBooks(bookId?: string) {
    const missing = db
      .prepare(
        `SELECT id FROM books b WHERE deleted_at IS NULL AND import_status='readable'
      AND (? IS NULL OR id=?) AND EXISTS (SELECT 1 FROM pending_chunk_pages WHERE book_id=b.id)`,
      )
      .all(bookId ?? null, bookId ?? null);
    for (const row of missing) indexBook(String(row.id));
    return missing.length;
  }
  return { indexBook, ensureBooks };
}
