import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ANSWER_MODES,
  assertAnswerMode,
  createManualClock,
  createInitialFsrsCardState,
  isBookParseJobType,
  normalizeAnswerMode,
  scheduleFsrsReview,
  SOFT_DELETE_RETENTION_MS,
  type BookFileFormat,
  type PreSplitSentence,
  type PreferredRenderMode,
  type SemanticBlock,
  type SpanPiece,
} from '@qiandu/shared';
import { initializeDataDir } from '../storage/data-dir.ts';
import { createBookService } from '../library/book-service.ts';
import { installNoteIndex } from '../retrieval/local-index.ts';
import { DEFAULT_MIGRATIONS, LATEST_SCHEMA_VERSION } from './migrations.ts';
import {
  DatabaseDowngradeError,
  openDatabase,
  type DatabaseMigration,
} from './database.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-db-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('versioned sqlite database', () => {
  it.each([
    ['PaddleOCR-VL-1.6', 'PaddleOCR-VL-1.8'],
    ['PP-OCRv6', 'PP-OCRv6'],
  ])(
    'migrates v11 OCR model %s to %s and preserves other settings',
    (model, expected) => {
      const dataDir = initializeDataDir(makeTempDir());
      const clock = createManualClock('2026-01-01T00:00:00Z');
      const previous = openDatabase({
        dataDir,
        clock,
        migrations: DEFAULT_MIGRATIONS.slice(0, 11),
      });
      let before;
      try {
        before = previous.db
          .prepare(
            `
        INSERT INTO ocr_settings (id, model, enabled, api_key_encrypted, api_key_masked, dpi, updated_at)
          VALUES (1, ?, 0, 'fixture', '***', 300, 't2') RETURNING *
      `,
          )
          .get(model);
      } finally {
        previous.close();
      }
      const current = openDatabase({ dataDir, clock });
      try {
        expect(
          current.db.prepare('SELECT * FROM ocr_settings').get(),
        ).toMatchObject({
          ...before,
          model: expected,
          fallback_engine: null,
          mineru_base_url: 'https://mineru.net',
          mineru_model_version: 'vlm',
          mineru_batch_size: 10,
          local_ppocr_tier: 'small',
          vision_dpi: 150,
          vision_concurrency: 2,
        });
        const updateModel = current.db.prepare(
          'UPDATE ocr_settings SET model = ?',
        );
        expect(updateModel.run('PP-OCRv6').changes).toBe(1);
        expect(updateModel.run('PaddleOCR-VL-1.8').changes).toBe(1);
        expect(() => updateModel.run('PaddleOCR-VL-1.6')).toThrow(/CHECK/);
        expect(() => updateModel.run('invalid')).toThrow(/CHECK/);
      } finally {
        current.close();
      }
    },
  );

  it('migrates v12 runtime settings with prep timeout defaults and constraints', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-01-01T00:00:00Z');
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 12),
    });
    try {
      previous.db
        .prepare(
          "UPDATE runtime_settings SET prep_max_parallel=5, updated_at='t1' WHERE id=1",
        )
        .run();
    } finally {
      previous.close();
    }
    const current = openDatabase({ dataDir, clock });
    try {
      expect(current.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(
        current.db
          .prepare(
            'SELECT prep_max_parallel, prep_idle_timeout_seconds, prep_hard_timeout_seconds, prep_reasoning_level FROM runtime_settings WHERE id=1',
          )
          .get(),
      ).toEqual({
        prep_max_parallel: 5,
        prep_idle_timeout_seconds: 90,
        prep_hard_timeout_seconds: 900,
        prep_reasoning_level: 'medium',
      });
      for (const level of [
        'minimal',
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]) {
        expect(
          current.db
            .prepare(
              'UPDATE runtime_settings SET prep_reasoning_level=? WHERE id=1',
            )
            .run(level).changes,
        ).toBe(1);
      }
      expect(() =>
        current.db
          .prepare(
            "UPDATE runtime_settings SET prep_reasoning_level='minimum' WHERE id=1",
          )
          .run(),
      ).toThrow(/CHECK/);
      for (const statement of [
        'UPDATE runtime_settings SET prep_idle_timeout_seconds=29 WHERE id=1',
        'UPDATE runtime_settings SET prep_idle_timeout_seconds=601 WHERE id=1',
        'UPDATE runtime_settings SET prep_hard_timeout_seconds=119 WHERE id=1',
        'UPDATE runtime_settings SET prep_hard_timeout_seconds=3601 WHERE id=1',
      ]) {
        expect(() => current.db.prepare(statement).run()).toThrow(/CHECK/);
      }
      expect(
        current.db
          .prepare(
            'UPDATE runtime_settings SET prep_idle_timeout_seconds=30, prep_hard_timeout_seconds=3600 WHERE id=1',
          )
          .run().changes,
      ).toBe(1);
    } finally {
      current.close();
    }
  });

  it('migrates v13 chapters to v14 section kinds and own-page ranges', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-01-01T00:00:00Z');
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 13),
    });
    try {
      const insertBook = previous.db.prepare(
        `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, import_status, created_at, updated_at)
         VALUES (?, ?, ?, 'book.pdf', 128, 'books/book.pdf', 'cognitive', 'readable', 't0', 't0')`,
      );
      insertBook.run('book-a', 'hash-a', 'Book A');
      insertBook.run('book-b', 'hash-b', 'Book B');
      insertBook.run('book-c', 'hash-c', 'Book C');
      const insertChapter = previous.db.prepare(
        `INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.9, 't0')`,
      );
      insertChapter.run(
        'a0',
        'book-a',
        0,
        '第一部分',
        1,
        1,
        10,
        '1',
        '10',
        'outline',
      );
      insertChapter.run(
        'a1',
        'book-a',
        1,
        '第一章',
        2,
        3,
        5,
        '3',
        '5',
        'outline',
      );
      insertChapter.run(
        'a2',
        'book-a',
        2,
        '第二章',
        2,
        6,
        10,
        '6',
        '10',
        'outline',
      );
      insertChapter.run(
        'a3',
        'book-a',
        3,
        '致谢',
        1,
        11,
        12,
        '11',
        '12',
        'outline',
      );
      insertChapter.run(
        'b0',
        'book-b',
        0,
        '第 1 部分（第 1–4 页）',
        1,
        1,
        4,
        '1',
        '4',
        'fallback',
      );
      insertChapter.run(
        'c0',
        'book-c',
        0,
        '第一部分',
        1,
        4,
        9,
        '4',
        '9',
        'outline',
      );
      insertChapter.run(
        'c1',
        'book-c',
        1,
        '第一章',
        2,
        4,
        9,
        '4',
        '9',
        'outline',
      );
      const insertPage = previous.db.prepare(
        `INSERT INTO book_pages (book_id, physical_page, layer_type, printed_page, canonical_text, paragraphs_json, has_native_text, char_count, extracted_at)
         VALUES (?, ?, 'native', ?, ?, '[]', 1, ?, 't0')`,
      );
      insertPage.run(
        'book-b',
        1,
        '1',
        'ISBN 978-0-123456-78-9\n定价：68.00元',
        30,
      );
      insertPage.run('book-b', 2, '2', 'Body text page two.', 20);
      insertPage.run(
        'book-b',
        3,
        '3',
        '目录\n第一章 .... 1\n第二章 .... 5',
        20,
      );
      insertPage.run('book-b', 4, '4', 'Body text page four.', 21);
    } finally {
      previous.close();
    }
    const current = openDatabase({ dataDir, clock });
    try {
      expect(current.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      const columns = current.db
        .prepare('SELECT * FROM book_chapters ORDER BY id')
        .all() as Array<Record<string, unknown>>;
      expect(
        columns.map((row) => ({
          id: row.id,
          section_kind: row.section_kind,
          kind_source: row.kind_source,
          kind_confidence: row.kind_confidence,
          kind_disagreement: row.kind_disagreement,
          prep_start: row.prep_start_physical_page,
          prep_end: row.prep_end_physical_page,
        })),
      ).toEqual([
        {
          id: 'a0',
          section_kind: 'content',
          kind_source: 'rule',
          kind_confidence: 0.5,
          kind_disagreement: 0,
          prep_start: 1,
          prep_end: 2,
        },
        {
          id: 'a1',
          section_kind: 'content',
          kind_source: 'rule',
          kind_confidence: 0.5,
          kind_disagreement: 0,
          prep_start: 3,
          prep_end: 5,
        },
        {
          id: 'a2',
          section_kind: 'content',
          kind_source: 'rule',
          kind_confidence: 0.5,
          kind_disagreement: 0,
          prep_start: 6,
          prep_end: 10,
        },
        {
          id: 'a3',
          section_kind: 'content',
          kind_source: 'rule',
          kind_confidence: 0.5,
          kind_disagreement: 0,
          prep_start: 11,
          prep_end: 12,
        },
        {
          id: 'b0',
          section_kind: 'content',
          kind_source: 'rule',
          kind_confidence: 0.5,
          kind_disagreement: 0,
          prep_start: 2,
          prep_end: 4,
        },
        {
          id: 'c0',
          section_kind: 'content',
          kind_source: 'rule',
          kind_confidence: 0.5,
          kind_disagreement: 0,
          prep_start: null,
          prep_end: null,
        },
        {
          id: 'c1',
          section_kind: 'content',
          kind_source: 'rule',
          kind_confidence: 0.5,
          kind_disagreement: 0,
          prep_start: 4,
          prep_end: 9,
        },
      ]);
      expect(
        current.db
          .prepare(
            `UPDATE book_chapters SET section_kind='front_matter', kind_source='user', kind_confidence=1, kind_disagreement=1 WHERE id='a0'`,
          )
          .run().changes,
      ).toBe(1);
      for (const statement of [
        "UPDATE book_chapters SET section_kind='body' WHERE id='a1'",
        "UPDATE book_chapters SET kind_source='model' WHERE id='a1'",
        "UPDATE book_chapters SET kind_confidence=1.1 WHERE id='a1'",
        "UPDATE book_chapters SET kind_disagreement=2 WHERE id='a1'",
        "UPDATE book_chapters SET prep_start_physical_page=5, prep_end_physical_page=4 WHERE id='a1'",
      ])
        expect(() => current.db.prepare(statement).run()).toThrow(/CHECK/);
    } finally {
      current.close();
    }
  });

  it('migrates v14 ACP providers to agy-only, purging legacy drivers and orphaned catalog and tier bindings', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-01-01T00:00:00Z');
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 14),
    });
    let agyConfigBefore: Record<string, unknown> | undefined;
    try {
      previous.db.exec(`
        INSERT INTO model_providers (id, kind, display_name, created_at, updated_at)
          VALUES
            ('http-keep', 'http', 'HTTP Keep', 't0', 't0'),
            ('agy-keep', 'acp', 'AGY Keep', 't0', 't0'),
            ('gemini-old', 'acp', 'Gemini Old', 't0', 't0'),
            ('custom-old', 'acp', 'Custom Old', 't0', 't0'),
            ('acp-orphan', 'acp', 'ACP Orphan', 't0', 't0');

        INSERT INTO acp_provider_configs (
          provider_id, driver, command, args_json, auth_home, auth_status,
          account_label, env_encrypted, env_keys_json, env_hash, pure_chat,
          idle_timeout_ms, updated_at
        ) VALUES
          ('agy-keep', 'agy', 'agy', '["acp","--agent","qiandu-chat"]', 'secrets/acp/agy-keep', 'logged_in',
            'agy@example.test', 'v1:agy-ciphertext', '["AGY_TOKEN"]', 'agy-hash', 1, 900000, 't0'),
          ('gemini-old', 'gemini-cli', 'gemini', '["--acp"]', 'secrets/acp/gemini-old', 'logged_in',
            'gemini@example.test', 'v1:gemini-ciphertext', '["GEMINI_TOKEN"]', 'gemini-hash', 1, 900000, 't0'),
          ('custom-old', 'custom-acp', 'custom', '[]', 'secrets/acp/custom-old', 'logged_out',
            NULL, 'v1:custom-ciphertext', '[]', '', 1, 900000, 't0');

        INSERT INTO model_catalog (
          id, provider_id, model_id, display_name, tier, context_window, max_output,
          input_modalities_json, reasoning_levels_json, capability_source, enabled,
          sort_order, created_at, updated_at
        ) VALUES
          ('http-keep/model-http', 'http-keep', 'model-http', 'HTTP Model', 'standard', 4096, 1024, '["text"]', '["low"]', 'default', 1, 0, 't0', 't0'),
          ('agy-keep/gemini-2.5-pro', 'agy-keep', 'gemini-2.5-pro', 'Gemini', 'standard', 1000000, 65536, '["text","image"]', '["low","high"]', 'known', 1, 0, 't0', 't0'),
          ('gemini-old/gemini-2.5-pro', 'gemini-old', 'gemini-2.5-pro', 'Gemini', 'standard', 1000000, 65536, '["text"]', '["low"]', 'default', 0, 0, 't0', 't0'),
          ('custom-old/custom-model', 'custom-old', 'custom-model', 'Custom', 'fast', 8192, 1024, '["text"]', '[]', 'default', 0, 0, 't0', 't0');

        UPDATE tier_model_defaults
          SET explicit_binding = 1, catalog_model_id = 'http-keep/model-http',
              bound_model_id_snapshot = 'http-keep/model-http', updated_at = 't0'
          WHERE tier = 'fast';
        UPDATE tier_model_defaults
          SET explicit_binding = 1, catalog_model_id = 'agy-keep/gemini-2.5-pro',
              bound_model_id_snapshot = 'agy-keep/gemini-2.5-pro', updated_at = 't0'
          WHERE tier = 'standard';
        UPDATE tier_model_defaults
          SET explicit_binding = 1, catalog_model_id = 'gemini-old/gemini-2.5-pro',
              bound_model_id_snapshot = 'gemini-old/gemini-2.5-pro', updated_at = 't0'
          WHERE tier = 'deep';
      `);
      agyConfigBefore = previous.db
        .prepare('SELECT * FROM acp_provider_configs WHERE provider_id = ?')
        .get('agy-keep') as Record<string, unknown> | undefined;
    } finally {
      previous.close();
    }

    const current = openDatabase({ dataDir, clock });
    const { db } = current;
    try {
      expect(current.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(
        db.prepare('SELECT id FROM model_providers ORDER BY id').all(),
      ).toEqual([{ id: 'agy-keep' }, { id: 'http-keep' }]);
      expect(db.prepare('SELECT * FROM acp_provider_configs').all()).toEqual([
        agyConfigBefore,
      ]);
      expect(
        db.prepare('SELECT id FROM model_catalog ORDER BY id').all(),
      ).toEqual([
        { id: 'agy-keep/gemini-2.5-pro' },
        { id: 'http-keep/model-http' },
      ]);
      expect(
        db
          .prepare(
            `SELECT tier, catalog_model_id, explicit_binding, bound_model_id_snapshot
             FROM tier_model_defaults ORDER BY tier`,
          )
          .all(),
      ).toEqual([
        {
          tier: 'deep',
          catalog_model_id: null,
          explicit_binding: 1,
          bound_model_id_snapshot: 'gemini-old/gemini-2.5-pro',
        },
        {
          tier: 'fast',
          catalog_model_id: 'http-keep/model-http',
          explicit_binding: 1,
          bound_model_id_snapshot: 'http-keep/model-http',
        },
        {
          tier: 'standard',
          catalog_model_id: 'agy-keep/gemini-2.5-pro',
          explicit_binding: 1,
          bound_model_id_snapshot: 'agy-keep/gemini-2.5-pro',
        },
        {
          tier: 'vision',
          catalog_model_id: null,
          explicit_binding: 0,
          bound_model_id_snapshot: null,
        },
      ]);
      const tableSql = (
        db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'acp_provider_configs'",
          )
          .get() as { sql: string }
      ).sql;
      expect(tableSql).toContain("CHECK (driver IN ('agy'))");
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_acp_provider_configs_driver'",
          )
          .get(),
      ).toEqual({ name: 'idx_acp_provider_configs_driver' });

      db.prepare(
        `INSERT INTO model_providers (id, kind, display_name, created_at, updated_at)
         VALUES ('probe', 'acp', 'Probe', 't0', 't0')`,
      ).run();
      const insertProbe = db.prepare(
        `INSERT INTO acp_provider_configs (provider_id, driver, command, auth_home, updated_at)
         VALUES ('probe', ?, 'agy', 'secrets/acp/probe', 't0')`,
      );
      expect(() => insertProbe.run('gemini-cli')).toThrow(/CHECK/);
      expect(() => insertProbe.run('custom-acp')).toThrow(/CHECK/);
      expect(insertProbe.run('agy').changes).toBe(1);
      expect(() =>
        db
          .prepare(
            "UPDATE acp_provider_configs SET driver = 'gemini-cli' WHERE provider_id = 'probe'",
          )
          .run(),
      ).toThrow(/CHECK/);
      db.prepare("DELETE FROM model_providers WHERE id = 'probe'").run();

      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe(
        'ok',
      );

      // Re-running the migration on an already-migrated database is a safe no-op.
      const migration15 = DEFAULT_MIGRATIONS.find(
        (migration) => migration.version === 15,
      )!;
      db.exec('BEGIN IMMEDIATE;');
      try {
        migration15.up(db);
        db.exec('COMMIT;');
      } catch (error) {
        db.exec('ROLLBACK;');
        throw error;
      }
      expect(
        db.prepare('SELECT id FROM model_providers ORDER BY id').all(),
      ).toEqual([{ id: 'agy-keep' }, { id: 'http-keep' }]);
      expect(db.prepare('SELECT * FROM acp_provider_configs').all()).toEqual([
        agyConfigBefore,
      ]);
      expect(
        db
          .prepare(
            "SELECT catalog_model_id FROM tier_model_defaults WHERE tier = 'deep'",
          )
          .get(),
      ).toEqual({ catalog_model_id: null });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      current.close();
    }
  });

  it('migrates v15 to v16 by creating an empty AGY account pool when no legacy agy provider exists', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-01-01T00:00:00Z');
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 15),
    });
    try {
      previous.db.exec(`
        INSERT INTO model_providers (id, kind, display_name, created_at, updated_at)
          VALUES ('http-keep', 'http', 'HTTP Keep', 't0', 't0');
      `);
    } finally {
      previous.close();
    }

    const current = openDatabase({ dataDir, clock });
    const { db } = current;
    try {
      expect(current.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      const table = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'acp_provider_accounts'",
        )
        .get() as { readonly sql: string } | undefined;
      expect(table?.sql).toContain('STRICT');
      expect(table?.sql).toContain(
        'REFERENCES acp_provider_configs(provider_id) ON DELETE CASCADE',
      );
      expect(table?.sql).toContain(
        "CHECK (auth_status IN ('logged_out', 'logging_in', 'logged_in', 'expired'))",
      );
      expect(table?.sql).toContain('CHECK (is_active IN (0, 1))');
      expect(table?.sql).toContain('usage_snapshot_json TEXT');
      expect(table?.sql).toContain('usage_updated_at TEXT');
      const columns = (
        db.prepare('PRAGMA table_info(acp_provider_accounts)').all() as Array<{
          readonly name: string;
        }>
      ).map((column) => column.name);
      expect(columns).toEqual([
        'id',
        'provider_id',
        'nickname',
        'account_label',
        'auth_home',
        'auth_status',
        'is_active',
        'usage_snapshot_json',
        'usage_updated_at',
        'created_at',
        'updated_at',
      ]);
      const activeIndex = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_acp_provider_accounts_active'",
        )
        .get() as { readonly sql: string } | undefined;
      expect(activeIndex?.sql).toContain('UNIQUE');
      expect(activeIndex?.sql).toContain('WHERE is_active = 1');
      expect(db.prepare('SELECT * FROM acp_provider_accounts').all()).toEqual(
        [],
      );
      expect(
        db.prepare('SELECT id FROM model_providers ORDER BY id').all(),
      ).toEqual([{ id: 'http-keep' }]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe(
        'ok',
      );
    } finally {
      current.close();
    }
  });

  it('migrates a single legacy agy provider into an active account without changing config or bindings', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-01-01T00:00:00Z');
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 15),
    });
    let configBefore: Record<string, unknown> | undefined;
    try {
      previous.db.exec(`
        INSERT INTO model_providers (id, kind, display_name, created_at, updated_at)
          VALUES ('agy-one', 'acp', 'Legacy AGY', 't0', 't0');
        INSERT INTO acp_provider_configs (
          provider_id, driver, command, args_json, auth_home, auth_status,
          account_label, env_encrypted, env_keys_json, env_hash, pure_chat,
          idle_timeout_ms, updated_at
        ) VALUES (
          'agy-one', 'agy', 'agy', '["acp","--agent","qiandu-chat"]',
          'secrets/acp/agy-one', 'logged_in', 'one@example.test',
          'v1:fixture-ciphertext', '["AGY_TOKEN"]', 'agy-hash', 1, 900000, 't0'
        );
        INSERT INTO model_catalog (
          id, provider_id, model_id, display_name, tier, context_window, max_output,
          input_modalities_json, reasoning_levels_json, capability_source, enabled,
          sort_order, created_at, updated_at
        ) VALUES (
          'agy-one/gemini-pro', 'agy-one', 'gemini-pro', 'Gemini Pro', 'deep',
          1000000, 65536, '["text","image"]', '["low","high"]', 'manual', 1, 0, 't0', 't0'
        );
        UPDATE tier_model_defaults
          SET explicit_binding = 1, catalog_model_id = 'agy-one/gemini-pro',
              bound_model_id_snapshot = 'agy-one/gemini-pro', updated_at = 't0'
          WHERE tier = 'deep';
        INSERT INTO chat_threads (id, kind, title, model_id, created_at, updated_at)
          VALUES ('thread-one', 'free_chat', 'Thread', 'agy-one/gemini-pro', 't0', 't0');
        INSERT INTO model_usage_logs (
          id, provider_id, model_id, task_type, status, latency_ms, created_at
        ) VALUES ('usage-one', 'agy-one', 'gemini-pro', 'chat', 'succeeded', 12, 't0');
      `);
      configBefore = previous.db
        .prepare('SELECT * FROM acp_provider_configs WHERE provider_id = ?')
        .get('agy-one') as Record<string, unknown> | undefined;
    } finally {
      previous.close();
    }

    const current = openDatabase({ dataDir, clock });
    const { db } = current;
    try {
      expect(current.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      const accounts = db
        .prepare('SELECT * FROM acp_provider_accounts ORDER BY id')
        .all() as Array<Record<string, unknown>>;
      expect(accounts).toEqual([
        {
          id: 'acct-agy-one',
          provider_id: 'agy-one',
          nickname: null,
          account_label: 'one@example.test',
          auth_home: 'secrets/acp/agy-one',
          auth_status: 'logged_in',
          is_active: 1,
          usage_snapshot_json: null,
          usage_updated_at: null,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ]);
      expect(db.prepare('SELECT * FROM acp_provider_configs').all()).toEqual([
        configBefore,
      ]);
      expect(
        db.prepare('SELECT id FROM model_catalog ORDER BY id').all(),
      ).toEqual([{ id: 'agy-one/gemini-pro' }]);
      expect(
        db
          .prepare(
            "SELECT catalog_model_id, bound_model_id_snapshot FROM tier_model_defaults WHERE tier = 'deep'",
          )
          .get(),
      ).toEqual({
        catalog_model_id: 'agy-one/gemini-pro',
        bound_model_id_snapshot: 'agy-one/gemini-pro',
      });
      expect(
        db
          .prepare("SELECT model_id FROM chat_threads WHERE id = 'thread-one'")
          .get(),
      ).toEqual({ model_id: 'agy-one/gemini-pro' });
      expect(
        db
          .prepare(
            "SELECT provider_id, model_id FROM model_usage_logs WHERE id = 'usage-one'",
          )
          .get(),
      ).toEqual({ provider_id: 'agy-one', model_id: 'gemini-pro' });

      // Partial unique active index and auth status CHECK constraints are enforced.
      const insertAccount = db.prepare(
        `INSERT INTO acp_provider_accounts (
           id, provider_id, auth_home, auth_status, is_active, created_at, updated_at
         ) VALUES (?, 'agy-one', ?, ?, ?, 't1', 't1')`,
      );
      expect(() =>
        insertAccount.run(
          'acct-dup-active',
          'secrets/acp/dup',
          'logged_out',
          1,
        ),
      ).toThrow(/UNIQUE/);
      expect(() =>
        insertAccount.run('acct-bad-status', 'secrets/acp/bad', 'bogus', 0),
      ).toThrow(/CHECK/);
      expect(
        insertAccount.run(
          'acct-inactive',
          'secrets/acp/inactive',
          'logged_out',
          0,
        ).changes,
      ).toBe(1);

      // Re-running v16 on an already migrated database is a safe no-op.
      const migration16 = DEFAULT_MIGRATIONS.find(
        (migration) => migration.version === 16,
      )!;
      db.exec('BEGIN IMMEDIATE;');
      try {
        migration16.up(db, 't-replay');
        db.exec('COMMIT;');
      } catch (error) {
        db.exec('ROLLBACK;');
        throw error;
      }
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM acp_provider_accounts').get(),
      ).toEqual({ count: 2 });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe(
        'ok',
      );
    } finally {
      current.close();
    }
  });

  it('migrates multiple legacy agy providers into one canonical account pool with lossless catalog remapping', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-01-01T00:00:00Z');
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 15),
    });
    try {
      previous.db.exec(`
        INSERT INTO model_providers (
          id, kind, display_name, enabled, sort_order, created_at, updated_at
        ) VALUES
          ('http-keep', 'http', 'HTTP Keep', 1, 0, 't0', 't0'),
          ('agy-a', 'acp', 'Alpha Disabled', 0, 0, '2024-01-01', 't0'),
          ('agy-backup', 'acp', 'Backup Account', 1, 1, '2024-01-02', 't0'),
          ('agy-expired', 'acp', 'Expired External', 1, 2, '2024-01-04', 't0'),
          ('agy-main', 'acp', 'Main Account', 1, 5, '2024-01-03', 't0');

        INSERT INTO acp_provider_configs (
          provider_id, driver, command, args_json, auth_home, auth_status,
          account_label, env_encrypted, env_keys_json, env_hash, pure_chat,
          idle_timeout_ms, updated_at
        ) VALUES
          ('agy-a', 'agy', 'agy', '["acp","--agent","qiandu-chat"]',
            'secrets/acp/agy-a', 'logged_in', 'alpha@example.test', NULL, '[]', '', 1, 900000, 't0'),
          ('agy-backup', 'agy', 'agy', '["acp","--agent","qiandu-chat"]',
            'secrets/acp/agy-backup', 'logged_out', NULL, NULL, '[]', '', 1, 900000, 't0'),
          ('agy-expired', 'agy', 'agy', '["acp","--agent","qiandu-chat"]',
            '/mnt/external/agy-expired', 'expired', 'expired@example.test', NULL, '[]', '', 1, 900000, 't0'),
          ('agy-main', 'agy', 'agy', '["acp","--agent","qiandu-chat"]',
            'secrets/acp/agy-main', 'logged_in', 'main@example.test',
            'v1:fixture-ciphertext', '["AGY_TOKEN"]', 'agy-hash', 1, 900000, 't0');

        INSERT INTO model_catalog (
          id, provider_id, model_id, display_name, tier, context_window, max_output,
          input_modalities_json, reasoning_levels_json, capability_source, enabled,
          sort_order, created_at, updated_at
        ) VALUES
          ('http-keep/model-http', 'http-keep', 'model-http', 'HTTP Model', 'standard',
            4096, 1024, '["text"]', '["low"]', 'default', 1, 0, 't0', 't0'),
          ('agy-main/gemini-shared', 'agy-main', 'gemini-shared', 'Main Shared', 'deep',
            1000000, 65536, '["text","image"]', '["low","high"]', 'manual', 1, 1, 't1', 't1'),
          ('agy-backup/gemini-shared', 'agy-backup', 'gemini-shared', 'Backup Shared', 'standard',
            1000000, 32768, '["text"]', '["low"]', 'default', 0, 0, 't2', 't2'),
          ('agy-backup/gemini-backup-only', 'agy-backup', 'gemini-backup-only', 'Backup Only', 'fast',
            512000, 16384, '["text"]', '[]', 'known', 1, 2, 't3', 't3'),
          ('agy-expired/claude-expired', 'agy-expired', 'claude-expired', 'Expired Claude', 'standard',
            200000, 8192, '["text"]', '["high"]', 'default', 1, 0, 't4', 't4');

        UPDATE tier_model_defaults
          SET explicit_binding = 1, catalog_model_id = 'http-keep/model-http',
              bound_model_id_snapshot = 'http-keep/model-http', updated_at = 't0'
          WHERE tier = 'fast';
        UPDATE tier_model_defaults
          SET explicit_binding = 1, catalog_model_id = 'agy-backup/gemini-shared',
              bound_model_id_snapshot = 'agy-backup/gemini-shared', updated_at = 't0'
          WHERE tier = 'standard';
        UPDATE tier_model_defaults
          SET explicit_binding = 1, catalog_model_id = 'agy-expired/claude-expired',
              bound_model_id_snapshot = 'agy-expired/claude-expired', updated_at = 't0'
          WHERE tier = 'deep';
        UPDATE tier_model_defaults
          SET explicit_binding = 1, catalog_model_id = 'agy-backup/gemini-backup-only',
              bound_model_id_snapshot = 'agy-backup/gemini-backup-only', updated_at = 't0'
          WHERE tier = 'vision';

        INSERT INTO chat_threads (id, kind, title, model_id, created_at, updated_at)
        VALUES
          ('thread-collision', 'free_chat', 'Collision', 'agy-backup/gemini-shared', 't0', 't0'),
          ('thread-moved', 'free_chat', 'Moved', 'agy-expired/claude-expired', 't0', 't0'),
          ('thread-http', 'free_chat', 'HTTP', 'http-keep/model-http', 't0', 't0');

        INSERT INTO model_usage_logs (
          id, provider_id, model_id, task_type, status, latency_ms, created_at
        ) VALUES
          ('usage-collision', 'agy-backup', 'agy-backup/gemini-shared', 'chat', 'succeeded', 10, 't0'),
          ('usage-raw', 'agy-backup', 'gemini-shared', 'chat', 'succeeded', 11, 't0'),
          ('usage-backup-only', 'agy-backup', 'agy-backup/gemini-backup-only', 'chat', 'succeeded', 14, 't0'),
          ('usage-moved', 'agy-expired', 'agy-expired/claude-expired', 'chat', 'succeeded', 12, 't0'),
          ('usage-http', 'http-keep', 'model-http', 'chat', 'succeeded', 13, 't0');
      `);
    } finally {
      previous.close();
    }

    const current = openDatabase({ dataDir, clock });
    const { db } = current;
    try {
      expect(current.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(
        db.prepare('SELECT id FROM model_providers ORDER BY id').all(),
      ).toEqual([{ id: 'agy-main' }, { id: 'http-keep' }]);
      expect(
        db
          .prepare(
            'SELECT provider_id FROM acp_provider_configs ORDER BY provider_id',
          )
          .all(),
      ).toEqual([{ provider_id: 'agy-main' }]);

      const accounts = db
        .prepare(
          `SELECT id, provider_id, nickname, account_label, auth_home, auth_status,
                  is_active, usage_snapshot_json, usage_updated_at
           FROM acp_provider_accounts ORDER BY id`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(accounts).toEqual([
        {
          id: 'acct-agy-a',
          provider_id: 'agy-main',
          nickname: 'Alpha Disabled',
          account_label: 'alpha@example.test',
          auth_home: 'secrets/acp/agy-a',
          auth_status: 'logged_in',
          is_active: 0,
          usage_snapshot_json: null,
          usage_updated_at: null,
        },
        {
          id: 'acct-agy-backup',
          provider_id: 'agy-main',
          nickname: 'Backup Account',
          account_label: null,
          auth_home: 'secrets/acp/agy-backup',
          auth_status: 'logged_out',
          is_active: 0,
          usage_snapshot_json: null,
          usage_updated_at: null,
        },
        {
          id: 'acct-agy-expired',
          provider_id: 'agy-main',
          nickname: 'Expired External',
          account_label: 'expired@example.test',
          auth_home: '/mnt/external/agy-expired',
          auth_status: 'expired',
          is_active: 0,
          usage_snapshot_json: null,
          usage_updated_at: null,
        },
        {
          id: 'acct-agy-main',
          provider_id: 'agy-main',
          nickname: 'Main Account',
          account_label: 'main@example.test',
          auth_home: 'secrets/acp/agy-main',
          auth_status: 'logged_in',
          is_active: 1,
          usage_snapshot_json: null,
          usage_updated_at: null,
        },
      ]);

      const catalog = db
        .prepare(
          `SELECT id, provider_id, model_id, display_name, capability_source, enabled, sort_order
           FROM model_catalog ORDER BY id`,
        )
        .all();
      expect(catalog).toEqual([
        {
          id: 'agy-main/claude-expired',
          provider_id: 'agy-main',
          model_id: 'claude-expired',
          display_name: 'Expired Claude',
          capability_source: 'default',
          enabled: 1,
          sort_order: 0,
        },
        {
          id: 'agy-main/gemini-backup-only',
          provider_id: 'agy-main',
          model_id: 'gemini-backup-only',
          display_name: 'Backup Only',
          capability_source: 'known',
          enabled: 1,
          sort_order: 2,
        },
        {
          id: 'agy-main/gemini-shared',
          provider_id: 'agy-main',
          model_id: 'gemini-shared',
          display_name: 'Main Shared',
          capability_source: 'manual',
          enabled: 1,
          sort_order: 1,
        },
        {
          id: 'http-keep/model-http',
          provider_id: 'http-keep',
          model_id: 'model-http',
          display_name: 'HTTP Model',
          capability_source: 'default',
          enabled: 1,
          sort_order: 0,
        },
      ]);

      expect(
        db
          .prepare(
            `SELECT tier, catalog_model_id, explicit_binding, bound_model_id_snapshot
             FROM tier_model_defaults ORDER BY tier`,
          )
          .all(),
      ).toEqual([
        {
          tier: 'deep',
          catalog_model_id: 'agy-main/claude-expired',
          explicit_binding: 1,
          bound_model_id_snapshot: 'agy-main/claude-expired',
        },
        {
          tier: 'fast',
          catalog_model_id: 'http-keep/model-http',
          explicit_binding: 1,
          bound_model_id_snapshot: 'http-keep/model-http',
        },
        {
          tier: 'standard',
          catalog_model_id: 'agy-main/gemini-shared',
          explicit_binding: 1,
          bound_model_id_snapshot: 'agy-main/gemini-shared',
        },
        {
          tier: 'vision',
          catalog_model_id: 'agy-main/gemini-backup-only',
          explicit_binding: 1,
          bound_model_id_snapshot: 'agy-main/gemini-backup-only',
        },
      ]);

      expect(
        db.prepare('SELECT id, model_id FROM chat_threads ORDER BY id').all(),
      ).toEqual([
        { id: 'thread-collision', model_id: 'agy-main/gemini-shared' },
        { id: 'thread-http', model_id: 'http-keep/model-http' },
        { id: 'thread-moved', model_id: 'agy-main/claude-expired' },
      ]);

      expect(
        db
          .prepare(
            'SELECT id, provider_id, model_id FROM model_usage_logs ORDER BY id',
          )
          .all(),
      ).toEqual([
        {
          id: 'usage-backup-only',
          provider_id: 'agy-main',
          model_id: 'agy-main/gemini-backup-only',
        },
        {
          id: 'usage-collision',
          provider_id: 'agy-main',
          model_id: 'agy-main/gemini-shared',
        },
        {
          id: 'usage-http',
          provider_id: 'http-keep',
          model_id: 'model-http',
        },
        {
          id: 'usage-moved',
          provider_id: 'agy-main',
          model_id: 'agy-main/claude-expired',
        },
        { id: 'usage-raw', provider_id: 'agy-main', model_id: 'gemini-shared' },
      ]);

      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe(
        'ok',
      );

      // Deleting the canonical provider cascades to its account rows.
      db.prepare("DELETE FROM model_providers WHERE id = 'agy-main'").run();
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM acp_provider_accounts').get(),
      ).toEqual({ count: 0 });
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      current.close();
    }
  });

  it('upgrades v11 model bindings and chat history without losing related rows', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-01-01T00:00:00Z');
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 11),
    });
    function readState(db: DatabaseSync) {
      return {
        catalog: db.prepare('SELECT * FROM model_catalog').all(),
        tiers: db
          .prepare('SELECT * FROM tier_model_defaults ORDER BY tier')
          .all(),
        threads: db
          .prepare('SELECT rowid, * FROM chat_threads ORDER BY rowid')
          .all(),
        messages: db
          .prepare(
            'SELECT rowid, id, thread_id, role, content, citations_json, jump_cards_json, web_sources_json, model_meta_json, request_id, created_at FROM chat_messages ORDER BY rowid',
          )
          .all(),
        indexes: db
          .prepare(
            "SELECT sql FROM sqlite_schema WHERE name GLOB 'idx_chat_*' ORDER BY name",
          )
          .all(),
      };
    }
    let before;
    try {
      previous.db.exec(`
        INSERT INTO model_providers (id, kind, display_name, created_at, updated_at)
          VALUES ('provider', 'http', 'Test', 't1', 't2');
        INSERT INTO model_catalog (id, provider_id, model_id, display_name, context_window,
          max_output, input_modalities_json, reasoning_levels_json, created_at, updated_at)
          VALUES ('catalog', 'provider', 'model', 'Test', 4096, 512, '["text"]', '["max"]', 't1', 't2');
        UPDATE tier_model_defaults SET explicit_binding = 1, catalog_model_id = 'catalog',
          bound_model_id_snapshot = 'catalog', reasoning_level = 'max' WHERE tier = 'deep';
        INSERT INTO chat_threads (rowid, id, kind, title, model_id, reasoning_level, created_at, updated_at)
          VALUES (5, 'thread', 'free_chat', 'Title', 'model', 'high', 't1', 't2');
        INSERT INTO chat_messages (rowid, id, thread_id, role, content, request_id, model_meta_json, created_at)
          VALUES (7, 'question', 'thread', 'user', 'Q', 'request', NULL, 't2'),
                 (9, 'answer', 'thread', 'assistant', 'A', NULL, '{"level":"high"}', 't2');
      `);
      before = readState(previous.db);
    } finally {
      previous.close();
    }

    const current = openDatabase({ dataDir, clock });
    const { db } = current;
    try {
      expect(current.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
      expect(readState(db)).toEqual(before);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe(
        'ok',
      );
      for (const update of [
        db.prepare(
          "UPDATE tier_model_defaults SET reasoning_level = ? WHERE tier = 'deep'",
        ),
        db.prepare('UPDATE chat_threads SET reasoning_level = ?'),
      ]) {
        for (const level of [
          null,
          'minimum',
          'minimal',
          'low',
          'medium',
          'high',
          'xhigh',
          'max',
        ]) {
          expect(update.run(level).changes).toBe(1);
        }
        expect(() => update.run('invalid')).toThrow(/CHECK/);
      }
      db.exec(
        "DELETE FROM chat_threads WHERE id = 'thread'; DELETE FROM model_catalog WHERE id = 'catalog';",
      );
      expect(db.prepare('SELECT * FROM chat_messages').all()).toEqual([]);
      expect(
        db
          .prepare("SELECT * FROM tier_model_defaults WHERE tier = 'deep'")
          .get(),
      ).toMatchObject({
        catalog_model_id: null,
        bound_model_id_snapshot: 'catalog',
        explicit_binding: 1,
      });
    } finally {
      current.close();
    }
  });

  it.each([8, 10])(
    'snapshots v%i before upgrading and refuses downgrade',
    (version) => {
      const dataDir = initializeDataDir(makeTempDir());
      const clock = createManualClock('2026-01-01T00:00:00Z');
      const migrations = DEFAULT_MIGRATIONS.slice(0, version);
      const previous = openDatabase({ dataDir, clock, migrations });
      previous.db
        .prepare('UPDATE runtime_settings SET ai_enabled = 0 WHERE id = 1')
        .run();
      if (version === 10) seedInitialJudgment(previous.db, clock.toIsoString());
      previous.close();
      const current = openDatabase({ dataDir, clock });
      try {
        expect(current.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
        expect(current.snapshotPaths).toHaveLength(1);
        if (version === 10) {
          expect(initialJudgment(current.db)).toEqual({
            object_id: 'point',
            status: 'judged',
            object_version: 2,
            item_id: 'item',
            item_version: 1,
            due_at: '2026-01-09T00:00:00.000Z',
            rating: 'good',
            event_id: 'judgment',
            event_type: 'checkpoint',
            state_write: 1,
            reps: 1,
          });
          expect(
            current.db
              .prepare(
                'SELECT admitted_local_day,first_reviewed_at,baseline_easy FROM review_items',
              )
              .get(),
          ).toEqual({
            admitted_local_day: null,
            first_reviewed_at: null,
            baseline_easy: 0,
          });
        }
        expect(
          current.db
            .prepare(
              'SELECT ai_enabled, allow_answer_paste, target_retention, timezone FROM runtime_settings',
            )
            .get(),
        ).toEqual({
          ai_enabled: 0,
          allow_answer_paste: 0,
          target_retention: 0.8,
          timezone: 'UTC',
        });
        const snapshot = new DatabaseSync(
          join(dataDir.rootDir, current.snapshotPaths[0]!),
          { readOnly: true },
        );
        try {
          if (version === 10)
            expect(initialJudgment(snapshot)).toEqual(
              initialJudgment(current.db),
            );
          expect(
            snapshot.prepare('PRAGMA integrity_check').get()?.integrity_check,
          ).toBe('ok');
          expect(
            snapshot.prepare('PRAGMA user_version').get()?.user_version,
          ).toBe(version);
          expect(
            snapshot.prepare('SELECT * FROM runtime_settings').get(),
          ).toMatchObject({ ai_enabled: 0 });
          expect(
            snapshot
              .prepare(
                "SELECT name FROM sqlite_master WHERE name='review_sessions'",
              )
              .get(),
          ).toBeUndefined();
        } finally {
          snapshot.close();
        }
      } finally {
        current.close();
      }
      expect(() => openDatabase({ dataDir, clock, migrations })).toThrow(
        DatabaseDowngradeError,
      );
    },
  );

  it('initializes a fresh database with versioned migrations and records deterministic timestamps', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-14T08:00:00.000Z');

    const handle = openDatabase({ dataDir, clock });
    try {
      expect(handle.schemaVersion).toBe(25);
      expect(handle.dbRelativePath).toBe('db/qiandu.sqlite');
      expect(handle.snapshotPaths).toEqual([]);

      const rows = handle.db
        .prepare(
          'SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC',
        )
        .all() as Array<{ version: number; name: string; applied_at: string }>;

      expect(rows).toEqual([
        {
          version: 1,
          name: 'init_system_meta',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 2,
          name: '0002_auth_and_settings',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 3,
          name: 'http_model_gateway',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 4,
          name: 'library_and_parse_jobs',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 5,
          name: 'ocr_wordbox_layers',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 6,
          name: 'acp_providers',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 7,
          name: 'unified_notes_and_anchors',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 8,
          name: 'p1_cognitive_foundation',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 9,
          name: 'p2_reflective_notes_retrieval_chat',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 10,
          name: 'friendly_model_capability_sources',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 11,
          name: 'p3_review',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 12,
          name: 'expand_reasoning_levels_and_ocr_models',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 13,
          name: 'prep_timeout_and_reasoning_settings',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 14,
          name: 'section_kind_and_prep_ranges',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 15,
          name: 'acp_agy_only',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 16,
          name: 'acp_provider_accounts',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 17,
          name: 'streaming_thought',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 18,
          name: 'checkpoint_threads_and_messages',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 19,
          name: 'prep_strategy_chapter_switch_and_usage_detail',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 20,
          name: 'cognitive_archetype_review_freeze_and_graph_corrections',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 21,
          name: 'region_notes_quiz_workshop_and_book_syntheses',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 22,
          name: 'epub_reflow_page_blocks_and_device_pairing',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 23,
          name: 'multi_ocr_settings_and_async_jobs_ocr_stage',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 24,
          name: 'companion_dialogue_threads_and_messages',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
        {
          version: 25,
          name: 'chapter_prep_companion_lesson',
          applied_at: '2026-12-14T08:00:00.000Z',
        },
      ]);

      const tables = handle.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('owner_credential', 'auth_sessions', 'auth_pairing_tokens', 'password_reset_tokens', 'runtime_settings', 'model_providers', 'model_catalog', 'model_usage_logs', 'gateway_idempotency', 'books', 'book_pages', 'book_page_blocks', 'book_media_assets', 'book_chapters', 'async_jobs', 'parse_checkpoints', 'ocr_settings', 'book_page_word_boxes', 'ocr_job_targets', 'acp_provider_accounts', 'acp_provider_configs', 'tier_model_defaults', 'chapter_prep_states', 'reading_units', 'reading_progress', 'learning_sessions', 'learning_events', 'knowledge_objects', 'knowledge_edges', 'argument_clusters', 'questions', 'review_items', 'review_logs', 'note_ai_drafts', 'book_chunks', 'embedding_settings', 'embedding_index_state', 'chunk_embeddings', 'note_embeddings', 'web_search_providers', 'chat_threads', 'chat_messages', 'checkpoint_threads', 'checkpoint_messages', 'companion_threads', 'companion_messages', 'review_freeze_logs', 'graph_corrections', 'book_syntheses', 'quiz_sessions', 'quiz_items') ORDER BY name ASC",
        )
        .all() as Array<{ name: string }>;

      expect(tables.map((t) => t.name)).toEqual([
        'acp_provider_accounts',
        'acp_provider_configs',
        'argument_clusters',
        'async_jobs',
        'auth_pairing_tokens',
        'auth_sessions',
        'book_chapters',
        'book_chunks',
        'book_media_assets',
        'book_page_blocks',
        'book_page_word_boxes',
        'book_pages',
        'book_syntheses',
        'books',
        'chapter_prep_states',
        'chat_messages',
        'chat_threads',
        'checkpoint_messages',
        'checkpoint_threads',
        'chunk_embeddings',
        'companion_messages',
        'companion_threads',
        'embedding_index_state',
        'embedding_settings',
        'gateway_idempotency',
        'graph_corrections',
        'knowledge_edges',
        'knowledge_objects',
        'learning_events',
        'learning_sessions',
        'model_catalog',
        'model_providers',
        'model_usage_logs',
        'note_ai_drafts',
        'note_embeddings',
        'ocr_job_targets',
        'ocr_settings',
        'owner_credential',
        'parse_checkpoints',
        'password_reset_tokens',
        'questions',
        'quiz_items',
        'quiz_sessions',
        'reading_progress',
        'reading_units',
        'review_freeze_logs',
        'review_items',
        'review_logs',
        'runtime_settings',
        'tier_model_defaults',
        'web_search_providers',
      ]);
      for (const table of tables.map((entry) => entry.name)) {
        expect(
          (
            handle.db
              .prepare('SELECT sql FROM sqlite_master WHERE name = ?')
              .get(table) as { sql: string }
          ).sql,
        ).toContain('STRICT');
      }
      expect(
        handle.db.prepare('SELECT * FROM embedding_settings').get(),
      ).toMatchObject({
        id: 1,
        enabled: 0,
        is_local: 0,
      });
      expect(
        handle.db.prepare('SELECT * FROM embedding_index_state').get(),
      ).toMatchObject({
        id: 1,
        status: 'idle',
      });
      expect(
        handle.db
          .prepare(
            'SELECT allow_ai_read_notes, auto_classify_notes, research_enhanced_mode FROM runtime_settings WHERE id=1',
          )
          .get(),
      ).toEqual({
        allow_ai_read_notes: 0,
        auto_classify_notes: 1,
        research_enhanced_mode: 0,
      });
      handle.db
        .prepare(
          "INSERT INTO notes_fts (note_id, book_id, body_tokens, quote_tokens) VALUES ('n','b','a','b'), ('n2','b','c','b')",
        )
        .run();
      expect(
        handle.db
          .prepare(
            `SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'body_tokens : ("a" OR "b")'`,
          )
          .all(),
      ).toEqual([{ note_id: 'n' }]);
    } finally {
      handle.close();
    }
  });

  it('automatically takes a consistent pre-upgrade snapshot before applying new migrations', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-14T08:00:00.000Z');

    const v1Migrations: DatabaseMigration[] = [
      {
        version: 1,
        name: 'create_notes_seed',
        up(db) {
          db.exec(`
            CREATE TABLE seed_items (
              id TEXT PRIMARY KEY,
              title TEXT NOT NULL
            );
          `);
        },
      },
    ];

    const v1Handle = openDatabase({
      dataDir,
      clock,
      migrations: v1Migrations,
    });
    v1Handle.db
      .prepare('INSERT INTO seed_items (id, title) VALUES (?, ?)')
      .run('item-1', 'Warm Paper');
    v1Handle.close();

    clock.advanceBy(60 * 60 * 1000);

    const v2Migrations: DatabaseMigration[] = [
      ...v1Migrations,
      {
        version: 2,
        name: 'add_subtitle_column',
        up(db) {
          db.exec(`
            ALTER TABLE seed_items ADD COLUMN subtitle TEXT NOT NULL DEFAULT '';
            UPDATE seed_items SET subtitle = 'upgraded' WHERE id = 'item-1';
          `);
        },
      },
    ];

    const v2Handle = openDatabase({
      dataDir,
      clock,
      migrations: v2Migrations,
    });
    try {
      expect(v2Handle.schemaVersion).toBe(2);
      expect(v2Handle.snapshotPaths).toHaveLength(1);

      const snapshotRel = v2Handle.snapshotPaths[0]!;
      expect(snapshotRel).toBe(
        'db/snapshots/qiandu-v1-to-v2-20261214T090000Z.sqlite',
      );
      const snapshotAbs = join(dataDir.rootDir, snapshotRel);
      expect(existsSync(snapshotAbs)).toBe(true);

      // Verify snapshot holds pre-upgrade v1 schema & original row.
      const snapDb = new DatabaseSync(snapshotAbs, { readOnly: true });
      try {
        const snapVersion = snapDb.prepare('PRAGMA user_version').get() as {
          user_version: number;
        };
        expect(snapVersion.user_version).toBe(1);
        const snapRow = snapDb
          .prepare('SELECT id, title FROM seed_items WHERE id = ?')
          .get('item-1');
        expect(snapRow).toEqual({ id: 'item-1', title: 'Warm Paper' });
      } finally {
        snapDb.close();
      }

      // Verify live DB now has v2 schema & updated row.
      const liveRow = v2Handle.db
        .prepare('SELECT id, title, subtitle FROM seed_items WHERE id = ?')
        .get('item-1');
      expect(liveRow).toEqual({
        id: 'item-1',
        title: 'Warm Paper',
        subtitle: 'upgraded',
      });
    } finally {
      v2Handle.close();
    }

    // Re-opening at v2 does not create an extra snapshot.
    clock.advanceBy(5 * 60 * 1000);
    const reopen = openDatabase({
      dataDir,
      clock,
      migrations: v2Migrations,
    });
    try {
      expect(reopen.schemaVersion).toBe(2);
      expect(reopen.snapshotPaths).toEqual([]);
      const files = readdirSync(join(dataDir.zonePath('db'), 'snapshots'));
      expect(files).toHaveLength(1);
    } finally {
      reopen.close();
    }
  });

  it('rolls back a failed upgrade transaction while keeping the pre-upgrade snapshot intact', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-14T10:00:00.000Z');

    const v1: DatabaseMigration[] = [
      {
        version: 1,
        name: 'init_items',
        up(db) {
          db.exec('CREATE TABLE items (id TEXT PRIMARY KEY);');
        },
      },
    ];

    const first = openDatabase({ dataDir, clock, migrations: v1 });
    first.db.prepare('INSERT INTO items (id) VALUES (?)').run('keep-me');
    first.close();

    clock.advanceBy(1000);

    const failingV2: DatabaseMigration[] = [
      ...v1,
      {
        version: 2,
        name: 'broken_migration',
        up(db) {
          db.exec('CREATE TABLE partial_table (id TEXT PRIMARY KEY);');
          throw new Error('simulated migration failure');
        },
      },
    ];

    expect(() =>
      openDatabase({ dataDir, clock, migrations: failingV2 }),
    ).toThrow('simulated migration failure');

    // Snapshot was still created before the failed upgrade.
    const snapshots = readdirSync(join(dataDir.zonePath('db'), 'snapshots'));
    expect(snapshots).toHaveLength(1);

    // Live DB rolled back cleanly to v1.
    const recovered = openDatabase({ dataDir, clock, migrations: v1 });
    try {
      expect(recovered.schemaVersion).toBe(1);
      const partial = recovered.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partial_table'",
        )
        .get();
      expect(partial).toBeUndefined();
      const row = recovered.db
        .prepare('SELECT id FROM items WHERE id = ?')
        .get('keep-me');
      expect(row).toEqual({ id: 'keep-me' });
    } finally {
      recovered.close();
    }
  });

  it('refuses to start when database schema version is newer than supported app version', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-14T12:00:00.000Z');

    const v2Migrations: DatabaseMigration[] = [
      {
        version: 1,
        name: 'v1_base',
        up(db) {
          db.exec('CREATE TABLE base (id TEXT PRIMARY KEY);');
        },
      },
      {
        version: 2,
        name: 'v2_extra',
        up(db) {
          db.exec('CREATE TABLE extra (id TEXT PRIMARY KEY);');
        },
      },
    ];

    const newer = openDatabase({
      dataDir,
      clock,
      migrations: v2Migrations,
    });
    newer.close();

    const olderMigrations = v2Migrations.slice(0, 1);

    let caught: unknown;
    try {
      openDatabase({ dataDir, clock, migrations: olderMigrations });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DatabaseDowngradeError);
    if (caught instanceof DatabaseDowngradeError) {
      expect(caught.databaseVersion).toBe(2);
      expect(caught.supportedVersion).toBe(1);
    }
  });

  it('indexes two-character CJK bigram tokens in the v9 FTS5 tables', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const handle = openDatabase({
      dataDir,
      clock: createManualClock('2026-12-14T08:00:00.000Z'),
    });
    try {
      handle.db
        .prepare(
          "INSERT INTO book_chunks_fts (chunk_id, book_id, tokens) VALUES ('c1', 'b1', '阅读 读体 体悟')",
        )
        .run();
      expect(
        handle.db
          .prepare(
            'SELECT chunk_id FROM book_chunks_fts WHERE book_chunks_fts MATCH \'tokens : "读体"\'',
          )
          .get(),
      ).toEqual({ chunk_id: 'c1' });
      expect(() =>
        handle.db
          .prepare(
            'SELECT chunk_id FROM book_chunks_fts WHERE book_chunks_fts MATCH \'tokens : "OR"\'',
          )
          .get(),
      ).not.toThrow();
    } finally {
      handle.close();
    }
  });
  it('migrates v18 to v19 with prep_strategy, prep_enabled backfill, usage log columns and indexes', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T00:00:00.000Z');
    const v18Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 18);
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: v18Migrations,
    });
    try {
      expect(previous.schemaVersion).toBe(18);
      previous.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b1', 'h1', 'Book 1', 'b1.pdf', 100, 'books/b1.pdf', 'cognitive', 1, 20, 'readable', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      const insertChapter = previous.db.prepare(
        `INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, section_kind, created_at)
         VALUES (?, 'b1', ?, ?, 1, 1, 5, '1', '5', 'outline', 1.0, ?, '2026-12-27T00:00:00Z')`,
      );
      insertChapter.run('ch-content', 0, '正文第一章', 'content');
      insertChapter.run('ch-front', 1, '前言', 'front_matter');
      insertChapter.run('ch-toc', 2, '目录', 'toc');
      insertChapter.run('ch-back', 3, '后记', 'back_matter');
      // Historical log referencing a deleted/absent book must survive v19 migration without FK failure.
      previous.db
        .prepare(
          `INSERT INTO model_usage_logs (id, request_id, provider_id, model_id, task_type, status, latency_ms, input_tokens, output_tokens, created_at)
           VALUES ('log-old', 'req-old', 'prov-1', 'm1', 'prep', 'succeeded', 100, 10, 20, '2026-12-26T00:00:00Z')`,
        )
        .run();
    } finally {
      previous.close();
    }

    const v19Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 19);
    const upgraded = openDatabase({
      dataDir,
      clock,
      migrations: v19Migrations,
    });
    try {
      expect(upgraded.schemaVersion).toBe(19);
      expect(upgraded.db.prepare('PRAGMA user_version').get()).toEqual({
        user_version: 19,
      });
      expect(
        upgraded.db
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version = 19',
          )
          .get(),
      ).toEqual({
        version: 19,
        name: 'prep_strategy_chapter_switch_and_usage_detail',
      });

      const book = upgraded.db
        .prepare("SELECT prep_strategy FROM books WHERE id = 'b1'")
        .get();
      expect(book).toEqual({ prep_strategy: 'progressive' });
      expect(() =>
        upgraded.db
          .prepare("UPDATE books SET prep_strategy = 'invalid' WHERE id = 'b1'")
          .run(),
      ).toThrow(/CHECK/);
      expect(
        upgraded.db
          .prepare(
            "UPDATE books SET prep_strategy = 'full_book' WHERE id = 'b1'",
          )
          .run().changes,
      ).toBe(1);

      const chapters = upgraded.db
        .prepare(
          "SELECT id, section_kind, prep_enabled FROM book_chapters WHERE book_id = 'b1' ORDER BY chapter_index",
        )
        .all();
      expect(chapters).toEqual([
        { id: 'ch-content', section_kind: 'content', prep_enabled: 1 },
        { id: 'ch-front', section_kind: 'front_matter', prep_enabled: 0 },
        { id: 'ch-toc', section_kind: 'toc', prep_enabled: 0 },
        { id: 'ch-back', section_kind: 'back_matter', prep_enabled: 0 },
      ]);
      expect(() =>
        upgraded.db
          .prepare(
            "UPDATE book_chapters SET prep_enabled = 2 WHERE id = 'ch-content'",
          )
          .run(),
      ).toThrow(/CHECK/);

      const logCols = (
        upgraded.db
          .prepare('PRAGMA table_info(model_usage_logs)')
          .all() as Array<{ name: string }>
      ).map((col) => col.name);
      expect(logCols).toEqual(
        expect.arrayContaining([
          'book_id',
          'sub_task',
          'error_detail_redacted',
        ]),
      );
      expect(
        upgraded.db
          .prepare(
            "SELECT id, book_id, sub_task, error_detail_redacted FROM model_usage_logs WHERE id = 'log-old'",
          )
          .get(),
      ).toEqual({
        id: 'log-old',
        book_id: null,
        sub_task: null,
        error_detail_redacted: null,
      });

      const indexes = (
        upgraded.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'model_usage_logs'",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          'idx_usage_logs_book_created',
          'idx_usage_logs_task_created',
        ]),
      );
    } finally {
      upgraded.close();
    }

    // Reopening does not re-run v19 or create another snapshot.
    const reopened = openDatabase({
      dataDir,
      clock,
      migrations: v19Migrations,
    });
    try {
      expect(reopened.schemaVersion).toBe(19);
      expect(reopened.snapshotPaths).toHaveLength(0);
    } finally {
      reopened.close();
    }
  });

  it('opens an empty database at schema v20 with v20 columns, tables, and partial indexes', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T02:00:00.000Z');
    const v20Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 20);
    const handle = openDatabase({
      dataDir,
      clock,
      migrations: v20Migrations,
    });
    try {
      expect(handle.schemaVersion).toBe(20);
      expect(handle.db.prepare('PRAGMA user_version').get()).toEqual({
        user_version: 20,
      });
      expect(
        handle.db
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version = 20',
          )
          .get(),
      ).toEqual({
        version: 20,
        name: 'cognitive_archetype_review_freeze_and_graph_corrections',
      });
    } finally {
      handle.close();
    }
  });

  it('migrates v19 to v20 preserving legacy rows and enforcing CHECK, FK cascade, partial indexes, and no answer_mode CHECK', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T02:00:00.000Z');
    const v19Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 19);
    let legacyBook: Record<string, unknown> | undefined;
    let legacyChapterPrep: Record<string, unknown> | undefined;
    let legacyEvent: Record<string, unknown> | undefined;
    let legacySettings: Record<string, unknown> | undefined;
    let legacyReviewItem: Record<string, unknown> | undefined;

    const previous = openDatabase({
      dataDir,
      clock,
      migrations: v19Migrations,
    });
    try {
      expect(previous.schemaVersion).toBe(19);
      previous.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b1', 'h1', 'Book 1', 'b1.pdf', 100, 'books/b1.pdf', 'cognitive', 1, 20, 'readable', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, section_kind, created_at)
           VALUES ('ch1', 'b1', 0, '第一章', 1, 1, 10, '1', '10', 'outline', 1.0, 'content', '2026-12-27T00:00:00Z')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO chapter_prep_states (chapter_id, book_id, status, total_clusters, usable_clusters, total_objects, updated_at)
           VALUES ('ch1', 'b1', 'ready', 1, 1, 1, '2026-12-27T00:00:00Z')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO knowledge_objects (id, book_id, chapter_id, object_type, statement, anchors_json, status, created_at, updated_at)
           VALUES ('ko1', 'b1', 'ch1', 'claim', '示例观点', '[]', 'judged', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO review_items (id, book_id, knowledge_object_id, fsrs_state_json, due_at, created_at, updated_at)
           VALUES ('ri1', 'b1', 'ko1', '{"reps":1}', '2026-12-28T00:00:00Z', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO learning_events (id, book_id, chapter_id, object_ids_json, event_type, trigger_reason, question_snapshot_json, answer_text, answer_mode, started_at, local_day, created_at)
           VALUES ('le1', 'b1', 'ch1', '["ko1"]', 'checkpoint', 'cluster_end', '{}', '作答', 'free_text', '2026-12-27T00:00:00Z', '2026-12-27', '2026-12-27T00:00:00Z')`,
        )
        .run();
      // runtime_settings id=1 is pre-seeded by an earlier migration; update its timestamp to assert it stays unchanged.
      previous.db
        .prepare(
          `UPDATE runtime_settings SET updated_at = '2026-12-27T00:00:00Z' WHERE id = 1`,
        )
        .run();

      legacyBook = previous.db
        .prepare("SELECT * FROM books WHERE id = 'b1'")
        .get();
      legacyChapterPrep = previous.db
        .prepare("SELECT * FROM chapter_prep_states WHERE chapter_id = 'ch1'")
        .get();
      legacyEvent = previous.db
        .prepare("SELECT * FROM learning_events WHERE id = 'le1'")
        .get();
      legacySettings = previous.db
        .prepare('SELECT * FROM runtime_settings WHERE id = 1')
        .get();
      legacyReviewItem = previous.db
        .prepare("SELECT * FROM review_items WHERE id = 'ri1'")
        .get();
    } finally {
      previous.close();
    }

    const v20Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 20);
    const upgraded = openDatabase({
      dataDir,
      clock,
      migrations: v20Migrations,
    });
    try {
      expect(upgraded.schemaVersion).toBe(20);
      expect(upgraded.snapshotPaths).toHaveLength(1);

      expect(
        upgraded.db.prepare("SELECT * FROM books WHERE id = 'b1'").get(),
      ).toEqual({
        ...legacyBook,
        cognitive_archetype: 'general',
        archetype_confirmed: 0,
      });
      expect(
        upgraded.db
          .prepare("SELECT * FROM chapter_prep_states WHERE chapter_id = 'ch1'")
          .get(),
      ).toEqual({
        ...legacyChapterPrep,
        pre_reading_map_json: null,
      });
      expect(
        upgraded.db
          .prepare("SELECT * FROM learning_events WHERE id = 'le1'")
          .get(),
      ).toEqual({
        ...legacyEvent,
        takeaway_json: null,
      });
      expect(
        upgraded.db
          .prepare('SELECT * FROM runtime_settings WHERE id = 1')
          .get(),
      ).toEqual({
        ...legacySettings,
        vacation_paused_at: null,
        backlog_soft_landing_until_day: null,
      });
      expect(
        upgraded.db
          .prepare("SELECT * FROM review_items WHERE id = 'ri1'")
          .get(),
      ).toEqual({
        ...legacyReviewItem,
        postponed_until_at: null,
      });

      // CHECK constraints on books
      expect(() =>
        upgraded.db
          .prepare(
            "UPDATE books SET cognitive_archetype = 'poetry' WHERE id = 'b1'",
          )
          .run(),
      ).toThrow(/CHECK/);
      expect(() =>
        upgraded.db
          .prepare("UPDATE books SET archetype_confirmed = 2 WHERE id = 'b1'")
          .run(),
      ).toThrow(/CHECK/);
      expect(
        upgraded.db
          .prepare(
            "UPDATE books SET cognitive_archetype = 'system_tech', archetype_confirmed = 1 WHERE id = 'b1'",
          )
          .run().changes,
      ).toBe(1);

      // CHECK constraints on review_freeze_logs
      expect(() =>
        upgraded.db
          .prepare(
            `INSERT INTO review_freeze_logs (id, action_kind, scope, shifted_days, created_at)
             VALUES ('f1', 'x', 'all', 0, '2026-12-27T02:00:00Z')`,
          )
          .run(),
      ).toThrow(/CHECK/);
      expect(() =>
        upgraded.db
          .prepare(
            `INSERT INTO review_freeze_logs (id, action_kind, scope, shifted_days, created_at)
             VALUES ('f2', 'pause_start', 'x', 0, '2026-12-27T02:00:00Z')`,
          )
          .run(),
      ).toThrow(/CHECK/);
      expect(() =>
        upgraded.db
          .prepare(
            `INSERT INTO review_freeze_logs (id, action_kind, scope, shifted_days, created_at)
             VALUES ('f3', 'pause_resume', 'all', 366, '2026-12-27T02:00:00Z')`,
          )
          .run(),
      ).toThrow(/CHECK/);
      expect(
        upgraded.db
          .prepare(
            `INSERT INTO review_freeze_logs (id, action_kind, scope, book_id, shifted_days, affected_items, note, created_at)
             VALUES ('f-ok', 'postpone_due', 'book', 'b1', 7, 1, 'vacation', '2026-12-27T02:00:00Z')`,
          )
          .run().changes,
      ).toBe(1);

      // CHECK constraints and FK ON DELETE CASCADE on graph_corrections
      expect(() =>
        upgraded.db
          .prepare(
            `INSERT INTO graph_corrections (id, book_id, action_type, target_layer, target_id, anchor_fingerprint_json, payload_json, created_at)
             VALUES ('gc1', 'b1', 'restore', 'l1', 'c1', '{}', '{}', '2026-12-27T02:00:00Z')`,
          )
          .run(),
      ).toThrow(/CHECK/);
      expect(() =>
        upgraded.db
          .prepare(
            `INSERT INTO graph_corrections (id, book_id, action_type, target_layer, target_id, anchor_fingerprint_json, payload_json, created_at)
             VALUES ('gc2', 'b1', 'hide_node', 'l3', 'c1', '{}', '{}', '2026-12-27T02:00:00Z')`,
          )
          .run(),
      ).toThrow(/CHECK/);
      expect(() =>
        upgraded.db
          .prepare(
            `INSERT INTO graph_corrections (id, book_id, action_type, target_layer, target_id, anchor_fingerprint_json, payload_json, review_status, created_at)
             VALUES ('gc3', 'b1', 'hide_node', 'l2', 'ko1', '{}', '{}', 'pending', '2026-12-27T02:00:00Z')`,
          )
          .run(),
      ).toThrow(/CHECK/);
      upgraded.db
        .prepare(
          `INSERT INTO graph_corrections (id, book_id, action_type, target_layer, target_id, anchor_fingerprint_json, payload_json, created_at)
           VALUES ('gc-ok', 'b1', 'hide_node', 'l2', 'ko1', '{}', '{}', '2026-12-27T02:00:00Z')`,
        )
        .run();

      // Partial indexes exist with WHERE clauses
      const takeawayIndex = upgraded.db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_learning_events_book_takeaway'",
        )
        .get() as { name: string; sql: string } | undefined;
      expect(takeawayIndex?.name).toBe('idx_learning_events_book_takeaway');
      expect(takeawayIndex?.sql).toMatch(/WHERE takeaway_json IS NOT NULL/i);

      const correctionIndex = upgraded.db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_graph_corrections_book_active'",
        )
        .get() as { name: string; sql: string } | undefined;
      expect(correctionIndex?.name).toBe('idx_graph_corrections_book_active');
      expect(correctionIndex?.sql).toMatch(/WHERE revoked_at IS NULL/i);

      // Q12A: learning_events.answer_mode remains TEXT NOT NULL DEFAULT 'free_text' with no DB CHECK
      const answerModeCol = (
        upgraded.db
          .prepare('PRAGMA table_info(learning_events)')
          .all() as Array<{
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
        }>
      ).find((col) => col.name === 'answer_mode');
      expect(answerModeCol).toMatchObject({
        name: 'answer_mode',
        type: 'TEXT',
        notnull: 1,
        dflt_value: "'free_text'",
      });
      const eventsTableSql = (
        upgraded.db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'learning_events'",
          )
          .get() as { sql: string }
      ).sql;
      expect(eventsTableSql).not.toMatch(/CHECK\s*\(\s*answer_mode/i);

      // Deleting the book cascades to graph_corrections
      upgraded.db.prepare("DELETE FROM books WHERE id = 'b1'").run();
      expect(
        upgraded.db
          .prepare("SELECT id FROM graph_corrections WHERE id = 'gc-ok'")
          .get(),
      ).toBeUndefined();
    } finally {
      upgraded.close();
    }
  });

  it('validates learning_events.answer_mode via shared contract helpers without a DB CHECK', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T02:00:00.000Z');
    const handle = openDatabase({ dataDir, clock });
    try {
      handle.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b1', 'h1', 'Book 1', 'b1.pdf', 100, 'books/b1.pdf', 'cognitive', 1, 20, 'readable', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      const insertEvent = handle.db.prepare(
        `INSERT INTO learning_events (id, book_id, object_ids_json, event_type, trigger_reason, question_snapshot_json, answer_mode, started_at, local_day, created_at)
         VALUES (?, 'b1', '[]', 'pre_reading', 'manual', '{}', ?, '2026-12-27T00:00:00Z', '2026-12-27', '2026-12-27T00:00:00Z')`,
      );
      const writeValidated = (id: string, rawMode: string) => {
        insertEvent.run(id, assertAnswerMode(rawMode));
      };

      // 'typed' is normalized to 'free_text' before persisting
      writeValidated('le-typed', 'typed');
      expect(
        handle.db
          .prepare(
            "SELECT answer_mode FROM learning_events WHERE id = 'le-typed'",
          )
          .get(),
      ).toEqual({ answer_mode: 'free_text' });

      // Invalid value is rejected at the service boundary without inserting a row
      const countBefore = (
        handle.db
          .prepare('SELECT COUNT(*) AS count FROM learning_events')
          .get() as { count: number }
      ).count;
      expect(() => writeValidated('le-invalid', 'foo')).toThrow(/answer_mode/);
      const countAfter = (
        handle.db
          .prepare('SELECT COUNT(*) AS count FROM learning_events')
          .get() as { count: number }
      ).count;
      expect(countAfter).toBe(countBefore);

      // All 8 canonical values are accepted; distinct set has at most 8 values
      ANSWER_MODES.forEach((mode, idx) => {
        writeValidated(`le-mode-${idx}`, mode);
      });
      const distinctModes = (
        handle.db
          .prepare(
            'SELECT DISTINCT answer_mode FROM learning_events ORDER BY answer_mode',
          )
          .all() as Array<{ answer_mode: string }>
      ).map((row) => row.answer_mode);
      expect(distinctModes.length).toBeLessThanOrEqual(8);
      expect(distinctModes).toEqual([...ANSWER_MODES].sort());

      // Legacy raw 'typed' row is allowed at DB layer (no CHECK) and normalizes on read
      insertEvent.run('le-legacy-typed', 'typed');
      const legacyRow = handle.db
        .prepare(
          "SELECT answer_mode FROM learning_events WHERE id = 'le-legacy-typed'",
        )
        .get() as { answer_mode: string };
      expect(normalizeAnswerMode(legacyRow.answer_mode)).toBe('free_text');
    } finally {
      handle.close();
    }
  });

  it('migrates v20 to v21 preserving notes rowid gaps, child rows, FTS sync, and reinstalling TEMP triggers', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T06:00:00.000Z');
    const v20Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 20);

    const previous = openDatabase({
      dataDir,
      clock,
      migrations: v20Migrations,
    });
    try {
      expect(previous.schemaVersion).toBe(20);
      previous.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b1', 'h1', 'Book 1', 'b1.pdf', 100, 'books/b1.pdf', 'cognitive', 1, 20, 'readable', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, section_kind, created_at)
           VALUES ('ch1', 'b1', 0, '第一章', 1, 1, 10, '1', '10', 'outline', 1.0, 'content', '2026-12-27T00:00:00Z')`,
        )
        .run();

      const insertNote = previous.db.prepare(
        `INSERT INTO notes (
           id, book_id, type, body, category, anchor_kind, physical_page, printed_page,
           layer_type, start_offset, end_offset, quote, chapter_id, category_source,
           last_ai_body_snapshot, last_ai_processed_at, created_at, updated_at
         ) VALUES (?, 'b1', 'margin', ?, 'question', 'quote', 1, '1', 'native', 0, 5, 'hello', 'ch1', 'manual', 'snap', '2026-12-27T01:00:00Z', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
      );
      insertNote.run('n1', 'alpha note body');
      insertNote.run('n2', 'beta deleted body');
      insertNote.run('n3', 'gamma deleted body');
      insertNote.run('n4', 'delta surviving body');
      insertNote.run('n5', 'epsilon backfill body');

      const insertDraft = previous.db.prepare(
        `INSERT INTO note_ai_drafts (note_id, book_id, category, title, summary, created_at, updated_at)
         VALUES (?, 'b1', 'question', ?, 'summary', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
      );
      const insertEmbedding = previous.db.prepare(
        `INSERT INTO note_embeddings (note_id, book_id, config_fingerprint, dimensions, content_hash, includes_quote, vector, updated_at)
         VALUES (?, 'b1', 'fp1', 4, ?, 1, ?, '2026-12-27T00:00:00Z')`,
      );
      for (const id of ['n1', 'n4', 'n5']) {
        insertDraft.run(id, `title-${id}`);
        insertEmbedding.run(id, `hash-${id}`, Buffer.from([1, 2, 3, 4]));
      }

      // Populate notes_fts with n1 and n4, deliberately omit n5 (missing row), and add an orphan row.
      const insertFts = previous.db.prepare(
        'INSERT INTO notes_fts (note_id, book_id, body_tokens, quote_tokens) VALUES (?, ?, ?, ?)',
      );
      insertFts.run('n1', 'b1', 'alpha note body', 'hello');
      insertFts.run('n4', 'b1', 'delta surviving body', 'hello');
      insertFts.run('n-orphan', 'b1', 'orphan ghost token', 'ghost');

      // Physically delete n2 and n3 to create rowid gap [1, 4, 5].
      previous.db.exec("DELETE FROM notes WHERE id IN ('n2', 'n3')");
      const beforeRows = previous.db
        .prepare('SELECT rowid, id FROM notes ORDER BY rowid ASC')
        .all() as Array<{ rowid: number; id: string }>;
      expect(beforeRows).toEqual([
        { rowid: 1, id: 'n1' },
        { rowid: 4, id: 'n4' },
        { rowid: 5, id: 'n5' },
      ]);
    } finally {
      previous.close();
    }

    const upgraded = openDatabase({ dataDir, clock });
    try {
      expect(LATEST_SCHEMA_VERSION).toBe(25);
      expect(upgraded.schemaVersion).toBe(25);
      expect(upgraded.snapshotPaths).toHaveLength(1);
      expect(upgraded.db.prepare('PRAGMA user_version').get()).toEqual({
        user_version: 25,
      });
      expect(upgraded.db.prepare('PRAGMA foreign_keys').get()).toEqual({
        foreign_keys: 1,
      });

      // Rowids must be preserved strictly as [1, 4, 5], not compacted to [1, 2, 3].
      const afterRows = upgraded.db
        .prepare(
          'SELECT rowid, id, category_source, last_ai_body_snapshot, region_box_json, crop_image_path, client_request_id FROM notes ORDER BY rowid ASC',
        )
        .all() as Array<{
        rowid: number;
        id: string;
        category_source: string;
        last_ai_body_snapshot: string;
        region_box_json: string | null;
        crop_image_path: string | null;
        client_request_id: string | null;
      }>;
      expect(afterRows).toEqual([
        {
          rowid: 1,
          id: 'n1',
          category_source: 'manual',
          last_ai_body_snapshot: 'snap',
          region_box_json: null,
          crop_image_path: null,
          client_request_id: null,
        },
        {
          rowid: 4,
          id: 'n4',
          category_source: 'manual',
          last_ai_body_snapshot: 'snap',
          region_box_json: null,
          crop_image_path: null,
          client_request_id: null,
        },
        {
          rowid: 5,
          id: 'n5',
          category_source: 'manual',
          last_ai_body_snapshot: 'snap',
          region_box_json: null,
          crop_image_path: null,
          client_request_id: null,
        },
      ]);

      // Child rows with ON DELETE CASCADE must survive intact.
      expect(
        upgraded.db
          .prepare('SELECT note_id FROM note_ai_drafts ORDER BY note_id ASC')
          .all(),
      ).toEqual([{ note_id: 'n1' }, { note_id: 'n4' }, { note_id: 'n5' }]);
      expect(
        upgraded.db
          .prepare('SELECT note_id FROM note_embeddings ORDER BY note_id ASC')
          .all(),
      ).toEqual([{ note_id: 'n1' }, { note_id: 'n4' }, { note_id: 'n5' }]);

      // Persistent indexes on notes must be restored.
      const noteIndexes = upgraded.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'notes' AND name LIKE 'idx_notes_%' ORDER BY name ASC",
        )
        .all() as Array<{ name: string }>;
      expect(noteIndexes.map((r) => r.name)).toEqual([
        'idx_notes_book_chapter',
        'idx_notes_book_page_offset',
        'idx_notes_undo_expires_at',
      ]);

      // notes_fts reconciliation: orphan removed, missing n5 backfilled, existing rows intact.
      expect(
        upgraded.db
          .prepare(
            "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'orphan'",
          )
          .all(),
      ).toEqual([]);
      expect(
        upgraded.db
          .prepare(
            "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'epsilon'",
          )
          .all(),
      ).toEqual([{ note_id: 'n5' }]);
      expect(
        upgraded.db
          .prepare(
            "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'delta'",
          )
          .all(),
      ).toEqual([{ note_id: 'n4' }]);
      expect(() =>
        upgraded.db.exec(
          "INSERT INTO notes_fts(notes_fts) VALUES('integrity-check');",
        ),
      ).not.toThrow();

      // TEMP triggers must be live on the same connection right after upgrade.
      upgraded.db
        .prepare(
          `INSERT INTO notes (id, book_id, type, body, anchor_kind, created_at, updated_at)
           VALUES ('n-live', 'b1', 'insight', 'zenith live insert', 'book', '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
        )
        .run();
      expect(
        upgraded.db
          .prepare(
            "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'zenith'",
          )
          .all(),
      ).toEqual([{ note_id: 'n-live' }]);

      upgraded.db
        .prepare(
          "UPDATE notes SET body = 'omega live update' WHERE id = 'n-live'",
        )
        .run();
      expect(
        upgraded.db
          .prepare(
            "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'zenith'",
          )
          .all(),
      ).toEqual([]);
      expect(
        upgraded.db
          .prepare(
            "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'omega'",
          )
          .all(),
      ).toEqual([{ note_id: 'n-live' }]);

      upgraded.db.prepare("DELETE FROM notes WHERE id = 'n-live'").run();
      expect(
        upgraded.db
          .prepare(
            "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'omega'",
          )
          .all(),
      ).toEqual([]);
    } finally {
      upgraded.close();
    }
  });

  it('reinstalls TEMP triggers without clobbering existing retrieval_changed callback when v21 runs on an already-indexed connection', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T06:00:00.000Z');
    const v20Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 20);
    const v21Migration = DEFAULT_MIGRATIONS.find((m) => m.version === 21)!;

    const handle = openDatabase({
      dataDir,
      clock,
      migrations: v20Migrations,
    });
    try {
      handle.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b1', 'h1', 'Book 1', 'b1.pdf', 100, 'books/b1.pdf', 'cognitive', 1, 20, 'readable', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      installNoteIndex(handle.db);
      let callbackHits = 0;
      handle.db.function('retrieval_changed', () => {
        callbackHits += 1;
        return null;
      });

      // Entering v21 inside an active transaction must abort loudly.
      handle.db.exec('BEGIN IMMEDIATE;');
      expect(() => v21Migration.up(handle.db, clock.toIsoString())).toThrow(
        /CRITICAL_MIGRATION_ABORT/,
      );
      handle.db.exec('ROLLBACK;');

      v21Migration.up(handle.db, clock.toIsoString());
      expect(handle.db.prepare('PRAGMA foreign_keys').get()).toEqual({
        foreign_keys: 1,
      });

      handle.db
        .prepare(
          `INSERT INTO notes (id, book_id, type, body, anchor_kind, created_at, updated_at)
           VALUES ('n-cb', 'b1', 'insight', 'prism trigger test', 'book', '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
        )
        .run();
      expect(callbackHits).toBe(1);
      expect(
        handle.db
          .prepare(
            "SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'prism'",
          )
          .all(),
      ).toEqual([{ note_id: 'n-cb' }]);
    } finally {
      handle.close();
    }
  });

  it('enforces v21 region note, settings timeout, synthesis, and quiz CHECK/UNIQUE/FK constraints', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T06:00:00.000Z');
    const handle = openDatabase({ dataDir, clock });
    try {
      handle.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b1', 'h1', 'Book 1', 'b1.pdf', 100, 'books/b1.pdf', 'cognitive', 1, 20, 'readable', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      handle.db
        .prepare(
          `INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, section_kind, created_at)
           VALUES ('part1', 'b1', 0, '第一部', 1, 1, 20, '1', '20', 'outline', 1.0, 'content', '2026-12-27T00:00:00Z')`,
        )
        .run();

      // books new nullable columns
      expect(
        handle.db
          .prepare(
            "SELECT page_offset, crop_margins_json FROM books WHERE id = 'b1'",
          )
          .get(),
      ).toEqual({ page_offset: null, crop_margins_json: null });

      // runtime_settings interactive_idle_timeout_seconds default 90 and CHECK 15..600
      expect(
        handle.db
          .prepare(
            'SELECT interactive_idle_timeout_seconds FROM runtime_settings WHERE id = 1',
          )
          .get(),
      ).toEqual({ interactive_idle_timeout_seconds: 90 });
      expect(() =>
        handle.db.exec(
          'UPDATE runtime_settings SET interactive_idle_timeout_seconds = 10 WHERE id = 1',
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        handle.db.exec(
          'UPDATE runtime_settings SET interactive_idle_timeout_seconds = 601 WHERE id = 1',
        ),
      ).toThrow(/CHECK/);
      handle.db.exec(
        'UPDATE runtime_settings SET interactive_idle_timeout_seconds = 15 WHERE id = 1',
      );
      handle.db.exec(
        'UPDATE runtime_settings SET interactive_idle_timeout_seconds = 600 WHERE id = 1',
      );

      // notes region anchor & client_request_id UNIQUE
      const insertRegionNote = handle.db.prepare(
        `INSERT INTO notes (
           id, book_id, type, body, anchor_kind, physical_page, region_box_json, crop_image_path, quote, client_request_id, created_at, updated_at
         ) VALUES (?, 'b1', 'margin', 'chart note', ?, ?, ?, 'derived/b1/crop.png', NULL, ?, '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
      );
      insertRegionNote.run(
        'nr1',
        'region',
        3,
        '{"x":0.1,"y":0.2,"w":0.5,"h":0.3}',
        'req_1',
      );
      expect(() =>
        insertRegionNote.run(
          'nr2',
          'region',
          3,
          '{"x":0.1,"y":0.2,"w":0.5,"h":0.3}',
          'req_1',
        ),
      ).toThrow(/UNIQUE/);
      expect(() =>
        insertRegionNote.run(
          'nr-bad-kind',
          'audio',
          3,
          '{"x":0.1,"y":0.2,"w":0.5,"h":0.3}',
          'req_2',
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        insertRegionNote.run(
          'nr-no-page',
          'region',
          null,
          '{"x":0.1,"y":0.2,"w":0.5,"h":0.3}',
          'req_3',
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        insertRegionNote.run('nr-no-box', 'region', 3, null, 'req_4'),
      ).toThrow(/CHECK/);

      // book_syntheses CHECK constraints
      expect(() =>
        handle.db.exec(
          `INSERT INTO book_syntheses (id, book_id, scope_kind, skeleton_json, status, created_at, updated_at)
           VALUES ('s-bad-scope', 'b1', 'chapter', '{}', 'active', '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        handle.db.exec(
          `INSERT INTO book_syntheses (id, book_id, scope_kind, skeleton_json, status, created_at, updated_at)
           VALUES ('s-bad-status', 'b1', 'part', '{}', 'draft', '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
        ),
      ).toThrow(/CHECK/);
      handle.db.exec(
        `INSERT INTO book_syntheses (id, book_id, scope_kind, part_chapter_id, skeleton_json, saved_note_id, status, created_at, updated_at)
         VALUES ('s1', 'b1', 'part', 'part1', '{}', 'nr1', 'active', '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
      );

      // quiz_sessions CHECK constraints
      expect(() =>
        handle.db.exec(
          `INSERT INTO quiz_sessions (id, book_id, scope_kind, allowed_chapter_ids_json, lenses_json, item_count, status, created_at, updated_at)
           VALUES ('qs-bad-scope', 'b1', 'random', '[]', '[]', 5, 'active', '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        handle.db.exec(
          `INSERT INTO quiz_sessions (id, book_id, scope_kind, allowed_chapter_ids_json, lenses_json, item_count, status, created_at, updated_at)
           VALUES ('qs-bad-count', 'b1', 'read_chapters', '[]', '[]', 16, 'active', '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
        ),
      ).toThrow(/CHECK/);
      handle.db.exec(
        `INSERT INTO quiz_sessions (id, book_id, scope_kind, allowed_chapter_ids_json, lenses_json, item_count, status, created_at, updated_at)
         VALUES ('qs1', 'b1', 'read_chapters', '["part1"]', '["fallacy_trap"]', 5, 'active', '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
      );

      // quiz_items CHECK constraints
      const insertQuizItem = handle.db.prepare(
        `INSERT INTO quiz_items (
           id, quiz_session_id, book_id, item_index, lens, target_object_ids_json,
           target_cluster_ids_json, source_note_id, stem_json, evidence_anchors_json,
           grounded_verdict, reasoning_verdict, saved_note_id, request_id, created_at
         ) VALUES (?, 'qs1', 'b1', 0, ?, '[]', '[]', 'nr1', '{}', '[]', ?, ?, 'nr1', ?, '2026-12-27T06:00:00Z')`,
      );
      expect(() =>
        insertQuizItem.run('qi-bad-lens', 'trick', null, null, 'qreq_1'),
      ).toThrow(/CHECK/);
      expect(() =>
        insertQuizItem.run(
          'qi-bad-grounded',
          'fallacy_trap',
          'perfect',
          null,
          'qreq_2',
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        insertQuizItem.run(
          'qi-bad-reasoning',
          'fallacy_trap',
          'strong',
          'genius',
          'qreq_3',
        ),
      ).toThrow(/CHECK/);
      insertQuizItem.run(
        'qi1',
        'fallacy_trap',
        'strong',
        'coherent',
        'qreq_ok',
      );
      expect(() =>
        insertQuizItem.run(
          'qi-dup-req',
          'fallacy_trap',
          'strong',
          'coherent',
          'qreq_ok',
        ),
      ).toThrow(/UNIQUE/);

      // ON DELETE SET NULL for note references and part_chapter_id
      handle.db.exec("DELETE FROM notes WHERE id = 'nr1'");
      handle.db.exec("DELETE FROM book_chapters WHERE id = 'part1'");
      expect(
        handle.db
          .prepare(
            "SELECT part_chapter_id, saved_note_id FROM book_syntheses WHERE id = 's1'",
          )
          .get(),
      ).toEqual({ part_chapter_id: null, saved_note_id: null });
      expect(
        handle.db
          .prepare(
            "SELECT source_note_id, saved_note_id FROM quiz_items WHERE id = 'qi1'",
          )
          .get(),
      ).toEqual({ source_note_id: null, saved_note_id: null });

      // ON DELETE CASCADE from book
      handle.db.exec("DELETE FROM books WHERE id = 'b1'");
      expect(
        handle.db.prepare('SELECT COUNT(*) AS n FROM book_syntheses').get(),
      ).toEqual({ n: 0 });
      expect(
        handle.db.prepare('SELECT COUNT(*) AS n FROM quiz_sessions').get(),
      ).toEqual({ n: 0 });
      expect(
        handle.db.prepare('SELECT COUNT(*) AS n FROM quiz_items').get(),
      ).toEqual({ n: 0 });
    } finally {
      handle.close();
    }
  });

  it('rolls back v21 and restores PRAGMA foreign_keys = 1 when migration fails mid-transaction', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T06:00:00.000Z');
    const v20Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 20);
    const v21Migration = DEFAULT_MIGRATIONS.find((m) => m.version === 21)!;

    const handle = openDatabase({
      dataDir,
      clock,
      migrations: v20Migrations,
    });
    try {
      handle.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b1', 'h1', 'Book 1', 'b1.pdf', 100, 'books/b1.pdf', 'cognitive', 1, 20, 'readable', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      handle.db
        .prepare(
          `INSERT INTO notes (id, book_id, type, body, anchor_kind, created_at, updated_at)
           VALUES ('n-keep', 'b1', 'insight', 'must survive rollback', 'book', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      // Inject an orphaned FK violation inside notes so PRAGMA foreign_key_check aborts v21 before COMMIT.
      handle.db.exec('PRAGMA foreign_keys = OFF;');
      handle.db
        .prepare(
          `INSERT INTO notes (id, book_id, type, body, anchor_kind, created_at, updated_at)
           VALUES ('n-bad-fk', 'missing-book', 'insight', 'corrupt fk', 'book', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      handle.db.exec('PRAGMA foreign_keys = ON;');

      expect(() => v21Migration.up(handle.db, clock.toIsoString())).toThrow(
        /Foreign key check failed/,
      );
      expect(handle.db.isTransaction).toBe(false);
      expect(handle.db.prepare('PRAGMA foreign_keys').get()).toEqual({
        foreign_keys: 1,
      });
      expect(handle.db.prepare('PRAGMA user_version').get()).toEqual({
        user_version: 20,
      });
      expect(
        handle.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quiz_sessions'",
          )
          .get(),
      ).toBeUndefined();
      expect(
        handle.db.prepare("SELECT id FROM notes WHERE id = 'n-keep'").get(),
      ).toEqual({ id: 'n-keep' });
    } finally {
      handle.close();
    }
  });

  it('purges book_syntheses, quiz_sessions, and quiz_items with verified zero residue on hard purge', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T06:00:00.000Z');
    const handle = openDatabase({ dataDir, clock });
    try {
      const bookService = createBookService({
        db: handle.db,
        dataDir,
        clock,
      });
      const { result: created } = bookService.uploadBook({
        bytes: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'),
        filename: 'v21-purge.pdf',
      });
      const bookId = created.book.id;

      handle.db
        .prepare(
          `INSERT INTO book_syntheses (id, book_id, scope_kind, skeleton_json, status, created_at, updated_at)
           VALUES ('syn-1', ?, 'book', '{}', 'active', '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
        )
        .run(bookId);
      handle.db
        .prepare(
          `INSERT INTO quiz_sessions (id, book_id, scope_kind, allowed_chapter_ids_json, lenses_json, item_count, status, created_at, updated_at)
           VALUES ('qs-1', ?, 'full_book', '[]', '["core_skeleton"]', 3, 'active', '2026-12-27T06:00:00Z', '2026-12-27T06:00:00Z')`,
        )
        .run(bookId);
      handle.db
        .prepare(
          `INSERT INTO quiz_items (id, quiz_session_id, book_id, item_index, lens, target_object_ids_json, target_cluster_ids_json, stem_json, evidence_anchors_json, created_at)
           VALUES ('qi-1', 'qs-1', ?, 0, 'core_skeleton', '[]', '[]', '{}', '[]', '2026-12-27T06:00:00Z')`,
        )
        .run(bookId);

      bookService.softDeleteBook(bookId);
      clock.advanceBy(SOFT_DELETE_RETENTION_MS);

      const purgeResult = bookService.purgeExpiredBooks();
      expect(purgeResult.purgedBookIds).toEqual([bookId]);
      expect(purgeResult.verifiedZeroResidue).toBe(true);
      expect(
        handle.db
          .prepare('SELECT COUNT(*) AS n FROM book_syntheses WHERE book_id = ?')
          .get(bookId),
      ).toEqual({ n: 0 });
      expect(
        handle.db
          .prepare('SELECT COUNT(*) AS n FROM quiz_sessions WHERE book_id = ?')
          .get(bookId),
      ).toEqual({ n: 0 });
      expect(
        handle.db
          .prepare('SELECT COUNT(*) AS n FROM quiz_items WHERE book_id = ?')
          .get(bookId),
      ).toEqual({ n: 0 });
    } finally {
      handle.close();
    }
  });

  it('runs manageOwnTransaction migrations outside an outer transaction and validates bookkeeping', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T01:00:00.000Z');
    const v1: DatabaseMigration[] = [
      {
        version: 1,
        name: 'base_v1',
        up(db) {
          db.exec('CREATE TABLE base (id TEXT PRIMARY KEY) STRICT;');
        },
      },
    ];
    openDatabase({ dataDir, clock, migrations: v1 }).close();

    let sawTransactionOnEntry = true;
    let sawForeignKeysOff: number | undefined;
    const v2SelfManaged: DatabaseMigration[] = [
      ...v1,
      {
        version: 2,
        name: 'self_managed_v2',
        manageOwnTransaction: true,
        up(db) {
          sawTransactionOnEntry = db.isTransaction;
          db.exec('PRAGMA foreign_keys = OFF;');
          try {
            sawForeignKeysOff = (
              db.prepare('PRAGMA foreign_keys').get() as {
                foreign_keys: number;
              }
            ).foreign_keys;
            db.exec('BEGIN IMMEDIATE;');
            try {
              db.exec('CREATE TABLE rebuilt (id TEXT PRIMARY KEY) STRICT;');
              db.prepare(
                'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
              ).run(2, 'self_managed_v2', clock.toIsoString());
              db.exec('PRAGMA user_version = 2;');
              db.exec('COMMIT;');
            } catch (error) {
              if (db.isTransaction) db.exec('ROLLBACK;');
              throw error;
            }
          } finally {
            db.exec('PRAGMA foreign_keys = ON;');
          }
        },
      },
    ];

    const upgraded = openDatabase({
      dataDir,
      clock,
      migrations: v2SelfManaged,
    });
    try {
      expect(sawTransactionOnEntry).toBe(false);
      expect(sawForeignKeysOff).toBe(0);
      expect(upgraded.schemaVersion).toBe(2);
      expect(upgraded.db.isTransaction).toBe(false);
      expect(upgraded.db.prepare('PRAGMA foreign_keys').get()).toEqual({
        foreign_keys: 1,
      });
      expect(
        upgraded.db
          .prepare('SELECT version FROM schema_migrations WHERE version = 2')
          .get(),
      ).toEqual({ version: 2 });
    } finally {
      upgraded.close();
    }
  });

  it('keeps DB healthy when a manageOwnTransaction migration throws and restores foreign_keys', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T01:00:00.000Z');
    const v1: DatabaseMigration[] = [
      {
        version: 1,
        name: 'base_v1',
        up(db) {
          db.exec('CREATE TABLE base (id TEXT PRIMARY KEY) STRICT;');
          db.prepare("INSERT INTO base (id) VALUES ('keep')").run();
        },
      },
    ];
    openDatabase({ dataDir, clock, migrations: v1 }).close();

    const failingV2: DatabaseMigration[] = [
      ...v1,
      {
        version: 2,
        name: 'self_managed_fail',
        manageOwnTransaction: true,
        up(db) {
          db.exec('PRAGMA foreign_keys = OFF;');
          try {
            db.exec('BEGIN IMMEDIATE;');
            try {
              db.exec('CREATE TABLE tmp_fail (id TEXT PRIMARY KEY) STRICT;');
              throw new Error('self-managed boom');
            } catch (error) {
              if (db.isTransaction) db.exec('ROLLBACK;');
              throw error;
            }
          } finally {
            db.exec('PRAGMA foreign_keys = ON;');
          }
        },
      },
    ];

    expect(() =>
      openDatabase({ dataDir, clock, migrations: failingV2 }),
    ).toThrow('self-managed boom');

    const recovered = openDatabase({ dataDir, clock, migrations: v1 });
    try {
      expect(recovered.schemaVersion).toBe(1);
      expect(recovered.db.isTransaction).toBe(false);
      expect(recovered.db.prepare('PRAGMA foreign_keys').get()).toEqual({
        foreign_keys: 1,
      });
      expect(
        recovered.db
          .prepare('SELECT version FROM schema_migrations WHERE version = 2')
          .get(),
      ).toBeUndefined();
      expect(recovered.db.prepare('SELECT id FROM base').get()).toEqual({
        id: 'keep',
      });
    } finally {
      recovered.close();
    }
  });

  it('rejects a manageOwnTransaction migration that forgets bookkeeping or leaves foreign_keys off', () => {
    const dataDir1 = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T01:00:00.000Z');
    const v1: DatabaseMigration[] = [
      {
        version: 1,
        name: 'base_v1',
        up(db) {
          db.exec('CREATE TABLE base (id TEXT PRIMARY KEY) STRICT;');
        },
      },
    ];
    openDatabase({ dataDir: dataDir1, clock, migrations: v1 }).close();

    const missingBookkeeping: DatabaseMigration[] = [
      ...v1,
      {
        version: 2,
        name: 'forgot_bookkeeping',
        manageOwnTransaction: true,
        up(db) {
          db.exec('CREATE TABLE forgot (id TEXT PRIMARY KEY) STRICT;');
        },
      },
    ];
    expect(() =>
      openDatabase({
        dataDir: dataDir1,
        clock,
        migrations: missingBookkeeping,
      }),
    ).toThrow(/schema_migrations|user_version/);

    const dataDir2 = initializeDataDir(makeTempDir());
    openDatabase({ dataDir: dataDir2, clock, migrations: v1 }).close();
    const forgotFkRestore: DatabaseMigration[] = [
      ...v1,
      {
        version: 2,
        name: 'forgot_fk_restore',
        manageOwnTransaction: true,
        up(db) {
          db.exec('PRAGMA foreign_keys = OFF;');
          db.prepare(
            'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          ).run(2, 'forgot_fk_restore', clock.toIsoString());
          db.exec('PRAGMA user_version = 2;');
        },
      },
    ];
    expect(() =>
      openDatabase({ dataDir: dataDir2, clock, migrations: forgotFkRestore }),
    ).toThrow(/CRITICAL_MIGRATION_ABORT/);
  });

  it('invokes beforeMigrations/afterMigrations hooks only when pending migrations exist and ignores hook errors', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T01:00:00.000Z');
    const v1: DatabaseMigration[] = [
      {
        version: 1,
        name: 'base_v1',
        up(db) {
          db.exec('CREATE TABLE base (id TEXT PRIMARY KEY) STRICT;');
        },
      },
    ];
    openDatabase({ dataDir, clock, migrations: v1 }).close();

    const events: string[] = [];
    const snapshotsDir = join(dataDir.zonePath('db'), 'snapshots');
    const v2: DatabaseMigration[] = [
      ...v1,
      {
        version: 2,
        name: 'v2_add',
        up(db) {
          db.exec('CREATE TABLE added (id TEXT PRIMARY KEY) STRICT;');
          events.push('up');
        },
      },
    ];
    openDatabase({
      dataDir,
      clock,
      migrations: v2,
      hooks: {
        beforeMigrations(info) {
          const snapCount = existsSync(snapshotsDir)
            ? readdirSync(snapshotsDir).length
            : 0;
          events.push(
            `before:${info.fromVersion}->${info.toVersion}:snaps=${snapCount}`,
          );
          throw new Error('before hook failure should not abort migration');
        },
        afterMigrations(info) {
          const snapCount = readdirSync(snapshotsDir).length;
          events.push(
            `after:${info.fromVersion}->${info.toVersion}:snaps=${snapCount}`,
          );
          throw new Error('after hook failure should not abort migration');
        },
      },
    }).close();

    expect(events).toEqual(['before:1->2:snaps=0', 'up', 'after:1->2:snaps=1']);

    // No pending migrations -> hooks must NOT run.
    const noopEvents: string[] = [];
    openDatabase({
      dataDir,
      clock,
      migrations: v2,
      hooks: {
        beforeMigrations: () => noopEvents.push('before'),
        afterMigrations: () => noopEvents.push('after'),
      },
    }).close();
    expect(noopEvents).toEqual([]);
  });

  it('migrates v21 to v22 via self-managed transaction preserving async_jobs rowids, indexes, triggers, and FK children', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T09:00:00.000Z');
    const v21Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 21);

    const previous = openDatabase({
      dataDir,
      clock,
      migrations: v21Migrations,
    });
    try {
      previous.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b1', 'h1', 'Book 1', 'b1.pdf', 100, 'books/b1.pdf', 'cognitive', 1, 20, 'readable', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO book_pages (book_id, physical_page, layer_type, printed_page, canonical_text, paragraphs_json, has_native_text, char_count, extracted_at)
           VALUES ('b1', 1, 'native', '1', 'Page 1 text', '[]', 1, 11, '2026-12-27T00:00:00Z')`,
        )
        .run();

      // Insert 5 jobs, then physically delete 2 and 4 to leave rowid gap [1, 3, 5].
      const insertJob = previous.db.prepare(
        `INSERT INTO async_jobs (id, job_type, book_id, status, stage, progress_percent, processed_pages, total_pages, attempt, created_at, updated_at)
         VALUES (?, ?, 'b1', 'succeeded', 'parse', 100, 10, 10, 1, '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
      );
      insertJob.run('j1', 'pdf_parse');
      insertJob.run('j2', 'ocr');
      insertJob.run('j3', 'prep');
      insertJob.run('j4', 'qc');
      insertJob.run('j5', 'pdf_parse');

      previous.db
        .prepare(
          `INSERT INTO parse_checkpoints (job_id, book_id, stage, item_key, status, updated_at)
           VALUES ('j1', 'b1', 'parse', 'page:1', 'completed', '2026-12-27T00:00:00Z')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO ocr_job_targets (job_id, book_id, target_pages_json, created_at)
           VALUES ('j5', 'b1', '[1]', '2026-12-27T00:00:00Z')`,
        )
        .run();

      // Create a custom persistent trigger on async_jobs to verify drop & restore.
      previous.db.exec(`
        CREATE TABLE job_audit (job_id TEXT NOT NULL) STRICT;
        CREATE TRIGGER trg_async_jobs_audit AFTER INSERT ON async_jobs
        BEGIN
          INSERT INTO job_audit (job_id) VALUES (NEW.id);
        END;
      `);

      previous.db.exec("DELETE FROM async_jobs WHERE id IN ('j2', 'j4')");
      const beforeRows = previous.db
        .prepare(
          'SELECT rowid, id, job_type FROM async_jobs ORDER BY rowid ASC',
        )
        .all();
      expect(beforeRows).toEqual([
        { rowid: 1, id: 'j1', job_type: 'pdf_parse' },
        { rowid: 3, id: 'j3', job_type: 'prep' },
        { rowid: 5, id: 'j5', job_type: 'pdf_parse' },
      ]);
    } finally {
      previous.close();
    }

    const upgraded = openDatabase({ dataDir, clock });
    try {
      expect(LATEST_SCHEMA_VERSION).toBe(25);
      expect(upgraded.schemaVersion).toBe(25);
      expect(upgraded.db.prepare('PRAGMA user_version').get()).toEqual({
        user_version: 25,
      });
      expect(upgraded.db.prepare('PRAGMA foreign_keys').get()).toEqual({
        foreign_keys: 1,
      });
      expect(upgraded.db.isTransaction).toBe(false);

      // Rowids must be preserved strictly as [1, 3, 5].
      const afterRows = upgraded.db
        .prepare(
          'SELECT rowid, id, job_type FROM async_jobs ORDER BY rowid ASC',
        )
        .all();
      expect(afterRows).toEqual([
        { rowid: 1, id: 'j1', job_type: 'pdf_parse' },
        { rowid: 3, id: 'j3', job_type: 'prep' },
        { rowid: 5, id: 'j5', job_type: 'pdf_parse' },
      ]);

      // All async_jobs indexes must be restored.
      const jobIndexes = upgraded.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'async_jobs' AND name LIKE 'idx_async_jobs_%' ORDER BY name ASC",
        )
        .all() as Array<{ name: string }>;
      expect(jobIndexes.map((r) => r.name)).toEqual([
        'idx_async_jobs_book_created',
        'idx_async_jobs_status',
      ]);

      // Child FK rows survive intact.
      expect(
        upgraded.db.prepare('SELECT job_id FROM parse_checkpoints').all(),
      ).toEqual([{ job_id: 'j1' }]);
      expect(
        upgraded.db.prepare('SELECT job_id FROM ocr_job_targets').all(),
      ).toEqual([{ job_id: 'j5' }]);

      // 'epub_parse' accepted (and custom trigger fires), 'mobi_parse' rejected.
      upgraded.db
        .prepare(
          `INSERT INTO async_jobs (id, job_type, book_id, status, stage, created_at, updated_at)
           VALUES ('j-epub', 'epub_parse', 'b1', 'queued', 'upload', '2026-12-27T09:00:00Z', '2026-12-27T09:00:00Z')`,
        )
        .run();
      expect(upgraded.db.prepare('SELECT job_id FROM job_audit').all()).toEqual(
        [{ job_id: 'j-epub' }],
      );
      expect(() =>
        upgraded.db
          .prepare(
            `INSERT INTO async_jobs (id, job_type, book_id, status, stage, created_at, updated_at)
             VALUES ('j-bad', 'mobi_parse', 'b1', 'queued', 'upload', '2026-12-27T09:00:00Z', '2026-12-27T09:00:00Z')`,
          )
          .run(),
      ).toThrow(/CHECK/);

      // Existing books and book_pages receive v22 defaults.
      expect(
        upgraded.db
          .prepare(
            "SELECT file_format, preferred_render_mode FROM books WHERE id = 'b1'",
          )
          .get(),
      ).toEqual({
        file_format: 'pdf',
        preferred_render_mode: 'auto',
      });
      expect(
        upgraded.db
          .prepare(
            "SELECT has_visual_figures, spine_item_id FROM book_pages WHERE book_id = 'b1' AND physical_page = 1 AND layer_type = 'native'",
          )
          .get(),
      ).toEqual({
        has_visual_figures: 0,
        spine_item_id: null,
      });
    } finally {
      upgraded.close();
    }
  });

  it('enforces v22 books, book_pages, book_page_blocks, book_media_assets, and auth_pairing_tokens constraints', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T09:00:00.000Z');
    const handle = openDatabase({ dataDir, clock });
    try {
      handle.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, file_format, preferred_render_mode, created_at, updated_at)
           VALUES ('b-epub', 'h-epub', 'EPUB Book', 'book.epub', 100, 'books/b-epub/original.epub', 'epub', 'reflow', '2026-12-27T09:00:00Z', '2026-12-27T09:00:00Z')`,
        )
        .run();

      expect(() =>
        handle.db.exec(
          `UPDATE books SET file_format = 'mobi' WHERE id = 'b-epub'`,
        ),
      ).toThrow(/CHECK/);
      expect(() =>
        handle.db.exec(
          `UPDATE books SET preferred_render_mode = 'scroll' WHERE id = 'b-epub'`,
        ),
      ).toThrow(/CHECK/);

      handle.db
        .prepare(
          `INSERT INTO book_pages (book_id, physical_page, layer_type, printed_page, canonical_text, paragraphs_json, has_native_text, char_count, has_visual_figures, spine_item_id, extracted_at)
           VALUES ('b-epub', 1, 'native', '1', 'hi', '[]', 1, 2, 1, 'chapter_01', '2026-12-27T09:00:00Z')`,
        )
        .run();
      expect(() =>
        handle.db.exec(
          `UPDATE book_pages SET has_visual_figures = 2 WHERE book_id = 'b-epub'`,
        ),
      ).toThrow(/CHECK/);

      // book_page_blocks composite PK & CHECK constraints
      const insertBlock = handle.db.prepare(
        `INSERT INTO book_page_blocks (book_id, physical_page, layer_type, has_stitched_next_prefix, skipped_head_end_offset, blocks_json, schema_ver, updated_at)
         VALUES ('b-epub', ?, ?, ?, 0, '[]', 1, '2026-12-27T09:00:00Z')`,
      );
      insertBlock.run(1, 'native', 1);
      insertBlock.run(1, 'ocr', 0);
      expect(() => insertBlock.run(1, 'native', 0)).toThrow(
        /UNIQUE|PRIMARY KEY/,
      );
      expect(() => insertBlock.run(1, 'vision', 0)).toThrow(/CHECK/);
      expect(() => insertBlock.run(2, 'native', 2)).toThrow(/CHECK/);

      // book_media_assets UNIQUE (book_id, asset_kind, logical_key) & CHECK
      const insertAsset = handle.db.prepare(
        `INSERT INTO book_media_assets (id, book_id, asset_kind, logical_key, physical_page, created_at)
         VALUES (?, 'b-epub', ?, ?, 1, '2026-12-27T09:00:00Z')`,
      );
      insertAsset.run('ma1', 'image', 'fig_1');
      insertAsset.run('ma2', 'footnote', 'fig_1');
      expect(() => insertAsset.run('ma3', 'image', 'fig_1')).toThrow(/UNIQUE/);
      expect(() => insertAsset.run('ma4', 'video', 'vid_1')).toThrow(/CHECK/);

      // auth_pairing_tokens UNIQUE token_hash & tls_mode CHECK
      const insertToken = handle.db.prepare(
        `INSERT INTO auth_pairing_tokens (id, token_hash, target_origin, tls_mode, created_at, expires_at_ms)
         VALUES (?, ?, 'https://reader.example.invalid:3721', ?, '2026-12-27T09:00:00Z', 1800000000000)`,
      );
      insertToken.run('pt1', 'hash-1', 'external_https');
      insertToken.run('pt2', 'hash-2', 'local_ca_https');
      insertToken.run('pt3', 'hash-3', 'lan_http_online_only');
      expect(() => insertToken.run('pt4', 'hash-1', 'external_https')).toThrow(
        /UNIQUE/,
      );
      expect(() => insertToken.run('pt5', 'hash-5', 'plain_http')).toThrow(
        /CHECK/,
      );

      // ON DELETE CASCADE from books removes book_page_blocks and book_media_assets.
      handle.db.exec("DELETE FROM books WHERE id = 'b-epub'");
      expect(
        handle.db.prepare('SELECT COUNT(*) AS n FROM book_page_blocks').get(),
      ).toEqual({ n: 0 });
      expect(
        handle.db.prepare('SELECT COUNT(*) AS n FROM book_media_assets').get(),
      ).toEqual({ n: 0 });
    } finally {
      handle.close();
    }
  });

  it('aborts v22 on active outer transaction or FK violation and restores PRAGMA foreign_keys = 1', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T09:00:00.000Z');
    const v21Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 21);
    const v22Migration = DEFAULT_MIGRATIONS.find((m) => m.version === 22)!;

    const handle = openDatabase({
      dataDir,
      clock,
      migrations: v21Migrations,
    });
    try {
      handle.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b1', 'h1', 'Book 1', 'b1.pdf', 100, 'books/b1.pdf', 'cognitive', 1, 20, 'readable', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      handle.db
        .prepare(
          `INSERT INTO async_jobs (id, job_type, book_id, status, stage, created_at, updated_at)
           VALUES ('j-keep', 'pdf_parse', 'b1', 'succeeded', 'parse', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();

      // Active outer transaction must abort loudly.
      handle.db.exec('BEGIN IMMEDIATE;');
      expect(() => v22Migration.up(handle.db, clock.toIsoString())).toThrow(
        /CRITICAL_MIGRATION_ABORT/,
      );
      handle.db.exec('ROLLBACK;');

      // Inject FK violation so PRAGMA foreign_key_check triggers rollback.
      handle.db.exec('PRAGMA foreign_keys = OFF;');
      handle.db
        .prepare(
          `INSERT INTO async_jobs (id, job_type, book_id, status, stage, created_at, updated_at)
           VALUES ('j-bad-fk', 'pdf_parse', 'missing-book', 'queued', 'upload', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')`,
        )
        .run();
      handle.db.exec('PRAGMA foreign_keys = ON;');

      expect(() => v22Migration.up(handle.db, clock.toIsoString())).toThrow(
        /Foreign key check failed/,
      );
      expect(handle.db.isTransaction).toBe(false);
      expect(handle.db.prepare('PRAGMA foreign_keys').get()).toEqual({
        foreign_keys: 1,
      });
      expect(handle.db.prepare('PRAGMA user_version').get()).toEqual({
        user_version: 21,
      });
      expect(
        handle.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'book_page_blocks'",
          )
          .get(),
      ).toBeUndefined();
      expect(
        handle.db
          .prepare("SELECT id FROM async_jobs WHERE id = 'j-keep'")
          .get(),
      ).toEqual({ id: 'j-keep' });
    } finally {
      handle.close();
    }
  });

  it('purges book_page_blocks and book_media_assets with verified zero residue and maps v22 BookSummary defaults', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-27T09:00:00.000Z');
    const handle = openDatabase({ dataDir, clock });
    try {
      const bookService = createBookService({
        db: handle.db,
        dataDir,
        clock,
      });
      const { result: created } = bookService.uploadBook({
        bytes: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'),
        filename: 'v22-purge.pdf',
      });
      const bookId = created.book.id;
      const expectedFormat: BookFileFormat = 'pdf';
      const expectedMode: PreferredRenderMode = 'auto';
      expect(created.book.fileFormat).toBe(expectedFormat);
      expect(created.book.preferredRenderMode).toBe(expectedMode);

      const piece: SpanPiece = {
        renderedStart: 0,
        renderedEnd: 5,
        physicalPage: 1,
        rawStartOffset: 0,
        rawEndOffset: 5,
      };
      const sentence: PreSplitSentence = {
        sentenceId: 's1',
        renderedStart: 0,
        renderedEnd: 5,
        physicalPage: 1,
      };
      const blocks: readonly SemanticBlock[] = [
        {
          kind: 'paragraph',
          blockId: 'blk1',
          text: 'hello',
          pieces: [piece],
          sentences: [sentence],
        },
        {
          kind: 'figure',
          blockId: 'blk2',
          assetLogicalKey: 'img-1',
          physicalPage: 1,
          regionBox: { x: 0.1, y: 0.2, w: 0.5, h: 0.3 },
          caption: 'Figure 1',
        },
        { kind: 'divider', blockId: 'blk3' },
      ];

      handle.db
        .prepare(
          `INSERT INTO book_page_blocks (book_id, physical_page, layer_type, has_stitched_next_prefix, skipped_head_end_offset, blocks_json, schema_ver, updated_at)
           VALUES (?, 1, 'native', 0, 0, ?, 1, '2026-12-27T09:00:00Z')`,
        )
        .run(bookId, JSON.stringify(blocks));
      handle.db
        .prepare(
          `INSERT INTO book_media_assets (id, book_id, asset_kind, logical_key, physical_page, mime_type, derived_rel_path, created_at)
           VALUES ('ma-purge-1', ?, 'image', 'img-1', 1, 'image/png', 'derived/x/img-1.png', '2026-12-27T09:00:00Z')`,
        )
        .run(bookId);

      expect(isBookParseJobType('pdf_parse')).toBe(true);
      expect(isBookParseJobType('epub_parse')).toBe(true);
      expect(isBookParseJobType('ocr')).toBe(false);
      expect(isBookParseJobType('prep')).toBe(false);
      expect(isBookParseJobType('qc')).toBe(false);

      bookService.softDeleteBook(bookId);
      clock.advanceBy(SOFT_DELETE_RETENTION_MS);

      const purgeResult = bookService.purgeExpiredBooks();
      expect(purgeResult.purgedBookIds).toEqual([bookId]);
      expect(purgeResult.verifiedZeroResidue).toBe(true);
      expect(
        handle.db
          .prepare(
            'SELECT COUNT(*) AS n FROM book_page_blocks WHERE book_id = ?',
          )
          .get(bookId),
      ).toEqual({ n: 0 });
      expect(
        handle.db
          .prepare(
            'SELECT COUNT(*) AS n FROM book_media_assets WHERE book_id = ?',
          )
          .get(bookId),
      ).toEqual({ n: 0 });
    } finally {
      handle.close();
    }
  });

  it('upgrades v22 to v23 preserving ocr_settings, async_jobs rowids/triggers, and enforcing multi-OCR constraints', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-29T05:00:00Z');
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 22),
    });
    try {
      previous.db
        .prepare(
          `INSERT INTO books (
             id, file_hash, title, original_filename, file_size_bytes,
             original_pdf_path, reading_mode, allow_outbound_content, page_count,
             import_status, created_at, updated_at
           ) VALUES ('b_v23', 'hash_v23', 'Scan Book', 'scan.pdf', 100, 'books/scan.pdf', 'cognitive', 1, 5, 'parsing', 't1', 't1')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO ocr_settings (
             id, enabled, engine, model, base_url, api_key_encrypted,
             api_key_masked, dpi, poll_interval_ms, timeout_ms, updated_at
           ) VALUES (1, 1, 'paddleocr', 'PaddleOCR-VL-1.8', 'https://custom-paddle.example', 'enc-paddle', '****1234', 240, 1500, 90000, 't1')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO async_jobs (
             rowid, id, job_type, book_id, status, stage, progress_percent,
             processed_pages, total_pages, attempt, created_at, updated_at
           ) VALUES (7, 'j_v23', 'pdf_parse', 'b_v23', 'running', 'parse', 40, 2, 5, 1, 't1', 't1')`,
        )
        .run();
      previous.db.exec(`
        CREATE TABLE job_audit (job_id TEXT NOT NULL, stage TEXT NOT NULL);
        CREATE TRIGGER trg_async_jobs_audit_v23 AFTER UPDATE OF stage ON async_jobs
        BEGIN
          INSERT INTO job_audit (job_id, stage) VALUES (NEW.id, NEW.stage);
        END;
      `);
    } finally {
      previous.close();
    }

    const upgraded = openDatabase({ dataDir, clock });
    try {
      expect(LATEST_SCHEMA_VERSION).toBe(25);
      expect(upgraded.schemaVersion).toBe(25);
      expect(upgraded.db.prepare('PRAGMA foreign_keys').get()).toEqual({
        foreign_keys: 1,
      });
      expect(
        upgraded.db
          .prepare(
            'SELECT rowid, id, stage, ocr_engine, ocr_fallback_from, ocr_engine_override FROM async_jobs WHERE id = ?',
          )
          .get('j_v23'),
      ).toEqual({
        rowid: 7,
        id: 'j_v23',
        stage: 'parse',
        ocr_engine: null,
        ocr_fallback_from: null,
        ocr_engine_override: null,
      });

      // Stage 'ocr' works and preserved trigger fires.
      upgraded.db
        .prepare(
          "UPDATE async_jobs SET stage = 'ocr', ocr_engine = 'mineru', ocr_fallback_from = 'paddleocr' WHERE id = 'j_v23'",
        )
        .run();
      expect(
        upgraded.db.prepare('SELECT job_id, stage FROM job_audit').all(),
      ).toEqual([{ job_id: 'j_v23', stage: 'ocr' }]);

      // Existing PaddleOCR settings & ciphertext preserved verbatim.
      const settings = upgraded.db
        .prepare('SELECT * FROM ocr_settings WHERE id = 1')
        .get() as Record<string, unknown>;
      expect(settings).toMatchObject({
        enabled: 1,
        engine: 'paddleocr',
        fallback_engine: null,
        model: 'PaddleOCR-VL-1.8',
        base_url: 'https://custom-paddle.example',
        api_key_encrypted: 'enc-paddle',
        api_key_masked: '****1234',
        dpi: 240,
        poll_interval_ms: 1500,
        timeout_ms: 90000,
        mineru_base_url: 'https://mineru.net',
        mineru_api_key_encrypted: null,
        mineru_model_version: 'vlm',
        mineru_batch_size: 10,
        local_ppocr_tier: 'small',
        vision_dpi: 150,
        vision_concurrency: 2,
      });

      // DB CHECK rejects fallback_engine === engine.
      expect(() =>
        upgraded.db
          .prepare(
            "UPDATE ocr_settings SET fallback_engine = 'paddleocr' WHERE id = 1",
          )
          .run(),
      ).toThrow();
    } finally {
      upgraded.close();
    }
  });

  it('migrates v23 to v24 creating companion_threads/messages with STRICT CHECK constraints, cascades, unique indexes, and preserved read-only checkpoint archive', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-29T06:00:00.000Z');
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 23),
    });
    try {
      expect(previous.schemaVersion).toBe(23);
      previous.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b_v24', 'hash_v24', 'Companion Book', 'book.pdf', 100, 'books/b_v24.pdf', 'cognitive', 1, 10, 'readable', 't1', 't1')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, section_kind, created_at)
           VALUES ('ch_v24', 'b_v24', 0, '第一章', 1, 1, 10, '1', '10', 'outline', 1.0, 'content', 't1')`,
        )
        .run();
      const quote = JSON.stringify({
        kind: 'quote',
        physicalPage: 1,
        printedPage: '1',
        layerType: 'native',
        startOffset: 0,
        endOffset: 4,
        quote: '原文内容',
        contextBefore: '',
        contextAfter: '',
      });
      previous.db
        .prepare(
          `INSERT INTO reading_units (id, book_id, chapter_id, unit_index, start_anchor_json, end_anchor_json, start_physical_page, end_physical_page, created_at)
           VALUES ('u_v24', 'b_v24', 'ch_v24', 0, ?, ?, 1, 2, 't1')`,
        )
        .run(quote, quote);
      previous.db
        .prepare(
          `INSERT INTO argument_clusters (id, book_id, chapter_id, cluster_seq, claim, anchors_json, unit_ids_json, child_object_ids_json, child_snapshots_json, created_at, updated_at)
           VALUES ('c_v24', 'b_v24', 'ch_v24', 1, '核心论点', ?, '["u_v24"]', '[]', '[]', 't1', 't1')`,
        )
        .run(quote);
      previous.db
        .prepare(
          `INSERT INTO checkpoint_threads (id, book_id, chapter_id, question_id, seq, title, is_confirmed, created_at, updated_at)
           VALUES ('ct_v24', 'b_v24', 'ch_v24', 'q_v24', 1, '旧检查点', 1, 't1', 't1')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO checkpoint_messages (id, thread_id, book_id, role, intent, content, created_at)
           VALUES ('cm_v24', 'ct_v24', 'b_v24', 'user', 'answer', '旧回答', 't1')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO learning_events (id, book_id, chapter_id, object_ids_json, event_type, trigger_reason, question_snapshot_json, answer_text, started_at, local_day, created_at)
           VALUES ('le_v24', 'b_v24', 'ch_v24', '[]', 'checkpoint', 'cluster_end', '{}', '保留', 't1', '2026-12-29', 't1')`,
        )
        .run();
    } finally {
      previous.close();
    }

    const upgraded = openDatabase({ dataDir, clock });
    try {
      expect(LATEST_SCHEMA_VERSION).toBe(25);
      expect(upgraded.schemaVersion).toBe(25);
      expect(upgraded.snapshotPaths).toHaveLength(1);
      expect(upgraded.db.prepare('PRAGMA user_version').get()).toEqual({
        user_version: 25,
      });
      expect(upgraded.db.prepare('PRAGMA foreign_keys').get()).toEqual({
        foreign_keys: 1,
      });
      expect(
        upgraded.db
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version = 24',
          )
          .get(),
      ).toEqual({
        version: 24,
        name: 'companion_dialogue_threads_and_messages',
      });

      // Read-only checkpoint archive and learning events are preserved byte-for-byte.
      expect(
        upgraded.db
          .prepare('SELECT id, title, is_confirmed FROM checkpoint_threads')
          .all(),
      ).toEqual([{ id: 'ct_v24', title: '旧检查点', is_confirmed: 1 }]);
      expect(
        upgraded.db
          .prepare('SELECT id, content FROM checkpoint_messages')
          .all(),
      ).toEqual([{ id: 'cm_v24', content: '旧回答' }]);
      expect(
        upgraded.db
          .prepare('SELECT id, answer_text FROM learning_events')
          .all(),
      ).toEqual([{ id: 'le_v24', answer_text: '保留' }]);

      // New tables are STRICT and expose the reverse knowledge_edges index.
      for (const table of ['companion_threads', 'companion_messages']) {
        const sql = (
          upgraded.db
            .prepare('SELECT sql FROM sqlite_master WHERE name = ?')
            .get(table) as { sql: string }
        ).sql;
        expect(sql).toContain('STRICT');
      }
      expect(
        upgraded.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_companion_threads_book', 'idx_companion_messages_thread_seq', 'idx_knowledge_edges_target') ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: 'idx_companion_messages_thread_seq' },
        { name: 'idx_companion_threads_book' },
        { name: 'idx_knowledge_edges_target' },
      ]);

      const insertThread = upgraded.db.prepare(
        `INSERT INTO companion_threads (id, book_id, title, parent_thread_id, cursor_chapter_id, cursor_cluster_id, cursor_unit_id, cursor_phase, track_mode, intensity, active_hint_level, created_at, updated_at)
         VALUES (?, 'b_v24', ?, ?, 'ch_v24', 'c_v24', 'u_v24', ?, ?, ?, ?, 't1', 't1')`,
      );
      insertThread.run(
        'thread_a',
        '伴读一',
        null,
        'chapter_opening',
        'read_guided',
        'standard',
        'none',
      );
      insertThread.run(
        'thread_b',
        '伴读二',
        'thread_a',
        'beat_reading',
        'coach_explain',
        'light',
        'keywords',
      );
      const insertMessage = upgraded.db.prepare(
        `INSERT INTO companion_messages (id, thread_id, seq, role, kind, content, request_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 't1')`,
      );
      insertMessage.run(
        'm1',
        'thread_a',
        1,
        'assistant',
        'opening',
        '开场',
        'req-1',
      );
      insertMessage.run(
        'm2',
        'thread_a',
        2,
        'user',
        'coach_turn',
        '回复',
        'req-2',
      );
      insertMessage.run(
        'm3',
        'thread_a',
        3,
        'assistant',
        'reading_task',
        '读这段',
        null,
      );
      insertMessage.run(
        'm4',
        'thread_a',
        4,
        'assistant',
        'debrief',
        '揭底',
        null,
      );

      // CHECK constraints reject invalid enums/phases/modes.
      expect(() =>
        insertThread.run(
          'bad_phase',
          '坏阶段',
          null,
          'not_a_phase',
          'read_guided',
          'standard',
          'none',
        ),
      ).toThrow();
      expect(() =>
        insertThread.run(
          'bad_mode',
          '坏模式',
          null,
          'chapter_opening',
          'wrong_mode',
          'standard',
          'none',
        ),
      ).toThrow();
      expect(() =>
        insertThread.run(
          'bad_intensity',
          '坏强度',
          null,
          'chapter_opening',
          'read_guided',
          'turbo',
          'none',
        ),
      ).toThrow();
      expect(() =>
        insertThread.run(
          'bad_hint',
          '坏提示',
          null,
          'chapter_opening',
          'read_guided',
          'standard',
          'answer',
        ),
      ).toThrow();
      expect(() =>
        upgraded.db
          .prepare(
            `INSERT INTO companion_threads (id, book_id, title, cursor_phase, temp_track_override, created_at, updated_at)
             VALUES ('bad_override', 'b_v24', '坏覆写', 'chapter_opening', 'read_guided', 't1', 't1')`,
          )
          .run(),
      ).toThrow();
      expect(() =>
        insertMessage.run(
          'bad_role',
          'thread_a',
          9,
          'system',
          'opening',
          'x',
          null,
        ),
      ).toThrow();
      expect(() =>
        insertMessage.run('bad_kind', 'thread_a', 9, 'user', 'exam', 'x', null),
      ).toThrow();
      // STRICT typing rejects non-integer seq.
      expect(() =>
        insertMessage.run(
          'bad_seq',
          'thread_a',
          'ten',
          'user',
          'coach_turn',
          'x',
          null,
        ),
      ).toThrow();
      // Unique (thread_id, seq) and unique request_id.
      expect(() =>
        insertMessage.run(
          'dup_seq',
          'thread_a',
          1,
          'user',
          'coach_turn',
          'x',
          null,
        ),
      ).toThrow();
      expect(() =>
        insertMessage.run(
          'dup_req',
          'thread_b',
          1,
          'user',
          'coach_turn',
          'x',
          'req-1',
        ),
      ).toThrow();

      // Deleting a parent thread cascades messages and nulls child parent_thread_id.
      upgraded.db
        .prepare("DELETE FROM companion_threads WHERE id = 'thread_a'")
        .run();
      expect(
        upgraded.db
          .prepare('SELECT count(*) AS n FROM companion_messages')
          .get(),
      ).toEqual({ n: 0 });
      expect(
        upgraded.db
          .prepare(
            "SELECT parent_thread_id FROM companion_threads WHERE id = 'thread_b'",
          )
          .get(),
      ).toEqual({ parent_thread_id: null });

      // Deleting referenced cursor targets sets cursor columns to NULL.
      upgraded.db.prepare("DELETE FROM reading_units WHERE id = 'u_v24'").run();
      expect(
        upgraded.db
          .prepare(
            "SELECT cursor_unit_id FROM companion_threads WHERE id = 'thread_b'",
          )
          .get(),
      ).toEqual({ cursor_unit_id: null });
      upgraded.db
        .prepare("DELETE FROM argument_clusters WHERE id = 'c_v24'")
        .run();
      expect(
        upgraded.db
          .prepare(
            "SELECT cursor_cluster_id FROM companion_threads WHERE id = 'thread_b'",
          )
          .get(),
      ).toEqual({ cursor_cluster_id: null });

      // Deleting the book cascades remaining companion threads; archive table stays distinct.
      upgraded.db.prepare("DELETE FROM books WHERE id = 'b_v24'").run();
      expect(
        upgraded.db
          .prepare('SELECT count(*) AS n FROM companion_threads')
          .get(),
      ).toEqual({ n: 0 });
      expect(
        upgraded.db
          .prepare('SELECT count(*) AS n FROM checkpoint_threads')
          .get(),
      ).toEqual({ n: 0 });
    } finally {
      upgraded.close();
    }
  });

  it('migrates v24 to v25 by adding nullable companion_lesson_json without table rebuild and preserves existing prep state rows', () => {
    const dataDir = initializeDataDir(makeTempDir());
    const clock = createManualClock('2026-12-29T07:00:00.000Z');
    const previous = openDatabase({
      dataDir,
      clock,
      migrations: DEFAULT_MIGRATIONS.slice(0, 24),
    });
    try {
      expect(previous.schemaVersion).toBe(24);
      const columnsBefore = previous.db
        .prepare("PRAGMA table_info('chapter_prep_states')")
        .all() as Array<{ name: string }>;
      expect(columnsBefore.map((column) => column.name)).not.toContain(
        'companion_lesson_json',
      );
      previous.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, allow_outbound_content, page_count, import_status, created_at, updated_at)
           VALUES ('b_v25', 'hash_v25', 'Lesson Book', 'book.pdf', 100, 'books/b_v25.pdf', 'cognitive', 1, 10, 'readable', 't1', 't1')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, created_at, section_kind)
           VALUES ('ch_v25', 'b_v25', 0, '第一章', 1, 1, 10, '1', '10', 'outline', 1.0, 't1', 'content')`,
        )
        .run();
      previous.db
        .prepare(
          `INSERT INTO chapter_prep_states (chapter_id, book_id, status, total_clusters, usable_clusters, total_objects, pre_reading_map_json, prepared_at, updated_at)
           VALUES ('ch_v25', 'b_v25', 'ready', 2, 2, 5, '{"schemaVer":1}', 't1', 't1')`,
        )
        .run();
    } finally {
      previous.close();
    }

    const upgraded = openDatabase({ dataDir, clock });
    try {
      expect(LATEST_SCHEMA_VERSION).toBe(25);
      expect(upgraded.schemaVersion).toBe(25);
      expect(upgraded.db.prepare('PRAGMA user_version').get()).toEqual({
        user_version: 25,
      });
      expect(
        upgraded.db
          .prepare(
            'SELECT version, name FROM schema_migrations WHERE version = 25',
          )
          .get(),
      ).toEqual({
        version: 25,
        name: 'chapter_prep_companion_lesson',
      });
      const columns = upgraded.db
        .prepare("PRAGMA table_info('chapter_prep_states')")
        .all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: unknown;
      }>;
      const lessonColumn = columns.find(
        (column) => column.name === 'companion_lesson_json',
      );
      expect(lessonColumn).toMatchObject({
        type: 'TEXT',
        notnull: 0,
        dflt_value: null,
      });
      // Existing table columns, rowid and index survive the incremental ALTER.
      expect(columns.map((column) => column.name)).toEqual(
        expect.arrayContaining([
          'chapter_id',
          'book_id',
          'status',
          'pre_reading_map_json',
          'prep_mode',
          'companion_lesson_json',
        ]),
      );
      expect(
        upgraded.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_chapter_prep_states_status'",
          )
          .get(),
      ).toEqual({ name: 'idx_chapter_prep_states_status' });
      expect(
        upgraded.db
          .prepare(
            "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE 'chapter_prep_states_%'",
          )
          .get(),
      ).toEqual({ n: 0 });
      const row = upgraded.db
        .prepare(
          'SELECT rowid, status, pre_reading_map_json, companion_lesson_json FROM chapter_prep_states WHERE chapter_id = ?',
        )
        .get('ch_v25') as {
        rowid: number;
        status: string;
        pre_reading_map_json: string | null;
        companion_lesson_json: string | null;
      };
      expect(row).toEqual({
        rowid: expect.any(Number),
        status: 'ready',
        pre_reading_map_json: '{"schemaVer":1}',
        companion_lesson_json: null,
      });
      upgraded.db
        .prepare(
          'UPDATE chapter_prep_states SET companion_lesson_json = ? WHERE chapter_id = ?',
        )
        .run('{"lessonVersion":1}', 'ch_v25');
      expect(
        upgraded.db
          .prepare(
            'SELECT companion_lesson_json FROM chapter_prep_states WHERE chapter_id = ?',
          )
          .get('ch_v25'),
      ).toEqual({ companion_lesson_json: '{"lessonVersion":1}' });
    } finally {
      upgraded.close();
    }
  });
});

function initialJudgment(db: DatabaseSync) {
  return db
    .prepare(
      `SELECT ko.id AS object_id,ko.status,ko.state_version AS object_version,ri.id AS item_id,ri.state_version AS item_version,ri.due_at,
 json_extract(ri.fsrs_state_json,'$.reps') AS reps,l.rating,e.id AS event_id,e.event_type,e.state_write
 FROM knowledge_objects ko JOIN review_items ri ON ri.knowledge_object_id=ko.id
 JOIN review_logs l ON l.review_item_id=ri.id JOIN learning_events e ON e.id=l.learning_event_id
 WHERE ko.id='point' AND e.book_id=ko.book_id AND ri.book_id=ko.book_id AND l.book_id=ko.book_id`,
    )
    .get();
}

function seedInitialJudgment(db: DatabaseSync, now: string) {
  const state = createInitialFsrsCardState(now);
  const { after } = scheduleFsrsReview({ state, nowIso: now, rating: 'good' });
  const beforeJson = JSON.stringify(state);
  const afterJson = JSON.stringify(after);
  db.prepare(
    `INSERT INTO books(id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,allow_outbound_content,page_count,import_status,created_at,updated_at)
 VALUES('book','synthetic','Book','book.pdf',1,'books/book.pdf','cognitive',1,1,'readable',?,?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO knowledge_objects(id,book_id,object_type,statement,anchors_json,status,state_version,created_at,updated_at)
 VALUES('point','book','claim','提取有助于记忆','[]','judged',2,?,?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO review_items(id,book_id,knowledge_object_id,fsrs_state_json,baseline_before_today_json,last_judged_local_day,due_at,last_verdict,last_rating,created_at,updated_at)
 VALUES('item','book','point',?,?,'2026-01-01',?,'hit','good',?,?)`,
  ).run(afterJson, beforeJson, after.due, now, now);
  db.prepare(
    `INSERT INTO learning_events(id,book_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,state_write,started_at,local_day,created_at,confirmed_at,scheduler_before_json,scheduler_after_json)
 VALUES('judgment','book','["point"]','checkpoint','cluster_end','{}',1,?,'2026-01-01',?,?,?,?)`,
  ).run(
    now,
    now,
    now,
    JSON.stringify({ point: state }),
    JSON.stringify({ point: after }),
  );
  db.prepare(
    `INSERT INTO review_logs(id,book_id,review_item_id,learning_event_id,rating,rating_source,scheduler_before_json,scheduler_after_json,local_day,reviewed_at)
 VALUES('log','book','item','judgment','good','user_confirmed',?,?,'2026-01-01',?)`,
  ).run(beforeJson, afterJson, now);
}
