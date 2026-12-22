import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createManualClock } from '@qiandu/shared';
import { createServer, type Plugin, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createQianduServer } from '../../server/src/http/server.ts';
import { buildValidPdfFixture } from '../../server/test/pdf-fixture.ts';
import {
  CdpBrowser,
  CdpBrowserHost,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';

function browserAvailable() {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

const viteRoot = resolve(import.meta.dirname, '..');
let apiTarget: string | undefined;
let viteServer: ViteDevServer | undefined;
let viteCacheDir: string | undefined;
let viteUrl = '';
let browserHost: CdpBrowserHost | undefined;

function dynamicApiProxyPlugin(): Plugin {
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
        const target = apiTarget;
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

beforeAll(async () => {
  if (!browserAvailable()) return;
  viteCacheDir = mkdtempSync(resolve(tmpdir(), 'notes-lifecycle-vite-'));
  try {
    const server = await createServer({
      root: viteRoot,
      cacheDir: viteCacheDir,
      plugins: [dynamicApiProxyPlugin()],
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

for (const [width, height] of [
  [1280, 800],
  [720, 900],
] as const) {
  for (const scenario of [
    'queued writes',
    'shelf reconnect',
    'cancelled deletion',
    'cross-window clear',
    'cross-window logout',
    'online clear edit',
    'online clear error',
    'online clear delete',
    'departing cross-window edit',
    'departing edit',
    'departing undo',
    'departing delete',
    'cleared sessions',
    'timely undo',
    'online ordering',
    'reader after visit',
    'reader delayed list',
    'reader undo',
    'reader failures',
    'reader clear edit',
    'reader clear delete',
    'reader snapshot failure',
    'queued verification error',
    'queued verification offline',
    'logout normal reauth',
    'logout unreadable reauth',
    'logout quota reauth',
    'logout unreadable',
    'logout quota',
    'logout unreadable no broadcast reauth',
    'logout unreadable no broadcast',
    'online restricted storage',
    'online restricted storage no broadcast',
    'online restricted quota',
    'storage changes',
    'logout idle reauth',
    'logout idle unreadable no broadcast reauth',
    'logout late unreadable no broadcast reauth',
    'logout late unreadable no broadcast',
    'logout late unreadable',
    'logout late sender restricted reauth',
    'logout timer unreadable no broadcast',
    'logout refresh success unreadable no broadcast reauth',
    'logout refresh failure unreadable no broadcast',
    'logout debounce unreadable no broadcast reauth',
    'unavailable signals',
    'immediate undo no broadcast',
    'immediate undo password no broadcast',
  ]) {
    it.skipIf(!browserAvailable())(
      `protects ${scenario} at ${width}x${height}`,
      async () => {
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
          async function openNotes() {
            await browser!.navigate(root + `?visit=${visit++}` + bookRoute);
            await browser!.waitFor(
              'notes loaded',
              `document.querySelector('${editor}')`,
            );
            await browser!.waitFor(
              'full initial snapshot',
              `cachedNotes().then(notes=>notes.length===2)`,
            );
          }
          async function clearInSettings() {
            await browser!.evaluate(`location.hash='#/settings/access'`);
            await browser!.waitFor(
              'clear cache control',
              `document.body.innerText.includes('清理本地离线缓存')`,
            );
            await browser!.evaluate(
              `[...document.querySelectorAll('button')].find(button=>button.innerText.includes('清理本地离线缓存')).click()`,
            );
            await browser!.waitFor(
              'manual cache clear',
              `document.body.innerText.includes('已彻底清理本设备上的本地离线只读缓存')`,
            );
            expect(await browser!.evaluate('cachedNotes()')).toEqual([]);
          }
          async function openOther(route: string) {
            await browser!.send('Runtime.evaluate', {
              expression: `window.other=window.open(${JSON.stringify(root + route)},'_blank')`,
              userGesture: true,
            });
          }
          async function destroyInOther(logout: boolean, beforeClick = '') {
            await openOther('#/settings/access');
            await browser!.waitFor(
              'same-origin settings window',
              `window.other && other.document.body.innerText.includes('清理本地离线缓存')`,
            );
            const action = logout ? '退出登录' : '清理本地离线缓存';
            if (scenario.includes('sender restricted')) {
              await browser!.evaluate(
                `other.BroadcastChannel.prototype.postMessage=()=>{other.disabledBroadcast=true;throw new other.DOMException('closed','InvalidStateError')};void 0`,
              );
            }
            await browser!.evaluate(
              `${beforeClick};[...other.document.querySelectorAll('button')].find(button=>button.innerText.includes('${action}')).click()`,
            );
            await browser!.waitFor(
              'B destroyed cache through UI',
              logout
                ? `!other.document.body.innerText.includes('清理本地离线缓存') && other.document.querySelector('input[type="password"]')`
                : `other.document.body.innerText.includes('已彻底清理本设备上的本地离线只读缓存')`,
            );
            expect(await browser!.evaluate('cachedNotes()')).toEqual([]);
            if (scenario.includes('sender restricted'))
              expect(await browser!.evaluate('other.disabledBroadcast')).toBe(
                true,
              );
          }
          if (scenario === 'unavailable signals') {
            await browser.onNewDocument(
              `window.BroadcastChannel=undefined;${denyStorage}Object.defineProperty(window,'indexedDB',{get(){throw new DOMException('blocked','SecurityError')}})`,
            );
            await browser.navigate(root + bookRoute);
            await browser.waitFor(
              'notes loaded without storage',
              `document.querySelector('${editor}')`,
            );
            expect(
              await browser.evaluate(
                `typeof BroadcastChannel==='undefined' && ${unreadable} && (()=>{try{void indexedDB;return false}catch(error){return error.name==='SecurityError'}})()`,
              ),
            ).toBe(true);
            await browser.evaluate(`${highlightButton}.click()`);
            await browser.waitFor(
              'cannot verify ownership',
              `document.querySelector('[role="alert"]')?.innerText.includes('未确认')`,
            );
            expect(await browser.evaluate(deleteCount)).toBe(0);
            expect(service.getNote(highlight.id).id).toBe(highlight.id);
          }
          if (scenario === 'storage changes') {
            await openNotes();
            expect(await browser.evaluate(unreadable)).toBe(false);
            await browser.evaluate(
              `window.originalStorage=Object.getOwnPropertyDescriptor(window,'localStorage');void ${denyStorage}`,
            );
            expect(await browser.evaluate(unreadable)).toBe(true);
            await browser.evaluate(`edit('${editor}','fresh edit')`);
            await new Promise((resolve) => setTimeout(resolve, 900));
            expect.soft(await browser.evaluate(patchCount)).toBe(1);
            expect.soft(service.getNote(note.id)?.body).toBe('fresh edit');
            await browser.evaluate(`${highlightButton}.click()`);
            await new Promise((resolve) => setTimeout(resolve, 850));
            expect.soft(await browser.evaluate(deleteCount)).toBe(1);
            expect
              .soft(
                db
                  .prepare('SELECT deleted_at FROM notes WHERE id=?')
                  .get(highlight.id)?.deleted_at,
              )
              .toBeTruthy();
            expect(await browser.evaluate(`Boolean(${undoButton})`)).toBe(true);
            await browser.evaluate(`${undoButton}.click()`);
            await browser.waitFor(
              'restored',
              `window.undoResponseStatus===200 && ${highlightButton}`,
            );
            await browser.evaluate(
              `void Object.defineProperty(window,'localStorage',originalStorage)`,
            );
            expect(await browser.evaluate(unreadable)).toBe(false);
            await browser.evaluate(`edit('${editor}','storage restored')`);
            await browser.waitFor(
              'saved after recovery',
              `${cachedBody}.then(body=>body==='storage restored')`,
            );
            expect(service.getNote(note.id)?.body).toBe('storage restored');
          }
          if (scenario.startsWith('online clear')) {
            await openNotes();
            const editing = scenario !== 'online clear delete';
            const reject = scenario === 'online clear error';
            if (editing) {
              await browser.evaluate(
                `window.holdPatch=true;edit('${editor}','first submitted')`,
              );
              await browser.waitFor('first PATCH held', 'window.releasePatch');
              expect(service.getNote(note.id)?.body).toBe('first submitted');
              await browser.evaluate(`edit('${editor}','later online edit')`);
              await new Promise((resolve) => setTimeout(resolve, 1200));
              expect(await browser.evaluate(patchCount)).toBe(1);
            } else {
              await browser.evaluate(
                `window.holdMutation='DELETE';${highlightButton}.click()`,
              );
              await browser.waitFor('DELETE held', 'window.releaseMutation');
              expect(await browser.evaluate(deleteCount)).toBe(1);
              expect(
                db
                  .prepare('SELECT deleted_at FROM notes WHERE id=?')
                  .get(highlight.id)?.deleted_at,
              ).toBeTruthy();
            }
            const reads = await browser.evaluate(snapshotCount);
            const opens = await browser.evaluate('cacheOpens');
            await destroyInOther(false);
            await browser.evaluate('other.close()');
            expect(
              await browser.evaluate(
                `navigator.onLine && offlineEvents===0 && location.hash==='${bookRoute}' && versionChanges===1`,
              ),
            ).toBe(true);
            await browser.evaluate(
              editing
                ? `window.holdPatch=false;window.rejectPatch=${reject};releasePatch()`
                : 'releaseMutation()',
            );
            await new Promise((resolve) => setTimeout(resolve, 700));
            expect(await browser.evaluate('cachedNotes()')).toEqual([]);
            expect(await browser.evaluate(snapshotCount)).toBe(reads);
            expect(await browser.evaluate('cacheOpens')).toBe(opens);
            if (reject) {
              expect(await browser.evaluate(patchCount)).toBe(2);
              expect(service.getNote(note.id)?.body).toBe('first submitted');
              expect(
                await browser.evaluate(
                  `document.querySelector('[role="alert"]')?.innerText.includes('500') && !document.body.innerText.includes('离线只读')`,
                ),
              ).toBe(true);
            } else if (editing) {
              expect.soft(await browser.evaluate(patchCount)).toBe(2);
              expect
                .soft(service.getNote(note.id)?.body)
                .toBe('later online edit');
              await browser.evaluate(`location.hash='#/notes'`);
              await browser.waitFor(
                'all notes reopened',
                `document.querySelector('[data-notes-page] h2')?.innerText==='Lifecycle book' && document.querySelector('${editor}')`,
              );
              expect(
                await browser.evaluate(
                  `document.querySelector('${editor}').value`,
                ),
              ).toBe('later online edit');
              await browser.waitFor(
                'active revisit cached the latest body',
                `${cachedBody}.then(body=>body==='later online edit')`,
              );
            } else {
              expect
                .soft(await browser.evaluate(`!${highlightButton}`))
                .toBe(true);
              const undo = `document.querySelector('[data-undo-delete]:not([disabled])')`;
              expect(await browser.evaluate(`Boolean(${undo})`)).toBe(true);
              await browser.evaluate(`${undo}.click()`);
              await browser.waitFor(
                'undo restored online highlight',
                `window.undoResponseStatus===200 && ${highlightButton}`,
              );
              expect(
                await browser.evaluate(
                  `events.filter(event=>event.path.endsWith('/undo-delete')).length`,
                ),
              ).toBe(1);
              expect(
                db
                  .prepare('SELECT deleted_at FROM notes WHERE id=?')
                  .get(highlight.id)?.deleted_at,
              ).toBeNull();
            }
          }
          if (scenario.startsWith('reader')) {
            await browser.navigate(
              root + `#/books/book_lifecycle/read?page=1&noteId=${note.id}`,
            );
            await browser.waitFor(
              'reader with both notes',
              `document.querySelector('[data-source-pulse="${note.id}"] span') && cachedNotes().then(notes=>notes.length===2)`,
            );
            await browser.evaluate(
              `document.querySelector('[aria-label="展开阅读侧栏"]')?.click()`,
            );
            await browser.waitFor(
              'reader notes tab',
              `document.querySelector('[aria-label="阅读侧栏"]')`,
            );
            await browser.evaluate(
              `[...document.querySelectorAll('aside button')].find(button=>button.innerText.includes('笔记'))?.click()`,
            );
            await browser.waitFor(
              'reader cards',
              `document.querySelector('${editor}') && ${highlightButton}`,
            );
            const undo = `document.querySelector('[data-undo-delete]:not([disabled])')`;
            const sequence = await browser.evaluate<number>('snapshotSequence');
            expect(sequence).toBeGreaterThan(0);
            const delayed = scenario === 'reader delayed list';
            const reads = await browser.evaluate<number>(snapshotCount);
            if (scenario.startsWith('reader clear')) {
              const editing = scenario.endsWith('edit');
              await browser.evaluate(
                editing
                  ? `window.holdPatch=true;edit('${editor}','reader before clear')`
                  : `window.holdMutation='DELETE';${highlightButton}.click()`,
              );
              await browser.waitFor(
                'reader mutation held',
                editing ? 'window.releasePatch' : 'window.releaseMutation',
              );
              expect(service.getNote(note.id)?.body).toBe(
                editing ? 'reader before clear' : 'initial confirmed',
              );
              await destroyInOther(false);
              const opens = await browser.evaluate<number>('cacheOpens');
              await browser.evaluate(
                editing
                  ? 'window.holdPatch=false;releasePatch()'
                  : 'releaseMutation()',
              );
              if (editing) {
                await browser.evaluate(
                  `edit('${editor}','reader after clear')`,
                );
                await browser.waitFor(
                  'new reader edit online',
                  `${patchCount}===2 && document.querySelector('${editor}').value==='reader after clear'`,
                );
                expect(service.getNote(note.id)?.body).toBe(
                  'reader after clear',
                );
              } else {
                await browser.waitFor('reader clear keeps undo', undo, 1000);
                await browser.evaluate(`${undo}.click()`);
                await browser.waitFor(
                  'reader clear undo restored',
                  `window.undoResponseStatus===200 && ${highlightButton}`,
                  1000,
                );
                expect(service.getNote(highlight.id)?.id).toBe(highlight.id);
              }
              await new Promise((resolve) => setTimeout(resolve, 350));
              expect(await browser.evaluate('cachedNotes()')).toEqual([]);
              expect(await browser.evaluate(snapshotCount)).toBe(reads);
              expect(await browser.evaluate('cacheOpens')).toBe(opens);
              await browser.evaluate('other.close()');
              await browser.navigate(root + '?revisit' + bookRoute);
              await browser.waitFor(
                'reader clear active revisit caches',
                `cachedNotes().then(notes=>notes.length===2)`,
              );
            } else {
              if (delayed) {
                await openOther('v1/health');
                await browser.waitFor(
                  'second document',
                  `other.document.readyState==='complete' && other.location.pathname==='/v1/health'`,
                );
                await browser.evaluate(`other.eval(\`const original = window.fetch.bind(window);
                window.fetch = async (...args) => {
                  const response = await original(...args);
                  if (response.url.endsWith('/book_lifecycle/notes')) {
                    window.held = await response.clone().json();
                    await new Promise(resolve => window.release = resolve);
                  }
                  return response;
                };
                void import('/src/lib/notes-client.ts').then(module=>module.notesClient.listBookNotes('book_lifecycle')).then(()=>window.finished=true)\`)`);
                await browser.waitFor(
                  'B holds two actual notes',
                  `other.release && other.held.notes.length===2`,
                );
              } else {
                await openOther(bookRoute);
                await browser.waitFor(
                  'newer standalone snapshot',
                  `other.document.querySelector('${editor}') && cachedNotes().then(notes=>notes.length===2 && snapshotSequence>${sequence})`,
                );
                await browser.evaluate('other.close()');
                await browser.waitFor('visitor closed', 'other.closed');
              }
              if (scenario === 'reader after visit') {
                await browser.evaluate(
                  `performance.clearResourceTimings();edit('${editor}','reader confirmed')`,
                );
                // The recorded event precedes the request; wait for the PATCH response itself.
                await browser.waitFor(
                  'reader PATCH completed',
                  `${patchCount}===1 && performance.getEntriesByType('resource').some(entry=>entry.name.endsWith('/v1/notes/${note.id}') && entry.responseStatus===200)`,
                );
                expect(service.getNote(note.id)?.body).toBe('reader confirmed');
                await new Promise((resolve) => setTimeout(resolve, 350));
                expect
                  .soft(await browser.evaluate(cachedBody))
                  .toBe('reader confirmed');
              }
              if (scenario === 'reader snapshot failure') {
                await browser.evaluate(
                  `window.rejectSnapshot=true;edit('${editor}','reader snapshot retry')`,
                );
                await browser.waitFor(
                  'snapshot failed after confirmed PATCH',
                  `${snapshotCount}===${reads + 1} && performance.getEntriesByType('resource').some(entry=>entry.name.endsWith('/v1/notes/${note.id}') && entry.responseStatus===200)`,
                );
                expect(service.getNote(note.id)?.body).toBe(
                  'reader snapshot retry',
                );
                expect(await browser.evaluate(cachedBody)).toBe(
                  'initial confirmed',
                );
                expect(
                  await browser.evaluate(
                    `document.querySelector('[data-reader-toast]')`,
                  ),
                ).toBeNull();
                await browser.evaluate('window.rejectSnapshot=false');
              }
              if (scenario === 'reader failures') {
                await browser.evaluate(
                  `window.rejectPatch=true;edit('${editor}','failed edit')`,
                );
                await browser.waitFor(
                  'reader patch error',
                  `document.querySelector('[data-reader-toast]')?.innerText.includes('500')`,
                );
                await browser.evaluate(
                  `document.querySelector('[aria-label="关闭提示"]').click();window.rejectDelete=true;${highlightButton}.click()`,
                );
                await browser.waitFor(
                  'reader delete error',
                  `document.querySelector('[data-reader-toast]')?.innerText.includes('500') && ${highlightButton}`,
                );
                expect(await browser.evaluate(snapshotCount)).toBe(reads);
                expect(await browser.evaluate(cachedBody)).toBe(
                  'initial confirmed',
                );
                expect(service.getNote(note.id)?.body).toBe(
                  'initial confirmed',
                );
                await browser.evaluate('window.rejectDelete=false');
              }
              if (scenario === 'reader undo')
                await browser.evaluate('window.holdSnapshots=1');
              await browser.evaluate(`${highlightButton}.click()`);
              await browser.waitFor(
                'immediate reader undo',
                `!${highlightButton} && ${undo}`,
                1500,
              );
              expect(await browser.evaluate(deleteCount)).toBe(
                scenario === 'reader failures' ? 2 : 1,
              );
              expect(
                db
                  .prepare('SELECT deleted_at FROM notes WHERE id=?')
                  .get(highlight.id)?.deleted_at,
              ).toBeTruthy();
              if (scenario === 'reader undo') {
                await browser.waitFor(
                  'held reader snapshot',
                  'snapshotReleases.length===1',
                  1500,
                );
                await browser.evaluate(`${undo}.click()`);
                await browser.waitFor(
                  'undo before snapshot release',
                  `window.undoResponseStatus===200 && ${highlightButton}`,
                  1000,
                );
                expect(service.getNote(highlight.id)?.id).toBe(highlight.id);
                await browser.waitFor(
                  'restored snapshot',
                  `cachedNotes().then(notes=>snapshotSequence>${sequence + 1} && notes.length===2)`,
                );
                await browser.evaluate('snapshotReleases[0]()');
                await new Promise((resolve) => setTimeout(resolve, 350));
                expect(await browser.evaluate('cachedNotes()')).toHaveLength(2);
                expect(await browser.evaluate(snapshotCount)).toBe(reads + 2);
                expect(
                  await browser.evaluate(
                    `events.filter(event=>event.path.endsWith('/undo-delete')).length`,
                  ),
                ).toBe(1);
              } else {
                await browser
                  .waitFor(
                    'reader deletion cached',
                    `cachedNotes().then(notes=>notes.length===1)`,
                    1500,
                  )
                  .catch(() => undefined);
                expect
                  .soft(await browser.evaluate('cachedNotes()'))
                  .toHaveLength(1);
                clock.advanceBy(6100);
                if (scenario === 'reader failures') {
                  await browser.evaluate(`${undo}.click()`);
                  await browser.waitFor(
                    'reader undo expired',
                    `window.undoResponseStatus===409 && document.body.innerText.includes('5-second undo window has expired')`,
                  );
                }
                service.listNotes({ bookId: 'book_lifecycle' });
                expect(
                  db
                    .prepare('SELECT id FROM notes WHERE id=?')
                    .get(highlight.id),
                ).toBeUndefined();
                if (delayed) {
                  await browser.evaluate('other.release()');
                  await browser.waitFor(
                    'old snapshot processed',
                    'other.finished',
                  );
                  await browser.evaluate('other.close()');
                }
                const body = service.getNote(note.id)!.body;
                expect
                  .soft(await browser.evaluate('cachedNotes()'))
                  .toMatchObject([{ id: note.id, body }]);
                expect
                  .soft(await browser.evaluate(snapshotCount))
                  .toBe(
                    reads +
                      (scenario === 'reader after visit' ||
                      scenario === 'reader snapshot failure'
                        ? 2
                        : 1),
                  );
                await browser.evaluate(
                  `window.failure='network';location.hash='${bookRoute}'`,
                );
                await browser.waitFor(
                  'offline after reader',
                  `document.body.innerText.includes('不会自动补传') && document.querySelector('[data-notes-page] article')`,
                );
                expect
                  .soft(
                    await browser.evaluate(
                      `document.body.innerText.includes('${body}') && !document.body.innerText.includes('source')`,
                    ),
                  )
                  .toBe(true);
              }
            }
          }
          if (scenario.startsWith('queued verification')) {
            await openNotes();
            await browser.evaluate(
              `window.holdPatch=true;edit('${editor}','first submitted')`,
            );
            await browser.waitFor(
              'verification initial mutation',
              'window.releasePatch',
            );
            expect(service.getNote(note.id)?.body).toBe('first submitted');
            await browser.evaluate(`edit('${editor}','second queued')`);
            await new Promise((resolve) => setTimeout(resolve, 650));
            expect(await browser.evaluate(patchCount)).toBe(1);
            const offline = scenario.endsWith('offline');
            await browser.evaluate(
              `${offline ? 'window.holdSession=true' : 'window.rejectSession=true'};window.holdPatch=false;releasePatch()`,
            );
            if (offline) {
              await browser.waitFor(
                'session verification held',
                'window.releaseSession',
              );
              await browser.evaluate(
                `window.dispatchEvent(new Event('offline'))`,
              );
              await browser.waitFor(
                'verification cancelled while offline',
                `document.body.innerText.includes('离线只读')`,
              );
              await browser.evaluate(
                'window.dispatchEvent(new Event("online"));window.holdSession=false;releaseSession()',
              );
              await browser.waitFor(
                'same page recovered',
                `document.querySelector('${editor}') && !document.body.innerText.includes('离线只读')`,
              );
            } else {
              await browser.waitFor(
                'verification error reported',
                `document.querySelector('[role="alert"]')?.innerText.includes('无法确认登录状态')`,
              );
              await browser.evaluate('window.rejectSession=false');
            }
            await new Promise((resolve) => setTimeout(resolve, 350));
            expect(await browser.evaluate(patchCount)).toBe(1);
            expect(service.getNote(note.id)?.body).toBe('first submitted');
            await browser.evaluate(`edit('${editor}','fresh retry')`);
            await browser.waitFor(
              'fresh retry saved',
              `cachedNotes().then(notes=>notes.some(note=>note.body==='fresh retry'))`,
            );
            expect(await browser.evaluate(patchCount)).toBe(2);
            expect(service.getNote(note.id)?.body).toBe('fresh retry');
          }
          if (
            scenario.startsWith('cross-window') ||
            scenario.startsWith('immediate undo') ||
            scenario.startsWith('logout') ||
            scenario.startsWith('online restricted')
          ) {
            const logout = scenario.includes('logout');
            const password = `synthetic-${crypto.randomUUID()}`;
            if (logout || scenario.includes('password')) {
              await browser.navigate(root);
              await browser.waitFor(
                'owner setup',
                `document.querySelectorAll('input[type="password"]').length===2`,
              );
              await browser.evaluate(
                `document.querySelectorAll('input[type="password"]').forEach(input=>edit(input,${JSON.stringify(password)}))`,
              );
              await browser.evaluate(
                `document.querySelector('button[type="submit"]').click()`,
              );
              await browser.waitFor(
                'authenticated setup and committed shelf',
                `document.body.innerText.includes('Lifecycle book') && shelfCommitted`,
              );
            }
            if (scenario.startsWith('immediate undo')) {
              await browser.onNewDocument('window.BroadcastChannel=undefined');
              await openNotes();
              expect(await browser.evaluate('typeof BroadcastChannel')).toBe(
                'undefined',
              );
              await browser.evaluate(
                `window.rejectSession=true;${highlightButton}.click()`,
              );
              await browser.waitFor(
                'failed preflight',
                `window.sessionRejected && document.querySelector('[role="alert"]')?.innerText.includes('未确认')`,
              );
              expect(await browser.evaluate(deleteCount)).toBe(0);
              expect(service.getNote(highlight.id).id).toBe(highlight.id);
              await browser.evaluate('window.rejectSession=false');
              for (const fault of ['normal', 'slow', 'failed']) {
                await browser.evaluate(
                  `window.holdMutation='DELETE';window.releaseMutation=null;${highlightButton}.click()`,
                );
                await browser.waitFor('soft deleted', 'window.releaseMutation');
                expect(
                  db
                    .prepare('SELECT deleted_at FROM notes WHERE id=?')
                    .get(highlight.id)?.deleted_at,
                ).toBeTruthy();
                expect(
                  await browser.evaluate(
                    `Date.parse(heldMutationPayload.undoExpiresAt)`,
                  ),
                ).toBe(clock.now().getTime() + 5000);
                await browser.evaluate(
                  `window.holdMutation=null;window.holdSession=${fault === 'slow'};window.rejectSession=${fault === 'failed'};releaseMutation()`,
                );
                await new Promise((resolve) => setTimeout(resolve, 650));
                expect(
                  await browser.evaluate(
                    `!${highlightButton} && Boolean(${undoButton})`,
                  ),
                  fault,
                ).toBe(true);
                expect(
                  await browser.evaluate(
                    'cachedNotes().then(notes=>notes.length)',
                  ),
                ).toBe(1);
                await browser.evaluate(`${undoButton}.click()`);
                await browser.waitFor(
                  'immediate undo',
                  `window.undoResponseStatus===200 && ${highlightButton} && cachedNotes().then(notes=>notes.length===2)`,
                  2000,
                );
                expect(
                  db
                    .prepare('SELECT deleted_at FROM notes WHERE id=?')
                    .get(highlight.id)?.deleted_at,
                ).toBeNull();
                await browser.evaluate(
                  `window.holdSession=false;window.rejectSession=false;window.releaseSession?.();window.undoResponseStatus=null`,
                );
              }
              expect(await browser.evaluate(deleteCount)).toBe(3);
              expect(
                await browser.evaluate(
                  `events.filter(event=>event.path.endsWith('/undo-delete')).length`,
                ),
              ).toBe(3);
              if (!scenario.includes('password')) {
                await browser.evaluate(
                  `window.holdMutation='DELETE';window.releaseMutation=null;${highlightButton}.click()`,
                );
                await browser.waitFor(
                  'confirmed DELETE delayed',
                  'window.releaseMutation',
                );
                await new Promise((resolve) => setTimeout(resolve, 5100));
                clock.advanceBy(5100);
                await browser.evaluate('releaseMutation()');
                await browser.waitFor(
                  'expired on arrival',
                  `!${highlightButton} && !${undoButton} && document.querySelector('[role="alert"]')?.innerText.includes('撤销时间已过') && cachedNotes().then(notes=>notes.length===1)`,
                );
              }
            } else if (!scenario.startsWith('cross-window')) {
              const restricted = scenario.startsWith(
                'online restricted storage',
              );
              const reauth = scenario.endsWith('reauth');
              const debounce = scenario.includes('debounce');
              const timer = scenario.includes('timer');
              const idle = scenario.includes('idle') || debounce;
              const refresh = scenario.includes('refresh');
              const late = scenario.includes('late');
              const denyWrites = `Storage.prototype.setItem=()=>{throw new DOMException('full','QuotaExceededError')};`;
              if (scenario.includes('no broadcast'))
                await browser.onNewDocument(
                  'window.BroadcastChannel=undefined',
                );
              if (scenario.includes('unreadable') || restricted)
                await browser.onNewDocument(denyStorage);
              if (scenario === 'online restricted quota')
                await browser.onNewDocument(denyWrites);
              await browser.navigate(root + '?initial' + bookRoute);
              await browser.waitFor(
                'editable note',
                `document.querySelector('${editor}')`,
              );
              if (scenario === 'logout quota')
                await browser.evaluate(denyWrites);
              expect(await browser.evaluate(unreadable)).toBe(
                scenario.includes('unreadable') || restricted,
              );
              expect(await browser.evaluate('typeof BroadcastChannel')).toBe(
                scenario.includes('no broadcast') ? 'undefined' : 'function',
              );
              if (!idle) {
                await browser.evaluate(
                  `window.holdPatch=true;edit('${editor}','first submitted')`,
                );
                await browser.waitFor(
                  'submitted first patch',
                  'window.releasePatch',
                );
                expect(service.getNote(note.id)?.body).toBe('first submitted');
                if (!refresh && !timer) {
                  await browser.evaluate(`edit('${editor}','later queued')`);
                  await new Promise((resolve) => setTimeout(resolve, 1200));
                }
                expect(await browser.evaluate(patchCount)).toBe(1);
                if (late) {
                  await browser.evaluate(
                    `window.holdSession=true;window.holdPatch=false;releasePatch()`,
                  );
                  await browser.waitFor(
                    'queued check held',
                    'window.releaseSession',
                  );
                  expect(await browser.evaluate('window.sessionStatus')).toBe(
                    200,
                  );
                  expect(await browser.evaluate(patchCount)).toBe(1);
                  await browser.waitFor(
                    'first automatic list returned',
                    `performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/notes' && entry.responseStatus===200).length>=2`,
                  );
                } else if (refresh) {
                  await browser.evaluate(
                    `window.delayList=true;window.failDelivery=${scenario.includes('failure')};window.holdPatch=false;releasePatch()`,
                  );
                  await browser.waitFor(
                    'automatic list held',
                    'window.deliverList',
                  );
                  expect(await browser.evaluate('window.listStatus')).toBe(200);
                }
              } else expect(await browser.evaluate(patchCount)).toBe(0);
              const listsBeforeLogout = await browser.evaluate(listCount);
              if (logout) {
                const authenticated = `fetch('/v1/auth/status').then(response=>response.json()).then(status=>status.authenticated)`;
                await destroyInOther(
                  true,
                  timer
                    ? 'window.holdPatch=false;releasePatch()'
                    : debounce
                      ? `edit('${editor}','unsaved draft')`
                      : scenario.includes('quota')
                        ? `other.eval(${JSON.stringify(denyWrites)})`
                        : !reauth
                          ? `other.eval(${JSON.stringify(denyStorage)})`
                          : '',
                );
                expect(await browser.evaluate(authenticated)).toBe(false);
                if (reauth) {
                  await browser.evaluate(
                    `edit(other.document.querySelector('input[type="password"]'),${JSON.stringify(password)})`,
                  );
                  await browser.evaluate(
                    `other.document.querySelector('button[type="submit"]').click()`,
                  );
                  await browser.waitFor('B signed back in', authenticated);
                  expect(await browser.evaluate(authenticated)).toBe(true);
                }
                await browser.evaluate('other.close()');
                await browser.waitFor('settings closed', 'other.closed');
              }
              if (!idle && !timer)
                await browser.evaluate(
                  late
                    ? 'window.holdSession=false;releaseSession()'
                    : refresh
                      ? 'window.delayList=false;deliverList()'
                      : 'window.holdPatch=false;releasePatch()',
                );
              await new Promise((resolve) => setTimeout(resolve, 950));
              if (logout)
                expect(await browser.evaluate(listCount)).toBe(
                  listsBeforeLogout,
                );
              const expectedPatches = idle ? 0 : logout ? 1 : 2;
              const expectedBody = [
                'initial confirmed',
                'first submitted',
                'later queued',
              ][expectedPatches];
              expect
                .soft(await browser.evaluate(patchCount))
                .toBe(expectedPatches);
              expect
                .soft(
                  await browser.evaluate(
                    `performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/notes/${note.id}').map(entry=>entry.responseStatus)`,
                  ),
                )
                .toEqual(Array(expectedPatches).fill(200));
              expect.soft(service.getNote(note.id)?.body).toBe(expectedBody);
              expect
                .soft(
                  await browser.evaluate(
                    `document.querySelector('[role="alert"]')?.innerText || ''`,
                  ),
                )
                .toBe('');
              expect(await browser.evaluate('cachedNotes()')).toEqual([]);
              if (reauth) {
                expect(
                  await browser.evaluate(
                    `!document.querySelector('${editor}') && !!document.querySelector('[data-reload-notes]')`,
                  ),
                ).toBe(true);
                await browser.evaluate(
                  `document.querySelector('[data-reload-notes]').click()`,
                );
                await browser.waitFor(
                  'new login editor',
                  `document.querySelector('${editor}:not(:disabled)')?.value==='${expectedBody}'`,
                );
                await browser.evaluate(`edit('${editor}','new login')`);
                await new Promise((resolve) => setTimeout(resolve, 1200));
                expect(service.getNote(note.id)?.body).toBe('new login');
                expect(await browser.evaluate(patchCount)).toBe(
                  expectedPatches + 1,
                );
                await browser.evaluate(`location.hash='#/notes'`);
                await browser.waitFor(
                  'fresh edit reopened',
                  `document.querySelector('[data-notes-page] h2')?.innerText==='Lifecycle book' && document.querySelector('${editor}')?.value==='new login'`,
                );
              }
            }
            for (const operation of scenario.startsWith('cross-window')
              ? ['unopened snapshot', 'patch', 'snapshot']
              : []) {
              if (operation === 'unopened snapshot') {
                await browser.navigate(root + 'v1/health');
                expect(await browser.evaluate('cacheOpens')).toBe(0);
                await browser.evaluate(
                  `window.holdSnapshots=1;void import('/src/lib/notes-client.ts').then(module=>module.notesClient.listBookNotes('book_lifecycle'))`,
                );
                await browser.waitFor(
                  'GET before any cache connection',
                  'snapshotReleases.length===1',
                );
                expect(await browser.evaluate('cacheOpens')).toBe(0);
              } else {
                await openNotes();
                await browser.evaluate(
                  operation === 'patch'
                    ? `window.holdPatch=true;edit('${editor}','old patch ${width}')`
                    : `window.holdSnapshots=1;edit('${editor}','old snapshot ${width}')`,
                );
                await browser.waitFor(
                  'old response confirmed and held',
                  operation === 'patch'
                    ? 'window.releasePatch'
                    : 'snapshotReleases.length===1',
                );
                expect(service.getNote(note.id)?.body).toBe(
                  `old ${operation} ${width}`,
                );
                if (logout && operation === 'patch') {
                  await browser.evaluate(
                    `edit('${editor}','must not cross logout')`,
                  );
                  await new Promise((resolve) => setTimeout(resolve, 600));
                  expect(await browser.evaluate(patchCount)).toBe(1);
                }
                await browser.evaluate(`location.hash='#/settings/access'`);
                await browser.waitFor(
                  'A left notes',
                  `document.body.innerText.includes('清理本地离线缓存')`,
                );
              }
              await destroyInOther(logout);
              expect(await browser.evaluate('versionChanges')).toBe(
                operation === 'unopened snapshot' ? 0 : 1,
              );
              if (logout)
                expect(
                  await browser.evaluate(
                    `fetch('/v1/auth/status').then(response=>response.json()).then(status=>status.authenticated)`,
                  ),
                ).toBe(false);
              const reads = await browser.evaluate<number>(snapshotCount);
              const opens = await browser.evaluate<number>('cacheOpens');
              await browser.evaluate(
                operation === 'patch'
                  ? 'window.holdPatch=false;releasePatch()'
                  : 'snapshotReleases.splice(0).forEach(release=>release())',
              );
              await new Promise((resolve) => setTimeout(resolve, 800));
              expect
                .soft(await browser.evaluate('cachedNotes()'), operation)
                .toEqual([]);
              expect
                .soft(await browser.evaluate(snapshotCount), operation)
                .toBe(reads);
              expect
                .soft(await browser.evaluate('cacheOpens'), operation)
                .toBe(opens);
              if (logout && operation === 'patch') {
                expect(await browser.evaluate(patchCount)).toBe(1);
                expect(service.getNote(note.id)?.body).toBe(
                  `old patch ${width}`,
                );
              }
              await browser.evaluate('other.close()');
              if (logout) {
                await browser.navigate(root);
                await browser.waitFor(
                  'login after logout',
                  `document.querySelector('input[type="password"]')`,
                );
                await browser.evaluate(
                  `edit('input[type="password"]',${JSON.stringify(password)})`,
                );
                await browser.evaluate(
                  `document.querySelector('button[type="submit"]').click()`,
                );
                await browser.waitFor(
                  'authenticated again and committed shelf',
                  `document.body.innerText.includes('Lifecycle book') && shelfCommitted`,
                );
              }
              await openNotes();
              expect(await browser.evaluate(cachedBody)).toBe(
                service.getNote(note.id)?.body,
              );
            }
          }
          if (scenario.startsWith('departing')) {
            const editing = scenario.endsWith('edit');
            const otherDeletes = scenario === 'departing cross-window edit';
            const keepHighlight =
              scenario !== 'departing delete' && !otherDeletes;
            await openNotes();
            if (scenario === 'departing undo') {
              await browser.evaluate(`${highlightButton}.click()`);
              await browser.waitFor(
                'deletion committed before undo',
                `document.querySelector('[data-undo-delete]:not([disabled])') && cachedNotes().then(notes=>notes.length===1)`,
              );
            }
            const before = await browser.evaluate<number>(snapshotCount);
            await browser.evaluate(
              `window.holdSnapshots=2;` +
                (editing
                  ? `edit('${editor}','online write ${width}')`
                  : scenario === 'departing undo'
                    ? `document.querySelector('[data-undo-delete]').click()`
                    : `${highlightButton}.click()`),
            );
            await browser.waitFor(
              'independent snapshot A and refresh B held',
              'snapshotReleases.length===2',
            );
            expect(await browser.evaluate(snapshotCount)).toBe(before + 2);
            await browser.waitFor(
              'write visible online',
              editing
                ? `document.querySelector('${editor}')?.value==='online write ${width}'`
                : scenario === 'departing undo'
                  ? highlightButton
                  : `!${highlightButton}`,
            );
            expect(service.getNote(note.id)?.body).toBe(
              editing ? `online write ${width}` : 'initial confirmed',
            );
            if (scenario === 'departing delete') {
              clock.advanceBy(6100);
              service.listNotes({ bookId: 'book_lifecycle' });
              expect(
                db.prepare('SELECT id FROM notes WHERE id=?').get(highlight.id),
              ).toBeUndefined();
            } else
              expect(
                db
                  .prepare('SELECT deleted_at FROM notes WHERE id=?')
                  .get(highlight.id)?.deleted_at,
              ).toBeNull();
            await browser.evaluate(`location.hash='#/settings/access'`);
            await browser.waitFor(
              'page refresh B cancelled',
              'window.cancelledRefresh',
            );
            if (otherDeletes) {
              expect(await browser.evaluate(patchCount)).toBe(1);
              await openOther(bookRoute);
              await browser.waitFor(
                'C established full snapshot',
                `other.${highlightButton} && cachedNotes().then(notes=>notes.length===2 && notes.some(note=>note.body==='online write ${width}'))`,
              );
              await browser.evaluate(`other.${highlightButton}.click()`);
              await browser.waitFor(
                'C committed deletion',
                `other.document.querySelector('[data-undo-delete]') && cachedNotes().then(notes=>notes.length===1 && notes[0].id==='${note.id}')`,
              );
              expect(
                await browser.evaluate(
                  `other.performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/notes/${highlight.id}').length`,
                ),
              ).toBe(1);
              expect(
                await browser.evaluate(
                  `other.performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/books/book_lifecycle/notes').length`,
                ),
              ).toBeGreaterThanOrEqual(2);
              clock.advanceBy(6100);
              service.listNotes({ bookId: 'book_lifecycle' });
              expect(
                db.prepare('SELECT id FROM notes WHERE id=?').get(highlight.id),
              ).toBeUndefined();
              await browser.evaluate('other.close()');
              await browser.waitFor('C closed', 'other.closed');
            }
            await browser.evaluate(
              'snapshotReleases.splice(0).forEach(release=>release())',
            );
            await new Promise((resolve) => setTimeout(resolve, 750));
            expect
              .soft(await browser.evaluate(cachedBody))
              .toBe(service.getNote(note.id)?.body);
            expect
              .soft(
                await browser.evaluate(
                  `cachedNotes().then(notes=>notes.some(note=>note.id==='${highlight.id}'))`,
                ),
              )
              .toBe(keepHighlight);
            await browser.evaluate(
              `window.failure='network';location.hash='${bookRoute}'`,
            );
            await browser.waitFor(
              'offline list',
              `document.body.innerText.includes('不会自动补传') && document.querySelector('[data-notes-page] article')`,
            );
            expect
              .soft(
                await browser.evaluate(
                  `document.body.innerText.includes('online write ${width}')`,
                ),
              )
              .toBe(editing);
            expect
              .soft(
                await browser.evaluate(
                  `document.body.innerText.includes('source')`,
                ),
              )
              .toBe(keepHighlight);
          }
          for (const recovery of scenario === 'queued writes'
            ? ['route', 'http', 'event']
            : scenario === 'shelf reconnect'
              ? ['shelf']
              : []) {
            await openNotes();
            const confirmed = `confirmed ${recovery} ${width}`;
            await browser.evaluate(
              `window.holdPatch=true;edit('${editor}',${JSON.stringify(confirmed)})`,
            );
            await browser.waitFor(
              'first PATCH response held',
              'window.releasePatch',
            );
            expect(service.getNote(note.id)?.body).toBe(confirmed);
            await browser.evaluate(
              `edit('${editor}','must never arrive ${recovery} ${width}')`,
            );
            await new Promise((resolve) => setTimeout(resolve, 500));
            expect(
              await browser.evaluate(
                `events.filter(event=>event.method==='PATCH').length`,
              ),
            ).toBe(1);
            if (recovery === 'shelf') {
              await browser.evaluate(
                `window.failShelf=true;location.hash='#/'`,
              );
              await browser.waitFor(
                'offline shelf',
                `document.body.innerText.includes('离线只读缓存')`,
              );
              expect(
                await browser.evaluate('navigator.onLine && offlineEvents===0'),
              ).toBe(true);
              await browser.evaluate(
                `window.failShelf=false;[...document.querySelectorAll('button')].find(button=>button.innerText.includes('重新连线')).click()`,
              );
              await browser.waitFor(
                'online shelf',
                `document.body.innerText.includes('Lifecycle book') && !document.body.innerText.includes('离线只读缓存')`,
              );
              await browser.evaluate(`location.hash='${bookRoute}'`);
              await browser.waitFor(
                'returned before first response',
                `document.querySelector('[data-notes-page]')`,
              );
            } else if (recovery === 'event') {
              await browser.evaluate(`location.hash='#/settings/access'`);
              await browser.waitFor(
                'left notes with pending writes',
                `document.body.innerText.includes('清理本地离线缓存')`,
              );
              await browser.evaluate(
                `window.dispatchEvent(new Event('offline'));window.dispatchEvent(new Event('online'))`,
              );
              await browser.waitFor(
                'app reconnected outside notes route',
                `document.body.innerText.includes('清理本地离线缓存')`,
              );
              await browser.evaluate(`location.hash='${bookRoute}'`);
              await new Promise((resolve) => setTimeout(resolve, 350));
            } else {
              await browser.evaluate(
                recovery === 'route'
                  ? `window.failure='network';location.hash='#/notes'`
                  : `window.failure='network';edit('#notes-search','offline trigger')`,
              );
              await browser.waitFor(
                'network error enters read only',
                `document.body.innerText.includes('不会自动补传') && !document.querySelector('textarea')`,
              );
              expect(await browser.evaluate('navigator.onLine')).toBe(true);
              if (recovery === 'route') {
                await browser.evaluate(
                  `window.failure=null;location.hash='${bookRoute}'`,
                );
                await new Promise((resolve) => setTimeout(resolve, 350));
              } else {
                await browser.evaluate(
                  `window.failure='http';edit('#notes-search','HTTP recovery')`,
                );
                await browser.waitFor(
                  'HTTP error exits local offline',
                  `document.querySelector('[role="alert"]')?.innerText.includes('500') && !document.body.innerText.includes('离线只读')`,
                );
              }
            }
            await browser.evaluate(
              'window.holdPatch=false;window.releasePatch()',
            );
            await new Promise((resolve) => setTimeout(resolve, 600));
            expect
              .soft(
                await browser.evaluate(
                  `events.filter(event=>event.method==='PATCH').length`,
                ),
                recovery,
              )
              .toBe(1);
            expect
              .soft(service.getNote(note.id)?.body, recovery)
              .toBe(confirmed);
            expect
              .soft(await browser.evaluate(cachedBody), recovery)
              .toBe(confirmed);
          }

          for (const recovery of scenario === 'cancelled deletion'
            ? ['online', 'http']
            : []) {
            await openNotes();
            const initial = `before deletion ${recovery}`;
            const fresh = `new online intent ${recovery}`;
            await browser.evaluate(
              `window.holdPatch=true;edit('${editor}','${initial}')`,
            );
            await browser.waitFor(
              'confirmed PATCH held',
              'window.releasePatch',
            );
            expect(service.getNote(note.id)?.body).toBe(initial);
            await browser.evaluate(
              `window.holdList=true;edit('#notes-search','reading')`,
            );
            await browser.waitFor('search pending', 'window.releaseList');
            await browser.evaluate(
              `document.querySelector('[data-delete-note="${note.id}"]').click()`,
            );
            await browser.waitFor(
              'confirm delete',
              `document.querySelector('[data-confirm-delete-note]')`,
            );
            await browser.evaluate(
              `document.querySelector('[data-confirm-delete-note]').click()`,
            );
            await browser.waitFor(
              'delete queued',
              `document.querySelector('[data-confirm-delete-note]:disabled')`,
            );
            expect(await browser.evaluate(deleteCount)).toBe(0);
            await browser.evaluate(
              `window.holdList=false;window.failure='network';releaseList()`,
            );
            await browser.waitFor(
              'offline cancels delete',
              `document.body.innerText.includes('不会自动补传') && !document.querySelector('textarea') && !document.querySelector('[data-confirm-delete-note]')`,
            );
            if (recovery === 'http') {
              await browser.evaluate(
                `window.failure='http';edit('#notes-search','HTTP recovery')`,
              );
              await browser.waitFor(
                'same page HTTP recovery',
                `document.querySelector('[role="alert"]')?.innerText.includes('500') && !document.body.innerText.includes('离线只读')`,
              );
              await browser.evaluate('window.holdPatch=false;releasePatch()');
            }
            await browser.evaluate(
              `window.failure=null;edit('#notes-search','')`,
            );
            if (recovery === 'online') {
              await new Promise((resolve) => setTimeout(resolve, 350));
              await browser.evaluate('window.holdPatch=false;releasePatch()');
            }
            await browser.waitFor(
              'same editor recovered',
              `document.querySelector('${editor}')?.value==='${initial}'`,
            );
            await browser.evaluate(`edit('${editor}','${fresh}')`);
            await new Promise((resolve) => setTimeout(resolve, 1200));
            expect(await browser.evaluate(deleteCount)).toBe(0);
            expect.soft(await browser.evaluate(patchCount), recovery).toBe(2);
            expect.soft(service.getNote(note.id)?.body, recovery).toBe(fresh);
            expect
              .soft(await browser.evaluate(cachedBody), recovery)
              .toBe(fresh);
          }

          for (const operation of scenario === 'cleared sessions'
            ? [
                'patch',
                'snapshot',
                'logout',
                'snapshot logout',
                'delete',
                'undo',
              ]
            : []) {
            await openNotes();
            if (operation.startsWith('snapshot')) {
              await browser.evaluate(
                `window.holdSnapshots=1;edit('${editor}','snapshot before clear ${width}')`,
              );
              await browser.waitFor(
                'old full-book GET held',
                'snapshotReleases.length===1',
              );
            } else if (operation === 'delete' || operation === 'undo') {
              if (operation === 'undo') {
                await browser.evaluate(
                  `document.querySelector('[data-delete-note="${highlight.id}"]').click()`,
                );
                await browser.waitFor(
                  'delete before delayed undo',
                  `document.querySelector('[data-undo-delete]:not([disabled])')`,
                );
              }
              await browser.evaluate(
                operation === 'delete'
                  ? `window.holdMutation='DELETE';document.querySelector('[data-delete-note="${highlight.id}"]').click()`
                  : `window.holdMutation='POST';document.querySelector('[data-undo-delete]').click()`,
              );
              await browser.waitFor(
                'mutation succeeded but response held',
                'window.releaseMutation',
              );
            } else {
              await browser.evaluate(
                `window.holdPatch=true;edit('${editor}','pending before ${operation} ${width}')`,
              );
              await browser.waitFor(
                'old PATCH held before destroying cache',
                'window.releasePatch',
              );
              expect(service.getNote(note.id)?.body).toBe(
                `pending before ${operation} ${width}`,
              );
            }
            if (operation.endsWith('logout')) {
              await browser.evaluate(`location.hash='#/settings/access'`);
              await browser.waitFor(
                'settings before logout',
                `document.body.innerText.includes('本地离线只读缓存')`,
              );
              await browser.evaluate(
                `import('/src/lib/auth-client.ts').then(module=>module.authClient.logout())`,
              );
              expect(await browser.evaluate('cachedNotes()')).toEqual([]);
            } else await clearInSettings();
            const snapshotCount = await browser.evaluate<number>(
              `events.filter(event=>event.path==='/v1/books/book_lifecycle/notes').length`,
            );
            await browser.evaluate(
              operation.startsWith('snapshot')
                ? 'snapshotReleases.splice(0).forEach(release=>release())'
                : operation === 'delete' || operation === 'undo'
                  ? 'window.releaseMutation()'
                  : 'window.holdPatch=false;window.releasePatch()',
            );
            await new Promise((resolve) => setTimeout(resolve, 600));
            expect
              .soft(await browser.evaluate('cachedNotes()'), operation)
              .toEqual([]);
            expect
              .soft(
                await browser.evaluate(
                  `events.filter(event=>event.path==='/v1/books/book_lifecycle/notes').length`,
                ),
                operation,
              )
              .toBe(snapshotCount);
            if (operation === 'delete') {
              const token = await browser.evaluate<string>(
                'heldMutationPayload.undoToken',
              );
              service.undoDeleteNote(highlight.id, token);
            }
          }

          if (scenario === 'timely undo') {
            await openNotes();
            await browser.evaluate(
              `window.holdSnapshots=1;document.querySelector('[data-delete-note="${highlight.id}"]').click()`,
            );
            await browser.waitFor(
              'snapshot held after DELETE',
              `snapshotReleases.length===1 && document.querySelector('[data-undo-delete]:not([disabled])')`,
            );
            expect(
              db
                .prepare('SELECT deleted_at FROM notes WHERE id=?')
                .get(highlight.id)?.deleted_at,
            ).not.toBeNull();
            await browser.evaluate(
              `window.undoClickedAt=performance.now();document.querySelector('[data-undo-delete]').click()`,
            );
            await new Promise((resolve) => setTimeout(resolve, 350));
            expect
              .soft(await browser.evaluate('window.undoResponseStatus'))
              .toBe(200);
            expect
              .soft(
                db
                  .prepare('SELECT deleted_at FROM notes WHERE id=?')
                  .get(highlight.id)?.deleted_at,
              )
              .toBeNull();
            await new Promise((resolve) => setTimeout(resolve, 4850));
            clock.advanceBy(5200);
            await browser.evaluate(
              'snapshotReleases.splice(0).forEach(release=>release())',
            );
            await new Promise((resolve) => setTimeout(resolve, 250));
            expect(await browser.evaluate('window.undoResponseStatus')).toBe(
              200,
            );
            expect(
              await browser.evaluate(
                `events.find(event=>event.path.endsWith('/undo-delete')).at-undoClickedAt`,
              ),
            ).toBeLessThan(1000);
            expect(service.getNote(highlight.id)?.id).toBe(highlight.id);
            await browser.waitFor(
              'restored note visible online',
              `document.querySelector('[data-delete-note="${highlight.id}"]')`,
            );
            expect(
              await browser.evaluate(
                `cachedNotes().then(notes=>notes.some(note=>note.id==='${highlight.id}'))`,
              ),
            ).toBe(true);

            await browser.evaluate(`edit('${editor}','latest edit ${width}')`);
            await browser.waitFor(
              'edited snapshot agrees',
              `cachedNotes().then(notes=>notes.some(note=>note.id==='${note.id}' && note.body==='latest edit ${width}'))`,
            );
            expect(service.getNote(note.id)?.body).toBe(`latest edit ${width}`);

            const expiring = makeNote('source');
            await browser.evaluate(`edit('#notes-search','source')`);
            await browser.waitFor(
              'expiring highlight listed',
              `document.querySelector('[data-delete-note="${expiring.id}"]') && cachedNotes().then(notes=>notes.some(note=>note.id==='${expiring.id}'))`,
            );
            const completedReads = `performance.getEntriesByType('resource').filter(entry=>new URL(entry.name).pathname==='/v1/books/book_lifecycle/notes').length`;
            const beforeExpiry = await browser.evaluate<number>(completedReads);
            await browser.evaluate(
              `document.querySelector('[data-delete-note="${expiring.id}"]').click()`,
            );
            await browser.waitFor(
              'real undo expiry token',
              `document.querySelector('[data-undo-delete]:not([disabled])') && ${completedReads}>=${beforeExpiry + 2}`,
            );
            clock.advanceBy(5001);
            await browser.evaluate(
              `document.querySelector('[data-undo-delete]').click()`,
            );
            await browser.waitFor(
              'real 409 expiry message',
              `window.undoResponseStatus===409 && document.querySelector('[role="alert"]')?.innerText.includes('5-second undo window has expired')`,
            );
            expect(
              service
                .listNotes({ bookId: 'book_lifecycle' })
                .notes.some((item) => item.id === expiring.id),
            ).toBe(false);
            await browser.evaluate(`edit('#notes-search','')`);
            await browser.waitFor(
              'back to confirmed notes',
              `document.querySelector('${editor}') && document.querySelector('[data-delete-note="${highlight.id}"]')`,
            );
            await browser.evaluate(
              `document.querySelector('[data-delete-note="${highlight.id}"]').click()`,
            );
            await browser.waitFor(
              'delete without undo updates cache',
              `document.querySelector('[data-undo-delete]') && cachedNotes().then(notes=>!notes.some(note=>note.id==='${highlight.id}'))`,
            );
            clock.advanceBy(6000);
            expect(
              service
                .listNotes({ bookId: 'book_lifecycle' })
                .notes.some((item) => item.id === highlight.id),
            ).toBe(false);
            expect(
              db.prepare('SELECT id FROM notes WHERE id=?').get(highlight.id),
            ).toBeUndefined();
            await browser.evaluate(
              `window.failure='network';edit('#notes-search','latest edit')`,
            );
            await browser.waitFor(
              'offline cache matches edits and final deletion',
              `document.body.innerText.includes('离线只读') && document.body.innerText.includes('latest edit ${width}') && !document.body.innerText.includes('source')`,
            );
          }
          if (scenario === 'online ordering') {
            await openNotes();
            await browser.evaluate(
              `edit('${editor}','online unload ${width}')`,
            );
            await new Promise((resolve) => setTimeout(resolve, 60));
            await browser.evaluate(`location.hash='#/notes'`);
            await browser.waitFor(
              'online unload saves final edit',
              `document.querySelector('${editor}')?.value==='online unload ${width}'`,
            );
            expect(service.getNote(note.id)?.body).toBe(
              `online unload ${width}`,
            );
            await browser.evaluate(
              `window.holdPatch=true;window.holdBeforeSend=true;edit('${editor}','older held before fetch ${width}')`,
            );
            await browser.waitFor(
              'old PATCH not yet sent to server',
              'window.releasePatch',
            );
            expect(service.getNote(note.id)?.body).toBe(
              `online unload ${width}`,
            );
            await browser.evaluate(`location.hash='${bookRoute}'`);
            await new Promise((resolve) => setTimeout(resolve, 350));
            await browser.evaluate(
              'window.holdPatch=false;window.releasePatch()',
            );
            await browser.waitFor(
              'routed reader waits for earlier write',
              `document.querySelector('${editor}')?.value==='older held before fetch ${width}'`,
            );
            await browser.evaluate(`edit('${editor}','newest route ${width}')`);
            await browser.waitFor(
              'newest route snapshot',
              `cachedNotes().then(notes=>notes.some(note=>note.body==='newest route ${width}'))`,
            );
            expect(service.getNote(note.id)?.body).toBe(
              `newest route ${width}`,
            );
            await browser.evaluate(
              `window.rejectPatch=true;edit('${editor}','real write failure ${width}')`,
            );
            await browser.waitFor(
              'HTTP write failure is shown',
              `document.querySelector('[role="alert"]')?.innerText.includes('500') && !document.body.innerText.includes('离线只读')`,
            );
            expect(service.getNote(note.id)?.body).toBe(
              `newest route ${width}`,
            );
          }
          browser.assertZeroErrors('note lifecycle');
        } finally {
          await browser?.close();
          apiTarget = undefined;
          await server.stop();
          rmSync(dataDir, { recursive: true, force: true });
        }
      },
      90_000,
    );
  }
}
