import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { buildValidPdfFixture } from '../../server/test/pdf-fixture.ts';
import {
  createServer as createHttpServer,
  type IncomingMessage,
} from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  canonicalizeAnchorText,
  MODEL_API_ROUTES,
  buildCompanionThreadRoute,
  buildCompanionThreadsRoute,
  createManualClock,
  type CompanionThreadResponse,
  type CompanionThreadsResponse,
} from '@qiandu/shared';
import {
  createQianduServer,
  type QianduServer,
} from '../../server/src/http/server.ts';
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
const BOOK_ID = 'book-ui';
const CH1 = 'ch1';
const CH2 = 'ch2';

function pageText(page: number) {
  return `第${page}页原文：缓存与记忆的一致性需要主动复述来检验。`;
}

function anchor(page: number) {
  return {
    kind: 'quote' as const,
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native' as const,
    startOffset: 0,
    endOffset: pageText(page).length,
    quote: pageText(page),
    contextBefore: '',
    contextAfter: '',
  };
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of req)
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  } catch {
    return '';
  }
  return Buffer.concat(chunks).toString('utf8');
}

function stubText(prompt: string, input: Record<string, unknown>) {
  if (prompt.includes('# Companion interjection v1')) {
    return '这句问的是旁路缓存的思路 [B1]。答完这句，我们回到刚才暂停的主线继续。';
  }
  if (prompt.includes('# Companion grade v1')) {
    if (input.scenario === 'chapter_closing_if_then') {
      return JSON.stringify({
        feedback: '记下了你的行动触发器。',
        copyDetected: false,
        pointJudgments: [],
        extractedIfThen: {
          title: '缓存排查',
          body: '如果下次遇到缓存问题，我就先检查写库顺序。',
        },
      });
    }
    const objects =
      (input.coverageObjects as Array<{ objectId: string }> | undefined) ?? [];
    return JSON.stringify({
      feedback: '说清了核心机制。',
      copyDetected: false,
      pointJudgments: objects.map((object) => ({
        objectId: object.objectId,
        verdict: 'hit',
        evidence: '说清了核心机制。',
        gap: '',
        evidenceAnchors: [],
      })),
      extractedIfThen: null,
    });
  }
  if (String(input.hintLevel ?? 'none') !== 'none')
    return `提示（${String(input.hintLevel)}）。`;
  const cluster = input.cluster as { claim?: string } | null;
  const beat = input.beat as { beatIndex?: number; beatTotal?: number } | null;
  const challenge = input.challengeTarget as { label?: string } | null;
  switch (input.cursorPhase) {
    case 'beat_predict':
      return `预测：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段`;
    case 'beat_debrief':
      return `对撞揭底：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段`;
    case 'cluster_challenge':
      return `请用自己的话讲清：${challenge?.label ?? cluster?.claim ?? ''}`;
    case 'chapter_closing':
      return '本章收束：可以继续下一章，或新开一条对话。';
    default:
      return `回复：${String(input.cursorPhase)}`;
  }
}

function seedBook(
  db: NonNullable<ReturnType<QianduServer['getDatabase']>>['db'],
) {
  db.prepare('DELETE FROM companion_threads WHERE book_id=?').run(BOOK_ID);
  db.prepare('DELETE FROM books WHERE id=?').run(BOOK_ID);
  db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at,source_language,qa_language,cognitive_archetype,reading_goal)
     VALUES (?,'hash','伴读界面测试书','book.pdf',1,'books/book.pdf','cognitive','undecided',1,11,'readable',?,?,'zh','zh','general','浏览器测试目标')`,
  ).run(BOOK_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES (?,'book-ui',0,'第一章 缓存一致性',1,2,6,'2','6','outline',1,?,'content',1,2,6),
       (?,'book-ui',1,'第二章 记忆提取',1,7,11,'7','11','outline',1,?,'content',1,7,11)`,
  ).run(CH1, NOW, CH2, NOW);
  const insertPage = db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES ('book-ui',?,'native',?,?,'[]',1,?,600,800,?)`,
  );
  for (let page = 1; page <= 11; page++)
    insertPage.run(
      page,
      String(page),
      pageText(page),
      pageText(page).length,
      NOW,
    );
  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,pre_reading_map_json,total_clusters,usable_clusters,total_objects,prepared_at,updated_at)
     VALUES (?,'book-ui','ready','full',?,2,2,3,?,?),
       (?,'book-ui','ready','full',NULL,0,0,3,?,?)`,
  ).run(
    CH1,
    JSON.stringify({
      schemaVer: 1,
      promptVersion: 'prep-questions.v5',
      generatedAt: NOW,
      questions: [
        {
          questionKey: 'q1',
          stem: '为什么先删缓存再写库会读到旧值？',
          whyItMatters: '很多人以为先删缓存就万事大吉',
          evidenceAnchors: [anchor(2)],
        },
      ],
      stance: {
        questionKey: 's1',
        stem: '你凭直觉觉得先删缓存安全吗？',
        options: [
          { key: 'A', label: '安全，删除后自然读到新值' },
          { key: 'B', label: '不安全，并发下会被旧值回填' },
          { key: 'C', label: '暂无直觉' },
        ],
      },
    }),
    NOW,
    NOW,
    CH2,
    NOW,
    NOW,
  );
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES ('u1','book-ui','ch1',0,?,?,2,2,10,?),
       ('u2','book-ui','ch1',1,?,?,3,3,10,?),
       ('u3','book-ui','ch1',2,?,?,5,5,10,?),
       ('v1','book-ui','ch2',0,?,?,7,7,10,?),
       ('v2','book-ui','ch2',1,?,?,8,8,10,?)`,
  ).run(
    JSON.stringify(anchor(2)),
    JSON.stringify(anchor(2)),
    NOW,
    JSON.stringify(anchor(3)),
    JSON.stringify(anchor(3)),
    NOW,
    JSON.stringify(anchor(5)),
    JSON.stringify(anchor(5)),
    NOW,
    JSON.stringify(anchor(7)),
    JSON.stringify(anchor(7)),
    NOW,
    JSON.stringify(anchor(8)),
    JSON.stringify(anchor(8)),
    NOW,
  );
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES ('c_late','book-ui','ch1',0,'先删缓存存在并发旧值回填',?,?,?, '[]',4,0,0,?,?),
       ('c_early','book-ui','ch1',5,'旁路缓存先更新数据库再删缓存',?,?,?, '[]',5,0,0,?,?)`,
  ).run(
    JSON.stringify([anchor(5)]),
    JSON.stringify(['u3']),
    JSON.stringify(['o3']),
    NOW,
    NOW,
    JSON.stringify([anchor(2)]),
    JSON.stringify(['u1', 'u2']),
    JSON.stringify(['o1', 'o2']),
    NOW,
    NOW,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?,'book-ui',?,?,'claim',?,?,'candidate',?,0,1,?,?)`,
  );
  insertObject.run(
    'o1',
    CH1,
    0,
    '先更新数据库',
    JSON.stringify([anchor(2)]),
    5,
    NOW,
    NOW,
  );
  insertObject.run(
    'o2',
    CH1,
    1,
    '再删除缓存',
    JSON.stringify([anchor(3)]),
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o3',
    CH1,
    2,
    '延迟双删',
    JSON.stringify([anchor(5)]),
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'iso1',
    CH2,
    0,
    '主动回忆比重复阅读更牢固',
    JSON.stringify([anchor(7)]),
    5,
    NOW,
    NOW,
  );
  insertObject.run(
    'iso2',
    CH2,
    1,
    '间隔提取能延长记忆保持',
    JSON.stringify([anchor(8)]),
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'iso3',
    CH2,
    2,
    '重复阅读容易产生熟悉错觉',
    JSON.stringify([anchor(9)]),
    2,
    NOW,
    NOW,
  );
}

function seedReader(server: QianduServer, dataDir: string) {
  const db = server.getDatabase()!.db;
  const pages = Array.from({ length: 11 }, (_, index) => ({
    width: 600,
    height: 800,
    lines: Array.from({ length: 24 }, (_, line) => ({
      text: `Sheet ${index + 1}, line ${line + 1}. Think about this example before reading on.`,
      y: 760 - 30 * line,
      fontSize: 14,
    })),
  }));
  mkdirSync(resolve(dataDir, 'books'), { recursive: true });
  writeFileSync(
    resolve(dataDir, 'books/book.pdf'),
    buildValidPdfFixture({ pages }),
  );
  for (const [index, page] of pages.entries()) {
    const text = page.lines.map((line) => line.text).join('\n');
    db.prepare(
      'UPDATE book_pages SET canonical_text=?, char_count=? WHERE book_id=? AND physical_page=?',
    ).run(text, text.length, BOOK_ID, index + 1);
  }
  function boundary(page: number, line: number) {
    const lines = pages[page - 1]!.lines;
    const text = canonicalizeAnchorText(
      lines.map((entry) => entry.text).join('\n'),
    );
    const quote = canonicalizeAnchorText(lines[line - 1]!.text);
    const startOffset = text.indexOf(quote);
    return JSON.stringify({
      ...anchor(page),
      quote,
      startOffset,
      endOffset: startOffset + quote.length,
    });
  }
  db.prepare(
    "UPDATE reading_units SET start_anchor_json=?, end_anchor_json=?, end_physical_page=3 WHERE id='u1'",
  ).run(boundary(2, 7), boundary(3, 17));
  db.prepare(
    "UPDATE reading_units SET start_anchor_json=?, end_anchor_json=? WHERE id='u2'",
  ).run(boundary(3, 18), boundary(3, 23));
  db.prepare(
    `INSERT INTO reading_progress (book_id,current_physical_page,current_chapter_id,current_unit_id,last_stage,scroll_ratio,zoom,chapter_states_json,updated_at) VALUES (?,4,?,NULL,'reading',0,1,'{}',?)`,
  ).run(BOOK_ID, CH1, NOW);
}

describe.skipIf(!hasBrowser())('companion dialogue flow browser UI', () => {
  let dataDir: string;
  let server: QianduServer;
  let apiUrl: string;
  let vite: ViteDevServer;
  let browser: CdpBrowser;
  let upstream: ReturnType<typeof createHttpServer>;

  const run = <Result = void>(code: string) =>
    browser.evaluate<Result>(
      `(async () => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; const setValue = (el, value) => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); }; ${code} })()`,
    );
  const wait = (predicate: string, timeout = 20000) =>
    browser.waitFor(
      predicate,
      `(() => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; return ${predicate}; })()`,
      timeout,
      50,
    );
  const click = async (selector: string) => {
    await wait(
      `!!one(${JSON.stringify(selector)}) && !one(${JSON.stringify(selector)}).disabled`,
    );
    await run(`one(${JSON.stringify(selector)}).click()`);
  };
  const sendComposerText = async (text: string) => {
    await run(
      `const ta = one('textarea[aria-label="伴读输入"]'); setValue(ta, ${JSON.stringify(text)});`,
    );
    await run(
      `const btn = all('button').find((el) => el.innerText.trim() === '发送' && !el.disabled); btn.click();`,
    );
  };
  const selectThreadByTitle = async (title: string) => {
    await run(
      `const select = one('[data-companion-thread-select]'); const option = all('[data-companion-thread-select] option').find((item) => item.textContent.includes(${JSON.stringify(title)})); if (!option) throw new Error('missing option'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, option.value); select.dispatchEvent(new Event('change', { bubbles: true }));`,
    );
  };
  const selectThreadById = async (threadId: string) => {
    await run(
      `const select = one('[data-companion-thread-select]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, ${JSON.stringify(threadId)}); select.dispatchEvent(new Event('change', { bubbles: true }));`,
    );
  };
  const getThreadsViaApi = async () =>
    (
      (await (
        await fetch(apiUrl + buildCompanionThreadsRoute(BOOK_ID))
      ).json()) as CompanionThreadsResponse
    ).threads;
  const getThreadViaApi = async (threadId: string) =>
    (
      (await (
        await fetch(apiUrl + buildCompanionThreadRoute(BOOK_ID, threadId))
      ).json()) as CompanionThreadResponse
    ).detail;

  beforeAll(async () => {
    dataDir = mkdtempSync(resolve(tmpdir(), 'companion-ui-'));
    server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock('2026-12-29T12:00:00.000Z'),
      appVersion: 'test',
      purgeSweepIntervalMs: 0,
      acp: { idleSweepIntervalMs: 0 },
      gateway: { maxRetries: 0 },
    });
    const started = await server.start();
    apiUrl = started.url;
    seedBook(server.getDatabase()!.db);

    upstream = createHttpServer(async (req, res) => {
      const raw = await readBody(req);
      if (!raw) {
        if (!res.writableEnded) res.end();
        return;
      }
      const body = JSON.parse(raw) as {
        messages: Array<{ content?: string }>;
      };
      const prompt = String(body.messages?.[0]?.content ?? '');
      const input = JSON.parse(
        prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
      ) as Record<string, unknown>;
      const content = stubText(prompt, input);
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '思考中' } }] })}\n\n`,
      );
      for (let index = 0; index < content.length; index += 16)
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: content.slice(index, index + 16) } }],
          })}\n\n`,
        );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 8 },
        })}\n\n`,
      );
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((ready) => upstream.listen(0, '127.0.0.1', ready));
    const address = upstream.address();
    if (!address || typeof address === 'string')
      throw new Error('missing upstream port');
    const postJson = async (path: string, body: unknown) => {
      const response = await fetch(apiUrl + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(201);
    };
    await postJson(MODEL_API_ROUTES.providers, {
      id: 'ui-provider',
      displayName: 'UI Loopback',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      defaultProtocol: 'openai-chat',
      apiKey: randomUUID(),
    });
    await postJson(MODEL_API_ROUTES.models, {
      providerId: 'ui-provider',
      modelId: 'ui-model',
      tier: 'standard',
      reasoningLevels: ['medium', 'high'],
      contextWindow: 64000,
      maxOutput: 8192,
      enabled: true,
    });

    vite = await createServer({
      root: resolve(import.meta.dirname, '..'),
      cacheDir: resolve(dataDir, 'vite'),
      server: {
        host: '127.0.0.1',
        port: 0,
        hmr: false,
        proxy: { '/v1': { target: apiUrl, changeOrigin: false } },
        watch: null,
      },
      plugins: [
        {
          name: 'companion-dialogue-fixture',
          configureServer(instance) {
            instance.middlewares.use(
              '/companion-fixture',
              (_request, response) => {
                response.setHeader('content-type', 'text/html; charset=utf-8');
                void instance
                  .transformIndexHtml(
                    '/companion-fixture',
                    '<!doctype html><html lang="zh-CN"><body><div id="root"></div><script type="module" src="/test/companion-dialogue-fixture.tsx"></script></body></html>',
                  )
                  .then((html) => response.end(html));
              },
            );
          },
        },
      ],
    });
    await vite.listen();
    browser = await CdpBrowser.launch({ width: 1280, height: 900 });
  }, 60000);

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
    await server?.stop();
    upstream?.closeAllConnections();
    await new Promise<void>((done) => {
      if (!upstream) return done();
      upstream.close(() => done());
    });
    rmSync(dataDir, { recursive: true, force: true });
  });

  describe('active reading beat in the workbench', () => {
    beforeEach(async () => {
      await browser.navigate('about:blank');
      await browser.setViewport(1280, 900);
      seedBook(server.getDatabase()!.db);
      seedReader(server, dataDir);
      await browser.navigate(
        vite.resolvedUrls!.local[0]! +
          'companion-fixture?reader&bookId=' +
          BOOK_ID,
      );
      await wait(`!!one('[data-physical-page="4"] .textLayer span')`, 30000);
      await click('[aria-label="展开阅读侧栏"]');
      await click('[data-companion-create-thread]');
      await click('[data-companion-stance="A"]');
      await wait('!!one("[data-companion-message-kind=prediction]")');
      expect(await run('return !!one("[data-active-beat-track]")')).toBe(false);
      await sendComposerText('我的直觉');
      await wait(
        '!!one("[data-companion-read-done]") && all("[data-active-beat-highlight]").length === 2',
      );
    }, 60000);

    it('marks only the reading task, jumps on request and advances from the end without disturbing a draft', async () => {
      expect(
        await run(
          `return all('[data-active-beat-track]').map(el=>el.closest('[data-physical-page]').dataset.physicalPage)`,
        ),
      ).toEqual(['2', '3']);
      expect(
        await run(
          `return !!one('[data-cluster-bracket], [data-reader-jump-highlight], [data-active-beat-end-cue]')`,
        ),
      ).toBe(false);
      expect(
        await run(
          `return one('[data-physical-page="4"]').getBoundingClientRect().top`,
        ),
      ).toBeLessThan(100);
      await wait(
        `[['start',2,7],['end',3,17]].every(([edge,page,line]) => {
          const mark = one('[data-active-beat-highlight=' + edge + ']').getBoundingClientRect();
          const text = all('article[data-physical-page="' + page + '"] .textLayer span').find(el=>el.textContent.includes('line ' + line + '.'));
          if (!text) return false;
          const range = document.createRange();
          range.selectNodeContents(text);
          return Math.abs(range.getBoundingClientRect().top - mark.top) < 2;
        })`,
      );
      await click('[data-companion-reading-jump]');
      await wait(
        `!!one('[data-reader-jump-highlight="first-line"] span') && !!one('[aria-label*="返回原阅读处，第 4 页"]')`,
      );
      await wait(
        `Math.abs(one('[data-active-beat-highlight=start]').getBoundingClientRect().top - 72) < 2`,
      );
      await click('[aria-label*="返回原阅读处"]');
      await wait(
        `!one('[data-reader-jump-highlight]') && one('[data-physical-page="4"]').getBoundingClientRect().top < 100`,
      );
      await click('[data-active-beat-track]');
      await wait(`!!one('[data-reader-jump-highlight="first-line"] span')`);
      await run(
        `const input=one('textarea[aria-label=伴读输入]');input.focus();setValue(input,'待发送的想法');one('[data-active-beat-highlight=end]').scrollIntoView({block:'center'})`,
      );
      await wait('!!one("[data-active-beat-end-cue]")');
      expect(
        await run(
          `return document.activeElement===one('textarea[aria-label=伴读输入]') && !one('[role=dialog],dialog[open]')`,
        ),
      ).toBe(true);
      await click('[data-active-beat-end-cue] button');
      await wait(
        `!!one('[data-companion-message-kind=debrief]') && !one('[data-active-beat-highlight],[data-active-beat-end-cue],[data-active-beat-track]')`,
      );
      expect(
        await run(`return one('textarea[aria-label=伴读输入]').value`),
      ).toBe('待发送的想法');
      browser.assertZeroErrors('reader beat');
    }, 60000);

    it('projects the exact reflow range independently of the pulse and dismisses the cue for this beat', async () => {
      await click('[data-companion-reading-jump]');
      await click('[aria-label="重排文本"]');
      await wait(
        `!!one('[data-active-beat-reflow][data-beat-start]') && !!one('[data-active-beat-reflow][data-beat-end]') && !!one('[data-active-beat-track]')`,
      );
      const text = await run<string>(
        `return all('[data-active-beat-reflow]').map(el=>el.textContent).join('')`,
      );
      expect(text).toMatch(/^Sheet 2, line 7\./);
      expect(text).toContain('Sheet 3, line 17.');
      expect(text).not.toContain('Sheet 3, line 18.');
      await click('[data-active-beat-track]');
      await wait(`!!one('[data-beat-start][data-source-pulse="first-line"]')`);
      await wait(
        `!one('[data-source-pulse]') && !!one('[data-active-beat-reflow]')`,
      );
      await run(`one('[data-beat-end]').scrollIntoView({block:'center'})`);
      await wait('!!one("[data-active-beat-end-cue]")');
      await click('[aria-label="关闭本段提示"]');
      await run(
        `const pane=one('.qiandu-zen-workbench'); pane.scrollBy(0,20); await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`,
      );
      expect(await run('return !!one("[data-active-beat-end-cue]")')).toBe(
        false,
      );
      await click('[data-companion-read-done]');
      await wait(
        `!!one('[data-companion-message-kind=debrief]') && !one('[data-active-beat-reflow], [data-active-beat-track]')`,
      );
      browser.assertZeroErrors('reflow beat');
    }, 60000);

    it('keeps source lines visible above a 45% drawer and maps exactly two pages of five on the right edge', async () => {
      for (const [width, height, drawerHeight] of [
        [720, 900, 405],
        [390, 844, 380],
      ] as const) {
        await browser.setViewport(width, height);
        await wait(
          `one('[data-mobile-three-snap-drawer=half]')?.getBoundingClientRect().height===${drawerHeight} && !!one('[data-active-beat-edge]')`,
        );
        await click('[data-active-beat-edge]');
        await wait(
          `one('[data-active-beat-highlight=start]')?.getBoundingClientRect().top >= 0 && one('[data-active-beat-highlight=start]')?.getBoundingClientRect().top < 120`,
        );
        expect(
          await run<number>(
            `const drawer=one('[data-mobile-three-snap-drawer]').getBoundingClientRect();return all('article[data-physical-page="2"] .textLayer span').filter(el=>{const rect=el.getBoundingClientRect();return rect.height>0 && rect.top>=64 && rect.bottom<=drawer.top}).length`,
          ),
        ).toBeGreaterThanOrEqual(4);
        expect(
          await run(
            `const edge=one('[data-active-beat-edge]'), rect=edge.getBoundingClientRect(), bar=edge.closest('nav').getBoundingClientRect();return [rect.width,Math.round((rect.top-bar.top)/bar.height*100),Math.round(rect.height/bar.height*100)]`,
          ),
        ).toEqual([4, 0, 40]);
        expect(
          await run(
            `const input=one('textarea[aria-label=伴读输入]');input.scrollIntoView({block:'center'});input.focus();setValue(input,'可以粘贴');return input.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true}))`,
          ),
        ).toBe(true);
        expect(
          await run(
            `return one('[data-mobile-three-snap-drawer]').getBoundingClientRect().height`,
          ),
        ).toBe(drawerHeight);
      }
      await run(
        `Object.defineProperty(visualViewport,'height',{value:500,configurable:true});visualViewport.dispatchEvent(new Event('resize'))`,
      );
      await wait(
        `one('[data-mobile-three-snap-drawer]').getBoundingClientRect().bottom===500 && one('[data-mobile-three-snap-drawer]').getBoundingClientRect().height===380`,
      );
      await wait(
        `all('article[data-physical-page="2"] .textLayer span').filter(el=>{
          const rect=el.getBoundingClientRect();
          return rect.height>0 && rect.top>=0 && rect.bottom<=one('[data-mobile-three-snap-drawer]').getBoundingClientRect().top;
        }).length>=4`,
      );
      await click('[data-companion-read-skip]');
      await wait(
        `!one('[data-active-beat-edge], [data-active-beat-highlight], [data-active-beat-track]') && one('[data-companion-progress]').innerText.includes('第 2/2 段')`,
      );
      browser.assertZeroErrors('narrow beat');
    }, 60000);
  });

  async function openStandalonePanel() {
    await browser.navigate('about:blank');
    await browser.setViewport(1280, 900);
    seedBook(server.getDatabase()!.db);
    const base = vite.resolvedUrls!.local[0]!;
    await browser.navigate(
      `${base}companion-fixture?bookId=${BOOK_ID}&ch1=${CH1}&ch2=${CH2}`,
    );
    await wait(`!!one('[data-companion-create-thread]')`, 30000);
  }

  it('runs the companion main loop, thread CRUD, paste freedom, chapter continuation and confirmed deletion', async () => {
    await openStandalonePanel();
    expect(
      await run<boolean>(
        `return !one('[data-companion-mode-switch]') && !one('nav[aria-label="本章伴读阶段"]') && !one('[data-cluster-tab]') && !document.body.innerText.includes('经典表单')`,
      ),
    ).toBe(true);
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 缓存一致性' && !!one('[data-companion-message-kind="opening"]')`,
    );
    await wait(
      `one('[data-companion-contradiction-map]') && one('[data-companion-contradiction-map]').innerText.indexOf('旁路缓存先更新数据库再删缓存') > -1 && one('[data-companion-contradiction-map]').innerText.indexOf('旁路缓存先更新数据库再删缓存') < one('[data-companion-contradiction-map]').innerText.indexOf('先删缓存存在并发旧值回填')`,
    );
    expect(
      await run<string>(`return one('[data-companion-progress]').innerText`),
    ).toBe('论点 0/2');
    expect(
      await run<boolean>(
        `return !!one('[data-companion-stance="A"]') && !!one('[data-companion-stance="B"]') && !!one('[data-companion-stance="skip"]')`,
      ),
    ).toBe(true);
    expect(await run<string>(`return document.body.innerText`)).not.toMatch(
      /分钟|倒计时/,
    );

    // Composer accepts paste without preventDefault and holds free text.
    const pasteNotPrevented = await run<boolean>(
      `const ta = one('textarea[aria-label="伴读输入"]'); const event = new Event('paste', { bubbles: true, cancelable: true }); return ta.dispatchEvent(event);`,
    );
    expect(pasteNotPrevented).toBe(true);
    expect(await run<string>(`return document.body.innerText`)).not.toContain(
      '禁止粘贴',
    );

    await click('[data-companion-stance="A"]');
    await wait(
      `!!one('[data-companion-message-kind="prediction"]') && one('[data-companion-message-kind="prediction"]').innerText.includes('预测：旁路缓存先更新数据库再删缓存 第 1/2 段')`,
    );
    await wait(
      `one('[data-companion-progress]')?.innerText === '论点 1/2 · 第 1/2 段'`,
    );
    await sendComposerText('我猜并发读会把旧值写回来');
    await wait(
      `!!one('[data-companion-message-kind="reading_task"] [data-companion-reading-bar]')`,
    );
    expect(
      await run<string>(`return one('[data-companion-reading-bar]').innerText`),
    ).toContain('跳转起点 P.2 ↗');
    expect(
      await run<string>(`return one('[data-companion-reading-bar]').innerText`),
    ).toContain('我读完了');
    expect(
      await run<string>(`return one('[data-companion-reading-bar]').innerText`),
    ).toContain('跳过');
    await click('[data-companion-reading-jump]');
    expect(
      await run<boolean>(
        `return window.__companionJumps.some((jump) => jump.anchorPage === 2)`,
      ),
    ).toBe(true);

    await click('[data-companion-read-done]');
    await wait(
      `all('[data-companion-message-kind="debrief"]').length === 1 && one('[data-companion-progress]')?.innerText === '论点 1/2 · 第 2/2 段' && !!one('[data-companion-message-kind="prediction"]')`,
    );
    await sendComposerText('第二拍直觉');
    await wait(
      `all('[data-companion-message-kind="reading_task"]').length === 2 && !!one('[data-companion-read-done]')`,
    );
    await click('[data-companion-read-done]');
    await wait(
      `!!one('[data-companion-message-kind="challenge"]') && !!one('[data-companion-challenge="cluster"]')`,
    );
    await sendComposerText('先更新数据库再删除缓存，避免旧值回填');
    await wait(
      `!!one('[data-companion-confirm-card="pending"]') && !!one('[data-companion-confirm-primary]')`,
    );
    expect(
      await run<boolean>(`return !!one('[data-companion-confirm-point]')`),
    ).toBe(false);
    await click('[data-companion-confirm-primary]');
    await wait(
      `one('[data-companion-progress]')?.innerText === '论点 2/2 · 第 1/1 段' && !!one('[data-companion-message-kind="prediction"]')`,
    );
    await sendComposerText('先删缓存会被并发读回填旧值');
    await wait(`!!one('[data-companion-read-done]')`);
    await click('[data-companion-read-done]');
    await wait(
      `all('[data-companion-message-kind="challenge"]').length === 2 && !!one('[data-companion-continuation-bar]') === false && !!one('[data-companion-read-done]') === false`,
    );
    await sendComposerText('延迟双删兜底，先删缓存也要重试');
    await wait(
      `!!one('[data-companion-confirm-card="pending"]') && !!one('[data-companion-confirm-primary]')`,
    );
    await click('[data-companion-confirm-primary]');
    await wait(`!!one('[data-companion-if-then-skip]')`);
    await sendComposerText('如果下次遇到缓存问题，我就先检查写库顺序');
    await wait(
      `!!one('[data-companion-continuation-bar]') && !!one('[data-companion-continue-next]') && !!one('[data-companion-new-next]') && !!one('[data-companion-takeaway]')`,
    );
    expect(await run<string>(`return document.body.innerText`)).toContain(
      '在这条对话里继续下一章',
    );
    await click('[data-companion-continue-next]');
    await wait(
      `all('[data-companion-message-kind="opening"]').at(-1)?.innerText.includes('继续读下一章《第二章 记忆提取》') && one('[data-companion-progress]')?.innerText === '章开场'`,
    );
    expect(
      await run<boolean>(`return !!one('[data-companion-sync-banner]')`),
    ).toBe(true);

    // Inline rename persists through the server.
    await click('[data-companion-rename-start]');
    await wait(`!!one('[data-companion-rename-input]')`);
    await run(
      `const input = one('[data-companion-rename-input]'); setValue(input, '我的伴读主线');`,
    );
    await click('[data-companion-rename-save]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '我的伴读主线'`,
    );
    expect((await getThreadsViaApi())[0]?.title).toBe('我的伴读主线');

    // New thread from the header and switching do not auto-jump the book.
    await click('[data-companion-new-thread]');
    await wait(
      `all('[data-companion-thread-select] option').length === 2 && one('[data-companion-thread-title]')?.innerText === '第一章 缓存一致性'`,
    );
    await run(`window.__companionJumps = []`);
    const viewportBefore = await run<string>(
      `return one('[data-fixture-viewport]').innerText`,
    );
    await selectThreadByTitle('我的伴读主线');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '我的伴读主线' && !!one('[data-companion-paused-banner]')`,
    );
    expect(
      await run<string>(
        `return one('[data-companion-paused-banner]').innerText`,
      ),
    ).toContain('此对话停在《第二章 记忆提取》第 7 页');
    expect(
      await run<string>(`return one('[data-fixture-viewport]').innerText`),
    ).toBe(viewportBefore);
    expect(await run<number>(`return window.__companionJumps.length`)).toBe(0);
    await click('[data-companion-jump-paused]');
    await wait(
      `window.__companionJumps.some((jump) => jump.page === 7) && one('[data-fixture-viewport]').innerText.includes('ch2 · P.7') && !one('[data-companion-paused-banner]')`,
    );

    // Delete uses the in-app confirmation dialog and removes only the companion thread.
    await click('[data-companion-delete-thread]');
    await wait(`!!one('[data-thread-delete-dialog]')`);
    expect(
      await run<string>(`return one('[data-thread-delete-dialog]').innerText`),
    ).toContain('不会删除已确认的回顾记录、复习进度或收获清单');
    await click('[data-confirm-delete-thread]');
    await wait(
      `!one('[data-thread-delete-dialog]') && all('[data-companion-thread-select] option').length === 1`,
    );
    expect((await getThreadsViaApi()).map((thread) => thread.title)).toEqual([
      '第一章 缓存一致性',
    ]);
    browser.assertZeroErrors('companion dialogue main loop');
  }, 90000);

  it('shows a non-blocking chapter sync banner without hijacking the cursor and switches chapters only on explicit action', async () => {
    await openStandalonePanel();
    await wait(`!!one('[data-companion-create-thread]')`);
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 缓存一致性'`,
    );
    const [initialThread] = await getThreadsViaApi();
    expect(initialThread).toBeDefined();
    await run(
      `window.__companionFixture.setViewport({ chapterId: ${JSON.stringify(CH2)}, page: 8 })`,
    );
    await wait(
      `!!one('[data-companion-sync-banner]') && one('[data-companion-sync-banner]').innerText.includes('你正在看《第二章 记忆提取》') && one('[data-companion-sync-banner]').innerText.includes('新开对话读第 2 章')`,
    );
    const unchanged = await getThreadViaApi(initialThread!.id);
    expect(unchanged.cursor.chapterId).toBe(CH1);
    expect(unchanged.messages).toHaveLength(1);
    await click('[data-companion-switch-here]');
    await wait(
      `!one('[data-companion-sync-banner]') && one('[data-companion-contradiction-map]') !== null`,
    );
    const switched = await getThreadViaApi(initialThread!.id);
    expect(switched.cursor.chapterId).toBe(CH2);
    expect(switched.messages).toHaveLength(2);
    expect(
      await run<string>(
        `return all('[data-companion-message-kind="opening"]').at(-1).innerText`,
      ),
    ).toContain('已把这条对话切到《第二章 记忆提取》');

    // Flip to another chapter and start a fresh thread for that chapter.
    await run(
      `window.__companionFixture.setViewport({ chapterId: ${JSON.stringify(CH1)}, page: 3 })`,
    );
    await wait(
      `!!one('[data-companion-sync-banner]') && one('[data-companion-sync-banner]').innerText.includes('你正在看《第一章 缓存一致性》')`,
    );
    await click('[data-companion-new-here]');
    await wait(
      `all('[data-companion-thread-select] option').length === 2 && one('[data-companion-thread-title]')?.innerText === '第一章 缓存一致性'`,
    );
    const threads = await getThreadsViaApi();
    expect(threads).toHaveLength(2);
    expect(threads.some((thread) => thread.cursor.chapterId === CH1)).toBe(
      true,
    );
    await run(`window.__companionJumps = []`);
    await selectThreadById(initialThread!.id);
    await wait(
      `!!one('[data-companion-paused-banner]') && one('[data-companion-paused-banner]').innerText.includes('此对话停在《第二章 记忆提取》第 7 页')`,
    );
    expect(
      await run<string>(`return one('[data-fixture-viewport]').innerText`),
    ).toBe('ch1 · P.3');
    expect(await run<number>(`return window.__companionJumps.length`)).toBe(0);
    browser.assertZeroErrors('companion sync banners');
  }, 60000);

  it('keeps the dialogue stream visible and interactive when the current page is outside any chapter', async () => {
    await openStandalonePanel();
    await wait(`!!one('[data-companion-create-thread]')`);
    await run(`window.__companionFixture.setChapterAvailable(false)`);
    await wait(`!!one('[data-companion-create-thread]')`);
    expect(await run<string>(`return document.body.innerText`)).not.toContain(
      '当前页面不在章节范围内',
    );
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 缓存一致性' && !!one('[data-companion-message-kind="opening"]')`,
    );
    expect(
      await run<boolean>(
        `return !one('[data-companion-mode-switch]') && !one('nav[aria-label="本章伴读阶段"]') && !document.body.innerText.includes('当前页面不在章节范围内')`,
      ),
    ).toBe(true);
    browser.assertZeroErrors('dialogue without chapter');
  }, 60000);

  it('keeps mainline controls live after stateless interjections during beat_reading and If-Then closing', async () => {
    await openStandalonePanel();
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 缓存一致性' && !!one('[data-companion-message-kind="opening"]')`,
    );
    await click('[data-companion-stance="A"]');
    await wait(`!!one('[data-companion-message-kind="prediction"]')`);
    await sendComposerText('我猜并发读会把旧值写回来');
    await wait(
      `!!one('[data-companion-message-kind="reading_task"] [data-companion-reading-bar]')`,
    );
    await sendComposerText('这里说的旁路缓存是什么意思？');
    await wait(`!!one('[data-companion-message-kind="interjection_a"]')`);
    expect(
      await run<boolean>(
        `return !!one('[data-companion-reading-bar] [data-companion-read-done]') && !one('[data-companion-read-done]').disabled`,
      ),
    ).toBe(true);
    await click('[data-companion-read-done]');
    await wait(
      `all('[data-companion-message-kind="debrief"]').length === 1 && one('[data-companion-progress]')?.innerText === '论点 1/2 · 第 2/2 段' && !!one('[data-companion-message-kind="prediction"]')`,
    );
    await sendComposerText('第二拍直觉');
    await wait(
      `all('[data-companion-message-kind="reading_task"]').length === 2 && !!one('[data-companion-read-done]')`,
    );
    await click('[data-companion-read-done]');
    await wait(
      `!!one('[data-companion-message-kind="challenge"]') && !!one('[data-companion-challenge="cluster"]')`,
    );
    await sendComposerText('先更新数据库再删除缓存，避免旧值回填');
    await wait(
      `!!one('[data-companion-confirm-card="pending"]') && !!one('[data-companion-confirm-primary]')`,
    );
    await click('[data-companion-confirm-primary]');
    await wait(
      `one('[data-companion-progress]')?.innerText === '论点 2/2 · 第 1/1 段' && !!one('[data-companion-message-kind="prediction"]')`,
    );
    await sendComposerText('先删缓存会被并发读回填旧值');
    await wait(`!!one('[data-companion-read-done]')`);
    await click('[data-companion-read-done]');
    await wait(
      `all('[data-companion-message-kind="challenge"]').length === 2 && !!one('[data-companion-continuation-bar]') === false && !!one('[data-companion-read-done]') === false`,
    );
    await sendComposerText('延迟双删兜底，先删缓存也要重试');
    await wait(
      `!!one('[data-companion-confirm-card="pending"]') && !!one('[data-companion-confirm-primary]')`,
    );
    await click('[data-companion-confirm-primary]');
    await wait(`!!one('[data-companion-if-then-skip]')`);
    await sendComposerText('这句怎么解释？');
    await wait(
      `all('[data-companion-message-kind="interjection_a"]').length >= 2`,
    );
    expect(
      await run<boolean>(
        `return !!one('[data-companion-if-then-skip]') && !one('[data-companion-if-then-skip]').disabled`,
      ),
    ).toBe(true);
    await click('[data-companion-if-then-skip]');
    await wait(
      `!!one('[data-companion-continuation-bar]') && !!one('[data-companion-continue-next]')`,
    );
    const threads = await getThreadsViaApi();
    expect(threads).toHaveLength(1);
    const detail = await getThreadViaApi(threads[0]!.id);
    expect(detail.cursor.phase).toBe('chapter_done');
    expect(
      detail.messages.filter((message) => message.kind === 'interjection_q'),
    ).toHaveLength(2);
    expect(
      detail.messages.some(
        (message) => message.structuredPayload?.takeaway !== undefined,
      ),
    ).toBe(false);
    browser.assertZeroErrors('mainline controls after interjections');
  }, 120000);
});
