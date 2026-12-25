import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { createServer } from 'vite';
import { expect, it, onTestFinished } from 'vitest';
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

it.skipIf(!hasBrowser())(
  'serializes panel writes and keeps committed results across failed or cancelled refreshes',
  async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const cacheDir = mkdtempSync(resolve(tmpdir(), 'qiandu-panels-vite-'));
    onTestFinished(() => rmSync(cacheDir, { recursive: true, force: true }));
    const server = await createServer({
      root,
      cacheDir,
      configFile: false,
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [
        {
          name: 'retrieval-panel-test',
          configureServer(instance) {
            instance.middlewares.use('/panel-test', (_request, response) => {
              response.setHeader('content-type', 'text/html; charset=utf-8');
              response.end(
                `<main></main><script type="module" src="/fixture.js"></script>`,
              );
            });
          },
          resolveId(id) {
            if (id === '/fixture.js') return root + 'fixture.js';
          },
          load(id) {
            if (id !== root + 'fixture.js') return;
            return `
          import { createElement } from 'react';
          import { createRoot } from 'react-dom/client';
          import { WebSearchSettingsPanel } from '/src/components/WebSearchSettingsPanel.tsx';
          import { EmbeddingSettingsPanel } from '/src/components/EmbeddingSettingsPanel.tsx';
          import { retrievalClient } from '/src/lib/retrieval-client.ts';
          window.writes = [];
          const delayed = (operation, value) => {
            window.writes.push(operation);
            return new Promise(resolve => window.finish = () => resolve(value));
          };
          let loads = 0;
          const existing = {id:'existing', displayName:'Existing', preset:'exa', baseUrl:'https://example.org', enabled:false, isDefault:false, enableFetch:false, httpMethod:'POST', authHeader:'x-api-key', authPrefix:'Bearer', apiKeyMasked:null};
          retrievalClient.searches = async () => {
            loads++;
            if (loads === 1) return {providers:[existing]};
            if (loads === 3) return new Promise(resolve => window.stale = () => resolve({providers:[existing, {...existing,id:'saved',displayName:'Saved'}]}));
            throw new Error('refresh failed');
          };
          retrievalClient.saveSearch = (form, id) => delayed(id ?? 'create', {...form, id:'saved', displayName:'Saved'});
          retrievalClient.deleteSearch = id => delayed('delete:' + id, {deletedId:id});
          retrievalClient.embedding = async () => ({preset:'custom', baseUrl:'http://localhost', modelId:'v1', dimensions:64,enabled:true});
          retrievalClient.updateEmbedding = form => delayed('embedding', {...form, modelId:'v2'});
          retrievalClient.status = async () => ({status:'idle',canReindex:false});
          window.button = text => Array.from(document.querySelectorAll('button')).find(item => item.textContent.includes(text));
          createRoot(document.querySelector('main')).render(createElement('div', null, createElement(WebSearchSettingsPanel), createElement(EmbeddingSettingsPanel)));
        `;
          },
        },
      ],
    });
    try {
      await server.listen();
      const browser = await CdpBrowser.launch();
      try {
        await browser.navigate(server.resolvedUrls!.local[0] + 'panel-test');
        const wait = (predicate: string) =>
          browser.waitFor(predicate, predicate, 5000);
        const click = (label: string) =>
          browser.evaluate(`button('${label}').click()`);
        await wait(
          `window.button && button('Existing') && !button('保存搜索源').matches(':disabled')`,
        );
        await click('保存搜索源');
        await wait(
          `button('Existing').disabled && button('保存搜索源').matches(':disabled')`,
        );
        await click('Existing');
        await click('保存搜索源');
        await browser.evaluate('finish()');
        await wait(
          `button('Saved') && document.body.innerText.includes('搜索源已保存') && document.body.innerText.includes('列表刷新失败')`,
        );
        await click('保存搜索源');
        await wait('writes.length === 2');
        await browser.evaluate('finish()');
        await wait('window.stale && !button("Existing").disabled');
        await click('Existing');
        await click('Saved');
        await click('删除搜索源');
        await wait(`button('确认删除搜索源')`);
        await click('确认删除搜索源');
        await wait(`button('Existing').disabled && writes.length === 3`);
        await click('Existing');
        await browser.evaluate('finish()');
        await wait(
          `!button('Saved') && document.body.innerText.includes('搜索源已删除') && document.body.innerText.includes('列表刷新失败')`,
        );
        await browser.evaluate('stale()');
        await click('保存配置');
        await wait(`button('保存配置').closest('fieldset').disabled`);
        await browser.evaluate('finish()');
        await wait(
          `document.querySelectorAll('fieldset')[1].querySelector('input[required]:not([type])').value === 'v2'`,
        );
        expect(await browser.evaluate('writes')).toEqual([
          'create',
          'saved',
          'delete:saved',
          'embedding',
        ]);
        expect(
          await browser.evaluate(
            `!button('Saved') && button('重建索引').disabled`,
          ),
        ).toBe(true);
      } catch (error) {
        throw new Error(JSON.stringify(browser.getErrors()), { cause: error });
      } finally {
        await browser.close();
      }
    } finally {
      await server.close();
    }
  },
  30000,
);

it.skipIf(!hasBrowser())(
  'removes DeepSeek direct fetch toggle and highlights enabled web search providers and dashed add button in light and dark themes',
  async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const cacheDir = mkdtempSync(resolve(tmpdir(), 'qiandu-web-styles-vite-'));
    onTestFinished(() => rmSync(cacheDir, { recursive: true, force: true }));
    const server = await createServer({
      root,
      cacheDir,
      configFile: false,
      plugins: [
        tailwindcss(),
        {
          name: 'web-search-styles-test',
          configureServer(instance) {
            instance.middlewares.use('/styles-test', (_request, response) => {
              response.setHeader('content-type', 'text/html; charset=utf-8');
              response.end(
                `<!doctype html><html lang="zh-CN"><body><main></main><script type="module" src="/test/retrieval-panels-fixture.tsx"></script></body></html>`,
              );
            });
          },
        },
      ],
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    });
    try {
      await server.listen();
      const browser = await CdpBrowser.launch();
      try {
        await browser.navigate(server.resolvedUrls!.local[0] + 'styles-test');
        const wait = (predicate: string) =>
          browser.waitFor(predicate, predicate, 5000);
        await wait(
          `document.body.innerText.includes('Exa Enabled') && document.body.innerText.includes('DeepSeek Disabled')`,
        );

        const checkNoFetchCheckbox = async (preset: string) => {
          await browser.evaluate(`(() => {
            const select = document.querySelector('[aria-labelledby="web-search-heading"] select');
            const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
            setter.call(select, ${JSON.stringify(preset)});
            select.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await wait(
            `document.querySelector('[aria-labelledby="web-search-heading"] select').value === ${JSON.stringify(preset)}`,
          );
          const hasFetchToggle = await browser.evaluate<boolean>(
            `document.querySelector('[aria-labelledby="web-search-heading"]').innerText.includes('由潜读服务器直接读取公开网页')`,
          );
          expect(hasFetchToggle, `preset ${preset}`).toBe(false);
        };
        await checkNoFetchCheckbox('deepseek-search');
        await checkNoFetchCheckbox('exa');
        await checkNoFetchCheckbox('custom');

        const resolveToken = (token: string) =>
          browser.evaluate<string>(`(() => {
            const probe = document.createElement('span');
            probe.style.color = 'var(${token})';
            document.body.appendChild(probe);
            const value = getComputedStyle(probe).color;
            probe.remove();
            return value;
          })()`);

        const inspectButtons = () =>
          browser.evaluate<{
            enabledUnselected: {
              borderColor: string;
              backgroundColor: string;
              color: string;
              pressed: string | null;
            };
            disabledUnselected: {
              borderColor: string;
              backgroundColor: string;
              color: string;
              pressed: string | null;
            };
            addButton: { borderTopStyle: string; borderColor: string };
            embeddingButtons: Array<{
              borderTopStyle: string;
              borderColor: string;
            }>;
          }>(`(() => {
            const section = document.querySelector('[aria-labelledby="web-search-heading"]');
            const buttons = Array.from(section.querySelectorAll('button'));
            const styleOf = (el) => {
              const s = getComputedStyle(el);
              return {
                borderColor: s.borderTopColor,
                backgroundColor: s.backgroundColor,
                color: s.color,
                borderTopStyle: s.borderTopStyle,
                pressed: el.getAttribute('aria-pressed'),
              };
            };
            const enabledEl = buttons.find((b) => b.textContent.includes('Exa Enabled'));
            const disabledEl = buttons.find((b) => b.textContent.includes('DeepSeek Disabled'));
            const addEl = buttons.find((b) => b.textContent.includes('新增搜索源'));
            const embeddingSection = document.querySelector('[aria-labelledby="embedding-heading"]');
            const embeddingButtons = Array.from(embeddingSection.querySelectorAll('button')).map((b) => {
              const s = getComputedStyle(b);
              return { borderTopStyle: s.borderTopStyle, borderColor: s.borderTopColor };
            });
            return {
              enabledUnselected: styleOf(enabledEl),
              disabledUnselected: styleOf(disabledEl),
              addButton: styleOf(addEl),
              embeddingButtons,
            };
          })()`);

        for (const theme of ['light', 'dark'] as const) {
          await browser.evaluate(`(() => {
            if (${JSON.stringify(theme)} === 'dark') document.documentElement.dataset.theme = 'dark';
            else delete document.documentElement.dataset.theme;
          })()`);
          const okBorder = await resolveToken('--qiandu-ok-border');
          const okBg = await resolveToken('--qiandu-ok-bg');
          const okText = await resolveToken('--qiandu-ok-text');
          const neutralBorder = await resolveToken('--qiandu-border');
          const accentBg = await resolveToken('--qiandu-accent');
          const contrastText = await resolveToken('--qiandu-contrast');

          // Unselected state check
          await browser.evaluate(
            `Array.from(document.querySelectorAll('[aria-labelledby="web-search-heading"] button')).find(b => b.textContent.includes('新增搜索源')).click()`,
          );
          const unselected = await inspectButtons();
          expect(unselected.enabledUnselected.pressed, theme).toBe('false');
          expect(unselected.enabledUnselected.borderColor, theme).toBe(
            okBorder,
          );
          expect(unselected.enabledUnselected.backgroundColor, theme).toBe(
            okBg,
          );
          expect(unselected.enabledUnselected.color, theme).toBe(okText);
          expect(unselected.disabledUnselected.borderColor, theme).toBe(
            neutralBorder,
          );
          expect(unselected.disabledUnselected.backgroundColor, theme).not.toBe(
            okBg,
          );
          expect(unselected.addButton.borderTopStyle, theme).toBe('dashed');
          for (const btn of unselected.embeddingButtons) {
            expect(btn.borderTopStyle, theme).not.toBe('dashed');
            expect(btn.borderColor, theme).not.toBe(okBorder);
          }

          // Selected enabled provider keeps high-contrast accent look + enabled border & visible dot
          await browser.evaluate(
            `Array.from(document.querySelectorAll('[aria-labelledby="web-search-heading"] button')).find(b => b.textContent.includes('Exa Enabled')).click()`,
          );
          await wait(
            `Array.from(document.querySelectorAll('[aria-labelledby="web-search-heading"] button')).find(b => b.textContent.includes('Exa Enabled')).getAttribute('aria-pressed') === 'true'`,
          );
          const selected = await browser.evaluate<{
            backgroundColor: string;
            color: string;
            borderColor: string;
            hasVisibleDot: boolean;
          }>(`(() => {
            const btn = Array.from(document.querySelectorAll('[aria-labelledby="web-search-heading"] button')).find(b => b.textContent.includes('Exa Enabled'));
            const s = getComputedStyle(btn);
            const dot = btn.querySelector('.web-search-status-dot');
            const ds = dot ? getComputedStyle(dot) : null;
            return {
              backgroundColor: s.backgroundColor,
              color: s.color,
              borderColor: s.borderTopColor,
              hasVisibleDot: !!ds && parseFloat(ds.width) > 0 && parseFloat(ds.height) > 0,
            };
          })()`);
          expect(selected.backgroundColor, theme).toBe(accentBg);
          expect(selected.color, theme).toBe(contrastText);
          expect(selected.borderColor, theme).toBe(okBorder);
          expect(selected.hasVisibleDot, theme).toBe(true);
        }
      } catch (error) {
        throw new Error(JSON.stringify(browser.getErrors()), { cause: error });
      } finally {
        await browser.close();
      }
    } finally {
      await server.close();
    }
  },
  30000,
);
