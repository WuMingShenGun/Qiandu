import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, expect, test } from 'vitest';
import { DEFAULT_MIGRATIONS } from '../apps/server/src/db/migrations.ts';
import { runPrepAuditCli } from './prep-audit.ts';

const cli = join(import.meta.dirname, 'prep-audit.ts');
const tempDirs: string[] = [];
const schemaDirs: string[] = [];
const schemaTemplates = new Map<string, string>();

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  while (schemaDirs.length > 0) {
    const dir = schemaDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function schemaTemplatePath(withSectionKind: boolean): string {
  const key = withSectionKind ? 'latest' : 'pre-v14';
  const existing = schemaTemplates.get(key);
  if (existing) return existing;
  const dir = mkdtempSync(join(tmpdir(), 'prep-audit-schema-'));
  schemaDirs.push(dir);
  const templatePath = join(dir, 'template.sqlite');
  // Migrate once per schema variant, then copy into each test's temp dir so
  // every fixture stays isolated without repeating the slow migrations.
  const db = new DatabaseSync(templatePath, {
    enableForeignKeyConstraints: true,
  });
  // v14 adds section_kind; simulate a pre-v14 database for the compatibility test.
  const migrations = withSectionKind
    ? DEFAULT_MIGRATIONS
    : DEFAULT_MIGRATIONS.filter((migration) => migration.version < 14);
  for (const migration of migrations) {
    migration.up(db, '2026-01-01T00:00:00Z');
  }
  db.close();
  schemaTemplates.set(key, templatePath);
  return templatePath;
}

function runAudit(args: string[]) {
  let stdout = '';
  let stderr = '';
  const status = runPrepAuditCli(args, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { status, stdout, stderr };
}

function runAuditCli(args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
  });
}

function createFixture(
  options: {
    includeSectionKind?: boolean;
    withEnglishCip?: boolean;
    wal?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'prep-audit-'));
  tempDirs.push(dir);
  const dbPath = join(dir, 'audit.sqlite');
  copyFileSync(
    schemaTemplatePath(options.includeSectionKind !== false),
    dbPath,
  );
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  const chapterColumns = (
    db.prepare('PRAGMA table_info(book_chapters)').all() as Array<{
      name: string;
    }>
  ).map((column) => column.name);
  const hasSectionKind = chapterColumns.includes('section_kind');
  if (!hasSectionKind && options.includeSectionKind !== false) {
    db.exec(
      "ALTER TABLE book_chapters ADD COLUMN section_kind TEXT NOT NULL DEFAULT 'content'",
    );
  }

  const insertBook = db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  );
  insertBook.run(
    'book-1',
    'hash-1',
    '合成测试书',
    'fixture.pdf',
    1000,
    'books/fixture.pdf',
    '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00Z',
  );
  insertBook.run(
    'book-2',
    'hash-2',
    '其他书',
    'other.pdf',
    1000,
    'books/other.pdf',
    '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00Z',
  );

  const chapterColumnsList =
    hasSectionKind || options.includeSectionKind !== false
      ? ',section_kind'
      : '';
  const insertChapter = db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at${chapterColumnsList})
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?${chapterColumnsList ? ',?' : ''})`,
  );
  const addChapter = (
    id: string,
    bookId: string,
    index: number,
    title: string,
    sectionKind: string,
  ) => {
    const params: string[] = [
      id,
      bookId,
      String(index),
      title,
      '1',
      '1',
      '10',
      '1',
      '10',
      'outline',
      '0.9',
      '2026-01-01T00:00:00Z',
    ];
    if (chapterColumnsList) params.push(sectionKind);
    insertChapter.run(...params);
  };
  addChapter('ch-1', 'book-1', 0, '第一章 人类简史', 'content');
  addChapter('ch-2', 'book-1', 1, '版权页', 'front_matter');
  addChapter('ch-3', 'book-1', 2, '第二章 帝国的兴起', 'content');
  addChapter('ch-9', 'book-2', 0, '其他书章节', 'content');

  const insertState = db.prepare(
    'INSERT INTO chapter_prep_states (chapter_id,book_id,status,updated_at) VALUES (?,?,?,?)',
  );
  insertState.run('ch-1', 'book-1', 'ready', '2026-01-01T00:00:00Z');
  insertState.run('ch-3', 'book-1', 'failed', '2026-01-01T00:00:00Z');
  insertState.run('ch-9', 'book-2', 'ready', '2026-01-01T00:00:00Z');

  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,importance,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  const addObject = (
    id: string,
    bookId: string,
    chapterId: string | null,
    seq: number,
    statement: string,
    importance: number,
  ) => {
    insertObject.run(
      id,
      bookId,
      chapterId,
      String(seq),
      'claim',
      statement,
      '[]',
      String(importance),
      '2026-01-01T00:00:00Z',
      '2026-01-01T00:00:00Z',
    );
  };
  addObject(
    'obj-1',
    'book-1',
    'ch-1',
    0,
    '人类依靠虚构故事形成大规模协作。',
    5,
  );
  addObject(
    'obj-2',
    'book-1',
    'ch-1',
    1,
    '本书定价为68.00元，ISBN 978-7-xxx。',
    2,
  );
  addObject(
    'obj-3',
    'book-1',
    'ch-1',
    2,
    '这是一个孤立知识点，提到版权页。',
    3,
  );
  addObject(
    'obj-4',
    'book-1',
    'ch-2',
    0,
    '某某出版社出版，CIP核字（2020）第123号，© 2020。',
    1,
  );
  addObject('obj-5', 'book-1', 'ch-3', 0, '帝国扩张依赖道路与税收。', 4);
  addObject(
    'obj-6',
    'book-1',
    'ch-3',
    1,
    '该版本采用16开本，第三次印刷，第2版次，总价68元整；一元论只是哲学术语。',
    3,
  );
  addObject('obj-9', 'book-2', 'ch-9', 0, '其他书 ISBN 999。', 4);
  if (options.withEnglishCip) {
    addObject(
      'obj-en-1',
      'book-1',
      'ch-3',
      2,
      'The principle of discipline makes participants follow a recipe in municipal policy.',
      4,
    );
    addObject(
      'obj-en-2',
      'book-1',
      'ch-3',
      3,
      'Cataloging in Publication (CIP) data.',
      4,
    );
  }

  const insertCluster = db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  insertCluster.run(
    'cluster-1',
    'book-1',
    'ch-1',
    '0',
    '人类通过共同想象建立秩序。',
    '[]',
    '[]',
    JSON.stringify(['obj-1', 'obj-2']),
    '[]',
    '5',
    '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00Z',
  );
  insertCluster.run(
    'cluster-2',
    'book-1',
    'ch-3',
    '0',
    '该书版权归出版社所有。',
    '[]',
    '[]',
    JSON.stringify(['obj-5', 'obj-6']),
    '[]',
    '4',
    '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00Z',
  );

  const logCols = (
    db.prepare('PRAGMA table_info(model_usage_logs)').all() as Array<{
      name: string;
    }>
  ).map((column) => column.name);
  const hasBookIdOnLogs = logCols.includes('book_id');
  const insertLog = hasBookIdOnLogs
    ? db.prepare(
        `INSERT INTO model_usage_logs (id,book_id,provider_id,model_id,task_type,status,latency_ms,output_tokens,error_code,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
    : db.prepare(
        `INSERT INTO model_usage_logs (id,provider_id,model_id,task_type,status,latency_ms,output_tokens,error_code,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      );
  const addLog = (
    id: string,
    taskType: string,
    status: string,
    latencyMs: number,
    outputTokens: number,
    errorCode: string | null,
    bookId: string | null = 'book-1',
  ) => {
    if (hasBookIdOnLogs) {
      insertLog.run(
        id,
        bookId,
        'prov-1',
        'model-1',
        taskType,
        status,
        String(latencyMs),
        String(outputTokens),
        errorCode,
        '2026-01-01T00:00:00Z',
      );
    } else {
      insertLog.run(
        id,
        'prov-1',
        'model-1',
        taskType,
        status,
        String(latencyMs),
        String(outputTokens),
        errorCode,
        '2026-01-01T00:00:00Z',
      );
    }
  };
  addLog('log-1', 'prep', 'succeeded', 1000, 200, null);
  addLog('log-2', 'prep', 'succeeded', 3000, 400, null);
  addLog('log-3', 'prep', 'failed', 500, 100, 'TIMEOUT');
  addLog('log-4', 'prep', 'failed', 700, 50, 'IDLE_TIMEOUT');
  addLog('log-5', 'prep', 'failed', 900, 10, 'HARD_TIMEOUT');
  addLog('log-6', 'prep', 'failed', 2000, 900, 'UPSTREAM_ERROR');
  addLog('log-7', 'prep', 'canceled', 300, 0, 'CANCELED');
  addLog('log-8', 'chat', 'succeeded', 9999, 9999, null);
  if (hasBookIdOnLogs) {
    addLog('log-other-book', 'prep', 'succeeded', 8888, 8888, null, 'book-2');
  }

  if (options.wal) db.prepare('PRAGMA journal_mode = WAL').get();
  db.close();
  return { dir, dbPath };
}

function keywordSection(output: string): string {
  const start = output.indexOf('## 关键词命中');
  const end = output.indexOf('## 各章清单');
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return output.slice(start, end);
}

test('matches CIP as a whole word and ignores ordinary English words', () => {
  const { dbPath } = createFixture({ withEnglishCip: true });
  const result = runAudit([dbPath, 'book-1']);
  expect(result.status, result.stderr).toBe(0);
  const hits = keywordSection(result.stdout);
  expect(hits).not.toContain('principle');
  for (const word of ['discipline', 'participants', 'recipe', 'municipal'])
    expect(hits).not.toContain(word);
  expect(hits).toContain(
    '- 知识点：Cataloging in Publication (CIP) data.（命中：CIP）',
  );
});

test('lists bibliographic keyword hits with chapter and original text', () => {
  const { dbPath } = createFixture();
  const result = runAudit([dbPath, 'book-1']);
  expect(result.status, result.stderr).toBe(0);
  const hits = keywordSection(result.stdout);
  expect(hits).toContain('共 5 条命中。');
  expect(hits).toContain('第一章 人类简史');
  expect(hits).toContain(
    '- 知识点：本书定价为68.00元，ISBN 978-7-xxx。（命中：ISBN、定价、元）',
  );
  expect(hits).toContain(
    '- 知识点：这是一个孤立知识点，提到版权页。（命中：版权）',
  );
  expect(hits).toContain(
    '- 知识点：某某出版社出版，CIP核字（2020）第123号，© 2020。（命中：出版社、CIP、©）',
  );
  expect(hits).toContain(
    '- 论点：该书版权归出版社所有。（命中：出版社、版权）',
  );
  expect(hits).toContain(
    '- 知识点：该版本采用16开本，第三次印刷，第2版次，总价68元整；一元论只是哲学术语。（命中：开本、版次、印刷、元）',
  );
  expect(hits).toContain('版权页');
  expect(hits).not.toContain('其他书');
  expect(hits).not.toContain('ISBN 999');
});

function chapterSection(output: string): string {
  const start = output.indexOf('## 各章清单');
  const end = output.indexOf('## 统计');
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return output.slice(start, end);
}

test('lists each chapter classification, status, clusters, children and isolated objects', () => {
  const { dbPath } = createFixture();
  const result = runAudit([dbPath, 'book-1']);
  expect(result.status, result.stderr).toBe(0);
  const inventory = chapterSection(result.stdout);
  expect(inventory).toContain('### 1. 第一章 人类简史');
  expect(inventory).toContain('### 2. 版权页');
  expect(inventory).toContain('### 3. 第二章 帝国的兴起');

  const first = inventory.slice(
    inventory.indexOf('### 1. 第一章 人类简史'),
    inventory.indexOf('### 2. 版权页'),
  );
  expect(first).toContain('- 归类：content');
  expect(first).toContain('- 状态：ready');
  expect(first).toContain('人类通过共同想象建立秩序。');
  expect(first).toContain(
    '知识点（importance 5）：人类依靠虚构故事形成大规模协作。',
  );
  expect(first).toContain(
    '知识点（importance 2）：本书定价为68.00元，ISBN 978-7-xxx。',
  );
  expect(first).toContain(
    '知识点（importance 3）：这是一个孤立知识点，提到版权页。',
  );
  expect(first).not.toContain('某某出版社');

  const second = inventory.slice(
    inventory.indexOf('### 2. 版权页'),
    inventory.indexOf('### 3. 第二章 帝国的兴起'),
  );
  expect(second).toContain('- 归类：front_matter');
  expect(second).toContain('- 状态：无记录');
  expect(second).toContain('- 论点：无');
  expect(second).toContain(
    '知识点（importance 1）：某某出版社出版，CIP核字（2020）第123号，© 2020。',
  );

  const third = inventory.slice(inventory.indexOf('### 3. 第二章 帝国的兴起'));
  expect(third).toContain('- 归类：content');
  expect(third).toContain('- 状态：failed');
  expect(third).toContain('该书版权归出版社所有。');
  expect(third).toContain('知识点（importance 4）：帝国扩张依赖道路与税收。');
  expect(third).not.toContain('孤立点（');
  expect(third).not.toContain('其他书');
});

function statsSection(output: string): string {
  const start = output.indexOf('## 统计');
  expect(start).toBeGreaterThanOrEqual(0);
  return output.slice(start);
}

test('summarizes chapters, content counts and prep call statistics', () => {
  const { dbPath } = createFixture();
  const result = runAudit([dbPath, 'book-1']);
  expect(result.status, result.stderr).toBe(0);
  const stats = statsSection(result.stdout);
  expect(stats).toContain('### 章节');
  expect(stats).toContain('- 章节总数：3');
  expect(stats).toContain('- 状态计数：');
  expect(stats).toContain('  - failed：1');
  expect(stats).toContain('  - ready：1');
  expect(stats).toContain('  - 无记录：1');
  expect(stats).toContain('### 知识点与论点');
  expect(stats).toContain('- 知识点总数：6');
  expect(stats).toContain('- 论点总数：2');
  expect(stats).toContain('### 备课调用');
  expect(stats).toContain('- 调用总数：7');
  expect(stats).toContain('- 成功：2');
  expect(stats).toContain('- 失败：4');
  expect(stats).toContain('- TIMEOUT：3（包含在失败内）');
  expect(stats).toContain('- 取消：1');
  expect(stats).toContain('- TIMEOUT 率：42.9%');
  expect(stats).toContain('- 平均耗时：1200 ms');
  expect(stats).toContain('- 最大耗时：3000 ms');
  expect(stats).toContain('- 最大输出 token：900');
  expect(stats).toContain('- 成功调用平均耗时：2000 ms');
  expect(stats).toContain('- 成功调用最大耗时：3000 ms');
  expect(stats).toContain('- 成功调用最大输出 token：400');
  expect(stats).not.toContain('9999');
});

test('writes the report to --out via the CLI and reports CLI errors with exit code 1', () => {
  const { dir, dbPath } = createFixture();
  const outPath = join(dir, 'report.md');
  const direct = runAudit([dbPath, 'book-1']);
  expect(direct.status, direct.stderr).toBe(0);
  const written = runAuditCli([dbPath, 'book-1', '--out', outPath]);
  expect(written.status, written.stderr).toBe(0);
  expect(written.stdout).toBe('');
  expect(readFileSync(outPath, 'utf8')).toBe(direct.stdout);
  const missingArguments = runAuditCli([]);
  expect(missingArguments.status).toBe(1);
  expect(missingArguments.stderr).toContain('Usage:');
  const missingFile = runAuditCli([join(dir, 'absent.sqlite'), 'book-1']);
  expect(missingFile.status).toBe(1);
  expect(missingFile.stderr).toContain('Database file not found');
});

test('opens the database read-only and never modifies it', () => {
  const { dir, dbPath } = createFixture();
  const before = readFileSync(dbPath);
  chmodSync(dbPath, 0o444);
  chmodSync(dir, 0o555);
  try {
    const result = runAudit([dbPath, 'book-1']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('## 关键词命中');
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual(['audit.sqlite']);
  } finally {
    chmodSync(dir, 0o755);
    chmodSync(dbPath, 0o644);
  }
});

test('audits a WAL-mode database without changing the main file', () => {
  const { dbPath } = createFixture({ wal: true });
  const before = readFileSync(dbPath);
  const result = runAudit([dbPath, 'book-1']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('## 关键词命中');
  expect(readFileSync(dbPath).equals(before)).toBe(true);
});

test('falls back to content classification for databases without section_kind', () => {
  const { dbPath } = createFixture({ includeSectionKind: false });
  const result = runAudit([dbPath, 'book-1']);
  expect(result.status, result.stderr).toBe(0);
  const inventory = chapterSection(result.stdout);
  expect(inventory).toContain('### 2. 版权页');
  expect(inventory).toContain('- 归类：content');
  expect(inventory).not.toContain('front_matter');
});

test('reports missing arguments, missing files and unknown books as errors', () => {
  const { dir, dbPath } = createFixture();
  const missingArgs = runAudit([]);
  expect(missingArgs.status).toBe(1);
  expect(missingArgs.stderr).toContain('Usage:');

  const missingFile = runAudit([join(dir, 'absent.sqlite'), 'book-1']);
  expect(missingFile.status).toBe(1);
  expect(missingFile.stderr).toContain('Database file not found');

  const missingBook = runAudit([dbPath, 'book-absent']);
  expect(missingBook.status).toBe(1);
  expect(missingBook.stderr).toContain('Book not found: book-absent');
});

test('handles a book with no chapters and no prep calls', () => {
  const { dbPath } = createFixture();
  const db = new DatabaseSync(dbPath);
  db.prepare('DELETE FROM model_usage_logs').run();
  db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    'book-empty',
    'hash-empty',
    '空书',
    'empty.pdf',
    100,
    'books/empty.pdf',
    '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00Z',
  );
  db.close();
  const result = runAudit([dbPath, 'book-empty']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('未发现关键词命中。');
  const stats = statsSection(result.stdout);
  expect(stats).toContain('- 章节总数：0');
  expect(stats).toContain('  - 无');
  expect(stats).toContain('- 调用总数：0');
  expect(stats).toContain('- TIMEOUT 率：—');
  expect(stats).toContain('- 平均耗时：—');
  expect(stats).toContain('- 最大耗时：—');
  expect(stats).toContain('- 最大输出 token：—');
  expect(stats).toContain('- 成功调用平均耗时：—');
});

test('prints compact --summary status table with error codes and active jobs', () => {
  const { dbPath } = createFixture();
  const db = new DatabaseSync(dbPath);
  db.prepare(
    `UPDATE chapter_prep_states SET status = 'failed', error_code = 'UPSTREAM_ERROR' WHERE chapter_id = 'ch-3'`,
  ).run();
  db.prepare(
    `INSERT INTO async_jobs (id,job_type,book_id,status,stage,progress_percent,processed_pages,total_pages,attempt,error_code,error_message,created_at,updated_at)
     VALUES ('job-live','prep','book-1','running','prep',50,5,10,1,NULL,NULL,'2026-01-01T00:00:00Z','2026-01-01T00:05:00Z')`,
  ).run();
  db.close();

  const before = readFileSync(dbPath);
  const result = runAuditCli([dbPath, 'book-1', '--summary']);
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(dbPath).equals(before)).toBe(true);
  expect(result.stdout).toContain('# 备课状态摘要');
  expect(result.stdout).toContain('活跃：job-live（prep，running，prep，50%）');
  expect(result.stdout).toContain('| 0 | `ch-1` | 第一章 人类简史 | content |');
  expect(result.stdout).toContain(
    '| 2 | `ch-3` | 第二章 帝国的兴起 | content | failed | UPSTREAM_ERROR |',
  );
  expect(result.stdout).not.toContain('## 各章清单');
});

test('supports --book-id option and rejects mismatched positional bookId', () => {
  const { dbPath } = createFixture();
  const byFlag = runAudit([dbPath, '--book-id', 'book-1']);
  expect(byFlag.status, byFlag.stderr).toBe(0);
  expect(byFlag.stdout).toContain('合成测试书（book-1）');
  expect(statsSection(byFlag.stdout)).not.toContain('8888');

  const bothEqual = runAudit([dbPath, 'book-1', '--book-id', 'book-1']);
  expect(bothEqual.status, bothEqual.stderr).toBe(0);
  expect(bothEqual.stdout).toBe(byFlag.stdout);

  const mismatch = runAudit([dbPath, 'book-1', '--book-id', 'book-2']);
  expect(mismatch.status).toBe(1);
  expect(mismatch.stderr).toContain('book-1');
  expect(mismatch.stderr).toContain('book-2');
});

test('notes fallback when database predates v19 book_id column on model_usage_logs', () => {
  const { dbPath } = createFixture({ includeSectionKind: false });
  const result = runAudit([dbPath, 'book-1']);
  expect(result.status, result.stderr).toBe(0);
  expect(statsSection(result.stdout)).toContain('book_id');
  expect(statsSection(result.stdout)).toContain('全库');
});

test('renders --job-id perspective and asserts clean vs all six red flag types', () => {
  // Clean fixture: zero red flags, --assert returns 0.
  const cleanDir = mkdtempSync(join(tmpdir(), 'prep-audit-clean-'));
  tempDirs.push(cleanDir);
  const cleanPath = join(cleanDir, 'clean.sqlite');
  copyFileSync(schemaTemplatePath(true), cleanPath);
  const cdb = new DatabaseSync(cleanPath, {
    enableForeignKeyConstraints: true,
  });
  cdb
    .prepare(
      `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,created_at,updated_at)
       VALUES ('b1','h1','Clean Book','c.pdf',100,'books/c.pdf','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
    )
    .run();
  cdb
    .prepare(
      `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,section_kind,created_at)
       VALUES ('c1','b1',0,'第一章',1,1,10,'1','10','outline',1.0,'content','2026-01-01T00:00:00Z'),
              ('c2','b1',1,'前言',1,11,12,'11','12','outline',1.0,'front_matter','2026-01-01T00:00:00Z')`,
    )
    .run();
  cdb
    .prepare(
      `INSERT INTO chapter_prep_states (chapter_id,book_id,status,total_clusters,usable_clusters,updated_at)
       VALUES ('c1','b1','ready',1,1,'2026-01-01T00:00:00Z')`,
    )
    .run();
  cdb
    .prepare(
      `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,created_at,updated_at)
       VALUES ('o1','b1','c1',0,'claim','核心观点','[]','candidate',4,0,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
    )
    .run();
  cdb
    .prepare(
      `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,is_orphaned,created_at,updated_at)
       VALUES ('cl1','b1','c1',0,'论点一','[]','[]','["o1"]','[]',4,0,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
    )
    .run();
  cdb
    .prepare(
      `INSERT INTO questions (id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
       VALUES ('q1','b1','c1','cl1','cluster_checkpoint','提问','[]','["o1"]','[]','2026-01-01T00:00:00Z')`,
    )
    .run();
  cdb
    .prepare(
      `INSERT INTO async_jobs (id,job_type,book_id,status,stage,attempt,error_code,error_message,started_at,finished_at,created_at,updated_at)
       VALUES ('job-ok','prep','b1','succeeded','qc',1,NULL,NULL,'2026-01-01T00:01:00Z','2026-01-01T00:02:00Z','2026-01-01T00:00:00Z','2026-01-01T00:02:00Z')`,
    )
    .run();
  cdb
    .prepare(
      `INSERT INTO parse_checkpoints (job_id,book_id,stage,item_key,status,updated_at)
       VALUES ('job-ok','b1','prep','chapter:c1:stage2','completed','2026-01-01T00:02:00Z')`,
    )
    .run();
  cdb.close();

  const cleanResult = runAudit([
    cleanPath,
    '--book-id',
    'b1',
    '--job-id',
    'job-ok',
    '--assert',
  ]);
  expect(cleanResult.status, cleanResult.stdout + cleanResult.stderr).toBe(0);
  expect(cleanResult.stdout).toContain('## 任务视角');
  expect(cleanResult.stdout).toContain('job-ok');
  expect(cleanResult.stdout).toContain('succeeded');
  expect(cleanResult.stdout).toContain('第一章');
  expect(cleanResult.stdout).toContain('## 红灯');
  expect(cleanResult.stdout).toContain('红灯计数：0');

  // Dirty fixture exercising all 6 red flag rules.
  const dirtyDir = mkdtempSync(join(tmpdir(), 'prep-audit-dirty-'));
  tempDirs.push(dirtyDir);
  const dirtyPath = join(dirtyDir, 'dirty.sqlite');
  copyFileSync(cleanPath, dirtyPath);
  const ddb = new DatabaseSync(dirtyPath, {
    enableForeignKeyConstraints: true,
  });
  // Disable FK temporarily so we can test dangling object references? Actually JSON arrays have no FK.
  ddb
    .prepare(
      `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,section_kind,created_at)
       VALUES ('c3','b1',2,'第二章',1,13,20,'13','20','outline',1.0,'content','2026-01-01T00:00:00Z'),
              ('c4','b1',3,'第三章',1,21,30,'21','30','outline',1.0,'content','2026-01-01T00:00:00Z')`,
    )
    .run();
  // Rule 1 & 2: c1 ready with total_clusters=2, usable_clusters=0 (actual 1 total, 1 usable)
  ddb
    .prepare(
      `UPDATE chapter_prep_states SET status='ready', total_clusters=2, usable_clusters=0 WHERE chapter_id='c1'`,
    )
    .run();
  // Rule 2 (partial_available with usable==total)
  ddb
    .prepare(
      `INSERT INTO chapter_prep_states (chapter_id,book_id,status,total_clusters,usable_clusters,updated_at)
       VALUES ('c3','b1','partial_available',0,0,'2026-01-01T00:00:00Z')`,
    )
    .run();
  // Rule 5: non-content chapter c2 marked ready
  ddb
    .prepare(
      `INSERT INTO chapter_prep_states (chapter_id,book_id,status,total_clusters,usable_clusters,updated_at)
       VALUES ('c2','b1','ready',0,0,'2026-01-01T00:00:00Z')`,
    )
    .run();
  // Rule 3: cluster points to missing / orphaned / disabled knowledge object
  ddb
    .prepare(
      `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,created_at,updated_at)
       VALUES ('o-orph','b1','c1',1,'claim','孤儿','[]','candidate',2,1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'),
              ('o-dis','b1','c1',2,'claim','禁用','[]','disabled',2,0,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
    )
    .run();
  ddb
    .prepare(
      `UPDATE argument_clusters SET child_object_ids_json='["o1","o-missing","o-orph","o-dis"]' WHERE id='cl1'`,
    )
    .run();
  // Rule 4: question coverage_object_ids_json points to missing object
  ddb
    .prepare(
      `UPDATE questions SET coverage_object_ids_json='["o1","q-missing"]' WHERE id='q1'`,
    )
    .run();
  // Rule 6: job-ok succeeded, yet covered chapter c4 is failed
  ddb
    .prepare(
      `INSERT INTO chapter_prep_states (chapter_id,book_id,status,total_clusters,usable_clusters,updated_at)
       VALUES ('c4','b1','failed',0,0,'2026-01-01T00:00:00Z')`,
    )
    .run();
  ddb
    .prepare(
      `INSERT INTO parse_checkpoints (job_id,book_id,stage,item_key,status,updated_at)
       VALUES ('job-ok','b1','prep','chapter:c4:stage1','completed','2026-01-01T00:02:00Z')`,
    )
    .run();
  ddb.close();

  // Without --assert: exits 0 but still reports red flags.
  const reportOnly = runAudit([
    dirtyPath,
    '--book-id',
    'b1',
    '--job-id',
    'job-ok',
  ]);
  expect(reportOnly.status, reportOnly.stderr).toBe(0);
  const redSection = reportOnly.stdout.slice(
    reportOnly.stdout.indexOf('## 红灯'),
  );
  expect(redSection).toContain('total_clusters');
  expect(redSection).toContain('usable_clusters');
  expect(redSection).toContain('partial_available');
  expect(redSection).toContain('o-missing');
  expect(redSection).toContain('o-orph');
  expect(redSection).toContain('o-dis');
  expect(redSection).toContain('q-missing');
  expect(redSection).toContain('front_matter');
  expect(redSection).toContain('job-ok');
  expect(redSection).toContain('c4');

  // With --assert: exits 3!
  const asserted = runAudit([
    dirtyPath,
    '--book-id',
    'b1',
    '--job-id',
    'job-ok',
    '--assert',
  ]);
  expect(asserted.status).toBe(3);
});

test('reports stemStyle metrics in --summary and full audit modes', () => {
  const { dbPath } = createFixture();
  const db = new DatabaseSync(dbPath);
  const insertQuestion = db.prepare(
    `INSERT INTO questions (id,book_id,chapter_id,cluster_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  // Natural CJK (18 non-whitespace chars)
  insertQuestion.run(
    'q-natural',
    'book-1',
    'ch-1',
    'cluster-1',
    'cluster_checkpoint',
    '站在农民的角度看，农业革命为什么反而更累？',
    '[]',
    '["obj-1"]',
    '[]',
    '2026-01-01T00:00:00Z',
  );
  // Bureaucratic CJK (27 non-whitespace chars)
  insertQuestion.run(
    'q-bureau',
    'book-1',
    'ch-1',
    null,
    'single_checkpoint',
    '请从生态地位、亲缘归属与演化格局三个维度，说明智人为何胜出？',
    '[]',
    '["obj-1"]',
    '[]',
    '2026-01-01T00:00:00Z',
  );
  // Over-cap CJK (92 non-whitespace chars)
  insertQuestion.run(
    'q-long-cjk',
    'book-1',
    'ch-1',
    null,
    'variant',
    '为什么'.repeat(30) + '呢？',
    '[]',
    '["obj-1"]',
    '[]',
    '2026-01-01T00:00:00Z',
  );
  // Normal English (21 words)
  insertQuestion.run(
    'q-en-ok',
    'book-1',
    'ch-1',
    null,
    'variant',
    'Why do spaced retrieval sessions outperform passive rereading when you need to recall an argument clearly weeks after finishing the book?',
    '[]',
    '["obj-1"]',
    '[]',
    '2026-01-01T00:00:00Z',
  );
  // Excluded pre_reading (must NOT be counted)
  insertQuestion.run(
    'q-pre',
    'book-1',
    'ch-1',
    null,
    'pre_reading',
    '作者在文中指出，这道读前题不应被计入审计统计。',
    '[]',
    '[]',
    '[]',
    '2026-01-01T00:00:00Z',
  );
  db.close();

  const summary = runAudit([dbPath, 'book-1', '--summary']);
  expect(summary.status, summary.stderr).toBe(0);
  expect(summary.stdout).toContain(
    '- 题干风格：共 4 题｜CJK 均值 48 字（最大 92 字）｜非 CJK 均值 21 词（最大 21 词）｜命中 2 题（50.0%，公文腔 1 (25.0%) / 超长 1）',
  );

  const full = runAudit([dbPath, 'book-1']);
  expect(full.status, full.stderr).toBe(0);
  const stats = statsSection(full.stdout);
  expect(stats).toContain('### 题干风格');
  expect(stats).toContain(
    '- 审计题干总数：4（范围：cluster_checkpoint / single_checkpoint / variant）',
  );
  expect(stats).toContain('- 公文腔命中：1（25.0%）');
  expect(stats).toContain(
    '- 超长命中：1（阈值：CJK > 90 字 / 非 CJK > 60 词）',
  );
  expect(stats).toContain('- 总命中（公文腔或超长）：2（50.0%）');
  expect(stats).toContain('`q-bureau`');
  expect(stats).toContain('`q-long-cjk`');
  expect(stats).not.toContain('`q-pre`');
});
