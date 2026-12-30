import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CompanionCursor } from '@qiandu/shared';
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

const NOW = '2026-12-29T00:00:00.000Z';

const cursor: CompanionCursor = {
  chapterId: 'ch1',
  chapterTitle: '第一章 缓存一致性',
  clusterId: null,
  clusterIndex: null,
  clusterTotal: 0,
  unitId: null,
  beatIndex: null,
  beatTotal: null,
  phase: 'chapter_opening',
  trackMode: 'read_guided',
  tempTrackOverride: null,
  intensity: 'standard',
  activeHintLevel: 'none',
  physicalPage: 2,
};

function threadSummary(id: string, title: string) {
  return {
    id,
    bookId: 'book',
    title,
    parentThreadId: null,
    forkedBeforeMessageId: null,
    cursor,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function threadResponse(id: string, title: string) {
  return {
    detail: {
      thread: threadSummary(id, title),
      messages: [],
      cursor,
      activeBeatSpan: null,
      needsLessonUpgrade: false,
    },
  };
}

interface HookState {
  readonly activeThreadId: string | null;
  readonly activeThreadKey: string | null;
  readonly activeThreadTitle: string | null;
  readonly detailThreadId: string | null;
  readonly threadIds: readonly string[];
  readonly trackMode: string | null;
  readonly intensity: string | null;
  readonly loading: boolean;
  readonly detailLoading: boolean;
  readonly busy: boolean;
  readonly mutating: boolean;
  readonly error: string;
  readonly refreshError: string;
  readonly loadError: string;
}

describe.skipIf(!hasBrowser())('useCompanionThread async guards', () => {
  let cacheDir: string;
  let vite: ViteDevServer;
  let browser: CdpBrowser;

  const wait = (predicate: string, timeout = 15000) =>
    browser.waitFor(predicate, predicate, timeout, 50);
  const state = () =>
    browser.evaluate<HookState>(`window.__companionHook.state()`);
  const callCount = (method: string) =>
    browser.evaluate<number>(
      `window.__companionHook.callCount(${JSON.stringify(method)})`,
    );
  const resolveNext = (method: string, value: unknown) =>
    browser.evaluate<void>(
      `window.__companionHook.resolveNext(${JSON.stringify(method)}, ${JSON.stringify(value)})`,
    );
  const resolveAt = (method: string, index: number, value: unknown) =>
    browser.evaluate<void>(
      `window.__companionHook.resolveAt(${JSON.stringify(method)}, ${index}, ${JSON.stringify(value)})`,
    );
  const withCursor = (
    response: ReturnType<typeof threadResponse>,
    overrides: Record<string, unknown>,
  ) => ({
    detail: {
      ...response.detail,
      cursor: { ...response.detail.cursor, ...overrides },
    },
  });
  const rejectNext = (method: string, message: string) =>
    browser.evaluate<void>(
      `window.__companionHook.rejectNext(${JSON.stringify(method)}, ${JSON.stringify(message)})`,
    );
  const invoke = (method: string, ...args: unknown[]) =>
    browser.evaluate<boolean>(
      `window.__companionHook.invoke(${JSON.stringify(method)}, ...${JSON.stringify(args)})`,
    );

  async function mountWithThreads() {
    await wait(
      `!!window.__companionHook && window.__companionHook.state() !== null && window.__companionHook.pendingCount('listThreads') === 1`,
    );
    await resolveNext('listThreads', {
      threads: [threadSummary('A', '第一条'), threadSummary('B', '第二条')],
    });
    await wait(`window.__companionHook.pendingCount('getThread') === 1`);
    await resolveNext('getThread', threadResponse('A', '第一条'));
    await wait(
      `window.__companionHook.state().activeThreadId === 'A' && window.__companionHook.state().detailThreadId === 'A' && window.__companionHook.state().loading === false`,
    );
  }

  beforeAll(async () => {
    cacheDir = mkdtempSync(resolve(tmpdir(), 'companion-hook-'));
    vite = await createServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir: resolve(cacheDir, 'vite'),
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [
        {
          name: 'companion-hook-fixture',
          configureServer(instance) {
            instance.middlewares.use(
              '/companion-hook-fixture',
              (_request, response) => {
                response.setHeader('content-type', 'text/html; charset=utf-8');
                void instance
                  .transformIndexHtml(
                    '/companion-hook-fixture',
                    '<!doctype html><html lang="zh-CN"><body><div id="root"></div><script type="module" src="/test/companion-hook-fixture.tsx"></script></body></html>',
                  )
                  .then((html) => response.end(html));
              },
            );
          },
        },
      ],
    });
    await vite.listen();
    browser = await CdpBrowser.launch({ width: 800, height: 600 });
  }, 60000);

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
    rmSync(cacheDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await browser.navigate(
      vite.resolvedUrls!.local[0]! + 'companion-hook-fixture',
    );
  }, 30000);

  it('ignores a stale createThread response after a newer thread selection', async () => {
    await mountWithThreads();

    await invoke('createThread', 'ch1');
    await wait(
      `window.__companionHook.pendingCount('createThread') === 1 && window.__companionHook.state().mutating === true`,
    );

    await invoke('selectThread', 'B');
    await wait(`window.__companionHook.pendingCount('getThread') === 1`);
    await resolveNext('getThread', threadResponse('B', '第二条'));
    await wait(
      `window.__companionHook.state().activeThreadId === 'B' && window.__companionHook.state().detailThreadId === 'B'`,
    );

    await resolveNext('createThread', threadResponse('C', '新建对话'));
    await wait(`window.__companionHook.pendingCount('listThreads') === 1`);
    await resolveNext('listThreads', {
      threads: [
        threadSummary('C', '新建对话'),
        threadSummary('A', '第一条'),
        threadSummary('B', '第二条'),
      ],
    });
    await wait(`window.__companionHook.state().mutating === false`);

    const current = await state();
    expect(current.activeThreadId).toBe('B');
    expect(current.activeThreadKey).toBe('B');
    expect(current.detailThreadId).toBe('B');
    expect(current.threadIds).toEqual(['C', 'A', 'B']);
    expect(current.error).toBe('');
    browser.assertZeroErrors('stale createThread guard');
  }, 60000);

  it('ignores a stale switchChapter response after a newer thread selection', async () => {
    await mountWithThreads();

    await invoke('switchChapter', 'ch2');
    await wait(
      `window.__companionHook.pendingCount('updateThread') === 1 && window.__companionHook.state().mutating === true`,
    );

    await invoke('selectThread', 'B');
    await wait(`window.__companionHook.pendingCount('getThread') === 1`);
    await resolveNext('getThread', threadResponse('B', '第二条'));
    await wait(
      `window.__companionHook.state().activeThreadId === 'B' && window.__companionHook.state().detailThreadId === 'B'`,
    );

    await resolveNext('updateThread', threadResponse('A', '第一条'));
    await wait(`window.__companionHook.state().mutating === false`);

    const current = await state();
    expect(current.activeThreadId).toBe('B');
    expect(current.activeThreadKey).toBe('B');
    expect(current.detailThreadId).toBe('B');
    expect(current.threadIds).toEqual(['A', 'B']);
    expect(current.error).toBe('');
    browser.assertZeroErrors('stale switchChapter guard');
  }, 60000);

  it('surfaces a createThread list refresh failure with retry recovery instead of swallowing it', async () => {
    await mountWithThreads();

    await invoke('createThread', 'ch1');
    await wait(`window.__companionHook.pendingCount('createThread') === 1`);
    await resolveNext('createThread', threadResponse('C', '新建对话'));
    await wait(
      `window.__companionHook.pendingCount('listThreads') === 1 && window.__companionHook.state().activeThreadId === 'C'`,
    );

    await rejectNext('listThreads', 'Failed to fetch');
    await wait(
      `window.__companionHook.state().refreshError !== '' && window.__companionHook.state().mutating === false`,
    );
    const afterFailure = await state();
    expect(afterFailure.activeThreadId).toBe('C');
    expect(afterFailure.detailThreadId).toBe('C');
    expect(afterFailure.refreshError).toContain('已新建伴读对话');
    expect(afterFailure.refreshError).toContain('刷新对话列表失败');
    expect(afterFailure.refreshError).not.toMatch(/Failed to fetch|TypeError/);
    expect(afterFailure.error).toBe('');

    await invoke('retryThreadList');
    await wait(`window.__companionHook.pendingCount('listThreads') === 1`);
    await resolveNext('listThreads', {
      threads: [
        threadSummary('C', '新建对话'),
        threadSummary('A', '第一条'),
        threadSummary('B', '第二条'),
      ],
    });
    await wait(
      `window.__companionHook.state().refreshError === '' && JSON.stringify(window.__companionHook.state().threadIds) === JSON.stringify(['C', 'A', 'B'])`,
    );
    const recovered = await state();
    expect(recovered.activeThreadId).toBe('C');
    expect(recovered.error).toBe('');
    browser.assertZeroErrors('create thread refresh recovery');
  }, 60000);

  it('removes the deleted thread immediately when the follow-up list refresh fails and retries only the list', async () => {
    await mountWithThreads();

    await invoke('deleteThread', 'A');
    await wait(`window.__companionHook.pendingCount('deleteThread') === 1`);
    await resolveNext('deleteThread', { deletedThreadId: 'A' });
    await wait(
      `window.__companionHook.pendingCount('listThreads') === 1 && window.__companionHook.state().activeThreadId === null && window.__companionHook.state().detailThreadId === null && JSON.stringify(window.__companionHook.state().threadIds) === JSON.stringify(['B'])`,
    );

    await rejectNext('listThreads', 'Failed to fetch');
    await wait(`window.__companionHook.state().refreshError !== ''`);
    const afterFailure = await state();
    expect(afterFailure.activeThreadId).toBeNull();
    expect(afterFailure.detailThreadId).toBeNull();
    expect(afterFailure.threadIds).toEqual(['B']);
    expect(afterFailure.refreshError).toContain('刷新对话列表失败');
    expect(afterFailure.refreshError).not.toMatch(/Failed to fetch|TypeError/);
    expect(afterFailure.error).toBe('');
    expect(await callCount('deleteThread')).toBe(1);
    expect(await browser.evaluate(`window.__companionHook.lastCall()`)).toEqual(
      { ok: true },
    );

    await invoke('retryThreadList');
    await wait(`window.__companionHook.pendingCount('listThreads') === 1`);
    await resolveNext('listThreads', {
      threads: [threadSummary('B', '第二条')],
    });
    await wait(`window.__companionHook.pendingCount('getThread') === 1`);
    await resolveNext('getThread', threadResponse('B', '第二条'));
    await wait(
      `window.__companionHook.state().refreshError === '' && window.__companionHook.state().activeThreadId === 'B' && window.__companionHook.state().detailThreadId === 'B'`,
    );
    expect(await callCount('deleteThread')).toBe(1);
    browser.assertZeroErrors('delete refresh recovery');
  }, 60000);

  it('ignores a stale settings PATCH response that resolves after a newer settings PATCH', async () => {
    await mountWithThreads();

    await invoke('updateThreadSettings', { trackMode: 'coach_explain' });
    await wait(
      `window.__companionHook.pendingCount('updateThread') === 1 && window.__companionHook.state().mutating === true`,
    );
    await invoke('updateThreadSettings', { intensity: 'light' });
    await wait(`window.__companionHook.pendingCount('updateThread') === 2`);

    await resolveAt(
      'updateThread',
      1,
      withCursor(threadResponse('A', '第一条'), {
        trackMode: 'coach_explain',
        intensity: 'light',
      }),
    );
    await wait(
      `window.__companionHook.pendingCount('updateThread') === 1 && window.__companionHook.state().intensity === 'light' && window.__companionHook.state().mutating === true`,
    );
    await resolveAt(
      'updateThread',
      0,
      withCursor(threadResponse('A', '第一条'), {
        trackMode: 'coach_explain',
        intensity: 'standard',
      }),
    );
    await wait(`window.__companionHook.state().mutating === false`);

    const current = await state();
    expect(current.activeThreadId).toBe('A');
    expect(current.trackMode).toBe('coach_explain');
    expect(current.intensity).toBe('light');
    expect(current.error).toBe('');
    browser.assertZeroErrors('stale settings PATCH guard');
  }, 60000);

  it('ignores a stale rename response that resolves after a newer rename', async () => {
    await mountWithThreads();

    await invoke('renameThread', '旧名字');
    await wait(
      `window.__companionHook.pendingCount('updateThread') === 1 && window.__companionHook.state().mutating === true`,
    );
    await invoke('renameThread', '新名字');
    await wait(`window.__companionHook.pendingCount('updateThread') === 2`);

    await resolveAt('updateThread', 1, threadResponse('A', '新名字'));
    await wait(
      `window.__companionHook.state().activeThreadTitle === '新名字' && window.__companionHook.state().mutating === true`,
    );
    await resolveAt('updateThread', 0, threadResponse('A', '旧名字'));
    await wait(`window.__companionHook.state().mutating === false`);

    const current = await state();
    expect(current.activeThreadTitle).toBe('新名字');
    expect(current.error).toBe('');
    browser.assertZeroErrors('stale rename guard');
  }, 60000);

  it('ignores stale settings responses across a concurrent chapter switch and guards settings during a switch', async () => {
    await mountWithThreads();

    await invoke('updateThreadSettings', { intensity: 'light' });
    await wait(
      `window.__companionHook.pendingCount('updateThread') === 1 && window.__companionHook.state().mutating === true`,
    );
    await invoke('switchChapter', 'ch2');
    await wait(`window.__companionHook.pendingCount('updateThread') === 2`);

    await resolveAt(
      'updateThread',
      1,
      withCursor(threadResponse('A', '第一条'), {
        chapterId: 'ch2',
        intensity: 'standard',
        trackMode: 'read_guided',
      }),
    );
    await wait(
      `window.__companionHook.pendingCount('updateThread') === 1 && window.__companionHook.state().intensity === 'standard'`,
    );
    await resolveAt(
      'updateThread',
      0,
      withCursor(threadResponse('A', '第一条'), {
        chapterId: 'ch1',
        intensity: 'light',
        trackMode: 'coach_explain',
      }),
    );
    await wait(`window.__companionHook.state().mutating === false`);

    const current = await state();
    expect(current.activeThreadId).toBe('A');
    expect(current.intensity).toBe('standard');
    expect(current.trackMode).toBe('read_guided');
    expect(current.error).toBe('');
    browser.assertZeroErrors('stale cross-channel detail guard');

    const callsBefore = await callCount('updateThread');
    await invoke('switchChapter', 'ch2');
    await wait(
      `window.__companionHook.pendingCount('updateThread') === 1 && window.__companionHook.state().mutating === true`,
    );
    await invoke('updateThreadSettings', { intensity: 'light' });
    await invoke('renameThread', '不应生效');
    expect(await callCount('updateThread')).toBe(callsBefore + 1);
    await resolveNext(
      'updateThread',
      withCursor(threadResponse('A', '第一条'), {
        chapterId: 'ch2',
        intensity: 'standard',
        trackMode: 'read_guided',
      }),
    );
    await wait(`window.__companionHook.state().mutating === false`);
    const guarded = await state();
    expect(guarded.intensity).toBe('standard');
    expect(guarded.trackMode).toBe('read_guided');
    expect(guarded.activeThreadTitle).toBe('第一条');
    browser.assertZeroErrors('mutatingRef guards settings and rename');
  }, 60000);

  it('clears the previous thread detail while switching threads and after a failed load', async () => {
    await mountWithThreads();

    await invoke('selectThread', 'B');
    await wait(`window.__companionHook.pendingCount('getThread') === 1`);
    const loading = await state();
    expect(loading.activeThreadId).toBe('B');
    expect(loading.activeThreadKey).toBe('B');
    expect(loading.detailThreadId).toBeNull();
    expect(loading.intensity).toBeNull();

    await rejectNext('getThread', 'Failed to fetch');
    await wait(
      `window.__companionHook.state().loadError !== '' && window.__companionHook.state().detailLoading === false`,
    );
    const failed = await state();
    expect(failed.activeThreadId).toBe('B');
    expect(failed.activeThreadKey).toBe('B');
    expect(failed.detailThreadId).toBeNull();
    expect(failed.loadError).not.toMatch(/Failed to fetch|TypeError/);
    browser.assertZeroErrors('thread switch stale detail guard');
  }, 60000);
});
