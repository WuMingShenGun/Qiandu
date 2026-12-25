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
  'renders model-first labels, searchable tier comboboxes with keyboard nav, and native dialogue switcher aggregated by provider priority',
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
        'tier routing combobox triggers populated',
        `document.querySelectorAll('button[aria-label$="默认模型"]').length === 4 && document.querySelectorAll('select[aria-label$="默认模型"]').length === 0`,
        10_000,
      );

      const readTierCombobox = async (label: string) => {
        await browser!.evaluate(
          `document.querySelector('button[aria-label="${label}"]').click()`,
        );
        await browser!.waitFor(
          `${label} search input auto-focused`,
          `document.activeElement === document.querySelector('input[aria-label="搜索${label}"]')`,
          5_000,
        );
        const snapshot = await browser!.evaluate<{
          topOptions: string[];
          groups: Array<{ label: string; options: string[] }>;
        }>(`(() => {
          const listbox = document.querySelector('[role="listbox"][aria-label="${label}候选项"]');
          const topOptions = [...listbox.children]
            .filter((el) => el.getAttribute('role') === 'option')
            .map((el) => el.querySelector('[data-option-label]')?.textContent?.trim() ?? '');
          const groups = [...listbox.querySelectorAll('[role="group"]')].map((group) => ({
            label: group.querySelector('[data-group-label]')?.textContent?.trim() ?? '',
            options: [...group.querySelectorAll('[role="option"]')].map(
              (opt) => opt.querySelector('[data-option-label]')?.textContent?.trim() ?? '',
            ),
          }));
          return { topOptions, groups };
        })()`);
        await browser!.evaluate(`(() => {
          const input = document.querySelector('input[aria-label="搜索${label}"]');
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        })()`);
        await browser!.waitFor(
          `${label} closed on Escape and returned focus to trigger`,
          `!document.querySelector('[role="listbox"][aria-label="${label}候选项"]') && document.activeElement === document.querySelector('button[aria-label="${label}"]')`,
          5_000,
        );
        return snapshot;
      };

      const typeSearchQuery = (label: string, value: string) =>
        browser!.evaluate(`(() => {
          const input = document.querySelector('input[aria-label="搜索${label}"]');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);

      // Standard tier: same-tier group pinned first, model-first labels, Alpha before Beta.
      expect(await readTierCombobox('标准默认模型')).toEqual({
        topOptions: ['自动选择同档模型'],
        groups: [
          {
            label: '★ 标准 · 同档',
            options: [
              'Alpha Std 1 · Alpha Cloud',
              'Alpha Std 2 · Alpha Cloud',
              'Beta Std 1 · Beta Studio',
              'Beta Std 2 · Beta Studio',
            ],
          },
          {
            label: '深度',
            options: [
              'Alpha Deep 1 · Alpha Cloud',
              'Beta Deep 1 · Beta Studio',
            ],
          },
        ],
      });

      // Vision tier: only image-capable models, model-first and Alpha before Beta.
      expect(await readTierCombobox('视觉默认模型')).toEqual({
        topOptions: ['自动选择同档模型'],
        groups: [
          {
            label: '标准',
            options: ['Alpha Std 1 · Alpha Cloud', 'Beta Std 1 · Beta Studio'],
          },
        ],
      });

      // Reorder Beta Studio above Alpha Cloud via the live UI button; combobox
      // should immediately re-aggregate Beta Studio ahead of Alpha Cloud.
      await browser.evaluate(
        `document.querySelector('button[aria-label="上移接入点 Beta Studio"]').click()`,
      );
      await browser.waitFor(
        'standard combobox re-aggregated after provider reorder',
        `document.querySelector('button[aria-label="上移接入点 Beta Studio"]')?.disabled === true && !document.querySelector('button[aria-label="标准默认模型"]')?.disabled`,
        5_000,
      );
      expect(await readTierCombobox('标准默认模型')).toEqual({
        topOptions: ['自动选择同档模型'],
        groups: [
          {
            label: '★ 标准 · 同档',
            options: [
              'Beta Std 1 · Beta Studio',
              'Beta Std 2 · Beta Studio',
              'Alpha Std 1 · Alpha Cloud',
              'Alpha Std 2 · Alpha Cloud',
            ],
          },
          {
            label: '深度',
            options: [
              'Beta Deep 1 · Beta Studio',
              'Alpha Deep 1 · Alpha Cloud',
            ],
          },
        ],
      });

      // Verify multi-keyword case-insensitive search (display name, model ID, provider),
      // empty state, outside-click/blur close, and keyboard ArrowDown + Enter selection.
      await browser.evaluate(
        `document.querySelector('button[aria-label="标准默认模型"]').click()`,
      );
      await browser.waitFor(
        'search input focused for keyword test',
        `document.activeElement === document.querySelector('input[aria-label="搜索标准默认模型"]')`,
        5_000,
      );

      const readVisibleOptionLabels = () =>
        browser!.evaluate<string[]>(`
          [...document.querySelectorAll('[role="listbox"][aria-label="标准默认模型候选项"] [role="option"] [data-option-label]')]
            .map((el) => el.textContent.trim())
        `);

      // Cross-field multi-keyword match: provider + model number
      await typeSearchQuery('标准默认模型', 'alpha 2');
      await browser.waitFor(
        'alpha 2 filter applied',
        `document.querySelectorAll('[role="listbox"][aria-label="标准默认模型候选项"] [role="option"]').length === 1`,
        3_000,
      );
      expect(await readVisibleOptionLabels()).toEqual([
        'Alpha Std 2 · Alpha Cloud',
      ]);

      // Model ID match
      await typeSearchQuery('标准默认模型', 'beta-deep-1');
      await browser.waitFor(
        'beta-deep-1 filter applied',
        `document.querySelector('[role="listbox"][aria-label="标准默认模型候选项"] [role="option"] [data-option-label]')?.textContent?.trim() === 'Beta Deep 1 · Beta Studio'`,
        3_000,
      );

      // Empty state
      await typeSearchQuery('标准默认模型', 'nonexistent-keyword');
      await browser.waitFor(
        'empty state shown for unmatched search',
        `document.querySelector('[role="listbox"][aria-label="标准默认模型候选项"] [role="status"]')?.textContent?.includes('没有匹配的模型')`,
        3_000,
      );

      // Blur / outside click closes combobox
      await browser.evaluate(
        `document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`,
      );
      await browser.waitFor(
        'combobox closed on outside click',
        `!document.querySelector('[role="listbox"][aria-label="标准默认模型候选项"]')`,
        3_000,
      );

      // Reopen, filter to Beta Std, navigate with ArrowDown/ArrowUp, select Beta Std 1 via Enter
      await browser.evaluate(
        `document.querySelector('button[aria-label="标准默认模型"]').click()`,
      );
      await browser.waitFor(
        'combobox reopened',
        `document.activeElement === document.querySelector('input[aria-label="搜索标准默认模型"]')`,
        5_000,
      );
      await typeSearchQuery('标准默认模型', 'beta std');
      await browser.waitFor(
        'two Beta Std options shown',
        `document.querySelectorAll('[role="listbox"][aria-label="标准默认模型候选项"] [role="option"]').length === 2`,
        3_000,
      );
      await browser.evaluate(`(() => {
        const input = document.querySelector('input[aria-label="搜索标准默认模型"]');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      })()`);
      await browser.waitFor(
        'second option highlighted via ArrowDown',
        `document.querySelector('[role="option"][data-active="true"] [data-option-label]')?.textContent?.trim() === 'Beta Std 2 · Beta Studio'`,
        3_000,
      );
      await browser.evaluate(`(() => {
        const input = document.querySelector('input[aria-label="搜索标准默认模型"]');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      })()`);
      await browser.waitFor(
        'first option highlighted again via ArrowUp',
        `document.querySelector('[role="option"][data-active="true"] [data-option-label]')?.textContent?.trim() === 'Beta Std 1 · Beta Studio'`,
        3_000,
      );
      await browser.evaluate(`(() => {
        const input = document.querySelector('input[aria-label="搜索标准默认模型"]');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      })()`);
      await browser.waitFor(
        'standard default binding saved via keyboard Enter',
        `(() => {
          const btn = document.querySelector('button[aria-label="标准默认模型"]');
          return !!btn && !btn.disabled && btn.getAttribute('data-value') === ${JSON.stringify(`model:${betaStd1.id}`)} && btn.textContent.trim() === 'Beta Std 1 · Beta Studio';
        })()`,
        5_000,
      );

      // Open Free Dialogue drawer and verify native <select> (no search input)
      // plus model-first default label + option naming & provider aggregation.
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
        'Beta Std 1（默认） · Beta Studio',
        'Beta Std 1 · Beta Studio',
        'Beta Std 2 · Beta Studio',
        'Beta Deep 1 · Beta Studio',
        'Alpha Std 1 · Alpha Cloud',
        'Alpha Std 2 · Alpha Cloud',
        'Alpha Deep 1 · Alpha Cloud',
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
