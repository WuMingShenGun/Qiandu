import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { expect, it, vi } from 'vitest';
import {
  LIBRARY_API_ROUTES,
  MODEL_API_ROUTES,
  buildBookNotesRoute,
  buildBookRoute,
  createManualClock,
  type BookDetailResponse,
  type UploadBookResponse,
  type BookNotesListResponse,
} from '@qiandu/shared';
import { buildValidPdfFixture } from '../../server/test/pdf-fixture.ts';
import { createQianduServer } from '../../server/src/http/server.ts';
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
const sentence = 'Touch selects a complete sentence.';
async function upload(url: string) {
  const pdf = buildValidPdfFixture({
    pages: [
      { lines: [{ text: sentence + ' Another thought follows.', y: 670 }] },
    ],
    outlines: [{ title: 'Chapter One', pageNumber: 1 }],
  });
  const form = new FormData();
  form.append(
    'file',
    new Blob([Uint8Array.from(pdf)], { type: 'application/pdf' }),
    'touch.pdf',
  );
  form.append('readingMode', 'cognitive');
  form.append('allowOutboundContent', 'true');
  const result = await fetch(url + LIBRARY_API_ROUTES.booksUpload, {
    method: 'POST',
    body: form,
  });
  expect(result.status).toBe(201);
  const { book } = (await result.json()) as UploadBookResponse;
  await vi.waitFor(
    async () => {
      const res = await fetch(url + buildBookRoute(book.id));
      expect(((await res.json()) as BookDetailResponse).book.importStatus).toBe(
        'readable',
      );
    },
    { timeout: 15000 },
  );
  return book.id;
}
async function configureModel(url: string, port: number) {
  async function post(path: string, body: unknown) {
    const response = await fetch(url + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(201);
  }
  await post(MODEL_API_ROUTES.providers, {
    id: 'mobile-provider',
    displayName: 'Loopback',
    baseUrl: 'http://127.0.0.1:' + port + '/v1',
    defaultProtocol: 'openai-chat',
  });
  await post(MODEL_API_ROUTES.models, {
    providerId: 'mobile-provider',
    modelId: 'mobile-model',
    tier: 'standard',
    contextWindow: 64000,
    maxOutput: 8192,
    enabled: true,
  });
}

it.skipIf(!hasBrowser())(
  'keeps wide touch desktop, highlights a double-tapped sentence and holds drawer height while streaming',
  async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'mobile-shell-'));
    const provider = createHttpServer(async (req, res) => {
      req.resume();
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      for (const content of [
        '回答开始',
        '流式内容。'.repeat(100),
        '逐步补充。'.repeat(300),
        '回答完成',
      ]) {
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'chat-mobile',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content } }],
            }) +
            '\n\n',
        );
        await new Promise((done) => setTimeout(done, 150));
      }
      res.end(
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    });
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-20T08:00:00.000Z'),
      appVersion: 'test',
      purgeSweepIntervalMs: 0,
    });
    let vite: Awaited<ReturnType<typeof createServer>> | undefined;
    let browser: CdpBrowser | undefined;
    try {
      const { url } = await server.start();
      const book = await upload(url);
      await new Promise<void>((ready) =>
        provider.listen(0, '127.0.0.1', ready),
      );
      const address = provider.address();
      if (!address || typeof address === 'string')
        throw Error('Missing model port');
      await configureModel(url, address.port);
      server.getDatabase()!.db.exec('UPDATE runtime_settings SET ai_enabled=1');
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
      browser = await CdpBrowser.launch({ width: 1440, height: 900 });
      const page = browser;
      const run = <T = void>(code: string) =>
        page.evaluate<T>('(one=>{' + code + '})(s=>document.querySelector(s))');
      const wait = (check: string) =>
        page.waitFor(
          check,
          '(one=>' + check + ')(s=>document.querySelector(s))',
          12000,
          40,
        );
      const reader = '#/books/' + book + '/read';
      await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
      await page.navigate(vite.resolvedUrls!.local[0]! + reader);
      await wait(
        `one('[data-reader-sidebar-layout="right-docked"]') && one('[aria-label="展开阅读侧栏"]')`,
      );
      await run(`one('[aria-label="展开阅读侧栏"]').click()`);
      await wait(
        `one('aside[data-state=open]') && one('aside').getBoundingClientRect().left>=one('[data-reader-workbench-pane]').getBoundingClientRect().right-1`,
      );
      expect(
        await run(
          'return matchMedia("(pointer: coarse)").matches && !one("[data-mobile-bottom-tab-bar]")',
        ),
      ).toBe(true);
      expect(
        await run<boolean>(
          "const rect=one('[aria-label=收起阅读侧栏]').getBoundingClientRect();return rect.width>=44 && rect.height>=44",
        ),
      ).toBe(true);
      await run('location.hash="#/"');
      await wait('one("header nav")');
      expect(await run('return !!one("[data-mobile-bottom-tab-bar]")')).toBe(
        false,
      );
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 1,
        mobile: true,
      });
      await wait(
        'one("[data-mobile-bottom-tab-bar]")?.getBoundingClientRect().height>=44',
      );
      expect(
        await run<boolean>(
          "return Array.from(one('[data-mobile-bottom-tab-bar]').children).every(tab=>tab.offsetHeight>=44 && tab.offsetWidth>=44)",
        ),
      ).toBe(true);
      await run('location.hash=' + JSON.stringify(reader));
      await wait(
        `one('[data-mobile-reader-hud] [aria-label="重排文本"]') && !one('[data-mobile-bottom-tab-bar]')`,
      );
      await run(`one('[aria-label="重排文本"]').click()`);
      await wait('one("[data-sentence-id]")');
      const point = await run<{ x: number; y: number }>(
        `const el=one('[data-sentence-id]'); const rect=el.getClientRects()[0];return {x:rect.left+10,y:rect.top+rect.height/2}`,
      );
      const tap = async (target = point) => {
        await page.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [target],
        });
        await page.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        });
      };
      const started = performance.now();
      await tap();
      await tap();
      expect(performance.now() - started).toBeLessThan(200);
      await wait('one("[data-mobile-action-dock]")');
      expect(await run<string>('return getSelection().toString().trim()')).toBe(
        sentence,
      );
      const highlight = await run<{ x: number; y: number }>(
        "const rect=one('[data-toolbar-action=highlight]').getBoundingClientRect();return {x:rect.left+rect.width/2,y:rect.top+rect.height/2}",
      );
      await tap(highlight);
      await wait('one("[data-highlight-note-id]")');
      const notes = await fetch(url + buildBookNotesRoute(book));
      expect(
        ((await notes.json()) as BookNotesListResponse).notes,
      ).toMatchObject([{ anchor: { quote: sentence, physicalPage: 1 } }]);
      await run(`one('[aria-label="展开阅读侧栏"]').click()`);
      await wait('one("[data-mobile-three-snap-drawer][data-state=open]")');
      await run(`one('[data-sidebar-tab="dialogue"]').click()`);
      await wait('one("aside textarea[aria-label=对话输入]:enabled")');
      await run(
        `const input=one('aside textarea[aria-label=对话输入]');input.focus();Object.defineProperty(visualViewport,'height',{value:500,configurable:true});visualViewport.dispatchEvent(new Event('resize'));`,
      );
      await wait('one("aside").getBoundingClientRect().height===380');
      expect(
        await run(
          'return parseFloat(getComputedStyle(one("aside textarea[aria-label=对话输入]")).fontSize)',
        ),
      ).toBeGreaterThanOrEqual(16);
      await run(`const input=one('aside textarea[aria-label=对话输入]');
   const drawer=one('aside'),log=one('aside [role=log]');
   window.samples=[];
   window.monitor=new MutationObserver(()=>window.samples.push([drawer.getBoundingClientRect().height,log.textContent.length]));
   window.monitor.observe(log,{subtree:true,childList:true,characterData:true});
   Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'总结这一段');input.dispatchEvent(new Event('input',{bubbles:true}));`);
      await page.pressKey('Enter');
      await wait(
        `one('aside [data-message-role=assistant]')?.textContent.includes('回答完成')`,
      );
      const samples = await run<number[][]>(
        'window.monitor.disconnect(); return window.samples',
      );
      expect(new Set(samples.map((item) => item[0]))).toEqual(new Set([380]));
      expect(samples.some(([, size]) => size! > 400 && size! < 1500)).toBe(
        true,
      );
      expect(
        await run(
          `const el=one('aside [data-dialogue-scroll]');return el.scrollTop>0&&getComputedStyle(el).overflowAnchor==='none'`,
        ),
      ).toBe(true);
    } finally {
      await browser?.close();
      await vite?.close();
      await server.stop();
      provider.closeAllConnections();
      provider.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  90000,
);
