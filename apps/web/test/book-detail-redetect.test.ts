import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { createManualClock } from '@qiandu/shared';
import { expect, it } from 'vitest';
import { createQianduServer } from '../../server/src/http/server.ts';
import { buildNestedTocEpub } from '../../server/test/epub-fixture.ts';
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
  'confirms learning-history reset and retains book data during EPUB redetection',
  async () => {
    const dataDir = mkdtempSync(tmpdir() + '/qiandu-redetect-e2e-');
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
      const upload = await fetch(url + '/v1/books', {
        method: 'POST',
        headers: {
          'content-type': 'application/epub+zip',
          'x-filename': 'browser-redetect.epub',
        },
        body: Buffer.from(buildNestedTocEpub()),
      });
      expect(upload.status).toBe(201);
      const bookId = ((await upload.json()) as { book: { id: string } }).book
        .id;
      let chapterId = '';
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const detail = (await (
          await fetch(url + '/v1/books/' + bookId)
        ).json()) as {
          book: { importStatus: string };
          chapters: Array<{ id: string }>;
        };
        if (detail.book.importStatus === 'readable') {
          chapterId = detail.chapters[0]?.id ?? '';
          break;
        }
        await new Promise((resolvePoll) => setTimeout(resolvePoll, 25));
      }
      expect(chapterId).not.toBe('');
      const db = server.getDatabase()!.db;
      const now = server.getClock().toIsoString();
      db.prepare("UPDATE books SET prep_status='partial' WHERE id=?").run(
        bookId,
      );
      db.prepare(
        "INSERT INTO chapter_prep_states (chapter_id,book_id,status,prepared_at,updated_at) VALUES (?,?,'ready',?,?)",
      ).run(chapterId, bookId, now, now);
      db.prepare(
        "INSERT INTO learning_sessions (id,book_id,chapter_id,mode,stage,status,started_at,updated_at) VALUES ('session_browser',?,?,'cognitive','reading','closed',?,?)",
      ).run(bookId, chapterId, now, now);
      db.prepare(
        "INSERT INTO learning_events (id,session_id,book_id,chapter_id,object_ids_json,event_type,trigger_reason,question_snapshot_json,answer_text,answer_mode,takeaway_json,started_at,local_day,created_at) VALUES ('event_browser','session_browser',?,?,'[]','post_free_recall','manual','{}','已完成真实回忆','free_text',?,?,'2026-12-28',?)",
      ).run(
        bookId,
        chapterId,
        JSON.stringify({
          schemaVer: 1,
          kind: 'if_then',
          title: '保留收获',
          body: '浏览器确认保留内容',
          source: {
            chapterId: null,
            objectIds: [],
            noteId: null,
            anchorPage: 2,
          },
        }),
        now,
        now,
      );
      db.prepare(
        "INSERT INTO notes (id,book_id,type,body,anchor_kind,chapter_id,created_at,updated_at) VALUES ('note_browser',?,'margin','确认保留笔记','chapter',?,?,?)",
      ).run(bookId, chapterId, now, now);
      db.prepare(
        'INSERT INTO reading_progress (book_id,current_physical_page,current_chapter_id,updated_at) VALUES (?,6,?,?)',
      ).run(bookId, chapterId, now);
      db.prepare(
        "INSERT INTO chat_threads (id,kind,book_id,title,scope,created_at,updated_at) VALUES ('chat_browser','free_chat',?,'保留对话','book',?,?)",
      ).run(bookId, now, now);

      await vite.listen();
      browser = await CdpBrowser.launch({ width: 1280, height: 900 });
      await browser.navigate(
        vite.resolvedUrls!.local[0]! + '#/books/' + bookId,
      );
      await browser.waitFor(
        'ready redetect control',
        "Array.from(document.querySelectorAll('button')).some(button => button.innerText.includes('重新识别章节') && !button.disabled)",
      );
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(button => button.innerText.includes('重新识别章节'))?.click()",
      );
      await browser.waitFor(
        'learning-history confirmation',
        "document.body.innerText.includes('我了解这将清空本书学习记录') && !!document.querySelector('select[aria-label=\"目录粒度\"]')",
      );
      expect(
        await browser.evaluate(
          "Array.from(document.querySelectorAll('button')).find(button => button.innerText.includes('清空学习记录并重新识别'))?.disabled",
        ),
      ).toBe(true);
      await browser.evaluate(
        "(() => { document.querySelector('[role=dialog] input[type=checkbox]')?.click(); const select = document.querySelector('select[aria-label=\"目录粒度\"]'); if (!select) throw new Error('missing selector'); select.value = 'level2'; select.dispatchEvent(new Event('change', { bubbles: true })); })()",
      );
      await browser.waitFor(
        'enabled redetect confirmation',
        "Array.from(document.querySelectorAll('button')).some(button => button.innerText.includes('清空学习记录并重新识别') && !button.disabled)",
      );
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(button => button.innerText.includes('清空学习记录并重新识别'))?.click()",
      );
      await browser.waitFor(
        'completed redetection',
        "document.body.innerText.includes('已清空学习记录与旧备课')",
      );
      expect(
        db
          .prepare(
            'SELECT count(*) AS count FROM learning_events WHERE book_id=?',
          )
          .get(bookId)?.count,
      ).toBe(0);
      expect(
        db
          .prepare(
            'SELECT current_physical_page FROM reading_progress WHERE book_id=?',
          )
          .get(bookId)?.current_physical_page,
      ).toBe(6);
      expect(
        db
          .prepare('SELECT count(*) AS count FROM notes WHERE id=?')
          .get('note_browser')?.count,
      ).toBe(1);
      expect(
        db
          .prepare('SELECT count(*) AS count FROM chat_threads WHERE id=?')
          .get('chat_browser')?.count,
      ).toBe(1);
      const takeaways = await fetch(url + '/v1/books/' + bookId + '/takeaways');
      expect((await takeaways.json()).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ body: '保留收获\n\n浏览器确认保留内容' }),
        ]),
      );
      browser.assertZeroErrors('chapter redetection confirmation');
    } finally {
      await browser?.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  30_000,
);
