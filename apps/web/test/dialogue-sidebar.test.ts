import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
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
import { createElement, useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DialogueButton, DialogueDrawerProvider } from '/src/components/dialogue/DialogueDrawerProvider.tsx';
import { SharedDialoguePanel } from '/src/components/dialogue/SharedDialoguePanel.tsx';
import { ReaderSidebar } from '/src/components/reader/ReaderSidebar.tsx';
import { ReaderSelectionToolbar } from '/src/components/reader/ReaderSelectionToolbar.tsx';
import { ChapterEndActions } from '/src/components/reader/ChapterEndActions.tsx';
import { useReaderPanels } from '/src/components/reader/useReaderPanels.ts';
import { useDialogue } from '/src/components/dialogue/useDialogue.ts';
import { chatClient } from '/src/lib/chat-client.ts';
import { capabilitiesClient } from '/src/lib/capabilities-client.ts';
import { modelsClient } from '/src/lib/models-client.ts';

const model = {
  id: 'm1', providerId: 'p', providerKind: 'http', providerDisplayName: '测试接入点', providerSortOrder: 0, modelId: 'model-one',
  displayName: '模型一', protocol: 'openai-chat', effectiveProtocol: 'openai-chat',
  tier: 'standard', contextWindow: 32000, maxOutput: 4096,
  inputModalities: ['text'], reasoningLevels: ['low', 'medium', 'high'],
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
  { id: 't-other', kind: 'free_chat', bookId: 'book-b', chapterId: null, title: '别书对话', scope: 'book', modelId: null, reasoningLevel: null, locked: false, openingTrace: null, createdAt: 'now', updatedAt: '2026-12-19T02:00:00.000Z' },
];
const selectionThread = { id: 't-sel', kind: 'selection_query', bookId: 'book-a', chapterId: null, title: '划词查询', scope: 'book', modelId: null, reasoningLevel: null, locked: true, selectionContext: { content: '选中的一段文字内容', physicalPage: 2 }, openingTrace: null, createdAt: 'now', updatedAt: 'now' };
const reflectiveThread = { id: 't-reflect', kind: 'reflective_dialogue', bookId: 'book-a', chapterId: 'ch1', title: '测试书 · 体悟对话', scope: 'book', modelId: null, reasoningLevel: null, locked: false, openingTrace: null, createdAt: 'now', updatedAt: 'now' };
const modelThread = { id: 't-model', kind: 'free_chat', bookId: 'book-a', chapterId: null, title: '模型历史', scope: 'book', modelId: 'm1', reasoningLevel: 'high', locked: false, openingTrace: null, createdAt: 'now', updatedAt: '2026-12-19T03:00:00.000Z' };
const userMessage = (id, threadId, content) => ({ id, threadId, role: 'user', content, citations: [], jumpCards: [], webSources: [], createdAt: 'now' });
const assistantMessage = (id, threadId, content) => ({ id, threadId, role: 'assistant', content, citations: [], jumpCards: [], webSources: [], createdAt: 'now' });
const modelMessage = { ...assistantMessage('a-model', 't-model', '模型历史回答'), modelMeta: { providerId: 'p', providerName: '模型一', providerKind: 'http', modelId: 'model-one', catalogModelId: 'm1', protocol: 'openai-chat', fallbackUsed: false, reasoningLevel: 'high' } };
const messageMap = {
  't-book': [userMessage('u1', 't-book', '本书问题'), assistantMessage('a1', 't-book', '本书回答')],
  't-other': [userMessage('u2', 't-other', '别书问题'), assistantMessage('a2', 't-other', '别书回答')],
  't-sel': [userMessage('u3', 't-sel', '选中的一段文字内容'), assistantMessage('a3', 't-sel', '查询回答')],
  't-reflect': [assistantMessage('a4', 't-reflect', '体悟开场白')],
};
const savedThoughtMessage = (() => {
  try { return JSON.parse(sessionStorage.getItem('qiandu-thought-reload') || 'null'); }
  catch { return null; }
})();
if (savedThoughtMessage) messageMap['t-book'].push(savedThoughtMessage);
const savedWebMessage = (() => {
  try { return JSON.parse(sessionStorage.getItem('qiandu-web-reload') || 'null'); }
  catch { return null; }
})();
if (savedWebMessage) messageMap['t-book'].push(savedWebMessage);
window.state = {
  listCalls: [], getCalls: [], deleteCalls: [], queryCalls: [], reflectiveCalls: [],
  cancelCalls: [], saved: [], streamAborted: 0, streaming: false, emitThought: false,
  holdWebSearchQueries: null, releaseWebSearchText: null,
  listFailure: null, capabilityCalls: 0, gateFirstCapabilities: false, releaseCapabilities: null,
};
chatClient.listThreads = async (bookId) => {
  window.state.listCalls.push(bookId === undefined ? null : bookId);
  if (window.state.listFailure) {
    const message = window.state.listFailure;
    window.state.listFailure = null;
    throw new Error(message);
  }
  if (bookId) return { threads: threads.filter((item) => item.bookId === bookId) };
  return { threads: [...threads] };
};
chatClient.getThread = async (threadId) => {
  window.state.getCalls.push(threadId);
  if (threadId === 't-sel') return { thread: selectionThread, messages: messageMap['t-sel'] };
  if (threadId === 't-reflect') return { thread: reflectiveThread, messages: messageMap['t-reflect'] };
  if (threadId === 't-model') return { thread: modelThread, messages: [modelMessage] };
  if (threadId === 'reply-stream') return { thread: threads[0], messages: messageMap['t-book'] };
  const thread = threads.find((item) => item.id === threadId);
  return { thread: thread ?? threads[0], messages: messageMap[threadId] ?? [] };
};
chatClient.deleteThread = async (threadId) => {
  window.state.deleteCalls.push(threadId);
  return { deletedThreadId: threadId };
};
chatClient.createThread = async (input) => {
  const thread = { id: 't-new', kind: 'free_chat', bookId: input.bookId ?? null, chapterId: null, title: input.title ?? '新对话', scope: input.scope ?? 'book', modelId: null, reasoningLevel: null, locked: false, openingTrace: null, createdAt: 'now', updatedAt: 'now' };
  threads.unshift(thread);
  return { thread };
};
chatClient.sendMessage = (threadId, input, onEvent, signal) => new Promise((resolve, reject) => {
  window.state.streaming = true;
  const webQueries = window.state.holdWebSearchQueries;
  if (webQueries) {
    onEvent({ type: 'web_search', queries: webQueries });
    window.state.releaseWebSearchText = () => {
      onEvent({ type: 'text_delta', text: '联网生成中…' });
    };
  } else {
    if (window.state.emitThought) {
      onEvent({ type: 'thought_delta', text: '第一段思考，' });
      onEvent({ type: 'thought_delta', text: '第二段思考。' });
    }
    onEvent({ type: 'text_delta', text: '生成中…' });
  }
  const abort = () => {
    window.state.streaming = false;
    window.state.streamAborted += 1;
    reject(new DOMException('Aborted', 'AbortError'));
  };
  if (signal.aborted) return abort();
  signal.addEventListener('abort', abort, { once: true });
  window.state.finishStream = () => {
    window.state.streaming = false;
    const finished = assistantMessage(
      webQueries ? 'a-web-reply' : 'a-reply',
      threadId,
      webQueries ? '联网完成 [W1]' : '完成',
    );
    if (webQueries) {
      finished.webSearchQueries = webQueries;
      finished.webSources = [{ id: 'https://example.org/ref', marker: '[W1]', title: '外部资料标题', url: 'https://example.org/ref', snippet: '摘要' }];
      messageMap[threadId] = [...(messageMap[threadId] ?? []), finished];
      sessionStorage.setItem('qiandu-web-reload', JSON.stringify(finished));
      window.state.holdWebSearchQueries = null;
    } else if (window.state.emitThought) {
      finished.thought = '第一段思考，第二段思考。';
      messageMap[threadId] = [...(messageMap[threadId] ?? []), finished];
      sessionStorage.setItem('qiandu-thought-reload', JSON.stringify(finished));
    }
    onEvent({ type: 'done', message: finished });
    resolve();
  };
});
chatClient.selectionQuery = async (bookId, input, onEvent) => {
  window.state.queryCalls.push({ bookId, content: input.content });
  onEvent({ type: 'done', message: assistantMessage('a3', 't-sel', '查询回答') });
};
chatClient.openReflectiveDialogue = async (bookId, input) => {
  window.state.reflectiveCalls.push({ bookId, chapterId: input.chapterId ?? null });
  return {
    isEmptyState: false,
    openingText: '体悟开场白',
    thread: reflectiveThread,
    openingMessage: assistantMessage('a4', 't-reflect', '体悟开场白'),
  };
};
chatClient.cancel = async (threadId, requestId) => {
  window.state.cancelCalls.push({ threadId, requestId });
  return { canceled: true, requestId: requestId ?? null };
};
capabilitiesClient.getCapabilities = async () => {
  window.state.capabilityCalls += 1;
  if (window.state.gateFirstCapabilities) {
    window.state.gateFirstCapabilities = false;
    await new Promise((resolve) => { window.state.releaseCapabilities = resolve; });
  }
  return caps;
};
capabilitiesClient.get = async () => caps;
modelsClient.listModels = async () => ({ models: [model] });
modelsClient.getTierRoutingDefaults = async () => ({ slots: [{ tier: 'standard', catalogModelId: 'm1' }] });

function ReaderHarnessInner({ config }) {
  const [refreshed, setRefreshed] = useState(0);
  const refreshNotes = useCallback(async () => { setRefreshed((value) => value + 1); }, []);
  const panels = useReaderPanels(config.offline, refreshNotes);
  const chapter = { id: 'ch1', title: '第一章' };
  const reflective = config.readingMode === 'reflective' && !config.offline ? panels.reflect : undefined;
  return createElement(
    'div',
    null,
    createElement('button', { type: 'button', 'data-test-open-sidebar': 'true', onClick: () => panels.setSidebarOpen(true) }, '展开侧栏'),
    createElement(DialogueButton, { offline: config.offline }),
    createElement('span', { 'data-refreshed': refreshed }, String(refreshed)),
    createElement(ChapterEndActions, {
      capability: enabled,
      endingChapter: chapter,
      bookId: 'book-a',
      onOpenChapterThought: () => undefined,
      onOpenReflectiveDialogue: reflective,
    }),
    createElement(ReaderSelectionToolbar, {
      bookId: 'book-a',
      capability: enabled,
      selection: config.offline ? null : {
        copyText: '选中的一段文字内容',
        anchors: [{ physicalPage: 2, physicalIndex: 0 }],
        toolbarPosition: { left: 10, top: 120 },
      },
      isOffline: config.offline,
      isRebinding: false,
      onHighlight: () => undefined,
      onAnnotate: () => undefined,
      onCopy: () => undefined,
      onConfirmRebind: () => undefined,
      onCancelRebind: () => undefined,
    }),
    createElement(ReaderSidebar, {
      capability: enabled,
      bookId: 'book-a',
      activeTab: panels.activeTab,
      onChangeTab: panels.setActiveTab,
      hasTodo: false,
      open: panels.sidebarOpen,
      onClose: panels.closeSidebarDirect,
      cognitiveSection: createElement('div', { 'data-companion': 'true' }, '伴读内容'),
      dialogueSection: (onModalOpenChange) => createElement(SharedDialoguePanel, {
        bookId: 'book-a',
        page: 3,
        onSaved: (id) => { window.state.saved.push(id); },
        onModalOpenChange,
      }),
      bookTitle: '测试书',
      readingMode: config.readingMode,
      allowOutboundContent: true,
      chapters: [chapter],
      currentChapter: chapter,
      currentPhysicalPage: 3,
      currentPrintedPage: '3',
      totalPages: 10,
      isOffline: config.offline,
      notes: [],
      cachedNotes: [],
      activeNoteId: null,
      focusEditorNoteId: null,
      rebindingNoteId: null,
      onClearFocusEditor: () => undefined,
      onUpdateNote: () => undefined,
      onCreateChapterThought: () => undefined,
      onOpenReflectiveDialogue: reflective,
      onStartRebind: () => undefined,
      onRequestDeleteNote: () => undefined,
      onJumpToPage: () => undefined,
    }),
  );
}

function ReaderHarness({ config }) {
  return createElement(
    DialogueDrawerProvider,
    { offline: config.offline, bookId: 'book-a' },
    createElement(ReaderHarnessInner, { config }),
  );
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
window.mountReader = (config) => root.render(createElement(ReaderHarness, { key: ++mountKey, config }));
window.mountLibrary = () => root.render(createElement(LibraryHarness, { key: ++mountKey }));

function DialogueHookHarness() {
  const dialogue = useDialogue({ kind: 'free_chat' }, 'book-a');
  window.hookDialogue = dialogue;
  return createElement('div', { 'data-dialogue-hook-harness': 'true' }, dialogue.model || '');
}
window.mountDialogueHook = () => root.render(createElement(DialogueHookHarness, { key: ++mountKey }));
`;

it.skipIf(!hasBrowser())(
  'routes reader dialogue entrypoints into the sidebar dialogue tab and manages threads',
  async () => {
    const cacheDir = mkdtempSync(resolve(tmpdir(), 'dialogue-sidebar-vite-'));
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
        {
          name: 'dialogue-sidebar-test',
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
      const browser = await CdpBrowser.launch();
      const wait = (predicate: string, timeout = 5000) =>
        browser.waitFor(
          predicate,
          `(() => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; return ${predicate}; })()`,
          timeout,
          40,
        );
      const run = <Result = void>(expression: string) =>
        browser.evaluate<Result>(
          `(async () => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)], fill = (node, value) => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value); for (const name of ['input', 'change']) node.dispatchEvent(new Event(name, { bubbles: true })); }; const key = (name, init) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init })); ${expression} })()`,
        );
      const text = (selector = 'body') =>
        browser.evaluate<string>(
          `document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`,
        );
      const mountReader = async (config: {
        readingMode: 'cognitive' | 'reflective';
        offline: boolean;
      }) => {
        await browser.navigate(server.resolvedUrls!.local[0] + 'panel-test');
        await wait(`typeof window.mountReader === 'function'`);
        await run(`window.mountReader(${JSON.stringify(config)})`);
        await wait(
          `document.querySelector('[data-test-open-sidebar]') && document.querySelector('aside[aria-label="阅读侧栏"]')?.dataset.state === 'closed'`,
        );
      };
      const openSidebar = async () => {
        await run(`document.querySelector('[data-test-open-sidebar]').click()`);
        await wait(
          `document.querySelector('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open'`,
        );
      };
      try {
        // Tab matrix: cognitive online
        await mountReader({ readingMode: 'cognitive', offline: false });
        await openSidebar();
        await wait(
          `[...document.querySelectorAll('[data-sidebar-tab]')].map((node) => node.dataset.sidebarTab).join(',') === 'companion,dialogue,notes'`,
        );
        expect(
          await run(
            `return all('[data-sidebar-tab]').map((node) => node.innerText.replace(/\\d+/g, '').trim().split(/\\s+/)[0])`,
          ),
        ).toEqual(['伴读', '对话', '笔记']);
        expect(
          await run(
            `return one('[data-sidebar-tab="companion"]').getAttribute('aria-pressed')`,
          ),
        ).toBe('true');
        expect(
          await run(
            `return one('[data-dialogue-host="sidebar"]').getClientRects().length`,
          ),
        ).toBe(0);
        expect(
          await run(
            `return !!one('[data-dialogue-host="sidebar"]') && document.querySelectorAll('[data-dialogue-drawer]').length === 0`,
          ),
        ).toBe(true);

        // Reflective online: dialogue | notes, default notes, no companion button.
        await mountReader({ readingMode: 'reflective', offline: false });
        await openSidebar();
        await wait(
          `[...document.querySelectorAll('[data-sidebar-tab]')].map((node) => node.dataset.sidebarTab).join(',') === 'dialogue,notes'`,
        );
        expect(
          await run(
            `return all('[data-sidebar-tab]').map((node) => node.innerText.replace(/\\d+/g, '').trim().split(/\\s+/)[0])`,
          ),
        ).toEqual(['对话', '笔记']);
        expect(
          await run(
            `return one('[data-sidebar-tab="notes"]').getAttribute('aria-pressed')`,
          ),
        ).toBe('true');
        expect(await text()).not.toContain('伴读');
        expect(
          await run(
            `return one('[data-dialogue-host="sidebar"]').getClientRects().length`,
          ),
        ).toBe(0);

        // Offline: notes only, dialogue entrypoints disabled and no dialogue host.
        await mountReader({ readingMode: 'cognitive', offline: true });
        await openSidebar();
        await wait(`!!document.querySelector('[aria-label="阅读侧栏"]')`);
        expect(
          await run(
            `return document.querySelectorAll('[data-sidebar-tab]').length`,
          ),
        ).toBe(0);
        expect(
          await run(
            `return !one('[data-dialogue-host="sidebar"]') && one('[aria-label="自由对话"]').disabled && !one('[data-toolbar-action="query"]') && !one('[data-open-reflective-dialogue]')`,
          ),
        ).toBe(true);

        // Topbar button and ⌘J toggle sidebar dialogue without floating drawer.
        await mountReader({ readingMode: 'cognitive', offline: false });
        await run(`document.querySelector('[aria-label="自由对话"]').click()`);
        await wait(
          `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open' && one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true' && one('[data-dialogue-host="sidebar"]').getClientRects().length > 0`,
        );
        expect(
          await run(
            `return document.querySelectorAll('[data-dialogue-drawer]').length === 0`,
          ),
        ).toBe(true);
        expect(await text()).toContain('自由对话');
        await run(
          `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true, cancelable: true }))`,
        );
        await wait(
          `document.querySelector('aside[aria-label="阅读侧栏"]')?.dataset.state === 'closed'`,
        );
        await run(
          `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', metaKey: true, bubbles: true, cancelable: true }))`,
        );
        await wait(
          `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open' && one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true'`,
        );
        await run(`one('[data-sidebar-tab="companion"]').click()`);
        await wait(
          `one('[data-sidebar-tab="companion"]').getAttribute('aria-pressed') === 'true'`,
        );
        await run(
          `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true, cancelable: true }))`,
        );
        await wait(
          `one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true' && document.querySelectorAll('[data-dialogue-drawer]').length === 0`,
        );

        // Selection query opens the sidebar dialogue tab and locks the input.
        await mountReader({ readingMode: 'cognitive', offline: false });
        await run(`one('[data-toolbar-action="query"]').click()`);
        await wait(
          `!!one('[aria-label="阅读侧栏"]') && one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true' && document.body.innerText.includes('查询回答') && document.body.innerText.includes('单轮查询已结束')`,
        );
        expect(await run(`return window.state.queryCalls`)).toEqual([
          { bookId: 'book-a', content: '选中的一段文字内容' },
        ]);
        expect(
          await run(
            `return document.querySelectorAll('[data-dialogue-drawer]').length === 0 && !one('[aria-label="对话输入"]')`,
          ),
        ).toBe(true);

        // Reflective dialogue entrypoints open the sidebar dialogue tab.
        await mountReader({ readingMode: 'reflective', offline: false });
        await openSidebar();
        await wait(
          `one('[data-sidebar-tab="notes"]').getAttribute('aria-pressed') === 'true' && !!one('[data-sidebar-reflective-dialogue]')`,
        );
        await run(`one('[data-sidebar-reflective-dialogue]').click()`);
        await wait(
          `one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed') === 'true' && document.body.innerText.includes('体悟开场白') && document.body.innerText.includes('体悟对话')`,
        );
        expect(await run(`return window.state.reflectiveCalls`)).toEqual([
          { bookId: 'book-a', chapterId: 'ch1' },
        ]);
        expect(
          await run(
            `return document.querySelectorAll('[data-dialogue-drawer]').length === 0`,
          ),
        ).toBe(true);

        // Tab switches preserve the selected thread, messages, in-flight stream and draft.
        await mountReader({ readingMode: 'cognitive', offline: false });
        await openSidebar();
        await run(`one('[data-sidebar-tab="dialogue"]').click()`);
        await wait(
          `!!one('[aria-label="切换会话"]') && all('[aria-label="切换会话"] option').some((node) => node.value === 't-book')`,
        );
        expect(await run(`return window.state.listCalls[0]`)).toBe('book-a');
        await run(`fill(one('[aria-label="切换会话"]'), 't-book')`);
        await wait(`document.body.innerText.includes('本书回答')`);
        await run(`fill(one('[aria-label="对话输入"]'), '未发送草稿')`);
        await wait(`one('[aria-label="对话输入"]').value === '未发送草稿'`);
        await run(`one('[data-sidebar-tab="companion"]').click()`);
        await wait(`one('[data-companion]').getClientRects().length > 0`);
        await run(`one('[data-sidebar-tab="notes"]').click()`);
        await wait(`document.body.innerText.includes('页边记录')`);
        await run(`one('[data-sidebar-tab="dialogue"]').click()`);
        await wait(
          `one('[aria-label="对话输入"]').value === '未发送草稿' && document.body.innerText.includes('本书回答') && one('[aria-label="切换会话"]').value === 't-book'`,
        );
        // Start a stream, switch tabs, and verify the partial response survives.
        await run(
          `const buttons = [...document.querySelectorAll('button')]; buttons.find((node) => node.innerText.trim() === '发送').click()`,
        );
        await wait(
          `document.body.innerText.includes('生成中…') && !!document.body.innerText.includes('停止生成')`,
        );
        await run(`one('[data-sidebar-tab="notes"]').click()`);
        await wait(`document.body.innerText.includes('页边记录')`);
        await run(`one('[data-sidebar-tab="companion"]').click()`);
        await wait(`one('[data-companion]').getClientRects().length > 0`);
        await run(`one('[data-sidebar-tab="dialogue"]').click()`);
        await wait(
          `document.body.innerText.includes('生成中…') && document.body.innerText.includes('停止生成')`,
        );
        expect(await run(`return window.state.streamAborted`)).toBe(0);
        await run(
          `const buttons = [...document.querySelectorAll('button')]; buttons.find((node) => node.innerText.includes('停止生成')).click()`,
        );
        await wait(
          `![...document.querySelectorAll('button')].some((node) => node.innerText.trim() === '停止生成')`,
        );
        expect(
          await run(
            `return window.state.cancelCalls.length === 1 && window.state.cancelCalls[0].threadId === 't-book'`,
          ),
        ).toBe(true);

        // Book / all filter toggle fetches and displays scoped thread lists.
        await mountReader({ readingMode: 'cognitive', offline: false });
        await openSidebar();
        await run(`one('[data-sidebar-tab="dialogue"]').click()`);
        await wait(
          `one('[aria-label="切换会话"]') && one('[data-thread-filter="book"]')?.getAttribute('aria-pressed') === 'true'`,
        );
        await wait(
          `all('[aria-label="切换会话"] option').filter((node) => node.value).length === 1 && one('[aria-label="切换会话"]').innerText.includes('本书对话') && !one('[aria-label="切换会话"]').innerText.includes('别书对话')`,
        );
        await run(`one('[data-thread-filter="all"]').click()`);
        await wait(
          `one('[data-thread-filter="all"]').getAttribute('aria-pressed') === 'true' && all('[aria-label="切换会话"] option').filter((node) => node.value).length === 2 && one('[aria-label="切换会话"]').innerText.includes('别书对话')`,
        );
        expect(await run(`return window.state.listCalls.slice(0, 2)`)).toEqual([
          'book-a',
          null,
        ]);
        await run(`one('[data-thread-filter="book"]').click()`);
        await wait(
          `one('[data-thread-filter="book"]').getAttribute('aria-pressed') === 'true' && all('[aria-label="切换会话"] option').filter((node) => node.value).length === 1`,
        );
        await browser.evaluate(`window.state.listFailure = '模拟筛选失败'`);
        await run(`one('[data-thread-filter="all"]').click()`);
        await wait(
          `one('[data-thread-filter="book"]').getAttribute('aria-pressed') === 'true' && one('[data-thread-filter="all"]').getAttribute('aria-pressed') === 'false' && !!one('[role="alert"]') && one('[role="alert"]').innerText.includes('模拟筛选失败') && all('[aria-label="切换会话"] option').filter((node) => node.value).length === 1`,
        );
        await run(`one('[data-thread-filter="all"]').click()`);
        await wait(
          `one('[data-thread-filter="all"]').getAttribute('aria-pressed') === 'true' && !one('[role="alert"]') && all('[aria-label="切换会话"] option').filter((node) => node.value).length === 2`,
        );

        // startDestination before initial open finishes populates threads and restores models.
        await browser.navigate(server.resolvedUrls!.local[0] + 'panel-test');
        await wait(`typeof window.mountDialogueHook === 'function'`);
        await run(
          `window.state.gateFirstCapabilities = true; window.mountDialogueHook()`,
        );
        await wait(`window.state.capabilityCalls === 1`);
        await run(
          `window.hookDialogue.startDestination({ kind: 'history', threadId: 't-model' })`,
        );
        await wait(
          `window.hookDialogue && window.hookDialogue.model === 'm1' && window.hookDialogue.thread?.id === 't-model' && window.hookDialogue.threads.some((item) => item.id === 't-book') && window.hookDialogue.messages.some((item) => item.content === '模型历史回答')`,
        );
        expect(await run(`return window.state.capabilityCalls`)).toBe(2);
        expect(
          await run(
            `return window.state.listCalls.filter((call) => call === 'book-a').length`,
          ),
        ).toBeGreaterThanOrEqual(2);
        await run(`window.state.releaseCapabilities?.()`);

        // Delete confirmation uses a Radix dialog, preserves on cancel and resets to blank new chat.
        await mountReader({ readingMode: 'cognitive', offline: false });
        await openSidebar();
        await run(`one('[data-sidebar-tab="dialogue"]').click()`);
        await wait(
          `all('[aria-label="切换会话"] option').some((node) => node.value === 't-book')`,
        );
        await run(`fill(one('[aria-label="切换会话"]'), 't-book')`);
        await wait(`document.body.innerText.includes('本书回答')`);
        await run(`one('[aria-label="删除对话"]').click()`);
        await wait(`!!one('[data-thread-delete-dialog]')`);
        expect(await text('[data-thread-delete-dialog]')).toContain(
          '删除会话及其聊天记录，不会影响已保存的体悟卡',
        );
        // Escape closes only the inner dialog, not the sidebar.
        await run(
          `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))`,
        );
        await wait(`!one('[data-thread-delete-dialog]')`);
        expect(await run(`return !!one('[aria-label="阅读侧栏"]')`)).toBe(true);
        expect(await run(`return window.state.deleteCalls.length`)).toBe(0);
        await run(`one('[aria-label="删除对话"]').click()`);
        await wait(`!!one('[data-thread-delete-dialog]')`);
        await run(
          `[...document.querySelectorAll('[data-thread-delete-dialog] button')].find((node) => node.innerText.trim() === '取消').click()`,
        );
        await wait(`!one('[data-thread-delete-dialog]')`);
        expect(
          await run(
            `return window.state.deleteCalls.length === 0 && document.body.innerText.includes('本书回答')`,
          ),
        ).toBe(true);
        await run(`one('[aria-label="删除对话"]').click()`);
        await wait(`!!one('[data-confirm-delete-thread]')`);
        await run(`one('[data-confirm-delete-thread]').click()`);
        await wait(
          `!one('[data-thread-delete-dialog]') && !document.body.innerText.includes('本书回答') && one('[aria-label="对话输入"]')?.value === ''`,
        );
        expect(await run(`return window.state.deleteCalls`)).toEqual([
          't-book',
        ]);
        expect(
          await run(
            `return one('[aria-label="切换会话"]').value === '' && document.body.innerText.includes('自由对话') && all('[aria-label="切换会话"] option').every((node) => node.value !== 't-book')`,
          ),
        ).toBe(true);

        // Delete while streaming aborts cleanly with no error banner.
        await mountReader({ readingMode: 'cognitive', offline: false });
        await openSidebar();
        await run(`one('[data-sidebar-tab="dialogue"]').click()`);
        await wait(
          `all('[aria-label="切换会话"] option').some((node) => node.value === 't-book')`,
        );
        await run(`fill(one('[aria-label="切换会话"]'), 't-book')`);
        await wait(`document.body.innerText.includes('本书回答')`);
        await run(`fill(one('[aria-label="对话输入"]'), '删除时生成')`);
        await run(
          `const buttons = [...document.querySelectorAll('button')]; buttons.find((node) => node.innerText.trim() === '发送').click()`,
        );
        await wait(
          `document.body.innerText.includes('生成中…') && document.body.innerText.includes('停止生成')`,
        );
        await run(`one('[aria-label="删除对话"]').click()`);
        await wait(`!!one('[data-confirm-delete-thread]')`);
        await run(`one('[data-confirm-delete-thread]').click()`);
        await wait(
          `!one('[data-thread-delete-dialog]') && window.state.deleteCalls.length === 1 && document.body.innerText.includes('自由对话')`,
        );
        expect(await run(`return window.state.streamAborted`)).toBe(1);
        expect(
          await run(
            `return !one('[role="alert"]') && !document.body.innerText.includes('已停止生成') && !document.body.innerText.includes('生成中…') && one('[aria-label="对话输入"]')?.value === ''`,
          ),
        ).toBe(true);

        // External floating drawer outside the reader keeps all-books threads.
        await browser.navigate(server.resolvedUrls!.local[0] + 'panel-test');
        await wait(`typeof window.mountLibrary === 'function'`);
        await run(`window.mountLibrary()`);
        await wait(`!!document.querySelector('[aria-label="自由对话"]')`);
        await run(`document.querySelector('[aria-label="自由对话"]').click()`);
        await wait(
          `!!one('[data-dialogue-drawer]') && !!one('[aria-label="切换会话"]') && all('[aria-label="切换会话"] option').filter((node) => node.value).length === 2`,
        );
        expect(
          await run(
            `return window.state.listCalls.at(-1) === null && document.querySelectorAll('[data-thread-filter]').length === 0 && !one('[data-thread-delete-dialog]')`,
          ),
        ).toBe(true);
        await run(
          `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', ctrlKey: true, bubbles: true, cancelable: true }))`,
        );
        await wait(`!one('[data-dialogue-drawer]')`);
        await run(
          `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', metaKey: true, bubbles: true, cancelable: true }))`,
        );
        await wait(
          `!!one('[data-dialogue-drawer]') && all('[aria-label="切换会话"] option').filter((node) => node.value).length === 2`,
        );
        await run(`fill(one('[aria-label="切换会话"]'), 't-book')`);
        await wait(
          `document.body.innerText.includes('本书回答') && !one('[aria-label="删除对话"]').disabled`,
        );
        await run(`one('[aria-label="删除对话"]').click()`);
        await wait(`!!one('[data-thread-delete-dialog]')`);
        expect(await text('[data-thread-delete-dialog]')).toContain(
          '删除会话及其聊天记录，不会影响已保存的体悟卡',
        );

        // Streaming thought expands live, toggles on click, auto-collapses when done, and survives reload.
        await mountReader({ readingMode: 'cognitive', offline: false });
        await openSidebar();
        await run(`one('[data-sidebar-tab="dialogue"]').click()`);
        await wait(
          `all('[aria-label="切换会话"] option').some((node) => node.value === 't-book')`,
        );
        await run(`fill(one('[aria-label="切换会话"]'), 't-book')`);
        await wait(`document.body.innerText.includes('本书回答')`);
        await run(`window.state.emitThought = true`);
        await run(`fill(one('[aria-label="对话输入"]'), '观察思考过程')`);
        await run(
          `const buttons = [...document.querySelectorAll('button')]; buttons.find((node) => node.innerText.trim() === '发送').click()`,
        );
        await wait(
          `!!one('[data-thought-block] button[aria-expanded="true"]') && document.body.innerText.includes('第一段思考，第二段思考。') && document.body.innerText.includes('停止生成')`,
        );
        await run(`one('[data-thought-block] button').click()`);
        await wait(
          `one('[data-thought-block] button').getAttribute('aria-expanded') === 'false' && !document.body.innerText.includes('第一段思考，第二段思考。')`,
        );
        await run(`one('[data-thought-block] button').click()`);
        await wait(
          `one('[data-thought-block] button').getAttribute('aria-expanded') === 'true' && document.body.innerText.includes('第一段思考，第二段思考。')`,
        );
        await run(`window.state.finishStream()`);
        await wait(
          `!document.body.innerText.includes('停止生成') && document.body.innerText.includes('完成') && !!one('[data-thought-block] button[aria-expanded="false"]')`,
        );
        expect(await text()).not.toContain('第一段思考，第二段思考。');
        await run(`one('[data-thought-block] button').click()`);
        await wait(
          `one('[data-thought-block] button').getAttribute('aria-expanded') === 'true' && document.body.innerText.includes('第一段思考，第二段思考。')`,
        );
        await mountReader({ readingMode: 'cognitive', offline: false });
        await openSidebar();
        await run(`one('[data-sidebar-tab="dialogue"]').click()`);
        await wait(
          `all('[aria-label="切换会话"] option').some((node) => node.value === 't-book')`,
        );
        await run(`fill(one('[aria-label="切换会话"]'), 't-book')`);
        await wait(
          `document.body.innerText.includes('本书回答') && document.body.innerText.includes('完成') && !!one('[data-thought-block] button[aria-expanded="false"]')`,
        );
        expect(await text()).not.toContain('第一段思考，第二段思考。');
        await run(`one('[data-thought-block] button').click()`);
        await wait(
          `one('[data-thought-block] button').getAttribute('aria-expanded') === 'true' && document.body.innerText.includes('第一段思考，第二段思考。')`,
        );
        // Switching threads and back keeps the persisted thought collapsed and expandable.
        await run(`one('[data-thread-filter="all"]').click()`);
        await wait(
          `all('[aria-label="切换会话"] option').some((node) => node.value === 't-other')`,
        );
        await run(`fill(one('[aria-label="切换会话"]'), 't-other')`);
        await wait(
          `document.body.innerText.includes('别书回答') && !document.body.innerText.includes('第一段思考，第二段思考。')`,
        );
        await run(`fill(one('[aria-label="切换会话"]'), 't-book')`);
        await wait(
          `document.body.innerText.includes('本书回答') && document.body.innerText.includes('完成') && !!one('[data-thought-block] button[aria-expanded="false"]')`,
        );
        expect(await text()).not.toContain('第一段思考，第二段思考。');
        await run(`one('[data-thought-block] button').click()`);
        await wait(
          `one('[data-thought-block] button').getAttribute('aria-expanded') === 'true' && document.body.innerText.includes('第一段思考，第二段思考。')`,
        );
        await run(`one('[data-thought-block] button').click()`);
        await wait(
          `one('[data-thought-block] button').getAttribute('aria-expanded') === 'false'`,
        );
        // Cancel during streaming clears live thought while keeping persisted history.
        await run(`window.state.emitThought = true`);
        await run(`fill(one('[aria-label="对话输入"]'), '取消观察思考')`);
        await run(
          `const buttons = [...document.querySelectorAll('button')]; buttons.find((node) => node.innerText.trim() === '发送').click()`,
        );
        await wait(
          `all('[data-thought-block]').length === 2 && all('[data-thought-block] button').at(-1).getAttribute('aria-expanded') === 'true' && document.body.innerText.includes('第一段思考，第二段思考。') && document.body.innerText.includes('停止生成')`,
        );
        const beforeCancel = await run<number>(
          `return window.state.streamAborted`,
        );
        await run(
          `const buttons = [...document.querySelectorAll('button')]; buttons.find((node) => node.innerText.includes('停止生成')).click()`,
        );
        await wait(
          `all('[data-thought-block]').length === 1 && !document.body.innerText.includes('第一段思考，第二段思考。') && !all('button').some((node) => node.innerText.trim() === '停止生成')`,
        );
        expect(await run(`return window.state.streamAborted`)).toBe(
          beforeCancel + 1,
        );

        // Web search hint, live "正在检索：..." streaming status, and persisted search query tags across reload.
        await run(
          `const label = [...document.querySelectorAll('label')].find((node) => node.innerText.includes('联网')); label.querySelector('input').click()`,
        );
        await wait(
          `document.body.innerText.includes('将由 AI 根据问题生成搜索词发送给搜索源')`,
        );
        expect(await text()).not.toContain('问题前 128 字将发送给搜索源');
        await run(
          `window.state.emitThought = false; window.state.holdWebSearchQueries = ['认知革命 农业革命', '智人 迁徙']`,
        );
        await run(
          `fill(one('[aria-label="对话输入"]'), '对比认知革命和农业革命')`,
        );
        await run(
          `const buttons = [...document.querySelectorAll('button')]; buttons.find((node) => node.innerText.trim() === '发送').click()`,
        );
        await wait(
          `document.body.innerText.includes('正在检索：认知革命 农业革命 / 智人 迁徙')`,
        );
        await run(`window.state.releaseWebSearchText()`);
        await wait(
          `document.body.innerText.includes('联网生成中…') && !document.body.innerText.includes('正在检索：')`,
        );
        await run(`window.state.finishStream()`);
        await wait(
          `document.body.innerText.includes('联网完成 [W1]') && !!one('[data-web-search-queries]') && one('[data-web-search-queries]').innerText.includes('认知革命 农业革命') && one('[data-web-search-queries]').innerText.includes('智人 迁徙') && document.body.innerText.includes('外部资料标题')`,
        );
        await mountReader({ readingMode: 'cognitive', offline: false });
        await openSidebar();
        await run(`one('[data-sidebar-tab="dialogue"]').click()`);
        await wait(
          `all('[aria-label="切换会话"] option').some((node) => node.value === 't-book')`,
        );
        await run(`fill(one('[aria-label="切换会话"]'), 't-book')`);
        await wait(
          `!!one('[data-web-search-queries]') && one('[data-web-search-queries]').innerText.includes('认知革命 农业革命') && one('[data-web-search-queries]').innerText.includes('智人 迁徙') && document.body.innerText.includes('外部资料标题')`,
        );

        browser.assertZeroErrors('dialogue sidebar');
      } catch (error) {
        throw new Error(JSON.stringify(browser.getErrors()), { cause: error });
      } finally {
        await browser.close();
      }
    } finally {
      await server.close();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  },
  60000,
);
