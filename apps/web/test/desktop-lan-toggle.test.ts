import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { HostLanActionRequest } from '@qiandu/shared';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';
import { createQianduServer } from '../../server/src/http/server.ts';
import { createHostLanStore } from '../../server/src/system/host-lan-store.ts';

function hasBrowser(): boolean {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

describe.skipIf(!hasBrowser())('DesktopLanToggle Chromium E2E', () => {
  let dataDir: string;
  let webDistDir: string;
  let apiServer: ReturnType<typeof createQianduServer>;
  let apiPort: number;
  let viteServer: ViteDevServer;
  let browser: CdpBrowser;
  const hostLanStore = createHostLanStore();
  const receivedActions: HostLanActionRequest[] = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(`${tmpdir()}/qiandu-lan-toggle-e2e-data-`);
    webDistDir = mkdtempSync(`${tmpdir()}/qiandu-lan-toggle-e2e-web-`);
    hostLanStore.onAction((req) => {
      receivedActions.push(req);
    });

    apiServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'none',
      hostLanStore,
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
          name: 'desktop-lan-toggle-test',
          configureServer(instance) {
            instance.middlewares.use('/v1', (req, res, next) => {
              const proxyReq = httpRequest(
                {
                  hostname: '127.0.0.1',
                  port: apiPort,
                  path: `/v1${req.url ?? ''}`,
                  method: req.method ?? 'GET',
                  headers: req.headers,
                },
                (upstream) => {
                  res.statusCode = upstream.statusCode ?? 502;
                  for (const [key, value] of Object.entries(upstream.headers)) {
                    if (value !== undefined) {
                      res.setHeader(key, value);
                    }
                  }
                  upstream.pipe(res);
                },
              );
              proxyReq.on('error', next);
              req.pipe(proxyReq);
            });

            instance.middlewares.use('/lan-toggle-test', (req, res) => {
              res.setHeader('content-type', 'text/html; charset=utf-8');
              void instance
                .transformIndexHtml(
                  req.url ?? '/lan-toggle-test',
                  '<!doctype html><html lang="zh-CN"><body><main></main><script type="module" src="/test/desktop-lan-toggle-fixture.tsx"></script></body></html>',
                )
                .then((html) => res.end(html));
            });
          },
        },
      ],
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    });
    await viteServer.listen();
    browser = await CdpBrowser.launch({ width: 1280, height: 800 });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    await viteServer?.close();
    await apiServer?.stop();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    if (webDistDir) rmSync(webDistDir, { recursive: true, force: true });
  });

  it('hides the desktop LAN toggle when host reports supported:false', async () => {
    hostLanStore.set({
      supported: false,
      enabled: false,
      restarting: false,
      requiresPasswordSetup: false,
      lastError: null,
    });
    const baseUrl = viteServer.resolvedUrls!.local[0]!;
    await browser.navigate(`${baseUrl}lan-toggle-test?mode=panel`);
    await browser.waitFor(
      'settings panel rendered',
      `document.body.innerText.includes('访问与隐私') && document.body.innerText.includes('全局 AI 总开关')`,
      10_000,
    );
    const hasToggle = await browser.evaluate<boolean>(
      `!!document.querySelector('section[aria-label="局域网扫码访问设置"]')`,
    );
    expect(hasToggle).toBe(false);

    await browser.navigate(`${baseUrl}lan-toggle-test?mode=modal`);
    await browser.waitFor(
      'modal CLI loopback fallback rendered',
      `document.body.innerText.includes('QIANDU_HOST=0.0.0.0')`,
      10_000,
    );
    const modalHasToggle = await browser.evaluate<boolean>(
      `!!document.querySelector('section[aria-label="局域网扫码访问设置"]')`,
    );
    expect(modalHasToggle).toBe(false);
  }, 30_000);

  it('guides first-time password setup with Windows Firewall tip and updates state across restart', async () => {
    receivedActions.length = 0;
    hostLanStore.set({
      supported: true,
      enabled: false,
      restarting: false,
      requiresPasswordSetup: true,
      lastError: null,
    });
    const baseUrl = viteServer.resolvedUrls!.local[0]!;
    await browser.navigate(`${baseUrl}lan-toggle-test?mode=panel`);
    await browser.waitFor(
      'desktop LAN toggle visible',
      `document.body.innerText.includes('开启局域网扫码访问')`,
      10_000,
    );

    await browser.evaluate<void>(
      `[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('开启局域网扫码访问')).click()`,
    );
    await browser.waitFor(
      'password setup form and firewall hint visible',
      `document.body.innerText.includes('Windows 防火墙') && document.querySelectorAll('section[aria-label="局域网扫码访问设置"] input[type="password"]').length === 2`,
      10_000,
    );

    const password = 'BrowserLanPassword123!';
    await browser.evaluate<void>(`(() => {
      const inputs = document.querySelectorAll('section[aria-label="局域网扫码访问设置"] input[type="password"]');
      const setVal = (el, v) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal(inputs[0], ${JSON.stringify(password)});
      setVal(inputs[1], ${JSON.stringify(password)});
      [...document.querySelectorAll('section[aria-label="局域网扫码访问设置"] button')].find((b) => b.textContent?.includes('保存密码并重启开启')).click();
    })()`);

    await browser.waitFor(
      'restarting state visible',
      `document.body.innerText.includes('正在重启本地服务切换监听模式')`,
      10_000,
    );
    expect(receivedActions).toEqual([{ action: 'enable', password }]);

    hostLanStore.set({
      supported: true,
      enabled: true,
      restarting: false,
      requiresPasswordSetup: false,
      lastError: null,
    });
    await browser.waitFor(
      'enabled state settled',
      `document.body.innerText.includes('局域网扫码访问已开启') && document.body.innerText.includes('关闭局域网访问')`,
      10_000,
    );
  }, 30_000);

  it('shows desktop LAN toggle banner inside pairing modal loopback warning when supported', async () => {
    hostLanStore.set({
      supported: true,
      enabled: false,
      restarting: false,
      requiresPasswordSetup: true,
      lastError: null,
    });
    const baseUrl = viteServer.resolvedUrls!.local[0]!;
    await browser.navigate(`${baseUrl}lan-toggle-test?mode=modal`);
    await browser.waitFor(
      'modal desktop LAN banner visible',
      `!!document.querySelector('[role="dialog"] section[aria-label="局域网扫码访问设置"]') && document.body.innerText.includes('开启局域网扫码访问')`,
      10_000,
    );
    const hasCliHint = await browser.evaluate<boolean>(
      `document.body.innerText.includes('QIANDU_HOST=0.0.0.0')`,
    );
    expect(hasCliHint).toBe(false);
  }, 30_000);
});
