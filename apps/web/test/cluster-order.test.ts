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
  type BookGraphResponse,
  type ChapterCheckpointsResponse,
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

const BOOK_ID = 'book-order';
const CHAPTER_ID = 'ch-order';
const NOW = '2026-12-23T00:00:00.000Z';
const PAGE_SPECS = [
  { physicalPage: 1, printedPage: '1', text: 'Opening chapter overview page.' },
  {
    physicalPage: 2,
    printedPage: '2',
    text: 'Early cluster claim on page two.',
  },
  {
    physicalPage: 3,
    printedPage: '3',
    text: 'Middle cluster claim on page three.',
  },
  {
    physicalPage: 4,
    printedPage: '4',
    text: 'Late cluster claim on page four.',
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

function seedInvertedClusters(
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
    'hash-cluster-order',
    '论点顺序测试书',
    'order.pdf',
    pdf.byteLength,
    `books/${BOOK_ID}/original.pdf`,
    'cognitive',
    'undecided',
    1,
    '验证论点顺序',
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
     ) VALUES (?, ?, 0, 'Chapter One', 1, 1, 4, '1', '4', 'outline', 1, ?, 'content', 'rule', 1, 0, 1, 4)`,
  ).run(CHAPTER_ID, BOOK_ID, NOW);

  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id, book_id, prep_mode, status, prepared_at, updated_at)
     VALUES (?, ?, 'full', 'ready', ?, ?)`,
  ).run(CHAPTER_ID, BOOK_ID, NOW, NOW);

  db.prepare(
    `INSERT INTO reading_progress (
       book_id, current_physical_page, current_chapter_id, current_unit_id,
       last_stage, scroll_ratio, zoom, chapter_states_json, updated_at
     ) VALUES (?, 1, ?, NULL, 'reading', 0, 1, '{}', ?)`,
  ).run(BOOK_ID, CHAPTER_ID, NOW);

  // Deliberately insert clusters with inverted cluster_seq and no reading_units.
  const entries = [
    { id: 'c_p4', seq: 0, page: 4, stem: 'Late question on page four?' },
    { id: 'c_p3', seq: 1, page: 3, stem: 'Middle question on page three?' },
    { id: 'c_p2', seq: 2, page: 2, stem: 'Early question on page two?' },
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
    ).run(objId, BOOK_ID, CHAPTER_ID, entry.seq, entry.stem, anchors, NOW, NOW);
    db.prepare(
      `INSERT INTO argument_clusters (
         id, book_id, chapter_id, cluster_seq, claim, anchors_json,
         unit_ids_json, child_object_ids_json, child_snapshots_json,
         importance, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, '[]', 4, ?, ?)`,
    ).run(
      entry.id,
      BOOK_ID,
      CHAPTER_ID,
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
      BOOK_ID,
      CHAPTER_ID,
      entry.id,
      entry.stem,
      JSON.stringify([{ objectId: objId, text: 'point' }]),
      JSON.stringify([objId]),
      anchors,
      NOW,
    );
  }
}

it.skipIf(!hasBrowser())(
  'orders sidebar cluster tabs 1..N and jumps to strictly increasing physical pages for a legacy book with inverted cluster_seq',
  async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'cluster-order-e2e-'));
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
        clock: createManualClock('2026-12-23T08:00:00.000Z'),
        appVersion: 'test',
        purgeSweepIntervalMs: 0,
        acp: { idleSweepIntervalMs: 0 },
      });
      const { url } = await server.start();
      const database = server.getDatabase();
      if (!database) throw new Error('Expected loopback database');
      seedInvertedClusters(database.db, dataDir, pdfBytes);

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
        id: 'prov-order',
        displayName: 'Order Test Provider',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9/v1',
      });
      await postJson(MODEL_API_ROUTES.models, {
        providerId: 'prov-order',
        modelId: 'order-test-model',
        displayName: 'Order Test Model',
        tier: 'standard',
        contextWindow: 128_000,
        maxOutput: 8_192,
        inputModalities: ['text'],
      });

      const checkpointsRes = await fetch(
        `${url}/v1/books/${BOOK_ID}/chapters/${CHAPTER_ID}/checkpoints`,
      );
      expect(checkpointsRes.status).toBe(200);
      const checkpoints =
        (await checkpointsRes.json()) as ChapterCheckpointsResponse;
      expect(
        checkpoints.checkpoints.map((item) => item.startAnchor?.physicalPage),
      ).toEqual([2, 3, 4]);

      const graphRes = await fetch(`${url}/v1/books/${BOOK_ID}/graph`);
      expect(graphRes.status).toBe(200);
      const graph = (await graphRes.json()) as BookGraphResponse;
      expect(graph.clusters.map((item) => item.id)).toEqual([
        'c_p2',
        'c_p3',
        'c_p4',
      ]);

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

      await browser.navigate(`${baseUrl}#/books/${BOOK_ID}/read`);
      await wait(
        `!!one('article[data-physical-page="1"] .qiandu-pdf-stage canvas') && !!one('form[title*="物理页"]')`,
        30000,
      );
      await run(
        `one('header.qiandu-zen-hud [aria-label="展开阅读侧栏"]').click()`,
      );
      await wait(`!!one('[data-cluster-tab="1"]')`);
      const tabLabels = await run<string[]>(
        `return all('[data-cluster-tab]').map((el) => el.getAttribute('data-cluster-tab'))`,
      );
      expect(tabLabels).toEqual(['1', '2', '3']);
      const visibleTexts = await run<string[]>(
        `return all('[data-cluster-tab]').map((el) => el.textContent.trim())`,
      );
      expect(visibleTexts).toEqual(['论点 1待办', '论点 2待办', '论点 3待办']);

      const landedPages: number[] = [];
      for (const [index, expectedPage] of [2, 3, 4].entries()) {
        const number = index + 1;
        await run(`one('[data-cluster-tab="${number}"]').click()`);
        await wait(
          `!!one('section[aria-label="论点 ${number} · 回顾"] [data-checkpoint-start-jump]')`,
        );
        await run(
          `one('section[aria-label="论点 ${number} · 回顾"] [data-checkpoint-start-jump]').click()`,
        );
        await wait(`one('form[title*="物理页 ${expectedPage} /"]') !== null`);
        const title = await run<string>(
          `return one('form[title*="物理页"]').getAttribute('title')`,
        );
        const match = /物理页\s+(\d+)\s*\//.exec(title);
        expect(match, `Unexpected page title: ${title}`).toBeTruthy();
        landedPages.push(Number(match![1]));
      }
      expect(landedPages).toEqual([2, 3, 4]);
      expect(landedPages[0]! < landedPages[1]!).toBe(true);
      expect(landedPages[1]! < landedPages[2]!).toBe(true);
      browser.assertZeroErrors('cluster order jump monotonicity');
    } finally {
      await browser?.close();
      await vite?.close();
      await server?.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  90000,
);
