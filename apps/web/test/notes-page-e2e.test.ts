import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import { createManualClock } from '@qiandu/shared';
import { createQianduServer } from '../../server/src/http/server.ts';
import { buildValidPdfFixture } from '../../server/test/pdf-fixture.ts';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';

function browserAvailable() {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
}

const pageInput =
  '[aria-label="输入印刷页码跳转"], [data-mobile-reader-hud] [aria-label="阅读进度"]';
const controls = `
const networkFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(input.url || input, location.href);
  if (url.pathname === '/v1/notes') {
    if (window.failure === 'http') return new Response('{}', {status: 500});
    if (window.failure === 'network') throw new TypeError('Network unavailable');
    if (url.searchParams.get('q') === 'delayed') {
      const response = await networkFetch(input, {...init, signal: undefined});
      await new Promise(resolve => window.releaseResponse = resolve);
      window.released = true;
      return response;
    }
  }
  if (init?.method === 'PATCH' && window.holdPatch) {
    window.patchCount = (window.patchCount || 0) + 1;
    const response = await networkFetch(input, init);
    window.releasePatch = () => {};
    await new Promise(resolve => window.releasePatch = resolve);
    return response;
  }
  return networkFetch(input,init);
};
window.edit = (selector, value) => {
  const element = document.querySelector(selector);
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value);
  element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input',{bubbles:true}));
};
Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value => window.copied = value}});
`;

it.skipIf(!browserAvailable())(
  'opens the full notes and PDF routes in isolated desktop and narrow browsers',
  async () => {
    const dataDir = mkdtempSync(`${tmpdir()}/qiandu-notes-e2e-`);
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-15T10:00:00.000Z'),
      appVersion: 'test',
    });
    const { url } = await server.start();
    const vite = await createServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir: resolve(dataDir, 'vite'),
      server: {
        host: '127.0.0.1',
        port: 0,
        proxy: { '/v1': { target: url, changeOrigin: false } },
      },
    });
    let browser: CdpBrowser | undefined;
    let reader: CdpBrowser | undefined;
    try {
      const db = server.getDatabase()!.db;
      const now = server.getClock().toIsoString();
      const pages = [
        'Beginning',
        'Chapter two',
        'The quick fox reading source phrase',
      ];
      const pdf = buildValidPdfFixture({
        pages: pages.map((text) => ({ lines: [{ text, y: 610 }] })),
      });
      mkdirSync(resolve(dataDir, 'books'), { recursive: true });
      writeFileSync(resolve(dataDir, 'books/notes.pdf'), pdf);
      for (const [bookId, title] of [
        ['book_e2enotes', '合成笔记书'],
        ['book_othernotes', '第二本合成书'],
      ] as const) {
        db.prepare(
          `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at) VALUES (?,?,?,'notes.pdf',?,'books/notes.pdf','reflective','undecided',0,3,'readable',?,?)`,
        ).run(bookId, `hash_${bookId}`, title, pdf.length, now, now);
        for (const [index, text] of pages.entries()) {
          db.prepare(
            `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,extracted_at) VALUES (?,?,'native',?,?,'[]',1,?,?)`,
          ).run(bookId, index + 1, String(index + 1), text, text.length, now);
        }
      }
      db.prepare(
        `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at) VALUES ('chapter_second','book_e2enotes',1,'第二章',1,2,3,'2','3','outline',1,?)`,
      ).run(now);
      const service = server.getNoteService()!;
      function makeNote(quote: string) {
        const startOffset = pages[2]!.indexOf(quote);
        return service.createNote('book_e2enotes', {
          bookId: 'book_e2enotes',
          type: 'margin',
          anchor: {
            kind: 'quote',
            physicalPage: 3,
            printedPage: '3',
            layerType: 'native',
            startOffset,
            endOffset: startOffset + quote.length,
            quote,
            contextBefore: '',
            contextAfter: '',
          },
        });
      }
      const note = makeNote('reading');
      const other = makeNote('source');
      const foreignNote = service.createNote('book_othernotes', {
        bookId: 'book_othernotes',
        type: 'margin',
        anchor: {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          startOffset: 0,
          endOffset: 9,
          quote: 'Beginning',
          contextBefore: '',
          contextAfter: '',
        },
      });
      service.updateNote(note.id, {
        body: '我想记住这段阅读方法',
        category: 'thought',
      });
      await vite.listen();
      const root = vite.resolvedUrls!.local[0]!;
      browser = await CdpBrowser.launch({ width: 1280, height: 800 });
      await browser.onNewDocument(controls);
      await browser.navigate(root + '#/notes');
      const editor = `[data-note-editor="${note.id}"]`;
      const trash = `[data-delete-note="${note.id}"]`;
      await browser.waitFor(
        'two books',
        `document.querySelectorAll('[data-note-card]').length === 3 && document.querySelectorAll('[data-notes-page] h2').length === 2`,
      );
      await browser.waitFor(
        'first visit snapshot',
        `new Promise(resolve => { const request = indexedDB.open('qiandu_offline_readonly_v1'); request.onsuccess = () => { const tx = request.result.transaction('notes'); const get = tx.objectStore('notes').get('book_e2enotes'); get.onsuccess = () => resolve(get.result?.notes?.some(note => note.id === '${note.id}') === true); }; })`,
      );
      await browser.evaluate(
        `document.querySelector('[data-delete-note="${other.id}"]').click()`,
      );
      await browser.waitFor(
        'immediate highlight deletion',
        `document.querySelector('[data-undo-delete]') && !document.querySelector('[data-note-delete-dialog]')`,
      );
      await browser.evaluate(
        `document.querySelector('[data-undo-delete]').click()`,
      );
      await browser.waitFor(
        'restored highlight',
        `document.querySelector('[data-delete-note="${other.id}"]')`,
      );
      await browser.evaluate(`edit('#notes-search','delayed')`);
      await browser.waitFor('held response', `window.releaseResponse`);
      await browser.evaluate(`edit('#notes-search','reading')`);
      await browser.waitFor(
        'quote match',
        `document.querySelector('mark')?.innerText === 'reading'`,
      );
      await browser.evaluate(`releaseResponse()`);
      await browser.waitFor('stale query settles', `window.released`);
      expect(
        await browser.evaluate(
          `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(document.querySelector('mark')?.innerText))))`,
        ),
      ).toBe('reading');
      for (const [width, height] of [
        [1280, 800],
        [720, 900],
      ] as const) {
        await browser.setViewport(width, height);
        await browser.evaluate(`location.hash = '#/books/book_e2enotes/notes'`);
        await browser.waitFor(
          'book notes',
          `document.querySelector('a[href="#/notes"]') && document.querySelectorAll('[data-note-card]').length === 2 && document.querySelector('[data-notes-page] h2')?.innerText === '第二章'`,
        );
        await browser.evaluate(
          `edit('[aria-label="笔记类型"]','annotation');edit('[aria-label="笔记分类"]','thought');edit('[aria-label="正文筛选"]','true');edit('[aria-label="锚点状态"]','anchored');edit('#notes-search','阅读')`,
        );
        await browser.waitFor(
          'combined filters',
          `document.querySelector('mark') && document.querySelectorAll('[data-note-card]').length === 1`,
        );
        expect(
          await browser.evaluate(
            `document.querySelector('[data-notes-page]').scrollWidth <= innerWidth`,
          ),
        ).toBe(true);
        await browser.evaluate(`edit('${editor}','阅读编辑 ${width}')`);
        await browser.waitFor(
          'persisted edit',
          `document.querySelector('mark')?.parentElement.textContent.includes('编辑 ${width}')`,
        );
        expect(
          service.listNotes({ q: `阅读编辑 ${width}` }).notes,
        ).toHaveLength(1);
        await browser.evaluate(`document.querySelector('${trash}').click()`);
        await browser.waitFor(
          'ask before deleting',
          `document.querySelector('[data-note-delete-dialog]')`,
        );
        await browser.evaluate(
          `document.querySelector('[aria-label="取消删除"]').click()`,
        );
        await browser.waitFor(
          'cancel preserves card',
          `!document.querySelector('[data-note-delete-dialog]') && document.querySelector('${editor}')`,
        );
        await browser.evaluate(`document.querySelector('${trash}').click()`);
        await browser.waitFor(
          'confirm dialog',
          `document.querySelector('[data-confirm-delete-note]')`,
        );
        await browser.evaluate(
          `document.querySelector('[data-confirm-delete-note]').click()`,
        );
        await browser.waitFor(
          'undo available',
          `document.querySelector('[data-undo-delete]') && !document.querySelector('${editor}')`,
        );
        await browser.evaluate(
          `document.querySelector('[data-undo-delete]').click()`,
        );
        await browser.waitFor(
          'restored',
          `document.querySelector('${editor}')`,
        );
        await browser.evaluate(
          `[...document.querySelectorAll('button')].find(button=>button.textContent.includes('复制定位链接')).click()`,
        );
        const copied = await browser.evaluate<string>('window.copied');
        expect(copied).toBe(
          root + `#/books/book_e2enotes/read?page=3&noteId=${note.id}`,
        );
        reader = await CdpBrowser.launch({ width, height });
        await reader.navigate(copied);
        await reader.waitFor(
          'measured PDF quote',
          `document.querySelector('[data-physical-page="3"] [data-source-pulse="${note.id}"] span')?.getBoundingClientRect().width > 5`,
        );
        await reader.evaluate(
          `location.hash = '#/books/book_e2enotes/read?page=3&noteId=${other.id}'`,
        );
        await reader.waitFor(
          'second quote on same page',
          `document.querySelector('[data-source-pulse="${other.id}"]')`,
        );
        await reader.evaluate(
          `location.hash = '#/books/book_e2enotes/read?page=3&noteId=note_missing'`,
        );
        await reader.waitFor(
          'missing note chapter fallback',
          `document.body.innerText.includes('当前书中找不到这条笔记') && document.querySelector('${pageInput}')?.value === '2' && !document.querySelector('[data-source-pulse]')`,
        );
        await reader.evaluate(
          `location.hash = '#/books/book_e2enotes/read?page=1&noteId=${note.id}'`,
        );
        await reader.waitFor(
          'stale linked page fallback',
          `document.body.innerText.includes('原文位置已失效') && document.querySelector('${pageInput}')?.value === '2'`,
        );
        await reader.evaluate(
          `location.hash = '#/books/book_othernotes/read?page=1&noteId=${foreignNote.id}'`,
        );
        await reader.waitFor(
          'switch to another book',
          `document.querySelector('[data-physical-page="1"] [data-source-pulse="${foreignNote.id}"] span')?.getBoundingClientRect().width > 5`,
        );
        await reader.waitFor(
          'pulse ends',
          `!document.querySelector('[data-source-pulse]')`,
          4000,
        );
        await reader.evaluate(
          `location.hash = '#/books/book_othernotes/read?page=1&noteId=${note.id}'`,
        );
        await reader.waitFor(
          'reject a foreign note',
          `document.body.innerText.includes('当前书中找不到这条笔记') && !document.querySelector('[data-source-pulse]')`,
        );
        await reader.evaluate(
          `location.hash = '#/books/book_e2enotes/read?page=3&startOffset=4&endOffset=9&layerType=native'`,
        );
        await reader.waitFor(
          'chunk range highlight',
          `document.querySelector('[data-source-pulse="range"] span')`,
        );
        await reader.evaluate(
          `location.hash = '#/books/book_e2enotes/read?page=1'`,
        );
        await reader.waitFor(
          'plain page cancels highlight',
          `document.querySelector('${pageInput}')?.value === '1' && !document.querySelector('[data-source-pulse]')`,
        );
        reader.assertZeroErrors('copied reader URL');
        await reader.close();
        reader = undefined;
        await browser.evaluate(`location.hash='#/notes'`);
        await browser.waitFor(
          'library notes',
          `document.querySelector('[data-notes-page] h2')?.innerText.includes('合成笔记书')`,
        );
      }
      await browser.evaluate(
        `window.failure='http';edit('#notes-search','错误')`,
      );
      await browser.waitFor(
        'HTTP error',
        `document.querySelector('[data-notes-page] [role="alert"]')?.innerText.includes('服务暂时不可用，请稍后重试')`,
      );
      expect(
        await browser.evaluate(`document.body.innerText.includes('离线只读')`),
      ).toBe(false);
      await browser.evaluate(
        `window.failure='network';edit('#notes-search','阅读')`,
      );
      await browser.waitFor(
        'offline',
        `document.body.innerText.includes('离线只读') && document.body.innerText.includes('阅读编辑 720') && !document.querySelector('textarea')`,
      );
      await browser.evaluate(`window.failure=null;edit('#notes-search','')`);
      await browser.waitFor(
        'back online',
        `document.querySelector('${editor}')`,
      );
      db.exec(
        `UPDATE book_pages SET canonical_text='Missing' WHERE physical_page=3`,
      );
      await browser.evaluate(
        `document.querySelector('[data-notes-page] a[href*="noteId=${note.id}"]').click()`,
      );
      await browser.waitFor(
        'rebind hint',
        `document.querySelector('[data-start-rebind="${note.id}"]') && document.body.innerText.includes('原文位置已失效')`,
      );
      await browser.waitFor(
        'chapter start',
        `document.querySelector('${pageInput}')?.value === '2'`,
      );
      expect(
        await browser.evaluate(
          `document.querySelector('[data-source-pulse]') === null`,
        ),
      ).toBe(true);
      for (const [width, height] of [
        [1280, 800],
        [720, 900],
      ] as const) {
        await browser.setViewport(width, height);
        await browser.evaluate(`location.hash='#/books/book_e2enotes/notes'`);
        await browser.waitFor(
          'ready for route write',
          `document.querySelector('${editor}')`,
        );
        await browser.evaluate(
          `window.releasePatch=null;window.holdPatch=true;edit('${editor}','first delayed route edit ${width}')`,
        );
        await browser.waitFor('delayed route PATCH', `window.releasePatch`);
        await browser.evaluate(`location.hash='#/notes'`);
        await browser.evaluate(`window.releasePatch()`);
        await browser.waitFor(
          'remounted note editor',
          `document.querySelector('${editor}')`,
        );
        await browser.evaluate(
          `window.holdPatch=false;edit('${editor}','newer route edit ${width}')`,
        );
        await browser.waitFor(
          'latest route write',
          `document.querySelector('${editor}')?.value === 'newer route edit ${width}' && document.querySelector('[data-note-card]')`,
        );
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(service.getNote(note.id)?.body).toBe(
          `newer route edit ${width}`,
        );
      }
      await browser.evaluate(`location.hash='#/books/book_e2enotes/notes'`);
      await browser.waitFor(
        'book notes restored',
        `document.querySelector('${editor}')`,
      );
      await browser.evaluate(
        `window.patchCount=0;window.releasePatch=null;window.holdPatch=true;edit('${editor}','confirmed before offline')`,
      );
      await browser.waitFor('offline test PATCH held', `window.releasePatch`);
      await browser.evaluate(`edit('${editor}','must remain unconfirmed')`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await browser.evaluate(
        `window.failure='network';edit('#notes-search','trigger offline')`,
      );
      await browser.waitFor(
        'offline read-only before releasing PATCH',
        `document.body.innerText.includes('离线只读') && document.body.innerText.includes('不会自动补传') && !document.querySelector('textarea')`,
      );
      await browser.evaluate(`window.releasePatch()`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await browser.evaluate('window.patchCount')).toBe(1);
      expect(service.getNote(note.id)?.body).toBe('confirmed before offline');
      await browser.evaluate(`window.failure=null;edit('#notes-search','')`);
      await browser.waitFor(
        'online after pending queue was discarded',
        `document.querySelector('${editor}')`,
      );
      expect(service.getNote(note.id)?.body).toBe('confirmed before offline');
      browser.assertZeroErrors('notes page');
    } finally {
      await reader?.close();
      await browser?.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  90_000,
);
