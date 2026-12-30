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
import { createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { ModelReasoningSelectors } from '/src/components/shared/ModelReasoningSelectors.tsx';
import { resolveModelSelector } from '/src/components/shared/model-defaults.ts';
const model = {
  id: 'helium', providerId: 'prov-1', providerKind: 'acp',
  providerDisplayName: 'Antigravity ACP', providerSortOrder: 0, modelId: 'helium',
  displayName: 'Gemini Helium', protocol: null, effectiveProtocol: null,
  tier: 'standard', contextWindow: 128000, maxOutput: 8192,
  inputModalities: ['text'], reasoningLevels: ['low', 'medium', 'high'],
  capabilitySource: 'synced', unitPrice: null, enabled: true, sortOrder: 0,
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
};
const models = [model];
const slots = [{
  tier: 'standard', catalogModelId: 'helium', missingBoundModelId: null,
  reasoningLevel: 'medium', updatedAt: '2026-12-01T00:00:00.000Z',
}];
const choice = {};
const selector = resolveModelSelector({ task: 'learn', choice, slots, models });
window.directRef = createRef();
createRoot(document.querySelector('#direct')).render(
  createElement(ModelReasoningSelectors, {
    choice,
    models,
    selector,
    busy: false,
    modelAriaLabel: '直接模型',
    reasoningAriaLabel: '直接推理',
    modelSelectRef: window.directRef,
    onChooseModel: () => {},
    onChooseReasoning: () => {},
  }),
);
`;

it.skipIf(!hasBrowser())(
  'attaches modelSelectRef to the shared model select and focuses it through the ref',
  async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'model-selector-focus-vite-'));
    const server = await createServer({
      root: join(import.meta.dirname, '..'),
      cacheDir,
      configFile: false,
      server: { host: '127.0.0.1', port: 0, hmr: false },
      optimizeDeps: { include: ['react', 'react-dom/client'] },
      plugins: [
        {
          name: 'model-selector-focus',
          configureServer(instance) {
            instance.middlewares.use('/model-selector-focus', (_req, res) => {
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              void instance
                .transformIndexHtml(
                  '/model-selector-focus',
                  `<main></main><div id="direct"></div><script type="module">${fixture}</script>`,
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
          server.resolvedUrls!.local[0]! + 'model-selector-focus',
        );
        await browser.waitFor(
          'model selectors mounted',
          `!!document.querySelector('#direct [aria-label="直接模型"]')`,
          5000,
        );
        await browser.waitFor(
          'modelSelectRef attached',
          `window.directRef?.current === document.querySelector('#direct [aria-label="直接模型"]')`,
          5000,
        );
        expect(
          await browser.evaluate(
            `(() => { window.directRef.current.focus(); return document.activeElement === window.directRef.current; })()`,
          ),
        ).toBe(true);
        expect(
          await browser.evaluate(
            `!!document.querySelector('#direct [aria-label="直接推理"]')`,
          ),
        ).toBe(true);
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
