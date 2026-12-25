import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import {
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { expect, it, onTestFinished } from 'vitest';
import { buildValidPdfFixture } from '../../server/test/pdf-fixture.ts';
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

const pageTexts = [
  'Recall page one retrieval practice.',
  'Recall page two retrieval practice.',
  'Recall page three correction feedback.',
];
const pdf = buildValidPdfFixture({
  pages: pageTexts.map((text) => ({ lines: [{ text, y: 670 }] })),
  outlines: [{ title: 'Chapter 1', pageNumber: 1 }],
});

const VIEWPORTS = [
  { width: 1024, height: 768 },
  { width: 1280, height: 800 },
] as const;
const SIDEBAR_WIDTH_SEQUENCE = [280, 344, 420, 480] as const;
const SIDEBAR_MAX_VIEWPORT_FRACTION = 0.42;

it.skipIf(!hasBrowser())(
  'docks the desktop reader workbench beside the sidebar at 1024x768 and 1280x800, preserves manual zoom and never auto-jumps on cluster selection',
  async () => {
    const cacheDir = mkdtempSync(resolve(tmpdir(), 'reader-layout-vite-'));
    onTestFinished(() => rmSync(cacheDir, { recursive: true, force: true }));
    const root = resolve(import.meta.dirname, '..');
    const require = createRequire(import.meta.url);
    const pdfjsRoot = dirname(require.resolve('pdfjs-dist/package.json'));
    const assetDirs = ['wasm', 'cmaps', 'standard_fonts', 'iccs'];
    const vite = await createServer({
      root,
      cacheDir,
      configFile: false,
      appType: 'custom',
      optimizeDeps: {
        include: [
          'react',
          'react-dom/client',
          'lucide-react',
          '@radix-ui/react-dialog',
        ],
      },
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [
        react(),
        tailwindcss(),
        {
          name: 'reader-layout-test',
          configureServer(instance) {
            instance.middlewares.use(
              '/__reader-layout-fixture.pdf',
              (_req, res) => {
                res.setHeader('content-type', 'application/pdf');
                res.end(pdf);
              },
            );
            instance.middlewares.use('/pdfjs', (req, res, next) => {
              const raw = (req.url ?? '/').split('?')[0] ?? '/';
              let decoded: string;
              try {
                decoded = decodeURIComponent(raw);
              } catch {
                res.statusCode = 400;
                res.end();
                return;
              }
              const stripped = decoded.replace(/^\/+/, '');
              const [subdir, ...rest] = stripped.split('/');
              if (!subdir || !assetDirs.includes(subdir) || !rest.length)
                return next();
              const baseDir = resolve(pdfjsRoot, subdir);
              const candidate = resolve(baseDir, ...rest);
              const rel = relative(baseDir, candidate);
              if (
                rel === '..' ||
                rel.startsWith('..' + sep) ||
                isAbsolute(rel) ||
                !existsSync(candidate)
              )
                return next();
              const ext = extname(candidate).toLowerCase();
              res.setHeader(
                'content-type',
                ext === '.wasm'
                  ? 'application/wasm'
                  : 'application/octet-stream',
              );
              res.end(require('node:fs').readFileSync(candidate));
            });
          },
        },
      ],
    });
    vite.middlewares.use((req, res, next) => {
      if ((req.url ?? '').split('?')[0] !== '/__layout-test') return next();
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(
        '<!doctype html><link rel="icon" href="data:,"><div id="root"></div><script type="module" src="/test/reader-layout-avoidance-fixture.tsx"></script>',
      );
    });
    let browser: CdpBrowser | undefined;
    try {
      await vite.listen();
      browser = await CdpBrowser.launch(VIEWPORTS[0]);
      const run = <Result = void>(expression: string) =>
        browser!.evaluate<Result>(
          `(async () => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; ${expression} })()`,
        );
      const wait = (predicate: string, timeout = 10000) =>
        browser!.waitFor(
          predicate,
          `(() => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; return ${predicate}; })()`,
          timeout,
          50,
        );
      const pause = (ms = 100) =>
        run(`return new Promise((resolve) => setTimeout(resolve, ${ms}))`);
      const measureLayout = () =>
        run<{
          innerWidth: number;
          aside: { left: number; right: number; width: number };
          workbench: {
            left: number;
            right: number;
            width: number;
            scrollWidth: number;
            clientWidth: number;
            scrollTop: number;
          };
          track: {
            left: number;
            right: number;
            top: number;
            bottom: number;
            width: number;
          };
          bracket: { left: number; right: number; top: number; bottom: number };
          stage: { left: number; right: number; width: number };
          hud: { right: number };
          hudButton: { right: number; width: number };
          overflowX: string;
          pageTitle: string;
          highlight: boolean;
        }>(`const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
          const aside = one('aside[aria-label="阅读侧栏"]');
          const pane = one('.qiandu-zen-workbench');
          const outer = one('article[data-physical-page="2"] [data-margin-track="outer"]');
          const bracket = one('article[data-physical-page="2"] [data-cluster-bracket]');
          const stage = one('article[data-physical-page="2"] .qiandu-pdf-stage');
          const hud = one('header.qiandu-zen-hud');
          const hudButton = one('header.qiandu-zen-hud [aria-label="收起阅读侧栏"]');
          return {
            innerWidth,
            aside: box(aside),
            workbench: { ...box(pane), scrollWidth: pane.scrollWidth, clientWidth: pane.clientWidth, scrollTop: pane.scrollTop },
            track: box(outer),
            bracket: box(bracket),
            stage: box(stage),
            hud: box(hud),
            hudButton: box(hudButton),
            overflowX: getComputedStyle(pane).overflowX,
            pageTitle: one('form[title*="物理页"]').getAttribute('title') || '',
            highlight: !!one('[data-reader-jump-highlight]'),
          }`);
      const expectDocked = (
        layout: Awaited<ReturnType<typeof measureLayout>>,
        expectedWidth: number,
      ) => {
        expect(layout.aside.width).toBeCloseTo(expectedWidth, 0);
        expect(layout.workbench.right).toBeLessThanOrEqual(
          layout.aside.left + 1,
        );
        expect(layout.workbench.left).toBeCloseTo(0, 0);
        expect(layout.workbench.width).toBeCloseTo(
          layout.innerWidth - layout.aside.width,
          0,
        );
        expect(
          layout.bracket.right,
          'cluster bracket stays left of sidebar',
        ).toBeLessThanOrEqual(layout.aside.left + 1);
        expect(
          layout.track.right,
          'outer track stays left of sidebar',
        ).toBeLessThanOrEqual(layout.aside.left + 1);
        expect(
          layout.hud.right,
          'HUD right edge stops at sidebar',
        ).toBeLessThanOrEqual(layout.aside.left + 1);
        expect(
          layout.hudButton.right,
          'HUD controls stay clear of sidebar',
        ).toBeLessThanOrEqual(layout.aside.left + 1);
        expect(layout.hudButton.width).toBeGreaterThan(10);
        expect(layout.stage.left).toBeGreaterThanOrEqual(
          layout.workbench.left - 0.5,
        );
        expect(layout.overflowX).toBe('auto');
        expect(layout.pageTitle).toContain('物理页 2');
        expect(layout.highlight).toBe(false);
      };

      for (const viewport of VIEWPORTS) {
        await browser.setViewport(viewport.width, viewport.height);
        await browser.navigate(
          `${vite.resolvedUrls!.local[0]!}__layout-test?viewport=${viewport.width}x${viewport.height}`,
        );
        await wait(
          `!!one('article[data-physical-page="2"] .qiandu-pdf-stage') && !!one('[data-cluster-bracket]')`,
        );
        await wait(`one('form[title*="物理页 2 /"]') !== null`);
        await wait(
          `typeof one('[aria-label="展开阅读侧栏"]')?.onclick === 'function' || !!one('[aria-label="展开阅读侧栏"]')`,
        );
        await run(`one('[aria-label="展开阅读侧栏"]').click()`);
        await wait(
          `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open' && !!one('[data-reader-sidebar-header]') && one('aside[aria-label="阅读侧栏"]').getAnimations().length === 0`,
        );
        await wait(`one('[data-cluster-tab="1"]') !== null`);
        await run(`one('[data-cluster-tab="1"]').click()`);
        await wait(
          `!!one('section[aria-label="簇 1 · 检查点"]') && !!one('article[data-physical-page="2"] [data-cluster-bracket]')`,
        );

        const maxRenderedSidebar =
          viewport.width * SIDEBAR_MAX_VIEWPORT_FRACTION;
        const renderedWidthFor = (targetWidth: number) =>
          Math.min(targetWidth, maxRenderedSidebar);
        const dragSidebar = async (targetWidth: number) => {
          const current = await run<{ left: number; state: number }>(
            `const asideEl = one('aside[aria-label="阅读侧栏"]'); const rect = asideEl.getBoundingClientRect(); const separator = asideEl.querySelector('[role="separator"]'); return { left: rect.left, state: Number(separator.getAttribute('aria-valuenow')) };`,
          );
          const target = Math.round(
            current.left - (targetWidth - current.state),
          );
          for (const [type, x, buttons] of [
            ['mousePressed', current.left, 1],
            ['mouseMoved', target, 1],
            ['mouseReleased', target, 0],
          ] as const) {
            await browser!.send('Input.dispatchMouseEvent', {
              type,
              x,
              y: 320,
              button: 'left',
              buttons,
              clickCount: 1,
            });
          }
          const expectedWidth = renderedWidthFor(targetWidth);
          await wait(
            `Math.abs(one('aside[aria-label="阅读侧栏"]').getBoundingClientRect().width - ${expectedWidth}) < 2`,
          );
          await pause(120);
          return expectedWidth;
        };

        const layouts: Array<Awaited<ReturnType<typeof measureLayout>>> = [];
        for (const width of SIDEBAR_WIDTH_SEQUENCE) {
          const expectedWidth = await dragSidebar(width);
          const layout = await measureLayout();
          expect(layout.innerWidth).toBe(viewport.width);
          expectDocked(layout, expectedWidth);
          expect(
            layout.workbench.scrollWidth,
            `no horizontal overflow at ${viewport.width}x${viewport.height} with ${expectedWidth}px sidebar`,
          ).toBeLessThanOrEqual(layout.workbench.clientWidth + 2);
          layouts.push(layout);
        }
        expect(layouts.at(-1)!.bracket.right).toBeLessThan(
          layouts[0]!.bracket.right - 60,
        );
        expect(layouts.at(-1)!.track.right).toBeLessThan(
          layouts[0]!.track.right - 60,
        );
        expect(layouts.at(-1)!.stage.width).toBeLessThan(
          layouts[0]!.stage.width,
        );

        // Manual zoom preserves the chosen PDF pixel scale when the sidebar widens.
        await dragSidebar(280);
        await wait(
          `Math.abs(one('article[data-physical-page="2"] .qiandu-pdf-stage').getBoundingClientRect().width - ${layouts[0]!.stage.width}) < 1`,
        );
        for (const target of [110, 120, 130, 140, 150]) {
          await run(`one('[aria-label="放大页面"]').click()`);
          await wait(
            `one('[title="点击重置为 100%"]')?.textContent.includes('${target}%')`,
          );
        }
        const zoomed = await measureLayout();
        expect(zoomed.stage.width).toBeGreaterThan(
          layouts[0]!.stage.width * 1.4,
        );
        await dragSidebar(480);
        const narrowed = await measureLayout();
        expect(
          narrowed.stage.width,
          'manual zoom width stays fixed',
        ).toBeCloseTo(zoomed.stage.width, 0);
        expect(narrowed.workbench.scrollWidth).toBeGreaterThan(
          narrowed.workbench.clientWidth + 20,
        );
        expect(narrowed.overflowX).toBe('auto');
        expect(
          await run<boolean>(
            `const pane = one('.qiandu-zen-workbench'); pane.scrollLeft = 40; return pane.scrollLeft > 0;`,
          ),
        ).toBe(true);
        await run(`one('[title="点击重置为 100%"]').click()`);
        await wait(
          `one('[title="点击重置为 100%"]')?.textContent.includes('100%')`,
        );
        await pause(120);
        await dragSidebar(280);
        await wait(`!!one('section[aria-label="簇 1 · 检查点"]')`);

        // Sidebar cluster pills and PDF margin brackets select without auto-jumping.
        // `ratio` is the reader's vertical position within physical page 2; it stays
        // stable even when docking the sidebar reflows and resizes the page.
        const position = () =>
          run<{
            page: string;
            scrollTop: number;
            ratio: number;
            highlight: boolean;
          }>(
            `const pane = one('.qiandu-zen-workbench'); const pageEl = one('article[data-physical-page="2"]'); const stageEl = pageEl.querySelector('.qiandu-pdf-stage'); return { page: one('form[title*="物理页"]').getAttribute('title') || '', scrollTop: pane.scrollTop, ratio: (pane.scrollTop + 56 - pageEl.offsetTop) / Math.max(1, stageEl.offsetHeight), highlight: !!one('[data-reader-jump-highlight]') };`,
          );
        const requireSelected = async (cluster: 1 | 2) => {
          await wait(`!!one('section[aria-label="簇 ${cluster} · 检查点"]')`);
          await wait(
            `one('[data-cluster-tab="${cluster}"]')?.getAttribute('aria-pressed') === 'true'`,
          );
        };
        await requireSelected(1);
        const beforeSelection = await position();
        expect(beforeSelection.page).toContain('物理页 2');
        expect(beforeSelection.highlight).toBe(false);

        await run(`one('[data-cluster-tab="2"]').click()`);
        await requireSelected(2);
        await pause(300);
        const afterTab2 = await position();
        expect(afterTab2.page).toContain('物理页 2');
        expect(afterTab2.scrollTop).toBeCloseTo(beforeSelection.scrollTop, 0);
        expect(afterTab2.highlight).toBe(false);

        await run(`one('[data-cluster-tab="1"]').click()`);
        await requireSelected(1);
        await pause(250);
        const afterTab1 = await position();
        expect(afterTab1.page).toContain('物理页 2');
        expect(afterTab1.scrollTop).toBeCloseTo(beforeSelection.scrollTop, 0);
        expect(afterTab1.highlight).toBe(false);

        await run(`one('[data-cluster-tab="2"]').click()`);
        await requireSelected(2);
        await pause(200);
        await run(`one('button[aria-label="关闭阅读侧栏"]').click()`);
        await wait(
          `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'closed' && one('aside[aria-label="阅读侧栏"]')?.inert === true`,
        );
        await pause(450);
        await wait(
          `!!one('article[data-physical-page="2"] [data-cluster-bracket]')`,
        );
        await wait(`one('form[title*="物理页 2 /"]') !== null`);
        const beforeBracket = await position();
        expect(beforeBracket.highlight).toBe(false);
        await run(
          `one('article[data-physical-page="2"] [data-cluster-bracket]').click()`,
        );
        await wait(
          `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open'`,
        );
        await requireSelected(1);
        await pause(450);
        const afterBracket = await position();
        expect(afterBracket.page).toContain('物理页 2');
        expect(afterBracket.highlight).toBe(false);
        expect(
          Math.abs(afterBracket.ratio - beforeBracket.ratio),
          'bracket selection keeps the reading position within page 2',
        ).toBeLessThanOrEqual(0.02);

        // Active start-jump button still jumps to the cluster start and highlights its first line.
        await run(`one('[data-cluster-tab="2"]').click()`);
        await requireSelected(2);
        await pause(150);
        const beforeJump = await position();
        expect(beforeJump.page).toContain('物理页 2');
        expect(
          await run(
            `return one('section[aria-label="簇 2 · 检查点"] [data-checkpoint-start-jump]')?.textContent.includes('跳转至对应部分起点') === true;`,
          ),
        ).toBe(true);
        await run(
          `one('section[aria-label="簇 2 · 检查点"] [data-checkpoint-start-jump]').click()`,
        );
        await wait(`one('form[title*="物理页 3 /"]') !== null`);
        await wait(
          `!!one('article[data-physical-page="3"] [data-reader-jump-highlight="first-line"]')`,
        );
        const afterJump = await position();
        expect(afterJump.page).toContain('物理页 3');
        expect(afterJump.highlight).toBe(true);
      }

      browser.assertZeroErrors('reader layout avoidance');
    } finally {
      await browser?.close();
      await vite.close();
    }
  },
  150000,
);
