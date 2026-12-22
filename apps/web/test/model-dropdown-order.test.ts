import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import {
  MODEL_API_ROUTES,
  createManualClock,
  type ModelResponse,
} from '@qiandu/shared';
import { createQianduServer } from '../../server/src/http/server.ts';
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
  'renders provider-first labels and aggregates models by provider then model priority in settings tier dropdowns and dialogue switcher',
  async () => {
    const dataDir = mkdtempSync(`${tmpdir()}/qiandu-model-dropdown-order-`);
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-20T09:00:00.000Z'),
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
      const postJson = async (path: string, body: unknown) => {
        const res = await fetch(`${url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(res.status, `POST ${path}`).toBeGreaterThanOrEqual(200);
        expect(res.status, `POST ${path}`).toBeLessThan(300);
        return res.json();
      };

      await postJson(MODEL_API_ROUTES.providers, {
        id: 'prov-alpha',
        displayName: 'Alpha Cloud',
        defaultProtocol: 'openai-chat',
        baseUrl: 'http://127.0.0.1:9101/v1',
      });
      await postJson(MODEL_API_ROUTES.providers, {
        id: 'prov-beta',
        displayName: 'Beta Studio',
        defaultProtocol: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:9102/v1',
      });

      const addModel = async (
        providerId: string,
        modelId: string,
        displayName: string,
        tier: 'standard' | 'deep',
        inputModalities: readonly ('text' | 'image')[] = ['text'],
      ) => {
        const created = (await postJson(MODEL_API_ROUTES.models, {
          providerId,
          modelId,
          displayName,
          tier,
          contextWindow: 128_000,
          maxOutput: 8_192,
          inputModalities,
        })) as ModelResponse;
        return created.model;
      };

      // Interleave creation order across providers so Beta models receive lower
      // model sortOrder than Alpha models.
      const betaStd1 = await addModel(
        'prov-beta',
        'beta-std-1',
        'Beta Std 1',
        'standard',
        ['text', 'image'],
      );
      await addModel('prov-alpha', 'alpha-std-1', 'Alpha Std 1', 'standard', [
        'text',
        'image',
      ]);
      await addModel('prov-beta', 'beta-std-2', 'Beta Std 2', 'standard');
      await addModel('prov-alpha', 'alpha-std-2', 'Alpha Std 2', 'standard');
      await addModel('prov-beta', 'beta-deep-1', 'Beta Deep 1', 'deep');
      await addModel('prov-alpha', 'alpha-deep-1', 'Alpha Deep 1', 'deep');

      await vite.listen();
      browser = await CdpBrowser.launch();
      await browser.setViewport(1280, 900);
      await browser.navigate(
        `${vite.resolvedUrls!.local[0]!}#/settings/models`,
      );
      await browser.waitFor(
        'tier routing dropdowns populated',
        `document.querySelectorAll('select[aria-label$="默认模型"]').length === 4 && document.querySelectorAll('select[aria-label="标准默认模型"] optgroup option').length === 6`,
        10_000,
      );

      const readTierSelect = (label: string) =>
        browser!.evaluate<{
          topOptions: string[];
          groups: Array<{ label: string; options: string[] }>;
        }>(`(() => {
          const select = document.querySelector('select[aria-label="${label}"]');
          const topOptions = [...select.children]
            .filter((el) => el.tagName === 'OPTION')
            .map((el) => el.textContent.trim());
          const groups = [...select.querySelectorAll('optgroup')].map((group) => ({
            label: group.label,
            options: [...group.querySelectorAll('option')].map((opt) => opt.textContent.trim()),
          }));
          return { topOptions, groups };
        })()`);

      // Standard tier: same-tier group pinned first, provider-first labels, Alpha before Beta.
      expect(await readTierSelect('标准默认模型')).toEqual({
        topOptions: ['自动选择同档模型'],
        groups: [
          {
            label: '★ 标准 · 同档',
            options: [
              'Alpha Cloud · Alpha Std 1',
              'Alpha Cloud · Alpha Std 2',
              'Beta Studio · Beta Std 1',
              'Beta Studio · Beta Std 2',
            ],
          },
          {
            label: '深度',
            options: [
              'Alpha Cloud · Alpha Deep 1',
              'Beta Studio · Beta Deep 1',
            ],
          },
        ],
      });

      // Vision tier: only image-capable models, provider-first and Alpha before Beta.
      expect(await readTierSelect('视觉默认模型')).toEqual({
        topOptions: ['自动选择同档模型'],
        groups: [
          {
            label: '标准',
            options: ['Alpha Cloud · Alpha Std 1', 'Beta Studio · Beta Std 1'],
          },
        ],
      });

      // Reorder Beta Studio above Alpha Cloud via the live UI button; dropdowns
      // should immediately re-aggregate Beta Studio ahead of Alpha Cloud.
      await browser.evaluate(
        `document.querySelector('button[aria-label="上移接入点 Beta Studio"]').click()`,
      );
      await browser.waitFor(
        'standard dropdown re-aggregated after provider reorder',
        `document.querySelector('select[aria-label="标准默认模型"] optgroup option')?.textContent?.trim() === 'Beta Studio · Beta Std 1'`,
        5_000,
      );
      expect(await readTierSelect('标准默认模型')).toEqual({
        topOptions: ['自动选择同档模型'],
        groups: [
          {
            label: '★ 标准 · 同档',
            options: [
              'Beta Studio · Beta Std 1',
              'Beta Studio · Beta Std 2',
              'Alpha Cloud · Alpha Std 1',
              'Alpha Cloud · Alpha Std 2',
            ],
          },
          {
            label: '深度',
            options: [
              'Beta Studio · Beta Deep 1',
              'Alpha Cloud · Alpha Deep 1',
            ],
          },
        ],
      });

      // Bind standard tier default to Beta Std 1, then open Free Dialogue drawer
      // and verify default label + option naming & provider aggregation.
      await browser.evaluate(`(() => {
        const select = document.querySelector('select[aria-label="标准默认模型"]');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, ${JSON.stringify(`model:${betaStd1.id}`)});
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await browser.waitFor(
        'standard default binding saved',
        `!document.querySelector('select[aria-label="标准默认模型"]').disabled && document.querySelector('select[aria-label="标准默认模型"]').value === ${JSON.stringify(`model:${betaStd1.id}`)}`,
        5_000,
      );

      await browser.evaluate(
        `document.querySelector('button[aria-label="自由对话"]').click()`,
      );
      await browser.waitFor(
        'dialogue model switcher loaded',
        `document.querySelectorAll('select[aria-label="对话模型"] option').length === 7`,
        10_000,
      );

      const dialogueOptions = await browser.evaluate<string[]>(`
        [...document.querySelectorAll('select[aria-label="对话模型"] option')].map((opt) => opt.textContent.trim())
      `);
      expect(dialogueOptions).toEqual([
        '默认 · Beta Studio · Beta Std 1',
        'Beta Studio · Beta Std 1',
        'Beta Studio · Beta Std 2',
        'Beta Studio · Beta Deep 1',
        'Alpha Cloud · Alpha Std 1',
        'Alpha Cloud · Alpha Std 2',
        'Alpha Cloud · Alpha Deep 1',
      ]);
    } finally {
      await browser?.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  45_000,
);
