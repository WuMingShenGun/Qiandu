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
import { CheckpointPanel } from '/src/components/reader/CheckpointPanel.tsx';
import { ModelReasoningSelectors } from '/src/components/shared/ModelReasoningSelectors.tsx';
import { resolveModelSelector } from '/src/components/shared/model-defaults.ts';
const anchor = {
  kind: 'quote', physicalPage: 2, printedPage: '2', layerType: 'native',
  startOffset: 0, endOffset: 4, quote: '证据原文', contextBefore: '', contextAfter: '',
};
const item = {
  questionId: 'q-1', questionType: 'cluster_checkpoint', clusterId: 'cluster-1',
  clusterClaim: 'claim', stale: false, status: 'answering', unitIds: [],
  startAnchor: anchor, endAnchor: anchor, stem: '如何理解？',
  coverageObjects: [{
    objectId: 'object-1', statement: '要点', objectType: 'claim', status: 'candidate',
    anchors: [], lastVerdict: null, lastRating: null, dueAt: null,
  }],
  hintLevel: 'none', hintTrace: [], hintsReceived: [], draftAnswerText: '我的回答',
  pendingVerdict: null, confirmedSummary: null, rescueExplanation: null,
};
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
createRoot(document.querySelector('main')).render(
  createElement(CheckpointPanel, {
    controller: {
      bookId: 'book-1',
      items: [item],
      models,
      choice,
      selector,
      chooseModel: () => {},
      chooseReasoning: () => {},
      run: async () => false,
      edit: () => {},
      errors: { 'q-1': { message: '当前模型不可用', switchModel: true } },
      busy: null,
      drafts: {},
    },
    item,
    allowPaste: false,
    onJump: () => {},
    onClose: () => {},
  }),
);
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
  'attaches modelSelectRef to the model select and focuses it from the checkpoint error action',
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
          `!!document.querySelector('[aria-label="判定模型"]') && !!document.querySelector('#direct [aria-label="直接模型"]')`,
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
            `document.activeElement === document.querySelector('[aria-label="判定模型"]')`,
          ),
        ).toBe(false);
        await browser.evaluate(
          `[...document.querySelectorAll('button')].find((el) => el.innerText.includes('换一个模型')).click()`,
        );
        await browser.waitFor(
          'checkpoint model select focused',
          `document.activeElement === document.querySelector('[aria-label="判定模型"]')`,
          3000,
        );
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
