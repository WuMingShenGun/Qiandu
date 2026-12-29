import { resolve } from 'node:path';
import { createServer } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';
import { buildValidPdfFixture } from '../../server/test/pdf-fixture.ts';

function hasBrowser() {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

describe.skipIf(!hasBrowser())(
  'Vision OCR settings, >20-page cloud cost warning & empty wordBoxes reader flow',
  () => {
    let browser: CdpBrowser;
    let server: Awaited<ReturnType<typeof createServer>>;
    const samplePdf = buildValidPdfFixture({ pages: [{ lines: [] }] });

    beforeAll(async () => {
      const root = resolve(import.meta.dirname, '..');
      server = await createServer({
        root,
        configFile: false,
        cacheDir: resolve(root, 'node_modules/.vite-vision-ocr-flow'),
        optimizeDeps: {
          include: ['react', 'react-dom/client', 'lucide-react'],
        },
        server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
        plugins: [
          {
            name: 'vision-ocr-flow-test',
            configureServer(instance) {
              instance.middlewares.use('/sample-scan.pdf', (_req, res) => {
                res.setHeader('content-type', 'application/pdf');
                res.end(Buffer.from(samplePdf));
              });
              instance.middlewares.use('/vision-ocr-test', (_req, res) => {
                res.setHeader('content-type', 'text/html; charset=utf-8');
                void instance
                  .transformIndexHtml(
                    '/vision-ocr-test',
                    '<!doctype html><html lang="zh-CN"><body><main></main><script type="module" src="/test/vision-ocr-flow-fixture.tsx"></script></body></html>',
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
      await browser.navigate(server.resolvedUrls!.local[0] + 'vision-ocr-test');
      await browser.waitFor(
        'vision fixture ready',
        `typeof window.mountVisionSettings === 'function'`,
      );
    }, 30000);

    it('filters model override selector to image-capable models, shows local/cloud badge, explains empty wordBoxes tradeoff, and saves settings', async () => {
      await browser.evaluate('window.mountVisionSettings()');
      await browser.waitFor(
        'vision settings loaded',
        `Boolean(document.querySelector('select[aria-label="视觉模型覆写"]'))`,
      );

      // Text-only model must NOT appear in the image-capable dropdown.
      const optionsText = (await browser.evaluate(
        `Array.from(document.querySelector('select[aria-label="视觉模型覆写"]').options).map(o => o.textContent).join('|')`,
      )) as string;
      expect(optionsText).toContain('GPT-4o Vision');
      expect(optionsText).toContain('LLaVA Local');
      expect(optionsText).not.toContain('Text Only Mini');

      // Default vision tier resolves to cloud model -> shows cloud badge & tradeoff explanation.
      const bodyText = (await browser.evaluate(
        `document.body.innerText`,
      )) as string;
      expect(bodyText).toContain('云端端点');
      expect(bodyText).toContain('wordBoxes');
      expect(bodyText).toContain('区域框选截图笔记');

      // Switch to local Ollama override -> badge flips to local exempt.
      await browser.evaluate(`(() => {
        const select = document.querySelector('select[aria-label="视觉模型覆写"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(select, 'm_local_llava');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await browser.waitFor(
        'local endpoint badge shown',
        `document.body.innerText.includes('本地端点')`,
      );

      // Update DPI and concurrency and submit.
      await browser.evaluate(`(() => {
        const setVal = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const labels = Array.from(document.querySelectorAll('label'));
        const dpiInput = labels.find((l) => (l.textContent || '').includes('渲染 DPI'))?.querySelector('input');
        const concInput = labels.find((l) => (l.textContent || '').includes('页级并发数'))?.querySelector('input');
        setVal(dpiInput, '180');
        setVal(concInput, '3');
        document.querySelector('button[type="submit"]')?.click();
      })()`);
      await browser.waitFor(
        'vision settings saved',
        `document.body.innerText.includes('OCR 配置已保存并立即生效')`,
      );

      const saved = (await browser.evaluate(`window.__lastSavePayload`)) as {
        vision?: {
          modelId?: string | null;
          dpi?: number;
          concurrency?: number;
        };
      };
      expect(saved.vision).toEqual({
        modelId: 'm_local_llava',
        dpi: 180,
        concurrency: 3,
      });
    });

    it('shows Token cost warning when cloud vision OCR exceeds 20 pending scanned pages and hides it for local Ollama', async () => {
      const baseJob = {
        id: 'job_vocr_25',
        jobType: 'pdf_parse',
        bookId: 'book_big',
        status: 'running',
        stage: 'ocr',
        progressPercent: 20,
        processedPages: 5,
        totalPages: 25,
        attempt: 1,
        errorCode: null,
        errorMessage: null,
        ocrEngine: 'vision',
        ocrFallbackFrom: null,
        ocrPendingPages: 25,
        createdAt: '2026-12-29T07:00:00.000Z',
        updatedAt: '2026-12-29T07:01:00.000Z',
        startedAt: '2026-12-29T07:00:01.000Z',
        finishedAt: null,
      };

      // Cloud vision model (>20 pages) -> warning visible.
      await browser.evaluate(
        `window.mountVisionProgress(${JSON.stringify(baseJob)}, 'm_cloud_vision')`,
      );
      await browser.waitFor(
        'cloud cost warning displayed',
        `Boolean(document.querySelector('[data-testid="vision-cloud-cost-warning"]'))`,
      );
      const warningText = (await browser.evaluate(
        `document.querySelector('[data-testid="vision-cloud-cost-warning"]')?.textContent || ''`,
      )) as string;
      expect(warningText).toContain('25');
      expect(warningText).toContain('Token');

      // Reload & mount with local Ollama vision model -> warning must NOT appear.
      await browser.navigate(server.resolvedUrls!.local[0] + 'vision-ocr-test');
      await browser.waitFor(
        'vision fixture ready again',
        `typeof window.mountVisionProgress === 'function'`,
      );
      await browser.evaluate(
        `window.mountVisionProgress(${JSON.stringify(baseJob)}, 'm_local_llava')`,
      );
      await browser.waitFor(
        'progress stage rendered',
        `document.body.innerText.includes('视觉模型 OCR')`,
      );
      // Give async check a tick to settle.
      await browser.evaluate(`new Promise((r) => setTimeout(r, 80))`);
      const hasWarning = await browser.evaluate(
        `Boolean(document.querySelector('[data-testid="vision-cloud-cost-warning"]'))`,
      );
      expect(hasWarning).toBe(false);

      // Mostly-native 100-page PDF with only 2 scanned pages -> must NOT falsely warn.
      const mostlyNativeJob = {
        ...baseJob,
        id: 'job_vocr_native_100',
        totalPages: 100,
        processedPages: 98,
        ocrPendingPages: 2,
      };
      await browser.evaluate(
        `window.mountVisionProgress(${JSON.stringify(mostlyNativeJob)}, 'm_cloud_vision')`,
      );
      await browser.evaluate(`new Promise((r) => setTimeout(r, 80))`);
      const hasFalseWarning = await browser.evaluate(
        `Boolean(document.querySelector('[data-testid="vision-cloud-cost-warning"]'))`,
      );
      expect(hasFalseWarning).toBe(false);
    });

    it('renders empty-wordBoxes scanned PDF page in original canvas (with region selector) and reflow surface with zero errors', async () => {
      await browser.evaluate(`window.mountEmptyWordBoxReader()`);
      await browser.waitFor(
        'original canvas and reflow pane rendered',
        `Boolean(document.querySelector('[data-testid="original-pdf-pane"] canvas')) && document.querySelector('[data-testid="reflow-pane"]')?.innerText.includes('视觉模型转写的扫描页正文')`,
      );

      // No empty OCR word-box overlay rendered.
      const hasOcrOverlay = await browser.evaluate(
        `Boolean(document.querySelector('[data-ocr-text-layer="true"]'))`,
      );
      expect(hasOcrOverlay).toBe(false);

      // Region-crop selector overlay is mounted cleanly over the original PDF canvas.
      const hasRegionOverlay = await browser.evaluate(
        `Boolean(document.querySelector('[data-testid="original-pdf-pane"] .cursor-crosshair'))`,
      );
      expect(hasRegionOverlay).toBe(true);

      // Reflow view exposes full transcribed text for reading, search, and selection.
      const reflowText = (await browser.evaluate(
        `document.querySelector('[data-testid="reflow-pane"]')?.innerText || ''`,
      )) as string;
      expect(reflowText).toContain('E = mc^2');

      const errors = (await browser.evaluate(
        `window.__pageErrors`,
      )) as string[];
      expect(errors).toEqual([]);
    });
  },
);
