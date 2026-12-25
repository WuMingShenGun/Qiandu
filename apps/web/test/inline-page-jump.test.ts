import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ViteDevServer } from 'vite';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import {
  MODEL_API_ROUTES,
  createManualClock,
  type ActiveReviewSessionResponse,
  type BookDetailResponse,
  type BookPagesResponse,
  type CapabilitiesResponse,
  type ChapterCheckpointsResponse,
  type ChatMessageRecord,
  type ChatThreadRecord,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../server/test/pdf-fixture.ts';
import {
  createQianduServer,
  type QianduServer,
} from '../../server/src/http/server.ts';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';

function hasBrowser() {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

const BOOK_ID = 'book-a';
const CHAPTER_ID = 'ch-1';
const NOW = '2026-12-20T00:00:00.000Z';
const PAGE_SPECS = [
  { physicalPage: 1, printedPage: 'i', text: 'Preface page Roman i.' },
  { physicalPage: 2, printedPage: 'ii', text: 'Preface page Roman ii.' },
  { physicalPage: 3, printedPage: '001', text: 'Body page one retrieval.' },
  { physicalPage: 4, printedPage: '002', text: 'Body page two spacing.' },
  { physicalPage: 5, printedPage: '003', text: 'Body page three transfer.' },
] as const;

const pdfBytes = buildValidPdfFixture({
  pages: PAGE_SPECS.map((spec) => ({ lines: [{ text: spec.text, y: 670 }] })),
  outlines: [{ title: 'Chapter One', pageNumber: 1 }],
});

function quoteAnchorFor(physicalPage: number) {
  const spec = PAGE_SPECS[physicalPage - 1]!;
  return {
    kind: 'quote' as const,
    physicalPage: spec.physicalPage,
    printedPage: spec.printedPage,
    layerType: 'native' as const,
    startOffset: 0,
    endOffset: spec.text.length,
    quote: spec.text,
    contextBefore: '',
    contextAfter: '',
  };
}

function seedInlinePageJumpData(
  db: DatabaseSync,
  dataDir: string,
  pdf: Uint8Array,
) {
  const bookDir = resolve(dataDir, 'books', BOOK_ID);
  mkdirSync(bookDir, { recursive: true });
  writeFileSync(resolve(bookDir, 'original.pdf'), pdf);

  db.prepare(
    `INSERT INTO books (
       id, file_hash, title, original_filename, file_size_bytes,
       original_pdf_path, reading_mode, sub_genre, allow_outbound_content,
       reading_goal, page_count, import_status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    BOOK_ID,
    'hash-inline-page-jump',
    '页码跳转测试书',
    'jump.pdf',
    pdf.byteLength,
    `books/${BOOK_ID}/original.pdf`,
    'cognitive',
    'undecided',
    1,
    null,
    PAGE_SPECS.length,
    'readable',
    NOW,
    NOW,
  );

  const insertPage = db.prepare(
    `INSERT INTO book_pages (
       book_id, physical_page, layer_type, printed_page, canonical_text,
       paragraphs_json, has_native_text, char_count, width, height, extracted_at
     ) VALUES (?, ?, 'native', ?, ?, '[]', 1, ?, 600, 800, ?)`,
  );
  for (const spec of PAGE_SPECS) {
    insertPage.run(
      BOOK_ID,
      spec.physicalPage,
      spec.printedPage,
      spec.text,
      spec.text.length,
      NOW,
    );
  }

  db.prepare(
    `INSERT INTO book_chapters (
       id, book_id, chapter_index, title, level,
       start_physical_page, end_physical_page, start_printed_page, end_printed_page,
       source, confidence, created_at, section_kind, kind_source, kind_confidence,
       kind_disagreement, prep_start_physical_page, prep_end_physical_page
     ) VALUES (?, ?, 0, ?, 1, 1, 5, ?, ?, 'outline', 1, ?, 'content', 'rule', 1, 0, 1, 5)`,
  ).run(CHAPTER_ID, BOOK_ID, 'Chapter One', 'i', '003', NOW);

  db.prepare(
    `INSERT INTO reading_progress (
       book_id, current_physical_page, current_chapter_id, current_unit_id,
       last_stage, scroll_ratio, zoom, chapter_states_json, updated_at
     ) VALUES (?, 1, ?, NULL, 'reading', 0, 1, '{}', ?)`,
  ).run(BOOK_ID, CHAPTER_ID, NOW);

  const a3 = quoteAnchorFor(3);
  const checkpointFeedback =
    '历史反馈（可回看 PDF 第 4 页 / 书页 002），以及 书页 003，跳过 `PDF 第 2 页` 与超界 PDF 第 99 页。';

  db.prepare(
    `INSERT INTO questions (
       id, book_id, chapter_id, cluster_id, question_type, stem,
       answer_points_json, coverage_object_ids_json, evidence_anchors_json,
       question_version, qc_status, qc_reason, used_count, created_at
     ) VALUES ('q1', ?, ?, NULL, 'cluster_checkpoint', ?, '[]', '["o1"]', ?, 1, 'passed', NULL, 0, ?)`,
  ).run(BOOK_ID, CHAPTER_ID, '请回忆核心机制。', JSON.stringify([a3]), NOW);
  db.prepare(
    `INSERT INTO knowledge_objects (
       id, book_id, chapter_id, chapter_seq, object_type, statement,
       anchors_json, status, importance, is_orphaned, state_version,
       created_at, updated_at
     ) VALUES ('o1', ?, ?, 0, 'concept', ?, ?, 'candidate', 3, 0, 1, ?, ?)`,
  ).run(BOOK_ID, CHAPTER_ID, '主动提取', JSON.stringify([a3]), NOW, NOW);

  const checkpointSnapshot = {
    questionType: 'cluster_checkpoint',
    stem: '请回忆核心机制。',
    answerPoints: [],
    coverageObjectIds: ['o1'],
    evidenceAnchors: [a3],
  };
  const confirmedJudgments = [
    {
      objectId: 'o1',
      statement: '主动提取',
      verdict: 'partial',
      result: {
        objectId: 'o1',
        finalStatus: 'scheduled',
        finalRating: 'hard',
        ratingSource: 'user_confirmed',
        dueAt: '2026-12-25T00:00:00.000Z',
        stateWrite: true,
      },
      targetRetention: 0.8,
    },
  ];
  db.prepare(
    `INSERT INTO learning_events (
       id, session_id, book_id, chapter_id, cluster_id, object_ids_json,
       event_type, trigger_reason, question_id, question_snapshot_json, question_version,
       answer_text, answer_mode, hint_level, hint_trace_json, point_judgments_json,
       explicit_exclusions_json, model_suggested_rating, final_rating, rating_source,
       scheduler_before_json, scheduler_after_json, state_write, pending_draft_json,
       confirmed_at, request_id, payload_hash, started_at, submitted_at, elapsed_ms,
       local_day, tz_offset, supersedes, superseded_by, merge_reason, created_at
     ) VALUES (
       'ev-1', NULL, ?, ?, NULL, '["o1"]',
       'checkpoint', 'cluster_end', 'q1', ?, 1,
       '我的回答', 'free_text', 'none', '[]', ?,
       '[]', 'hard', 'hard', 'user_confirmed',
       NULL, '{}', 1, NULL,
       ?, NULL, NULL, ?, ?, 0,
       '2026-12-20', 0, NULL, NULL, NULL, ?
     )`,
  ).run(
    BOOK_ID,
    CHAPTER_ID,
    JSON.stringify(checkpointSnapshot),
    JSON.stringify(confirmedJudgments),
    NOW,
    NOW,
    NOW,
    NOW,
  );

  db.prepare(
    `INSERT INTO checkpoint_threads (
       id, book_id, chapter_id, question_id, seq, title,
       parent_thread_id, forked_before_message_id, active_event_id,
       is_confirmed, created_at, updated_at
     ) VALUES ('ct-1', ?, ?, 'q1', 1, '记录 1', NULL, NULL, 'ev-1', 1, ?, ?)`,
  ).run(BOOK_ID, CHAPTER_ID, NOW, NOW);
  const insertCheckpointMessage = db.prepare(
    `INSERT INTO checkpoint_messages (
       id, thread_id, book_id, role, intent, content, thought,
       evidence_anchors_json, learning_event_id, model_meta_json, request_id, created_at
     ) VALUES (?, 'ct-1', ?, ?, ?, ?, NULL, '[]', 'ev-1', NULL, NULL, ?)`,
  );
  insertCheckpointMessage.run(
    'cm-user',
    BOOK_ID,
    'user',
    'answer',
    '我的回答',
    '2026-12-20T00:00:01.000Z',
  );
  insertCheckpointMessage.run(
    'cm-ai',
    BOOK_ID,
    'assistant',
    'grade_feedback',
    checkpointFeedback,
    '2026-12-20T00:00:02.000Z',
  );

  const insertThread = db.prepare(
    `INSERT INTO chat_threads (
       id, kind, book_id, chapter_id, title, scope, model_id, reasoning_level,
       locked, opening_trace_json, selection_context_json, created_at, updated_at
     ) VALUES (?, 'free_chat', ?, NULL, ?, ?, NULL, NULL, 0, NULL, NULL, ?, ?)`,
  );
  insertThread.run(
    't-book-a',
    BOOK_ID,
    '本书历史对话',
    'book',
    NOW,
    '2026-12-20T00:00:02.000Z',
  );
  insertThread.run(
    't-global-unbound',
    null,
    '无书全局对话',
    'library',
    NOW,
    '2026-12-20T00:00:01.000Z',
  );
  const insertChatMessage = db.prepare(
    `INSERT INTO chat_messages (
       id, thread_id, role, content, thought, citations_json, jump_cards_json,
       web_sources_json, model_meta_json, request_id, created_at
     ) VALUES (?, ?, ?, ?, NULL, '[]', ?, '[]', NULL, NULL, ?)`,
  );
  insertChatMessage.run(
    'm-user',
    't-book-a',
    'user',
    '正文从哪页开始？',
    '[]',
    '2026-12-20T00:00:03.000Z',
  );
  const jumpCards = [
    {
      id: 'jc-1',
      marker: '[B1]',
      kind: 'book_chunk',
      bookId: BOOK_ID,
      bookTitle: '页码跳转测试书',
      chapterId: CHAPTER_ID,
      chapterTitle: 'Chapter One',
      physicalPage: 3,
      printedPage: '001',
      noteId: null,
      excerpt: 'Body page one retrieval.',
      targetHashUrl: '#/books/book-a/read?page=3',
    },
  ];
  insertChatMessage.run(
    'm-ai',
    't-book-a',
    'assistant',
    '请查看 PDF 第 3–5 页，或重点看 PDF 第 4 页（书页 002），以及 书页 003，不要跳 `PDF 第 2 页`。',
    JSON.stringify(jumpCards),
    '2026-12-20T00:00:04.000Z',
  );
  insertChatMessage.run(
    'm-unbound-ai',
    't-global-unbound',
    'assistant',
    '通用讨论中提到 PDF 第 4 页 与 书页 002 不应渲染跳转按钮。',
    '[]',
    '2026-12-20T00:00:02.000Z',
  );

  db.prepare(
    `INSERT INTO review_sessions (id, started_at, updated_at, closed_at)
     VALUES ('rev-1', ?, ?, NULL)`,
  ).run(NOW, NOW);
  const reviewPending = {
    question: {
      bookId: BOOK_ID,
      clusterId: null,
      questionId: 'q1',
      snapshot: {
        questionType: 'single_checkpoint',
        stem: '复习题面',
        answerPoints: [],
        coverageObjectIds: ['o1'],
        evidenceAnchors: [],
      },
      coverage: [
        {
          objectId: 'o1',
          isNew: false,
          stateVersion: 1,
          itemVersion: 1,
          statement: '主动提取',
          anchors: [a3],
        },
      ],
      leaseToken: 'lease-token',
      leaseExpiresAt: '2099-01-01T00:00:00.000Z',
      localDay: '2026-12-20',
    },
    stage: 'evidence',
    draft: {
      answerText: '回忆内容',
      judgments: [
        {
          objectId: 'o1',
          statement: '主动提取',
          verdict: 'missed',
          suggestedRating: 'again',
          feedback: '请回看 PDF 第 4 页（书页 002）以及 书页 003。',
          verbatimCopyDetected: false,
          evidenceAnchors: [a3],
          evidenceSource: 'prepared',
        },
      ],
      keywords: [],
      keywordAnswerText: '',
      keywordJudgments: [],
      evidence: [a3],
      variant: null,
      variantQuestionId: null,
      variantFallback: false,
      variantAnswerText: '',
      variantJudgments: [],
      ratings: [],
    },
  };
  db.prepare(
    `INSERT INTO learning_events (
       id, session_id, book_id, chapter_id, cluster_id, object_ids_json,
       event_type, trigger_reason, question_id, question_snapshot_json, question_version,
       answer_text, answer_mode, hint_level, hint_trace_json, point_judgments_json,
       explicit_exclusions_json, model_suggested_rating, final_rating, rating_source,
       scheduler_before_json, scheduler_after_json, state_write, pending_draft_json,
       confirmed_at, request_id, payload_hash, started_at, submitted_at, elapsed_ms,
       local_day, tz_offset, supersedes, superseded_by, merge_reason, created_at,
       review_session_id, review_lease_token
     ) VALUES (
       'ev-review-1', NULL, ?, ?, NULL, '["o1"]',
       'review', 'due', 'q1', '{}', 1,
       '', 'free_text', 'none', '[]', '[]',
       '[]', NULL, NULL, NULL,
       NULL, NULL, 0, ?,
       NULL, NULL, NULL, ?, NULL, 0,
       '2026-12-20', 0, NULL, NULL, NULL, ?,
       'rev-1', 'lease-token'
     )`,
  ).run(BOOK_ID, CHAPTER_ID, JSON.stringify(reviewPending), NOW, NOW);
}

async function readJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  const text = await response.text();
  expect(response.status, `GET ${url}: ${text}`).toBe(200);
  return JSON.parse(text) as T;
}

it.skipIf(!hasBrowser())(
  'drives the real app against a loopback server for inline page jumps in reader split/narrow drawer, review flow, and global dialogue',
  async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'inline-page-jump-e2e-'));
    let server: QianduServer | undefined;
    let vite: ViteDevServer | undefined;
    let browser: CdpBrowser | undefined;
    try {
      server = createQianduServer({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        webDistDir: resolve(dataDir, 'web'),
        authMode: 'none',
        clock: createManualClock('2026-12-20T08:00:00.000Z'),
        appVersion: 'test',
        purgeSweepIntervalMs: 0,
        acp: { idleSweepIntervalMs: 0 },
      });
      const { url } = await server.start();
      const database = server.getDatabase();
      if (!database) throw new Error('Expected loopback database');
      seedInlinePageJumpData(database.db, dataDir, pdfBytes);

      const postJson = async (path: string, body: unknown) => {
        const response = await fetch(`${url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const text = await response.text();
        expect(response.status, `POST ${path}: ${text}`).toBeGreaterThanOrEqual(
          200,
        );
        expect(response.status, `POST ${path}: ${text}`).toBeLessThan(300);
        return JSON.parse(text) as unknown;
      };
      await postJson(MODEL_API_ROUTES.providers, {
        id: 'prov-inline',
        displayName: 'Inline Test Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9/v1',
      });
      await postJson(MODEL_API_ROUTES.models, {
        providerId: 'prov-inline',
        modelId: 'inline-test-model',
        displayName: 'Inline Test Model',
        tier: 'standard',
        contextWindow: 128_000,
        maxOutput: 8_192,
        inputModalities: ['text'],
      });

      // Non-vacuous persisted preconditions served through the real HTTP contract.
      const detail = await readJson<BookDetailResponse>(
        `${url}/v1/books/${BOOK_ID}`,
      );
      expect(detail.book).toMatchObject({
        id: BOOK_ID,
        pageCount: 5,
        importStatus: 'readable',
        readingMode: 'cognitive',
      });
      expect(detail.chapters.map((chapter) => chapter.id)).toEqual([
        CHAPTER_ID,
      ]);
      const pages = await readJson<BookPagesResponse>(
        `${url}/v1/books/${BOOK_ID}/pages?layer=native`,
      );
      expect(pages.pages.map((page) => page.printedPage)).toEqual([
        'i',
        'ii',
        '001',
        '002',
        '003',
      ]);
      const pdfResponse = await fetch(`${url}/v1/books/${BOOK_ID}/pdf`);
      expect(pdfResponse.status).toBe(200);
      expect(pdfResponse.headers.get('content-type') ?? '').toContain(
        'application/pdf',
      );
      expect((await pdfResponse.arrayBuffer()).byteLength).toBe(
        pdfBytes.byteLength,
      );
      const checkpoints = await readJson<ChapterCheckpointsResponse>(
        `${url}/v1/books/${BOOK_ID}/chapters/${CHAPTER_ID}/checkpoints`,
      );
      expect(checkpoints.checkpoints).toHaveLength(1);
      expect(checkpoints.checkpoints[0]?.questionId).toBe('q1');
      expect(checkpoints.checkpoints[0]?.confirmedSummary).not.toBeNull();
      expect(
        checkpoints.checkpoints[0]?.threads[0]?.messages.some(
          (message) =>
            message.role === 'assistant' &&
            message.content.includes('书页 003'),
        ),
      ).toBe(true);
      const threads = await readJson<{ threads: ChatThreadRecord[] }>(
        `${url}/v1/chat/threads`,
      );
      expect(threads.threads.map((thread) => thread.id).sort()).toEqual([
        't-book-a',
        't-global-unbound',
      ]);
      const bookThread = await readJson<{
        thread: ChatThreadRecord;
        messages: ChatMessageRecord[];
      }>(`${url}/v1/chat/threads/t-book-a`);
      expect(
        bookThread.messages
          .flatMap((message) => message.jumpCards)
          .map((card) => card.targetHashUrl),
      ).toContain('#/books/book-a/read?page=3');
      expect(
        bookThread.messages.some((message) =>
          message.content.includes('PDF 第 3–5 页'),
        ),
      ).toBe(true);
      const activeReview = await readJson<ActiveReviewSessionResponse>(
        `${url}/v1/review/sessions/active`,
      );
      expect(activeReview.session?.id).toBe('rev-1');
      expect(activeReview.session?.stage).toBe('evidence');
      expect(activeReview.session?.current?.bookId).toBe(BOOK_ID);
      expect(activeReview.session?.draft?.judgments[0]?.feedback).toContain(
        '书页 003',
      );
      const capabilities = await readJson<CapabilitiesResponse>(
        `${url}/v1/capabilities?bookId=${BOOK_ID}`,
      );
      expect(capabilities.features.checkpoint.available).toBe(true);
      expect(capabilities.features.review.available).toBe(true);
      expect(capabilities.features.freeChat.available).toBe(true);
      expect(capabilities.models.some((model) => model.available)).toBe(true);

      vite = await createServer({
        root: resolve(import.meta.dirname, '..'),
        cacheDir: resolve(dataDir, 'vite'),
        server: {
          host: '127.0.0.1',
          port: 0,
          hmr: false,
          proxy: { '/v1': { target: url, changeOrigin: false } },
        },
      });
      await vite.listen();
      const baseUrl = vite.resolvedUrls!.local[0]!;
      browser = await CdpBrowser.launch({ width: 1280, height: 800 });

      const run = <Result = void>(expression: string) =>
        browser!.evaluate<Result>(
          `(async () => { const one = (s, scope = document) => scope.querySelector(s), all = (s, scope = document) => [...scope.querySelectorAll(s)]; ${expression} })()`,
        );
      const wait = (predicate: string, timeout = 20000) =>
        browser!.waitFor(
          predicate,
          `(() => { const one = (s, scope = document) => scope.querySelector(s), all = (s, scope = document) => [...scope.querySelectorAll(s)]; return ${predicate}; })()`,
          timeout,
          50,
        );

      // 1. Reader desktop split (1280x800)
      await browser.navigate(`${baseUrl}#/books/${BOOK_ID}/read`);
      await wait(
        '!!one(\'article[data-physical-page="1"] .qiandu-pdf-stage canvas\') && !!one(\'form[title*="物理页"]\')',
        30000,
      );
      await run(
        `one('header.qiandu-zen-hud [aria-label="展开阅读侧栏"]').click()`,
      );
      await wait('!!one(\'aside[data-reader-sidebar-layout="right-docked"]\')');
      await wait('!!one(\'[data-cluster-tab="1"]\')');
      await run(`one('[data-cluster-tab="1"]').click()`);
      await wait(
        "all('[data-checkpoint-messages] button[data-page-jump]').length >= 2",
      );

      // Never auto-turn before user clicks
      const beforeClick = await run<{
        pageTitle: string;
        buttons: Array<{ page: string; label: string; title: string }>;
        checkpointText: string;
      }>(`return {
        pageTitle: one('form[title*="物理页"]').getAttribute('title') || '',
        buttons: all('[data-checkpoint-messages] button[data-page-jump]').map((el) => ({
          page: el.getAttribute('data-page-jump') || '',
          label: el.textContent?.trim() || '',
          title: el.getAttribute('title') || '',
        })),
        checkpointText: one('[data-checkpoint-messages]')?.textContent || '',
      }`);
      expect(beforeClick.pageTitle).toContain('物理页 1 / 5');
      expect(beforeClick.buttons).toEqual([
        {
          page: '4',
          label: 'PDF 第 4 页 / 书页 002',
          title: '跳转到 PDF 第 4 页',
        },
        {
          page: '5',
          label: '书页 003',
          title: '跳转到 PDF 第 5 页',
        },
      ]);
      expect(beforeClick.checkpointText).toContain('PDF 第 2 页');
      expect(beforeClick.checkpointText).toContain('PDF 第 99 页');

      // Click printed-only "书页 003" -> physical page 5; desktop sidebar stays right-docked.
      await run(
        `one('[data-checkpoint-messages] button[data-page-jump="5"]').click()`,
      );
      await wait(
        '(one(\'form[title*="物理页"]\')?.getAttribute("title") || "").includes("物理页 5 / 5")',
      );
      const desktopAfterCompanion = await run<{
        sidebarOpen: boolean;
        layout: string;
      }>(
        `const aside = one('aside[aria-label="阅读侧栏"]'); return { sidebarOpen: !!aside, layout: aside?.getAttribute('data-reader-sidebar-layout') || '' };`,
      );
      expect(desktopAfterCompanion).toEqual({
        sidebarOpen: true,
        layout: 'right-docked',
      });

      // Switch to Dialogue tab inside ReaderSidebar, open the historical book thread.
      await run(`one('button[data-sidebar-tab="dialogue"]').click()`);
      await wait(
        '!!one(\'aside select[aria-label="切换会话"] option[value="t-book-a"]\')',
      );
      await run(`
        const select = one('aside select[aria-label="切换会话"]');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 't-book-a');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      `);
      await wait(
        '!!one(\'aside [data-dialogue-host="sidebar"] button[data-page-jump="3"]\')',
      );

      const dialogueState = await run<{
        jumpCardHref: string | null;
        buttons: Array<{ page: string; label: string; title: string }>;
      }>(`
        const host = one('aside [data-dialogue-host="sidebar"]');
        return {
          jumpCardHref: host.querySelector('a[href="#/books/book-a/read?page=3"]')?.getAttribute('href') || null,
          buttons: all('button[data-page-jump]', host).map((el) => ({
            page: el.getAttribute('data-page-jump') || '',
            label: el.textContent?.trim() || '',
            title: el.getAttribute('title') || '',
          })),
        };
      `);
      expect(dialogueState.jumpCardHref).toBe('#/books/book-a/read?page=3');
      expect(dialogueState.buttons).toEqual([
        {
          page: '3',
          label: 'PDF 第 3–5 页',
          title: '跳转到 PDF 第 3 页',
        },
        {
          page: '4',
          label: 'PDF 第 4 页（书页 002）',
          title: '跳转到 PDF 第 4 页',
        },
        {
          page: '5',
          label: '书页 003',
          title: '跳转到 PDF 第 5 页',
        },
      ]);

      // Click range button "PDF 第 3–5 页" -> start physical page 3; desktop sidebar stays open.
      await run(
        `one('aside [data-dialogue-host="sidebar"] button[data-page-jump="3"]').click()`,
      );
      await wait(
        '(one(\'form[title*="物理页"]\')?.getAttribute("title") || "").includes("物理页 3 / 5")',
      );
      expect(
        await run<boolean>(
          `return !!one('aside[data-reader-sidebar-layout="right-docked"]')`,
        ),
      ).toBe(true);

      // Click combined button "PDF 第 4 页（书页 002）" -> physical page 4; sidebar stays right-docked.
      await run(
        `one('aside [data-dialogue-host="sidebar"] button[data-page-jump="4"]').click()`,
      );
      await wait(
        '(one(\'form[title*="物理页"]\')?.getAttribute("title") || "").includes("物理页 4 / 5")',
      );
      expect(
        await run<boolean>(
          `return !!one('aside[data-reader-sidebar-layout="right-docked"]')`,
        ),
      ).toBe(true);

      // 2. Narrow bottom drawer (640x800): clicking an inline jump button jumps and closes the drawer.
      await browser.setViewport(640, 800);
      await wait(
        '!!one(\'aside[data-reader-sidebar-layout="bottom-drawer"]\')',
      );
      await run(
        `one('aside [data-dialogue-host="sidebar"] button[data-page-jump="4"]').click()`,
      );
      await wait(
        '(one(\'form[title*="物理页"]\')?.getAttribute("title") || "").includes("物理页 4 / 5") && one(\'aside[aria-label="阅读侧栏"]\')?.dataset.state === "closed"',
      );
      expect(
        await run<boolean>(
          `return one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open'`,
        ),
      ).toBe(false);

      // 3. ReviewPage (outside reader): inline jump navigates to the reader route and loads that page.
      await browser.setViewport(1280, 800);
      await run(`location.hash = '#/review'`);
      await wait('!!one(\'main button[data-page-jump="5"]\')', 30000);

      // CitationBlock "定位原文" still present.
      expect(
        await run<boolean>(
          `return all('main button').some((el) => el.textContent?.includes('定位原文'))`,
        ),
      ).toBe(true);

      // Click printed-only "书页 003" in ReviewSessionFlow -> loads reader at page 5.
      await run(`one('main button[data-page-jump="5"]').click()`);
      expect(await run<string>('return location.hash')).toBe(
        '#/books/book-a/read?page=5',
      );
      await wait(
        '(one(\'form[title*="物理页"]\')?.getAttribute("title") || "").includes("物理页 5 / 5")',
        30000,
      );

      // Return to ReviewPage and click combined "PDF 第 4 页（书页 002）" -> reader at page 4.
      await run(`location.hash = '#/review'`);
      await wait('!!one(\'main button[data-page-jump="4"]\')', 30000);
      await run(`one('main button[data-page-jump="4"]').click()`);
      expect(await run<string>('return location.hash')).toBe(
        '#/books/book-a/read?page=4',
      );
      await wait(
        '(one(\'form[title*="物理页"]\')?.getAttribute("title") || "").includes("物理页 4 / 5")',
        30000,
      );

      // 4. Global Dialogue Drawer outside reader (from ReviewPage).
      await run(`location.hash = '#/review'`);
      await wait('!!one(\'button[aria-label="自由对话"]\')', 30000);
      await run(`one('button[aria-label="自由对话"]').click()`);
      await wait(
        '!!one(\'[data-dialogue-drawer="true"] select[aria-label="切换会话"] option[value="t-global-unbound"]\')',
        30000,
      );
      await run(`
        const select = one('[data-dialogue-drawer="true"] select[aria-label="切换会话"]');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 't-global-unbound');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      `);
      await wait(
        '!!one(\'[data-dialogue-drawer="true"]\') && one(\'[data-dialogue-drawer="true"]\').textContent.includes("不应渲染跳转按钮")',
      );
      expect(
        await run<number>(
          `return all('[data-dialogue-drawer="true"] button[data-page-jump]').length`,
        ),
      ).toBe(0);

      // Close and open the book-bound global dialogue thread -> Jump Card and inline buttons both render;
      // clicking an inline button closes the drawer and navigates to the reader page.
      await run(
        `one('[data-dialogue-drawer="true"] button[aria-label="关闭对话"]').click()`,
      );
      await wait('!one(\'[data-dialogue-drawer="true"]\')');
      await run(`one('button[aria-label="自由对话"]').click()`);
      await wait(
        '!!one(\'[data-dialogue-drawer="true"] select[aria-label="切换会话"] option[value="t-book-a"]\')',
        30000,
      );
      await run(`
        const select = one('[data-dialogue-drawer="true"] select[aria-label="切换会话"]');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 't-book-a');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      `);
      await wait(
        '!!one(\'[data-dialogue-drawer="true"] button[data-page-jump="4"]\')',
        30000,
      );
      expect(
        await run<boolean>(
          `return !!one('[data-dialogue-drawer="true"] a[href="#/books/book-a/read?page=3"]')`,
        ),
      ).toBe(true);
      await run(
        `one('[data-dialogue-drawer="true"] button[data-page-jump="4"]').click()`,
      );
      await wait('!one(\'[data-dialogue-drawer="true"]\')');
      expect(await run<string>('return location.hash')).toBe(
        '#/books/book-a/read?page=4',
      );
      await wait(
        '(one(\'form[title*="物理页"]\')?.getAttribute("title") || "").includes("物理页 4 / 5")',
        30000,
      );
    } finally {
      await browser?.close();
      await vite?.close();
      await server?.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  120000,
);
