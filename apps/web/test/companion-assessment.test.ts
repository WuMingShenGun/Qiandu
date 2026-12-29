import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  createServer as createHttpServer,
  type IncomingMessage,
} from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MODEL_API_ROUTES,
  createManualClock,
  type BookTakeawaysResponse,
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

function pageText(page: number) {
  return `第${page}页原文：旁路缓存的一致性依赖先更新数据库再删除缓存，否则并发读请求会把旧值回填进缓存并持续返回过期数据。`;
}

function anchor(page: number) {
  const quote = pageText(page);
  return {
    kind: 'quote' as const,
    physicalPage: page,
    printedPage: String(page),
    layerType: 'native' as const,
    startOffset: 0,
    endOffset: quote.length,
    quote,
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
  if (prompt.includes('# Companion grade v1')) {
    if (input.scenario === 'chapter_closing_if_then') {
      return JSON.stringify({
        feedback: '记下了你的行动触发器。',
        copyDetected: false,
        pointJudgments: [],
        extractedIfThen: {
          title: '缓存排查',
          body: '如果下次遇到缓存脏读，我就先检查写库和删除缓存的顺序。',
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
  const hintLevel = String(input.hintLevel ?? 'none');
  if (hintLevel !== 'none')
    return input.cursorPhase === 'chapter_closing'
      ? `提示（${hintLevel}）：回想本章的核心漏点。`
      : `提示（${hintLevel}）：想想并发读写交错的顺序。`;
  const challenge = input.challengeTarget as { label?: string } | null;
  const cluster = input.cluster as { claim?: string } | null;
  switch (input.cursorPhase) {
    case 'beat_predict':
      return `预测：${cluster?.claim ?? ''} 的困境是什么？`;
    case 'beat_debrief':
      return `对撞：${cluster?.claim ?? ''} 揭底。`;
    case 'cluster_challenge':
      return `过招：请用自己的话讲清 ${challenge?.label ?? cluster?.claim ?? ''}`;
    case 'chapter_closing':
      if (input.closingStage === 'rescue_recall')
        return '漏点回忆：本章还有没拿下的核心要点，试着说说。';
      if (input.closingStage === 'if_then')
        return '收束：把这一章用到你的日常场景里，如果遇到什么场景，你会怎么做？';
      return '收束：本章完成。';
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
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at,source_language,qa_language,cognitive_archetype,reading_goal,active_l2_denominator)
     VALUES (?,'hash','伴读评估界面书','book.pdf',1,'books/book.pdf','cognitive','undecided',1,12,'readable',?,?,'zh','zh','general','浏览器评估目标',10)`,
  ).run(BOOK_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES ('ch1',?,1,'第一章 旁路缓存',1,2,3,'2','3','outline',1,?,'content',1,2,3),
       ('ch2',?,2,'第二章 记忆提取',1,4,6,'4','6','outline',1,?,'content',1,4,6),
       ('ch3',?,3,'第三章 交叉练习',1,7,8,'7','8','outline',1,?,'content',1,7,8)`,
  ).run(BOOK_ID, NOW, BOOK_ID, NOW, BOOK_ID, NOW);
  const insertPage = db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES (?,?,'native',?,?,'[]',1,?,600,800,?)`,
  );
  for (let page = 1; page <= 12; page++)
    insertPage.run(
      BOOK_ID,
      page,
      String(page),
      pageText(page),
      pageText(page).length,
      NOW,
    );
  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,pre_reading_map_json,total_clusters,usable_clusters,total_objects,prepared_at,updated_at)
     VALUES ('ch1',?,'ready','full',NULL,1,1,2,?,?),
       ('ch2',?,'ready','full',NULL,2,2,3,?,?),
       ('ch3',?,'ready','full',NULL,1,1,1,?,?)`,
  ).run(BOOK_ID, NOW, NOW, BOOK_ID, NOW, NOW, BOOK_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES ('u1',?,'ch1',0,?,?,2,3,10,?),
       ('u2',?,'ch2',0,?,?,4,5,10,?),
       ('u3',?,'ch2',1,?,?,6,6,10,?),
       ('u4',?,'ch3',0,?,?,7,8,10,?)`,
  ).run(
    BOOK_ID,
    JSON.stringify(anchor(2)),
    JSON.stringify(anchor(3)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(4)),
    JSON.stringify(anchor(5)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(6)),
    JSON.stringify(anchor(6)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(7)),
    JSON.stringify(anchor(8)),
    NOW,
  );
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES ('c1',?,'ch1',0,'旁路缓存先更新数据库再删缓存',?,?,?, '[]',5,0,0,?,?),
       ('c2a',?,'ch2',0,'主动回忆比重读更牢固',?,?,?, '[]',5,0,0,?,?),
       ('c2b',?,'ch2',1,'间隔提取延长保持',?,?,?, '[]',4,0,0,?,?),
       ('c3',?,'ch3',0,'交叉练习提升迁移',?,?,?, '[]',4,0,0,?,?)`,
  ).run(
    BOOK_ID,
    JSON.stringify([anchor(2)]),
    JSON.stringify(['u1']),
    JSON.stringify(['o1', 'o2']),
    NOW,
    NOW,
    BOOK_ID,
    JSON.stringify([anchor(4)]),
    JSON.stringify(['u2']),
    JSON.stringify(['o3', 'o4']),
    NOW,
    NOW,
    BOOK_ID,
    JSON.stringify([anchor(6)]),
    JSON.stringify(['u3']),
    JSON.stringify(['o5']),
    NOW,
    NOW,
    BOOK_ID,
    JSON.stringify([anchor(7)]),
    JSON.stringify(['u4']),
    JSON.stringify(['o6']),
    NOW,
    NOW,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?,?,?,?,'claim',?,?,'candidate',?,0,1,?,?)`,
  );
  const objects: Array<[string, string, number, string, number, number]> = [
    ['o1', 'ch1', 0, '旁路缓存先更新数据库再删缓存', 5, 2],
    ['o2', 'ch1', 1, '删除缓存失败时需要重试', 4, 3],
    ['o3', 'ch2', 0, '主动回忆比重读更牢固', 5, 4],
    ['o4', 'ch2', 1, '间隔提取延长保持', 4, 5],
    ['o5', 'ch2', 2, '合上书复述检验理解', 4, 6],
    ['o6', 'ch3', 0, '交叉练习提升迁移', 4, 7],
  ];
  for (const [id, chapterId, seq, statement, importance, page] of objects)
    insertObject.run(
      id,
      BOOK_ID,
      chapterId,
      seq,
      statement,
      JSON.stringify([anchor(page)]),
      importance,
      NOW,
      NOW,
    );
}

describe.skipIf(!hasBrowser())(
  'companion assessment inline card browser UI',
  () => {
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
    const fixtureUrl = () =>
      `${vite.resolvedUrls!.local[0]!}companion-assessment-fixture?bookId=${BOOK_ID}`;
    const reachClusterChallenge = async () => {
      await click('[data-companion-create-thread]');
      await wait(
        `one('[data-companion-thread-title]')?.innerText === '第一章 旁路缓存' && !!one('[data-companion-message-kind="opening"]')`,
      );
      await click('[data-companion-stance="A"]');
      await wait(`!!one('[data-companion-message-kind="prediction"]')`);
      await sendComposerText('我猜并发读会回填旧值');
      await wait(`!!one('[data-companion-read-done]')`);
      await click('[data-companion-read-done]');
      await wait(
        `!!one('[data-companion-message-kind="challenge"]') && !!one('[data-companion-hint-bar]')`,
      );
    };

    beforeAll(async () => {
      dataDir = mkdtempSync(resolve(tmpdir(), 'companion-assess-ui-'));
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
              choices: [
                { delta: { content: content.slice(index, index + 16) } },
              ],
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
      await new Promise<void>((ready) =>
        upstream.listen(0, '127.0.0.1', ready),
      );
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
            name: 'companion-assessment-fixture',
            configureServer(instance) {
              instance.middlewares.use(
                '/companion-assessment-fixture',
                (_request, response) => {
                  response.setHeader(
                    'content-type',
                    'text/html; charset=utf-8',
                  );
                  void instance
                    .transformIndexHtml(
                      '/companion-assessment-fixture',
                      '<!doctype html><html lang="zh-CN"><body><div id="root"></div><script type="module" src="/test/companion-assessment-fixture.tsx"></script></body></html>',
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

    beforeEach(async () => {
      seedBook(server.getDatabase()!.db);
      await browser.navigate(fixtureUrl());
      await wait(`!!one('[data-companion-create-thread]')`, 30000);
    }, 30000);

    it('shows a collapsed single-row confirm card, restores drafts after reload, applies D45 adjustments without reordering, and confirms in one click', async () => {
      await reachClusterChallenge();
      await sendComposerText(
        '先更新数据库再删除缓存，失败就重试，避免旧值回填。',
      );
      await wait(
        `!!one('[data-companion-confirm-card="pending"]') && !!one('[data-companion-confirm-primary]')`,
      );
      expect(
        await run<boolean>(`return !!one('[data-companion-confirm-point]')`),
      ).toBe(false);
      expect(
        await run<string>(
          `return one('[data-companion-confirm-card]').innerText`,
        ),
      ).toContain('命中 2 · 部分 0 · 未命中 0');
      expect(
        await run<string>(
          `return one('[data-companion-confirm-toggle]').innerText`,
        ),
      ).toBe('微调');

      // Reload the page: the pending draft and confirm card recover from the server.
      await browser.navigate(fixtureUrl());
      await wait(
        `!!one('[data-companion-confirm-card="pending"]') && !!one('[data-companion-confirm-primary]')`,
        30000,
      );
      expect(
        await run<boolean>(`return !!one('[data-companion-confirm-point]')`),
      ).toBe(false);
      expect(
        await run<string>(
          `return one('[data-companion-confirm-card]').innerText`,
        ),
      ).toContain('命中 2');

      await click('[data-companion-confirm-toggle]');
      await wait(`all('[data-companion-confirm-point]').length === 2`);
      expect(
        await run<string[]>(
          `return all('[data-companion-confirm-point]').map((el) => el.getAttribute('data-companion-confirm-point'))`,
        ),
      ).toEqual(['o1', 'o2']);
      expect(
        await run<string>(
          `return one('[data-companion-confirm-preview="o2"]').innerText`,
        ),
      ).toContain('良好');
      await click('[data-companion-confirm-downgrade-all]');
      await wait(
        `one('[data-companion-confirm-preview="o1"]').innerText.includes('吃力') && one('[data-companion-confirm-preview="o2"]').innerText.includes('吃力')`,
      );
      expect(
        await run<string[]>(
          `return all('[data-companion-confirm-point]').map((el) => el.getAttribute('data-companion-confirm-point'))`,
        ),
      ).toEqual(['o1', 'o2']);
      await run(
        `one('[data-companion-confirm-point="o1"] [data-companion-adjust="accept"]').click()`,
      );
      await wait(
        `one('[data-companion-confirm-preview="o1"]').innerText.includes('良好')`,
      );
      await run(
        `one('[data-companion-confirm-point="o1"] [data-companion-adjust="disable"]').click()`,
      );
      await wait(
        `one('[data-companion-confirm-preview="o1"]').innerText.includes('不计入回顾')`,
      );
      await run(
        `one('[data-companion-confirm-point="o2"] [data-companion-adjust="downgrade_one"]').click()`,
      );
      await wait(
        `one('[data-companion-confirm-preview="o2"]').innerText.includes('吃力')`,
      );
      expect(
        await run<string[]>(
          `return all('[data-companion-confirm-point]').map((el) => el.getAttribute('data-companion-confirm-point'))`,
        ),
      ).toEqual(['o1', 'o2']);
      expect(
        await run<string>(
          `return one('[data-companion-confirm-card]').innerText`,
        ),
      ).not.toMatch(/Easy|上调/);

      await click('[data-companion-confirm-primary]');
      await wait(
        `!!one('[data-companion-confirm-card="confirmed"]') && !!one('[data-companion-if-then-skip]')`,
      );
      const confirmedText = await run<string>(
        `return one('[data-companion-confirm-card="confirmed"]').innerText`,
      );
      expect(confirmedText).toContain('已确认并收录');
      expect(confirmedText).toContain('已收录 1 条回顾');

      const db = server.getDatabase()!.db;
      const logs = db
        .prepare(
          'SELECT ri.knowledge_object_id AS objectId, rl.rating AS rating, rl.rating_source AS source FROM review_logs rl JOIN review_items ri ON ri.id = rl.review_item_id WHERE rl.book_id = ?',
        )
        .all(BOOK_ID) as Array<{
        objectId: string;
        rating: string;
        source: string;
      }>;
      expect(logs).toEqual([
        { objectId: 'o2', rating: 'hard', source: 'user_downgraded' },
      ]);
      expect(
        db
          .prepare(
            'SELECT status FROM knowledge_objects WHERE id=? AND book_id=?',
          )
          .get('o1', BOOK_ID),
      ).toEqual({ status: 'disabled' });
      browser.assertZeroErrors('companion inline confirm card');
    }, 90000);

    it('steps through four hint tiers from the hint button and completes rescue skip plus If-Then takeaway', async () => {
      await reachClusterChallenge();
      expect(
        await run<string>(`return one('[data-companion-hint-bar]').innerText`),
      ).toContain('当前提示 0/4');
      for (const [index, level] of [
        'direction',
        'keywords',
        'half_answer',
        'full_answer',
      ].entries()) {
        await click('[data-companion-hint-request]');
        await wait(
          `all('[data-companion-hint-message]').length === ${index + 1} && !!one('[data-companion-hint-message="${level}"]')`,
        );
        if (index < 3) {
          expect(
            await run<string>(
              `return one('[data-companion-hint-progress]').innerText`,
            ),
          ).toBe(`当前提示 ${index + 1}/4`);
        }
      }
      await wait(
        `!!one('[data-companion-challenge="rescue"]') && !!one('[data-companion-rescue-skip]')`,
      );
      const hintBubble = await run<string>(
        `return all('[data-companion-hint-message]').at(-1).closest('[data-message-role="assistant"]').innerText`,
      );
      expect(hintBubble).toContain('旁路缓存的一致性');
      expect(hintBubble).toContain('第 2 页');
      expect(
        await run<boolean>(`return !!one('[data-companion-confirm-card]')`),
      ).toBe(false);
      const db = server.getDatabase()!.db;
      expect(
        Number(
          (
            db
              .prepare('SELECT count(*) AS n FROM review_logs WHERE book_id=?')
              .get(BOOK_ID) as { n: number }
          ).n,
        ),
      ).toBe(0);

      await click('[data-companion-rescue-skip]');
      await wait(`!!one('[data-companion-if-then-skip]')`);
      await sendComposerText(
        '如果下次遇到缓存脏读，我就先检查写库和删除缓存的顺序。',
      );
      await wait(
        `!!one('[data-companion-takeaway]') && !!one('[data-companion-continuation-bar]')`,
      );
      expect(
        await run<string>(`return one('[data-companion-takeaway]').innerText`),
      ).toContain('缓存排查');
      expect(
        await run<string>(
          `return one('[data-companion-continuation-bar]').innerText`,
        ),
      ).toContain('在这条对话里继续下一章');
      expect(
        Number(
          (
            db
              .prepare('SELECT count(*) AS n FROM review_logs WHERE book_id=?')
              .get(BOOK_ID) as { n: number }
          ).n,
        ),
      ).toBe(0);
      const takeaways = (await (
        await fetch(`${apiUrl}/v1/books/${BOOK_ID}/takeaways`)
      ).json()) as BookTakeawaysResponse;
      expect(takeaways.items).toHaveLength(1);
      expect(takeaways.items[0]).toMatchObject({
        kind: 'if_then',
        title: '缓存排查',
      });
      browser.assertZeroErrors('companion hints and if-then closing');
    }, 90000);
  },
);
