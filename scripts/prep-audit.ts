import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = [
  'Usage: node scripts/prep-audit.ts <sqlite-path> <bookId> [--summary] [--out file.md]',
  'Opens the SQLite database read-only and prints a Markdown prep audit report (or compact --summary status table).',
  'For a WAL-mode database, SQLite may create or require -shm/-wal sidecar files next to it (the directory must be writable for those); the main database file is never modified.',
].join('\n');

interface Keyword {
  readonly label: string;
  readonly pattern: RegExp;
}

const KEYWORDS: readonly Keyword[] = [
  { label: 'ISBN', pattern: /isbn/i },
  { label: '定价', pattern: /定价/ },
  { label: '开本', pattern: /开本/ },
  { label: '印次', pattern: /印次/ },
  { label: '版次', pattern: /版次/ },
  { label: '出版社', pattern: /出版社/ },
  { label: '印刷', pattern: /印刷/ },
  { label: 'CIP', pattern: /\bCIP\b/i },
  { label: '版权', pattern: /版权/ },
  { label: '©', pattern: /©/ },
  { label: '元', pattern: /\d+(?:[.,]\d+)*\s*元(?:整)?/ },
];

interface BookRow {
  readonly id: string;
  readonly title: string;
  readonly prep_status: string | null;
  readonly active_l2_denominator: number | null;
  readonly prep_denominator_locked: number | null;
}

interface ChapterStateRow {
  readonly chapter_id: string;
  readonly status: string;
  readonly error_code: string | null;
}

interface ActiveJobRow {
  readonly id: string;
  readonly job_type: string;
  readonly status: string;
  readonly stage: string | null;
  readonly progress_percent: number;
  readonly error_code: string | null;
  readonly updated_at: string;
}

interface ChapterRow {
  readonly id: string;
  readonly chapter_index: number;
  readonly title: string;
  readonly section_kind: string;
}

interface ObjectRow {
  readonly id: string;
  readonly chapter_id: string | null;
  readonly chapter_seq: number;
  readonly statement: string;
  readonly importance: number;
}

interface ClusterRow {
  readonly id: string;
  readonly chapter_id: string;
  readonly cluster_seq: number;
  readonly claim: string;
  readonly child_object_ids_json: string;
}

interface Hit {
  readonly kind: '论点' | '知识点';
  readonly text: string;
  readonly keywords: readonly string[];
}

function normalizeText(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ').trim();
}

function matchedKeywords(text: string): string[] {
  return KEYWORDS.filter((keyword) => keyword.pattern.test(text)).map(
    (keyword) => keyword.label,
  );
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as unknown as Array<{ readonly name: string }>;
  return new Set(rows.map((row) => row.name));
}

function loadBook(db: DatabaseSync, bookId: string): BookRow {
  const columns = tableColumns(db, 'books');
  const prepStatus = columns.has('prep_status')
    ? 'prep_status'
    : 'NULL AS prep_status';
  const denominator = columns.has('active_l2_denominator')
    ? 'active_l2_denominator'
    : 'NULL AS active_l2_denominator';
  const locked = columns.has('prep_denominator_locked')
    ? 'prep_denominator_locked'
    : 'NULL AS prep_denominator_locked';
  const row = db
    .prepare(
      `SELECT id, title, ${prepStatus}, ${denominator}, ${locked} FROM books WHERE id = ?`,
    )
    .get(bookId) as unknown as BookRow | undefined;
  if (!row) throw new Error(`Book not found: ${bookId}`);
  return row;
}

function loadChapters(db: DatabaseSync, bookId: string): ChapterRow[] {
  const hasSectionKind = tableColumns(db, 'book_chapters').has('section_kind');
  const sectionKindSelect = hasSectionKind
    ? 'section_kind'
    : "'content' AS section_kind";
  return db
    .prepare(
      `SELECT id, chapter_index, title, ${sectionKindSelect}
       FROM book_chapters WHERE book_id = ? ORDER BY chapter_index, id`,
    )
    .all(bookId) as unknown as ChapterRow[];
}

function loadObjects(db: DatabaseSync, bookId: string): ObjectRow[] {
  return db
    .prepare(
      `SELECT id, chapter_id, chapter_seq, statement, importance
       FROM knowledge_objects WHERE book_id = ? ORDER BY chapter_seq, id`,
    )
    .all(bookId) as unknown as ObjectRow[];
}

function loadClusters(db: DatabaseSync, bookId: string): ClusterRow[] {
  return db
    .prepare(
      `SELECT id, chapter_id, cluster_seq, claim, child_object_ids_json
       FROM argument_clusters WHERE book_id = ? ORDER BY cluster_seq, id`,
    )
    .all(bookId) as unknown as ClusterRow[];
}

function loadChapterStates(
  db: DatabaseSync,
  bookId: string,
): Map<string, ChapterStateRow> {
  const columns = tableColumns(db, 'chapter_prep_states');
  const errorCode = columns.has('error_code')
    ? 'error_code'
    : 'NULL AS error_code';
  const rows = db
    .prepare(
      `SELECT chapter_id, status, ${errorCode} FROM chapter_prep_states WHERE book_id = ?`,
    )
    .all(bookId) as unknown as ChapterStateRow[];
  return new Map(rows.map((row) => [row.chapter_id, row]));
}

function loadStates(db: DatabaseSync, bookId: string): Map<string, string> {
  const states = loadChapterStates(db, bookId);
  return new Map([...states.entries()].map(([id, row]) => [id, row.status]));
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`,
    )
    .get(table) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

function renderSummary(db: DatabaseSync, bookId: string): string {
  const book = loadBook(db, bookId);
  const chapters = loadChapters(db, bookId);
  const states = loadChapterStates(db, bookId);
  const objectCols = tableColumns(db, 'knowledge_objects');
  const clusterCols = tableColumns(db, 'argument_clusters');
  const activeObjFilter =
    objectCols.has('is_orphaned') && objectCols.has('status')
      ? `is_orphaned = 0 AND status != 'disabled'`
      : '1 = 1';
  const orphanObjExpr = objectCols.has('is_orphaned') ? 'is_orphaned = 1' : '0';
  const activeClusterFilter = clusterCols.has('is_orphaned')
    ? 'is_orphaned = 0'
    : '1 = 1';
  const staleClusterExpr = clusterCols.has('stale') ? 'stale = 1' : '0';

  const l2ByChapter = new Map<string, number>();
  for (const row of db
    .prepare(
      `SELECT chapter_id, count(*) AS n FROM knowledge_objects
       WHERE book_id = ? AND ${activeObjFilter} GROUP BY chapter_id`,
    )
    .all(bookId) as Array<{ chapter_id: string | null; n: number }>) {
    if (row.chapter_id) l2ByChapter.set(row.chapter_id, Number(row.n));
  }
  const orphanedL2 = Number(
    (
      db
        .prepare(
          `SELECT count(*) AS n FROM knowledge_objects WHERE book_id = ? AND ${orphanObjExpr}`,
        )
        .get(bookId) as { n?: number } | undefined
    )?.n ?? 0,
  );

  const clustersByChapter = new Map<string, { total: number; stale: number }>();
  for (const row of db
    .prepare(
      `SELECT chapter_id, count(*) AS total,
              SUM(CASE WHEN ${staleClusterExpr} THEN 1 ELSE 0 END) AS stale
       FROM argument_clusters
       WHERE book_id = ? AND ${activeClusterFilter} GROUP BY chapter_id`,
    )
    .all(bookId) as Array<{
    chapter_id: string;
    total: number;
    stale: number;
  }>) {
    clustersByChapter.set(row.chapter_id, {
      total: Number(row.total),
      stale: Number(row.stale ?? 0),
    });
  }

  const questionsByChapter = new Map<string, number>();
  let totalQuestions = 0;
  if (tableExists(db, 'questions')) {
    for (const row of db
      .prepare(
        `SELECT chapter_id, count(*) AS n FROM questions WHERE book_id = ? GROUP BY chapter_id`,
      )
      .all(bookId) as Array<{ chapter_id: string | null; n: number }>) {
      const count = Number(row.n);
      totalQuestions += count;
      if (row.chapter_id) questionsByChapter.set(row.chapter_id, count);
    }
  }

  const totalActiveL2 = [...l2ByChapter.values()].reduce((a, b) => a + b, 0);
  const totalClusters = [...clustersByChapter.values()].reduce(
    (sum, item) => sum + item.total,
    0,
  );
  const totalStaleClusters = [...clustersByChapter.values()].reduce(
    (sum, item) => sum + item.stale,
    0,
  );

  const lines: string[] = [];
  lines.push('# 备课状态摘要', '');
  lines.push(`- 书籍：${normalizeText(book.title)}（${book.id}）`);
  lines.push(
    `- 备课状态：${book.prep_status ?? '—'}（分母：${book.active_l2_denominator ?? '—'}，锁定：${book.prep_denominator_locked ?? '—'}）`,
  );
  lines.push(
    `- 总计：活跃 L2 ${totalActiveL2}（孤儿 ${orphanedL2}）/ 论点 ${totalClusters}（stale ${totalStaleClusters}）/ 题目 ${totalQuestions}`,
  );

  if (tableExists(db, 'async_jobs')) {
    const activeJobs = db
      .prepare(
        `SELECT id, job_type, status, stage, progress_percent, error_code, updated_at
         FROM async_jobs
         WHERE book_id = ? AND status IN ('queued', 'running', 'retrying')
         ORDER BY updated_at DESC`,
      )
      .all(bookId) as unknown as ActiveJobRow[];
    const latestJob = db
      .prepare(
        `SELECT id, job_type, status, stage, progress_percent, error_code, updated_at
         FROM async_jobs
         WHERE book_id = ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(bookId) as unknown as ActiveJobRow | undefined;
    lines.push('', '## 任务', '');
    if (activeJobs.length === 0) {
      lines.push('- 活跃任务：无');
    } else {
      for (const job of activeJobs) {
        lines.push(
          `- 活跃：${job.id}（${job.job_type}，${job.status}，${job.stage ?? '—'}，${job.progress_percent}%）`,
        );
      }
    }
    if (latestJob) {
      lines.push(
        `- 最近任务：${latestJob.id}（${latestJob.job_type}，${latestJob.status}，error=${latestJob.error_code ?? '—'}，${latestJob.updated_at}）`,
      );
    }
  }

  lines.push('', '## 章节状态', '');
  lines.push(
    '| 序 | 章节 ID | 标题 | 归类 | 状态 | error_code | L2 | 论点 | 题目 |',
  );
  lines.push('| ---: | --- | --- | --- | --- | --- | ---: | ---: | ---: |');
  for (const chapter of chapters) {
    const state = states.get(chapter.id);
    const l2 = l2ByChapter.get(chapter.id) ?? 0;
    const cluster = clustersByChapter.get(chapter.id) ?? { total: 0, stale: 0 };
    const clusterCell =
      cluster.stale > 0
        ? `${cluster.total} (stale ${cluster.stale})`
        : String(cluster.total);
    const questions = questionsByChapter.get(chapter.id) ?? 0;
    const safeTitle = normalizeText(chapter.title).replace(/\|/g, '\\|');
    lines.push(
      `| ${chapter.chapter_index} | \`${chapter.id}\` | ${safeTitle} | ${chapter.section_kind} | ${state?.status ?? '无记录'} | ${state?.error_code ?? '—'} | ${l2} | ${clusterCell} | ${questions} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function parseChildObjectIds(cluster: ClusterRow): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cluster.child_object_ids_json);
  } catch {
    throw new Error(`Invalid child_object_ids_json for cluster ${cluster.id}`);
  }
  if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string')) {
    throw new Error(`Invalid child_object_ids_json for cluster ${cluster.id}`);
  }
  return parsed as string[];
}

function bySequence<T extends { readonly id: string }>(
  items: readonly T[],
  sequence: (item: T) => number,
): T[] {
  return [...items].sort(
    (left, right) =>
      sequence(left) - sequence(right) || left.id.localeCompare(right.id),
  );
}

function renderChapterInventory(
  lines: string[],
  chapter: ChapterRow,
  index: number,
  states: ReadonlyMap<string, string>,
  chapterClusters: readonly ClusterRow[],
  chapterObjects: readonly ObjectRow[],
  objectsById: ReadonlyMap<string, ObjectRow>,
  clusterMembership: ReadonlySet<string>,
): void {
  lines.push(`### ${index + 1}. ${normalizeText(chapter.title)}`, '');
  lines.push(`- 归类：${normalizeText(chapter.section_kind ?? 'content')}`);
  lines.push(`- 状态：${states.get(chapter.id) ?? '无记录'}`);
  if (chapterClusters.length === 0) {
    lines.push('- 论点：无');
  } else {
    lines.push('- 论点：');
    for (const cluster of chapterClusters) {
      lines.push(`  - ${normalizeText(cluster.claim)}`);
      const children = parseChildObjectIds(cluster)
        .map((id) => objectsById.get(id))
        .filter((object): object is ObjectRow => object !== undefined);
      for (const child of children) {
        lines.push(
          `    - 知识点（importance ${child.importance}）：${normalizeText(child.statement)}`,
        );
      }
      if (children.length === 0) lines.push('    - （无下属知识点）');
    }
  }
  const isolated = chapterObjects.filter(
    (object) => !clusterMembership.has(object.id),
  );
  if (isolated.length === 0) {
    lines.push('- 孤立点：无');
  } else {
    lines.push('- 孤立点：');
    for (const object of isolated) {
      lines.push(
        `  - 知识点（importance ${object.importance}）：${normalizeText(object.statement)}`,
      );
    }
  }
  lines.push('');
}

interface UsageLogRow {
  readonly status: string;
  readonly error_code: string | null;
  readonly latency_ms: number;
  readonly output_tokens: number;
}

const TIMEOUT_ERROR_CODES = new Set([
  'TIMEOUT',
  'IDLE_TIMEOUT',
  'HARD_TIMEOUT',
]);

function loadPrepLogs(db: DatabaseSync): UsageLogRow[] {
  return db
    .prepare(
      `SELECT status, error_code, latency_ms, output_tokens
       FROM model_usage_logs WHERE task_type = 'prep'`,
    )
    .all() as unknown as UsageLogRow[];
}

function formatNumber(value: number | null): string {
  return value === null ? '—' : String(value);
}

function averageLatency(logs: readonly UsageLogRow[]): number | null {
  if (logs.length === 0) return null;
  const total = logs.reduce((sum, log) => sum + log.latency_ms, 0);
  return Math.round(total / logs.length);
}

function maximumLatency(logs: readonly UsageLogRow[]): number | null {
  if (logs.length === 0) return null;
  return Math.max(...logs.map((log) => log.latency_ms));
}

function maximumOutputTokens(logs: readonly UsageLogRow[]): number | null {
  if (logs.length === 0) return null;
  return Math.max(...logs.map((log) => log.output_tokens));
}

function renderStatistics(
  lines: string[],
  chapters: readonly ChapterRow[],
  states: ReadonlyMap<string, string>,
  objectCount: number,
  clusterCount: number,
  logs: readonly UsageLogRow[],
): void {
  lines.push('## 统计', '');
  lines.push('### 章节', '');
  lines.push(`- 章节总数：${chapters.length}`);
  const statusCounts = new Map<string, number>();
  for (const chapter of chapters) {
    const status = states.get(chapter.id) ?? '无记录';
    statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
  }
  lines.push('- 状态计数：');
  if (statusCounts.size === 0) {
    lines.push('  - 无');
  } else {
    for (const [status, count] of [...statusCounts.entries()].sort(
      (left, right) => left[0].localeCompare(right[0], 'en'),
    )) {
      lines.push(`  - ${status}：${count}`);
    }
  }
  lines.push('', '### 知识点与论点', '');
  lines.push(`- 知识点总数：${objectCount}`);
  lines.push(`- 论点总数：${clusterCount}`);
  lines.push('', '### 备课调用', '');
  const succeeded = logs.filter((log) => log.status === 'succeeded');
  const failed = logs.filter((log) => log.status === 'failed');
  const timedOut = failed.filter(
    (log) => log.error_code !== null && TIMEOUT_ERROR_CODES.has(log.error_code),
  );
  const canceled = logs.filter((log) => log.status === 'canceled');
  const timeoutRate =
    logs.length === 0
      ? '—'
      : `${((timedOut.length / logs.length) * 100).toFixed(1)}%`;
  lines.push(`- 调用总数：${logs.length}`);
  lines.push(`- 成功：${succeeded.length}`);
  lines.push(`- 失败：${failed.length}`);
  lines.push(`- TIMEOUT：${timedOut.length}（包含在失败内）`);
  lines.push(`- 取消：${canceled.length}`);
  lines.push(`- TIMEOUT 率：${timeoutRate}`);
  lines.push(
    `- 平均耗时：${formatNumber(averageLatency(logs))}${logs.length ? ' ms' : ''}`,
  );
  lines.push(
    `- 最大耗时：${formatNumber(maximumLatency(logs))}${logs.length ? ' ms' : ''}`,
  );
  lines.push(`- 最大输出 token：${formatNumber(maximumOutputTokens(logs))}`);
  lines.push(
    `- 成功调用平均耗时：${formatNumber(averageLatency(succeeded))}${succeeded.length ? ' ms' : ''}`,
  );
  lines.push(
    `- 成功调用最大耗时：${formatNumber(maximumLatency(succeeded))}${succeeded.length ? ' ms' : ''}`,
  );
  lines.push(
    `- 成功调用最大输出 token：${formatNumber(maximumOutputTokens(succeeded))}`,
  );
  lines.push('');
}

function buildKeywordHits(
  chapters: readonly ChapterRow[],
  objects: readonly ObjectRow[],
  clusters: readonly ClusterRow[],
): Array<{ chapter: ChapterRow | null; hits: Hit[] }> {
  const groups: Array<{ chapter: ChapterRow | null; hits: Hit[] }> = [];
  for (const chapter of chapters) {
    const chapterClusters = clusters.filter(
      (cluster) => cluster.chapter_id === chapter.id,
    );
    const chapterObjects = objects.filter(
      (object) => object.chapter_id === chapter.id,
    );
    const hits: Hit[] = [];
    for (const cluster of chapterClusters) {
      const keywords = matchedKeywords(cluster.claim);
      if (keywords.length > 0) {
        hits.push({ kind: '论点', text: cluster.claim, keywords });
      }
    }
    for (const object of chapterObjects) {
      const keywords = matchedKeywords(object.statement);
      if (keywords.length > 0) {
        hits.push({ kind: '知识点', text: object.statement, keywords });
      }
    }
    if (hits.length > 0) groups.push({ chapter, hits });
  }
  const unassigned = objects.filter(
    (object) =>
      object.chapter_id === null ||
      !chapters.some((chapter) => chapter.id === object.chapter_id),
  );
  const unassignedHits: Hit[] = [];
  for (const object of unassigned) {
    const keywords = matchedKeywords(object.statement);
    if (keywords.length > 0) {
      unassignedHits.push({ kind: '知识点', text: object.statement, keywords });
    }
  }
  if (unassignedHits.length > 0) {
    groups.push({ chapter: null, hits: unassignedHits });
  }
  return groups;
}

function renderReport(db: DatabaseSync, bookId: string): string {
  const book = loadBook(db, bookId);
  const chapters = loadChapters(db, bookId);
  const states = loadStates(db, bookId);
  const objects = loadObjects(db, bookId);
  const clusters = loadClusters(db, bookId);
  const objectsById = new Map(objects.map((object) => [object.id, object]));
  const clusterMembership = new Set<string>();
  for (const cluster of clusters) {
    for (const id of parseChildObjectIds(cluster)) {
      clusterMembership.add(id);
    }
  }
  const objectsByChapter = new Map<string, ObjectRow[]>();
  const unassignedObjects: ObjectRow[] = [];
  const chapterIds = new Set(chapters.map((chapter) => chapter.id));
  for (const object of objects) {
    if (object.chapter_id === null || !chapterIds.has(object.chapter_id)) {
      unassignedObjects.push(object);
      continue;
    }
    const list = objectsByChapter.get(object.chapter_id) ?? [];
    list.push(object);
    objectsByChapter.set(object.chapter_id, list);
  }
  for (const [chapterId, list] of objectsByChapter) {
    objectsByChapter.set(
      chapterId,
      bySequence(list, (object) => object.chapter_seq),
    );
  }
  const clustersByChapter = new Map<string, ClusterRow[]>();
  for (const cluster of clusters) {
    const list = clustersByChapter.get(cluster.chapter_id) ?? [];
    list.push(cluster);
    clustersByChapter.set(cluster.chapter_id, list);
  }
  for (const [chapterId, list] of clustersByChapter) {
    clustersByChapter.set(
      chapterId,
      bySequence(list, (cluster) => cluster.cluster_seq),
    );
  }
  const hitGroups = buildKeywordHits(chapters, objects, clusters);
  const hitCount = hitGroups.reduce((sum, group) => sum + group.hits.length, 0);

  const lines: string[] = [];
  lines.push('# 备课审计报告', '');
  lines.push(`- 书籍：${normalizeText(book.title)}（${book.id}）`);
  lines.push(`- 章节：${chapters.length}`);
  lines.push(`- 知识点：${objects.length}`);
  lines.push(`- 论点：${clusters.length}`, '');

  lines.push('## 关键词命中', '');
  if (hitCount === 0) {
    lines.push('未发现关键词命中。', '');
  } else {
    lines.push(`共 ${hitCount} 条命中。`, '');
    for (const group of hitGroups) {
      const heading = group.chapter
        ? `${chapters.indexOf(group.chapter) + 1}. ${normalizeText(group.chapter.title)}`
        : '未归属章节';
      lines.push(`### ${heading}`, '');
      for (const hit of group.hits) {
        lines.push(
          `- ${hit.kind}：${normalizeText(hit.text)}（命中：${hit.keywords.join('、')}）`,
        );
      }
      lines.push('');
    }
  }

  lines.push('## 各章清单', '');
  for (const [index, chapter] of chapters.entries()) {
    renderChapterInventory(
      lines,
      chapter,
      index,
      states,
      clustersByChapter.get(chapter.id) ?? [],
      objectsByChapter.get(chapter.id) ?? [],
      objectsById,
      clusterMembership,
    );
  }
  const isolatedUnassigned = unassignedObjects.filter(
    (object) => !clusterMembership.has(object.id),
  );
  if (isolatedUnassigned.length > 0) {
    lines.push('### 未归属章节', '');
    lines.push('- 孤立点：');
    for (const object of isolatedUnassigned) {
      lines.push(
        `  - 知识点（importance ${object.importance}）：${normalizeText(object.statement)}`,
      );
    }
    lines.push('');
  }

  renderStatistics(
    lines,
    chapters,
    states,
    objects.length,
    clusters.length,
    loadPrepLogs(db),
  );
  return lines.join('\n');
}

export interface PrepAuditOutput {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface PrepAuditArgs {
  readonly values: {
    readonly out?: string;
    readonly summary?: boolean;
    readonly help?: boolean;
  };
  readonly positionals: string[];
}

export interface AuditPrepDatabaseOptions {
  readonly summary?: boolean;
}

export function parsePrepAuditArgs(args: readonly string[]): PrepAuditArgs {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      summary: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}

export function auditPrepDatabase(
  dbPath: string,
  bookId: string,
  options: AuditPrepDatabaseOptions = {},
): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return options.summary
      ? renderSummary(db, bookId)
      : renderReport(db, bookId);
  } finally {
    db.close();
  }
}

const DEFAULT_OUTPUT: PrepAuditOutput = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

export function runPrepAuditCli(
  args: readonly string[],
  output: PrepAuditOutput = DEFAULT_OUTPUT,
): number {
  let parsed: PrepAuditArgs;
  try {
    parsed = parsePrepAuditArgs(args);
  } catch (error) {
    output.stderr(
      `[prep-audit] ${error instanceof Error ? error.message : String(error)}\n`,
    );
    output.stderr(`${USAGE}\n`);
    return 1;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    output.stdout(`${USAGE}\n`);
    return 0;
  }
  if (positionals.length !== 2) {
    output.stderr('[prep-audit] Expected <sqlite-path> and <bookId>.\n');
    output.stderr(`${USAGE}\n`);
    return 1;
  }
  const [dbPath, bookId] = positionals as [string, string];
  if (!existsSync(dbPath)) {
    output.stderr(`[prep-audit] Database file not found: ${dbPath}\n`);
    return 1;
  }
  try {
    const report = auditPrepDatabase(dbPath, bookId, {
      summary: values.summary,
    });
    if (values.out !== undefined) {
      writeFileSync(values.out, report, 'utf8');
    } else {
      output.stdout(report);
    }
  } catch (error) {
    output.stderr(
      `[prep-audit] ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  return 0;
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry.length === 0) return false;
  return resolve(entry) === resolve(fileURLToPath(import.meta.url));
}

if (isDirectInvocation()) {
  const exitCode = runPrepAuditCli(process.argv.slice(2));
  if (exitCode !== 0) process.exitCode = exitCode;
}
