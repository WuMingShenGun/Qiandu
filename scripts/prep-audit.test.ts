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

  const insertLog = db.prepare(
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
  ) => {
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
  };
  addLog('log-1', 'prep', 'succeeded', 1000, 200, null);
  addLog('log-2', 'prep', 'succeeded', 3000, 400, null);
  addLog('log-3', 'prep', 'failed', 500, 100, 'TIMEOUT');
  addLog('log-4', 'prep', 'failed', 700, 50, 'IDLE_TIMEOUT');
  addLog('log-5', 'prep', 'failed', 900, 10, 'HARD_TIMEOUT');
  addLog('log-6', 'prep', 'failed', 2000, 900, 'UPSTREAM_ERROR');
  addLog('log-7', 'prep', 'canceled', 300, 0, 'CANCELED');
  addLog('log-8', 'chat', 'succeeded', 9999, 9999, null);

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
