import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { expect, it } from 'vitest';
import { createManualClock } from '@qiandu/shared';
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
  'edits the full-book goal online, persists clearing, and shows the cached goal read-only offline',
  async () => {
    const dataDir = mkdtempSync(tmpdir() + '/qiandu-book-goal-e2e-');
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
        'INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,reading_goal,created_at,updated_at) ' +
          "VALUES (?,?,?,?,?,'books/goal.pdf','reflective','undecided',0,1,'readable',NULL,?,?)",
      ).run(
        'book_goal_e2e',
        'hash_goal_e2e',
        '全书目标测试书',
        'goal.pdf',
        1,
        now,
        now,
      );
      db.prepare(
        'INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at) ' +
          "VALUES ('chapter_goal_e2e','book_goal_e2e',0,'第一章',1,1,1,'1','1','outline',1,?)",
      ).run(now);

      await vite.listen();
      const root = vite.resolvedUrls!.local[0]!;
      browser = await CdpBrowser.launch({ width: 1280, height: 900 });
      await browser.navigate(root + '#/books/book_goal_e2e');
      await browser.waitFor(
        'online empty full-book goal',
        "document.body.innerText.includes('全书目标') && document.body.innerText.includes('尚未设置')",
      );

      await browser.evaluate(
        'document.querySelector("button[aria-label=\\"编辑全书目标\\"]")?.click()',
      );
      await browser.waitFor(
        'full-book goal textarea',
        '!!document.querySelector("textarea[aria-label=\\"编辑全书目标\\"]")',
      );
      await browser.evaluate(
        '(() => { const field = document.querySelector("textarea[aria-label=\\"编辑全书目标\\"]"); if (!field) throw new Error("missing textarea"); const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; setter.call(field, "离线也要看见的全书目标"); field.dispatchEvent(new Event("input", { bubbles: true })); })()',
      );
      await browser.evaluate(
        'Array.from(document.querySelectorAll("button")).find(button => button.innerText.trim() === "保存")?.click()',
      );
      await browser.waitFor(
        'saved full-book goal',
        "document.body.innerText.includes('离线也要看见的全书目标') && document.body.innerText.includes('全书目标已保存')",
      );

      const saved = (await (
        await fetch(url + '/v1/books/book_goal_e2e')
      ).json()) as { book: { readingGoal: string | null } };
      expect(saved.book.readingGoal).toBe('离线也要看见的全书目标');
      await browser.evaluate(
        'document.querySelector("button[aria-label=\\"编辑全书目标\\"]")?.click()',
      );
      await browser.waitFor(
        'editing saved goal',
        '!!document.querySelector("textarea[aria-label=\\"编辑全书目标\\"]")',
      );
      await browser.evaluate(
        'Array.from(document.querySelectorAll("button")).find(button => button.innerText.trim() === "清空")?.click()',
      );
      await browser.waitFor(
        'cleared full-book goal',
        "document.body.innerText.includes('尚未设置') && document.body.innerText.includes('已清空全书目标')",
      );
      const cleared = (await (
        await fetch(url + '/v1/books/book_goal_e2e')
      ).json()) as { book: { readingGoal: string | null } };
      expect(cleared.book.readingGoal).toBeNull();

      await browser.evaluate(
        'document.querySelector("button[aria-label=\\"编辑全书目标\\"]")?.click()',
      );
      await browser.waitFor(
        'editing goal before offline fallback',
        '!!document.querySelector("textarea[aria-label=\\"编辑全书目标\\"]")',
      );
      await browser.evaluate(
        '(() => { const field = document.querySelector("textarea[aria-label=\\"编辑全书目标\\"]"); if (!field) throw new Error("missing textarea"); const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; setter.call(field, "离线缓存目标"); field.dispatchEvent(new Event("input", { bubbles: true })); Array.from(document.querySelectorAll("button")).find(button => button.innerText.trim() === "保存")?.click(); })()',
      );
      await browser.waitFor(
        'cached goal source value',
        "document.body.innerText.includes('离线缓存目标')",
      );
      await browser.setOffline(true);
      await browser.evaluate('window.dispatchEvent(new Event("offline"))');
      await browser.waitFor(
        'offline cached full-book goal',
        "document.body.innerText.includes('离线只读缓存') && document.body.innerText.includes('离线缓存目标') && Array.from(document.querySelectorAll('button')).every(button => button.getAttribute('aria-label') !== '编辑全书目标')",
      );
      browser.assertZeroErrors('book detail full-book goal');
    } finally {
      await browser?.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
);
