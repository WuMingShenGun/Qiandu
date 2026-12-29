import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';
import { createQianduServer } from '../../server/src/http/server.ts';

function hasBrowser(): boolean {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

describe.skipIf(!hasBrowser())(
  'usePairHashBootstrap hashchange Chromium E2E',
  () => {
    const ownerPassword = 'test-owner-password-123';
    let dataDir: string;
    let webDistDir: string;
    let apiServer: ReturnType<typeof createQianduServer>;
    let apiPort: number;
    let viteServer: ViteDevServer;
    let browser: CdpBrowser;

    beforeAll(async () => {
      dataDir = mkdtempSync(`${tmpdir()}/qiandu-pair-hash-e2e-data-`);
      webDistDir = mkdtempSync(`${tmpdir()}/qiandu-pair-hash-e2e-web-`);

      apiServer = createQianduServer({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        webDistDir,
        authMode: 'password',
        ownerPassword,
        purgeSweepIntervalMs: 0,
        acpUsageRefreshIntervalMs: 0,
        httpCloseGraceMs: 100,
        logger: {
          warn: () => undefined,
          error: () => undefined,
        },
      });
      const address = await apiServer.start();
      apiPort = address.port;

      const root = resolve(import.meta.dirname, '..');
      viteServer = await createServer({
        root,
        configFile: false,
        cacheDir: resolve(dataDir, 'vite-cache'),
        plugins: [
          react(),
          tailwindcss(),
          {
            name: 'pair-hash-bootstrap-test',
            configureServer(instance) {
              instance.middlewares.use('/v1', (req, res, next) => {
                const method = req.method ?? 'GET';
                const chunks: Buffer[] = [];
                req.on('data', (chunk: Buffer) => chunks.push(chunk));
                req.on('end', () => {
                  const body = Buffer.concat(chunks);
                  const proxyReq = httpRequest(
                    {
                      hostname: '127.0.0.1',
                      port: apiPort,
                      path: `/v1${req.url ?? ''}`,
                      method,
                      headers: req.headers,
                    },
                    (upstream) => {
                      res.statusCode = upstream.statusCode ?? 500;
                      for (const [k, v] of Object.entries(upstream.headers)) {
                        if (v !== undefined) res.setHeader(k, v);
                      }
                      upstream.pipe(res);
                    },
                  );
                  proxyReq.on('error', (err) => {
                    res.statusCode = 502;
                    res.end(String(err));
                  });
                  if (body.length > 0) proxyReq.write(body);
                  proxyReq.end();
                });
                void next;
              });
              instance.middlewares.use('/pair-hash-test', (_req, res) => {
                res.setHeader('content-type', 'text/html; charset=utf-8');
                void instance
                  .transformIndexHtml(
                    '/pair-hash-test',
                    '<!doctype html><html lang="zh-CN"><body><main></main><script type="module" src="/test/pair-hash-bootstrap-fixture.tsx"></script></body></html>',
                  )
                  .then((html) => res.end(html));
              });
            },
          },
        ],
        server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      });
      await viteServer.listen();
      const viteAddress = viteServer.httpServer?.address();
      if (!viteAddress || typeof viteAddress === 'string') {
        throw new Error('Vite test server failed to bind port.');
      }
      browser = await CdpBrowser.launch({ width: 1280, height: 800 });
      await browser.navigate(
        `http://127.0.0.1:${viteAddress.port}/pair-hash-test`,
      );
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
      await viteServer?.close();
      await apiServer?.stop();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(webDistDir, { recursive: true, force: true });
    });

    it('consumes a loopback #pair=<token> delivered via same-document hashchange, sets session cookie, and scrubs URL hash', async () => {
      await browser.waitFor(
        'pair hash harness mounted',
        `Boolean(document.querySelector('[data-paired-count]'))`,
        10_000,
      );

      const auth = apiServer.getAuthService()!;
      const minted = auth.createLoopbackPairingToken();

      await browser.evaluate<void>(
        `window.location.hash = ${JSON.stringify(`#pair=${encodeURIComponent(minted.rawToken)}`)};`,
      );

      await browser.waitFor(
        'hashchange pairing token consumed',
        `(() => {
        const el = document.querySelector('[data-paired-count]');
        return el?.getAttribute('data-paired-count') === '1' && window.location.hash === '';
      })()`,
        10_000,
      );

      // Verify authenticated HttpOnly session cookie works on a subsequent API request.
      const status = await browser.evaluate<{
        ok: boolean;
        authenticated: boolean;
      }>(`(async () => {
      const res = await fetch('/v1/auth/status', { credentials: 'include' });
      const data = await res.json();
      return { ok: res.ok, authenticated: data.authenticated === true };
    })()`);
      expect(status).toEqual({ ok: true, authenticated: true });
    }, 30_000);
  },
);
