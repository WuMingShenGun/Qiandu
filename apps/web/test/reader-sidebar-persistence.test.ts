import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ViteDevServer } from 'vite';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { MODEL_API_ROUTES, createManualClock } from '@qiandu/shared';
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
}

function seedCompanionThread(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
  title: string,
) {
  db.prepare(
    `INSERT INTO companion_threads (
       id, book_id, title, cursor_chapter_id, cursor_phase,
       track_mode, intensity, created_at, updated_at
     ) VALUES ('ct-persist', ?, ?, ?, 'chapter_opening', 'read_guided', 'standard', ?, ?)`,
  ).run(bookId, title, chapterId, NOW, NOW);
  db.prepare(
    `INSERT INTO companion_messages (
       id, thread_id, seq, role, kind, content, created_at
     ) VALUES ('cm-persist-1', 'ct-persist', 1, 'assistant', 'opening', ?, ?)`,
  ).run('本章开场：一起梳理核心问题。', NOW);
}

it.skipIf(!hasBrowser())(
  'persists reader sidebar width globally, top-level tab per book, server-backed companion thread state, and mobile drawer height',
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
      seedCompanionThread(database.db, BOOK_A, CHAPTER_A, '我的伴读主线');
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

      // 1. Desktop width resize persists across close/reopen, reload, and books.
      await openReader(BOOK_A);
      await openSidebar();
      await wait(
        `one('[data-companion-thread-title]')?.innerText === '我的伴读主线'`,
      );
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

      // 2. Companion thread messages are restored from the server on reload with no legacy form UI.
      await openReader(BOOK_A, true);
      await openSidebar();
      await wait(
        `one('[data-companion-thread-title]')?.innerText === '我的伴读主线' && one('[data-companion-message-kind="opening"]')?.innerText.includes('本章开场：一起梳理核心问题。')`,
      );
      expect(
        await run<boolean>(
          `return !one('[data-cluster-tab]') && !one('nav[aria-label="本章伴读阶段"]') && !one('[data-companion-mode-switch]')`,
        ),
      ).toBe(true);
      expect(
        await run<string>(
          `return one('aside[aria-label="阅读侧栏"]').style.width`,
        ),
      ).toBe('424px');

      // 3. Top-level tab persistence per book: switch Book A to 对话; Book B keeps global width and defaults to 伴读.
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
      expect(
        await run<string>(
          `return localStorage.getItem('qiandu:reader-sidebar-tab:v1:${BOOK_A}')`,
        ),
      ).toBe('dialogue');

      await openReader(BOOK_B, true);
      await openSidebar();
      await wait(
        `one('[data-sidebar-tab="companion"]').getAttribute('aria-pressed') === 'true' && !!one('[data-companion-create-thread]')`,
      );
      expect(
        await run<string>(
          `return one('aside[aria-label="阅读侧栏"]').style.width`,
        ),
      ).toBe('424px');

      // 4. Mobile bottom drawer height persists globally across close/reopen and reload.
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
      await openReader(BOOK_B, true);
      await openSidebar();
      await wait(
        `one('aside[aria-label="阅读侧栏"]').getBoundingClientRect().height === 720`,
      );
      await browser.setViewport(1280, 800);
      await wait(
        `one('aside[aria-label="阅读侧栏"]')?.dataset.readerSidebarLayout === 'right-docked'`,
      );

      // 5. Book A keeps its persisted dialogue tab across reopen; switching back restores the server-persisted companion thread.
      await openReader(BOOK_A, true);
      await openSidebar();
      await wait(
        `one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true'`,
      );
      await run(`one('[data-sidebar-tab="companion"]').click()`);
      await wait(
        `one('[data-sidebar-tab="companion"]').getAttribute('aria-pressed') === 'true' && one('[data-companion-thread-title]')?.innerText === '我的伴读主线' && one('[data-companion-message-kind="opening"]')?.innerText.includes('本章开场：一起梳理核心问题。')`,
      );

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
