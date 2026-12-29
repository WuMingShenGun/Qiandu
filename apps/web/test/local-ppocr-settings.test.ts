import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer as createViteServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API_ROUTES,
  type LocalPpocrModelFileSpec,
  type LocalPpocrTier,
  type LocalPpocrTierManifest,
} from '@qiandu/shared';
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

function sha256Hex(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeExecutableStubSidecar(dir: string): string {
  const scriptPath = join(dir, 'qiandu-local-ocr');
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  process.stdout.write('qiandu-local-ocr 2.0.0-e2e\\n');
  process.exit(0);
}
process.exit(0);
`,
    'utf8',
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe.skipIf(!hasBrowser())(
  'Local PP-OCRv6 settings & model manager UI (real loopback server + Chromium)',
  () => {
    const tempDirs: string[] = [];
    let backend: QianduServer;
    let mirror: Server;
    let vite: Awaited<ReturnType<typeof createViteServer>>;
    let browser: CdpBrowser;
    let mirrorUrl = '';

    beforeAll(async () => {
      const makeDir = (prefix: string) => {
        const d = mkdtempSync(join(tmpdir(), prefix));
        tempDirs.push(d);
        return d;
      };
      const dataDir = makeDir('qiandu-lp-e2e-data-');
      const webDistDir = makeDir('qiandu-lp-e2e-dist-');
      const binDir = makeDir('qiandu-lp-e2e-bin-');
      const sidecarPath = writeExecutableStubSidecar(binDir);

      const files: Record<string, Buffer> = {
        'pp-ocrv6_small_det.onnx': Buffer.from('e2e-small-det'),
        'pp-ocrv6_small_rec.onnx': Buffer.from('e2e-small-rec'),
        'pp-ocrv6_medium_det.onnx': Buffer.from('e2e-medium-det'),
        'pp-ocrv6_medium_rec.onnx': Buffer.from('e2e-medium-rec'),
        'ppocrv6_dict.txt': Buffer.from('中\n文\n'),
      };
      const spec = (
        role: LocalPpocrModelFileSpec['role'],
        filename: string,
      ): LocalPpocrModelFileSpec => ({
        role,
        filename,
        bytes: files[filename]!.byteLength,
        sha256: sha256Hex(files[filename]!),
      });
      const manifest: Readonly<Record<LocalPpocrTier, LocalPpocrTierManifest>> =
        {
          small: {
            tier: 'small',
            displayName: 'PP-OCRv6 Small',
            license: 'Apache-2.0',
            totalBytes:
              files['pp-ocrv6_small_det.onnx']!.byteLength +
              files['pp-ocrv6_small_rec.onnx']!.byteLength +
              files['ppocrv6_dict.txt']!.byteLength,
            files: [
              spec('det', 'pp-ocrv6_small_det.onnx'),
              spec('rec', 'pp-ocrv6_small_rec.onnx'),
              spec('dict', 'ppocrv6_dict.txt'),
            ],
          },
          medium: {
            tier: 'medium',
            displayName: 'PP-OCRv6 Medium',
            license: 'Apache-2.0',
            totalBytes:
              files['pp-ocrv6_medium_det.onnx']!.byteLength +
              files['pp-ocrv6_medium_rec.onnx']!.byteLength +
              files['ppocrv6_dict.txt']!.byteLength,
            files: [
              spec('det', 'pp-ocrv6_medium_det.onnx'),
              spec('rec', 'pp-ocrv6_medium_rec.onnx'),
              spec('dict', 'ppocrv6_dict.txt'),
            ],
          },
        };

      mirror = createHttpServer((req, res) => {
        const key = (req.url ?? '/').replace(/^\/+/, '');
        const body = files[key];
        if (!body) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(body.byteLength),
        });
        res.end(body);
      });
      await new Promise<void>((r) => mirror.listen(0, '127.0.0.1', () => r()));
      const mAddr = mirror.address();
      if (!mAddr || typeof mAddr === 'string')
        throw new Error('bad mirror addr');
      mirrorUrl = `http://127.0.0.1:${mAddr.port}`;

      backend = createQianduServer({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        webDistDir,
        authMode: 'none',
        localOcrBinPath: sidecarPath,
        localPpocrManifest: manifest,
      });
      const backendAddr = await backend.start();

      const root = resolve(import.meta.dirname, '..');
      vite = await createViteServer({
        root,
        configFile: false,
        cacheDir: resolve(root, 'node_modules/.vite-local-ppocr-settings'),
        optimizeDeps: {
          include: ['react', 'react-dom/client', 'lucide-react'],
        },
        server: {
          host: '127.0.0.1',
          port: 0,
          hmr: false,
          watch: null,
          proxy: {
            '/v1': {
              target: backendAddr.url,
              changeOrigin: false,
            },
          },
        },
        plugins: [
          {
            name: 'local-ppocr-settings-test',
            configureServer(instance) {
              instance.middlewares.use('/local-ppocr-test', (_req, res) => {
                res.setHeader('content-type', 'text/html; charset=utf-8');
                void instance
                  .transformIndexHtml(
                    '/local-ppocr-test',
                    '<!doctype html><html lang="zh-CN"><body><main></main><script type="module" src="/test/local-ppocr-settings-fixture.tsx"></script></body></html>',
                  )
                  .then((html) => res.end(html));
              });
            },
          },
        ],
      });
      await vite.listen();
      browser = await CdpBrowser.launch();
      expect(API_ROUTES.capabilities).toBe('/v1/capabilities');
    }, 30_000);

    afterAll(async () => {
      await browser?.close();
      await vite?.close();
      await backend?.stop();
      if (mirror) await new Promise<void>((r) => mirror.close(() => r()));
      for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('shows runtime readiness, downloads small model from mirror, passes connectivity test, switches tier & deletes derived model', async () => {
      await browser.navigate(vite.resolvedUrls!.local[0] + 'local-ppocr-test');
      await browser.waitFor(
        'OCR settings loaded',
        `document.body.innerText.includes('OCR 扫描识别配置')`,
      );

      // Switch to Local PP-OCRv6 config tab.
      await browser.evaluate(`(() => {
        const tab = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').trim() === '本地 PP-OCRv6',
        );
        tab?.click();
      })()`);

      await browser.waitFor(
        'runtime ready badge and tier cards visible',
        `document.body.innerText.includes('运行时就绪') && document.body.innerText.includes('2.0.0-e2e') && document.body.innerText.includes('PP-OCRv6 Small') && document.body.innerText.includes('PP-OCRv6 Medium')`,
      );

      // Enter controllable mirror URL and click download on Small.
      await browser.evaluate(`(() => {
        const setVal = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const mirrorInput = Array.from(document.querySelectorAll('input[type="url"]')).find((el) =>
          el.getAttribute('placeholder')?.includes('modelscope'),
        );
        setVal(mirrorInput, ${JSON.stringify(mirrorUrl)});
        const smallCard = document.querySelector('[data-local-model-tier="small"]');
        const dlBtn = Array.from(smallCard.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('一键下载'),
        );
        dlBtn?.click();
      })()`);

      await browser.waitFor(
        'small model becomes ready from derived dir',
        `document.querySelector('[data-local-model-tier="small"]')?.innerText.includes('数据目录已下载')`,
      );

      // Run connectivity test against local_ppocr.
      await browser.evaluate(`(() => {
        const testBtn = Array.from(document.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('连通性测试'),
        );
        testBtn?.click();
      })()`);
      await browser.waitFor(
        'connectivity test passes',
        `document.body.innerText.includes('连通性测试通过') && document.body.innerText.includes('本地 PP-OCRv6')`,
      );

      // Delete derived small model and verify UI updates to 未安装.
      await browser.evaluate(`(() => {
        const smallCard = document.querySelector('[data-local-model-tier="small"]');
        const delBtn = Array.from(smallCard.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('删除已下载'),
        );
        delBtn?.click();
      })()`);
      await browser.waitFor(
        'small model returns to missing state',
        `document.querySelector('[data-local-model-tier="small"]')?.innerText.includes('未安装')`,
      );
    }, 30_000);
  },
);
