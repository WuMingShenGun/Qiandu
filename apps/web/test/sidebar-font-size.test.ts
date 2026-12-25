import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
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

const FONT_SIZE_STORAGE_KEY = 'qiandu:sidebar-font-size:v1';

const fixture = `
import { createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/styles/index.css';
import { DialogueButton, DialogueDrawerProvider } from '/src/components/dialogue/DialogueDrawerProvider.tsx';
import { SharedDialoguePanel } from '/src/components/dialogue/SharedDialoguePanel.tsx';
import { ReaderSidebar } from '/src/components/reader/ReaderSidebar.tsx';
import { CheckpointPanel } from '/src/components/reader/CheckpointPanel.tsx';
import { sidebarFontSizeController } from '/src/lib/sidebar-font-size.ts';
import { chatClient } from '/src/lib/chat-client.ts';
import { capabilitiesClient } from '/src/lib/capabilities-client.ts';
import { modelsClient } from '/src/lib/models-client.ts';

sidebarFontSizeController.apply();

const model = {
  id: 'm1', providerId: 'p', providerKind: 'http', providerDisplayName: '测试接入点', providerSortOrder: 0, modelId: 'model-one',
  displayName: '模型一', protocol: 'openai-chat', effectiveProtocol: 'openai-chat',
  tier: 'standard', contextWindow: 32000, maxOutput: 4096,
  inputModalities: ['text'], reasoningLevels: [],
  capabilitySource: 'synced', unitPrice: null, enabled: true, sortOrder: 0,
  createdAt: 'now', updatedAt: 'now',
};
const enabled = { available: true, reason: null };
const caps = {
  generatedAt: 'now', authMode: 'none', aiEnabled: true,
  features: {
    ocr: enabled, prep: enabled, checkpoint: enabled,
    annotateClassify: enabled, review: enabled,
    freeChat: { ...enabled, sub: { noteSearch: enabled, webSearch: enabled, semanticSearch: enabled, pageControl: enabled } },
  },
  models: [{ id: 'm1', providerId: 'p', providerKind: 'http', tier: 'standard', displayName: '模型一', available: true, reason: null }],
  limits: {},
};
const threads = [
  { id: 't-book', kind: 'free_chat', bookId: 'book-a', chapterId: null, title: '本书对话', scope: 'book', modelId: null, reasoningLevel: null, locked: false, openingTrace: null, createdAt: 'now', updatedAt: '2026-12-19T01:00:00.000Z' },
];
const messageMap = {
  't-book': [
    { id: 'u1', threadId: 't-book', role: 'user', content: '本书问题', citations: [], jumpCards: [], webSources: [], createdAt: 'now' },
    { id: 'a1', threadId: 't-book', role: 'assistant', content: '本书回答', citations: [], jumpCards: [], webSources: [], createdAt: 'now' },
  ],
};
chatClient.listThreads = async (bookId) => ({
  threads: bookId ? threads.filter((item) => item.bookId === bookId) : [...threads],
});
chatClient.getThread = async (threadId) => ({
  thread: threads.find((item) => item.id === threadId) ?? threads[0],
  messages: messageMap[threadId] ?? [],
});
chatClient.deleteThread = async (threadId) => ({ deletedThreadId: threadId });
chatClient.createThread = async () => ({ thread: threads[0] });
chatClient.sendMessage = () => new Promise(() => {});
chatClient.cancel = async (threadId, requestId) => ({ canceled: true, requestId: requestId ?? null });
capabilitiesClient.getCapabilities = async () => caps;
capabilitiesClient.get = async () => caps;
modelsClient.listModels = async () => ({ models: [model] });
modelsClient.getTierRoutingDefaults = async () => ({ slots: [{ tier: 'standard', catalogModelId: 'm1' }] });

const anchor = {
  kind: 'quote', physicalPage: 2, printedPage: '2', layerType: 'native',
  startOffset: 0, endOffset: 8, quote: '原文引用示例', contextBefore: '', contextAfter: '',
};
const checkpointItem = {
  questionId: 'q1', questionType: 'cluster_checkpoint', clusterId: 'cluster-1',
  clusterClaim: null, stale: false, status: 'answering', unitIds: [],
  startAnchor: anchor, endAnchor: anchor, stem: '如何巩固记忆？',
  coverageObjects: [{
    objectId: 'o1', statement: '主动回忆', objectType: 'concept',
    status: 'candidate', anchors: [], lastVerdict: null, lastRating: null, dueAt: null,
  }],
  hintLevel: 'none', hintTrace: [],
  hintsReceived: [{
    level: 'direction', text: '方向提示文本', requestedAt: 'now',
    evidenceAnchors: [anchor], evidenceSource: 'model',
  }],
  draftAnswerText: '', pendingVerdict: null, confirmedSummary: null, rescueExplanation: null,
};
const checkpointController = {
  bookId: 'book-a', items: [checkpointItem], models: [], choice: {},
  selector: {
    defaultModelLabel: '默认', effectiveModel: null, reasoningLevel: null,
    reasoningLevels: [], defaultReasoningLabel: '默认', unavailable: false,
  },
  chooseModel: () => undefined,
  chooseReasoning: () => undefined,
  run: async () => false,
  edit: () => undefined,
  errors: {},
  busy: null,
  drafts: {},
};
const chapter = {
  id: 'ch1', bookId: 'book-a', chapterIndex: 0, title: '第一章', level: 1,
  startPhysicalPage: 1, endPhysicalPage: 5, startPrintedPage: '1', endPrintedPage: '5',
  source: 'outline', confidence: 1, createdAt: '2026-12-01T00:00:00.000Z',
  sectionKind: 'content', kindSource: 'rule', kindConfidence: 0.5,
  kindDisagreement: false, prepStartPhysicalPage: 1, prepEndPhysicalPage: 5,
};
const note = {
  id: 'n1', bookId: 'book-a', type: 'margin', body: '读者批注示例',
  category: 'question', categorySource: 'manual',
  anchor: { ...anchor },
  anchorStatus: 'anchored', createdAt: 'now', updatedAt: 'now',
};
const cachedNote = {
  id: 'c1', bookId: 'book-a', type: 'margin', body: '离线缓存笔记',
  category: 'question', categorySource: null, printedPage: '2',
  physicalPage: 2, quote: '离线摘录', anchorStatus: 'anchored',
  createdAt: 'now', updatedAt: 'now',
};

function ReaderHarness({ offline }) {
  const [tab, setTab] = useState('companion');
  const [open, setOpen] = useState(true);
  return createElement(DialogueDrawerProvider, {
    offline: !!offline,
    bookId: 'book-a',
    children: createElement(ReaderSidebar, {
    capability: enabled,
    bookId: 'book-a',
    activeTab: tab,
    onChangeTab: setTab,
    hasTodo: false,
    open,
    onClose: () => setOpen(false),
    cognitiveSection: createElement(CheckpointPanel, {
      controller: checkpointController,
      item: checkpointItem,
      allowPaste: false,
      onJump: () => undefined,
      onClose: () => undefined,
    }),
    dialogueSection: (onModalOpenChange) => createElement(SharedDialoguePanel, {
      bookId: 'book-a',
      page: 2,
      onSaved: () => undefined,
      onModalOpenChange,
    }),
    bookTitle: '测试书',
    readingMode: 'cognitive',
    allowOutboundContent: true,
    chapters: [chapter],
    currentChapter: chapter,
    currentPhysicalPage: 2,
    currentPrintedPage: '2',
    totalPages: 10,
    isOffline: !!offline,
    notes: offline ? [] : [note],
    cachedNotes: offline ? [cachedNote] : [],
    activeNoteId: null,
    focusEditorNoteId: null,
    rebindingNoteId: null,
    onClearFocusEditor: () => undefined,
    onUpdateNote: () => undefined,
    onCreateChapterThought: () => undefined,
    onOpenReflectiveDialogue: undefined,
    onStartRebind: () => undefined,
    onRequestDeleteNote: () => undefined,
    onJumpToPage: () => undefined,
    }),
  });
}

function LibraryHarness() {
  return createElement(
    DialogueDrawerProvider,
    { offline: false },
    createElement(DialogueButton, { offline: false }),
  );
}

const root = createRoot(document.querySelector('main'));
let mountKey = 0;
window.mountReader = (options) => root.render(
  createElement(ReaderHarness, { key: ++mountKey, offline: !!options?.offline }),
);
window.mountLibrary = () => root.render(
  createElement(LibraryHarness, { key: ++mountKey }),
);
`;

it.skipIf(!hasBrowser())(
  'scales sidebar and drawer fonts across four persisted tiers with boundaries and no overflow',
  async () => {
    const cacheDir = mkdtempSync(resolve(tmpdir(), 'sidebar-font-size-vite-'));
    const root = resolve(import.meta.dirname, '..');
    const server = await createServer({
      root,
      cacheDir,
      configFile: false,
      optimizeDeps: {
        include: [
          'react',
          'react-dom/client',
          'lucide-react',
          '@radix-ui/react-dialog',
        ],
      },
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [
        react(),
        tailwindcss(),
        {
          name: 'sidebar-font-size-test',
          configureServer(instance) {
            instance.middlewares.use('/panel-test', (_request, response) => {
              response.setHeader('content-type', 'text/html; charset=utf-8');
              response.end(
                '<main></main><script type="module" src="/fixture.tsx"></script>',
              );
            });
          },
          resolveId(id) {
            if (id === '/fixture.tsx') return resolve(root, 'fixture.tsx');
          },
          load(id) {
            if (id === resolve(root, 'fixture.tsx')) return fixture;
          },
        },
      ],
    });
    try {
      await server.listen();
      const browser = await CdpBrowser.launch({ width: 1280, height: 800 });
      const wait = (predicate: string, timeout = 5000) =>
        browser.waitFor(
          predicate,
          `(() => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; return ${predicate}; })()`,
          timeout,
          40,
        );
      const run = <Result = void>(expression: string) =>
        browser.evaluate<Result>(
          `(async () => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)], fill = (node, value) => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value); for (const name of ['input', 'change']) node.dispatchEvent(new Event(name, { bubbles: true })); }; ${expression} })()`,
        );
      const click = async (selector: string) => {
        await wait(`!!one(${JSON.stringify(selector)})`);
        await run(`one(${JSON.stringify(selector)}).click()`);
      };
      const pressTier = async (
        action: 'increase' | 'decrease',
        expected: string,
      ) => {
        await run(
          `one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-action="${action}"]').click()`,
        );
        await wait(
          `document.documentElement.dataset.sidebarFontSize === ${JSON.stringify(expected)} && localStorage.getItem(${JSON.stringify(FONT_SIZE_STORAGE_KEY)}) === ${JSON.stringify(expected)}`,
        );
      };
      const snapshot = () =>
        run<{
          dataset: string | undefined;
          stored: string | null;
          label: string | null;
          controls: number;
          decreaseDisabled: boolean | null;
          increaseDisabled: boolean | null;
          stem: number;
          stemWeight: number;
          companionInput: number;
          companionMeta: number;
          citationQuote: number;
          citationCaption: number;
          noteQuote: number;
          noteEditor: number;
          noteMeta: number;
          dialogueLog: number;
          dialogueInput: number;
          dialogueHeader: number;
          headerTab: number;
          headerBadge: number;
          headerControlLabel: number;
        }>(`return {
          dataset: document.documentElement.dataset.sidebarFontSize,
          stored: localStorage.getItem(${JSON.stringify(FONT_SIZE_STORAGE_KEY)}),
          label: one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-label]')?.textContent ?? null,
          controls: all('[data-sidebar-font-size-controls]').length,
          decreaseDisabled: one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-action="decrease"]')?.disabled ?? null,
          increaseDisabled: one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-action="increase"]')?.disabled ?? null,
          stem: parseFloat(getComputedStyle(one('[data-checkpoint-stem] > div')).fontSize),
          stemWeight: Number(getComputedStyle(one('[data-checkpoint-stem] > div')).fontWeight),
          companionInput: parseFloat(getComputedStyle(one('textarea[aria-label="检查点回答"]')).fontSize),
          companionMeta: parseFloat(getComputedStyle(one('section[aria-label="簇 1 · 检查点"] header > div')).fontSize),
          citationQuote: parseFloat(getComputedStyle(one('section[aria-label="簇 1 · 检查点"] figure blockquote')).fontSize),
          citationCaption: parseFloat(getComputedStyle(one('section[aria-label="簇 1 · 检查点"] figure figcaption')).fontSize),
          noteQuote: parseFloat(getComputedStyle(one('[data-note-card="n1"] blockquote')).fontSize),
          noteEditor: parseFloat(getComputedStyle(one('textarea[data-note-editor="n1"]')).fontSize),
          noteMeta: parseFloat(getComputedStyle(one('[data-note-card="n1"] > div:first-child')).fontSize),
          dialogueLog: parseFloat(getComputedStyle(one('[data-dialogue-host="sidebar"] [role="log"]')).fontSize),
          dialogueInput: parseFloat(getComputedStyle(one('[data-dialogue-host="sidebar"] [aria-label="对话输入"]')).fontSize),
          dialogueHeader: parseFloat(getComputedStyle(one('[data-dialogue-host="sidebar"] header')).fontSize),
          headerTab: parseFloat(getComputedStyle(one('aside[aria-label="阅读侧栏"] header [data-sidebar-tab="companion"] [data-sidebar-tab-label]')).fontSize),
          headerBadge: parseFloat(getComputedStyle(one('aside[aria-label="阅读侧栏"] header [data-sidebar-tab-count]')).fontSize),
          headerControlLabel: parseFloat(getComputedStyle(one('aside[aria-label="阅读侧栏"] header [data-sidebar-font-size-label]')).fontSize),
        }`);
      const metricNames = [
        'stem',
        'companionInput',
        'companionMeta',
        'citationQuote',
        'citationCaption',
        'noteQuote',
        'noteEditor',
        'noteMeta',
        'dialogueLog',
        'dialogueInput',
        'dialogueHeader',
      ] as const;
      const expectScale = (
        smaller: Awaited<ReturnType<typeof snapshot>>,
        larger: Awaited<ReturnType<typeof snapshot>>,
        ratio: number,
      ) => {
        for (const name of metricNames) {
          expect(larger[name], `${name} should increase`).toBeGreaterThan(
            smaller[name],
          );
          const actual = larger[name] / smaller[name];
          expect(
            Math.abs(actual - ratio),
            `${name} ratio ${actual} should be near ${ratio}`,
          ).toBeLessThan(0.03);
        }
      };
      const readOverflow = (scopeSelector: string) =>
        run<{
          scopeScroll: number;
          scopeClient: number;
          docScroll: number;
          docClient: number;
          outside: string[];
          clipped: string[];
        }>(`const scope = one(${JSON.stringify(scopeSelector)});
          if (!scope) throw new Error('missing overflow scope');
          const bounds = scope.getBoundingClientRect();
          const buttons = [...scope.querySelectorAll('button')];
          return {
            scopeScroll: scope.scrollWidth,
            scopeClient: scope.clientWidth,
            docScroll: document.documentElement.scrollWidth,
            docClient: document.documentElement.clientWidth,
            outside: buttons.filter((button) => {
              const rect = button.getBoundingClientRect();
              return rect.width > 0 && (rect.left < bounds.left - 0.5 || rect.right > bounds.right + 0.5 || rect.right > innerWidth + 0.5 || rect.left < -0.5);
            }).map((button) => button.innerText.slice(0, 24)),
            clipped: buttons.filter((button) => button.clientWidth > 0 && button.scrollWidth > button.clientWidth + 2 && !['hidden', 'auto'].includes(getComputedStyle(button).overflowX)).map((button) => button.innerText.slice(0, 24)),
          }`);
      const headerGeometry = () =>
        run<{
          aside: { left: number; right: number; width: number };
          tabs: {
            left: number;
            right: number;
            top: number;
            bottom: number;
            height: number;
          };
          rightGroup: {
            left: number;
            right: number;
            top: number;
            bottom: number;
            height: number;
          };
          controls: {
            left: number;
            right: number;
            top: number;
            bottom: number;
            height: number;
          };
          close: {
            left: number;
            right: number;
            top: number;
            bottom: number;
            height: number;
          };
          tabsView: {
            labelRects: number[];
            badgeRects: number[];
            buttonHeights: number[];
            tops: number[];
            clippedLabels: string[];
            clippedBadges: string[];
          };
        }>(`const aside = one('aside[aria-label="阅读侧栏"]');
          const header = aside.querySelector('[data-reader-sidebar-header]');
          const tabs = header.querySelector('[aria-label="阅读侧栏内容"]');
          const rightGroup = header.querySelector('[data-reader-sidebar-controls]');
          const controls = header.querySelector('[data-sidebar-font-size-controls]');
          const close = header.querySelector('[aria-label="关闭阅读侧栏"]');
          const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
          const lineRects = (el) => { const range = document.createRange(); range.selectNodeContents(el); return [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0); };
          const buttons = [...tabs.querySelectorAll('[data-sidebar-tab]')];
          const labels = buttons.map((button) => button.querySelector('[data-sidebar-tab-label]'));
          const badge = tabs.querySelector('[data-sidebar-tab-count]');
          return {
            aside: box(aside),
            tabs: box(tabs),
            rightGroup: box(rightGroup),
            controls: box(controls),
            close: box(close),
            tabsView: {
              labelRects: labels.map((label) => lineRects(label).length),
              badgeRects: badge ? lineRects(badge).length == 1 ? [1] : [0] : [],
              buttonHeights: buttons.map((button) => button.getBoundingClientRect().height),
              tops: buttons.map((button) => Math.round(button.getBoundingClientRect().top)),
              clippedLabels: labels.filter((label) => label.scrollWidth > label.clientWidth + 1 || label.getBoundingClientRect().height > 28).map((label) => label.textContent),
              clippedBadges: badge && (badge.scrollWidth > badge.clientWidth + 1 || badge.getBoundingClientRect().height > 28) ? [badge.textContent] : [],
            },
          }`);
      const expectSingleLineTabs = async (stage: string) => {
        const geometry = await headerGeometry();
        expect(
          geometry.tabsView.labelRects,
          `${stage}: tab labels must stay on one line`,
        ).toEqual([1, 1, 1]);
        expect(
          geometry.tabsView.badgeRects,
          `${stage}: note badge one line`,
        ).toEqual([1]);
        expect(
          geometry.tabsView.clippedLabels,
          `${stage}: tabs must not wrap or clip`,
        ).toEqual([]);
        expect(
          geometry.tabsView.clippedBadges,
          `${stage}: note badge must not wrap or clip`,
        ).toEqual([]);
        for (const height of geometry.tabsView.buttonHeights) {
          expect(
            height,
            `${stage}: tab button height ${height} should stay compact`,
          ).toBeLessThanOrEqual(36);
        }
        const tops = geometry.tabsView.tops;
        expect(
          Math.max(...tops) - Math.min(...tops),
          `${stage}: tabs share one row`,
        ).toBeLessThanOrEqual(1);
        expect(
          geometry.tabs.left,
          `${stage}: tabs start within sidebar`,
        ).toBeGreaterThanOrEqual(geometry.aside.left - 0.5);
        expect(
          geometry.tabs.right,
          `${stage}: tabs end within sidebar`,
        ).toBeLessThanOrEqual(geometry.aside.right + 0.5);
        expect(
          geometry.controls.right,
          `${stage}: controls stay within sidebar`,
        ).toBeLessThanOrEqual(geometry.aside.right + 0.5);
        expect(
          geometry.close.right,
          `${stage}: close stays within sidebar`,
        ).toBeLessThanOrEqual(geometry.aside.right + 0.5);
        return geometry;
      };
      const expectControlsWrapped = async (stage: string) => {
        const geometry = await expectSingleLineTabs(stage);
        expect(
          geometry.rightGroup.top,
          `${stage}: right controls wrap to row 2 instead of squashing tabs`,
        ).toBeGreaterThanOrEqual(geometry.tabs.bottom - 0.5);
        expect(
          geometry.controls.height,
          `${stage}: font controls stay as one compact group`,
        ).toBeLessThanOrEqual(36);
        expect(
          geometry.rightGroup.right,
          `${stage}: wrapped controls stay right aligned`,
        ).toBeCloseTo(geometry.aside.right - 16, 0);
        expect(
          geometry.close.top,
          `${stage}: close button aligns cleanly with wrapped controls`,
        ).toBeGreaterThan(geometry.tabs.top);
      };
      const expectNoOverflow = async (scopeSelector: string, stage: string) => {
        const overflow = await readOverflow(scopeSelector);
        expect(
          overflow.scopeScroll,
          `${stage}: scope horizontal overflow`,
        ).toBeLessThanOrEqual(overflow.scopeClient + 1);
        expect(
          overflow.docScroll,
          `${stage}: document horizontal overflow`,
        ).toBeLessThanOrEqual(overflow.docClient + 1);
        expect(overflow.outside, `${stage}: buttons outside scope`).toEqual([]);
        expect(overflow.clipped, `${stage}: clipped button labels`).toEqual([]);
      };

      await browser.navigate(server.resolvedUrls!.local[0] + 'panel-test');
      await wait(`typeof window.mountReader === 'function'`);
      await wait(`document.documentElement.dataset.sidebarFontSize === 'md'`);

      // Reader sidebar: default md tier, one control mounted in header across tabs.
      await run(`window.mountReader()`);
      await wait(
        `!!one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-controls]')`,
      );
      await click('[data-sidebar-tab="dialogue"]');
      await wait(
        `one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true'`,
      );
      await wait(
        `all('[aria-label="切换会话"] option').some((node) => node.value === 't-book')`,
      );
      await run(`fill(one('[aria-label="切换会话"]'), 't-book')`);
      await wait(`document.body.innerText.includes('本书回答')`);
      await wait(
        `!!one('[data-dialogue-host="sidebar"] [aria-label="对话输入"]')`,
      );

      // Dialogue tab keeps a single header control (no duplicate inside the embedded panel).
      expect(
        await run(
          `return document.querySelectorAll('[data-sidebar-font-size-controls]').length`,
        ),
      ).toBe(1);
      expect(
        await run(
          `return document.querySelector('aside[aria-label="阅读侧栏"]').querySelectorAll('[data-sidebar-font-size-controls]').length`,
        ),
      ).toBe(1);

      const md = await snapshot();
      expect(md.dataset).toBe('md');
      expect(md.stored).toBeNull();
      expect(md.label).toBe('标准');
      expect(md.controls).toBe(1);
      expect(md.decreaseDisabled).toBe(false);
      expect(md.increaseDisabled).toBe(false);
      expect(md.stem).toBeGreaterThanOrEqual(15.5);
      expect(md.stemWeight).toBeGreaterThanOrEqual(600);
      expect(md.headerTab).toBeCloseTo(14, 1);
      expect(md.headerBadge).toBeCloseTo(12, 1);
      expect(md.headerControlLabel).toBeCloseTo(11, 1);

      await pressTier('increase', 'lg');
      const lg = await snapshot();
      expect(lg.label).toBe('大');
      expect(lg.controls).toBe(1);
      expectScale(md, lg, 1.15);
      expect(lg.headerTab).toBeCloseTo(md.headerTab, 1);
      expect(lg.headerBadge).toBeCloseTo(md.headerBadge, 1);
      expect(lg.headerControlLabel).toBeCloseTo(md.headerControlLabel, 1);

      await pressTier('increase', 'xl');
      const xl = await snapshot();
      expect(xl.label).toBe('特大');
      expect(xl.increaseDisabled).toBe(true);
      expect(xl.decreaseDisabled).toBe(false);
      expectScale(lg, xl, 1.35 / 1.15);
      expect(xl.headerTab).toBeCloseTo(md.headerTab, 1);
      expect(xl.headerBadge).toBeCloseTo(md.headerBadge, 1);
      expect(xl.headerControlLabel).toBeCloseTo(md.headerControlLabel, 1);
      await run(
        `one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-action="increase"]').click()`,
      );
      expect(
        await run(
          `return document.documentElement.dataset.sidebarFontSize === 'xl' && localStorage.getItem(${JSON.stringify(FONT_SIZE_STORAGE_KEY)}) === 'xl'`,
        ),
      ).toBe(true);

      // Desktop narrow sidebar at 280px with xl: all three tabs wrap without clipping.
      await run(
        `one('aside[aria-label="阅读侧栏"] [role="separator"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))`,
      );
      await wait(`one('aside[aria-label="阅读侧栏"]').style.width === '280px'`);
      for (const tab of ['companion', 'dialogue', 'notes']) {
        await click(`[data-sidebar-tab="${tab}"]`);
        await wait(
          `one('[data-sidebar-tab="${tab}"]').getAttribute('aria-pressed') === 'true'`,
        );
        expect(
          await run(
            `return document.querySelector('aside[aria-label="阅读侧栏"]').querySelectorAll('[data-sidebar-font-size-controls]').length`,
          ),
        ).toBe(1);
        await expectNoOverflow(
          'aside[aria-label="阅读侧栏"]',
          `desktop 280px ${tab} xl`,
        );
        await expectControlsWrapped(`desktop 280px ${tab} xl`);
      }

      // Narrow viewport bottom drawer at 720x900 with xl: all tabs stay within bounds.
      await browser.setViewport(720, 900);
      await wait(
        `one('aside[aria-label="阅读侧栏"]')?.dataset.readerSidebarLayout === 'bottom-drawer'`,
      );
      for (const tab of ['companion', 'dialogue', 'notes']) {
        await click(`[data-sidebar-tab="${tab}"]`);
        await wait(
          `one('[data-sidebar-tab="${tab}"]').getAttribute('aria-pressed') === 'true'`,
        );
        await expectNoOverflow(
          'aside[aria-label="阅读侧栏"]',
          `bottom drawer 720px ${tab} xl`,
        );
        await expectSingleLineTabs(`bottom drawer 720px ${tab} xl`);
      }
      await browser.setViewport(320, 700);
      await wait(
        `one('aside[aria-label="阅读侧栏"]')?.dataset.readerSidebarLayout === 'bottom-drawer' && Math.abs(one('aside[aria-label="阅读侧栏"]').getBoundingClientRect().width - 320) < 1`,
      );
      for (const tab of ['companion', 'dialogue', 'notes']) {
        await click(`[data-sidebar-tab="${tab}"]`);
        await wait(
          `one('[data-sidebar-tab="${tab}"]').getAttribute('aria-pressed') === 'true'`,
        );
        await expectNoOverflow(
          'aside[aria-label="阅读侧栏"]',
          `bottom drawer 320px ${tab} xl`,
        );
        await expectControlsWrapped(`bottom drawer 320px ${tab} xl`);
      }
      await browser.setViewport(1280, 800);
      await wait(
        `one('aside[aria-label="阅读侧栏"]')?.dataset.readerSidebarLayout === 'right-docked'`,
      );

      // Step down to the minimum sm tier: A- disables and sizes shrink proportionally.
      await pressTier('decrease', 'lg');
      await pressTier('decrease', 'md');
      await pressTier('decrease', 'sm');
      const sm = await snapshot();
      expect(sm.label).toBe('小');
      expect(sm.decreaseDisabled).toBe(true);
      expect(sm.increaseDisabled).toBe(false);
      for (const name of metricNames) {
        const ratio = sm[name] / md[name];
        expect(
          Math.abs(ratio - 0.875),
          `${name} sm ratio ${ratio}`,
        ).toBeLessThan(0.03);
      }
      expect(sm.headerTab).toBeCloseTo(md.headerTab, 1);
      expect(sm.headerBadge).toBeCloseTo(md.headerBadge, 1);
      expect(sm.headerControlLabel).toBeCloseTo(md.headerControlLabel, 1);
      await run(
        `one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-action="decrease"]').click()`,
      );
      await wait(`document.documentElement.dataset.sidebarFontSize === 'sm'`);

      // Move back to lg and verify the external drawer shares the same tier live.
      await pressTier('increase', 'md');
      await pressTier('increase', 'lg');
      await run(`window.mountLibrary()`);
      await wait(
        `!!one('[aria-label="自由对话"]') && !one('aside[aria-label="阅读侧栏"]')`,
      );
      await click('[aria-label="自由对话"]');
      await wait(
        `!!one('[data-dialogue-drawer]') && !!one('[data-dialogue-drawer] [data-sidebar-font-size-controls]') && one('[data-dialogue-drawer]').getAnimations().every((anim) => anim.playState !== 'running')`,
      );
      await wait(
        `all('[aria-label="切换会话"] option').some((node) => node.value === 't-book')`,
      );
      await run(`fill(one('[aria-label="切换会话"]'), 't-book')`);
      await wait(`document.body.innerText.includes('本书回答')`);
      await wait(`!!one('[data-dialogue-drawer] [aria-label="对话输入"]')`);
      const drawerSnapshot = () =>
        run<{
          dataset: string | undefined;
          stored: string | null;
          controls: number;
          label: string | null;
          h2: number;
          log: number;
          input: number;
          increaseDisabled: boolean | null;
          decreaseDisabled: boolean | null;
        }>(`const drawer = one('[data-dialogue-drawer]');
          return {
            dataset: document.documentElement.dataset.sidebarFontSize,
            stored: localStorage.getItem(${JSON.stringify(FONT_SIZE_STORAGE_KEY)}),
            controls: all('[data-sidebar-font-size-controls]').length,
            label: drawer.querySelector('[data-sidebar-font-size-label]')?.textContent ?? null,
            h2: parseFloat(getComputedStyle(drawer.querySelector('header h2')).fontSize),
            log: parseFloat(getComputedStyle(drawer.querySelector('[role="log"]')).fontSize),
            input: parseFloat(getComputedStyle(drawer.querySelector('[aria-label="对话输入"]')).fontSize),
            increaseDisabled: drawer.querySelector('[data-sidebar-font-size-action="increase"]')?.disabled ?? null,
            decreaseDisabled: drawer.querySelector('[data-sidebar-font-size-action="decrease"]')?.disabled ?? null,
          }`);
      const drawerLg = await drawerSnapshot();
      expect(drawerLg.dataset).toBe('lg');
      expect(drawerLg.stored).toBe('lg');
      expect(drawerLg.controls).toBe(1);
      expect(drawerLg.label).toBe('大');
      expect(drawerLg.h2).toBeCloseTo(16 * 1.15, 1);
      expect(drawerLg.log).toBeCloseTo(14 * 1.15, 1);
      expect(drawerLg.input).toBeCloseTo(14 * 1.15, 1);
      expect(drawerLg.increaseDisabled).toBe(false);

      await run(
        `one('[data-dialogue-drawer] [data-sidebar-font-size-action="increase"]').click()`,
      );
      await wait(
        `document.documentElement.dataset.sidebarFontSize === 'xl' && localStorage.getItem(${JSON.stringify(FONT_SIZE_STORAGE_KEY)}) === 'xl'`,
      );
      const drawerXl = await drawerSnapshot();
      expect(drawerXl.label).toBe('特大');
      expect(drawerXl.controls).toBe(1);
      expect(drawerXl.increaseDisabled).toBe(true);
      expect(drawerXl.decreaseDisabled).toBe(false);
      expect(drawerXl.h2).toBeGreaterThan(drawerLg.h2);
      expect(drawerXl.log).toBeGreaterThan(drawerLg.log);
      expect(drawerXl.input).toBeGreaterThan(drawerLg.input);
      await expectNoOverflow('[data-dialogue-drawer]', 'external drawer xl');
      await browser.setViewport(720, 900);
      await wait(
        `one('[data-dialogue-drawer]').getBoundingClientRect().width === 720 && one('[data-dialogue-drawer]').getAnimations().every((anim) => anim.playState !== 'running')`,
      );
      await expectNoOverflow(
        '[data-dialogue-drawer]',
        'external drawer 720px xl',
      );

      // Reload keeps the persisted xl tier applied on startup in the reader.
      await browser.reload();
      await wait(
        `typeof window.mountReader === 'function' && document.documentElement.dataset.sidebarFontSize === 'xl' && localStorage.getItem(${JSON.stringify(FONT_SIZE_STORAGE_KEY)}) === 'xl'`,
      );
      await run(`window.mountReader()`);
      await wait(
        `!!one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-controls]')`,
      );
      const persisted = await snapshot();
      expect(persisted.dataset).toBe('xl');
      expect(persisted.stored).toBe('xl');
      expect(persisted.label).toBe('特大');
      expect(persisted.increaseDisabled).toBe(true);
      expect(persisted.controls).toBe(1);
      expect(persisted.stem).toBeCloseTo(xl.stem, 1);
      expect(persisted.dialogueInput).toBeCloseTo(xl.dialogueInput, 1);

      // Offline notes-only mode still exposes the compact control in the sidebar header.
      await run(`window.mountReader({ offline: true })`);
      await wait(
        `!!one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-controls]') && document.querySelectorAll('[data-sidebar-tab]').length === 0`,
      );
      expect(
        await run(
          `return document.querySelector('aside[aria-label="阅读侧栏"]').querySelectorAll('[data-sidebar-font-size-controls]').length`,
        ),
      ).toBe(1);
      expect(
        await run(
          `return document.querySelector('[data-sidebar-font-size-label]').textContent`,
        ),
      ).toBe('特大');
      await pressTier('decrease', 'lg');
      expect(
        await run(
          `return document.querySelector('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-label]').textContent`,
        ),
      ).toBe('大');

      browser.assertZeroErrors('sidebar font size');
      await browser.close();
    } finally {
      await server.close();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  },
  90000,
);
