import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  LIBRARY_API_ROUTES,
  SOFT_DELETE_RETENTION_MS,
  buildBookMediaAssetsRoute,
  buildBookPageBlocksRoute,
  buildBookPagesRoute,
  buildBookRestoreRoute,
  buildBookRoute,
  createManualClock,
  type ApiErrorBody,
  type BookDetailResponse,
  type BookMediaAssetsResponse,
  type BookPagesResponse,
  type BookSummary,
  type BooksListResponse,
  type CapabilitiesResponse,
  type GetBookPageBlocksResponse,
  type PurgeExpiredBooksResponse,
  type RestoreBookResponse,
  type SoftDeleteBookResponse,
  type UploadBookResponse,
} from '@qiandu/shared';
import { writeZipArchive } from '../../../../scripts/lib/zip-archive.ts';
import { openDatabase } from '../db/database.ts';
import { createBookService } from '../library/book-service.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const tempDirs: string[] = [];
const runningServers: QianduServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePdfFormData(options: {
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly mimeType?: string;
  readonly title?: string;
  readonly readingMode?: string;
  readonly allowOutboundContent?: boolean;
  readonly subGenre?: string;
  readonly readingGoal?: string;
}): FormData {
  const form = new FormData();
  const blob = new Blob([Uint8Array.from(options.bytes)], {
    type: options.mimeType ?? 'application/pdf',
  });
  form.append('file', blob, options.filename);
  if (options.title !== undefined) {
    form.append('title', options.title);
  }
  if (options.readingMode !== undefined) {
    form.append('readingMode', options.readingMode);
  }
  if (options.allowOutboundContent !== undefined) {
    form.append('allowOutboundContent', String(options.allowOutboundContent));
  }
  if (options.subGenre !== undefined) {
    form.append('subGenre', options.subGenre);
  }
  if (options.readingGoal !== undefined) {
    form.append('readingGoal', options.readingGoal);
  }
  return form;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const server = runningServers.pop();
    if (server) {
      await server.stop();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('PDF library upload, SHA-256 dedup, read-only storage, per-book capabilities & 7-day purge', () => {
  it('permanently deletes one trashed book and clears all trashed books through the API', async () => {
    const dataDir = makeTempDir('qiandu-library-manual-purge-');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: makeTempDir('qiandu-library-manual-purge-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-14T10:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();
    const fixture = (filename: string) =>
      buildValidPdfFixture({
        title: filename,
        pages: [{ lines: [{ text: filename, y: 720 }] }],
      });
    const upload = async (filename: string, pdfBytes = fixture(filename)) => {
      const response = await fetch(url + LIBRARY_API_ROUTES.booksUpload, {
        method: 'POST',
        body: makePdfFormData({ bytes: pdfBytes, filename }),
      });
      expect(response.status).toBe(201);
      return (await response.json()) as UploadBookResponse;
    };
    const firstBytes = fixture('first.pdf');
    const first = await upload('first.pdf', firstBytes);
    const second = await upload('second.pdf');
    expect(first.book.id).not.toBe(second.book.id);
    const activeDelete = await fetch(
      url + LIBRARY_API_ROUTES.booksTrash + '/' + first.book.id,
      { method: 'DELETE' },
    );
    expect(activeDelete.status).toBe(409);
    expect(existsSync(join(dataDir, 'books', first.book.id))).toBe(true);

    for (const book of [first.book, second.book]) {
      expect(
        (await fetch(url + buildBookRoute(book.id), { method: 'DELETE' }))
          .status,
      ).toBe(200);
    }
    const firstDirectory = join(dataDir, 'books', first.book.id);
    const secondDirectory = join(dataDir, 'books', second.book.id);
    expect(existsSync(firstDirectory)).toBe(true);

    const individual = await fetch(
      url +
        LIBRARY_API_ROUTES.booksTrash +
        '/' +
        encodeURIComponent(first.book.id),
      { method: 'DELETE' },
    );
    expect(individual.status).toBe(200);
    expect(existsSync(firstDirectory)).toBe(false);
    const afterIndividual = (await (
      await fetch(url + LIBRARY_API_ROUTES.booksTrash)
    ).json()) as BooksListResponse;
    expect(afterIndividual.books.map((book) => book.id)).toEqual([
      second.book.id,
    ]);

    const third = await upload('third.pdf');
    const restored = await upload('restored.pdf');
    const later = await upload('later.pdf');
    const moveToTrash = async (book: BookSummary) => {
      const response = await fetch(url + buildBookRoute(book.id), {
        method: 'DELETE',
      });
      expect(response.status).toBe(200);
      const { deletedAt } = (await response.json()) as SoftDeleteBookResponse;
      return { id: book.id, deletedAt };
    };
    const selected = [
      { id: second.book.id, deletedAt: afterIndividual.books[0]!.deletedAt },
      await moveToTrash(restored.book),
      await moveToTrash(third.book),
    ];
    const restore = await fetch(url + buildBookRestoreRoute(restored.book.id), {
      method: 'POST',
    });
    expect(restore.status).toBe(200);
    const laterEntry = await moveToTrash(later.book);
    const clear = (books: typeof selected) =>
      fetch(url + LIBRARY_API_ROUTES.booksTrash, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ books }),
      });
    expect((await clear([...selected, selected[0]!])).status).toBe(400);
    expect(existsSync(secondDirectory)).toBe(true);

    const db = server.getDatabase()!.db;
    db.exec(`CREATE TEMP TRIGGER fail_trash_purge BEFORE DELETE ON books
      WHEN OLD.id = '${second.book.id}' BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
    const partial = await clear(selected);
    expect(partial.status).toBe(200);
    expect(await partial.json()).toEqual({
      purgedBookIds: [third.book.id],
      purgedCount: 1,
      failedBookIds: [second.book.id],
      skippedBookIds: [restored.book.id],
      verifiedZeroResidue: false,
    });
    const remaining = (await (
      await fetch(url + LIBRARY_API_ROUTES.booksTrash)
    ).json()) as BooksListResponse;
    expect(remaining.books.map(({ id }) => id)).toEqual([
      later.book.id,
      second.book.id,
    ]);
    expect((await fetch(url + buildBookRoute(restored.book.id))).status).toBe(
      200,
    );

    db.exec('DROP TRIGGER fail_trash_purge');
    const retry = await clear([selected[0]!, laterEntry]);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({
      purgedCount: 2,
      verifiedZeroResidue: true,
    });
    expect(existsSync(secondDirectory)).toBe(false);
    const empty = (await (
      await fetch(url + LIBRARY_API_ROUTES.booksTrash)
    ).json()) as BooksListResponse;
    expect(empty.books).toEqual([]);

    const reimported = await upload('first.pdf', firstBytes);
    expect(reimported.deduplicated).toBe(false);
    expect(reimported.restoredFromTrash).toBe(false);
    expect(reimported.book.fileHash).toBe(first.book.fileHash);
    expect(reimported.book.id).not.toBe(first.book.id);
    expect(reimported.job?.id).toBeDefined();
    expect(reimported.job?.id).not.toBe(first.job?.id);
  });

  it('enforces strict PDF-only validation, persists read-only relative-path original.pdf, and deduplicates by SHA-256', async () => {
    const dataDir = makeTempDir('qiandu-lib-upload-');
    const webDistDir = makeTempDir('qiandu-lib-web-');
    const clock = createManualClock('2026-12-14T10:00:00.000Z');

    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    // 1. Reject non-PDF/EPUB extension (.txt) and forged/corrupt .epub archive
    const txtRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({
        bytes: new TextEncoder().encode('plain text not a pdf'),
        filename: 'notes.txt',
        mimeType: 'text/plain',
      }),
    });
    expect(txtRes.status).toBe(400);
    expect(((await txtRes.json()) as ApiErrorBody).error.code).toBe(
      'VALIDATION_ERROR',
    );

    const forgedEpubRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksUpload}`,
      {
        method: 'POST',
        body: makePdfFormData({
          bytes: new TextEncoder().encode('PK\x03\x04fake-epub-zip'),
          filename: 'book.epub',
          mimeType: 'application/epub+zip',
        }),
      },
    );
    expect(forgedEpubRes.status).toBe(400);
    expect(((await forgedEpubRes.json()) as ApiErrorBody).error.code).toBe(
      'VALIDATION_ERROR',
    );

    // 2. Reject spoofed .pdf missing %PDF- magic header bytes
    const spoofedRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({
        bytes: new TextEncoder().encode('NOT_A_PDF_MAGIC_HEADER'),
        filename: 'spoofed.pdf',
        mimeType: 'application/pdf',
      }),
    });
    expect(spoofedRes.status).toBe(400);
    expect(((await spoofedRes.json()) as ApiErrorBody).error.code).toBe(
      'VALIDATION_ERROR',
    );

    // 3. Upload a real valid PDF
    const pdfBytes = buildValidPdfFixture({
      pages: [
        {
          lines: [{ text: 'Thinking in Systems Page 1', y: 720, fontSize: 12 }],
        },
      ],
    });
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({
        bytes: pdfBytes,
        filename: 'thinking-in-systems.pdf',
        title: '系统之美',
        readingMode: 'cognitive',
        allowOutboundContent: true,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    expect(uploaded.deduplicated).toBe(false);
    expect(uploaded.restoredFromTrash).toBe(false);
    expect(uploaded.book.title).toBe('系统之美');
    expect(uploaded.book.readingMode).toBe('cognitive');
    expect(uploaded.book.allowOutboundContent).toBe(true);
    expect(uploaded.book.originalPdfPath).toBe(
      `books/${uploaded.book.id}/original.pdf`,
    );
    expect(isAbsolute(uploaded.book.originalPdfPath)).toBe(false);

    // Verify original.pdf on disk matches exact bytes and is chmod 0o444 read-only on POSIX.
    const storedPdfAbs = join(dataDir, uploaded.book.originalPdfPath);
    expect(existsSync(storedPdfAbs)).toBe(true);
    expect(
      Buffer.compare(readFileSync(storedPdfAbs), Buffer.from(pdfBytes)),
    ).toBe(0);
    if (process.platform !== 'win32') {
      expect(statSync(storedPdfAbs).mode & 0o777).toBe(0o444);
    }

    // Verify SQLite stores ONLY relative path (no host absolute path).
    const dbRow = server
      .getDatabase()!
      .db.prepare('SELECT original_pdf_path FROM books WHERE id = ?')
      .get(uploaded.book.id) as { original_pdf_path: string };
    expect(dbRow.original_pdf_path).toBe(
      `books/${uploaded.book.id}/original.pdf`,
    );

    // 4. Re-uploading identical bytes (even under a different filename) deduplicates cleanly.
    const dupRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({
        bytes: pdfBytes,
        filename: 'copy-of-systems.pdf',
        title: 'Duplicate Attempt',
      }),
    });
    expect(dupRes.status).toBe(200);
    const dup = (await dupRes.json()) as UploadBookResponse;
    expect(dup.deduplicated).toBe(true);
    expect(dup.restoredFromTrash).toBe(false);
    expect(dup.message).toBe('这本书已在书库');
    expect(dup.book.id).toBe(uploaded.book.id);

    // Only one book exists in library.
    const listRes = await fetch(`${url}${LIBRARY_API_ROUTES.books}`);
    const list = (await listRes.json()) as BooksListResponse;
    expect(list.books).toHaveLength(1);
  });

  it('supports PATCH metadata updates and returns reason=book_not_authorized from /v1/capabilities?bookId=<id>', async () => {
    const clock = createManualClock('2026-12-14T11:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-lib-caps-'),
      webDistDir: makeTempDir('qiandu-lib-caps-web-'),
      authMode: 'none',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      pages: [{ lines: [{ text: 'Reflective memoir page', y: 700 }] }],
    });
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({
        bytes: pdfBytes,
        filename: 'memoir.pdf',
        readingMode: 'reflective',
        allowOutboundContent: true,
      }),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;

    // With allowOutboundContent=true (default), reason is provider_not_configured (not book_not_authorized).
    const allowedCaps = (await (
      await fetch(
        `${url}${API_ROUTES.capabilities}?bookId=${encodeURIComponent(bookId)}`,
      )
    ).json()) as CapabilitiesResponse;
    expect(allowedCaps.features.prep).toEqual({
      available: false,
      reason: 'provider_not_configured',
    });

    // Update book metadata: disable outbound content, set subGenre and readingGoal.
    clock.advanceBy(1000);
    const patchRes = await fetch(`${url}${buildBookRoute(bookId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        readingMode: 'reflective',
        allowOutboundContent: false,
        subGenre: 'memoir',
        readingGoal: '体会作者记忆中的细节与情绪流动',
      }),
    });
    expect(patchRes.status).toBe(200);
    const updated = (await patchRes.json()) as { book: BookSummary };
    expect(updated.book.allowOutboundContent).toBe(false);
    expect(updated.book.subGenre).toBe('memoir');
    expect(updated.book.readingGoal).toBe('体会作者记忆中的细节与情绪流动');

    // Now GET /v1/capabilities?bookId=<id> MUST report reason='book_not_authorized' for all outbound AI features!
    const blockedCaps = (await (
      await fetch(
        `${url}${API_ROUTES.capabilities}?bookId=${encodeURIComponent(bookId)}`,
      )
    ).json()) as CapabilitiesResponse;
    expect(blockedCaps.aiEnabled).toBe(true);
    expect(blockedCaps.features.ocr).toEqual({
      available: false,
      reason: 'book_not_authorized',
    });
    expect(blockedCaps.features.prep).toEqual({
      available: false,
      reason: 'book_not_authorized',
    });
    expect(blockedCaps.features.checkpoint).toEqual({
      available: false,
      reason: 'book_not_authorized',
    });
    expect(blockedCaps.features.annotateClassify).toEqual({
      available: false,
      reason: 'feature_disabled',
    });
    expect(blockedCaps.features.review).toEqual({
      available: false,
      reason: 'book_not_authorized',
    });
    expect(blockedCaps.features.freeChat.reason).toBe(
      'provider_not_configured',
    );
    expect(blockedCaps.features.freeChat.sub.webSearch.reason).toBe(
      'provider_not_configured',
    );

    // Global capabilities without bookId remain unaffected.
    const globalCaps = (await (
      await fetch(`${url}${API_ROUTES.capabilities}`)
    ).json()) as CapabilitiesResponse;
    expect(globalCaps.features.prep.reason).toBe('provider_not_configured');
  });

  it('supports 7-day soft-delete undo window (including dedup restore) and deterministic zero-residue hard purge via ManualClock', async () => {
    const dataDir = makeTempDir('qiandu-lib-purge-');
    const clock = createManualClock('2026-12-14T12:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: makeTempDir('qiandu-lib-purge-web-'),
      authMode: 'none',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      pages: [{ lines: [{ text: 'Purgeable PDF content', y: 700 }] }],
    });
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({
        bytes: pdfBytes,
        filename: 'purge-me.pdf',
      }),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;

    // Seed a derived file under dataDir/derived/<bookId>/ to verify hard purge clears both zones.
    const derivedDir = join(dataDir, 'derived', bookId);
    mkdirSync(derivedDir, { recursive: true });
    writeFileSync(join(derivedDir, 'preview.json'), '{"ok":true}');

    // 1. Soft-delete the book.
    const deleteRes = await fetch(`${url}${buildBookRoute(bookId)}`, {
      method: 'DELETE',
    });
    expect(deleteRes.status).toBe(200);
    const deleted = (await deleteRes.json()) as SoftDeleteBookResponse;
    expect(deleted.deletedAt).toBe('2026-12-14T12:00:00.000Z');
    expect(deleted.purgeAfter).toBe('2026-12-21T12:00:00.000Z');

    // Hidden from active bookshelf, exposed in trash & includeDeleted=true.
    const activeBooks = (await (
      await fetch(`${url}${LIBRARY_API_ROUTES.books}`)
    ).json()) as BooksListResponse;
    expect(activeBooks.books).toEqual([]);

    const trashBooks = (await (
      await fetch(`${url}${LIBRARY_API_ROUTES.booksTrash}`)
    ).json()) as BooksListResponse;
    expect(trashBooks.books.map((b) => b.id)).toEqual([bookId]);

    const allBooks = (await (
      await fetch(`${url}${LIBRARY_API_ROUTES.books}?includeDeleted=true`)
    ).json()) as BooksListResponse;
    expect(allBooks.books.map((b) => b.id)).toEqual([bookId]);

    // 2. Re-uploading the same PDF while in the 7-day undo window restores cleanly instead of duplicating!
    clock.advanceBy(2 * 24 * 60 * 60 * 1000); // +2 days
    const reuploadRestoreRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksUpload}`,
      {
        method: 'POST',
        body: makePdfFormData({
          bytes: pdfBytes,
          filename: 'purge-me-again.pdf',
        }),
      },
    );
    expect(reuploadRestoreRes.status).toBe(200);
    const reuploadRestored =
      (await reuploadRestoreRes.json()) as UploadBookResponse;
    expect(reuploadRestored.deduplicated).toBe(true);
    expect(reuploadRestored.restoredFromTrash).toBe(true);
    expect(reuploadRestored.book.id).toBe(bookId);
    expect(reuploadRestored.book.deletedAt).toBeNull();

    // 3. Soft-delete again, test explicit POST /restore within window, then delete again and advance full 7 days.
    const deleteAgainRes = await fetch(`${url}${buildBookRoute(bookId)}`, {
      method: 'DELETE',
    });
    expect(deleteAgainRes.status).toBe(200);

    clock.advanceBy(SOFT_DELETE_RETENTION_MS - 1000); // 6d 23h 59m 59s -> still restorable!
    const restoreRes = await fetch(`${url}${buildBookRestoreRoute(bookId)}`, {
      method: 'POST',
    });
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()) as RestoreBookResponse;
    expect(restored.book.id).toBe(bookId);
    expect(restored.book.deletedAt).toBeNull();

    // 4. Final soft-delete, advance by full 7 days -> restore rejected & hard purge leaves ZERO residue!
    const finalDeleteRes = await fetch(`${url}${buildBookRoute(bookId)}`, {
      method: 'DELETE',
    });
    expect(finalDeleteRes.status).toBe(200);

    clock.advanceBy(SOFT_DELETE_RETENTION_MS);

    // Restore after 7-day expiry must fail cleanly.
    const expiredRestoreRes = await fetch(
      `${url}${buildBookRestoreRoute(bookId)}`,
      { method: 'POST' },
    );
    expect(expiredRestoreRes.status).toBe(410);

    // Run hard purge via API.
    const purgeRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksPurgeExpired}`,
      {
        method: 'POST',
      },
    );
    expect(purgeRes.status).toBe(200);
    const purgeBody = (await purgeRes.json()) as PurgeExpiredBooksResponse;
    expect(purgeBody).toEqual({
      purgedBookIds: [bookId],
      purgedCount: 1,
      verifiedZeroResidue: true,
    });

    // Independent zero-residue verification on filesystem and SQLite!
    expect(existsSync(join(dataDir, 'books', bookId))).toBe(false);
    expect(existsSync(join(dataDir, 'derived', bookId))).toBe(false);

    const db = server.getDatabase()!.db;
    for (const table of [
      'books',
      'book_pages',
      'book_chapters',
      'async_jobs',
      'parse_checkpoints',
    ]) {
      const col = table === 'books' ? 'id' : 'book_id';
      const countRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${col} = ?`)
        .get(bookId) as { cnt: number };
      expect(countRow.cnt).toBe(0);
    }

    // 5. After hard purge, re-uploading the same PDF registers a brand-new book cleanly!
    const freshAfterPurgeRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksUpload}`,
      {
        method: 'POST',
        body: makePdfFormData({
          bytes: pdfBytes,
          filename: 'reimported-after-purge.pdf',
        }),
      },
    );
    expect(freshAfterPurgeRes.status).toBe(201);
    const freshAfterPurge =
      (await freshAfterPurgeRes.json()) as UploadBookResponse;
    expect(freshAfterPurge.deduplicated).toBe(false);
    expect(freshAfterPurge.book.id).not.toBe(bookId);
  });

  it('rejects oversized Content-Length uploads upfront with 413 and Connection: close without buffering, and validates readingMode/subGenre/layer params', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-lib-limits-'),
      webDistDir: makeTempDir('qiandu-lib-limits-web-'),
      authMode: 'none',
      maxUploadBytes: 4096,
      clock: createManualClock('2026-12-14T19:00:00.000Z'),
    });
    runningServers.push(server);
    const { url, port } = await server.start();

    // 1. Oversized declared Content-Length (e.g. 400 MiB) is rejected immediately with 413 + Connection: close.
    const oversizedResult = await new Promise<{
      readonly statusCode: number;
      readonly connection: string | undefined;
      readonly body: ApiErrorBody;
    }>((resolveReq, rejectReq) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path: LIBRARY_API_ROUTES.booksUpload,
          method: 'POST',
          headers: {
            'content-type': 'application/pdf',
            'content-length': String(400 * 1024 * 1024),
          },
        },
        (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            raw += chunk;
          });
          res.on('end', () => {
            resolveReq({
              statusCode: res.statusCode ?? 0,
              connection: res.headers.connection,
              body: JSON.parse(raw) as ApiErrorBody,
            });
          });
        },
      );
      req.on('error', (err) => {
        // Ignore EPIPE/ECONNRESET after server destroys socket post-413.
        if (
          (err as NodeJS.ErrnoException).code === 'ECONNRESET' ||
          (err as NodeJS.ErrnoException).code === 'EPIPE'
        ) {
          return;
        }
        rejectReq(err);
      });
      // Send only a tiny prefix — server MUST reject upfront without waiting for 400 MiB.
      req.write('%PDF-1.4\n');
    });

    expect(oversizedResult.statusCode).toBe(413);
    expect(oversizedResult.connection?.toLowerCase()).toBe('close');
    expect(oversizedResult.body.error.code).toBe('VALIDATION_ERROR');

    // 2. Invalid readingMode / subGenre / layer query/body params are rejected with 400 VALIDATION_ERROR.
    const pdfBytes = buildValidPdfFixture({
      pages: [{ lines: [{ text: 'Param validation page', y: 720 }] }],
    });
    const badModeRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({
        bytes: pdfBytes,
        filename: 'bad-mode.pdf',
        readingMode: 'invalid_mode',
      }),
    });
    expect(badModeRes.status).toBe(400);
    expect(((await badModeRes.json()) as ApiErrorBody).error.code).toBe(
      'VALIDATION_ERROR',
    );

    const badSubGenreRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksUpload}`,
      {
        method: 'POST',
        body: makePdfFormData({
          bytes: pdfBytes,
          filename: 'bad-subgenre.pdf',
          subGenre: 'sci_fi',
        }),
      },
    );
    expect(badSubGenreRes.status).toBe(400);

    // Upload valid book, then verify invalid ?layer= query param is rejected.
    const okUpload = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({ bytes: pdfBytes, filename: 'valid.pdf' }),
    });
    expect(okUpload.status).toBe(201);
    const uploaded = (await okUpload.json()) as UploadBookResponse;

    const badLayerRes = await fetch(
      `${url}${buildBookRoute(uploaded.book.id)}/pages?layer=bogus_layer`,
    );
    expect(badLayerRes.status).toBe(400);
    expect(((await badLayerRes.json()) as ApiErrorBody).error.code).toBe(
      'VALIDATION_ERROR',
    );

    // Valid layer succeeds.
    const okLayerRes = await fetch(
      `${url}${buildBookPagesRoute(uploaded.book.id, 'native')}`,
    );
    expect(okLayerRes.status).toBe(200);
  });

  it('never silently overrides allowOutboundContent: false or readingMode when re-uploading a soft-deleted PDF', async () => {
    const clock = createManualClock('2026-12-14T19:15:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-lib-trash-privacy-'),
      webDistDir: makeTempDir('qiandu-lib-trash-privacy-web-'),
      authMode: 'none',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      pages: [{ lines: [{ text: 'Private memoir page', y: 720 }] }],
    });

    // 1. Originally uploaded with allowOutboundContent=true and cognitive mode.
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({
        bytes: pdfBytes,
        filename: 'private-book.pdf',
        readingMode: 'cognitive',
        allowOutboundContent: true,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;
    expect(uploaded.book.allowOutboundContent).toBe(true);

    // 2. Soft-delete the book (within 7-day trash window).
    const delRes = await fetch(`${url}${buildBookRoute(bookId)}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);

    // 3. Re-upload the SAME PDF while explicitly opting OUT of outbound content (allowOutboundContent=false) and switching to reflective mode!
    clock.advanceBy(60_000);
    const reuploadOptOutRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksUpload}`,
      {
        method: 'POST',
        body: makePdfFormData({
          bytes: pdfBytes,
          filename: 'private-book.pdf',
          readingMode: 'reflective',
          allowOutboundContent: false,
        }),
      },
    );
    expect(reuploadOptOutRes.status).toBe(200);
    const restoredOptOut =
      (await reuploadOptOutRes.json()) as UploadBookResponse;
    expect(restoredOptOut.deduplicated).toBe(true);
    expect(restoredOptOut.restoredFromTrash).toBe(true);
    expect(restoredOptOut.book.id).toBe(bookId);
    expect(restoredOptOut.book.allowOutboundContent).toBe(false);
    expect(restoredOptOut.book.readingMode).toBe('reflective');

    // Capabilities MUST report book_not_authorized!
    const caps = (await (
      await fetch(
        `${url}${API_ROUTES.capabilities}?bookId=${encodeURIComponent(bookId)}`,
      )
    ).json()) as CapabilitiesResponse;
    expect(caps.features.prep).toEqual({
      available: false,
      reason: 'book_not_authorized',
    });

    // 4. Soft-delete again and re-upload WITHOUT specifying allowOutboundContent -> must NOT silently re-enable outbound!
    await fetch(`${url}${buildBookRoute(bookId)}`, { method: 'DELETE' });
    clock.advanceBy(60_000);
    const reuploadOmittedRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksUpload}`,
      {
        method: 'POST',
        body: makePdfFormData({
          bytes: pdfBytes,
          filename: 'private-book.pdf',
        }),
      },
    );
    expect(reuploadOmittedRes.status).toBe(200);
    const restoredOmitted =
      (await reuploadOmittedRes.json()) as UploadBookResponse;
    expect(restoredOmitted.book.allowOutboundContent).toBe(false);
    expect(restoredOmitted.book.readingMode).toBe('reflective');
  });

  it('filters expired books from trash views, sweeps periodically via unref timer, unlocks read-only subdirs without following symlinks, and retains DB row if disk cleanup fails', async () => {
    const dataDir = makeTempDir('qiandu-lib-sweep-');
    const clock = createManualClock('2026-12-14T20:00:00.000Z');

    // 1. listTrashBooks filters already-expired entries; periodic sweep timer purges expired books automatically.
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: makeTempDir('qiandu-lib-sweep-web-'),
      authMode: 'none',
      clock,
      purgeSweepIntervalMs: 0, // disabled first to test listTrashBooks filtering before purge
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      pages: [{ lines: [{ text: 'Expiring trash book', y: 720 }] }],
    });
    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({ bytes: pdfBytes, filename: 'expiring.pdf' }),
    });
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    const bookId = uploaded.book.id;

    // Add a read-only 0o500 subdirectory + 0o444 file AND a symlink pointing to an external 0o444 file!
    const externalDir = makeTempDir('qiandu-lib-symlink-target-');
    const externalFile = join(externalDir, 'external-readonly.txt');
    writeFileSync(externalFile, 'do-not-chmod-me');
    if (process.platform !== 'win32') {
      chmodSync(externalFile, 0o444);
    }

    const lockedSubdir = join(dataDir, 'derived', bookId, 'locked-sub');
    mkdirSync(lockedSubdir, { recursive: true });
    const nestedFile = join(lockedSubdir, 'nested.txt');
    writeFileSync(nestedFile, 'locked content');
    if (process.platform !== 'win32') {
      symlinkSync(externalFile, join(dataDir, 'derived', bookId, 'ext-link'));
      chmodSync(nestedFile, 0o444);
      // Lock directory to 0o000 so readdirSync would fail unless chmodSync(0o700) happens FIRST!
      chmodSync(lockedSubdir, 0o000);
    }

    await fetch(`${url}${buildBookRoute(bookId)}`, { method: 'DELETE' });

    // Within window: visible in trash.
    const trashBefore = (await (
      await fetch(`${url}${LIBRARY_API_ROUTES.booksTrash}`)
    ).json()) as BooksListResponse;
    expect(trashBefore.books.map((b) => b.id)).toEqual([bookId]);

    // Advance past 7-day retention: expired book MUST NOT appear in GET /v1/books/trash!
    clock.advanceBy(SOFT_DELETE_RETENTION_MS);
    const trashAfterExpiry = (await (
      await fetch(`${url}${LIBRARY_API_ROUTES.booksTrash}`)
    ).json()) as BooksListResponse;
    expect(trashAfterExpiry.books).toEqual([]);

    // Hard purge cleans up the 0o000 subdir + 0o444 files without failing AND without altering external symlink target permissions!
    const purgeRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksPurgeExpired}`,
      {
        method: 'POST',
      },
    );
    expect(purgeRes.status).toBe(200);
    expect(existsSync(join(dataDir, 'books', bookId))).toBe(false);
    expect(existsSync(join(dataDir, 'derived', bookId))).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(externalFile).mode & 0o777).toBe(0o444);
      chmodSync(externalFile, 0o600);
    }

    // 2. Periodic sweep timer in server.ts automatically purges expired books and stops cleanly on stop().
    const sweepClock = createManualClock('2026-12-14T20:30:00.000Z');
    const sweepDataDir = makeTempDir('qiandu-lib-autosweep-');
    const sweepServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: sweepDataDir,
      webDistDir: makeTempDir('qiandu-lib-autosweep-web-'),
      authMode: 'none',
      clock: sweepClock,
      purgeSweepIntervalMs: 20,
    });
    runningServers.push(sweepServer);
    const { url: sweepUrl } = await sweepServer.start();

    const sweepUpload = (await (
      await fetch(`${sweepUrl}${LIBRARY_API_ROUTES.booksUpload}`, {
        method: 'POST',
        body: makePdfFormData({ bytes: pdfBytes, filename: 'auto-sweep.pdf' }),
      })
    ).json()) as UploadBookResponse;
    await fetch(`${sweepUrl}${buildBookRoute(sweepUpload.book.id)}`, {
      method: 'DELETE',
    });
    sweepClock.advanceBy(SOFT_DELETE_RETENTION_MS);

    // Wait briefly for the periodic timer to sweep the expired book.
    const deadline = Date.now() + 2000;
    while (
      existsSync(join(sweepDataDir, 'books', sweepUpload.book.id)) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(existsSync(join(sweepDataDir, 'books', sweepUpload.book.id))).toBe(
      false,
    );

    // 3. hardPurgeBookById surfaces disk cleanup error and preserves DB record for retry instead of leaving silent orphans.
    const atomicClock = createManualClock('2026-12-14T21:00:00.000Z');
    const atomicDir = initializeDataDir(
      makeTempDir('qiandu-lib-atomic-purge-'),
    );
    const atomicDb = openDatabase({ dataDir: atomicDir, clock: atomicClock });
    try {
      let failCleanup = true;
      const service = createBookService({
        db: atomicDb.db,
        dataDir: atomicDir,
        clock: atomicClock,
        removeDirectory(dirPath) {
          if (failCleanup && dirPath.includes('/books/')) {
            throw new Error('simulated EBUSY disk cleanup failure');
          }
          rmSync(dirPath, { recursive: true, force: true });
        },
      });
      const { result: created } = service.uploadBook({
        bytes: pdfBytes,
        filename: 'atomic-purge.pdf',
      });
      service.softDeleteBook(created.book.id);
      atomicClock.advanceBy(SOFT_DELETE_RETENTION_MS);

      expect(() => service.purgeExpiredBooks()).toThrow(/EBUSY/);

      // DB row MUST still exist so next retry can clean up disk & DB cleanly!
      const remaining = atomicDb.db
        .prepare('SELECT id FROM books WHERE id = ?')
        .get(created.book.id);
      expect(remaining).toBeDefined();

      // Once disk error clears, retry purges cleanly with zero residue!
      failCleanup = false;
      const retryPurge = service.purgeExpiredBooks();
      expect(retryPurge.purgedBookIds).toEqual([created.book.id]);
      expect(retryPurge.verifiedZeroResidue).toBe(true);
    } finally {
      atomicDb.close();
    }
  });

  it('exposes cognitiveArchetype and archetypeConfirmed on GET/PATCH /v1/books/:id with strict validation', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-lib-archetype-'),
      webDistDir: makeTempDir('qiandu-lib-archetype-web-'),
      authMode: 'none',
    });
    runningServers.push(server);
    const { url } = await server.start();
    const pdfBytes = buildValidPdfFixture({
      pages: [
        { lines: [{ text: 'Distributed architecture chapter one.', y: 700 }] },
      ],
    });

    const cogUpload = (await (
      await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
        method: 'POST',
        body: makePdfFormData({
          bytes: pdfBytes,
          filename: 'cog-archetype.pdf',
          readingMode: 'cognitive',
        }),
      })
    ).json()) as UploadBookResponse;

    const initialDetail = (await (
      await fetch(`${url}${buildBookRoute(cogUpload.book.id)}`)
    ).json()) as BookDetailResponse;
    expect(initialDetail.book.cognitiveArchetype).toBe('general');
    expect(initialDetail.book.archetypeConfirmed).toBe(false);

    const patchRes = await fetch(`${url}${buildBookRoute(cogUpload.book.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cognitiveArchetype: 'methodology' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      book: BookDetailResponse['book'];
    };
    expect(patched.book.cognitiveArchetype).toBe('methodology');
    expect(patched.book.archetypeConfirmed).toBe(true);

    // Explicitly choosing 'general' also marks archetypeConfirmed = true.
    const generalRes = await fetch(
      `${url}${buildBookRoute(cogUpload.book.id)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cognitiveArchetype: 'general' }),
      },
    );
    expect(generalRes.status).toBe(200);
    const generalBody = (await generalRes.json()) as {
      book: BookDetailResponse['book'];
    };
    expect(generalBody.book.cognitiveArchetype).toBe('general');
    expect(generalBody.book.archetypeConfirmed).toBe(true);

    // Invalid enum rejected with 400.
    const invalidRes = await fetch(
      `${url}${buildBookRoute(cogUpload.book.id)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cognitiveArchetype: 'poetry' }),
      },
    );
    expect(invalidRes.status).toBe(400);

    // Reflective book rejects cognitiveArchetype with 400.
    const refUpload = (await (
      await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
        method: 'POST',
        body: makePdfFormData({
          bytes: buildValidPdfFixture({
            pages: [{ lines: [{ text: 'Reflective essays.', y: 700 }] }],
          }),
          filename: 'ref-archetype.pdf',
          readingMode: 'reflective',
        }),
      })
    ).json()) as UploadBookResponse;
    const refPatch = await fetch(`${url}${buildBookRoute(refUpload.book.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cognitiveArchetype: 'system_tech' }),
    });
    expect(refPatch.status).toBe(400);
  });

  it('persists validated pageOffset on PATCH /v1/books/:id and recomputes crop margins via POST', async () => {
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: makeTempDir('qiandu-lib-crop-'),
      webDistDir: makeTempDir('qiandu-lib-crop-web-'),
      authMode: 'none',
    });
    runningServers.push(server);
    const { url } = await server.start();
    const upload = (await (
      await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
        method: 'POST',
        body: makePdfFormData({
          bytes: buildValidPdfFixture({
            pages: [
              { lines: [{ text: 'Cover page title', y: 700 }] },
              {
                lines: [
                  { text: 'Body paragraph on page two.', y: 650 },
                  { text: 'Second body line on page two.', y: 620 },
                ],
              },
              {
                lines: [
                  { text: 'Body paragraph on page three.', y: 650 },
                  { text: 'Second body line on page three.', y: 620 },
                ],
              },
            ],
          }),
          filename: 'offset-and-crop.pdf',
          readingMode: 'cognitive',
        }),
      })
    ).json()) as UploadBookResponse;

    expect(upload.book.pageOffset).toBeNull();
    // Wait for initial parse job to reach terminal state
    for (let i = 0; i < 60; i += 1) {
      const jobRes = await fetch(`${url}/v1/jobs/${upload.job!.id}`);
      const jobPayload = (await jobRes.json()) as {
        readonly job: { readonly status: string };
      };
      if (
        jobPayload.job.status === 'succeeded' ||
        jobPayload.job.status === 'failed'
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    const patchRes = await fetch(`${url}${buildBookRoute(upload.book.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pageOffset: 16 }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      readonly book: { readonly pageOffset: number | null };
    };
    expect(patched.book.pageOffset).toBe(16);

    const detailRes = await fetch(`${url}${buildBookRoute(upload.book.id)}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as BookDetailResponse;
    expect(detail.book.pageOffset).toBe(16);
    expect(detail.book.cropMargins?.schemaVer).toBe(1);
    expect(detail.book.cropMargins?.exemptedPages).toContain(1);

    for (const badOffset of [-501, 5001, 1.5, '16', true]) {
      const badRes = await fetch(`${url}${buildBookRoute(upload.book.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pageOffset: badOffset }),
      });
      expect(badRes.status).toBe(400);
    }

    const clearRes = await fetch(`${url}${buildBookRoute(upload.book.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pageOffset: null }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as {
      readonly book: { readonly pageOffset: number | null };
    };
    expect(cleared.book.pageOffset).toBeNull();

    const recomputeRes = await fetch(
      `${url}${buildBookRoute(upload.book.id)}/crop-margins/recompute`,
      { method: 'POST' },
    );
    expect(recomputeRes.status).toBe(200);
    const recomputed = (await recomputeRes.json()) as {
      readonly bookId: string;
      readonly cropMargins: {
        readonly schemaVer: number;
        readonly exemptedPages: readonly number[];
        readonly odd: {
          readonly top: number;
          readonly right: number;
          readonly bottom: number;
          readonly left: number;
        };
      };
    };
    expect(recomputed.bookId).toBe(upload.book.id);
    expect(recomputed.cropMargins.schemaVer).toBe(1);
    expect(recomputed.cropMargins.exemptedPages).toContain(1);
    expect(recomputed.cropMargins.odd.top).toBeGreaterThanOrEqual(0);
    expect(recomputed.cropMargins.odd.top).toBeLessThanOrEqual(0.35);

    const afterRecompute = (await (
      await fetch(`${url}${buildBookRoute(upload.book.id)}`)
    ).json()) as BookDetailResponse;
    expect(afterRecompute.book.cropMargins).toEqual(recomputed.cropMargins);
  });

  it('lazily backfills legacy PDF page-blocks, enforces window limits, and persists preferredRenderMode', async () => {
    const dataDir = makeTempDir('qiandu-library-reflow-');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: makeTempDir('qiandu-library-reflow-web-'),
      authMode: 'none',
      clock: createManualClock('2026-12-27T10:00:00.000Z'),
    });
    runningServers.push(server);
    const { url } = await server.start();

    const pdfBytes = buildValidPdfFixture({
      title: 'Reflow Legacy Book',
      pages: [
        { lines: [{ text: 'First page intro sentence ends here.', y: 720 }] },
        { lines: [{ text: 'Second page continues thought', y: 720 }] },
        { lines: [{ text: 'without break until third page.', y: 720 }] },
      ],
    });
    const uploadRes = await fetch(url + LIBRARY_API_ROUTES.booksUpload, {
      method: 'POST',
      body: makePdfFormData({ bytes: pdfBytes, filename: 'reflow.pdf' }),
    });
    expect(uploadRes.status).toBe(201);
    const upload = (await uploadRes.json()) as UploadBookResponse;

    // Wait for parse completion
    let status = upload.job?.status ?? 'queued';
    for (
      let i = 0;
      i < 60 && status !== 'succeeded' && status !== 'failed';
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const detail = (await (
        await fetch(`${url}${buildBookRoute(upload.book.id)}`)
      ).json()) as BookDetailResponse;
      status = detail.latestJob?.status ?? status;
    }
    expect(status).toBe('succeeded');

    // Simulate legacy already-imported PDF by wiping cached book_page_blocks
    const dbHandle = openDatabase({
      dataDir: initializeDataDir(dataDir),
      clock: createManualClock('2026-12-27T10:00:00.000Z'),
    });
    const beforeTexts = (
      dbHandle.db
        .prepare(
          'SELECT physical_page, canonical_text FROM book_pages WHERE book_id = ? ORDER BY physical_page ASC',
        )
        .all(upload.book.id) as Array<{
        physical_page: number;
        canonical_text: string;
      }>
    ).map((r) => r.canonical_text);
    dbHandle.db
      .prepare('DELETE FROM book_page_blocks WHERE book_id = ?')
      .run(upload.book.id);
    dbHandle.close();

    // Window validation: from > to and span > 20 must return 400
    for (const badQuery of [
      '?from=5&to=3',
      '?from=1&to=21',
      '?from=0&to=2',
      '?from=abc&to=2',
      '?from=1&to=2&layer=bogus',
      '',
    ]) {
      const badRes = await fetch(
        `${url}${buildBookRoute(upload.book.id)}/page-blocks${badQuery}`,
      );
      expect(badRes.status, `expected 400 for query "${badQuery}"`).toBe(400);
    }

    // Valid lazy backfill window request
    const blocksRes = await fetch(
      `${url}${buildBookPageBlocksRoute(upload.book.id, { from: 1, to: 3, layer: 'auto' })}`,
    );
    expect(blocksRes.status).toBe(200);
    const payload = (await blocksRes.json()) as GetBookPageBlocksResponse;
    expect(payload.bookId).toBe(upload.book.id);
    expect(payload.totalPages).toBe(3);
    expect(payload.fromPage).toBe(1);
    expect(payload.toPage).toBe(3);
    expect(payload.pages).toHaveLength(3);
    expect(payload.pages[1]!.hasStitchedNextPrefix).toBe(true);
    expect(payload.pages[2]!.skippedHeadEndOffset).toBeGreaterThan(0);
    expect(payload.pages[2]!.blocks).toEqual([]);

    // Confirm canonical_text remained 100% untouched byte-for-byte
    const afterDb = openDatabase({
      dataDir: initializeDataDir(dataDir),
      clock: createManualClock('2026-12-27T10:00:00.000Z'),
    });
    const afterTexts = (
      afterDb.db
        .prepare(
          'SELECT physical_page, canonical_text FROM book_pages WHERE book_id = ? ORDER BY physical_page ASC',
        )
        .all(upload.book.id) as Array<{
        physical_page: number;
        canonical_text: string;
      }>
    ).map((r) => r.canonical_text);
    const persistedBlockCount = (
      afterDb.db
        .prepare(
          'SELECT COUNT(*) AS count FROM book_page_blocks WHERE book_id = ?',
        )
        .get(upload.book.id) as { count: number }
    ).count;
    afterDb.close();
    expect(afterTexts).toEqual(beforeTexts);
    expect(persistedBlockCount).toBe(3);

    // PATCH preferredRenderMode validation & persistence
    const badModeRes = await fetch(`${url}${buildBookRoute(upload.book.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferredRenderMode: 'invalid' }),
    });
    expect(badModeRes.status).toBe(400);

    const patchRes = await fetch(`${url}${buildBookRoute(upload.book.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferredRenderMode: 'reflow' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { readonly book: BookSummary };
    expect(patched.book.preferredRenderMode).toBe('reflow');

    const detailAfter = (await (
      await fetch(`${url}${buildBookRoute(upload.book.id)}`)
    ).json()) as BookDetailResponse;
    expect(detailAfter.book.preferredRenderMode).toBe('reflow');
  });

  it('uploads a valid EPUB, parses spines into virtual pages with media assets & FTS index, and hard-purges with zero residue', async () => {
    const TINY_PNG = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const repeatTo = (seed: string, n: number) =>
      seed.repeat(Math.ceil(n / seed.length)).slice(0, n);
    const p600 = repeatTo('系统动力学中的延迟反馈会放大震荡。', 600);
    const epubBytes = writeZipArchive([
      { path: 'mimetype', content: 'application/epub+zip' },
      {
        path: 'META-INF/container.xml',
        content: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
      },
      {
        path: 'OEBPS/content.opf',
        content: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:http-epub-test</dc:identifier>
    <dc:title>EPUB 集成测试书</dc:title>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="sp1" href="text/s1.xhtml" media-type="application/xhtml+xml"/>
    <item id="sp2" href="text/s2.xhtml" media-type="application/xhtml+xml"/>
    <item id="sp3" href="text/s3.xhtml" media-type="application/xhtml+xml"/>
    <item id="img1" href="images/fig.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="sp1"/>
    <itemref idref="sp2"/>
    <itemref idref="sp3"/>
  </spine>
</package>`,
      },
      {
        path: 'OEBPS/nav.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="text/s1.xhtml">第一章 序幕</a></li><li><a href="text/s2.xhtml">第二章 核心</a></li><li><a href="text/s3.xhtml">第三章 结语</a></li></ol></nav></body></html>`,
      },
      {
        path: 'OEBPS/text/s1.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第一章 序幕</h1><p>${repeatTo('短章引子独特锚点词。', 200)}</p></body></html>`,
      },
      {
        path: 'OEBPS/text/s2.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><h1>第二章 核心</h1><p>${p600}<a epub:type="noteref" href="#fn1">[1]</a></p><figure><img src="../images/fig.png" alt="反馈图"/><figcaption>图 1 反馈回路</figcaption></figure><p>${p600}</p><p>${p600}</p><p>${p600}</p><p>${p600}</p><p>${p600}</p><p>${p600}</p><aside id="fn1" epub:type="footnote"><p>页内脚注内容验证。</p></aside></body></html>`,
      },
      {
        path: 'OEBPS/text/s3.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第三章 结语</h1><p>${repeatTo('尾声总结文本。', 600)}</p></body></html>`,
      },
      { path: 'OEBPS/images/fig.png', content: TINY_PNG },
    ]);

    const dataDir = makeTempDir('qiandu-lib-epub-');
    const webDistDir = makeTempDir('qiandu-lib-epub-web-');
    const clock = createManualClock('2026-12-27T10:00:00.000Z');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      clock,
    });
    runningServers.push(server);
    const { url } = await server.start();

    const uploadRes = await fetch(`${url}${LIBRARY_API_ROUTES.booksUpload}`, {
      method: 'POST',
      body: makePdfFormData({
        bytes: epubBytes,
        filename: 'feedback-systems.epub',
        mimeType: 'application/epub+zip',
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as UploadBookResponse;
    expect(uploaded.book.fileFormat).toBe('epub');
    expect(uploaded.book.preferredRenderMode).toBe('reflow');
    expect(uploaded.book.originalPdfPath).toBe(
      `books/${uploaded.book.id}/original.epub`,
    );
    expect(uploaded.job?.jobType).toBe('epub_parse');

    if (process.platform !== 'win32') {
      const diskPath = join(dataDir, uploaded.book.originalPdfPath);
      expect(statSync(diskPath).mode & 0o777).toBe(0o444);
    }

    let detail = (await (
      await fetch(`${url}${buildBookRoute(uploaded.book.id)}`)
    ).json()) as BookDetailResponse;
    for (
      let i = 0;
      i < 60 &&
      detail.book.importStatus !== 'readable' &&
      detail.latestJob?.status !== 'failed';
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      detail = (await (
        await fetch(`${url}${buildBookRoute(uploaded.book.id)}`)
      ).json()) as BookDetailResponse;
    }
    expect(detail.book.importStatus).toBe('readable');
    expect(detail.book.pageCount).toBe(5);
    expect(
      detail.chapters.map((c) => [
        c.title,
        c.startPhysicalPage,
        c.endPhysicalPage,
      ]),
    ).toEqual([
      ['第一章 序幕', 1, 1],
      ['第二章 核心', 2, 4],
      ['第三章 结语', 5, 5],
    ]);

    // Verify page-blocks match native canonical_text slice-for-slice.
    const pagesPayload = (await (
      await fetch(`${url}${buildBookPagesRoute(uploaded.book.id, 'native')}`)
    ).json()) as BookPagesResponse;
    const blocksPayload = (await (
      await fetch(
        `${url}${buildBookPageBlocksRoute(uploaded.book.id, { from: 1, to: 5 })}`,
      )
    ).json()) as GetBookPageBlocksResponse;
    expect(blocksPayload.pages).toHaveLength(5);
    expect(blocksPayload.pages[1]!.hasVisualFigures).toBe(true);
    for (const pageBlocks of blocksPayload.pages) {
      const pageRow = pagesPayload.pages.find(
        (p) => p.physicalPage === pageBlocks.physicalPage,
      )!;
      for (const blk of pageBlocks.blocks) {
        if ('pieces' in blk && 'text' in blk) {
          for (const piece of blk.pieces) {
            expect(blk.text.slice(piece.renderedStart, piece.renderedEnd)).toBe(
              pageRow.canonicalText.slice(
                piece.rawStartOffset,
                piece.rawEndOffset,
              ),
            );
          }
        }
      }
    }

    // Verify media assets list & CSP-protected image binary endpoint.
    const mediaPayload = (await (
      await fetch(`${url}${buildBookMediaAssetsRoute(uploaded.book.id)}`)
    ).json()) as BookMediaAssetsResponse;
    expect(mediaPayload.images).toHaveLength(1);
    expect(mediaPayload.footnotes).toHaveLength(1);
    expect(mediaPayload.footnotes[0]!.footnoteText).toContain(
      '页内脚注内容验证',
    );

    const filteredEmpty = (await (
      await fetch(
        `${url}${buildBookMediaAssetsRoute(uploaded.book.id, { from: 5, to: 5 })}`,
      )
    ).json()) as BookMediaAssetsResponse;
    expect(filteredEmpty.images).toHaveLength(0);
    expect(filteredEmpty.footnotes).toHaveLength(0);

    const imgAsset = mediaPayload.images[0]!;
    const imgRes = await fetch(`${url}${imgAsset.fileUrl}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('content-type')).toBe('image/png');
    expect(imgRes.headers.get('content-security-policy')).toBe(
      "default-src 'none'",
    );
    expect(imgRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await imgRes.arrayBuffer()).equals(TINY_PNG)).toBe(true);

    // Verify FTS chunk indexing ran automatically via onParseFinished.
    const ftsRow = server
      .getDatabase()!
      .db.prepare(
        `SELECT COUNT(*) AS cnt FROM book_chunks_fts WHERE book_id = ?`,
      )
      .get(uploaded.book.id) as { cnt: number };
    expect(ftsRow.cnt).toBeGreaterThan(0);

    // Verify soft delete + 7-day purge cleans derived/epub-assets/<bookId> with zero residue.
    const assetDir = join(dataDir, 'derived', 'epub-assets', uploaded.book.id);
    expect(existsSync(assetDir)).toBe(true);

    const delRes = await fetch(`${url}${buildBookRoute(uploaded.book.id)}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);

    clock.advanceBy(SOFT_DELETE_RETENTION_MS + 1000);
    const purgeRes = await fetch(
      `${url}${LIBRARY_API_ROUTES.booksPurgeExpired}`,
      { method: 'POST' },
    );
    expect(purgeRes.status).toBe(200);
    const purged = (await purgeRes.json()) as PurgeExpiredBooksResponse;
    expect(purged.purgedBookIds).toContain(uploaded.book.id);
    expect(purged.verifiedZeroResidue).toBe(true);
    expect(existsSync(assetDir)).toBe(false);
  });
});
