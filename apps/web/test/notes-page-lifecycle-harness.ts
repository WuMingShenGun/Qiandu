import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createManualClock, type NoteRecord } from '@qiandu/shared';
import { createServer, type Plugin, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, expect } from 'vitest';
import {
  createQianduServer,
  type QianduServer,
} from '../../server/src/http/server.ts';
import { buildValidPdfFixture } from '../../server/test/pdf-fixture.ts';
import {
  CdpBrowser,
  CdpBrowserHost,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';

export const VIEWPORTS = [
  [1280, 800],
  [720, 900],
] as const;

export function browserAvailable(): boolean {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

const viteRoot = resolve(import.meta.dirname, '..');

function dynamicApiProxyPlugin(getApiTarget: () => string | undefined): Plugin {
  return {
    name: 'notes-lifecycle-dynamic-api-proxy',
    transformIndexHtml() {
      return [
        {
          tag: 'script',
          children: 'performance.setResourceTimingBufferSize?.(2000);',
          injectTo: 'head-prepend',
        },
      ];
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const requestUrl = req.url ?? '/';
        if (
          requestUrl !== '/v1' &&
          !requestUrl.startsWith('/v1/') &&
          !requestUrl.startsWith('/v1?')
        ) {
          next();
          return;
        }
        const target = getApiTarget();
        if (!target) {
          res.statusCode = 503;
          res.end('No active Qiandu server');
          return;
        }
        const targetUrl = new URL(requestUrl, target);
        const outgoing = httpRequest(
          targetUrl,
          {
            method: req.method,
            // Preserve the browser-visible Host so the server's Origin/CSRF
            // guard matches the Vite origin, like changeOrigin: false did.
            headers: req.headers,
            agent: false,
          },
          (upstream) => {
            if (res.destroyed) {
              upstream.destroy();
              return;
            }
            const headers = { ...upstream.headers };
            delete headers.connection;
            delete headers['keep-alive'];
            delete headers['proxy-connection'];
            delete headers['transfer-encoding'];
            delete headers.upgrade;
            res.writeHead(upstream.statusCode ?? 502, headers);
            upstream.on('error', () => {
              res.destroy();
            });
            upstream.pipe(res);
          },
        );
        outgoing.on('error', () => {
          if (!res.headersSent) {
            res.statusCode = 502;
            res.end('Bad Gateway');
          } else {
            res.destroy();
          }
        });
        req.on('aborted', () => {
          outgoing.destroy();
        });
        res.on('close', () => {
          if (!res.writableEnded) outgoing.destroy();
        });
        req.pipe(outgoing);
      });
    },
  };
}

// Browser-side fault injector & observer layered in front of the real loopback
// createQianduServer proxy so tests can hold/delay/abort/500 responses and
// inspect IndexedDB open/versionchange events.
const controls = `
performance.setResourceTimingBufferSize?.(2000);
const nativeFetch = window.fetch.bind(window);
window.events = [];
window.snapshotReleases = [];
window.offlineEvents = 0;
window.addEventListener('offline', () => window.offlineEvents++);
window.cacheOpens = 0;
window.versionChanges = 0;
window.shelfCommitted = false;
const transact = IDBDatabase.prototype.transaction;
IDBDatabase.prototype.transaction = function(...args) {
  const tx = transact.apply(this,args);
  if (args[0] === 'books' && tx.mode === 'readwrite') {
    tx.addEventListener('complete', () => window.shelfCommitted = true);
  }
  return tx;
};
const openDatabase = indexedDB.open.bind(indexedDB);
indexedDB.open = (...args) => {
  if (args[0] !== 'qiandu_offline_readonly_v1') return openDatabase(...args);
  window.cacheOpens++;
  const request = openDatabase(...args);
  request.addEventListener('success', () => request.result.addEventListener('versionchange', () => window.versionChanges++));
  return request;
};
window.fetch = async (input, init) => {
  const url = new URL(input.url || input, location.href);
  const method = init?.method || 'GET';
  window.events.push({path:url.pathname, method, body:init?.body, at:performance.now()});
  if (url.pathname === '/v1/auth/sessions') {
    if (window.rejectSession) {
      window.sessionRejected = true;
      return new Response('{}',{status:500});
    }
    if (window.holdSession) {
      const response = await nativeFetch(input,init);
      window.sessionStatus = response.status;
      await new Promise(resolve=>window.releaseSession=resolve);
      return response;
    }
  }
  if (url.pathname === '/v1/books' && window.failShelf) throw new TypeError('synthetic disconnected shelf');
  if (url.pathname === '/v1/notes') {
    if (window.delayList) {
      const response = await nativeFetch(input, {...init,signal:undefined});
      window.listStatus = response.status;
      await new Promise(resolve => window.deliverList = resolve);
      if (window.failDelivery) return new Response('{}',{status:500});
      return response;
    }
    if (window.holdList) await new Promise(resolve => window.releaseList = resolve);
    if (window.failure === 'network') throw new TypeError('synthetic disconnected list');
    if (window.failure === 'http') return new Response('{}',{status:500});
  }
  if (url.pathname === '/v1/books/book_lifecycle/notes' && window.rejectSnapshot) return new Response('{}',{status:500});
  if (method === 'PATCH' && window.holdPatch) {
    const send = () => nativeFetch(input, {...init, signal:undefined});
    if (window.holdBeforeSend) {
      await new Promise(resolve => window.releasePatch = resolve);
      return send();
    }
    const response = await send();
    await new Promise(resolve => window.releasePatch = resolve);
    return response;
  }
  if (method === window.holdMutation && (method === 'DELETE' || url.pathname.endsWith('/undo-delete'))) {
    const response = await nativeFetch(input, init);
    window.heldMutationPayload = await response.clone().json();
    await new Promise(resolve => window.releaseMutation = resolve);
    return response;
  }
  if ((method === 'PATCH' && window.rejectPatch) || (method === 'DELETE' && window.rejectDelete)) return new Response('{}',{status:500});
  if (url.pathname === '/v1/books/book_lifecycle/notes' && method === 'GET' && window.holdSnapshots > 0) {
    window.holdSnapshots -= 1;
    const response = await nativeFetch(input, {...init, signal:undefined});
    if (init?.signal) init.signal.addEventListener('abort', () => window.cancelledRefresh = true);
    await new Promise(resolve => window.snapshotReleases.push(resolve));
    return response;
  }
  if (method === 'POST' && url.pathname.endsWith('/undo-delete')) {
    const response = await nativeFetch(input,init);
    window.undoResponseStatus = response.status;
    return response;
  }
  return nativeFetch(input,init);
};
window.edit = (selector,value) => {
  const element = typeof selector === 'string' ? document.querySelector(selector) : selector;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element),'value').set.call(element,value);
  element.dispatchEvent(new Event('input',{bubbles:true}));
};
window.cachedNotes = async () => {
  const databases = await indexedDB.databases();
  if (!databases.some(database => database.name === 'qiandu_offline_readonly_v1')) return [];
  return new Promise((resolve,reject) => {
    const request = openDatabase('qiandu_offline_readonly_v1');
    request.onupgradeneeded = () => request.transaction.abort();
    request.onerror = () => request.error?.name === 'AbortError' ? resolve([]) : reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const get = db.transaction('notes').objectStore('notes').get('book_lifecycle');
      get.onsuccess = () => { db.close(); window.snapshotSequence = get.result?.snapshotSequence; resolve(get.result?.notes || []); };
    };
  });
};
`;

export interface LifecycleHarness {
  runScenario(
    scenario: string,
    width: number,
    height: number,
    body: (ctx: LifecycleScenarioContext) => Promise<void>,
  ): Promise<void>;
}

export interface LifecycleScenarioContext {
  readonly scenario: string;
  readonly width: number;
  readonly height: number;
  readonly root: string;
  readonly clock: ReturnType<typeof createManualClock>;
  readonly server: QianduServer;
  readonly db: NonNullable<ReturnType<QianduServer['getDatabase']>>['db'];
  readonly service: NonNullable<ReturnType<QianduServer['getNoteService']>>;
  readonly browser: CdpBrowser;
  readonly note: NoteRecord;
  readonly highlight: NoteRecord;
  readonly makeNote: (quote: string) => NoteRecord;
  readonly editor: string;
  readonly bookRoute: string;
  readonly cachedBody: string;
  readonly snapshotCount: string;
  readonly patchCount: string;
  readonly listCount: string;
  readonly deleteCount: string;
  readonly highlightButton: string;
  readonly undoButton: string;
  readonly denyStorage: string;
  readonly unreadable: string;
  readonly openNotes: () => Promise<void>;
  readonly clearInSettings: () => Promise<void>;
  readonly openOther: (route: string) => Promise<void>;
  readonly destroyInOther: (
    logout: boolean,
    beforeClick?: string,
  ) => Promise<void>;
  readonly setupOwnerPassword: (password: string) => Promise<void>;
}

export function createLifecycleHarness(): LifecycleHarness {
  let apiTarget: string | undefined;
  let viteServer: ViteDevServer | undefined;
  let viteCacheDir: string | undefined;
  let viteUrl = '';
  let browserHost: CdpBrowserHost | undefined;

  beforeAll(async () => {
    if (!browserAvailable()) return;
    viteCacheDir = mkdtempSync(resolve(tmpdir(), 'notes-lifecycle-vite-'));
    try {
      const server = await createServer({
        root: viteRoot,
        cacheDir: viteCacheDir,
        plugins: [dynamicApiProxyPlugin(() => apiTarget)],
        server: {
          host: '127.0.0.1',
          port: 0,
        },
      });
      await server.listen();
      viteServer = server;
      viteUrl = server.resolvedUrls!.local[0]!;
    } catch (error) {
      rmSync(viteCacheDir, { recursive: true, force: true });
      viteCacheDir = undefined;
      throw error;
    }
    browserHost = await CdpBrowserHost.launch();
  });

  afterAll(async () => {
    const host = browserHost;
    browserHost = undefined;
    if (host) await host.close();
    const server = viteServer;
    viteServer = undefined;
    if (server) await server.close();
    if (viteCacheDir) {
      rmSync(viteCacheDir, { recursive: true, force: true });
      viteCacheDir = undefined;
    }
  });

  return {
    async runScenario(scenario, width, height, body) {
      const dataDir = mkdtempSync(resolve(tmpdir(), 'notes-lifecycle-'));
      const clock = createManualClock('2026-12-15T10:00:00.000Z');
      const server = createQianduServer({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        webDistDir: resolve(dataDir, 'web'),
        authMode: /logout|password/.test(scenario) ? 'password' : 'none',
        clock,
        appVersion: 'test',
      });
      const { url } = await server.start();
      apiTarget = url;
      let browser: CdpBrowser | undefined;
      try {
        const db = server.getDatabase()!.db;
        const now = clock.toIsoString();
        if (scenario.startsWith('reader')) {
          const pdf = buildValidPdfFixture({
            pages: [{ lines: [{ text: 'reading source', y: 610 }] }],
          });
          mkdirSync(resolve(dataDir, 'books'), { recursive: true });
          writeFileSync(resolve(dataDir, 'books/fixture.pdf'), pdf);
        }
        db.prepare(
          `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at) VALUES ('book_lifecycle','lifecycle','Lifecycle book','fixture.pdf',1,'books/fixture.pdf','reflective','undecided',0,1,'readable',?,?)`,
        ).run(now, now);
        db.prepare(
          `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,extracted_at) VALUES ('book_lifecycle',1,'native','1','reading source','[]',1,14,?)`,
        ).run(now);
        const service = server.getNoteService()!;
        const makeNote = (quote: string) =>
          service.createNote('book_lifecycle', {
            bookId: 'book_lifecycle',
            type: 'margin',
            anchor: {
              kind: 'quote',
              physicalPage: 1,
              printedPage: '1',
              layerType: 'native',
              startOffset: quote === 'reading' ? 0 : 8,
              endOffset: quote === 'reading' ? 7 : 14,
              quote,
              contextBefore: '',
              contextAfter: '',
            },
          });
        const note = makeNote('reading');
        const highlight = makeNote('source');
        service.updateNote(note.id, { body: 'initial confirmed' });
        const root = viteUrl;
        browser = await browserHost!.createPage({ width, height });
        await browser.onNewDocument(controls);
        const editor = `[data-note-editor="${note.id}"]`;
        const bookRoute = '#/books/book_lifecycle/notes';
        const cachedBody = `cachedNotes().then(notes=>notes.find(note=>note.id==='${note.id}')?.body)`;
        const snapshotCount = `events.filter(event=>event.path==='/v1/books/book_lifecycle/notes').length`;
        const patchCount = `events.filter(event=>event.method==='PATCH').length`;
        const listCount = `events.filter(event=>event.path==='/v1/notes').length`;
        const deleteCount = `events.filter(event=>event.method==='DELETE').length`;
        const highlightButton = `document.querySelector('[data-delete-note="${highlight.id}"]')`;
        const undoButton = `document.querySelector('[data-undo-delete]:not([disabled])')`;
        const denyStorage = `Object.defineProperty(window,'localStorage',{configurable:true,get(){throw new DOMException('blocked','SecurityError')}});`;
        const unreadable = `(()=>{try{localStorage.getItem('probe');return false}catch(error){return error.name==='SecurityError'}})()`;
        let visit = 0;
        const page = browser;

        async function openNotes() {
          await page.navigate(root + `?visit=${visit++}` + bookRoute);
          await page.waitFor(
            'notes loaded',
            `document.querySelector('${editor}')`,
          );
          await page.waitFor(
            'full initial snapshot',
            `cachedNotes().then(notes=>notes.length===2)`,
          );
        }

        async function clearInSettings() {
          await page.evaluate(`location.hash='#/settings/access'`);
          await page.waitFor(
            'clear cache control',
            `document.body.innerText.includes('清理本地离线缓存')`,
          );
          await page.evaluate(
            `[...document.querySelectorAll('button')].find(button=>button.innerText.includes('清理本地离线缓存')).click()`,
          );
          await page.waitFor(
            'manual cache clear',
            `document.body.innerText.includes('已彻底清理本设备上的本地离线只读缓存')`,
          );
          expect(await page.evaluate('cachedNotes()')).toEqual([]);
        }

        async function openOther(route: string) {
          await page.send('Runtime.evaluate', {
            expression: `window.other=window.open(${JSON.stringify(root + route)},'_blank')`,
            userGesture: true,
          });
        }

        async function destroyInOther(logout: boolean, beforeClick = '') {
          await openOther('#/settings/access');
          await page.waitFor(
            'same-origin settings window',
            `window.other && other.document.body.innerText.includes('清理本地离线缓存')`,
          );
          const action = logout ? '退出登录' : '清理本地离线缓存';
          if (scenario.includes('sender restricted')) {
            await page.evaluate(
              `other.BroadcastChannel.prototype.postMessage=()=>{other.disabledBroadcast=true;throw new other.DOMException('closed','InvalidStateError')};void 0`,
            );
          }
          await page.evaluate(
            `${beforeClick};[...other.document.querySelectorAll('button')].find(button=>button.innerText.includes('${action}')).click()`,
          );
          await page.waitFor(
            'B destroyed cache through UI',
            logout
              ? `!other.document.body.innerText.includes('清理本地离线缓存') && other.document.querySelector('input[type="password"]')`
              : `other.document.body.innerText.includes('已彻底清理本设备上的本地离线只读缓存')`,
          );
          expect(await page.evaluate('cachedNotes()')).toEqual([]);
          if (scenario.includes('sender restricted')) {
            expect(await page.evaluate('other.disabledBroadcast')).toBe(true);
          }
        }

        async function setupOwnerPassword(password: string) {
          await page.navigate(root);
          await page.waitFor(
            'owner setup',
            `document.querySelectorAll('input[type="password"]').length===2`,
          );
          await page.evaluate(
            `document.querySelectorAll('input[type="password"]').forEach(input=>edit(input,${JSON.stringify(password)}))`,
          );
          await page.evaluate(
            `document.querySelector('button[type="submit"]').click()`,
          );
          await page.waitFor(
            'authenticated setup and committed shelf',
            `document.body.innerText.includes('Lifecycle book') && shelfCommitted`,
          );
        }

        await body({
          scenario,
          width,
          height,
          root,
          clock,
          server,
          db,
          service,
          browser: page,
          note,
          highlight,
          makeNote,
          editor,
          bookRoute,
          cachedBody,
          snapshotCount,
          patchCount,
          listCount,
          deleteCount,
          highlightButton,
          undoButton,
          denyStorage,
          unreadable,
          openNotes,
          clearInSettings,
          openOther,
          destroyInOther,
          setupOwnerPassword,
        });
        page.assertZeroErrors('note lifecycle');
      } finally {
        await browser?.close();
        apiTarget = undefined;
        await server.stop();
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}
