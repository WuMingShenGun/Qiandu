import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ViteDevServer } from 'vite';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import {
  buildBookReadHashUrl,
  createManualClock,
  type BookNotesListResponse,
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
const PAGE_SPECS = Array.from({ length: 15 }, (_, index) => ({
  physicalPage: index + 1,
  printedPage: String(index + 1),
  text:
    index === 9
      ? 'This chapter ends in the middle of a sentence that continues'
      : index === 10
        ? 'on the next page, where we finally discover the missing words.'
        : 'A separate passage on sheet ' + (index + 1) + '.',
}));
const targetHashUrl = buildBookReadHashUrl(BOOK_ID, 11, undefined, {
  startOffset: 40,
  endOffset: 47,
  layerType: 'native',
});
const pdfBytes = buildValidPdfFixture({
  pages: PAGE_SPECS.map((spec) => ({ lines: [{ text: spec.text, y: 670 }] })),
  outlines: [{ title: 'Chapter One', pageNumber: 1 }],
});

function seedReflow(db: DatabaseSync, dataDir: string, pdf: Uint8Array) {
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
    'hash-reflow-reader',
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
     ) VALUES (?, ?, 0, ?, 1, 1, 15, ?, ?, 'outline', 1, ?, 'content', 'rule', 1, 0, 1, 15)`,
  ).run(CHAPTER_ID, BOOK_ID, 'Chapter One', 'i', '003', NOW);

  db.prepare(
    `INSERT INTO reading_progress (
       book_id, current_physical_page, current_chapter_id, current_unit_id,
       last_stage, scroll_ratio, zoom, chapter_states_json, updated_at
     ) VALUES (?, 1, ?, NULL, 'reading', 0, 1, '{}', ?)`,
  ).run(BOOK_ID, CHAPTER_ID, NOW);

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
      physicalPage: 11,
      printedPage: '11',
      noteId: null,
      excerpt: 'the missing words.',
      targetHashUrl,
    },
  ];
  insertChatMessage.run(
    'm-ai',
    't-book-a',
    'assistant',
    '请查看第 11 页。',
    JSON.stringify(jumpCards),
    '2026-12-20T00:00:04.000Z',
  );
}
it.skipIf(!hasBrowser())(
  'follows a JumpCard into a swallowed page and preserves both quote anchors on canvas',
  async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'reflow-reader-e2e-'));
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
      seedReflow(database.db, dataDir, pdfBytes);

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
      await run(`one('[aria-label="重排文本"]').click()`);
      await wait(`!!one('[data-page-start]')`);
      await run(
        `one('header.qiandu-zen-hud [aria-label="展开阅读侧栏"]').click()`,
      );
      await wait(`!!one('button[data-sidebar-tab="dialogue"]')`);
      await run(`one('button[data-sidebar-tab="dialogue"]').click()`);
      await wait(
        '!!one(\'aside select[aria-label="切换会话"] option[value="t-book-a"]\')',
      );
      await run(`
        const select = one('aside select[aria-label="切换会话"]');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 't-book-a');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      `);
      await wait(`!!one('aside a[href*="startOffset=40"]')`);
      await run(`one('aside a[href*="startOffset=40"]').click()`);
      await wait(
        `!!one('[data-source-pulse][data-physical-page="11"][data-raw-offset="40"]')`,
      );
      expect(
        await run(
          `return performance.getEntriesByType('resource').some(e=>e.name.endsWith('/page-blocks?from=10&to=14'))`,
        ),
      ).toBe(true);
      expect(
        await run(
          `return one('[data-page-start="11"]').closest('[data-reflow-owner]').dataset.reflowOwner`,
        ),
      ).toBe('10');
      await run(`const first=one('[data-reflow-piece][data-physical-page="10"]');
const last=one('[data-reflow-piece][data-physical-page="11"]');
const range=document.createRange();range.setStart(first.firstChild,first.textContent.length-9);range.setEnd(last.firstChild,16);
const sel=getSelection();sel.removeAllRanges();sel.addRange(range);
last.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));`);
      await wait(`!!one('[data-toolbar-action="highlight"]')`);
      await run(`one('[data-toolbar-action="highlight"]').click()`);
      await wait(
        `all('[data-reflow-piece][data-highlight-note-id]').length===2`,
      );
      const response = await fetch(url + '/v1/books/' + BOOK_ID + '/notes');
      const { notes } = (await response.json()) as BookNotesListResponse;
      expect(notes).toHaveLength(2);
      for (const [physicalPage, quote] of [
        [10, 'continues'],
        [11, 'on the next page'],
      ] as const) {
        expect(notes).toContainEqual(
          expect.objectContaining({
            anchorStatus: 'anchored',
            anchor: expect.objectContaining({
              kind: 'quote',
              physicalPage,
              quote,
            }),
          }),
        );
      }
      await run(`one('[aria-label="原版页"]').click()`);
      for (const page of [10, 11])
        await wait(
          `!!one('article[data-physical-page="${page}"] [data-highlight-note-id]')`,
        );
      await wait(`!!one('form[title*="物理页 11 / 15"]')`);
    } finally {
      await browser?.close();
      await vite?.close();
      await server?.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  120000,
);
