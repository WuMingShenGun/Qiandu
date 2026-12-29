import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { CreatePairTokenResponse } from '@qiandu/shared';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';
import { createQianduServer } from '../../server/src/http/server.ts';
import { buildQrSvgPath } from '../src/lib/qr-svg.ts';

function hasBrowser(): boolean {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

function makeIpv4(a: number, b: number, c: number, d: number): string {
  return `${a}.${b}.${c}.${d}`;
}

interface Rect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

describe.skipIf(!hasBrowser())('DevicePairingModal Chromium E2E', () => {
  const wslIp = makeIpv4(172, 24, 160, 1);
  const clashIp = makeIpv4(198, 18, 0, 2);
  const wifiIp = makeIpv4(192, 168, 50, 12);
  const ethIp = makeIpv4(10, 0, 2, 15);
  const ownerPassword = 'test-owner-password-123';

  let dataDir: string;
  let webDistDir: string;
  let apiServer: ReturnType<typeof createQianduServer>;
  let apiPort: number;
  let viteServer: ViteDevServer;
  let browser: CdpBrowser;
  const pairTokensIssued: Array<{
    readonly targetOrigin: string;
    readonly tlsMode: string;
    readonly pairingUrl: string;
  }> = [];

  beforeAll(async () => {
    dataDir = mkdtempSync(`${tmpdir()}/qiandu-pairing-e2e-data-`);
    webDistDir = mkdtempSync(`${tmpdir()}/qiandu-pairing-e2e-web-`);

    apiServer = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir,
      authMode: 'password',
      ownerPassword,
      externalHttpsUrl: 'https://reader.example.com',
      purgeSweepIntervalMs: 0,
      acpUsageRefreshIntervalMs: 0,
      httpCloseGraceMs: 100,
      localTlsCa: {
        listLanNetworkInterfaces: () => [
          { name: 'vEthernet (WSL)', address: wslIp },
          { name: 'Meta Tunnel', address: clashIp },
          { name: '以太网', address: ethIp },
          { name: 'Wi-Fi', address: wifiIp },
        ],
      },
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
          name: 'device-pairing-modal-test',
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
                    const resChunks: Buffer[] = [];
                    upstream.on('data', (chunk: Buffer) =>
                      resChunks.push(chunk),
                    );
                    upstream.on('end', () => {
                      const responseBuf = Buffer.concat(resChunks);
                      if (
                        method === 'POST' &&
                        req.url?.startsWith('/auth/pair-token') &&
                        upstream.statusCode === 200
                      ) {
                        const reqPayload = JSON.parse(
                          body.toString('utf8'),
                        ) as {
                          targetOrigin: string;
                          tlsMode: string;
                        };
                        const resPayload = JSON.parse(
                          responseBuf.toString('utf8'),
                        ) as CreatePairTokenResponse;
                        pairTokensIssued.push({
                          targetOrigin: reqPayload.targetOrigin,
                          tlsMode: reqPayload.tlsMode,
                          pairingUrl: resPayload.pairingUrl,
                        });
                      }
                      res.statusCode = upstream.statusCode ?? 502;
                      for (const [key, value] of Object.entries(
                        upstream.headers,
                      )) {
                        if (
                          value !== undefined &&
                          key !== 'content-encoding' &&
                          key !== 'content-length'
                        ) {
                          res.setHeader(key, value);
                        }
                      }
                      res.end(responseBuf);
                    });
                  },
                );
                proxyReq.on('error', next);
                if (body.length > 0) proxyReq.write(body);
                proxyReq.end();
              });
            });

            instance.middlewares.use('/pairing-test', (_req, res) => {
              res.setHeader('content-type', 'text/html; charset=utf-8');
              void instance
                .transformIndexHtml(
                  '/pairing-test',
                  '<!doctype html><html lang="zh-CN"><body><main></main><script type="module" src="/test/device-pairing-modal-fixture.tsx"></script></body></html>',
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

  it('portals the pairing modal out of the frosted topbar and syncs both QRs when switching LAN IP', async () => {
    const baseUrl = viteServer.resolvedUrls!.local[0]!;
    await browser.navigate(`${baseUrl}pairing-test`);
    await browser.waitFor(
      'topbar pairing trigger ready',
      `!!document.querySelector('header button') && document.body.innerText.includes('扫码连接')`,
      10_000,
    );

    const loginStatus = await browser.evaluate<number>(
      `fetch('/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: ${JSON.stringify(ownerPassword)} }),
      }).then((r) => r.status)`,
    );
    expect(loginStatus).toBe(200);

    await browser.evaluate<void>(
      `[...document.querySelectorAll('header button')].find((b) => b.textContent?.includes('扫码连接')).click()`,
    );
    await browser.waitFor(
      'pairing dialog visible',
      `!!document.querySelector('[role="dialog"]') && document.querySelector('[role="dialog"]').innerText.includes('手机 / 平板扫码连接')`,
      10_000,
    );

    // Mounted at document.body (outside sticky backdrop-blur header).
    const mountCheck = await browser.evaluate<{
      parentIsBody: boolean;
      insideHeader: boolean;
      overlayRect: Rect;
      viewportW: number;
      viewportH: number;
    }>(`(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const r = dialog.getBoundingClientRect();
      return {
        parentIsBody: dialog.parentElement === document.body,
        insideHeader: !!dialog.closest('header'),
        overlayRect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
      };
    })()`);
    expect(mountCheck.parentIsBody).toBe(true);
    expect(mountCheck.insideHeader).toBe(false);
    expect(mountCheck.overlayRect.left).toBeLessThanOrEqual(0);
    expect(mountCheck.overlayRect.top).toBeLessThanOrEqual(0);
    expect(mountCheck.overlayRect.right).toBeGreaterThanOrEqual(
      mountCheck.viewportW,
    );
    expect(mountCheck.overlayRect.bottom).toBeGreaterThanOrEqual(
      mountCheck.viewportH,
    );

    // Switch to Track B (local_ca_https) to inspect both QRs and multi-IP selector.
    await browser.evaluate<void>(
      `[...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.includes('局域网内置根证书 HTTPS')).click()`,
    );
    await browser.waitFor(
      'LAN IP selector and both QRs rendered',
      `!!document.querySelector('[role="dialog"] select[aria-label="选择局域网地址"]') &&
       !!document.querySelector('[role="dialog"] svg[aria-label="设备扫码配对二维码"] path') &&
       !!document.querySelector('[role="dialog"] svg[aria-label="iOS 根证书描述文件二维码"] path')`,
      10_000,
    );

    // Check title, close button, and all 3 track buttons fit completely inside the viewport.
    const geometry = await browser.evaluate<{
      viewportW: number;
      viewportH: number;
      rects: Record<string, Rect>;
    }>(`(() => {
      const toRect = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const dialog = document.querySelector('[role="dialog"]');
      const buttons = [...dialog.querySelectorAll('button')];
      const findBtn = (text) => buttons.find((b) => b.textContent?.includes(text));
      return {
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        rects: {
          title: toRect(dialog.querySelector('h2')),
          close: toRect(dialog.querySelector('button[aria-label="关闭扫码连接弹窗"]')),
          trackA: toRect(findBtn('Tailscale / 反代 HTTPS')),
          trackB: toRect(findBtn('局域网内置根证书 HTTPS')),
          trackC: toRect(findBtn('裸 HTTP 在线快连')),
        },
      };
    })()`);
    for (const rect of Object.values(geometry.rects)) {
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.height).toBeGreaterThan(0);
      expect(rect.left).toBeGreaterThanOrEqual(0);
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.right).toBeLessThanOrEqual(geometry.viewportW);
      expect(rect.bottom).toBeLessThanOrEqual(geometry.viewportH);
    }

    const expectedInitialMobileconfig = `http://${wifiIp}:${apiPort}/v1/system/local-ca.mobileconfig`;
    const expectedInitialCrt = `http://${wifiIp}:${apiPort}/v1/system/local-ca.crt`;

    const initial = await browser.evaluate<{
      selectedValue: string;
      options: string[];
      loginQrPath: string;
      certQrPath: string;
      mobileconfigHref: string;
      crtHref: string;
    }>(`(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const select = dialog.querySelector('select[aria-label="选择局域网地址"]');
      const links = [...dialog.querySelectorAll('a')];
      return {
        selectedValue: select.value,
        options: [...select.options].map((o) => o.textContent),
        loginQrPath: dialog.querySelector('svg[aria-label="设备扫码配对二维码"] path').getAttribute('d'),
        certQrPath: dialog.querySelector('svg[aria-label="iOS 根证书描述文件二维码"] path').getAttribute('d'),
        mobileconfigHref: links.find((a) => a.href.includes('mobileconfig')).href,
        crtHref: links.find((a) => a.href.includes('local-ca.crt')).href,
      };
    })()`);

    expect(initial.selectedValue).toBe('0');
    expect(initial.options).toEqual([
      `${wifiIp}:${apiPort}`,
      `${ethIp}:${apiPort}`,
      `${wslIp}:${apiPort}`,
      `${clashIp}:${apiPort}`,
    ]);
    expect(initial.mobileconfigHref).toBe(expectedInitialMobileconfig);
    expect(initial.crtHref).toBe(expectedInitialCrt);
    expect(initial.certQrPath).toBe(
      buildQrSvgPath(expectedInitialMobileconfig, 3).d,
    );
    const initialToken = pairTokensIssued.at(-1)!;
    expect(initialToken.targetOrigin).toBe(`https://${wifiIp}:${apiPort}`);
    expect(initial.loginQrPath).toBe(
      buildQrSvgPath(initialToken.pairingUrl, 3).d,
    );

    const tokenCountBeforeSwitch = pairTokensIssued.length;

    // Switch dropdown to the second ranked LAN IP (ethIp).
    await browser.evaluate<void>(`(() => {
      const select = document.querySelector('[role="dialog"] select[aria-label="选择局域网地址"]');
      select.value = '1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);

    const expectedNextMobileconfig = `http://${ethIp}:${apiPort}/v1/system/local-ca.mobileconfig`;
    const expectedNextCrt = `http://${ethIp}:${apiPort}/v1/system/local-ca.crt`;

    // Wait for both cert link/QR and newly issued login QR to settle.
    await browser.waitFor(
      'second LAN IP pair token and QRs settled',
      `(() => {
        const dialog = document.querySelector('[role="dialog"]');
        const links = [...dialog.querySelectorAll('a')];
        const mc = links.find((a) => a.href.includes('mobileconfig'))?.href;
        const loginPath = dialog.querySelector('svg[aria-label="设备扫码配对二维码"] path')?.getAttribute('d');
        const certPath = dialog.querySelector('svg[aria-label="iOS 根证书描述文件二维码"] path')?.getAttribute('d');
        return mc === ${JSON.stringify(expectedNextMobileconfig)} && !!loginPath && !!certPath && loginPath !== ${JSON.stringify(initial.loginQrPath)};
      })()`,
      10_000,
    );

    const next = await browser.evaluate<{
      loginQrPath: string;
      certQrPath: string;
      mobileconfigHref: string;
      crtHref: string;
    }>(`(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const links = [...dialog.querySelectorAll('a')];
      return {
        loginQrPath: dialog.querySelector('svg[aria-label="设备扫码配对二维码"] path').getAttribute('d'),
        certQrPath: dialog.querySelector('svg[aria-label="iOS 根证书描述文件二维码"] path').getAttribute('d'),
        mobileconfigHref: links.find((a) => a.href.includes('mobileconfig')).href,
        crtHref: links.find((a) => a.href.includes('local-ca.crt')).href,
      };
    })()`);

    expect(pairTokensIssued.length).toBeGreaterThan(tokenCountBeforeSwitch);
    const nextToken = pairTokensIssued.at(-1)!;
    expect(nextToken.targetOrigin).toBe(`https://${ethIp}:${apiPort}`);
    expect(nextToken.tlsMode).toBe('local_ca_https');

    expect(next.mobileconfigHref).toBe(expectedNextMobileconfig);
    expect(next.crtHref).toBe(expectedNextCrt);
    expect(next.certQrPath).toBe(buildQrSvgPath(expectedNextMobileconfig, 3).d);
    expect(next.certQrPath).not.toBe(initial.certQrPath);
    expect(next.loginQrPath).toBe(buildQrSvgPath(nextToken.pairingUrl, 3).d);
    expect(next.loginQrPath).not.toBe(initial.loginQrPath);
  }, 30_000);
});
