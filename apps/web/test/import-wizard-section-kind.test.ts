import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { createManualClock, type BookDetailResponse } from '@qiandu/shared';
import { createQianduServer } from '../../server/src/http/server.ts';
import { buildValidPdfFixture } from '../../server/test/pdf-fixture.ts';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';

function browserAvailable() {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

it.skipIf(!browserAvailable())(
  'shows page hints and part-divider front_matter classification in the import wizard and persists manual override',
  async () => {
    const dataDir = mkdtempSync(`${tmpdir()}/qiandu-import-wizard-kind-`);
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-20T10:00:00.000Z'),
      appVersion: 'test',
    });
    const { url } = await server.start();
    const vite = await createServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir: resolve(dataDir, 'vite'),
      server: {
        host: '127.0.0.1',
        port: 0,
        proxy: { '/v1': { target: url, changeOrigin: false } },
      },
    });
    let browser: CdpBrowser | undefined;
    try {
      await vite.listen();
      const address = vite.httpServer?.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected Vite server port.');
      }
      const webUrl = `http://127.0.0.1:${address.port}`;
      const pdf = buildValidPdfFixture({
        outlines: [
          {
            title: '第一部分 认知革命',
            pageNumber: 1,
            children: [
              { title: '第一章 认知革命', pageNumber: 2 },
              { title: '第二章 农业革命', pageNumber: 4 },
            ],
          },
          {
            title: '第二部分 人类融合',
            pageNumber: 6,
            children: [{ title: '第三章 融合', pageNumber: 6 }],
          },
        ],
        pages: [
          {
            lines: [
              { text: '第一部分 认知革命', y: 720, fontSize: 18 },
              { text: '图1 洞穴壁画手印', y: 690 },
            ],
          },
          {
            lines: [
              {
                text: 'Chapter one opens with early human bands and shared myths.',
                y: 700,
              },
            ],
          },
          {
            lines: [
              {
                text: 'Page three continues the chapter one argument on cooperation.',
                y: 700,
              },
            ],
          },
          {
            lines: [
              {
                text: 'Chapter two discusses wheat domestication and settled life.',
                y: 700,
              },
            ],
          },
          {
            lines: [
              {
                text: 'Page five examines population growth after farming.',
                y: 700,
              },
            ],
          },
          {
            lines: [
              {
                text: 'Chapter three begins on the same page as its parent part.',
                y: 700,
              },
            ],
          },
          {
            lines: [
              {
                text: 'Page seven concludes chapter three on trade and empire.',
                y: 700,
              },
            ],
          },
        ],
      });

      browser = await CdpBrowser.launch({ width: 1280, height: 900 });
      await browser.navigate(`${webUrl}/#/import`);
      await browser.waitFor(
        'import wizard file step',
        `document.body.innerText.includes('选择或拖入 PDF / EPUB 书籍') && !!document.querySelector('input[type="file"]')`,
        15_000,
      );

      const byteArray = Array.from(pdf);
      await browser.evaluate(`(() => {
        const input = document.querySelector('input[type="file"]');
        if (!input) throw new Error('File input missing');
        const file = new File([new Uint8Array(${JSON.stringify(byteArray)})], 'SapiensSample.pdf', { type: 'application/pdf' });
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);

      await browser.waitFor(
        'selected file shown',
        `document.body.innerText.includes('SapiensSample.pdf')`,
        10_000,
      );

      await browser.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('下一步：选择模式'));
        if (!btn) throw new Error('Mode step button missing');
        btn.click();
      })()`);
      await browser.waitFor(
        'mode step',
        `document.body.innerText.includes('选择这本书的阅读模式')`,
        10_000,
      );

      await browser.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('下一步：原文外发授权'));
        if (!btn) throw new Error('Outbound step button missing');
        btn.click();
      })()`);
      await browser.waitFor(
        'outbound step',
        `document.body.innerText.includes('确认这本书的原文外发授权')`,
        10_000,
      );

      // Turn off outbound authorization so local part-divider heuristic runs cleanly without external AI
      await browser.evaluate(`(() => {
        const deny = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('禁止原文外发'));
        deny?.click();
        const uploadBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('上传并开始解析'));
        if (!uploadBtn) throw new Error('Upload button missing');
        uploadBtn.click();
      })()`);

      await browser.waitFor(
        'chapter classification list rendered',
        `!!document.querySelector('ol[aria-label="章节归类确认"]') && document.querySelectorAll('ol[aria-label="章节归类确认"] li').length === 5`,
        20_000,
      );

      const rows = await browser.evaluate<
        Array<{
          readonly title: string;
          readonly pageHint: string;
          readonly kind: string;
        }>
      >(`(() => {
        return Array.from(document.querySelectorAll('ol[aria-label="章节归类确认"] li')).map((li) => {
          const select = li.querySelector('select');
          const pages = li.querySelector('[data-chapter-pages]');
          const title = li.querySelector('span');
          return {
            title: title?.textContent?.trim() ?? '',
            pageHint: pages?.textContent?.trim() ?? '',
            kind: select instanceof HTMLSelectElement ? select.value : '',
          };
        });
      })()`);

      expect(rows).toEqual([
        {
          title: '第一部分 认知革命',
          pageHint: '第 1 页 · 独享 1 页',
          kind: 'front_matter',
        },
        {
          title: '第一章 认知革命',
          pageHint: '第 2–3 页 · 2 页',
          kind: 'content',
        },
        {
          title: '第二章 农业革命',
          pageHint: '第 4–5 页 · 2 页',
          kind: 'content',
        },
        {
          title: '第二部分 人类融合',
          pageHint: '第 6 页 · 内容见下级章节',
          kind: 'content',
        },
        {
          title: '第三章 融合',
          pageHint: '第 6–7 页 · 2 页',
          kind: 'content',
        },
      ]);

      // Manually override the part divider back to content and verify server persistence
      await browser.evaluate(`(() => {
        const select = document.querySelector('select[aria-label="章节归类：第一部分 认知革命"]');
        if (!(select instanceof HTMLSelectElement)) throw new Error('Part divider select missing');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'content');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);

      await browser.waitFor(
        'manual override settled',
        `(() => {
          const select = document.querySelector('select[aria-label="章节归类：第一部分 认知革命"]');
          return select instanceof HTMLSelectElement && !select.disabled && select.value === 'content';
        })()`,
        10_000,
      );

      const booksRes = await fetch(`${url}/v1/books`);
      expect(booksRes.status).toBe(200);
      const booksJson = (await booksRes.json()) as {
        books: Array<{ id: string }>;
      };
      expect(booksJson.books).toHaveLength(1);
      const bookId = booksJson.books[0]!.id;
      await browser.waitFor(
        'manual override persisted on server',
        `fetch('/v1/books/${bookId}').then((r) => r.json()).then((d) => d.chapters[0]?.sectionKind === 'content' && d.chapters[0]?.kindSource === 'user')`,
        10_000,
      );
      const detailRes = await fetch(`${url}/v1/books/${bookId}`);
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as BookDetailResponse;
      expect(detail.chapters[0]).toMatchObject({
        title: '第一部分 认知革命',
        sectionKind: 'content',
        kindSource: 'user',
      });
    } finally {
      await browser?.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  60_000,
);
