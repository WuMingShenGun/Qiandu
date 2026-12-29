import { resolve } from 'node:path';
import { createServer } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

describe.skipIf(!hasBrowser())(
  'Multi-OCR settings consolidation, advanced timeouts, OCR stage & retry override',
  () => {
    let browser: CdpBrowser;
    let server: Awaited<ReturnType<typeof createServer>>;

    beforeAll(async () => {
      const root = resolve(import.meta.dirname, '..');
      server = await createServer({
        root,
        configFile: false,
        cacheDir: resolve(root, 'node_modules/.vite-multi-ocr-settings'),
        optimizeDeps: {
          include: ['react', 'react-dom/client', 'lucide-react'],
        },
        server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
        plugins: [
          {
            name: 'multi-ocr-settings-test',
            configureServer(instance) {
              instance.middlewares.use('/ocr-test', (_req, res) => {
                res.setHeader('content-type', 'text/html; charset=utf-8');
                void instance
                  .transformIndexHtml(
                    '/ocr-test',
                    '<!doctype html><html lang="zh-CN"><body><main></main><script type="module" src="/test/multi-ocr-settings-fixture.tsx"></script></body></html>',
                  )
                  .then((html) => res.end(html));
              });
            },
          },
        ],
      });
      await server.listen();
      browser = await CdpBrowser.launch();
    }, 30000);

    afterAll(async () => {
      await browser?.close();
      await server?.close();
    });

    beforeEach(async () => {
      await browser.navigate(server.resolvedUrls!.local[0] + 'ocr-test');
      await browser.waitFor(
        'fixture ready',
        `typeof window.mountSettings === 'function'`,
      );
    }, 30000);

    it('renders compact OCR summary card linking to #/settings/ocr', async () => {
      await browser.evaluate('window.mountSummary()');
      await browser.waitFor(
        'summary card loaded',
        `document.body.innerText.includes('PaddleOCR') && document.body.innerText.includes('前往 OCR 设置')`,
      );
      const href = await browser.evaluate(
        `document.querySelector('a[href="#/settings/ocr"]')?.getAttribute('href')`,
      );
      expect(href).toBe('#/settings/ocr');
      expect(await browser.evaluate(`document.body.innerText`)).not.toContain(
        'OCR 扫描识别配置',
      );
    });

    it('exposes 4 engines, disables same fallback, saves cloud timeout/poll settings, shows MinerU link & timeout hint', async () => {
      await browser.evaluate('window.mountSettings()');
      await browser.waitFor(
        'OCR settings form ready',
        `document.body.innerText.includes('OCR 扫描识别配置')`,
      );

      // Fallback select disables current primary ('paddleocr').
      const paddleFallbackDisabled = await browser.evaluate(`(() => {
        const selects = document.querySelectorAll('select');
        const fallbackOpt = selects[1]?.querySelector('option[value="paddleocr"]');
        return Boolean(fallbackOpt && fallbackOpt.disabled);
      })()`);
      expect(paddleFallbackDisabled).toBe(true);

      // Expand PaddleOCR advanced timeout/poll controls and save updated values.
      await browser.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('高级设置'),
        );
        btn?.click();
      })()`);
      await browser.waitFor(
        'advanced timeout field visible',
        `document.body.innerText.includes('单页超时时间')`,
      );
      await browser.evaluate(`(() => {
        const setVal = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const labels = Array.from(document.querySelectorAll('label'));
        const timeoutInput = labels.find((l) => (l.textContent || '').includes('单页超时时间'))?.querySelector('input');
        const pollInput = labels.find((l) => (l.textContent || '').includes('轮询间隔'))?.querySelector('input');
        setVal(timeoutInput, '240');
        setVal(pollInput, '2500');
        const saveBtn = Array.from(document.querySelectorAll('button[type="submit"]'))[0];
        saveBtn?.click();
      })()`);
      await browser.waitFor(
        'settings saved',
        `document.body.innerText.includes('OCR 配置已保存并立即生效')`,
      );
      const payload = (await browser.evaluate(`window.__lastSavePayload`)) as {
        paddleocr?: { timeoutMs?: number; pollIntervalMs?: number };
      };
      expect(payload.paddleocr?.timeoutMs).toBe(240_000);
      expect(payload.paddleocr?.pollIntervalMs).toBe(2500);

      // MinerU tab exposes official Token link, preset + custom model_version, batchSize, and isolated key management.
      await browser.evaluate(`(() => {
        const tab = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').trim() === 'MinerU 4.5',
        );
        tab?.click();
      })()`);
      await browser.waitFor(
        'MinerU token link visible',
        `Boolean(document.querySelector('a[href="https://mineru.net/apiManage/token"]'))`,
      );
      const mineruLinkText = await browser.evaluate(
        `document.querySelector('a[href="https://mineru.net/apiManage/token"]')?.textContent?.trim()`,
      );
      expect(mineruLinkText).toBe('获取 API Key ↗');

      // Switch preset to pipeline, then enter custom model_version, batchSize, timeout, poll, and API Token.
      await browser.evaluate(`(() => {
        const setInput = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const setSelect = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const labels = Array.from(document.querySelectorAll('label'));
        const presetSelect = labels.find((l) => (l.textContent || '').includes('模型版本预设'))?.querySelector('select');
        setSelect(presetSelect, 'pipeline');
        const versionInput = labels.find((l) => (l.textContent || '').includes('model_version 值'))?.querySelector('input');
        setInput(versionInput, 'mineru-4.5-pro');
        const batchInput = labels.find((l) => (l.textContent || '').includes('单批提交页数'))?.querySelector('input');
        setInput(batchInput, '12');
        const tokenInput = document.querySelector('input[type="password"]');
        setInput(tokenInput, 'mineru-ui-token-2222');
        const advBtn = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('高级设置'),
        );
        advBtn?.click();
      })()`);
      await browser.waitFor(
        'MinerU advanced timeout field visible',
        `document.body.innerText.includes('单批超时时间')`,
      );
      await browser.evaluate(`(() => {
        const setInput = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const labels = Array.from(document.querySelectorAll('label'));
        const timeoutInput = labels.find((l) => (l.textContent || '').includes('单批超时时间'))?.querySelector('input');
        const pollInput = labels.find((l) => (l.textContent || '').includes('轮询间隔'))?.querySelector('input');
        setInput(timeoutInput, '180');
        setInput(pollInput, '1500');
        const saveBtn = Array.from(document.querySelectorAll('button[type="submit"]'))[0];
        saveBtn?.click();
      })()`);
      await browser.waitFor(
        'MinerU masked badge visible after save',
        `document.body.innerText.includes('已配置 ****2222')`,
      );
      const mineruPayload = (await browser.evaluate(
        `window.__lastSavePayload`,
      )) as {
        mineru?: {
          modelVersion?: string;
          batchSize?: number;
          timeoutMs?: number;
          pollIntervalMs?: number;
          apiKey?: string;
        };
      };
      expect(mineruPayload.mineru).toMatchObject({
        modelVersion: 'mineru-4.5-pro',
        batchSize: 12,
        timeoutMs: 180_000,
        pollIntervalMs: 1500,
        apiKey: 'mineru-ui-token-2222',
      });

      // Switch back to PaddleOCR tab and confirm its key remained isolated & intact.
      await browser.evaluate(`(() => {
        const tab = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').trim() === 'PaddleOCR',
        );
        tab?.click();
      })()`);
      await browser.waitFor(
        'PaddleOCR key still intact',
        `document.body.innerText.includes('已配置 ****1111')`,
      );

      // Timeout failure shows Chinese troubleshooting hint.
      await browser.evaluate(`(() => {
        const testBtn = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('连通性测试'),
        );
        testBtn?.click();
      })()`);
      await browser.waitFor(
        'troubleshooting hint rendered',
        `document.body.innerText.includes('调大单次超时时间')`,
      );
    });

    it('displays OCR stage with fallback badge and sends temporary overrideOcrEngine on retry', async () => {
      await browser.evaluate(`window.mountProgress({
        id: 'job_ocr_1',
        jobType: 'pdf_parse',
        bookId: 'book_1',
        status: 'failed',
        stage: 'ocr',
        progressPercent: 45,
        processedPages: 2,
        totalPages: 5,
        attempt: 1,
        errorCode: 'UPSTREAM_ERROR',
        errorMessage: 'Upstream request timed out',
        ocrEngine: 'local_ppocr',
        ocrFallbackFrom: 'paddleocr',
        createdAt: '2026-12-29T05:00:00.000Z',
        updatedAt: '2026-12-29T05:01:00.000Z',
        startedAt: '2026-12-29T05:00:01.000Z',
        finishedAt: '2026-12-29T05:01:00.000Z'
      })`);

      await browser.waitFor(
        'OCR stage rendered without native-layer wording',
        `document.body.innerText.includes('正在识别扫描页文字') && !document.body.innerText.includes('逐页提取原生文字层与印刷页码')`,
      );
      const bodyText = (await browser.evaluate(
        `document.body.innerText`,
      )) as string;
      expect(bodyText).toContain('已自动回退至 本地 PP-OCRv6');
      expect(bodyText).toContain('PaddleOCR → 本地 PP-OCRv6');

      // Select temporary override engine and click retry.
      await browser.evaluate(`(() => {
        const select = document.querySelector('select');
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(select, 'mineru');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await browser.waitFor(
        'retry label updated for override engine',
        `document.body.innerText.includes('使用所选引擎从断点继续')`,
      );
      await browser.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('使用所选引擎从断点继续'),
        );
        btn?.click();
      })()`);
      const retryEngine = await browser.evaluate(`window.__lastRetryEngine`);
      expect(retryEngine).toBe('mineru');
    });
  },
);
