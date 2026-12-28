import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BACKUP_API_ROUTES,
  LIBRARY_API_ROUTES,
  OCR_API_ROUTES,
  MODEL_API_ROUTES,
  RETRIEVAL_API_ROUTES,
  buildBookNotesRoute,
  buildWebSearchProviderRoute,
  createManualClock,
  type BackupManifest,
  type RestoreBackupResponse,
  type RestoreStatusResponse,
} from '@qiandu/shared';
import { decryptAcpEnv } from '../acp/acp-env.ts';
import {
  createBackupRestoreService,
  type BackupRestoreTestHooks,
} from '../backup/backup-restore-service.ts';
import { writeBackupZipFile } from '../backup/backup-zip.ts';
import { openDatabase } from '../db/database.ts';
import { DEFAULT_MIGRATIONS, LATEST_SCHEMA_VERSION } from '../db/migrations.ts';
import { createSecretCipher } from '../secrets/crypto.ts';
import { createSecretRedactor } from '../secrets/redaction.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { openSafeZipBuffer } from '../library/safe-zip-reader.ts';
import { createQianduServer } from './server.ts';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()!();
  }
});

function sha256Hex(buffer: Uint8Array): string {
  return createHash('sha256').update(buffer).digest('hex');
}

async function setupServer(
  initialIso = '2026-12-28T02:00:00.000Z',
  extraOpts?: {
    backupTestHooks?: BackupRestoreTestHooks;
    dataDir?: string;
    masterKey?: string;
  },
) {
  const ownRoot = extraOpts?.dataDir === undefined;
  const root =
    extraOpts?.dataDir ?? mkdtempSync(join(tmpdir(), 'qiandu-backup-test-'));
  const clock = createManualClock(initialIso);
  const server = createQianduServer({
    clock,
    host: '127.0.0.1',
    port: 0,
    authMode: 'none',
    dataDir: root,
    webDistDir: join(root, 'web'),
    purgeSweepIntervalMs: 0,
    acpUsageRefreshIntervalMs: 0,
    backupTestHooks: extraOpts?.backupTestHooks,
    masterKey: extraOpts?.masterKey,
  });
  cleanup.push(async () => {
    await server.stop();
    if (ownRoot) {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const { url } = await server.start();
  const db = server.getDatabase()!.db;

  function seedBookAndNote(opts: {
    bookId: string;
    title: string;
    noteBody: string;
    writeOriginalPdf?: boolean;
    writeDerivedCrop?: boolean;
  }) {
    const nowIso = clock.toIsoString();
    const bookDir = join(root, 'books', opts.bookId);
    mkdirSync(bookDir, { recursive: true });
    if (opts.writeOriginalPdf !== false) {
      writeFileSync(
        join(bookDir, 'original.pdf'),
        Buffer.from(`%PDF-1.4\n% ${opts.bookId}\n`),
      );
    }
    if (opts.writeDerivedCrop) {
      const cropDir = join(root, 'derived', 'crops', opts.bookId);
      mkdirSync(cropDir, { recursive: true });
      writeFileSync(join(cropDir, 'crop-1.png'), Buffer.from('PNG_CROP_DATA'));
    }

    db.prepare(
      `INSERT INTO books (
         id, file_hash, title, original_filename, file_size_bytes,
         original_pdf_path, file_format, preferred_render_mode,
         reading_mode, allow_outbound_content, page_count, import_status,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'book.pdf', 1024, ?, 'pdf', 'auto', 'cognitive', 1, 2, 'readable', ?, ?)`,
    ).run(
      opts.bookId,
      `hash-${opts.bookId}`,
      opts.title,
      `books/${opts.bookId}/original.pdf`,
      nowIso,
      nowIso,
    );

    const chapterId = `ch-${opts.bookId}-1`;
    db.prepare(
      `INSERT INTO book_chapters (
         id, book_id, chapter_index, title, level, start_physical_page,
         end_physical_page, start_printed_page, end_printed_page,
         source, confidence, section_kind, prep_enabled, created_at
       ) VALUES (?, ?, 0, '第一章', 1, 1, 2, '1', '2', 'outline', 1, 'content', 1, ?)`,
    ).run(chapterId, opts.bookId, nowIso);

    const pageText = '这是用于测试热恢复与检索的核心正文句子。';
    db.prepare(
      `INSERT INTO book_pages (
         book_id, physical_page, layer_type, printed_page, canonical_text,
         paragraphs_json, has_native_text, char_count, extracted_at
       ) VALUES (?, 1, 'native', '1', ?, '[]', 1, ?, ?)`,
    ).run(opts.bookId, pageText, pageText.length, nowIso);

    const noteId = randomUUID();
    db.prepare(
      `INSERT INTO notes (
         id, book_id, type, body, category, category_source,
         anchor_kind, physical_page, printed_page, layer_type, start_offset,
         end_offset, quote, context_before, context_after, chapter_id,
         anchor_status, created_at, updated_at
       ) VALUES (?, ?, 'margin', ?, 'thought', 'manual', 'quote', 1, '1', 'native', 12, 18, '核心正文句子', '检索的', '。', ?, 'anchored', ?, ?)`,
    ).run(noteId, opts.bookId, opts.noteBody, chapterId, nowIso, nowIso);

    return { chapterId, noteId };
  }

  return { root, clock, server, url, db, seedBookAndNote };
}

describe('Online backup & 7-step MaintenanceBarrier hot-restore', () => {
  it('creates a clean VACUUM INTO backup ZIP that hard-excludes secrets/ and verifies SHA-256 manifest', async () => {
    const { root, url, seedBookAndNote } = await setupServer();
    const bookId = 'book-backup-1';
    seedBookAndNote({
      bookId,
      title: '备份测试书',
      noteBody: '备份中的核心笔记',
      writeOriginalPdf: true,
      writeDerivedCrop: true,
    });

    // Ensure sensitive files exist in secrets/, logs/, and db/rollback-old/.
    const tlsDir = join(root, 'secrets', 'tls');
    mkdirSync(tlsDir, { recursive: true });
    writeFileSync(
      join(root, 'secrets', 'master.key'),
      'SUPER_SECRET_MASTER_KEY',
    );
    writeFileSync(join(tlsDir, 'root-ca.key'), 'SUPER_SECRET_CA_KEY');
    mkdirSync(join(root, 'logs'), { recursive: true });
    writeFileSync(join(root, 'logs', 'server.log'), 'runtime log line');
    const oldRollback = join(root, 'db', 'rollback-stale');
    mkdirSync(oldRollback, { recursive: true });
    writeFileSync(join(oldRollback, 'qiandu.sqlite'), 'stale');

    // Default lightweight backup (includeBooks omitted -> false): includes DB + derived, excludes books/ and secrets/.
    const lightRes = await fetch(`${url}${BACKUP_API_ROUTES.createBackup}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(lightRes.status).toBe(200);
    expect(lightRes.headers.get('content-type')).toContain('application/zip');
    const lightZip = Buffer.from(await lightRes.arrayBuffer());
    const lightReader = openSafeZipBuffer(lightZip);
    const lightPaths = lightReader.entries.map((e) => e.path);

    expect(lightPaths.some((p) => p.toLowerCase().includes('secrets'))).toBe(
      false,
    );
    expect(lightPaths.some((p) => p.startsWith('logs/'))).toBe(false);
    expect(lightPaths.some((p) => p.includes('rollback-'))).toBe(false);
    expect(lightPaths).toContain('manifest.json');
    expect(lightPaths).toContain('qiandu.sqlite');
    expect(lightPaths).toContain(`derived/crops/${bookId}/crop-1.png`);
    expect(lightPaths.some((p) => p.startsWith('books/'))).toBe(false);

    const lightManifest = JSON.parse(
      lightReader.readEntry('manifest.json').toString('utf8'),
    ) as BackupManifest;
    expect(lightManifest.formatVer).toBe(1);
    expect(lightManifest.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(lightManifest.includeBooks).toBe(false);
    for (const file of lightManifest.files) {
      const content = lightReader.readEntry(file.path);
      expect(content.byteLength).toBe(file.sizeBytes);
      expect(sha256Hex(content)).toBe(file.sha256);
    }

    // Verify extracted SQLite snapshot is standalone and healthy without -wal/-shm.
    const checkDir = mkdtempSync(join(tmpdir(), 'qiandu-backup-check-'));
    try {
      const snapPath = join(checkDir, 'qiandu.sqlite');
      writeFileSync(snapPath, lightReader.readEntry('qiandu.sqlite'));
      const snapDb = new DatabaseSync(snapPath, { readOnly: true });
      try {
        const check = snapDb.prepare('PRAGMA integrity_check').get() as {
          integrity_check: string;
        };
        expect(check.integrity_check).toBe('ok');
        const note = snapDb
          .prepare('SELECT body FROM notes WHERE book_id = ?')
          .get(bookId) as { body: string } | undefined;
        expect(note?.body).toBe('备份中的核心笔记');
      } finally {
        snapDb.close();
      }
      expect(existsSync(`${snapPath}-wal`)).toBe(false);
    } finally {
      rmSync(checkDir, { recursive: true, force: true });
    }

    // Full backup (includeBooks: true): also includes books/** while still excluding secrets/.
    const fullRes = await fetch(`${url}${BACKUP_API_ROUTES.createBackup}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ includeBooks: true }),
    });
    expect(fullRes.status).toBe(200);
    const fullZip = Buffer.from(await fullRes.arrayBuffer());
    const fullReader = openSafeZipBuffer(fullZip);
    const fullPaths = fullReader.entries.map((e) => e.path);
    expect(fullPaths).toContain(`books/${bookId}/original.pdf`);
    expect(fullPaths.some((p) => p.toLowerCase().includes('secrets'))).toBe(
      false,
    );
    expect(readFileSync(join(root, 'secrets', 'master.key'), 'utf8')).toBe(
      'SUPER_SECRET_MASTER_KEY',
    );
  });

  function buildBackupZipFromSqlite(opts: {
    schemaVersion: number;
    sqliteBytes: Buffer;
    includeBooks?: boolean;
    tamperSha?: boolean;
    extraForbiddenEntry?: { zipPath: string; content: Buffer };
  }): Buffer {
    const tmpDir = mkdtempSync(join(tmpdir(), 'qiandu-make-zip-'));
    try {
      const manifest: BackupManifest = {
        formatVer: 1,
        appVersion: '0.3.0',
        schemaVersion: opts.schemaVersion,
        createdAt: '2026-12-20T00:00:00.000Z',
        includeBooks: opts.includeBooks ?? false,
        files: [
          {
            path: 'qiandu.sqlite',
            sizeBytes: opts.sqliteBytes.byteLength,
            sha256: opts.tamperSha
              ? '0'.repeat(64)
              : sha256Hex(opts.sqliteBytes),
          },
        ],
      };
      const outPath = join(tmpDir, 'backup.zip');
      const entries = [
        {
          zipPath: 'manifest.json',
          content: Buffer.from(JSON.stringify(manifest), 'utf8'),
        },
        {
          zipPath: 'qiandu.sqlite',
          content: opts.sqliteBytes,
        },
      ];
      if (opts.extraForbiddenEntry) {
        entries.push(opts.extraForbiddenEntry);
      }
      writeBackupZipFile(outPath, entries);
      return readFileSync(outPath);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  function buildV19SnapshotBytes(opts: {
    bookId: string;
    bookTitle: string;
    noteBody: string;
  }): Buffer {
    const tmpDir = mkdtempSync(join(tmpdir(), 'qiandu-v19-snap-'));
    try {
      const dataDir = initializeDataDir(tmpDir);
      const clock = createManualClock('2026-12-20T00:00:00.000Z');
      const v19Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 19);
      const opened = openDatabase({
        dataDir,
        clock,
        migrations: v19Migrations,
      });
      try {
        const nowIso = clock.toIsoString();
        opened.db
          .prepare(
            `INSERT INTO books (
               id, file_hash, title, original_filename, file_size_bytes,
               original_pdf_path, reading_mode, allow_outbound_content,
               page_count, import_status, created_at, updated_at
             ) VALUES (?, ?, ?, 'v19.pdf', 512, ?, 'cognitive', 1, 1, 'readable', ?, ?)`,
          )
          .run(
            opts.bookId,
            `hash-${opts.bookId}`,
            opts.bookTitle,
            `books/${opts.bookId}/original.pdf`,
            nowIso,
            nowIso,
          );
        const chapterId = `ch-${opts.bookId}-1`;
        opened.db
          .prepare(
            `INSERT INTO book_chapters (
               id, book_id, chapter_index, title, level,
               start_physical_page, end_physical_page,
               start_printed_page, end_printed_page,
               source, confidence, section_kind, prep_enabled, created_at
             ) VALUES (?, ?, 0, '旧版第一章', 1, 1, 1, '1', '1', 'outline', 1, 'content', 1, ?)`,
          )
          .run(chapterId, opts.bookId, nowIso);
        const pageText = '这是旧版本备份中的正文内容，用于验证差量迁移。';
        opened.db
          .prepare(
            `INSERT INTO book_pages (
               book_id, physical_page, layer_type, printed_page,
               canonical_text, paragraphs_json, has_native_text,
               char_count, extracted_at
             ) VALUES (?, 1, 'native', '1', ?, '[]', 1, ?, ?)`,
          )
          .run(opts.bookId, pageText, pageText.length, nowIso);
        opened.db
          .prepare(
            `INSERT INTO notes (
               id, book_id, type, body, category, category_source,
               anchor_kind, physical_page, printed_page, layer_type,
               start_offset, end_offset, quote, context_before,
               context_after, chapter_id, anchor_status, created_at, updated_at
             ) VALUES (?, ?, 'margin', ?, 'thought', 'manual', 'quote', 1, '1', 'native', 2, 10, '旧版本备份中的正文', '这是', '内容', ?, 'anchored', ?, ?)`,
          )
          .run(
            randomUUID(),
            opts.bookId,
            opts.noteBody,
            chapterId,
            nowIso,
            nowIso,
          );

        const snapPath = join(tmpDir, 'v19-clean.sqlite');
        opened.db.prepare('VACUUM INTO ?').run(snapPath);
        return readFileSync(snapPath);
      } finally {
        opened.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it('rejects tampered SHA-256 and future user_version=99 (422 BACKUP_NEWER_THAN_APP) without touching live WAL data', async () => {
    const { root, url, db, seedBookAndNote } = await setupServer();
    seedBookAndNote({
      bookId: 'live-book-1',
      title: '现网书籍',
      noteBody: '初始笔记',
    });

    // Write un-checkpointed note directly into active -wal.
    db.exec('PRAGMA wal_autocheckpoint = 0;');
    const walNoteId = randomUUID();
    const nowIso = '2026-12-28T02:05:00.000Z';
    db.prepare(
      `INSERT INTO notes (
         id, book_id, type, body, category, category_source,
         anchor_kind, physical_page, printed_page, layer_type,
         start_offset, end_offset, quote, context_before,
         context_after, chapter_id, anchor_status, created_at, updated_at
       ) VALUES (?, 'live-book-1', 'margin', 'note_in_wal', 'thought', 'manual', 'quote', 1, '1', 'native', 0, 6, '这是用于测试', '', '热恢复', 'ch-live-book-1-1', 'anchored', ?, ?)`,
    ).run(walNoteId, nowIso, nowIso);

    const walPath = join(root, 'db', 'qiandu.sqlite-wal');
    expect(existsSync(walPath)).toBe(true);
    expect(readFileSync(walPath).byteLength).toBeGreaterThan(0);

    // 1. Tampered SHA-256 backup rejected cleanly.
    const validSnap = buildV19SnapshotBytes({
      bookId: 'v19-book-1',
      bookTitle: '旧版书',
      noteBody: '旧版笔记',
    });
    const tamperedZip = buildBackupZipFromSqlite({
      schemaVersion: 19,
      sqliteBytes: validSnap,
      tamperSha: true,
    });
    const tamperedRes = await fetch(
      `${url}${BACKUP_API_ROUTES.restoreBackup}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/zip' },
        body: new Uint8Array(tamperedZip),
      },
    );
    expect(tamperedRes.status).toBe(422);

    // 2. Hard backup-writer guard refuses secrets/ entries, AND restore endpoint
    // rejects externally crafted ZIPs containing secrets/master.key.
    expect(() =>
      buildBackupZipFromSqlite({
        schemaVersion: 19,
        sqliteBytes: validSnap,
        extraForbiddenEntry: {
          zipPath: 'secrets/master.key',
          content: Buffer.from('EVIL_KEY'),
        },
      }),
    ).toThrow(/CRITICAL_SECURITY_ABORT/);

    const buildMaliciousStoredZip = (name: string, payload: Buffer): Buffer => {
      const nameBytes = Buffer.from(name, 'utf8');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt32LE(payload.byteLength, 18);
      local.writeUInt32LE(payload.byteLength, 22);
      local.writeUInt16LE(nameBytes.byteLength, 26);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt32LE(payload.byteLength, 20);
      central.writeUInt32LE(payload.byteLength, 24);
      central.writeUInt16LE(nameBytes.byteLength, 28);
      const cdOffset =
        local.byteLength + nameBytes.byteLength + payload.byteLength;
      const cdSize = central.byteLength + nameBytes.byteLength;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cdSize, 12);
      eocd.writeUInt32LE(cdOffset, 16);
      return Buffer.concat([
        local,
        nameBytes,
        payload,
        central,
        nameBytes,
        eocd,
      ]);
    };
    const secretsInjectedZip = buildMaliciousStoredZip(
      'secrets/master.key',
      Buffer.from('EVIL_KEY'),
    );
    const secretsRes = await fetch(`${url}${BACKUP_API_ROUTES.restoreBackup}`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: new Uint8Array(secretsInjectedZip),
    });
    expect(secretsRes.status).toBe(400);

    // 3. Future schema user_version = 99 returns 422 BACKUP_NEWER_THAN_APP.
    const tmpDir = mkdtempSync(join(tmpdir(), 'qiandu-v99-'));
    let futureSnapBytes: Buffer;
    try {
      const futureDbPath = join(tmpDir, 'future.sqlite');
      writeFileSync(futureDbPath, validSnap);
      const fdb = new DatabaseSync(futureDbPath);
      fdb.exec('PRAGMA user_version = 99;');
      fdb.close();
      futureSnapBytes = readFileSync(futureDbPath);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    const futureZip = buildBackupZipFromSqlite({
      schemaVersion: 99,
      sqliteBytes: futureSnapBytes,
    });
    const futureRes = await fetch(`${url}${BACKUP_API_ROUTES.restoreBackup}`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: new Uint8Array(futureZip),
    });
    expect(futureRes.status).toBe(422);
    const futureBody = (await futureRes.json()) as {
      error: { code: string };
    };
    expect(futureBody.error.code).toBe('BACKUP_NEWER_THAN_APP');

    // note_in_wal MUST still be 100% queryable.
    const intact = db
      .prepare('SELECT body FROM notes WHERE id = ?')
      .get(walNoteId) as { body: string } | undefined;
    expect(intact?.body).toBe('note_in_wal');
  });

  it('atomically rolls back on Step 4 fault injection and keeps un-checkpointed WAL note intact', async () => {
    const { root, url, db, seedBookAndNote } = await setupServer(
      '2026-12-28T02:00:00.000Z',
      {
        backupTestHooks: { faultInjectionStep: 4 },
      },
    );
    seedBookAndNote({
      bookId: 'live-book-rb',
      title: '回滚书籍',
      noteBody: '初始笔记',
    });

    db.exec('PRAGMA wal_autocheckpoint = 0;');
    const walNoteId = randomUUID();
    const nowIso = '2026-12-28T02:05:00.000Z';
    db.prepare(
      `INSERT INTO notes (
         id, book_id, type, body, category, category_source,
         anchor_kind, physical_page, printed_page, layer_type,
         start_offset, end_offset, quote, context_before,
         context_after, chapter_id, anchor_status, created_at, updated_at
       ) VALUES (?, 'live-book-rb', 'margin', 'note_in_wal_rollback', 'thought', 'manual', 'quote', 1, '1', 'native', 0, 6, '这是用于测试', '', '热恢复', 'ch-live-book-rb-1', 'anchored', ?, ?)`,
    ).run(walNoteId, nowIso, nowIso);
    expect(
      readFileSync(join(root, 'db', 'qiandu.sqlite-wal')).byteLength,
    ).toBeGreaterThan(0);

    const v19Zip = buildBackupZipFromSqlite({
      schemaVersion: 19,
      sqliteBytes: buildV19SnapshotBytes({
        bookId: 'v19-rb',
        bookTitle: '不应替换成功',
        noteBody: '不应出现',
      }),
    });
    const res = await fetch(`${url}${BACKUP_API_ROUTES.restoreBackup}`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: new Uint8Array(v19Zip),
    });
    expect(res.status).toBe(500);

    // Pre-existing dbHolder Proxy still queries live DB cleanly after rollback!
    const kept = db
      .prepare('SELECT body FROM notes WHERE id = ?')
      .get(walNoteId) as { body: string } | undefined;
    expect(kept?.body).toBe('note_in_wal_rollback');

    // HTTP endpoints remain healthy with barrier released.
    const statusRes = await fetch(`${url}${BACKUP_API_ROUTES.restoreStatus}`);
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as RestoreStatusResponse;
    expect(statusBody.isRestoring).toBe(false);
    expect(statusBody.lastResult?.ok).toBe(false);

    const booksRes = await fetch(`${url}${LIBRARY_API_ROUTES.books}`);
    expect(booksRes.status).toBe(200);
  });

  it('enforces MaintenanceBarrier (503 MAINTENANCE_RESTORING), clears WAL/SHM, migrates v19->v22, and restores live FTS/note writes without restart', async () => {
    const barrierObservations: {
      booksStatus: number;
      booksCode: string;
      healthStatus: number;
      healthRestoring: boolean;
      statusHttp: number;
      statusIsRestoring: boolean;
      dbDirDuringSwap: string[];
    } = {
      booksStatus: 0,
      booksCode: '',
      healthStatus: 0,
      healthRestoring: false,
      statusHttp: 0,
      statusIsRestoring: false,
      dbDirDuringSwap: [],
    };
    let serverUrlRef = '';

    const { root, url, db, seedBookAndNote } = await setupServer(
      '2026-12-28T02:00:00.000Z',
      {
        backupTestHooks: {
          onBarrierHeld: async () => {
            const [booksRes, healthRes, statusRes] = await Promise.all([
              fetch(`${serverUrlRef}${LIBRARY_API_ROUTES.books}`),
              fetch(`${serverUrlRef}/v1/health`),
              fetch(`${serverUrlRef}${BACKUP_API_ROUTES.restoreStatus}`),
            ]);
            barrierObservations.booksStatus = booksRes.status;
            const booksErr = (await booksRes.json()) as {
              error: { code: string };
            };
            barrierObservations.booksCode = booksErr.error.code;

            barrierObservations.healthStatus = healthRes.status;
            const healthBody = (await healthRes.json()) as {
              restoring?: boolean;
              step?: string | null;
            };
            barrierObservations.healthRestoring =
              healthBody.restoring === true &&
              typeof healthBody.step === 'string' &&
              healthBody.step.length > 0;

            barrierObservations.statusHttp = statusRes.status;
            const statusBody =
              (await statusRes.json()) as RestoreStatusResponse;
            barrierObservations.statusIsRestoring = statusBody.isRestoring;
          },
          onBeforeSwapAssertion: (dbDir) => {
            barrierObservations.dbDirDuringSwap = [
              'qiandu.sqlite',
              'qiandu.sqlite-wal',
              'qiandu.sqlite-shm',
            ].filter((name) => existsSync(join(dbDir, name)));
          },
        },
      },
    );
    serverUrlRef = url;

    seedBookAndNote({
      bookId: 'live-book-old',
      title: '将被覆盖的现网书',
      noteBody: 'old_note',
    });
    db.exec('PRAGMA wal_autocheckpoint = 0;');
    db.prepare(
      `INSERT INTO notes (
         id, book_id, type, body, category, category_source,
         anchor_kind, physical_page, printed_page, layer_type,
         start_offset, end_offset, quote, context_before,
         context_after, chapter_id, anchor_status, created_at, updated_at
       ) VALUES (?, 'live-book-old', 'margin', 'note_in_wal_must_not_leak', 'thought', 'manual', 'quote', 1, '1', 'native', 0, 6, '这是用于测试', '', '热恢复', 'ch-live-book-old-1', 'anchored', '2026-12-28T02:05:00.000Z', '2026-12-28T02:05:00.000Z')`,
    ).run(randomUUID());
    expect(
      readFileSync(join(root, 'db', 'qiandu.sqlite-wal')).byteLength,
    ).toBeGreaterThan(0);

    const v19Zip = buildBackupZipFromSqlite({
      schemaVersion: 19,
      sqliteBytes: buildV19SnapshotBytes({
        bookId: 'v19-restored-book',
        bookTitle: '历史v19书籍',
        noteBody: '历史v19笔记',
      }),
    });

    const restoreRes = await fetch(`${url}${BACKUP_API_ROUTES.restoreBackup}`, {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: new Uint8Array(v19Zip),
    });
    expect(restoreRes.status).toBe(200);
    const summary = (await restoreRes.json()) as RestoreBackupResponse;
    expect(summary.previousSchemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(summary.restoredSnapshotVersion).toBe(19);
    expect(summary.finalSchemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(summary.migratedFromOldSchema).toBe(true);
    expect(summary.preservedLocalBooksCount).toBe(1);

    // Concurrent barrier assertions.
    expect(barrierObservations.booksStatus).toBe(503);
    expect(barrierObservations.booksCode).toBe('MAINTENANCE_RESTORING');
    expect(barrierObservations.healthStatus).toBe(200);
    expect(barrierObservations.healthRestoring).toBe(true);
    expect(barrierObservations.statusHttp).toBe(200);
    expect(barrierObservations.statusIsRestoring).toBe(true);
    // ZERO sqlite / -wal / -shm files before Step 4 swap.
    expect(barrierObservations.dbDirDuringSwap).toEqual([]);

    // Post-restore DB state via pre-restore dbHolder Proxy!
    const userVer = db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    expect(userVer.user_version).toBe(LATEST_SCHEMA_VERSION);
    const integrity = db.prepare('PRAGMA integrity_check').get() as {
      integrity_check: string;
    };
    expect(integrity.integrity_check).toBe('ok');
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const leakedWalNote = db
      .prepare("SELECT id FROM notes WHERE body = 'note_in_wal_must_not_leak'")
      .get();
    expect(leakedWalNote).toBeUndefined();

    // Immediate HTTP read/write & FTS search without restarting server!
    const booksAfter = await fetch(`${url}${LIBRARY_API_ROUTES.books}`);
    expect(booksAfter.status).toBe(200);
    const booksPayload = (await booksAfter.json()) as {
      books: Array<{ id: string; title: string }>;
    };
    expect(booksPayload.books.map((b) => b.id)).toEqual(['v19-restored-book']);

    const newNoteRes = await fetch(
      `${url}${buildBookNotesRoute('v19-restored-book')}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'margin',
          body: '热恢复后新写入的检索验证笔记 unique_token_restore_ok',
          anchor: {
            kind: 'quote',
            physicalPage: 1,
            printedPage: '1',
            layerType: 'native',
            startOffset: 2,
            endOffset: 10,
            quote: '旧版本备份中的正文',
            contextBefore: '这是',
            contextAfter: '内容',
          },
        }),
      },
    );
    expect(newNoteRes.status).toBe(201);

    const listNotesRes = await fetch(
      `${url}${buildBookNotesRoute('v19-restored-book')}`,
    );
    expect(listNotesRes.status).toBe(200);

    // TEMP FTS triggers reinstalled on the new connection!
    const ftsHit = db
      .prepare(
        "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'unique_token_restore_ok'",
      )
      .get() as { note_id: string } | undefined;
    expect(ftsHit).toBeDefined();
  });

  it('moves and atomically rolls back all 3 files (sqlite + -wal + -shm) when WAL residuals exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qiandu-wal-triple-'));
    try {
      const dataDir = initializeDataDir(root);
      const clock = createManualClock('2026-12-28T03:00:00.000Z');
      const dbDir = dataDir.resolveRelative('db').absolutePath;
      let opened = openDatabase({ dataDir, clock });

      // Plant synthetic -wal and -shm files alongside live qiandu.sqlite to simulate
      // un-checkpointed WAL state surviving handle close.
      const walSentinel = Buffer.from('WAL_SENTINEL_BYTES_123');
      const shmSentinel = Buffer.from('SHM_SENTINEL_BYTES_456');
      let tripleMovedBeforeSwap: string[] = [];
      let rolledBackWalBytes: Buffer | null = null;
      let rolledBackShmBytes: Buffer | null = null;

      const service = createBackupRestoreService({
        appVersion: '0.7.0',
        latestSchemaVersion: LATEST_SCHEMA_VERSION,
        clock,
        runtime: {
          getDataDir: () => dataDir,
          getDatabase: () => opened,
          quiesceAndDrain: async () => undefined,
          closeDatabase: () => {
            opened.close();
            writeFileSync(join(dbDir, 'qiandu.sqlite-wal'), walSentinel);
            writeFileSync(join(dbDir, 'qiandu.sqlite-shm'), shmSentinel);
          },
          openAndMigrateDatabase: () => {
            const walPath = join(dbDir, 'qiandu.sqlite-wal');
            const shmPath = join(dbDir, 'qiandu.sqlite-shm');
            rolledBackWalBytes = existsSync(walPath)
              ? readFileSync(walPath)
              : null;
            rolledBackShmBytes = existsSync(shmPath)
              ? readFileSync(shmPath)
              : null;
            opened = openDatabase({ dataDir, clock });
            return opened;
          },
          mountServices: () => undefined,
          resumeAfterFailedRestore: () => undefined,
        },
        testHooks: {
          faultInjectionStep: 4,
          onBeforeSwapAssertion: (dir) => {
            tripleMovedBeforeSwap = [
              'qiandu.sqlite',
              'qiandu.sqlite-wal',
              'qiandu.sqlite-shm',
            ].filter((name) => existsSync(join(dir, name)));
          },
        },
      });

      const snapZip = buildBackupZipFromSqlite({
        schemaVersion: 19,
        sqliteBytes: buildV19SnapshotBytes({
          bookId: 'v19-triple',
          bookTitle: 'Triple test',
          noteBody: 'note',
        }),
      });

      await expect(service.restoreBackup(snapZip)).rejects.toThrow();
      expect(tripleMovedBeforeSwap).toEqual([]);
      expect(rolledBackWalBytes).not.toBeNull();
      expect(rolledBackShmBytes).not.toBeNull();
      expect(rolledBackWalBytes!.equals(walSentinel)).toBe(true);
      expect(rolledBackShmBytes!.equals(shmSentinel)).toBe(true);
      expect(existsSync(join(dbDir, 'qiandu.sqlite'))).toBe(true);
      opened.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resumes services if Step 2 quiesceAndDrain fails before closing database', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qiandu-quiesce-fail-'));
    try {
      const dataDir = initializeDataDir(root);
      const clock = createManualClock('2026-12-28T03:30:00.000Z');
      const opened = openDatabase({ dataDir, clock });
      let resumedCount = 0;

      const service = createBackupRestoreService({
        appVersion: '0.7.0',
        latestSchemaVersion: LATEST_SCHEMA_VERSION,
        clock,
        runtime: {
          getDataDir: () => dataDir,
          getDatabase: () => opened,
          quiesceAndDrain: async () => {
            throw new Error('DRAIN_TIMEOUT_SIMULATED');
          },
          closeDatabase: () => {
            throw new Error('closeDatabase must not run when quiesce fails');
          },
          openAndMigrateDatabase: () => opened,
          mountServices: () => undefined,
          resumeAfterFailedRestore: () => {
            resumedCount += 1;
          },
        },
      });

      const snapZip = buildBackupZipFromSqlite({
        schemaVersion: 19,
        sqliteBytes: buildV19SnapshotBytes({
          bookId: 'v19-quiesce',
          bookTitle: 'Quiesce test',
          noteBody: 'note',
        }),
      });

      await expect(service.restoreBackup(snapZip)).rejects.toThrow(
        'DRAIN_TIMEOUT_SIMULATED',
      );
      expect(resumedCount).toBe(1);
      expect(service.getStatus().isRestoring).toBe(false);
      opened.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('degrades gracefully without HTTP 500 when restored onto a machine with a different master.key', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'qiandu-xmachine-'));
    try {
      const keyA = 'a'.repeat(64);
      const keyB = 'b'.repeat(64);
      const cipherA = createSecretCipher(Buffer.from(keyA, 'hex'));

      // Boot on machine A and store encrypted secrets across all secret-bearing tables.
      const serverA = createQianduServer({
        clock: createManualClock('2026-12-28T04:00:00.000Z'),
        host: '127.0.0.1',
        port: 0,
        authMode: 'none',
        dataDir: dataRoot,
        webDistDir: join(dataRoot, 'web'),
        purgeSweepIntervalMs: 0,
        acpUsageRefreshIntervalMs: 0,
        masterKey: keyA,
      });
      await serverA.start();
      const dbA = serverA.getDatabase()!.db;
      const nowIso = '2026-12-28T04:00:00.000Z';

      // OCR settings with encrypted key AND populated api_key_masked (real updateSettings shape).
      dbA
        .prepare(
          `INSERT INTO ocr_settings (
           id, enabled, engine, model, base_url, api_key_encrypted,
           api_key_masked, dpi, poll_interval_ms, timeout_ms, updated_at
         ) VALUES (1, 1, 'paddleocr', 'PaddleOCR-VL-1.8', 'https://ocr.example.com', ?, '****ocr1', 200, 1000, 60000, ?)
         ON CONFLICT(id) DO UPDATE SET
           api_key_encrypted = excluded.api_key_encrypted,
           api_key_masked = excluded.api_key_masked,
           updated_at = excluded.updated_at`,
        )
        .run(cipherA.encrypt('sk-ocr-machine-a', 'ocr:api_key'), nowIso);

      // Model provider with encrypted key.
      dbA
        .prepare(
          `INSERT INTO model_providers (
           id, kind, display_name, base_url, default_protocol,
           protocol_base_urls_json, api_key_encrypted, api_key_masked,
           max_concurrency, enabled, sort_order, created_at, updated_at
         ) VALUES ('prov-a', 'http', 'Provider A', 'https://api.example.com/v1', 'openai-chat', '{}', ?, '****1234', 2, 1, 0, ?, ?)`,
        )
        .run(
          cipherA.encrypt('sk-prov-machine-a', 'provider:prov-a:api_key'),
          nowIso,
          nowIso,
        );

      // ACP provider config with encrypted env_encrypted under machine A key.
      dbA
        .prepare(
          `INSERT INTO model_providers (
           id, kind, display_name, base_url, default_protocol,
           protocol_base_urls_json, api_key_encrypted, api_key_masked,
           max_concurrency, enabled, sort_order, created_at, updated_at
         ) VALUES ('acp-a', 'acp', 'ACP Provider A', '', NULL, '{}', NULL, NULL, 1, 1, 1, ?, ?)`,
        )
        .run(nowIso, nowIso);
      const acpEnvCiphertext = cipherA.encrypt(
        JSON.stringify({ OPENAI_API_KEY: 'sk-acp-machine-a' }),
        'acp:acp-a:env',
      );
      dbA
        .prepare(
          `INSERT INTO acp_provider_configs (
           provider_id, driver, command, args_json, auth_home, auth_status,
           env_encrypted, env_keys_json, env_hash, updated_at
         ) VALUES ('acp-a', 'agy', 'node', '[]', 'secrets/acp/acp-a', 'logged_in', ?, '["OPENAI_API_KEY"]', 'hash-a', ?)`,
        )
        .run(acpEnvCiphertext, nowIso);

      // Embedding settings with encrypted key.
      dbA
        .prepare(
          `UPDATE embedding_settings
         SET api_key_encrypted = ?, api_key_masked = '****5678', updated_at = ?
         WHERE id = 1`,
        )
        .run(cipherA.encrypt('sk-emb-machine-a', 'embedding'), nowIso);

      // Web search provider with encrypted key.
      dbA
        .prepare(
          `INSERT INTO web_search_providers (
           id, preset, display_name, base_url, api_key_encrypted,
           api_key_masked, auth_header, auth_prefix, http_method,
           enable_fetch, enabled, is_default, sort_order, created_at, updated_at
         ) VALUES ('ws-a', 'exa', 'Search A', 'https://api.exa.ai', ?, '****9999', 'Authorization', 'Bearer', 'POST', 0, 1, 1, 0, ?, ?)`,
        )
        .run(cipherA.encrypt('sk-ws-machine-a', 'ws-a'), nowIso, nowIso);

      await serverA.stop();

      // Reopen SAME data directory on machine B with a completely different master.key!
      const serverB = createQianduServer({
        clock: createManualClock('2026-12-28T04:10:00.000Z'),
        host: '127.0.0.1',
        port: 0,
        authMode: 'none',
        dataDir: dataRoot,
        webDistDir: join(dataRoot, 'web'),
        purgeSweepIntervalMs: 0,
        acpUsageRefreshIntervalMs: 0,
        masterKey: keyB,
      });
      cleanup.push(async () => {
        await serverB.stop();
      });
      const { url: urlB } = await serverB.start();

      // All settings/list APIs MUST return 200 and mark un-decryptable keys as needing re-entry!
      const ocrRes = await fetch(`${urlB}${OCR_API_ROUTES.settings}`);
      expect(ocrRes.status).toBe(200);
      const ocrPayload = (await ocrRes.json()) as {
        settings: { hasApiKey: boolean; apiKeyMasked: string | null };
      };
      expect(ocrPayload.settings.hasApiKey).toBe(false);
      expect(ocrPayload.settings.apiKeyMasked).toBeNull();

      const provRes = await fetch(`${urlB}${MODEL_API_ROUTES.providers}`);
      expect(provRes.status).toBe(200);
      const provPayload = (await provRes.json()) as {
        providers: Array<{
          id: string;
          hasApiKey: boolean;
          apiKeyMasked: string | null;
        }>;
      };
      const provA = provPayload.providers.find((p) => p.id === 'prov-a');
      expect(provA).toBeDefined();
      expect(provA!.hasApiKey).toBe(false);
      expect(provA!.apiKeyMasked).toBeNull();

      const embRes = await fetch(`${urlB}${RETRIEVAL_API_ROUTES.embedding}`);
      expect(embRes.status).toBe(200);
      const embPayload = (await embRes.json()) as {
        hasApiKey: boolean;
        apiKeyMasked: string | null;
      };
      expect(embPayload.hasApiKey).toBe(false);
      expect(embPayload.apiKeyMasked).toBeNull();

      const wsRes = await fetch(`${urlB}${RETRIEVAL_API_ROUTES.webSearch}`);
      expect(wsRes.status).toBe(200);
      const wsPayload = (await wsRes.json()) as {
        providers: Array<{
          id: string;
          hasApiKey: boolean;
          apiKeyMasked: string | null;
        }>;
      };
      const wsA = wsPayload.providers.find((p) => p.id === 'ws-a');
      expect(wsA).toBeDefined();
      expect(wsA!.hasApiKey).toBe(false);
      expect(wsA!.apiKeyMasked).toBeNull();

      // ACP env decryption degrades cleanly to empty env rather than throwing SecretDecryptionError.
      const cipherB = createSecretCipher(Buffer.from(keyB, 'hex'));
      const decryptedAcp = decryptAcpEnv(
        'acp-a',
        acpEnvCiphertext,
        cipherB,
        createSecretRedactor(),
      );
      expect(decryptedAcp.keys).toEqual([]);

      // Updating OCR / embedding / web search settings without passing a new key must not 500.
      const embPatch = await fetch(`${urlB}${RETRIEVAL_API_ROUTES.embedding}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(embPatch.status).toBe(200);

      const wsPatch = await fetch(
        `${urlB}${buildWebSearchProviderRoute('ws-a')}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        },
      );
      expect(wsPatch.status).toBe(200);

      // OCR runtime state degrades to unconfigured rather than throwing.
      expect(serverB.getOcrConfigService()!.getRuntimeState().configured).toBe(
        false,
      );
      await serverB.stop();
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
