import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import {
  ACP_API_ROUTES,
  API_ROUTES,
  COGNITIVE_API_ROUTES,
  MODEL_API_ROUTES,
  createManualClock,
  type CapabilitiesResponse,
  type ModelCatalogEntry,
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

const DOM_HELPERS = `
const one = (selector, scope = document) => scope.querySelector(selector);
const all = (selector, scope = document) => [...scope.querySelectorAll(selector)];
const button = (text, scope = document) =>
  all('button:not(:disabled)', scope).find((el) => el.innerText.includes(text));
const inputByLabel = (text, scope = document) =>
  all('label', scope)
    .find((el) => el.textContent.includes(text))
    ?.querySelector('input,select,textarea');
function fill(el, value) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
  for (const name of ['input', 'change']) {
    el.dispatchEvent(new Event(name, { bubbles: true }));
  }
}
`;

async function startUpstreamModelsStub() {
  let upstreamHits = 0;
  const httpServer = createHttpServer((req, res) => {
    if (req.url === '/v1/models') {
      upstreamHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'discovered-model-x', name: 'Discovered Model X' },
            { id: 'alpha-unverified', name: 'Alpha Unverified' },
          ],
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((resolveListen) =>
    httpServer.listen(0, '127.0.0.1', resolveListen),
  );
  const address = httpServer.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind upstream stub');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    getUpstreamHits: () => upstreamHits,
    close: () =>
      new Promise<void>((resolveClose) =>
        httpServer.close(() => resolveClose()),
      ),
  };
}

it.skipIf(!browserAvailable())(
  'unifies prominent manage-models buttons, inline accordion edit/confirm, and collapsed add form across HTTP and ACP providers',
  async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'qiandu-model-catalog-e2e-'));
    const upstream = await startUpstreamModelsStub();
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-22T10:00:00.000Z'),
      appVersion: 'test',
    });
    const { url } = await server.start();
    const vite = await createServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir: resolve(dataDir, 'vite'),
      server: {
        host: '127.0.0.1',
        port: 0,
        hmr: false,
        proxy: { '/v1': { target: url, changeOrigin: false } },
      },
    });

    let browser: CdpBrowser | undefined;
    try {
      const httpProviderRes = await fetch(
        `${url}${MODEL_API_ROUTES.providers}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            displayName: 'HTTP 主接入点',
            defaultProtocol: 'openai-chat',
            baseUrl: upstream.baseUrl,
            apiKey: 'sk-test-catalog-key-123456',
          }),
        },
      );
      expect(httpProviderRes.status).toBe(201);

      const acpProviderRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          driver: 'agy',
          displayName: 'ACP 托管接入点',
        }),
      });
      expect(acpProviderRes.status).toBe(201);

      await vite.listen();
      browser = await CdpBrowser.launch();
      await browser.navigate(`${vite.resolvedUrls!.local[0]}#/settings/models`);

      // 1. Both HTTP and ACP cards render unified prominent manage-models buttons with count (0)
      await browser.waitFor(
        'both HTTP and ACP manage-models buttons ready',
        `!!document.querySelector('[aria-label="管理模型 HTTP 主接入点"]:enabled') &&
         !!document.querySelector('[aria-label="管理模型 ACP 托管接入点"]:enabled')`,
        10_000,
      );

      const buttonStyles = await browser.evaluate<{
        httpText: string;
        acpText: string;
        httpExpanded: string | null;
        acpExpanded: string | null;
        httpBg: string;
        acpBg: string;
        httpBorderWidth: string;
        acpBorderWidth: string;
        httpSvgCount: number;
        acpSvgCount: number;
      }>(`(() => {
        const httpBtn = document.querySelector('[aria-label="管理模型 HTTP 主接入点"]');
        const acpBtn = document.querySelector('[aria-label="管理模型 ACP 托管接入点"]');
        const httpStyle = getComputedStyle(httpBtn);
        const acpStyle = getComputedStyle(acpBtn);
        return {
          httpText: httpBtn.innerText.trim(),
          acpText: acpBtn.innerText.trim(),
          httpExpanded: httpBtn.getAttribute('aria-expanded'),
          acpExpanded: acpBtn.getAttribute('aria-expanded'),
          httpBg: httpStyle.backgroundColor,
          acpBg: acpStyle.backgroundColor,
          httpBorderWidth: httpStyle.borderTopWidth,
          acpBorderWidth: acpStyle.borderTopWidth,
          httpSvgCount: httpBtn.querySelectorAll('svg').length,
          acpSvgCount: acpBtn.querySelectorAll('svg').length,
        };
      })()`);

      expect(buttonStyles.httpText).toBe('管理模型（0）');
      expect(buttonStyles.acpText).toBe('管理模型（0）');
      expect(buttonStyles.httpExpanded).toBe('false');
      expect(buttonStyles.acpExpanded).toBe('false');
      expect(buttonStyles.httpBg).toBe(buttonStyles.acpBg);
      expect(buttonStyles.httpBg).not.toBe('rgba(0, 0, 0, 0)');
      expect(buttonStyles.httpBorderWidth).toBe('1px');
      expect(buttonStyles.acpBorderWidth).toBe('1px');
      expect(buttonStyles.httpSvgCount).toBe(2);
      expect(buttonStyles.acpSvgCount).toBe(2);

      // Expand & collapse ACP card: top add form defaults to collapsed
      await browser.evaluate(
        `document.querySelector('[aria-label="管理模型 ACP 托管接入点"]').click()`,
      );
      await browser.waitFor(
        'ACP catalog expanded with collapsed add form',
        `(() => {
          const btn = document.querySelector('[aria-label="管理模型 ACP 托管接入点"]');
          const cat = document.querySelector('[aria-label="ACP 托管接入点 的模型"]');
          return btn?.getAttribute('aria-expanded') === 'true' &&
            btn.innerText.includes('收起模型') &&
            !!cat &&
            cat.innerText.includes('+ 添加模型') &&
            cat.querySelectorAll('form').length === 0;
        })()`,
        5000,
      );

      // 2. Expand HTTP card -> top add form defaults to collapsed; add first model
      await browser.evaluate(
        `document.querySelector('[aria-label="管理模型 HTTP 主接入点"]').click()`,
      );
      await browser.waitFor(
        'HTTP catalog expanded with collapsed add form',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          return !!cat && cat.innerText.includes('+ 添加模型') && cat.querySelectorAll('form').length === 0;
        })()`,
        5000,
      );

      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        button('+ 添加模型', cat).click();
      })()`);
      await browser.waitFor(
        'top add-model form opened',
        `!!document.querySelector('[aria-label="添加模型 HTTP 主接入点"]')`,
        5000,
      );

      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const form = one('[aria-label="添加模型 HTTP 主接入点"]');
        fill(inputByLabel('Model ID', form), 'alpha-unverified');
        button('添加模型', form).click();
      })()`);
      await browser.waitFor(
        'alpha-unverified added and top form collapsed',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          return !!cat &&
            cat.innerText.includes('alpha-unverified') &&
            cat.innerText.includes('确认参数') &&
            cat.querySelectorAll('form').length === 0 &&
            cat.innerText.includes('+ 添加模型');
        })()`,
        5000,
      );

      // 3. Click 确认参数 -> inline confirm/edit form opens INSIDE that card's <li>
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        const row = all('li', cat).find((el) => el.innerText.includes('alpha-unverified'));
        button('确认参数', row).click();
      })()`);
      await browser.waitFor(
        'inline confirm form rendered inside alpha-unverified card',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          const row = [...cat.querySelectorAll('li')].find((el) => el.innerText.includes('alpha-unverified'));
          return cat.querySelectorAll('form').length === 1 &&
            row?.querySelectorAll('form').length === 1 &&
            row.innerText.includes('确认并启用');
        })()`,
        5000,
      );

      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        const row = all('li', cat).find((el) => el.innerText.includes('alpha-unverified'));
        const form = one('form', row);
        fill(inputByLabel('显示名（可选）', form), 'Alpha Verified');
        fill(inputByLabel('上下文长度', form), '64000');
        button('确认并启用', form).click();
      })()`);
      await browser.waitFor(
        'alpha model confirmed, enabled, updated, and inline form closed',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          const row = [...cat.querySelectorAll('li')].find((el) => el.innerText.includes('Alpha Verified'));
          return !!row &&
            row.innerText.includes('manual') &&
            row.innerText.includes('已启用') &&
            row.innerText.includes('64,000') &&
            cat.querySelectorAll('form').length === 0;
        })()`,
        5000,
      );

      // 4. Add second model & verify accordion single-open inline edit + save + cancel
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        button('+ 添加模型', cat).click();
      })()`);
      await browser.waitFor(
        'top add form reopened for second model',
        `!!document.querySelector('[aria-label="添加模型 HTTP 主接入点"]')`,
        5000,
      );
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const form = one('[aria-label="添加模型 HTTP 主接入点"]');
        fill(inputByLabel('Model ID', form), 'beta-model');
        fill(inputByLabel('显示名（可选）', form), 'Beta Model');
        button('添加模型', form).click();
      })()`);
      await browser.waitFor(
        'beta-model added',
        `document.querySelector('[aria-label="HTTP 主接入点 的模型"]')?.innerText.includes('Beta Model')`,
        5000,
      );

      // Open edit on Alpha Verified
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        const row = all('li', cat).find((el) => el.innerText.includes('Alpha Verified'));
        button('编辑', row).click();
      })()`);
      await browser.waitFor(
        'inline edit open on Alpha Verified only',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          const rows = [...cat.querySelectorAll('li')];
          return rows.length === 2 &&
            rows[0].querySelectorAll('form').length === 1 &&
            rows[1].querySelectorAll('form').length === 0;
        })()`,
        5000,
      );

      // Click 编辑 on Beta Model -> accordion closes Alpha and opens Beta
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        const row = all('li', cat).find((el) => el.innerText.includes('Beta Model'));
        button('编辑', row).click();
      })()`);
      await browser.waitFor(
        'accordion switched inline edit to Beta Model only',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          const rows = [...cat.querySelectorAll('li')];
          return cat.querySelectorAll('form').length === 1 &&
            rows[0].querySelectorAll('form').length === 0 &&
            rows[1].querySelectorAll('form').length === 1;
        })()`,
        5000,
      );

      // Save inline edit on Beta Model
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        const form = one('form', cat);
        fill(inputByLabel('显示名（可选）', form), 'Beta Renamed');
        button('保存模型修改', form).click();
      })()`);
      await browser.waitFor(
        'Beta Renamed saved and inline form collapsed',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          return cat.innerText.includes('Beta Renamed') && cat.querySelectorAll('form').length === 0;
        })()`,
        5000,
      );

      // Open edit on Alpha Verified, edit text, then click 取消编辑 -> discards and collapses
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        const row = all('li', cat).find((el) => el.innerText.includes('Alpha Verified'));
        button('编辑', row).click();
      })()`);
      await browser.waitFor(
        'inline edit reopened on Alpha Verified',
        `!!document.querySelector('[aria-label="编辑模型 Alpha Verified"]')`,
        5000,
      );
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const form = one('[aria-label="编辑模型 Alpha Verified"]');
        fill(inputByLabel('显示名（可选）', form), 'Discarded Name');
        button('取消编辑', form).click();
      })()`);
      await browser.waitFor(
        'cancel collapsed inline edit without changing model name',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          return cat.querySelectorAll('form').length === 0 &&
            cat.innerText.includes('Alpha Verified') &&
            !cat.innerText.includes('Discarded Name');
        })()`,
        5000,
      );

      // 5. Mutual exclusion: inline edit <-> + 添加模型 <-> discovered model pick
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        const row = all('li', cat).find((el) => el.innerText.includes('Alpha Verified'));
        button('编辑', row).click();
      })()`);
      await browser.waitFor(
        'inline edit active before opening add form',
        `!!document.querySelector('[aria-label="编辑模型 Alpha Verified"]')`,
        5000,
      );
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        button('+ 添加模型', cat).click();
      })()`);
      await browser.waitFor(
        'opening + 添加模型 closed inline edit',
        `!!document.querySelector('[aria-label="添加模型 HTTP 主接入点"]') &&
         !document.querySelector('[aria-label="编辑模型 Alpha Verified"]')`,
        5000,
      );

      // Re-open inline edit, then sync upstream and pick discovered model -> closes inline edit & prefills top add form
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        const row = all('li', cat).find((el) => el.innerText.includes('Alpha Verified'));
        button('编辑', row).click();
      })()`);
      await browser.waitFor(
        'inline edit reopened before picking discovered model',
        `!!document.querySelector('[aria-label="编辑模型 Alpha Verified"]') &&
         !document.querySelector('[aria-label="添加模型 HTTP 主接入点"]')`,
        5000,
      );

      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const card = one('[aria-label="管理模型 HTTP 主接入点"]').closest('li');
        button('拉取并同步能力', card).click();
      })()`);
      await browser.waitFor(
        'discovered models rendered and enabled',
        `(() => {
          const card = document.querySelector('[aria-label="管理模型 HTTP 主接入点"]')?.closest('li');
          return !![...(card?.querySelectorAll('button:not(:disabled)') ?? [])].find((el) =>
            el.innerText.includes('+ discovered-model-x'),
          );
        })()`,
        5000,
      );
      expect(upstream.getUpstreamHits()).toBeGreaterThan(0);

      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const card = one('[aria-label="管理模型 HTTP 主接入点"]').closest('li');
        button('+ discovered-model-x', card).click();
      })()`);
      await browser.waitFor(
        'picking discovered model closed inline edit and prefilled top add form',
        `(() => {
          const form = document.querySelector('[aria-label="添加模型 HTTP 主接入点"]');
          const inline = document.querySelector('[aria-label="编辑模型 Alpha Verified"]');
          const values = form ? [...form.querySelectorAll('input')].map((el) => el.value) : [];
          return !!form && !inline && values.includes('discovered-model-x');
        })()`,
        5000,
      );

      // 5b. Added models keyword filter: multi-keyword match, count, empty state, move disabled, clear
      await browser.waitFor(
        'added models filter bar ready',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          const input = cat?.querySelector('input[aria-label="筛选 HTTP 主接入点 已添加的模型"]');
          return !!input && cat.innerText.includes('2 / 2');
        })()`,
        5000,
      );
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        fill(one('input[aria-label="筛选 HTTP 主接入点 已添加的模型"]', cat), 'beta renamed');
      })()`);
      await browser.waitFor(
        'added models filtered by display name keywords',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          const rows = [...cat.querySelectorAll('li')];
          return rows.length === 1 &&
            rows[0].innerText.includes('Beta Renamed') &&
            cat.innerText.includes('1 / 2') &&
            cat.querySelector('[aria-label="上移 Beta Renamed"]')?.disabled === true &&
            cat.querySelector('[aria-label="下移 Beta Renamed"]')?.disabled === true;
        })()`,
        5000,
      );
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        fill(one('input[aria-label="筛选 HTTP 主接入点 已添加的模型"]', cat), 'alpha-unverified');
      })()`);
      await browser.waitFor(
        'added models filtered by model ID',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          const rows = [...cat.querySelectorAll('li')];
          return rows.length === 1 && rows[0].innerText.includes('Alpha Verified') && cat.innerText.includes('1 / 2');
        })()`,
        5000,
      );
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        fill(one('input[aria-label="筛选 HTTP 主接入点 已添加的模型"]', cat), 'no-such-model');
      })()`);
      await browser.waitFor(
        'added models filter shows empty state',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          return cat.querySelectorAll('li').length === 0 &&
            cat.innerText.includes('0 / 2') &&
            cat.innerText.includes('没有匹配的模型');
        })()`,
        5000,
      );
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const cat = one('[aria-label="HTTP 主接入点 的模型"]');
        button('清空', cat).click();
      })()`);
      await browser.waitFor(
        'clearing filter restores all added models',
        `(() => {
          const cat = document.querySelector('[aria-label="HTTP 主接入点 的模型"]');
          return cat.querySelectorAll('li').length === 2 && cat.innerText.includes('2 / 2');
        })()`,
        5000,
      );

      // 6. Collapse HTTP card -> button shows updated count 管理模型（2）
      await browser.evaluate(
        `document.querySelector('[aria-label="管理模型 HTTP 主接入点"]').click()`,
      );
      await browser.waitFor(
        'HTTP manage button reflects 2 configured models',
        `(() => {
          const btn = document.querySelector('[aria-label="管理模型 HTTP 主接入点"]');
          return btn?.getAttribute('aria-expanded') === 'false' &&
            btn.innerText.trim() === '管理模型（2）';
        })()`,
        5000,
      );

      // Verify persisted server state matches UI actions
      const persisted = (await (
        await fetch(`${url}${MODEL_API_ROUTES.models}`)
      ).json()) as {
        models: Array<{
          modelId: string;
          displayName: string;
          contextWindow: number;
          capabilitySource: string;
          enabled: boolean;
        }>;
      };
      const alpha = persisted.models.find(
        (m) => m.modelId === 'alpha-unverified',
      );
      const beta = persisted.models.find((m) => m.modelId === 'beta-model');
      expect(alpha).toMatchObject({
        displayName: 'Alpha Verified',
        contextWindow: 64000,
        capabilitySource: 'manual',
        enabled: true,
      });
      expect(beta).toMatchObject({
        displayName: 'Beta Renamed',
      });
    } finally {
      await browser?.close();
      await vite.close();
      await server.stop();
      await upstream.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  60_000,
);

it.skipIf(!browserAvailable())(
  'shows unlogged-in ACP hints in tier defaults and clears them after refresh-models syncs login state',
  async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'qiandu-acp-defaults-e2e-'));
    const mockCliPath = resolve(
      import.meta.dirname,
      '../../server/test/mock-acp-cli.mjs',
    );
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-23T09:10:00.000Z'),
      appVersion: 'test',
      acp: { idleSweepIntervalMs: 0 },
    });
    const { url } = await server.start();
    const vite = await createServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir: resolve(dataDir, 'vite'),
      server: {
        host: '127.0.0.1',
        port: 0,
        hmr: false,
        proxy: { '/v1': { target: url, changeOrigin: false } },
      },
    });

    let browser: CdpBrowser | undefined;
    try {
      const jsonHeaders = { 'content-type': 'application/json' };
      const createAcpRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          id: 'agy-ui',
          driver: 'agy',
          displayName: 'ACP UI 测试接入点',
          command: process.execPath,
          args: [mockCliPath, 'acp'],
          envRaw: 'MOCK_ACP_NO_AUTH=1',
        }),
      });
      expect(createAcpRes.status).toBe(201);

      const createModelRes = await fetch(`${url}${MODEL_API_ROUTES.models}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          providerId: 'agy-ui',
          modelId: 'gemini-2.5-pro',
          displayName: 'Gemini 2.5 Pro',
          tier: 'standard',
          contextWindow: 1_000_000,
          maxOutput: 65_536,
          inputModalities: ['text'],
          reasoningLevels: ['low', 'medium', 'high'],
          capabilitySource: 'manual',
          enabled: true,
        }),
      });
      expect(createModelRes.status).toBe(201);
      const createdModel = (
        (await createModelRes.json()) as { model: ModelCatalogEntry }
      ).model;

      const bindRes = await fetch(
        `${url}${COGNITIVE_API_ROUTES.routingDefaults}`,
        {
          method: 'PUT',
          headers: jsonHeaders,
          body: JSON.stringify({
            slots: [
              {
                tier: 'standard',
                catalogModelId: createdModel.id,
                reasoningLevel: 'medium',
              },
            ],
          }),
        },
      );
      expect(bindRes.status).toBe(200);

      await vite.listen();
      browser = await CdpBrowser.launch();
      await browser.navigate(`${vite.resolvedUrls!.local[0]}#/settings/models`);

      await browser.waitFor(
        'standard default model trigger ready with bound ACP model',
        `(() => {
          const trigger = document.querySelector('button[aria-label="标准默认模型"]');
          return !!trigger && trigger.getAttribute('data-value') === 'model:${createdModel.id}';
        })()`,
        10_000,
      );

      await browser.waitFor(
        'unlogged-in ACP hint visible in trigger label and inline warning',
        `(() => {
          const trigger = document.querySelector('button[aria-label="标准默认模型"]');
          const sectionText = trigger?.closest('section')?.innerText ?? '';
          return trigger.textContent.includes('未登录') && sectionText.includes('未登录');
        })()`,
        5_000,
      );

      // Also verify the unlogged-in hint appears inside the opened combobox option list.
      await browser.evaluate(
        `document.querySelector('button[aria-label="标准默认模型"]').click()`,
      );
      await browser.waitFor(
        'unlogged-in ACP hint visible inside combobox option',
        `(() => {
          const option = document.querySelector('[role="listbox"][aria-label="标准默认模型候选项"] [role="option"][data-value="model:${createdModel.id}"]');
          return !!option && option.textContent.includes('Gemini 2.5 Pro · ACP UI 测试接入点（未登录）');
        })()`,
        5_000,
      );
      await browser.evaluate(
        `document.querySelector('input[aria-label="搜索标准默认模型"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`,
      );

      // Refreshing models on the ACP card syncs logged_in and clears the warning.
      await browser.evaluate(`(() => {
        ${DOM_HELPERS}
        const card = one('[aria-label="管理模型 ACP UI 测试接入点"]').closest('li');
        button('刷新模型', card).click();
      })()`);

      await browser.waitFor(
        'unlogged-in hint cleared after refresh-models',
        `(() => {
          const trigger = document.querySelector('button[aria-label="标准默认模型"]');
          const sectionText = trigger?.closest('section')?.innerText ?? '';
          return trigger.textContent.includes('Gemini 2.5 Pro') && !trigger.textContent.includes('未登录') && !sectionText.includes('未登录');
        })()`,
        10_000,
      );

      const caps = (await (
        await fetch(`${url}${API_ROUTES.capabilities}`)
      ).json()) as CapabilitiesResponse;
      expect(caps.features.prep).toEqual({ available: true, reason: null });
    } finally {
      await browser?.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  60_000,
);

it.skipIf(!browserAvailable())(
  'shows unbound auto-select ACP warning only when no ready model exists in that tier',
  async () => {
    const dataDir = mkdtempSync(resolve(tmpdir(), 'qiandu-acp-unbound-e2e-'));
    const mockCliPath = resolve(
      import.meta.dirname,
      '../../server/test/mock-acp-cli.mjs',
    );
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-23T09:15:00.000Z'),
      appVersion: 'test',
      acp: { idleSweepIntervalMs: 0 },
    });
    const { url } = await server.start();
    const vite = await createServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir: resolve(dataDir, 'vite'),
      server: {
        host: '127.0.0.1',
        port: 0,
        hmr: false,
        proxy: { '/v1': { target: url, changeOrigin: false } },
      },
    });

    let browser: CdpBrowser | undefined;
    try {
      const jsonHeaders = { 'content-type': 'application/json' };
      const createAcpRes = await fetch(`${url}${ACP_API_ROUTES.providers}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          id: 'agy-unbound',
          driver: 'agy',
          displayName: 'ACP 未登录接入点',
          command: process.execPath,
          args: [mockCliPath, 'acp'],
          envRaw: 'MOCK_ACP_NO_AUTH=1',
        }),
      });
      expect(createAcpRes.status).toBe(201);

      const createAcpModelRes = await fetch(
        `${url}${MODEL_API_ROUTES.models}`,
        {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({
            providerId: 'agy-unbound',
            modelId: 'gemini-2.5-pro',
            displayName: 'AGY Std',
            tier: 'standard',
            contextWindow: 1_000_000,
            maxOutput: 65_536,
            inputModalities: ['text'],
            reasoningLevels: ['medium'],
            capabilitySource: 'manual',
            enabled: true,
          }),
        },
      );
      expect(createAcpModelRes.status).toBe(201);

      // Add a ready HTTP provider + model in the same tier after the unlogged-in ACP provider.
      const createHttpRes = await fetch(`${url}${MODEL_API_ROUTES.providers}`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          id: 'http-ready',
          displayName: 'HTTP 就绪接入点',
          baseUrl: 'https://example.invalid/v1',
          defaultProtocol: 'openai-chat',
          apiKey: 'sk-test-ready',
          enabled: true,
        }),
      });
      expect(createHttpRes.status).toBe(201);

      const createHttpModelRes = await fetch(
        `${url}${MODEL_API_ROUTES.models}`,
        {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({
            providerId: 'http-ready',
            modelId: 'http-std',
            displayName: 'HTTP Std',
            tier: 'standard',
            contextWindow: 128_000,
            maxOutput: 8_192,
            inputModalities: ['text'],
            reasoningLevels: ['medium'],
            capabilitySource: 'manual',
            enabled: true,
          }),
        },
      );
      expect(createHttpModelRes.status).toBe(201);
      const httpModel = (
        (await createHttpModelRes.json()) as { model: ModelCatalogEntry }
      ).model;

      // Ensure ACP provider sorts before HTTP provider so naive .find() picks ACP first.
      const reorderRes = await fetch(
        `${url}${MODEL_API_ROUTES.providersReorder}`,
        {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ orderedIds: ['agy-unbound', 'http-ready'] }),
        },
      );
      expect(reorderRes.status).toBe(200);

      await vite.listen();
      browser = await CdpBrowser.launch();
      await browser.navigate(`${vite.resolvedUrls!.local[0]}#/settings/models`);

      await browser.waitFor(
        'standard combobox loaded while unbound',
        `(() => {
          const trigger = document.querySelector('button[aria-label="标准默认模型"]');
          return !!trigger && trigger.getAttribute('data-value') === '' && trigger.textContent.trim() === '自动选择同档模型';
        })()`,
        10_000,
      );

      // Verify both ACP and HTTP options are present inside the combobox.
      await browser.evaluate(
        `document.querySelector('button[aria-label="标准默认模型"]').click()`,
      );
      await browser.waitFor(
        'both ACP and HTTP options loaded inside standard combobox',
        `document.querySelectorAll('[role="listbox"][aria-label="标准默认模型候选项"] [role="option"]').length >= 3`,
        5_000,
      );
      await browser.evaluate(
        `document.querySelector('input[aria-label="搜索标准默认模型"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`,
      );

      // Mixed unlogged-in ACP + ready HTTP in the same tier -> NO auto-select warning.
      const hasWarningWithHttp = await browser.evaluate<boolean>(`(() => {
        const trigger = document.querySelector('button[aria-label="标准默认模型"]');
        const sectionText = trigger?.closest('section')?.innerText ?? '';
        return sectionText.includes('自动选用的 ACP 接入点');
      })()`);
      expect(hasWarningWithHttp).toBe(false);

      // Remove the HTTP model so only unlogged-in ACP remains in standard tier -> warning MUST appear.
      const deleteHttpModel = await fetch(
        `${url}${MODEL_API_ROUTES.models}/${encodeURIComponent(httpModel.id)}`,
        { method: 'DELETE' },
      );
      expect(deleteHttpModel.status).toBe(200);

      await browser.evaluate(`window.location.reload()`);
      await browser.waitFor(
        'auto-select ACP warning appears when no ready model exists in tier',
        `(() => {
          const trigger = document.querySelector('button[aria-label="标准默认模型"]');
          const sectionText = trigger?.closest('section')?.innerText ?? '';
          return sectionText.includes('自动选用的 ACP 接入点未登录');
        })()`,
        10_000,
      );
    } finally {
      await browser?.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  60_000,
);
