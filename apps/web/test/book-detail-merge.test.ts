import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { createManualClock } from '@qiandu/shared';
import { expect, it } from 'vitest';
import { createQianduServer } from '../../server/src/http/server.ts';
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

it.skipIf(!browserAvailable())(
  'merges adjacent chapters locally and stays in checkbox mode',
  async () => {
    const dataDir = mkdtempSync(tmpdir() + '/qiandu-book-merge-e2e-');
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-28T03:00:00.000Z'),
      appVersion: 'test',
    });
    const { url } = await server.start();
    const vite = await createServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir: resolve(dataDir, 'vite'),
      configFile: false,
      plugins: [react(), tailwindcss()],
      server: {
        host: '127.0.0.1',
        port: 0,
        hmr: false,
        watch: null,
        proxy: { '/v1': { target: url, changeOrigin: false } },
      },
    });
    let browser: CdpBrowser | undefined;
    try {
      const db = server.getDatabase()!.db;
      const now = server.getClock().toIsoString();
      db.prepare(
        'INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at) ' +
          "VALUES ('book_merge_e2e','hash_merge_e2e','章节合并测试书','merge.pdf',1,'books/merge.pdf','reflective','undecided',0,6,'readable',?,?)",
      ).run(now, now);
      const insertChapter = db.prepare(
        'INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at) ' +
          "VALUES (?,?,?,?,?,?,?,?,?,'outline',1,?)",
      );
      insertChapter.run(
        'merge_ch_0',
        'book_merge_e2e',
        0,
        '第一节',
        1,
        2,
        2,
        '2',
        '2',
        now,
      );
      insertChapter.run(
        'merge_ch_1',
        'book_merge_e2e',
        1,
        '第二节',
        1,
        3,
        3,
        '3',
        '3',
        now,
      );
      insertChapter.run(
        'merge_ch_2',
        'book_merge_e2e',
        2,
        '第三节',
        1,
        4,
        4,
        '4',
        '4',
        now,
      );

      await vite.listen();
      browser = await CdpBrowser.launch({ width: 1280, height: 900 });
      await browser.navigate(
        vite.resolvedUrls!.local[0]! + '#/books/book_merge_e2e',
      );
      await browser.waitFor(
        'merge control',
        "Array.from(document.querySelectorAll('button')).some(button => button.innerText.includes('合并章节') && !button.disabled)",
      );
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(button => button.innerText.includes('合并章节'))?.click()",
      );
      await browser.waitFor(
        'merge checkboxes',
        'document.querySelectorAll(\'input[aria-label^="选择合并："]\').length === 3',
      );
      await browser.evaluate(
        'document.querySelectorAll(\'input[aria-label^="选择合并："]\')[1]?.click(); document.querySelectorAll(\'input[aria-label^="选择合并："]\')[0]?.click()',
      );
      await browser.waitFor(
        'directory-first default title',
        "document.querySelector('input[aria-label=\"合并后标题\"]')?.value === '第一节'",
      );
      await browser.evaluate(
        "(() => { const field = document.querySelector('input[aria-label=\"合并后标题\"]'); if (!field) throw new Error('missing title'); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(field, '自定义标题'); field.dispatchEvent(new Event('input', { bubbles: true })); })()",
      );
      await browser.evaluate(
        'document.querySelectorAll(\'input[aria-label^="选择合并："]\')[1]?.click()',
      );
      await browser.waitFor(
        'custom title survives selection change',
        "document.querySelector('input[aria-label=\"合并后标题\"]')?.value === '自定义标题'",
      );
      await browser.evaluate(
        'document.querySelectorAll(\'input[aria-label^="选择合并："]\')[1]?.click()',
      );
      await browser.evaluate(
        "(() => { const field = document.querySelector('input[aria-label=\"合并后标题\"]'); if (!field) throw new Error('missing title'); const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(field, '合并后的章节'); field.dispatchEvent(new Event('input', { bubbles: true })); })()",
      );
      db.prepare(
        "INSERT INTO chapter_prep_states(chapter_id,book_id,status,total_clusters,usable_clusters,total_objects,updated_at) VALUES (?,?,'ready',1,1,1,?)",
      ).run('merge_ch_1', 'book_merge_e2e', now);
      const staleCheck = await fetch(
        url + '/v1/books/book_merge_e2e/chapters/merge',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chapterIds: ['merge_ch_0', 'merge_ch_1'] }),
        },
      );
      expect(staleCheck.status).toBe(409);
      expect(await staleCheck.json()).toMatchObject({
        error: { reason: 'needs_clear_prep' },
      });
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(button => button.innerText.trim() === '确认合并')?.click()",
      );
      await browser.waitFor(
        'stale prep message is shown',
        "document.body.innerText.includes('所选章节已有备课数据')",
      );
      await browser.waitFor(
        'stale prep conflict opens confirmation',
        "document.body.innerText.includes('确认合并所选章节') && document.body.innerText.includes('清理并确认合并')",
      );
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(button => button.innerText.trim() === '清理并确认合并')?.click()",
      );
      await browser.waitFor(
        'merged chapter',
        "document.body.innerText.includes('合并后的章节') && !document.body.innerText.includes('第二节')",
      );
      expect(
        await browser.evaluate(
          "Array.from(document.querySelectorAll('button')).some(button => button.innerText.trim() === '完成')",
        ),
      ).toBe(true);
      expect(
        db
          .prepare(
            'SELECT count(*) AS count FROM book_chapters WHERE book_id=?',
          )
          .get('book_merge_e2e'),
      ).toMatchObject({ count: 2 });
      browser.assertZeroErrors('chapter merge');
    } finally {
      await browser?.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  30_000,
);
