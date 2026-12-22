import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

const pdf = buildValidPdfFixture({
  pages: [
    'Preface page Roman i.',
    'Preface page Roman ii.',
    'Body page one retrieval.',
    'Body page two spacing.',
    'Body page three transfer.',
  ].map((text) => ({ lines: [{ text, y: 670 }] })),
  outlines: [{ title: 'Chapter One', pageNumber: 1 }],
});

async function startFixtureServer() {
  const cacheDir = mkdtempSync(resolve(tmpdir(), 'inline-page-jump-vite-'));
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
        name: 'inline-page-jump-test',
        configureServer(instance) {
          instance.middlewares.use('/__inline-page-jump.pdf', (_req, res) => {
            res.setHeader('content-type', 'application/pdf');
            res.end(pdf);
          });
          instance.middlewares.use('/pdfjs', (req, res, next) => {
            const raw = (req.url ?? '/').split('?')[0] ?? '/';
            const stripped = decodeURIComponent(raw).replace(/^\/+/, '');
            const [subdir, ...rest] = stripped.split('/');
            if (!subdir || !assetDirs.includes(subdir) || !rest.length) {
              return next();
            }
            const baseDir = resolve(pdfjsRoot, subdir);
            const candidate = resolve(baseDir, ...rest);
            const rel = relative(baseDir, candidate);
            if (
              rel === '..' ||
              rel.startsWith('..' + sep) ||
              isAbsolute(rel) ||
              !existsSync(candidate)
            ) {
              return next();
            }
            const ext = extname(candidate).toLowerCase();
            res.setHeader(
              'content-type',
              ext === '.wasm' ? 'application/wasm' : 'application/octet-stream',
            );
            res.end(readFileSync(candidate));
          });
        },
      },
    ],
  });
  vite.middlewares.use((req, res, next) => {
    if ((req.url ?? '').split('?')[0] !== '/__inline-jump-test') return next();
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><link rel="icon" href="data:,"><div id="root"></div><script type="module" src="/test/inline-page-jump-fixture.tsx"></script>',
    );
  });
  await vite.listen();
  onTestFinished(() => vite.close());
  return vite.resolvedUrls!.local[0]!;
}

it.skipIf(!hasBrowser())(
  'jumps to validated physical pages in desktop split (keeping sidebar open) and narrow bottom drawer (auto-closing), and navigates from ReviewPage and book-bound global dialogue',
  async () => {
    const baseUrl = await startFixtureServer();
    const browser = await CdpBrowser.launch({ width: 1280, height: 800 });
    onTestFinished(() => browser.close());

    const run = <Result = void>(expression: string) =>
      browser.evaluate<Result>(
        `(async () => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; ${expression} })()`,
      );
    const wait = (predicate: string, timeout = 12000) =>
      browser.waitFor(
        predicate,
        `(() => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; return ${predicate}; })()`,
        timeout,
        50,
      );

    // 1. Reader desktop split (1280x800)
    await browser.navigate(`${baseUrl}__inline-jump-test?mode=reader`);
    await wait(
      '!!one(\'article[data-physical-page="1"] .qiandu-pdf-stage canvas\') && !!one(\'form[title*="物理页"]\')',
    );
    await run(
      `one('header.qiandu-zen-hud [aria-label="展开阅读侧栏"]').click()`,
    );
    await wait('!!one(\'aside[data-reader-sidebar-layout="right-docked"]\')');
    await wait('!!one(\'[data-cluster-tab="1"]\')');
    await run(`one('[data-cluster-tab="1"]').click()`);
    await wait("all('button[data-page-jump]').length >= 2");

    // Never auto-turn before user clicks
    const beforeClick = await run<{
      pageTitle: string;
      jumpPages: string[];
      hasCodeButton: boolean;
    }>(`return {
      pageTitle: one('form[title*="物理页"]').getAttribute('title') || '',
      jumpPages: all('aside button[data-page-jump]').map((el) => el.getAttribute('data-page-jump') || ''),
      hasCodeButton: all('aside button[data-page-jump]').some((el) => el.getAttribute('data-page-jump') === '2' || el.getAttribute('data-page-jump') === '99'),
    }`);
    expect(beforeClick.pageTitle).toContain('物理页 1 / 5');
    expect(beforeClick.hasCodeButton).toBe(false);
    expect(beforeClick.jumpPages).toContain('4');
    expect(beforeClick.jumpPages).toContain('5');

    // Click printed-only "书页 003" -> resolves to physical page 5, desktop sidebar stays open!
    await run(`one('aside button[data-page-jump="5"]').click()`);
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

    // Switch to Dialogue tab inside ReaderSidebar, open historical book thread
    await run(`one('button[data-sidebar-tab="dialogue"]').click()`);
    await wait(
      '!!one(\'aside select[aria-label="切换会话"] option[value="t-book-a"]\')',
    );
    await run(`
      const select = one('aside select[aria-label="切换会话"]');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 't-book-a');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    `);
    await wait('!!one(\'aside button[data-page-jump="3"]\')');

    // Verify existing Jump Card is preserved alongside inline buttons
    const dialogueState = await run<{
      hasJumpCard: boolean;
      hasCodeButton: boolean;
    }>(`return {
      hasJumpCard: !!one('aside a[href="#/books/book-a/read?page=3"]'),
      hasCodeButton: !!one('aside button[data-page-jump="2"]'),
    }`);
    expect(dialogueState.hasJumpCard).toBe(true);
    expect(dialogueState.hasCodeButton).toBe(false);

    // Click range button "PDF 第 3–5 页" -> jumps to start physical page 3, desktop sidebar stays open
    await run(`one('aside button[data-page-jump="3"]').click()`);
    await wait(
      '(one(\'form[title*="物理页"]\')?.getAttribute("title") || "").includes("物理页 3 / 5")',
    );
    expect(
      await run<boolean>(
        `return !!one('aside[data-reader-sidebar-layout="right-docked"]')`,
      ),
    ).toBe(true);

    // 2. Narrow bottom drawer (640x800): clicking inline jump button jumps AND auto-closes drawer
    await browser.setViewport(640, 800);
    await wait('!!one(\'aside[data-reader-sidebar-layout="bottom-drawer"]\')');
    await run(`one('aside button[data-page-jump="4"]').click()`);
    await wait(
      '(one(\'form[title*="物理页"]\')?.getAttribute("title") || "").includes("物理页 4 / 5") && !one(\'aside[aria-label="阅读侧栏"]\')',
    );
    expect(
      await run<boolean>(`return !!one('aside[aria-label="阅读侧栏"]')`),
    ).toBe(false);

    // 3. ReviewPage + Global Dialogue Drawer (outside Reader)
    await browser.setViewport(1280, 800);
    await browser.navigate(`${baseUrl}__inline-jump-test?mode=review`);
    await wait('!!one(\'main button[data-page-jump="5"]\')');

    // CitationBlock "定位原文" still present
    expect(
      await run<boolean>(
        `return all('main button').some((el) => el.textContent?.includes('定位原文'))`,
      ),
    ).toBe(true);

    // Click printed-only "书页 003" in ReviewSessionFlow -> navigates to #/books/book-a/read?page=5
    await run(`one('main button[data-page-jump="5"]').click()`);
    expect(await run<string>('return location.hash')).toBe(
      '#/books/book-a/read?page=5',
    );

    // Click combined "PDF 第 4 页（书页 002）" -> navigates to #/books/book-a/read?page=4
    await run(`one('main button[data-page-jump="4"]').click()`);
    expect(await run<string>('return location.hash')).toBe(
      '#/books/book-a/read?page=4',
    );

    // Reset hash and test Global Dialogue Drawer: unbound thread stays inert
    await run(`location.hash = '#/review'`);
    await run(`one('[data-open-thread="t-global-unbound"]').click()`);
    await wait(
      '!!one(\'[data-dialogue-drawer="true"]\') && one(\'[data-dialogue-drawer="true"]\').textContent.includes("不应渲染跳转按钮")',
    );
    expect(
      await run<number>(
        `return all('[data-dialogue-drawer="true"] button[data-page-jump]').length`,
      ),
    ).toBe(0);

    // Close and open book-bound global dialogue thread -> inline jump button navigates AND closes drawer
    await run(`
      const closeBtn = all('[data-dialogue-drawer="true"] button').find((el) => el.getAttribute('aria-label')?.includes('关闭'));
      if (closeBtn) closeBtn.click();
    `);
    await wait('!one(\'[data-dialogue-drawer="true"]\')');
    await run(`one('[data-open-thread="t-book-a"]').click()`);
    await wait(
      '!!one(\'[data-dialogue-drawer="true"] button[data-page-jump="4"]\')',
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
  },
  60000,
);
