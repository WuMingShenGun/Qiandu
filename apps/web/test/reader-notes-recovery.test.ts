import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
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

const harness = `
import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {useReaderNotesState} from '/src/components/reader/useReaderNotesState.ts';
import {useReaderNotesController} from '/src/components/reader/useReaderNotesController.ts';
import {notesClient} from '/src/lib/notes-client.ts';
import {offlineCache} from '/src/lib/offline-cache.ts';
const note = (id, bookId='first') => ({id,bookId,type:'margin',body:'完整的本地批注 '+id,category:'question',categorySource:'ai',aiDraft:null,anchor:{kind:'quote',physicalPage:1,printedPage:'1',quote:'合成引文'},anchorStatus:'verified',createdAt:'today',updatedAt:'today'});
const state = window.harness = {requests:[],writes:[],note,offlineCache};
const cacheNotes = offlineCache.cacheNotes.bind(offlineCache);
await cacheNotes('first',[note('one'),note('two')]);
await cacheNotes('second',[note('second-note','second')]);
offlineCache.cacheNotes = async (bookId,notes,ticket) => {
 await cacheNotes(bookId,notes,ticket);
 state.writes.push({bookId,notes});
};
notesClient.readLatestNotes = (bookId,signal) => new Promise((resolve,reject)=>state.requests.push({bookId,signal,resolve,reject}));
const timers = new Map();
let nextTimer = 0;
const nativeTimeout = window.setTimeout;
const nativeClear = window.clearTimeout;
window.setTimeout = (callback,ms,...args) => {
 if(ms !== 12000) return nativeTimeout(callback,ms,...args);
 timers.set(--nextTimer,callback);
 return nextTimer;
};
window.clearTimeout = id => id < 0 ? timers.delete(id) : nativeClear(id);
state.tick = () => { const pending=[...timers.values()]; timers.clear(); for(const callback of pending) callback(); };
function App() {
 const [bookId,setBookId]=useState('first');
 const [cycle,setCycle]=useState(0);
 const notesState=useReaderNotesState(bookId,false,cycle);
 useReaderNotesController({bookId,refreshNoteAi:notesState.liveNotesLoaded,offlineMode:false,scrollContainerRef:{current:null},nativeLayerByPhysical:new Map(),ocrLayerByPhysical:new Map(),chapters:[],getPrintedPageLabel:String,setNotes:notesState.setNotes,onOpenSidebar:()=>{},onCloseSidebar:()=>{},onCloseChapters:()=>{}});
 state.current=notesState;
 state.setBookId=setBookId;
 state.reload=()=>setCycle(value=>value+1);
 return React.createElement('aside',{'data-ready':notesState.liveNotesLoaded},notesState.notes.map(note=>React.createElement('p',{key:note.id},note.body)));
}
state.root=createRoot(document.getElementById('root'));
state.root.render(React.createElement(React.StrictMode,null,React.createElement(App)));
`;

it.skipIf(!hasBrowser())(
  'mounts the open notes sidebar in Chromium and protects real IndexedDB through failed, slow and stale full loads',
  async () => {
    const cacheDir = mkdtempSync(resolve(tmpdir(), 'qiandu-reader-vite-'));
    onTestFinished(() => rmSync(cacheDir, { recursive: true, force: true }));
    const vite = await createServer({
      cacheDir,
      root: resolve(import.meta.dirname, '..'),
      configFile: false,
      appType: 'custom',
      server: { host: '127.0.0.1', port: 0 },
      optimizeDeps: { include: ['react', 'react-dom/client'] },
      plugins: [
        {
          name: 'reader-recovery-test',
          resolveId(id) {
            if (id === '/__notes-harness.ts') return id;
          },
          load(id) {
            if (id === '/__notes-harness.ts') return harness;
          },
        },
      ],
    });
    vite.middlewares.use((req, res, next) => {
      if (req.url !== '/__notes-test') return next();
      res.setHeader('content-type', 'text/html');
      res.end(
        '<!doctype html><link rel="icon" href="data:,"><div id="root"></div><script type="module" src="/__notes-harness.ts"></script>',
      );
    });
    let browser: CdpBrowser | undefined;
    try {
      await vite.listen();
      browser = await CdpBrowser.launch();
      await browser.navigate(vite.resolvedUrls!.local[0]! + '__notes-test');
      await browser.waitFor(
        'mounted notes request',
        'window.harness?.requests.length >= 2',
      );
      await browser.evaluate(
        `harness.requests.at(-1).reject(new Error('synthetic first-list failure'))`,
      );
      await browser.waitFor(
        'failed first request',
        'document.querySelector("aside")?.dataset.ready === "false"',
      );
      expect(await browser.evaluate('harness.writes')).toEqual([]);
      expect(
        await browser.evaluate(
          'harness.offlineCache.getNotes("first").then(notes=>notes.length)',
        ),
      ).toBe(2);
      await browser.evaluate('harness.tick()');
      await browser.waitFor('recovery request', 'harness.requests.length >= 3');
      expect(await browser.evaluate('harness.writes')).toEqual([]);
      await browser.evaluate(
        `harness.requests.at(-1).resolve({notes:[harness.note('one'),harness.note('two')]})`,
      );
      await browser.waitFor(
        'complete recovered list',
        'harness.current.liveNotesLoaded && document.querySelectorAll("aside p").length === 2',
      );
      await browser.waitFor(
        'metadata polling after full load',
        'harness.requests.length >= 4',
      );
      await browser.evaluate(
        `harness.requests.at(-1).resolve({notes:[{...harness.note('one'),category:'disagree'},harness.note('two')]})`,
      );
      await browser.waitFor(
        'AI metadata refresh',
        'harness.current.notes[0]?.category === "disagree"',
      );
      await browser.evaluate('harness.reload()');
      await browser.waitFor(
        'slow reload',
        '!harness.current.liveNotesLoaded && harness.requests.at(-1).signal.aborted === false',
      );
      expect(
        await browser.evaluate(
          'harness.offlineCache.getNotes("first").then(notes=>notes.length)',
        ),
      ).toBe(2);
      expect(
        await browser.evaluate(
          'harness.writes.some(write=>write.notes.length===0)',
        ),
      ).toBe(false);
      await browser.evaluate(
        `harness.slow=harness.requests.at(-1); harness.current.setNotes([{...harness.note('one'),body:'保留人工编辑',category:'thought',categorySource:'manual'}]); harness.slow.resolve({notes:[harness.note('one'),harness.note('two')]})`,
      );
      await browser.waitFor(
        'local mutation preserved',
        'harness.current.notes[0]?.body === "保留人工编辑"',
      );
      expect(await browser.evaluate('harness.current.liveNotesLoaded')).toBe(
        false,
      );
      await browser.evaluate('harness.tick()');
      await browser.waitFor(
        'fresh recovery after mutation',
        'harness.requests.at(-1) !== harness.slow',
      );
      await browser.evaluate(
        `harness.requests.at(-1).resolve({notes:[{...harness.note('one'),body:'保留人工编辑',category:'thought',categorySource:'manual'}]})`,
      );
      await browser.waitFor(
        'edited and deleted state recovered',
        'harness.current.liveNotesLoaded && harness.current.notes.length === 1',
      );
      await browser.evaluate('harness.reload()');
      await browser.waitFor(
        'pending old-book request',
        '!harness.current.liveNotesLoaded',
      );
      await browser.evaluate(
        `harness.old=harness.requests.at(-1); harness.setBookId('second')`,
      );
      await browser.waitFor(
        'new-book request',
        'harness.requests.at(-1).bookId === "second"',
      );
      await browser.evaluate(
        `harness.offlineCache.cacheNotes('second',[harness.note('newer','second')])`,
      );
      await browser.evaluate(
        `harness.old.resolve({notes:[harness.note('one')]}); harness.requests.at(-1).resolve({notes:[harness.note('older','second')]})`,
      );
      await browser.waitFor(
        'older full response processed',
        `harness.current.liveNotesLoaded && harness.writes.some(write=>write.notes[0]?.id==='older')`,
      );
      expect(
        await browser.evaluate(
          `harness.offlineCache.getNotes('second').then(notes=>notes.map(note=>note.id))`,
        ),
      ).toEqual(['newer']);
      await browser.evaluate(`harness.current.refreshNotes();void 0`);
      await browser.waitFor(
        'fresh full read',
        `harness.requests.at(-1).bookId === 'second' && !harness.requests.at(-1).signal.aborted && harness.requests.filter(request=>request.bookId==='second').length>=3`,
      );
      await browser.evaluate(`harness.requests.at(-1).resolve({notes:[]})`);
      await browser.waitFor(
        'genuine empty list ready',
        'harness.current.liveNotesLoaded && harness.current.notes.length === 0',
      );
      await browser.waitFor(
        'genuine empty list cached',
        'harness.offlineCache.getNotes("second").then(notes=>notes.length===0)',
      );
      expect(
        await browser.evaluate(
          'harness.offlineCache.getNotes("first").then(notes=>notes.map(note=>note.body))',
        ),
      ).toEqual(['保留人工编辑']);
      expect(
        await browser.evaluate(
          'harness.writes.filter(write=>write.bookId === "first").every(write=>write.notes.length > 0)',
        ),
      ).toBe(true);
      browser.assertZeroErrors('reader full-list recovery');
    } finally {
      await browser?.close();
      await vite.close();
    }
  },
  60_000,
);
