import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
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

const fixture = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { useChapterCheckpoints } from '/src/components/reader/useChapterCheckpoints.ts';
import { checkpointClient } from '/src/lib/checkpoint-client.ts';
import { modelsClient } from '/src/lib/models-client.ts';
const model = {
  id: 'helium', providerId: 'prov-1', providerKind: 'acp',
  providerDisplayName: 'Antigravity ACP', providerSortOrder: 0, modelId: 'helium',
  displayName: 'Gemini Helium', protocol: null, effectiveProtocol: null,
  tier: 'standard', contextWindow: 128000, maxOutput: 8192,
  inputModalities: ['text'], reasoningLevels: ['low', 'medium', 'high'],
  capabilitySource: 'synced', unitPrice: null, enabled: true, sortOrder: 0,
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
};
window.fixtureModel = model;
const caps = {
  aiEnabled: true,
  models: [{
    id: 'helium', providerId: 'prov-1', providerKind: 'acp', tier: 'standard',
    displayName: 'Gemini Helium', available: true, reason: null,
  }],
  features: { checkpoint: { available: true, reason: null } },
};
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function configure() {
  const listing = deferred();
  const routing = deferred();
  window.gates = { listing, routing, listStarted: false, routingStarted: false };
  modelsClient.listModels = () => {
    window.gates.listStarted = true;
    return listing.promise;
  };
  modelsClient.getTierRoutingDefaults = () => {
    window.gates.routingStarted = true;
    return routing.promise;
  };
}
checkpointClient.listChapterCheckpoints = async () => ({
  bookId: 'book-1', chapterId: 'chapter-1', checkpoints: [],
});
function Probe() {
  const checkpoints = useChapterCheckpoints({
    bookId: 'book-1',
    chapterId: 'chapter-1',
    sessionId: 'session-1',
    allowed: true,
    capabilities: caps,
    page: 1,
    onRecover: () => {},
  });
  window.probe = {
    label: checkpoints.selector.defaultModelLabel,
    reasoningLabel: checkpoints.selector.defaultReasoningLabel,
    reasoningLevels: checkpoints.selector.reasoningLevels,
    request: checkpoints.selector.request,
    modelCount: checkpoints.models.length,
    routingLoaded: checkpoints.routingDefaults !== null,
  };
  return createElement('output', null, checkpoints.selector.defaultModelLabel);
}
const root = createRoot(document.querySelector('main'));
let mountKey = 0;
window.mount = () => root.render(createElement(Probe, { key: ++mountKey }));
configure();
window.mount();
window.prepareSuccess = () => {
  configure();
  window.mount();
};
`;

it.skipIf(!hasBrowser())(
  'keeps defaults unresolved while loading or failing and resolves once both requests settle',
  async () => {
    const cacheDir = mkdtempSync(
      join(tmpdir(), 'model-defaults-loading-vite-'),
    );
    const server = await createServer({
      root: join(import.meta.dirname, '..'),
      cacheDir,
      configFile: false,
      server: { host: '127.0.0.1', port: 0, hmr: false },
      optimizeDeps: { include: ['react', 'react-dom/client'] },
      plugins: [
        {
          name: 'model-defaults-loading',
          configureServer(instance) {
            instance.middlewares.use('/model-defaults-loading', (_req, res) => {
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              void instance
                .transformIndexHtml(
                  '/model-defaults-loading',
                  `<main></main><script type="module">${fixture}</script>`,
                )
                .then((html) => res.end(html));
            });
          },
        },
      ],
    });
    try {
      await server.listen();
      const browser = await CdpBrowser.launch();
      try {
        await browser.navigate(
          server.resolvedUrls!.local[0]! + 'model-defaults-loading',
        );
        await browser.waitFor(
          'model requests started',
          `window.gates?.listStarted && window.gates?.routingStarted`,
          5000,
        );
        const initial =
          await browser.evaluate<Record<string, unknown>>(`window.probe`);
        expect(initial).toMatchObject({
          label: '默认 · 暂无可用默认模型',
          reasoningLabel: '推理 · 默认',
          reasoningLevels: [],
          request: {},
          modelCount: 0,
          routingLoaded: false,
        });

        await browser.evaluate(
          `window.gates.listing.resolve({ models: [window.fixtureModel] })`,
        );
        await browser.evaluate(
          `new Promise((resolve) => setTimeout(resolve, 50))`,
        );
        expect(
          await browser.evaluate<Record<string, unknown>>(`window.probe`),
        ).toMatchObject({
          label: '默认 · 暂无可用默认模型',
          reasoningLevels: [],
          modelCount: 0,
          routingLoaded: false,
        });

        await browser.evaluate(
          `window.gates.routing.reject(new Error('synthetic routing failure'))`,
        );
        await browser.waitFor(
          'failed routing leaves defaults unresolved',
          `window.probe?.modelCount === 1 && window.probe?.routingLoaded === false`,
          5000,
        );
        expect(
          await browser.evaluate<Record<string, unknown>>(`window.probe`),
        ).toMatchObject({
          label: '默认 · 暂无可用默认模型',
          reasoningLabel: '推理 · 默认',
          reasoningLevels: [],
          request: {},
          modelCount: 1,
          routingLoaded: false,
        });

        await browser.evaluate(`window.prepareSuccess()`);
        await browser.waitFor(
          'reloaded model requests started',
          `window.gates?.listStarted && window.gates?.routingStarted`,
          5000,
        );
        await browser.evaluate(
          `window.gates.listing.resolve({ models: [window.fixtureModel] }); window.gates.routing.resolve({ slots: [{ tier: 'standard', catalogModelId: 'helium', missingBoundModelId: null, reasoningLevel: 'medium', updatedAt: '2026-12-01T00:00:00.000Z' }] })`,
        );
        await browser.waitFor(
          'resolved defaults after both requests settle',
          `window.probe?.label === '默认 · Antigravity ACP · Gemini Helium' && window.probe?.routingLoaded === true`,
          5000,
        );
        expect(
          await browser.evaluate<Record<string, unknown>>(`window.probe`),
        ).toMatchObject({
          label: '默认 · Antigravity ACP · Gemini Helium',
          reasoningLabel: '推理 · 默认（中）',
          reasoningLevels: ['low', 'medium', 'high'],
          request: {},
          modelCount: 1,
          routingLoaded: true,
        });
      } finally {
        await browser.close();
      }
    } finally {
      await server.close();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  },
  20000,
);
