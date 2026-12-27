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
  type PendingCheckpointVerdict,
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

const BOOK_A = 'book-persist-a';
const BOOK_B = 'book-persist-b';
const CHAPTER_A = 'ch-persist-a';
const CHAPTER_B = 'ch-persist-b';
const NOW = '2026-12-25T00:00:00.000Z';

const PAGE_SPECS = [
  { physicalPage: 1, printedPage: '1', text: 'Opening chapter overview page.' },
  {
    physicalPage: 2,
    printedPage: '2',
    text: 'First cluster claim on page two.',
  },
  {
    physicalPage: 3,
    printedPage: '3',
    text: 'Second cluster claim on page three.',
  },
  {
    physicalPage: 4,
    printedPage: '4',
    text: 'Third cluster claim on page four.',
  },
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

function seedBook(
  db: DatabaseSync,
  dataDir: string,
  pdf: Uint8Array,
  bookId: string,
  chapterId: string,
  title: string,
) {
  const bookDir = resolve(dataDir, 'books', bookId);
  mkdirSync(bookDir, { recursive: true });
  writeFileSync(resolve(bookDir, 'original.pdf'), pdf);

  db.prepare(
    `INSERT INTO books (
       id, file_hash, title, original_filename, file_size_bytes,
       original_pdf_path, reading_mode, sub_genre, allow_outbound_content,
       reading_goal, page_count, import_status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    bookId,
    `hash-${bookId}`,
    title,
    `${bookId}.pdf`,
    pdf.byteLength,
    `books/${bookId}/original.pdf`,
    'cognitive',
    'undecided',
    1,
    '验证侧栏记忆',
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
      bookId,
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
     ) VALUES (?, ?, 0, 'Chapter One', 1, 1, 4, '1', '4', 'outline', 1, ?, 'content', 'rule', 1, 0, 1, 4)`,
  ).run(chapterId, bookId, NOW);

  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id, book_id, prep_mode, status, prepared_at, updated_at)
     VALUES (?, ?, 'full', 'ready', ?, ?)`,
  ).run(chapterId, bookId, NOW, NOW);

  db.prepare(
    `INSERT INTO reading_progress (
       book_id, current_physical_page, current_chapter_id, current_unit_id,
       last_stage, scroll_ratio, zoom, chapter_states_json, updated_at
     ) VALUES (?, 1, ?, NULL, 'reading', 0, 1, '{}', ?)`,
  ).run(bookId, chapterId, NOW);

  const entries = [
    { id: `${bookId}_c1`, seq: 0, page: 2, stem: 'Cluster one question?' },
    { id: `${bookId}_c2`, seq: 1, page: 3, stem: 'Cluster two question?' },
    { id: `${bookId}_c3`, seq: 2, page: 4, stem: 'Cluster three question?' },
  ] as const;

  for (const entry of entries) {
    const objId = `obj_${entry.id}`;
    const anchors = JSON.stringify([quoteAnchorFor(entry.page)]);
    db.prepare(
      `INSERT INTO knowledge_objects (
         id, book_id, chapter_id, chapter_seq, object_type, statement,
         anchors_json, status, importance, is_orphaned, state_version,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'claim', ?, ?, 'candidate', 4, 0, 1, ?, ?)`,
    ).run(objId, bookId, chapterId, entry.seq, entry.stem, anchors, NOW, NOW);
    db.prepare(
      `INSERT INTO argument_clusters (
         id, book_id, chapter_id, cluster_seq, claim, anchors_json,
         unit_ids_json, child_object_ids_json, child_snapshots_json,
         importance, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, '[]', 4, ?, ?)`,
    ).run(
      entry.id,
      bookId,
      chapterId,
      entry.seq,
      `Claim ${entry.id}`,
      anchors,
      JSON.stringify([objId]),
      NOW,
      NOW,
    );
    db.prepare(
      `INSERT INTO questions (
         id, book_id, chapter_id, cluster_id, question_type, stem,
         answer_points_json, coverage_object_ids_json, evidence_anchors_json,
         question_version, qc_status, qc_reason, used_count, created_at
       ) VALUES (?, ?, ?, ?, 'cluster_checkpoint', ?, ?, ?, ?, 1, 'passed', NULL, 0, ?)`,
    ).run(
      `q_${entry.id}`,
      bookId,
      chapterId,
      entry.id,
      entry.stem,
      JSON.stringify([{ objectId: objId, text: 'point' }]),
      JSON.stringify([objId]),
      anchors,
      NOW,
    );
  }
}

function seedPendingVerdict(db: DatabaseSync) {
  const clusterId = `${BOOK_A}_c1`;
  const questionId = `q_${clusterId}`;
  const objId = `obj_${clusterId}`;
  const eventId = 'ev-unseen-verdict-1';
  const verdict: PendingCheckpointVerdict = {
    eventId,
    modelUsed: 'persist-test-model',
    providerName: 'Persist Test Provider',
    reasoningLevel: null,
    wholeSuggestedRating: 'good',
    overallFeedback: '答到了核心观点。',
    pointJudgments: [
      {
        objectId: objId,
        statement: 'Cluster one question?',
        verdict: 'hit',
        suggestedRating: 'good',
        feedback: '准确命中。',
        verbatimCopyDetected: false,
        evidenceAnchors: [quoteAnchorFor(2)],
        evidenceSource: 'prepared',
      },
    ],
    previewDueByObjectId: { [objId]: '2026-12-26T00:00:00.000Z' },
  };
  db.prepare(
    `INSERT INTO learning_events (
       id, session_id, book_id, chapter_id, cluster_id, object_ids_json,
       event_type, trigger_reason, question_id, question_snapshot_json,
       question_version, answer_text, answer_mode, hint_level, hint_trace_json,
       point_judgments_json, explicit_exclusions_json, model_suggested_rating,
       final_rating, rating_source, scheduler_before_json, scheduler_after_json,
       state_write, pending_draft_json, confirmed_at, request_id, payload_hash,
       started_at, submitted_at, elapsed_ms, local_day, tz_offset,
       supersedes, superseded_by, merge_reason, created_at
     ) VALUES (
       ?, NULL, ?, ?, ?, ?,
       'checkpoint', 'cluster_end', ?, '{}',
       1, '我的回答', 'free_text', 'none', '[]',
       ?, '[]', 'good',
       NULL, NULL, NULL, NULL,
       0, ?, NULL, 'req-unseen-1', 'hash-unseen-1',
       ?, ?, 1200, '2026-12-25', 480,
       NULL, NULL, NULL, ?
     )`,
  ).run(
    eventId,
    BOOK_A,
    CHAPTER_A,
    clusterId,
    JSON.stringify([objId]),
    questionId,
    JSON.stringify(verdict.pointJudgments),
    JSON.stringify(verdict),
    NOW,
    NOW,
    NOW,
  );
}

it.skipIf(!hasBrowser())(
  'persists reader sidebar width globally, top-level tab per book, companion sub-view per chapter, and prioritizes unseen pending verdicts',
  async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'sidebar-persist-e2e-'));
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
        clock: createManualClock('2026-12-25T08:00:00.000Z'),
        appVersion: 'test',
        purgeSweepIntervalMs: 0,
        acp: { idleSweepIntervalMs: 0 },
      });
      const { url } = await server.start();
      const database = server.getDatabase();
      if (!database) throw new Error('Expected loopback database');
      seedBook(
        database.db,
        dataDir,
        pdfBytes,
        BOOK_A,
        CHAPTER_A,
        '侧栏记忆测试书 A',
      );
      seedBook(
        database.db,
        dataDir,
        pdfBytes,
        BOOK_B,
        CHAPTER_B,
        '侧栏记忆测试书 B',
      );

      const postJson = async (path: string, body: unknown) => {
        const response = await fetch(`${url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(response.status).toBeGreaterThanOrEqual(200);
        expect(response.status).toBeLessThan(300);
      };
      await postJson(MODEL_API_ROUTES.providers, {
        id: 'prov-persist',
        displayName: 'Persist Test Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9/v1',
      });
      await postJson(MODEL_API_ROUTES.models, {
        providerId: 'prov-persist',
        modelId: 'persist-test-model',
        displayName: 'Persist Test Model',
        tier: 'standard',
        contextWindow: 128_000,
        maxOutput: 8_192,
        inputModalities: ['text'],
      });

      vite = await createServer({
        root: resolve(import.meta.dirname, '..'),
        cacheDir: resolve(dataDir, 'vite'),
        server: {
          host: '127.0.0.1',
          port: 0,
          hmr: false,
          watch: null,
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
      const openReader = async (bookId: string, reload = false) => {
        if (reload) {
          await browser!.navigate('about:blank');
        }
        await browser!.navigate(`${baseUrl}#/books/${bookId}/read`);
        await wait(
          `!!one('article[data-physical-page="1"] .qiandu-pdf-stage canvas') && !!one('header.qiandu-zen-hud [aria-label="展开阅读侧栏"], header.qiandu-zen-hud [aria-label="收起阅读侧栏"]')`,
          30000,
        );
      };
      const openSidebar = async () => {
        await run(
          `const btn = one('header.qiandu-zen-hud [aria-label="展开阅读侧栏"]'); if (btn) btn.click();`,
        );
        await wait(
          `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open'`,
        );
      };
      const closeSidebar = async () => {
        await run(
          `one('aside[aria-label="阅读侧栏"] [aria-label="关闭阅读侧栏"]').click()`,
        );
        await wait(
          `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'closed' && one('aside[aria-label="阅读侧栏"]')?.inert === true`,
        );
      };

      // 1. Desktop width resize via pointer drag persists across close/reopen, reload, and books.
      await openReader(BOOK_A);
      await openSidebar();
      await wait(`!!one('[data-cluster-tab="2"]')`);
      const initialWidth = await run<string>(
        `return one('aside[aria-label="阅读侧栏"]').style.width`,
      );
      expect(initialWidth).toBe('344px');

      await run(`
        const sep = one('aside[aria-label="阅读侧栏"] [role="separator"]');
        const rect = sep.getBoundingClientRect();
        const startX = rect.left + rect.width / 2;
        const startY = rect.top + rect.height / 2;
        sep.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: startX, clientY: startY, bubbles: true }));
        sep.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: startX - 80, clientY: startY, bubbles: true }));
        sep.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: startX - 80, clientY: startY, bubbles: true }));
      `);
      await wait(`one('aside[aria-label="阅读侧栏"]').style.width === '424px'`);

      await closeSidebar();
      await openSidebar();
      expect(
        await run<string>(
          `return one('aside[aria-label="阅读侧栏"]').style.width`,
        ),
      ).toBe('424px');

      // 2. Companion sub-view: select 论点 2, close/reopen and reload restore 论点 2.
      await run(`one('[data-cluster-tab="2"]').click()`);
      await wait(
        `one('[data-cluster-tab="2"]').getAttribute('aria-pressed') === 'true'`,
      );
      await closeSidebar();
      await openSidebar();
      await wait(
        `one('[data-cluster-tab="2"]').getAttribute('aria-pressed') === 'true'`,
      );

      await openReader(BOOK_A, true);
      await openSidebar();
      await wait(
        `one('[data-cluster-tab="2"]').getAttribute('aria-pressed') === 'true'`,
      );
      expect(
        await run<string>(
          `return one('aside[aria-label="阅读侧栏"]').style.width`,
        ),
      ).toBe('424px');

      // 3. Companion sub-view: select 读后, close/reopen and reload restore 读后.
      await run(
        `all('nav[aria-label="本章伴读阶段"] button').find((el) => el.textContent.trim() === '读后').click()`,
      );
      await wait(
        `all('nav[aria-label="本章伴读阶段"] button').find((el) => el.textContent.trim() === '读后')?.getAttribute('aria-pressed') === 'true'`,
      );
      await closeSidebar();
      await openSidebar();
      await wait(
        `all('nav[aria-label="本章伴读阶段"] button').find((el) => el.textContent.trim() === '读后')?.getAttribute('aria-pressed') === 'true'`,
      );
      await openReader(BOOK_A, true);
      await openSidebar();
      await wait(
        `all('nav[aria-label="本章伴读阶段"] button').find((el) => el.textContent.trim() === '读后')?.getAttribute('aria-pressed') === 'true'`,
      );

      // 3b. Companion sub-view: select 读前, close/reopen and reload restore 读前.
      await run(
        `all('nav[aria-label="本章伴读阶段"] button').find((el) => el.textContent.trim() === '读前').click()`,
      );
      await wait(
        `all('nav[aria-label="本章伴读阶段"] button').find((el) => el.textContent.trim() === '读前')?.getAttribute('aria-pressed') === 'true'`,
      );
      await closeSidebar();
      await openSidebar();
      await wait(
        `all('nav[aria-label="本章伴读阶段"] button').find((el) => el.textContent.trim() === '读前')?.getAttribute('aria-pressed') === 'true'`,
      );

      // 4. Top-level tab persistence per book: switch Book A to 对话, verify Book B keeps global width and defaults to 伴读.
      await run(`one('[data-sidebar-tab="dialogue"]').click()`);
      await wait(
        `one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true'`,
      );
      await closeSidebar();
      await openSidebar();
      await wait(
        `one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true'`,
      );
      await openReader(BOOK_A, true);
      await openSidebar();
      await wait(
        `one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true'`,
      );

      // 4b. Explicit outer cluster bracket click on page 4 overrides persisted 对话 + 读前 and updates localStorage.
      await closeSidebar();
      await run(`
        const input = one('form[title*="物理页"] input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '4');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.closest('form').requestSubmit();
      `);
      await wait(`!!one('[data-cluster-bracket="q_${BOOK_A}_c3"]')`);
      await run(`one('[data-cluster-bracket="q_${BOOK_A}_c3"]').click()`);
      await wait(
        `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open' && one('[data-sidebar-tab="companion"]')?.getAttribute('aria-pressed') === 'true' && one('[data-cluster-tab="3"]')?.getAttribute('aria-pressed') === 'true'`,
      );
      expect(
        await run<string>(
          `return localStorage.getItem('qiandu:reader-sidebar-tab:v1:${BOOK_A}')`,
        ),
      ).toBe('companion');
      expect(
        await run<string>(
          `return localStorage.getItem('qiandu:reader-companion-view:v1:${BOOK_A}:${CHAPTER_A}')`,
        ),
      ).toBe(`cluster:q_${BOOK_A}_c3`);

      // Switch Book A back to 对话 + 读后 before checking Book B and unseen verdict precedence.
      await run(
        `all('nav[aria-label="本章伴读阶段"] button').find((el) => el.textContent.trim() === '读后').click()`,
      );
      await wait(
        `all('nav[aria-label="本章伴读阶段"] button').find((el) => el.textContent.trim() === '读后')?.getAttribute('aria-pressed') === 'true'`,
      );
      await run(`one('[data-sidebar-tab="dialogue"]').click()`);
      await wait(
        `one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true'`,
      );

      await openReader(BOOK_B, true);
      await openSidebar();
      await wait(
        `one('[data-sidebar-tab="companion"]').getAttribute('aria-pressed') === 'true'`,
      );
      expect(
        await run<string>(
          `return one('aside[aria-label="阅读侧栏"]').style.width`,
        ),
      ).toBe('424px');

      // 4c. Mobile bottom drawer height persists globally across close/reopen and reload.
      await browser.setViewport(480, 800);
      await wait(
        `one('aside[aria-label="阅读侧栏"]')?.dataset.readerSidebarLayout === 'bottom-drawer'`,
      );
      await run(
        `one('aside[aria-label="阅读侧栏"] [role="separator"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))`,
      );
      await wait(
        `one('aside[aria-label="阅读侧栏"]').getBoundingClientRect().height === 720`,
      );
      await closeSidebar();
      await openSidebar();
      await wait(
        `one('aside[aria-label="阅读侧栏"]').getBoundingClientRect().height === 720`,
      );
      await openReader(BOOK_A, true);
      await openSidebar();
      await wait(
        `one('aside[aria-label="阅读侧栏"]').getBoundingClientRect().height === 720`,
      );
      await browser.setViewport(1280, 800);
      await wait(
        `one('aside[aria-label="阅读侧栏"]')?.dataset.readerSidebarLayout === 'right-docked'`,
      );

      // 5. Unseen pending verdict overrides persisted 对话 tab + 读后 sub-view on Book A reload.
      seedPendingVerdict(database.db);
      await openReader(BOOK_A, true);
      await wait(
        `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open' && one('[data-sidebar-tab="companion"]')?.getAttribute('aria-pressed') === 'true' && one('[data-cluster-tab="1"]')?.getAttribute('aria-pressed') === 'true'`,
      );
      expect(
        await run<string>(
          `return one('aside[aria-label="阅读侧栏"]').innerText`,
        ),
      ).toContain('答到了核心观点');
      expect(
        await run<string>(
          `return localStorage.getItem('qiandu:reader-companion-view:v1:${BOOK_A}:${CHAPTER_A}')`,
        ),
      ).toBe(`cluster:q_${BOOK_A}_c1`);
      expect(
        await run<string>(
          `return localStorage.getItem('qiandu:reader-sidebar-tab:v1:${BOOK_A}')`,
        ),
      ).toBe('companion');

      browser.assertZeroErrors('reader sidebar persistence');
    } finally {
      await browser?.close();
      await vite?.close();
      await server?.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  90000,
);
