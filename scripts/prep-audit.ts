import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  checkBureaucraticStemStyle,
  MAX_CJK_STEM_CHARS,
  MAX_NON_CJK_STEM_WORDS,
} from '../packages/shared/src/stem-style.ts';

const USAGE = [
  'Usage: node scripts/prep-audit.ts <sqlite-path> [bookId] [--book-id id] [--job-id id] [--summary] [--assert] [--out file.md]',
  'Opens the SQLite database read-only and prints a Markdown prep audit report (or compact --summary status table).',
  'When --assert is set and any accounting/integrity red flag is detected, exits with code 3.',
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
}

interface ChapterStateRow {
  readonly chapter_id: string;
  readonly status: string;
  readonly error_code: string | null;
  readonly total_clusters: number | null;
  readonly usable_clusters: number | null;
}

interface JobDetailRow {
  readonly id: string;
  readonly status: string;
  readonly stage: string | null;
  readonly attempt: number | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface JobPerspective {
  readonly jobId: string;
  readonly jobTableMissing: boolean;
  readonly job: JobDetailRow | null;
  readonly coveredChapters: ReadonlyArray<{
    readonly chapterId: string;
    readonly title: string;
    readonly status: string;
  }>;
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

interface AuditedQuestionRow {
  readonly id: string;
  readonly question_type: string;
  readonly stem: string;
}

interface StemStyleSample {
  readonly id: string;
  readonly questionType: string;
  readonly reasons: readonly string[];
  readonly excerpt: string;
}

interface StemStyleMetrics {
  readonly total: number;
  readonly cjkCount: number;
  readonly avgCjkChars: number | null;
  readonly maxCjkChars: number | null;
  readonly nonCjkCount: number;
  readonly avgNonCjkWords: number | null;
  readonly maxNonCjkWords: number | null;
  readonly bureaucraticHits: number;
  readonly lengthOverCapHits: number;
  readonly flaggedCount: number;
  readonly bureaucraticHitRate: string | null;
  readonly hitRate: string | null;
  readonly samples: readonly StemStyleSample[];
}

const MAX_STYLE_SAMPLES = 10;
const MAX_SAMPLE_EXCERPT_CHARS = 80;

function truncateExcerpt(text: string, maxChars: number): string {
  const normalized = normalizeText(text);
  const chars = [...normalized];
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars).join('')}…`;
}

function loadAuditedQuestions(
  db: DatabaseSync,
  bookId: string,
): AuditedQuestionRow[] {
  if (!tableExists(db, 'questions')) return [];
  const cols = tableColumns(db, 'questions');
  if (!cols.has('question_type') || !cols.has('stem')) return [];
  return db
    .prepare(
      `SELECT id, question_type, stem
       FROM questions
       WHERE book_id = ?
         AND question_type IN ('cluster_checkpoint', 'single_checkpoint', 'variant')
       ORDER BY id`,
    )
    .all(bookId) as unknown as AuditedQuestionRow[];
}

function computeStemStyleMetrics(
  questions: readonly AuditedQuestionRow[],
): StemStyleMetrics {
  let cjkCount = 0;
  let cjkCharsSum = 0;
  let maxCjkChars: number | null = null;
  let nonCjkCount = 0;
  let nonCjkWordsSum = 0;
  let maxNonCjkWords: number | null = null;
  let bureaucraticHits = 0;
  let lengthOverCapHits = 0;
  let flaggedCount = 0;
  const samples: StemStyleSample[] = [];

  for (const question of questions) {
    const normalized = normalizeText(question.stem);
    const result = checkBureaucraticStemStyle(normalized);
    if (result.isCjkDominant) {
      cjkCount += 1;
      cjkCharsSum += result.nonWhitespaceLength;
      maxCjkChars =
        maxCjkChars === null
          ? result.nonWhitespaceLength
          : Math.max(maxCjkChars, result.nonWhitespaceLength);
    } else {
      nonCjkCount += 1;
      nonCjkWordsSum += result.wordCount;
      maxNonCjkWords =
        maxNonCjkWords === null
          ? result.wordCount
          : Math.max(maxNonCjkWords, result.wordCount);
    }
    const reasons: string[] = [];
    if (result.bureaucraticMatch !== null) {
      bureaucraticHits += 1;
      reasons.push(`公文腔「${result.bureaucraticMatch}」`);
    }
    if (result.exceedsLengthCap) {
      lengthOverCapHits += 1;
      reasons.push(
        result.isCjkDominant
          ? `超长 ${result.nonWhitespaceLength} 字`
          : `超长 ${result.wordCount} 词`,
      );
    }
    if (!result.ok) {
      flaggedCount += 1;
      if (samples.length < MAX_STYLE_SAMPLES) {
        samples.push({
          id: question.id,
          questionType: question.question_type,
          reasons,
          excerpt: truncateExcerpt(normalized, MAX_SAMPLE_EXCERPT_CHARS),
        });
      }
    }
  }

  const total = questions.length;
  return {
    total,
    cjkCount,
    avgCjkChars: cjkCount > 0 ? Math.round(cjkCharsSum / cjkCount) : null,
    maxCjkChars,
    nonCjkCount,
    avgNonCjkWords:
      nonCjkCount > 0 ? Math.round(nonCjkWordsSum / nonCjkCount) : null,
    maxNonCjkWords,
    bureaucraticHits,
    lengthOverCapHits,
    flaggedCount,
    bureaucraticHitRate:
      total === 0 ? null : `${((bureaucraticHits / total) * 100).toFixed(1)}%`,
    hitRate:
      total === 0 ? null : `${((flaggedCount / total) * 100).toFixed(1)}%`,
    samples,
  };
}

function formatStemStyleSummaryLine(metrics: StemStyleMetrics): string {
  if (metrics.total === 0) {
    return '- 题干风格：无待审题干（cluster_checkpoint / single_checkpoint / variant）';
  }
  const parts: string[] = [`共 ${metrics.total} 题`];
  if (metrics.cjkCount > 0) {
    parts.push(
      `CJK 均值 ${metrics.avgCjkChars} 字（最大 ${metrics.maxCjkChars} 字）`,
    );
  }
  if (metrics.nonCjkCount > 0) {
    parts.push(
      `非 CJK 均值 ${metrics.avgNonCjkWords} 词（最大 ${metrics.maxNonCjkWords} 词）`,
    );
  }
  parts.push(
    `命中 ${metrics.flaggedCount} 题（${metrics.hitRate}，公文腔 ${metrics.bureaucraticHits} / 超长 ${metrics.lengthOverCapHits}）`,
  );
  return `- 题干风格：${parts.join('｜')}`;
}

function renderStemStyleStatistics(
  lines: string[],
  metrics: StemStyleMetrics,
): void {
  lines.push('### 题干风格', '');
  lines.push(
    `- 审计题干总数：${metrics.total}（范围：cluster_checkpoint / single_checkpoint / variant）`,
  );
  lines.push(
    `- CJK 题干：${metrics.cjkCount} 题｜平均非空白长度：${formatNumber(metrics.avgCjkChars)}${metrics.avgCjkChars !== null ? ' 字' : ''}｜最大非空白长度：${formatNumber(metrics.maxCjkChars)}${metrics.maxCjkChars !== null ? ' 字' : ''}`,
  );
  if (metrics.nonCjkCount > 0) {
    lines.push(
      `- 非 CJK 题干：${metrics.nonCjkCount} 题｜平均词数：${formatNumber(metrics.avgNonCjkWords)} 词｜最大词数：${formatNumber(metrics.maxNonCjkWords)} 词`,
    );
  }
  lines.push(
    `- 公文腔命中：${metrics.bureaucraticHits}（${metrics.bureaucraticHitRate ?? '—'}）`,
  );
  lines.push(
    `- 超长命中：${metrics.lengthOverCapHits}（阈值：CJK > ${MAX_CJK_STEM_CHARS} 字 / 非 CJK > ${MAX_NON_CJK_STEM_WORDS} 词）`,
  );
  lines.push(
    `- 总命中（公文腔或超长）：${metrics.flaggedCount}（${metrics.hitRate ?? '—'}）`,
  );
  if (metrics.samples.length > 0) {
    lines.push(`- 命中样例（最多 ${MAX_STYLE_SAMPLES} 条）：`);
    for (const sample of metrics.samples) {
      lines.push(
        `  - \`${sample.id}\`（${sample.questionType}）[${sample.reasons.join('、')}]：${sample.excerpt}`,
      );
    }
  }
  lines.push('');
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
  const row = db
    .prepare(
      `SELECT id, title, ${prepStatus}, ${denominator} FROM books WHERE id = ?`,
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
  if (!tableExists(db, 'chapter_prep_states')) {
    return new Map();
  }
  const columns = tableColumns(db, 'chapter_prep_states');
  const errorCode = columns.has('error_code')
    ? 'error_code'
    : 'NULL AS error_code';
  const totalClusters = columns.has('total_clusters')
    ? 'total_clusters'
    : 'NULL AS total_clusters';
  const usableClusters = columns.has('usable_clusters')
    ? 'usable_clusters'
    : 'NULL AS usable_clusters';
  const rows = db
    .prepare(
      `SELECT chapter_id, status, ${errorCode}, ${totalClusters}, ${usableClusters}
       FROM chapter_prep_states WHERE book_id = ?`,
    )
    .all(bookId) as unknown as ChapterStateRow[];
  return new Map(rows.map((row) => [row.chapter_id, row]));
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
    `- 备课状态：${book.prep_status ?? '—'}（分母：${book.active_l2_denominator ?? '—'}，锁定：（v19 起已停用））`,
  );
  lines.push(
    `- 总计：活跃 L2 ${totalActiveL2}（孤儿 ${orphanedL2}）/ 论点 ${totalClusters}（stale ${totalStaleClusters}）/ 题目 ${totalQuestions}`,
  );
  lines.push(
    formatStemStyleSummaryLine(
      computeStemStyleMetrics(loadAuditedQuestions(db, bookId)),
    ),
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

interface PrepLogsResult {
  readonly logs: UsageLogRow[];
  readonly filteredByBook: boolean;
}

function loadPrepLogs(db: DatabaseSync, bookId: string): PrepLogsResult {
  if (!tableExists(db, 'model_usage_logs')) {
    return { logs: [], filteredByBook: true };
  }
  const columns = tableColumns(db, 'model_usage_logs');
  if (columns.has('book_id')) {
    const logs = db
      .prepare(
        `SELECT status, error_code, latency_ms, output_tokens
         FROM model_usage_logs WHERE task_type = 'prep' AND book_id = ?`,
      )
      .all(bookId) as unknown as UsageLogRow[];
    return { logs, filteredByBook: true };
  }
  const logs = db
    .prepare(
      `SELECT status, error_code, latency_ms, output_tokens
       FROM model_usage_logs WHERE task_type = 'prep'`,
    )
    .all() as unknown as UsageLogRow[];
  return { logs, filteredByBook: false };
}

function extractChapterIdFromItemKey(
  itemKey: string,
  chapterIds: ReadonlySet<string>,
): string {
  if (chapterIds.has(itemKey)) return itemKey;
  const match = /^chapter:(.+?)(?::(?:stage\d+.*|qc))?$/.exec(itemKey);
  if (match && match[1]) return match[1];
  return itemKey;
}

function loadJobPerspective(
  db: DatabaseSync,
  bookId: string,
  jobId: string,
  chapters: readonly ChapterRow[],
  chapterStates: ReadonlyMap<string, ChapterStateRow>,
): JobPerspective {
  if (!tableExists(db, 'async_jobs')) {
    return { jobId, jobTableMissing: true, job: null, coveredChapters: [] };
  }
  const jobCols = tableColumns(db, 'async_jobs');
  const sel = (col: string) => (jobCols.has(col) ? col : `NULL AS ${col}`);
  const job = db
    .prepare(
      `SELECT id, status, ${sel('stage')}, ${sel('attempt')}, ${sel('error_code')},
              ${sel('error_message')}, ${sel('started_at')}, ${sel('finished_at')},
              created_at, updated_at
       FROM async_jobs WHERE id = ? AND book_id = ?`,
    )
    .get(jobId, bookId) as unknown as JobDetailRow | undefined;

  const chapterMap = new Map(chapters.map((ch) => [ch.id, ch]));
  const chapterIds = new Set(chapterMap.keys());
  const coveredIds = new Set<string>();
  if (tableExists(db, 'parse_checkpoints')) {
    const rows = db
      .prepare(
        `SELECT DISTINCT item_key FROM parse_checkpoints
         WHERE job_id = ? AND stage = 'prep'`,
      )
      .all(jobId) as Array<{ item_key: string }>;
    for (const row of rows) {
      coveredIds.add(extractChapterIdFromItemKey(row.item_key, chapterIds));
    }
  }
  const coveredChapters = [...coveredIds]
    .sort((a, b) => {
      const ca = chapterMap.get(a);
      const cb = chapterMap.get(b);
      if (ca && cb)
        return ca.chapter_index - cb.chapter_index || a.localeCompare(b);
      if (ca) return -1;
      if (cb) return 1;
      return a.localeCompare(b);
    })
    .map((chapterId) => ({
      chapterId,
      title: chapterMap.get(chapterId)?.title ?? '（未知章节）',
      status: chapterStates.get(chapterId)?.status ?? '无记录',
    }));
  return {
    jobId,
    jobTableMissing: false,
    job: job ?? null,
    coveredChapters,
  };
}

function parseJsonStringArray(raw: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !Array.isArray(parsed) ||
      parsed.some((item) => typeof item !== 'string')
    ) {
      return null;
    }
    return parsed as string[];
  } catch {
    return null;
  }
}

function collectRedFlags(
  db: DatabaseSync,
  bookId: string,
  chapters: readonly ChapterRow[],
  chapterStates: ReadonlyMap<string, ChapterStateRow>,
  jobPerspective: JobPerspective | null,
): string[] {
  const flags: string[] = [];
  const hasClusters = tableExists(db, 'argument_clusters');
  const hasQuestions = tableExists(db, 'questions');
  const hasObjects = tableExists(db, 'knowledge_objects');
  const hasStates = tableExists(db, 'chapter_prep_states');

  const clusterCols = hasClusters
    ? tableColumns(db, 'argument_clusters')
    : new Set<string>();
  const objectCols = hasObjects
    ? tableColumns(db, 'knowledge_objects')
    : new Set<string>();
  const activeClusterFilter = clusterCols.has('is_orphaned')
    ? 'is_orphaned = 0'
    : '1 = 1';

  const activeClusterIdsByChapter = new Map<string, Set<string>>();
  if (hasClusters) {
    const rows = db
      .prepare(
        `SELECT id, chapter_id, child_object_ids_json
         FROM argument_clusters WHERE book_id = ? AND ${activeClusterFilter}`,
      )
      .all(bookId) as Array<{
      id: string;
      chapter_id: string;
      child_object_ids_json: string;
    }>;
    const objectsById = new Map<
      string,
      { is_orphaned: number; status: string | null }
    >();
    if (hasObjects) {
      const orphanExpr = objectCols.has('is_orphaned')
        ? 'is_orphaned'
        : '0 AS is_orphaned';
      const statusExpr = objectCols.has('status') ? 'status' : 'NULL AS status';
      for (const obj of db
        .prepare(
          `SELECT id, ${orphanExpr}, ${statusExpr} FROM knowledge_objects WHERE book_id = ?`,
        )
        .all(bookId) as Array<{
        id: string;
        is_orphaned: number;
        status: string | null;
      }>) {
        objectsById.set(obj.id, obj);
      }
    }

    for (const row of rows) {
      const set =
        activeClusterIdsByChapter.get(row.chapter_id) ?? new Set<string>();
      set.add(row.id);
      activeClusterIdsByChapter.set(row.chapter_id, set);

      // Rule 3: child_object_ids_json referencing missing / orphaned / disabled knowledge_objects
      if (hasObjects) {
        const childIds = parseJsonStringArray(row.child_object_ids_json);
        if (childIds === null) {
          flags.push(
            `[3] 论点簇 \`${row.id}\` 的 child_object_ids_json 不是有效的字符串数组`,
          );
        } else {
          for (const childId of childIds) {
            const obj = objectsById.get(childId);
            if (!obj) {
              flags.push(
                `[3] 论点簇 \`${row.id}\` 引用了不存在的知识点 \`${childId}\``,
              );
            } else if (obj.is_orphaned === 1) {
              flags.push(
                `[3] 论点簇 \`${row.id}\` 引用了孤儿知识点 \`${childId}\` (is_orphaned=1)`,
              );
            } else if (obj.status === 'disabled') {
              flags.push(
                `[3] 论点簇 \`${row.id}\` 引用了已禁用知识点 \`${childId}\` (status=disabled)`,
              );
            }
          }
        }
      }
    }
  }

  const checkpointClusterIdsByChapter = new Map<string, Set<string>>();
  if (hasQuestions) {
    const qRows = db
      .prepare(
        `SELECT id, chapter_id, cluster_id, question_type, coverage_object_ids_json
         FROM questions WHERE book_id = ?`,
      )
      .all(bookId) as Array<{
      id: string;
      chapter_id: string;
      cluster_id: string | null;
      question_type: string;
      coverage_object_ids_json: string;
    }>;
    const knownObjectIds = new Set<string>();
    if (hasObjects) {
      for (const obj of db
        .prepare(`SELECT id FROM knowledge_objects WHERE book_id = ?`)
        .all(bookId) as Array<{ id: string }>) {
        knownObjectIds.add(obj.id);
      }
    }
    for (const q of qRows) {
      if (q.question_type === 'cluster_checkpoint' && q.cluster_id !== null) {
        const set =
          checkpointClusterIdsByChapter.get(q.chapter_id) ?? new Set<string>();
        set.add(q.cluster_id);
        checkpointClusterIdsByChapter.set(q.chapter_id, set);
      }
      // Rule 4: questions.coverage_object_ids_json pointing to nonexistent knowledge_objects
      if (hasObjects) {
        const covIds = parseJsonStringArray(q.coverage_object_ids_json);
        if (covIds === null) {
          flags.push(
            `[4] 题目 \`${q.id}\` 的 coverage_object_ids_json 不是有效的字符串数组`,
          );
        } else {
          for (const covId of covIds) {
            if (!knownObjectIds.has(covId)) {
              flags.push(
                `[4] 题目 \`${q.id}\` 的 coverage_object_ids_json 引用了不存在的知识点 \`${covId}\``,
              );
            }
          }
        }
      }
    }
  }

  if (hasStates) {
    const stateCols = tableColumns(db, 'chapter_prep_states');
    const hasCounts =
      stateCols.has('total_clusters') && stateCols.has('usable_clusters');
    const chapterById = new Map(chapters.map((ch) => [ch.id, ch]));

    for (const [chapterId, state] of chapterStates.entries()) {
      const chapter = chapterById.get(chapterId);
      // Rule 1: total_clusters / usable_clusters mismatch
      if (hasCounts && hasClusters) {
        const activeIds =
          activeClusterIdsByChapter.get(chapterId) ?? new Set<string>();
        const actualTotal = activeIds.size;
        if (
          state.total_clusters !== null &&
          state.total_clusters !== actualTotal
        ) {
          flags.push(
            `[1] 章节 \`${chapterId}\` 的 total_clusters=${state.total_clusters} 与实际活跃论点簇数 ${actualTotal} 不一致`,
          );
        }
        if (hasQuestions) {
          const withCheckpoint =
            checkpointClusterIdsByChapter.get(chapterId) ?? new Set<string>();
          let actualUsable = 0;
          for (const id of activeIds) {
            if (withCheckpoint.has(id)) actualUsable += 1;
          }
          if (
            state.usable_clusters !== null &&
            state.usable_clusters !== actualUsable
          ) {
            flags.push(
              `[1] 章节 \`${chapterId}\` 的 usable_clusters=${state.usable_clusters} 与含 cluster_checkpoint 题的活跃簇数 ${actualUsable} 不一致`,
            );
          }
        }
      }

      // Rule 2: ready with usable < total, or partial_available with usable === total
      if (
        hasCounts &&
        state.total_clusters !== null &&
        state.usable_clusters !== null
      ) {
        if (
          state.status === 'ready' &&
          state.usable_clusters < state.total_clusters
        ) {
          flags.push(
            `[2] 章节 \`${chapterId}\` 状态为 ready，但 usable_clusters (${state.usable_clusters}) < total_clusters (${state.total_clusters})`,
          );
        } else if (
          state.status === 'partial_available' &&
          state.usable_clusters === state.total_clusters
        ) {
          flags.push(
            `[2] 章节 \`${chapterId}\` 状态为 partial_available，但 usable_clusters (${state.usable_clusters}) == total_clusters (${state.total_clusters})`,
          );
        }
      }

      // Rule 5: non-content chapter marked ready or partial_available
      if (
        chapter &&
        chapter.section_kind !== 'content' &&
        (state.status === 'ready' || state.status === 'partial_available')
      ) {
        flags.push(
          `[5] 非正文章节 \`${chapterId}\`（${chapter.section_kind}）状态却为 ${state.status}`,
        );
      }
    }
  }

  // Rule 6: job succeeded yet a covered chapter is failed
  if (jobPerspective?.job?.status === 'succeeded') {
    for (const covered of jobPerspective.coveredChapters) {
      if (covered.status === 'failed') {
        flags.push(
          `[6] 任务 \`${jobPerspective.job.id}\` 状态为 succeeded，但覆盖章节 \`${covered.chapterId}\` 当前状态为 failed`,
        );
      }
    }
  }

  return flags;
}

function renderJobPerspective(
  lines: string[],
  perspective: JobPerspective,
): void {
  lines.push('## 任务视角', '');
  if (perspective.jobTableMissing) {
    lines.push('- 说明：当前库缺少 async_jobs 表，无法展示任务详情。', '');
    return;
  }
  if (!perspective.job) {
    lines.push(`- 未找到任务：\`${perspective.jobId}\`。`, '');
    return;
  }
  const job = perspective.job;
  lines.push(`- 任务 ID：\`${job.id}\``);
  lines.push(`- 状态：${job.status}`);
  lines.push(`- 阶段：${job.stage ?? '—'}`);
  lines.push(`- 尝试次数：${job.attempt ?? '—'}`);
  lines.push(`- error_code：${job.error_code ?? '—'}`);
  lines.push(`- error_message：${job.error_message ?? '—'}`);
  lines.push(`- 开始时间：${job.started_at ?? '—'}`);
  lines.push(`- 结束时间：${job.finished_at ?? '—'}`);
  lines.push('- 覆盖章节：');
  if (perspective.coveredChapters.length === 0) {
    lines.push('  - 无');
  } else {
    for (const chapter of perspective.coveredChapters) {
      lines.push(
        `  - \`${chapter.chapterId}\` ${normalizeText(chapter.title)}：${chapter.status}`,
      );
    }
  }
  lines.push('');
}

function renderRedFlags(lines: string[], flags: readonly string[]): void {
  lines.push('## 红灯', '');
  if (flags.length === 0) {
    lines.push('未发现红灯。');
  } else {
    for (const flag of flags) {
      lines.push(`- ${flag}`);
    }
  }
  lines.push('', `- 红灯计数：${flags.length}`, '');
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
  logsResult: PrepLogsResult,
  stemStyleMetrics: StemStyleMetrics,
): void {
  const { logs, filteredByBook } = logsResult;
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
  if (!filteredByBook) {
    lines.push(
      '- 说明：当前库早于 v19（缺少 book_id 列），备课调用统计已回退为全库范围。',
    );
  }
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
  renderStemStyleStatistics(lines, stemStyleMetrics);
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

function buildFullReport(
  db: DatabaseSync,
  bookId: string,
  options: { readonly jobId?: string } = {},
): { readonly report: string; readonly redFlags: string[] } {
  const book = loadBook(db, bookId);
  const chapters = loadChapters(db, bookId);
  const chapterStates = loadChapterStates(db, bookId);
  const states = new Map(
    [...chapterStates.entries()].map(([id, row]) => [id, row.status]),
  );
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
    loadPrepLogs(db, bookId),
    computeStemStyleMetrics(loadAuditedQuestions(db, bookId)),
  );
  const jobPerspective = options.jobId
    ? loadJobPerspective(db, bookId, options.jobId, chapters, chapterStates)
    : null;
  if (jobPerspective) {
    renderJobPerspective(lines, jobPerspective);
  }
  const redFlags = collectRedFlags(
    db,
    bookId,
    chapters,
    chapterStates,
    jobPerspective,
  );
  renderRedFlags(lines, redFlags);
  return { report: lines.join('\n'), redFlags };
}

export interface PrepAuditOutput {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface PrepAuditArgs {
  readonly values: {
    readonly out?: string;
    readonly summary?: boolean;
    readonly 'book-id'?: string;
    readonly 'job-id'?: string;
    readonly assert?: boolean;
    readonly help?: boolean;
  };
  readonly positionals: string[];
}

export interface AuditPrepDatabaseOptions {
  readonly summary?: boolean;
  readonly jobId?: string;
}

export function parsePrepAuditArgs(args: readonly string[]): PrepAuditArgs {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      summary: { type: 'boolean' },
      'book-id': { type: 'string' },
      'job-id': { type: 'string' },
      assert: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}

function buildAuditResult(
  dbPath: string,
  bookId: string,
  options: AuditPrepDatabaseOptions = {},
): { readonly report: string; readonly redFlags: string[] } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (options.summary) {
      const chapters = loadChapters(db, bookId);
      const chapterStates = loadChapterStates(db, bookId);
      const jobPerspective = options.jobId
        ? loadJobPerspective(db, bookId, options.jobId, chapters, chapterStates)
        : null;
      const redFlags = collectRedFlags(
        db,
        bookId,
        chapters,
        chapterStates,
        jobPerspective,
      );
      return { report: renderSummary(db, bookId), redFlags };
    }
    return buildFullReport(db, bookId, { jobId: options.jobId });
  } finally {
    db.close();
  }
}

export function auditPrepDatabase(
  dbPath: string,
  bookId: string,
  options: AuditPrepDatabaseOptions = {},
): string {
  return buildAuditResult(dbPath, bookId, options).report;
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
  if (positionals.length < 1 || positionals.length > 2) {
    output.stderr(
      '[prep-audit] Expected <sqlite-path> and <bookId> (or --book-id).\n',
    );
    output.stderr(`${USAGE}\n`);
    return 1;
  }
  const dbPath = positionals[0]!;
  const positionalBookId = positionals[1];
  const flagBookId = values['book-id'];
  if (
    positionalBookId !== undefined &&
    flagBookId !== undefined &&
    positionalBookId !== flagBookId
  ) {
    output.stderr(
      `[prep-audit] Conflicting book IDs: positional "${positionalBookId}" vs --book-id "${flagBookId}".\n`,
    );
    output.stderr(`${USAGE}\n`);
    return 1;
  }
  const bookId = flagBookId ?? positionalBookId;
  if (!bookId) {
    output.stderr('[prep-audit] Expected <bookId> or --book-id <id>.\n');
    output.stderr(`${USAGE}\n`);
    return 1;
  }
  if (!existsSync(dbPath)) {
    output.stderr(`[prep-audit] Database file not found: ${dbPath}\n`);
    return 1;
  }
  try {
    const { report, redFlags } = buildAuditResult(dbPath, bookId, {
      summary: values.summary,
      jobId: values['job-id'],
    });
    if (values.out !== undefined) {
      writeFileSync(values.out, report, 'utf8');
    } else {
      output.stdout(report);
    }
    if (values.assert && redFlags.length > 0) {
      return 3;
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
