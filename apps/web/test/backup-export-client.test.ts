import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBookNotesRoute,
  createManualClock,
  type BookExportJsonResponse,
  type NotesListResponse,
} from '@qiandu/shared';
import { createQianduServer } from '../../server/src/http/server.ts';
import {
  createBackupExportClient,
  parseContentDispositionFilename,
} from '../src/lib/backup-export-client.ts';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()!();
  }
});

async function startFixtureServer() {
  const root = mkdtempSync(join(tmpdir(), 'qiandu-web-backup-export-'));
  const clock = createManualClock('2026-12-28T03:00:00.000Z');
  const server = createQianduServer({
    clock,
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: join(root, 'web'),
    purgeSweepIntervalMs: 0,
    acpUsageRefreshIntervalMs: 0,
  });
  cleanup.push(async () => {
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const { url } = await server.start();
  const db = server.getDatabase()!.db;
  const nowIso = clock.toIsoString();
  const bookId = 'book-export-ui-1';
  const chapterId = 'ch-export-ui-1';
  const bookDir = join(root, 'books', bookId);
  mkdirSync(bookDir, { recursive: true });
  writeFileSync(
    join(bookDir, 'original.pdf'),
    Buffer.from('%PDF-1.4\n% export-ui-fixture\n'),
  );

  db.prepare(
    `INSERT INTO books (
       id, file_hash, title, original_filename, file_size_bytes,
       original_pdf_path, file_format, preferred_render_mode,
       reading_mode, allow_outbound_content, page_count, import_status,
       created_at, updated_at
     ) VALUES (?, ?, ?, 'demo.pdf', 1024, ?, 'pdf', 'auto', 'cognitive', 1, 2, 'readable', ?, ?)`,
  ).run(
    bookId,
    'hash-export-ui-1',
    '迁出与热恢复测试书',
    `books/${bookId}/original.pdf`,
    nowIso,
    nowIso,
  );

  db.prepare(
    `INSERT INTO book_chapters (
       id, book_id, chapter_index, title, level, start_physical_page,
       end_physical_page, start_printed_page, end_printed_page,
       source, confidence, section_kind, prep_enabled, created_at
     ) VALUES (?, ?, 0, '第一章', 1, 1, 2, '1', '2', 'outline', 1, 'content', 1, ?)`,
  ).run(chapterId, bookId, nowIso);

  const pageText = '这是用于验证导出与热恢复客户端的真实正文句子。';
  db.prepare(
    `INSERT INTO book_pages (
       book_id, physical_page, layer_type, printed_page, canonical_text,
       paragraphs_json, has_native_text, char_count, extracted_at
     ) VALUES (?, 1, 'native', '1', ?, '[]', 1, ?, ?)`,
  ).run(bookId, pageText, pageText.length, nowIso);

  const initialNoteBody = '备份前保存的原始笔记';
  db.prepare(
    `INSERT INTO notes (
       id, book_id, type, body, category, category_source,
       anchor_kind, physical_page, printed_page, layer_type, start_offset,
       end_offset, quote, context_before, context_after, chapter_id,
       anchor_status, created_at, updated_at
     ) VALUES (?, ?, 'margin', ?, 'thought', 'manual', 'quote', 1, '1', 'native', 8, 16, '导出与热恢复客', '验证', '户端', ?, 'anchored', ?, ?)`,
  ).run(randomUUID(), bookId, initialNoteBody, chapterId, nowIso, nowIso);

  return { url, bookId, chapterId, initialNoteBody };
}

describe('backupExportClient real loopback round-trip', () => {
  it('parses UTF-8 filename* and quoted Content-Disposition headers', () => {
    expect(
      parseContentDispositionFilename(
        `attachment; filename="fallback.zip"; filename*=UTF-8''%E6%BD%9C%E8%AF%BB-%E7%AC%94%E8%AE%B0.zip`,
        'default.zip',
      ),
    ).toBe('潜读-笔记.zip');
    expect(
      parseContentDispositionFilename(
        'attachment; filename="qiandu-backup-2026.zip"',
        'default.zip',
      ),
    ).toBe('qiandu-backup-2026.zip');
    expect(parseContentDispositionFilename(null, 'default.zip')).toBe(
      'default.zip',
    );
  });

  it('downloads real Markdown, JSON, and library ZIP bundles from createQianduServer', async () => {
    const { url, bookId, initialNoteBody } = await startFixtureServer();
    const client = createBackupExportClient({ baseUrl: url });

    const mdZip = await client.downloadBookMarkdown(bookId, 'zip');
    expect(mdZip.bytes.byteLength).toBeGreaterThan(20);
    expect(mdZip.contentType).toContain('application/zip');
    expect(mdZip.bytes[0]).toBe(0x50); // 'P'
    expect(mdZip.bytes[1]).toBe(0x4b); // 'K'

    const mdSingle = await client.downloadBookMarkdown(bookId, 'md');
    expect(mdSingle.contentType).toContain('text/markdown');
    const mdText = new TextDecoder().decode(mdSingle.bytes);
    expect(mdText).toContain('迁出与热恢复测试书');
    expect(mdText).toContain(initialNoteBody);

    const mdAuto = await client.downloadBookMarkdown(bookId);
    expect(mdAuto.contentType).toContain('text/markdown');
    expect(new TextDecoder().decode(mdAuto.bytes)).toContain(initialNoteBody);

    const jsonExport = await client.downloadBookJson(bookId);
    expect(jsonExport.contentType).toContain('application/json');
    const parsedJson = JSON.parse(
      new TextDecoder().decode(jsonExport.bytes),
    ) as BookExportJsonResponse;
    expect(parsedJson.book.id).toBe(bookId);
    expect(parsedJson.notes.some((n) => n.body === initialNoteBody)).toBe(true);

    const libZip = await client.downloadLibraryBundle();
    expect(libZip.bytes.byteLength).toBeGreaterThan(20);
    expect(libZip.contentType).toContain('application/zip');
    expect(libZip.bytes[0]).toBe(0x50);
    expect(libZip.bytes[1]).toBe(0x4b);
  });

  it('creates a backup snapshot, restores it over live HTTP, and removes post-backup notes', async () => {
    const { url, bookId, chapterId, initialNoteBody } =
      await startFixtureServer();
    const client = createBackupExportClient({ baseUrl: url });

    const backup = await client.createBackup({ includeBooks: false });
    expect(backup.bytes.byteLength).toBeGreaterThan(20);
    expect(backup.filename.endsWith('.zip')).toBe(true);
    expect(backup.schemaVersion).toBeGreaterThan(0);

    // Create a temporary note after taking the backup.
    const tempNoteBody = '备份之后新增的临时笔记';
    const createRes = await fetch(`${url}${buildBookNotesRoute(bookId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'margin',
        category: 'thought',
        body: tempNoteBody,
        anchor: {
          kind: 'chapter',
          chapterId,
        },
      }),
    });
    expect(createRes.status).toBe(201);

    const beforeRestoreRes = await fetch(
      `${url}${buildBookNotesRoute(bookId)}`,
    );
    expect(beforeRestoreRes.status).toBe(200);
    const beforeNotes = (await beforeRestoreRes.json()) as NotesListResponse;
    expect(beforeNotes.notes.some((n) => n.body === tempNoteBody)).toBe(true);

    // Hot-restore the earlier backup snapshot.
    const restoreResult = await client.restoreBackup(backup.bytes);
    expect(restoreResult.finalSchemaVersion).toBe(backup.schemaVersion);
    expect(restoreResult.migratedFromOldSchema).toBe(false);

    const status = await client.getRestoreStatus();
    expect(status.isRestoring).toBe(false);
    expect(status.lastResult?.ok).toBe(true);

    // Verify temporary note is gone and original note remains intact.
    const afterRestoreRes = await fetch(`${url}${buildBookNotesRoute(bookId)}`);
    expect(afterRestoreRes.status).toBe(200);
    const afterNotes = (await afterRestoreRes.json()) as NotesListResponse;
    expect(afterNotes.notes.some((n) => n.body === tempNoteBody)).toBe(false);
    expect(afterNotes.notes.some((n) => n.body === initialNoteBody)).toBe(true);
  });
});
