import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { expect, it } from 'vitest';
import {
  buildPostReadingRoute,
  createManualClock,
  type PostReadingStateResponse,
} from '@qiandu/shared';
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

const helpers = `
window.__setInput = (selector, value) => {
  const el = document.querySelector(selector);
  if (!el) throw new Error('Missing input: ' + selector);
  const proto = Object.getPrototypeOf(el);
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
};
window.__clickText = (rootSelector, text) => {
  const root = rootSelector ? document.querySelector(rootSelector) : document;
  if (!root) throw new Error('Missing root: ' + rootSelector);
  const buttons = Array.from(root.querySelectorAll('button'));
  const target = buttons.find((button) => button.innerText.trim() === text);
  if (!target) throw new Error('Missing button "' + text + '" under ' + (rootSelector || 'document'));
  target.click();
};
window.__clickSubmitForLabel = (label) => {
  const field = document.querySelector('textarea[aria-label="' + label + '"]');
  if (!field) throw new Error('Missing textarea: ' + label);
  const form = field.closest('form');
  const btn = form && form.querySelector('button[type="submit"]');
  if (!btn) throw new Error('Missing submit button for ' + label);
  btn.click();
};
`;

it.skipIf(!browserAvailable())(
  'renders zero-typing PreReadingMapCard, submits stance with optional reason, hides cue on submit/skip, and updates reclaim exemption',
  async () => {
    const dataDir = mkdtempSync(`${tmpdir()}/qiandu-pre-reading-e2e-`);
    const server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-25T03:00:00.000Z'),
      appVersion: 'test',
    });
    const { url } = await server.start();
    const vite = await createServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir: resolve(dataDir, 'vite'),
      configFile: false,
      optimizeDeps: {
        include: [
          'react',
          'react-dom/client',
          'lucide-react',
          '@radix-ui/react-dialog',
        ],
      },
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
      const sourceText = 'Testing memory strengthens later recall.';
      const pdf = buildValidPdfFixture({
        pages: [{ lines: [{ text: sourceText, y: 610 }] }],
        outlines: [{ title: '第一章', pageNumber: 1 }],
      });
      mkdirSync(resolve(dataDir, 'books'), { recursive: true });
      writeFileSync(resolve(dataDir, 'books/pre.pdf'), pdf);

      const longChapterTitle =
        '第一章 认知学习中的主动提取、间隔练习与长期记忆形成机制';
      for (const [bookId, chapterId, title, chapterTitle] of [
        ['book_pre_main', 'ch_pre_main', '读前逐题测试书', longChapterTitle],
        ['book_pre_skip', 'ch_pre_skip', '跳过补答测试书', '第一章'],
      ] as const) {
        db.prepare(
          `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,reading_goal,created_at,updated_at)
           VALUES (?,?,'${title}','pre.pdf',?,'books/pre.pdf','cognitive','undecided',1,1,'readable','理解核心概念',?,?)`,
        ).run(bookId, `hash_${bookId}`, pdf.length, now, now);
        db.prepare(
          `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,extracted_at)
           VALUES (?,1,'native','1',?,'[]',1,?,?)`,
        ).run(bookId, sourceText, sourceText.length, now);
        db.prepare(
          `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at)
           VALUES (?,?,0,?,1,1,1,'1','1','outline',1,?)`,
        ).run(chapterId, bookId, chapterTitle, now);
        const mapJson = JSON.stringify({
          schemaVer: 1,
          promptVersion: 'prep-questions.v5',
          generatedAt: now,
          questions: [
            {
              questionKey: 'q1',
              stem: '为什么主动提取比重复阅读有效？',
              whyItMatters: '建立提取效应直觉。',
              evidenceAnchors: [],
            },
            {
              questionKey: 'q2',
              stem: '间隔练习会带来什么变化？',
              whyItMatters: null,
              evidenceAnchors: [],
            },
          ],
          stance: {
            questionKey: 'stance-1',
            stem: '重复阅读与主动回想哪个更有效？',
            options: [
              { key: 'A', label: '重复阅读' },
              { key: 'B', label: '主动回想' },
              { key: 'C', label: '暂无直觉' },
            ],
          },
        });
        db.prepare(
          `INSERT INTO chapter_prep_states (chapter_id,book_id,status,pre_reading_map_json,updated_at) VALUES (?,?,'ready',?,?)`,
        ).run(chapterId, bookId, mapJson, now);
      }

      const providerRes = await fetch(`${url}/v1/providers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'local_pre',
          displayName: 'Local',
          defaultProtocol: 'openai-chat',
          baseUrl: 'http://127.0.0.1:9/v1',
          apiKey: 'local-test-key',
        }),
      });
      expect(providerRes.status).toBe(201);
      const modelRes = await fetch(`${url}/v1/models`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerId: 'local_pre',
          modelId: 'reader-standard',
          tier: 'standard',
          contextWindow: 64000,
          maxOutput: 4096,
          enabled: true,
        }),
      });
      expect(modelRes.status).toBe(201);

      await vite.listen();
      const root = vite.resolvedUrls!.local[0]!;
      browser = await CdpBrowser.launch({ width: 1280, height: 800 });
      await browser.onNewDocument(helpers);

      // Flow 1: zero-typing inquiry chain + stance choice with optional reason, goal piggyback, reload persistence.
      await browser.navigate(`${root}#/books/book_pre_main/read`);
      await browser.waitFor(
        'pre-reading ready cue',
        `document.body.innerText.includes('本章读前就绪（2 条设问）')`,
      );
      await browser.evaluate(`window.__clickText('', '开始')`);
      await browser.waitFor(
        'zero-typing pre-reading map card visible',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          if (!panel) return false;
          const radios = panel.querySelectorAll('[role="radio"]');
          const reasonInput = panel.querySelector('input[aria-label="一句话理由（可选）"]');
          return radios.length === 3
            && !radios[0].disabled
            && !panel.querySelector('textarea')
            && !!reasonInput
            && !reasonInput.disabled;
        })()`,
      );
      await browser.waitFor(
        'long chapter title wraps while header controls retain their space',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          const sidebar = document.querySelector('aside[aria-label="阅读侧栏"]');
          const title = Array.from(panel?.querySelectorAll('h3') ?? []).find((node) => node.textContent?.includes(${JSON.stringify(longChapterTitle)}));
          const endSession = Array.from(panel?.querySelectorAll('button') ?? []).find((button) => button.innerText.trim() === '结束会话');
          const hint = panel?.querySelector('button[aria-label^="什么是"]');
          if (!sidebar || Math.abs(sidebar.getBoundingClientRect().width - 344) > 1 || !title || !endSession || !hint) return false;
          return title.scrollHeight > parseFloat(getComputedStyle(title).lineHeight) * 1.5
            && hint.getBoundingClientRect().width >= 20
            && endSession.getBoundingClientRect().width > 0
            && hint.getBoundingClientRect().right <= endSession.getBoundingClientRect().left;
        })()`,
      );
      await browser.evaluate(`
        const panel = document.querySelector('section[aria-label="本章读前"]');
        if (Array.from(panel?.querySelectorAll('button') ?? []).some((button) => button.innerText.trim() === '开始阅读')) throw new Error('Unexpected start-reading button');
      `);
      await browser.evaluate(`
        window.__setInput('input[aria-label="本章目标"]', '掌握提取效应');
        document.querySelector('section[aria-label="本章读前"] [role="radio"]').click();
        window.__setInput('input[aria-label="一句话理由（可选）"]', '一直都这么学');
      `);
      await browser.waitFor(
        'stance selected and reason updated before submit',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          const radio = panel?.querySelector('[role="radio"]');
          const reason = panel?.querySelector('input[aria-label="一句话理由（可选）"]');
          const submit = Array.from(panel?.querySelectorAll('button') ?? []).find((b) => b.innerText.trim() === '记下我的直觉');
          return radio?.getAttribute('aria-checked') === 'true'
            && reason?.value === '一直都这么学'
            && !!submit && !submit.disabled;
        })()`,
      );
      await browser.evaluate(
        `window.__clickText('section[aria-label="本章读前"]', '记下我的直觉')`,
      );
      await browser.waitFor(
        'stance saved and cue hidden',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          return !!panel
            && panel.innerText.includes('我的读前直觉：A · 一直都这么学')
            && !document.body.innerText.includes('本章读前就绪');
        })()`,
      );

      // Reload verifies persisted stance and goal.
      await browser.reload();
      await browser.waitFor(
        'reader loaded after reload',
        `document.body.innerText.includes('第一章')`,
      );
      await browser.evaluate(`window.__clickText('', '伴读')`);
      await browser.waitFor(
        'reloaded stance in pre-reading panel',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          return !!panel
            && panel.innerText.includes('我的读前直觉：A · 一直都这么学')
            && document.querySelector('input[aria-label="本章目标"]').value === '掌握提取效应';
        })()`,
      );
      await browser.evaluate(
        `document.querySelector('[data-sidebar-tab="notes"]')?.click()`,
      );
      await browser.waitFor(
        'chapter summary exposes its full native title hint',
        `(() => {
          const summary = document.querySelector('dd[title="${longChapterTitle}"]');
          return !!summary && summary.textContent?.includes(${JSON.stringify(longChapterTitle)});
        })()`,
      );
      await browser.evaluate(
        `document.querySelector('button[aria-label="打开章节目录"]')?.click()`,
      );
      await browser.waitFor(
        'chapter drawer exposes its full native title hint',
        `!!document.querySelector('[aria-label="章节目录"] span[title="${longChapterTitle}"]')`,
      );

      // Flow 2: skip exempts reclaim; later stance C with reason re-enables reclaim.
      await browser.evaluate(`location.hash = '#/books/book_pre_skip/read'`);
      await browser.waitFor(
        'skip book ready cue',
        `document.body.innerText.includes('本章读前就绪（2 条设问）')`,
      );
      await browser.evaluate(`window.__clickText('', '跳过')`);
      await browser.waitFor(
        'cue dismissed after skip',
        `!document.body.innerText.includes('本章读前就绪')`,
      );
      const skippedPostRes = await fetch(
        url + buildPostReadingRoute('book_pre_skip', 'ch_pre_skip'),
      );
      expect(skippedPostRes.status).toBe(200);
      const skippedPost =
        (await skippedPostRes.json()) as PostReadingStateResponse;
      expect(skippedPost.reclaim).toMatchObject({
        required: false,
        autoSkipped: true,
      });

      await browser.evaluate(`window.__clickText('', '伴读')`);
      await browser.waitFor(
        'skipped panel visible',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          const radios = panel?.querySelectorAll('[role="radio"]');
          return !!panel && panel.innerText.includes('已跳过读前，仍可随时记录直觉。') && radios?.length === 3 && !radios[2].disabled;
        })()`,
      );
      await browser.evaluate(`
        const radios = document.querySelectorAll('section[aria-label="本章读前"] [role="radio"]');
        radios[2].click();
        window.__setInput('input[aria-label="一句话理由（可选）"]', '想先看证据');
      `);
      await browser.waitFor(
        'stance C selected and reason set',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          const radios = panel?.querySelectorAll('[role="radio"]');
          const reason = panel?.querySelector('input[aria-label="一句话理由（可选）"]');
          return radios?.[2]?.getAttribute('aria-checked') === 'true' && reason?.value === '想先看证据';
        })()`,
      );
      await browser.evaluate(
        `window.__clickText('section[aria-label="本章读前"]', '记下我的直觉')`,
      );
      await browser.waitFor(
        'stance C with reason saved',
        `document.querySelector('section[aria-label="本章读前"]')?.innerText.includes('我的读前直觉：C · 想先看证据')`,
      );
      const postRes = await fetch(
        url + buildPostReadingRoute('book_pre_skip', 'ch_pre_skip'),
      );
      expect(postRes.status).toBe(200);
      const post = (await postRes.json()) as PostReadingStateResponse;
      expect(post.reclaim).toMatchObject({
        required: true,
        autoSkipped: false,
        stance: {
          stanceKey: 'C',
          reason: '想先看证据',
        },
      });
      db.prepare(
        'UPDATE chapter_prep_states SET pre_reading_map_json = NULL WHERE chapter_id = ?',
      ).run('ch_pre_skip');
      await browser.reload();
      await browser.waitFor(
        'reader loaded with empty pre-reading state',
        `document.body.innerText.includes('第一章')`,
      );
      await browser.evaluate(`window.__clickText('', '伴读')`);
      await browser.waitFor(
        'empty pre-reading state shows guidance without a start-reading button',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          return !!panel
            && panel.innerText.includes('本章暂无读前设问，可直接阅读正文')
            && !Array.from(panel.querySelectorAll('button')).some((button) => button.innerText.trim() === '开始阅读');
        })()`,
      );
    } finally {
      await browser?.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  60000,
);
