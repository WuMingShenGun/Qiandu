import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXPORT_API_ROUTES,
  buildBookExportJsonRoute,
  buildBookExportMarkdownRoute,
  createManualClock,
  type BookExportJsonResponse,
  type LibraryExportJson,
} from '@qiandu/shared';
import { openSafeZipBuffer } from '../library/safe-zip-reader.ts';
import { createQianduServer, type QianduServer } from './server.ts';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const SENSITIVE_MARKERS = {
  masterKey: 'QIANDU_TEST_MASTER_KEY_DO_NOT_LEAK_9f8a7b6c',
  tlsPrivateKey:
    '-----BEGIN PRIVATE KEY-----\nMIIEvTESTSECRETKEYMATERIAL\n-----END PRIVATE KEY-----',
  passwordHash: 'scrypt$FAKE_PASSWORD_HASH_NEVER_EXPORT_1234',
  sessionTokenHash: 'sha256_SESSION_TOKEN_HASH_NEVER_EXPORT_5678',
  pairingTokenHash: 'sha256_PAIRING_TOKEN_HASH_NEVER_EXPORT_9012',
  providerApiKeyEncrypted: 'enc:v1:PROVIDER_API_KEY_CIPHERTEXT_LEAK_TEST',
  ocrApiKeyEncrypted: 'enc:v1:OCR_API_KEY_CIPHERTEXT_LEAK_TEST',
  acpEnvEncrypted: 'enc:v1:ACP_ENV_CIPHERTEXT_LEAK_TEST',
  embeddingApiKeyEncrypted: 'enc:v1:EMBEDDING_API_KEY_CIPHERTEXT_LEAK_TEST',
  webSearchApiKeyEncrypted: 'enc:v1:WEBSEARCH_API_KEY_CIPHERTEXT_LEAK_TEST',
  sessionCookie: 'qiandu_session_token_value_never_export_xyz',
} as const;

const tempDirs: string[] = [];
const servers: QianduServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-export-test-'));
  tempDirs.push(dir);
  return dir;
}

async function startTestServer(
  dataDirPath: string,
  authMode: 'none' | 'password' = 'none',
) {
  const clock = createManualClock(Date.parse('2026-12-28T01:00:00.000Z'));
  const webDistDir = join(dataDirPath, 'web-dist');
  mkdirSync(webDistDir, { recursive: true });
  const server = createQianduServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: dataDirPath,
    webDistDir,
    authMode,
    clock,
    logger: { info() {}, warn() {}, error() {} },
  });
  servers.push(server);
  const address = await server.start();
  return { server, baseUrl: address.url, clock };
}

function seedSecretsAndCredentials(server: QianduServer): void {
  const dataDir = server.getDataDir()!;
  const db = server.getDatabase()!.db;
  const now = '2026-12-28T00:00:00.000Z';

  // Filesystem secrets
  mkdirSync(join(dataDir.rootDir, 'secrets', 'tls'), { recursive: true });
  writeFileSync(
    join(dataDir.rootDir, 'secrets', 'master.key'),
    SENSITIVE_MARKERS.masterKey,
  );
  writeFileSync(
    join(dataDir.rootDir, 'secrets', 'tls', 'root-ca.key'),
    SENSITIVE_MARKERS.tlsPrivateKey,
  );

  // Auth & credential tables
  db.prepare(
    `INSERT OR REPLACE INTO owner_credential (id, username, password_hash, created_at, updated_at)
     VALUES (1, 'owner', ?, ?, ?)`,
  ).run(SENSITIVE_MARKERS.passwordHash, now, now);

  db.prepare(
    `INSERT INTO auth_sessions (id, token_hash, device_label, created_at, last_seen_at, expires_at, expires_at_ms)
     VALUES (?, ?, 'secret-device', ?, ?, ?, ?)`,
  ).run(
    'sess-secret-1',
    SENSITIVE_MARKERS.sessionTokenHash,
    now,
    now,
    '2027-03-28T00:00:00.000Z',
    Date.parse('2027-03-28T00:00:00.000Z'),
  );

  db.prepare(
    `INSERT INTO auth_pairing_tokens (id, token_hash, target_origin, tls_mode, created_at, expires_at_ms)
     VALUES (?, ?, 'https://pair.example.invalid:3721', 'local_ca_https', ?, ?)`,
  ).run(
    'pair-secret-1',
    SENSITIVE_MARKERS.pairingTokenHash,
    now,
    Date.parse('2026-12-28T02:00:00.000Z'),
  );

  db.prepare(
    `INSERT INTO model_providers (id, kind, display_name, default_protocol, base_url, api_key_encrypted, api_key_masked, enabled, created_at, updated_at)
     VALUES ('prov-1', 'http', 'SecretProvider', 'openai-chat', 'https://api.example.com/v1', ?, 'sk-***', 1, ?, ?)`,
  ).run(SENSITIVE_MARKERS.providerApiKeyEncrypted, now, now);

  db.prepare(
    `INSERT OR REPLACE INTO ocr_settings (id, enabled, engine, model, base_url, api_key_encrypted, api_key_masked, dpi, poll_interval_ms, timeout_ms, updated_at)
     VALUES (1, 1, 'paddleocr', 'PP-OCRv6', 'https://ocr.example.com', ?, 'ocr-***', 200, 1000, 30000, ?)`,
  ).run(SENSITIVE_MARKERS.ocrApiKeyEncrypted, now);

  db.prepare(
    `INSERT INTO model_providers (id, kind, display_name, enabled, created_at, updated_at)
     VALUES ('prov-acp-1', 'acp', 'SecretACP', 1, ?, ?)`,
  ).run(now, now);

  db.prepare(
    `INSERT INTO acp_provider_configs (provider_id, driver, command, auth_home, env_encrypted, updated_at)
     VALUES ('prov-acp-1', 'agy', 'echo', '/tmp/acp', ?, ?)`,
  ).run(SENSITIVE_MARKERS.acpEnvEncrypted, now);

  db.prepare(
    `INSERT OR REPLACE INTO embedding_settings (id, enabled, preset, base_url, model_id, dimensions, api_key_encrypted, api_key_masked, is_local, updated_at)
     VALUES (1, 1, 'custom', 'https://emb.example.com/v1', 'emb-1', 1024, ?, 'emb-***', 0, ?)`,
  ).run(SENSITIVE_MARKERS.embeddingApiKeyEncrypted, now);

  db.prepare(
    `INSERT INTO web_search_providers (id, preset, display_name, base_url, api_key_encrypted, api_key_masked, enabled, is_default, sort_order, created_at, updated_at)
     VALUES ('ws-1', 'custom', 'SecretSearch', 'https://search.example.com', ?, 'ws-***', 1, 1, 0, ?, ?)`,
  ).run(SENSITIVE_MARKERS.webSearchApiKeyEncrypted, now, now);
}

function seedRichCognitiveBook(server: QianduServer): {
  bookId: string;
  deletedBookId: string;
  reflectiveBookId: string;
  cropFile: string;
  hiddenClusterClaim: string;
  hiddenObjectStatement: string;
  visibleClusterClaim: string;
  visibleObjectStatement: string;
} {
  const dataDir = server.getDataDir()!;
  const db = server.getDatabase()!.db;
  const now = '2026-12-28T00:30:00.000Z';
  const bookId = 'book-export-1';
  const ch1Id = 'ch-export-1';
  const ch2Id = 'ch-export-2';
  const cropFile = 'crop-diagram-1.png';

  // Write real PNG crop file
  const cropDir = join(dataDir.rootDir, 'derived', 'crops', bookId);
  mkdirSync(cropDir, { recursive: true });
  writeFileSync(join(cropDir, cropFile), TINY_PNG);

  // Also place a symlink inside cropDir pointing to master.key to verify symlink rejection
  const symlinkCropFile = 'evil-symlink.png';
  symlinkSync(
    join(dataDir.rootDir, 'secrets', 'master.key'),
    join(cropDir, symlinkCropFile),
  );

  // Main cognitive book with YAML-special characters in title
  db.prepare(
    `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, cognitive_archetype, file_format, page_count, page_offset, import_status, created_at, updated_at)
     VALUES (?, ?, ?, 'system.pdf', 1024, 'books/system.pdf', 'cognitive', 'argument_history', 'pdf', 200, 16, 'readable', ?, ?)`,
  ).run(bookId, `hash-${randomUUID()}`, '深入理解: "系统"与架构', now, now);

  db.prepare(
    `INSERT INTO book_chapters (id, book_id, chapter_index, title, level, start_physical_page, end_physical_page, start_printed_page, end_printed_page, source, confidence, section_kind, prep_enabled, created_at)
     VALUES (?, ?, 0, '第一章 系统的边界', 1, 17, 100, '1', '84', 'outline', 1, 'content', 1, ?),
            (?, ?, 1, '第二章 反馈与演化', 1, 101, 200, '85', '184', 'outline', 1, 'content', 1, ?)`,
  ).run(ch1Id, bookId, now, ch2Id, bookId, now);

  // Takeaways: if_then + belief_reversal
  db.prepare(
    `INSERT INTO learning_events (id, book_id, chapter_id, event_type, trigger_reason, object_ids_json, question_snapshot_json, answer_text, answer_mode, takeaway_json, started_at, local_day, created_at)
     VALUES (?, ?, ?, 'post_apply', 'manual', '["ko-vis-1"]', '{}', '当架构变更时先画边界', 'typed', ?, ?, '2026-12-28', ?),
            (?, ?, ?, 'post_reclaim', 'manual', '["ko-vis-1"]', '{}', '原先以为模块越碎越好', 'typed', ?, ?, '2026-12-28', ?)`,
  ).run(
    'evt-take-1',
    bookId,
    ch1Id,
    JSON.stringify({
      schemaVer: 1,
      kind: 'if_then',
      title: '架构变更前置检查',
      body: '如果修改跨模块接口，那么先核对反馈延迟。',
      source: {
        chapterId: ch1Id,
        objectIds: ['ko-vis-1'],
        noteId: null,
        anchorPage: 158,
      },
    }),
    '2026-12-28T00:31:00.000Z',
    '2026-12-28T00:31:00.000Z',
    'evt-take-2',
    bookId,
    ch2Id,
    JSON.stringify({
      schemaVer: 1,
      kind: 'belief_reversal',
      title: '拆分并非总是更清晰',
      body: '原先以为拆分越细越好，现在认识到过细切分会放大协调延迟。',
      source: {
        chapterId: ch2Id,
        objectIds: ['ko-vis-1'],
        noteId: null,
        anchorPage: 162,
      },
    }),
    '2026-12-28T00:32:00.000Z',
    '2026-12-28T00:32:00.000Z',
  );

  // Notes:
  // 1) regular margin note
  // 2) reflective-style note with note_ai_drafts
  // 3) needs_reanchor note
  // 4) region crop note with real PNG
  // 5) region crop note pointing to symlink (must NOT bundle secret!)
  db.prepare(
    `INSERT INTO notes (id, book_id, type, body, category, anchor_kind, physical_page, printed_page, layer_type, start_offset, end_offset, quote, chapter_id, anchor_status, created_at, updated_at)
     VALUES (?, ?, 'margin', ?, 'thought', 'quote', 158, '158', 'native', 0, 12, '系统由要素与连接构成', ?, 'anchored', ?, ?),
            (?, ?, 'margin', ?, 'question', 'quote', 160, '160', 'native', 0, 10, '延迟会放大振荡', ?, 'anchored', ?, ?),
            (?, ?, 'margin', ?, 'disagree', 'quote', 165, '165', 'native', 0, 11, '旧版原文引文仍完整', ?, 'needs_reanchor', ?, ?)`,
  ).run(
    'note-regular',
    bookId,
    '读者亲笔想法：边界决定观测成本。',
    ch1Id,
    now,
    now,
    'note-ai-draft',
    bookId,
    '读者亲笔疑问：这里为何不会自动收敛？',
    ch1Id,
    now,
    now,
    'note-reanchor',
    bookId,
    '读者亲笔存疑：这个前提在分布式系统未必成立。',
    ch2Id,
    now,
    now,
  );

  db.prepare(
    `INSERT INTO notes (id, book_id, type, body, category, anchor_kind, physical_page, printed_page, chapter_id, anchor_status, region_box_json, crop_image_path, created_at, updated_at)
     VALUES (?, ?, 'margin', ?, 'connection', 'region', 166, '166', ?, 'anchored', '{"x":0.1,"y":0.2,"w":0.5,"h":0.3}', ?, ?, ?),
            (?, ?, 'margin', ?, 'thought', 'region', 167, '167', ?, 'anchored', '{"x":0.1,"y":0.1,"w":0.2,"h":0.2}', ?, ?, ?)`,
  ).run(
    'note-region',
    bookId,
    '框选了核心反馈回路图。',
    ch2Id,
    `derived/crops/${bookId}/${cropFile}`,
    now,
    now,
    'note-region-symlink',
    bookId,
    '恶意符号链接截图不应被导出。',
    ch2Id,
    `derived/crops/${bookId}/${symlinkCropFile}`,
    now,
    now,
  );

  db.prepare(
    `INSERT INTO note_ai_drafts (note_id, book_id, category, title, summary, citations_json, model_display_name, vision_used, created_at, updated_at)
     VALUES ('note-ai-draft', ?, 'question', 'AI参考分析标题', '这是 AI 生成的伴读参考草稿内容。', '[]', 'StubModel', 0, ?, ?)`,
  ).run(bookId, now, now);

  // Cognitive knowledge graph: 1 visible cluster + 1 visible object + 1 hidden cluster + 1 hidden object
  const visibleClusterClaim = '反馈延迟决定系统稳定性';
  const visibleObjectStatement = '负反馈回路通过延迟产生周期性振荡';
  const hiddenClusterClaim = '被读者隐藏的冗余论点';
  const hiddenObjectStatement = '被读者隐藏的冗余知识点';

  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id, book_id, status, total_clusters, usable_clusters, total_objects, updated_at)
     VALUES (?, ?, 'ready', 1, 1, 2, ?),
            (?, ?, 'ready', 0, 0, 0, ?)`,
  ).run(ch1Id, bookId, now, ch2Id, bookId, now);

  db.prepare(
    `INSERT INTO knowledge_objects (id, book_id, chapter_id, chapter_seq, object_type, statement, anchors_json, status, importance, is_orphaned, state_version, created_at, updated_at)
     VALUES ('ko-vis-1', ?, ?, 0, 'claim', ?, '[]', 'scheduled', 5, 0, 1, ?, ?),
            ('ko-hid-1', ?, ?, 1, 'concept', ?, '[]', 'scheduled', 2, 0, 1, ?, ?)`,
  ).run(
    bookId,
    ch1Id,
    visibleObjectStatement,
    now,
    now,
    bookId,
    ch1Id,
    hiddenObjectStatement,
    now,
    now,
  );

  db.prepare(
    `INSERT INTO argument_clusters (id, book_id, chapter_id, cluster_seq, claim, anchors_json, unit_ids_json, child_object_ids_json, child_snapshots_json, importance, stale, is_orphaned, created_at, updated_at)
     VALUES ('ac-vis-1', ?, ?, 0, ?, '[]', '[]', '["ko-vis-1"]', '[]', 5, 0, 0, ?, ?),
            ('ac-hid-1', ?, ?, 1, ?, '[]', '[]', '["ko-hid-1"]', '[]', 2, 0, 0, ?, ?)`,
  ).run(
    bookId,
    ch1Id,
    visibleClusterClaim,
    now,
    now,
    bookId,
    ch1Id,
    hiddenClusterClaim,
    now,
    now,
  );

  db.prepare(
    `INSERT INTO review_items (id, book_id, knowledge_object_id, fsrs_state_json, due_at, last_verdict, last_rating, consecutive_easy, is_stabilized, state_version, created_at, updated_at)
     VALUES ('rev-1', ?, 'ko-vis-1', ?, '2027-01-05T00:00:00.000Z', 'hit', 'good', 1, 0, 1, ?, ?)`,
  ).run(
    bookId,
    JSON.stringify({
      due: '2027-01-05T00:00:00.000Z',
      stability: 12,
      difficulty: 4,
      elapsed_days: 1,
      scheduled_days: 8,
      reps: 2,
      lapses: 0,
      state: 2,
      last_review: '2026-12-27T00:00:00.000Z',
    }),
    now,
    now,
  );

  db.prepare(
    `INSERT INTO graph_corrections (id, book_id, action_type, target_layer, target_id, anchor_fingerprint_json, statement_snapshot, payload_json, review_status, created_at)
     VALUES ('gc-hide-l1', ?, 'hide_node', 'l1', 'ac-hid-1', '{}', ?, '{"cascadeObjectIds":["ko-hid-1"]}', 'applied', ?)`,
  ).run(bookId, hiddenClusterClaim, now);

  db.prepare(
    `INSERT INTO book_syntheses (id, book_id, scope_kind, skeleton_json, bridge_attempt_text, bridge_feedback_md, tension_items_json, status, created_at, updated_at)
     VALUES ('syn-1', ?, 'book', '[]', '全书主线串联', '反馈评价良好', '[]', 'completed', ?, ?)`,
  ).run(bookId, now, now);

  // Soft-deleted book (must 404 on single-book export and be excluded from library.zip)
  const deletedBookId = 'book-deleted-1';
  db.prepare(
    `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, file_format, page_count, import_status, deleted_at, created_at, updated_at)
     VALUES (?, ?, '已删除的书', 'deleted.pdf', 512, 'books/deleted.pdf', 'cognitive', 'pdf', 10, 'readable', ?, ?, ?)`,
  ).run(deletedBookId, `hash-${randomUUID()}`, now, now, now);

  // Reflective book with empty takeaways and no knowledge graph, colliding title with safe check
  const reflectiveBookId = 'book-reflective-1';
  db.prepare(
    `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, reading_mode, file_format, page_count, import_status, created_at, updated_at)
     VALUES (?, ?, '深入理解: "系统"与架构', 'refl.epub', 512, 'books/refl.epub', 'reflective', 'epub', 20, 'readable', ?, ?)`,
  ).run(reflectiveBookId, `hash-${randomUUID()}`, now, now);

  return {
    bookId,
    deletedBookId,
    reflectiveBookId,
    cropFile,
    hiddenClusterClaim,
    hiddenObjectStatement,
    visibleClusterClaim,
    visibleObjectStatement,
  };
}

function assertNoSecretLeaks(
  payload: Buffer,
  entryNames: readonly string[] = [],
): void {
  const asUtf8 = payload.toString('utf8');
  const forbiddenSubstrings = [
    ...Object.values(SENSITIVE_MARKERS),
    'PRIVATE KEY',
    'api_key_encrypted',
    'env_encrypted',
    'password_hash',
    'token_hash',
    'master.key',
    'root-ca.key',
    'qiandu_session',
  ];
  for (const needle of forbiddenSubstrings) {
    expect(asUtf8, `payload leaked "${needle}"`).not.toContain(needle);
  }
  for (const name of entryNames) {
    expect(
      name.toLowerCase(),
      `zip entry leaked secrets path: ${name}`,
    ).not.toContain('secrets');
    expect(
      name.toLowerCase(),
      `zip entry leaked key file: ${name}`,
    ).not.toContain('root-ca.key');
    expect(
      name.toLowerCase(),
      `zip entry leaked master key: ${name}`,
    ).not.toContain('master.key');
  }
}

describe('Dual-track Obsidian Markdown & whitelisted JSON export API', () => {
  it('exports Obsidian Markdown ZIP with safe YAML, top takeaways heading, folded AI draft, region PNG asset, needs_reanchor marker, and hidden node exclusion', async () => {
    const { server, baseUrl } = await startTestServer(createTempDir());
    seedSecretsAndCredentials(server);
    const fixture = seedRichCognitiveBook(server);

    const res = await fetch(
      `${baseUrl}${buildBookExportMarkdownRoute(fixture.bookId)}`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toContain('attachment;');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const zipBytes = Buffer.from(await res.arrayBuffer());
    const zip = openSafeZipBuffer(zipBytes);
    const entryNames = zip.entries.map((entry) => entry.path);

    // Must contain one .md file and the verified PNG under assets/
    const mdEntries = entryNames.filter((name) => name.endsWith('.md'));
    expect(mdEntries).toHaveLength(1);
    const md = zip.readEntry(mdEntries[0]!).toString('utf8');

    // Verify valid YAML frontmatter delimited by ---
    const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(md);
    expect(fmMatch).not.toBeNull();
    const frontmatter = fmMatch![1]!;
    expect(frontmatter).toContain('title: "深入理解: \\"系统\\"与架构"');
    expect(frontmatter).toContain('reading_mode: cognitive');
    expect(frontmatter).toContain('archetype: argument_history');
    expect(frontmatter).toContain('format: pdf');
    expect(frontmatter).toContain('exported_at: "2026-12-28T01:00:00.000Z"');
    expect(frontmatter).toContain('tags:\n  - qiandu-export');

    // First ## heading MUST be ## 我的本书收获清单
    const h2Headings = [...md.matchAll(/^## (.+)$/gm)].map((m) => m[1]!.trim());
    expect(h2Headings[0]).toBe('我的本书收获清单');
    expect(md).toContain('行动意图（If-Then）');
    expect(md).toContain('认知反转');
    expect(md).toContain('如果修改跨模块接口，那么先核对反馈延迟。');
    expect(md).toContain(
      '原先以为拆分越细越好，现在认识到过细切分会放大协调延迟。',
    );

    // Dual page label via shared formatDualPageLabel
    expect(md).toContain('第 142 页（PDF 158）');

    // AI draft strictly folded inside <details>
    const detailsMatch =
      /<details>\s*<summary>🤖 AI 伴读参考草稿（非读者亲笔）<\/summary>([\s\S]*?)<\/details>/.exec(
        md,
      );
    expect(detailsMatch).not.toBeNull();
    expect(detailsMatch![1]).toContain('这是 AI 生成的伴读参考草稿内容。');
    const mdWithoutDetails = md.replace(/<details>[\s\S]*?<\/details>/g, '');
    expect(mdWithoutDetails).not.toContain('这是 AI 生成的伴读参考草稿内容。');

    // needs_reanchor explicit annotation + preserved quote
    expect(md).toContain('⚠️ [位置待重绑 · 原文引文已完整保留]');
    expect(md).toContain('> 旧版原文引文仍完整');

    // Region crop PNG asset exists in ZIP and matches relative link in Markdown 100%
    const imgMatch =
      /!\[框选截图 · PDF 第 166 页\]\((assets\/[^)]+\.png)\)/.exec(md);
    expect(imgMatch).not.toBeNull();
    const imgRelPath = imgMatch![1]!;
    expect(entryNames).toContain(imgRelPath);
    expect(zip.readEntry(imgRelPath).equals(TINY_PNG)).toBe(true);

    // Symlink crop must NOT be bundled or leak master.key
    expect(entryNames.some((n) => n.includes('evil-symlink'))).toBe(false);
    expect(md).toContain('框选截图文件缺失');

    // Hidden cluster & object excluded from final section
    expect(md).toContain('## 核心论点与掌握度摘要');
    expect(md).toContain(fixture.visibleClusterClaim);
    expect(md).toContain(fixture.visibleObjectStatement);
    expect(md).not.toContain(fixture.hiddenClusterClaim);
    expect(md).not.toContain(fixture.hiddenObjectStatement);

    // Zero secret leaks across ZIP entry names and every extracted file
    assertNoSecretLeaks(zipBytes, entryNames);
    for (const entry of zip.entries) {
      assertNoSecretLeaks(zip.readEntry(entry.path));
    }
  });

  it('exports whitelisted single-book JSON and library.zip with zero secret leaks and excludes deleted books', async () => {
    const { server, baseUrl } = await startTestServer(createTempDir());
    seedSecretsAndCredentials(server);
    const fixture = seedRichCognitiveBook(server);

    // Single-book JSON
    const jsonRes = await fetch(
      `${baseUrl}${buildBookExportJsonRoute(fixture.bookId)}`,
    );
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get('content-type')).toBe(
      'application/json; charset=utf-8',
    );
    expect(jsonRes.headers.get('content-disposition')).toContain('attachment;');
    const jsonRaw = Buffer.from(await jsonRes.arrayBuffer());
    assertNoSecretLeaks(jsonRaw);

    const parsed = JSON.parse(
      jsonRaw.toString('utf8'),
    ) as BookExportJsonResponse;
    expect(parsed.schemaVer).toBe(1);
    expect(parsed.exportedAt).toBe('2026-12-28T01:00:00.000Z');
    expect(parsed.book.id).toBe(fixture.bookId);
    expect(parsed.chapters).toHaveLength(2);
    expect(parsed.takeaways).toHaveLength(2);
    expect(parsed.notes).toHaveLength(5);
    expect(parsed.knowledgeStructure.clusters).toHaveLength(1);
    expect(parsed.knowledgeStructure.objects).toHaveLength(1);
    expect(parsed.reviewStates).toHaveLength(1);
    expect(parsed.syntheses).toHaveLength(1);

    // Library ZIP bundle
    const libRes = await fetch(
      `${baseUrl}${EXPORT_API_ROUTES.exportLibraryBundle}`,
    );
    expect(libRes.status).toBe(200);
    expect(libRes.headers.get('content-type')).toBe('application/zip');
    const libBytes = Buffer.from(await libRes.arrayBuffer());
    const libZip = openSafeZipBuffer(libBytes);
    const libEntryNames = libZip.entries.map((entry) => entry.path);

    expect(libEntryNames).toContain('library.json');
    const libraryJson = JSON.parse(
      libZip.readEntry('library.json').toString('utf8'),
    ) as LibraryExportJson;
    expect(libraryJson.schemaVer).toBe(1);
    expect(libraryJson.bookCount).toBe(2);
    const exportedIds = libraryJson.books.map((b) => b.book.id);
    expect(exportedIds).toContain(fixture.bookId);
    expect(exportedIds).toContain(fixture.reflectiveBookId);
    expect(exportedIds).not.toContain(fixture.deletedBookId);

    // Verify per-book folders do not collide even when titles are identical
    const bookMdEntries = libEntryNames.filter((name) => name.endsWith('.md'));
    expect(bookMdEntries).toHaveLength(2);
    const assetEntries = libEntryNames.filter((name) =>
      name.endsWith(`/${fixture.cropFile}`),
    );
    expect(assetEntries).toHaveLength(1);

    // Reflective book empty takeaways message
    const reflMdEntry = bookMdEntries.find((name) =>
      libZip
        .readEntry(name)
        .toString('utf8')
        .includes('reading_mode: reflective'),
    )!;
    const reflMd = libZip.readEntry(reflMdEntry).toString('utf8');
    expect(reflMd).toContain('## 我的本书收获清单\n\n_暂无已沉淀的收获条目_');

    // Static secret scan over archive bytes and every entry
    assertNoSecretLeaks(libBytes, libEntryNames);
    for (const entry of libZip.entries) {
      assertNoSecretLeaks(libZip.readEntry(entry.path));
    }
  });

  it('supports ?bundle=md, ?bundle=zip, returns 404 for deleted/missing books, 400 on bad query, and 401 when unauthenticated', async () => {
    const { server, baseUrl } = await startTestServer(createTempDir());
    seedSecretsAndCredentials(server);
    const fixture = seedRichCognitiveBook(server);

    // ?bundle=md returns plain markdown even when region crops exist
    const mdRes = await fetch(
      `${baseUrl}${buildBookExportMarkdownRoute(fixture.bookId, 'md')}`,
    );
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get('content-type')).toBe(
      'text/markdown; charset=utf-8',
    );
    const mdText = await mdRes.text();
    expect(mdText).toContain('## 我的本书收获清单');
    assertNoSecretLeaks(Buffer.from(mdText, 'utf8'));

    // ?bundle=zip forces zip even for reflective book without crops
    const reflZipRes = await fetch(
      `${baseUrl}${buildBookExportMarkdownRoute(fixture.reflectiveBookId, 'zip')}`,
    );
    expect(reflZipRes.status).toBe(200);
    expect(reflZipRes.headers.get('content-type')).toBe('application/zip');

    // Default for book without crops returns markdown
    const reflDefaultRes = await fetch(
      `${baseUrl}${buildBookExportMarkdownRoute(fixture.reflectiveBookId)}`,
    );
    expect(reflDefaultRes.status).toBe(200);
    expect(reflDefaultRes.headers.get('content-type')).toBe(
      'text/markdown; charset=utf-8',
    );

    // Deleted & non-existent books return 404
    expect(
      (
        await fetch(
          `${baseUrl}${buildBookExportMarkdownRoute(fixture.deletedBookId)}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(
          `${baseUrl}${buildBookExportJsonRoute(fixture.deletedBookId)}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (await fetch(`${baseUrl}${buildBookExportJsonRoute('no-such-book')}`))
        .status,
    ).toBe(404);

    // Bad query params return 400
    expect(
      (
        await fetch(
          `${baseUrl}${buildBookExportMarkdownRoute(fixture.bookId)}?bundle=tar`,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${baseUrl}${buildBookExportJsonRoute(fixture.bookId)}?foo=bar`,
        )
      ).status,
    ).toBe(400);

    // Auth gate under AUTH_MODE=password
    const { baseUrl: authBaseUrl } = await startTestServer(
      createTempDir(),
      'password',
    );
    const setupRes = await fetch(`${authBaseUrl}/v1/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'strong-password-123' }),
    });
    expect(setupRes.status).toBe(201);
    expect(
      (await fetch(`${authBaseUrl}${buildBookExportMarkdownRoute('any-book')}`))
        .status,
    ).toBe(401);
    expect(
      (await fetch(`${authBaseUrl}${EXPORT_API_ROUTES.exportLibraryBundle}`))
        .status,
    ).toBe(401);
  });
});
