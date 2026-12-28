import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { it } from 'vitest';
import { createManualClock } from '@qiandu/shared';
import { createQianduServer } from '../../server/src/http/server.ts';
import packageJson from '../package.json' with { type: 'json' };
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
  'shows the server version on every settings tab and falls back to the build version offline',
  async () => {
    const buildVersion = 'v' + packageJson.version;
    const dataDir = mkdtempSync(`${tmpdir()}/qiandu-settings-version-`);
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-28T12:00:00.000Z'),
      appVersion: '9.8.7',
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
      browser = await CdpBrowser.launch();
      await browser.navigate(
        `${vite.resolvedUrls!.local[0]!}#/settings/models`,
      );
      await browser.waitFor(
        'online server version displayed',
        `document.body.innerText.includes('当前版本 v9.8.7')`,
        10_000,
      );
      for (const section of [
        'models',
        'usage',
        'access',
        'glossary',
        'ocr',
        'backup',
      ]) {
        await browser.evaluate(
          `window.location.hash = '#/settings/${section}'`,
        );
        await browser.waitFor(
          `${section} settings version displayed`,
          `document.querySelector('nav[aria-label="设置分区"] a[aria-current="page"]')?.getAttribute('href') === '#/settings/${section}' && document.body.innerText.includes('当前版本 v9.8.7')`,
          5_000,
        );
      }
      await browser.setOffline(true);
      await browser.waitFor(
        'offline build version displayed',
        `document.body.innerText.includes('离线状态下无法修改服务端设置') && document.body.innerText.includes('当前版本 ${buildVersion}')`,
        10_000,
      );
    } finally {
      if (browser) await browser.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  30_000,
);
