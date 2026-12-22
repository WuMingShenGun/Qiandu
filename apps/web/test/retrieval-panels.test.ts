import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
      server: { host: '127.0.0.1', port: 0, hmr: false },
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
