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
  'submits pre-reading questions independently, preserves sibling drafts, hides cue/skip, and reclaims skipped-then-backfilled guesses',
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
      const anchor = JSON.stringify([
        {
          kind: 'quote',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          quote: sourceText,
          startOffset: 0,
          endOffset: sourceText.length,
          contextBefore: '',
          contextAfter: '',
        },
      ]);

      for (const [bookId, chapterId, title] of [
        ['book_pre_main', 'ch_pre_main', '读前逐题测试书'],
        ['book_pre_skip', 'ch_pre_skip', '跳过补答测试书'],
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
           VALUES (?,?,0,'第一章',1,1,1,'1','1','outline',1,?)`,
        ).run(chapterId, bookId, now);
        db.prepare(
          `INSERT INTO chapter_prep_states (chapter_id,book_id,status,updated_at) VALUES (?,?,'ready',?)`,
        ).run(chapterId, bookId, now);
        for (const [suffix, stem] of [
          ['q1', '为什么主动提取比重复阅读有效？'],
          ['q2', '间隔练习会带来什么变化？'],
        ] as const) {
          db.prepare(
            `INSERT INTO questions (id,book_id,chapter_id,question_type,stem,answer_points_json,coverage_object_ids_json,evidence_anchors_json,qc_status,created_at)
             VALUES (?,?,?,'pre_reading',?,'[{"objectId":"obj","text":"key"}]','["obj"]',?,'passed',?)`,
          ).run(`${chapterId}_${suffix}`, bookId, chapterId, stem, anchor, now);
        }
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

      // Flow 1: independent single-question submit, draft preservation, goal piggyback, cue & skip hide, reload.
      await browser.navigate(`${root}#/books/book_pre_main/read`);
      await browser.waitFor(
        'pre-reading ready cue',
        `document.body.innerText.includes('本章读前就绪（2 道预问）')`,
      );
      await browser.evaluate(`window.__clickText('', '开始')`);
      await browser.waitFor(
        'two independent pre-reading submit buttons',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          if (!panel) return false;
          const submits = Array.from(panel.querySelectorAll('button[type="submit"]')).filter((b) => b.innerText.trim() === '提交猜测');
          const q1 = panel.querySelector('textarea[aria-label="预问 1"]');
          return submits.length === 2 && submits.every((b) => !b.disabled) && !!q1 && !q1.disabled;
        })()`,
      );
      expect(
        await browser.evaluate(
          `Array.from(document.querySelectorAll('section[aria-label="本章读前"] button')).some((b) => b.innerText.trim() === '跳过')`,
        ),
      ).toBe(true);

      await browser.evaluate(`
        window.__setInput('input[aria-label="本章目标"]', '掌握提取效应');
        window.__setInput('textarea[aria-label="预问 1"]', '第一题直觉');
        window.__setInput('textarea[aria-label="预问 2"]', '第二题保留草稿');
      `);
      await browser.waitFor(
        'inputs updated before submit',
        `document.querySelector('textarea[aria-label="预问 1"]')?.value === '第一题直觉' && document.querySelector('textarea[aria-label="预问 2"]')?.value === '第二题保留草稿'`,
      );
      await browser.evaluate(`window.__clickSubmitForLabel('预问 1')`);

      await browser.waitFor(
        'first question locked and cue hidden',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          return !!panel
            && panel.innerText.includes('我的猜测 · 第一题直觉')
            && !panel.querySelector('textarea[aria-label="预问 1"]')
            && !document.body.innerText.includes('本章读前就绪');
        })()`,
      );
      const afterPartial = await browser.evaluate<{
        q2Value: string | null;
        submitCount: number;
        hasSkip: boolean;
        saveGoalDisabled: boolean;
      }>(`(() => {
        const panel = document.querySelector('section[aria-label="本章读前"]');
        const q2 = panel.querySelector('textarea[aria-label="预问 2"]');
        const submits = Array.from(panel.querySelectorAll('button[type="submit"]')).filter((b) => b.innerText.trim() === '提交猜测');
        const buttons = Array.from(panel.querySelectorAll('button'));
        const saveGoal = buttons.find((b) => b.innerText.trim() === '保存本章目标');
        return {
          q2Value: q2 ? q2.value : null,
          submitCount: submits.length,
          hasSkip: buttons.some((b) => b.innerText.trim() === '跳过'),
          saveGoalDisabled: !!saveGoal && saveGoal.disabled,
        };
      })()`);
      expect(afterPartial).toEqual({
        q2Value: '第二题保留草稿',
        submitCount: 1,
        hasSkip: false,
        saveGoalDisabled: true,
      });

      // Reload verifies persisted partial completion and absence of the ready cue.
      await browser.reload();
      await browser.waitFor(
        'reader loaded after reload',
        `document.body.innerText.includes('第一章')`,
      );
      await browser.evaluate(`window.__clickText('', '伴读')`);
      await browser.waitFor(
        'reloaded partial state in pre-reading panel',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          return !!panel && panel.innerText.includes('我的猜测 · 第一题直觉');
        })()`,
      );
      expect(
        await browser.evaluate(
          `!document.body.innerText.includes('本章读前就绪') && !!document.querySelector('textarea[aria-label="预问 2"]') && document.querySelector('input[aria-label="本章目标"]').value === '掌握提取效应'`,
        ),
      ).toBe(true);

      // Flow 2: skip first, then backfill one question and verify post-reading reclaim.
      await browser.evaluate(`location.hash = '#/books/book_pre_skip/read'`);
      await browser.waitFor(
        'skip book ready cue',
        `document.body.innerText.includes('本章读前就绪（2 道预问）')`,
      );
      await browser.evaluate(`window.__clickText('', '跳过')`);
      await browser.waitFor(
        'cue dismissed after skip',
        `!document.body.innerText.includes('本章读前就绪')`,
      );
      await browser.evaluate(`window.__clickText('', '伴读')`);
      await browser.waitFor(
        'skipped panel visible',
        `(() => {
          const panel = document.querySelector('section[aria-label="本章读前"]');
          const q1 = panel?.querySelector('textarea[aria-label="预问 1"]');
          return !!panel && panel.innerText.includes('已跳过读前，仍可补答。') && !!q1 && !q1.disabled;
        })()`,
      );
      await browser.evaluate(`
        window.__setInput('textarea[aria-label="预问 1"]', '跳过后补答内容');
      `);
      await browser.waitFor(
        'backfill input updated',
        `document.querySelector('textarea[aria-label="预问 1"]')?.value === '跳过后补答内容'`,
      );
      await browser.evaluate(`window.__clickSubmitForLabel('预问 1')`);
      await browser.waitFor(
        'backfilled guess locked',
        `document.querySelector('section[aria-label="本章读前"]')?.innerText.includes('我的猜测 · 跳过后补答内容')`,
      );
      const postRes = await fetch(
        url + buildPostReadingRoute('book_pre_skip', 'ch_pre_skip'),
      );
      expect(postRes.status).toBe(200);
      const post = (await postRes.json()) as PostReadingStateResponse;
      expect(post.reclaim).toMatchObject({
        hasPreReadingGuesses: true,
        guesses: [
          {
            questionId: 'ch_pre_skip_q1',
            answerText: '跳过后补答内容',
          },
        ],
      });
    } finally {
      await browser?.close();
      await vite.close();
      await server.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
  60000,
);
