import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  createServer as createHttpServer,
  type IncomingMessage,
} from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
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

const NOW = '2026-12-29T12:00:00.000Z';
const BOOK_ID = 'book-ui';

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

function stubText(input: Record<string, unknown>) {
  const cluster = input.cluster as { claim?: string } | null;
  const beat = input.beat as { beatIndex?: number; beatTotal?: number } | null;
  const challenge = input.challengeTarget as { label?: string } | null;
  switch (input.cursorPhase) {
    case 'jump_in_intro':
      return '空降定位：这里是当前论点切入的一小段核心张力。先看这一小段，再一起拆开关键转折。';
    case 'beat_predict':
      return `预测：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段的困境是什么？`;
    case 'beat_debrief':
      return `对撞揭底：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段。`;
    case 'cluster_challenge':
      return `请用自己的话讲清：${challenge?.label ?? cluster?.claim ?? ''}`;
    case 'chapter_closing':
      return '本章收束：可以继续下一章，或新开一条对话。';
    default:
      return `回复：${String(input.cursorPhase)}`;
  }
}

function seedBook(db: DatabaseSync) {
  db.prepare('DELETE FROM companion_threads WHERE book_id=?').run(BOOK_ID);
  db.prepare('DELETE FROM books WHERE id=?').run(BOOK_ID);
  db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at,source_language,qa_language,cognitive_archetype,reading_goal)
     VALUES (?,'hash','伴读进阶书','book.pdf',1,'books/book.pdf','cognitive','undecided',1,13,'readable',?,?,'zh','zh','system_tech','把主动回忆用到日常学习')`,
  ).run(BOOK_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES ('front',? ,0,'扉页',1,1,1,'1','1','outline',1,?,'front_matter',0,NULL,NULL),
       ('ch1',?,1,'第一章 基础',1,2,4,'2','4','outline',1,?,'content',1,2,4),
       ('ch2',?,2,'第二章 进阶',1,7,11,'7','11','outline',1,?,'content',1,7,11),
       ('ch3',?,3,'第三章 未备课',1,12,12,'12','12','outline',1,?,'content',1,12,12),
       ('ch4',?,4,'第四章 需识别',1,13,13,'13','13','outline',1,?,'content',1,13,13)`,
  ).run(BOOK_ID, NOW, BOOK_ID, NOW, BOOK_ID, NOW, BOOK_ID, NOW, BOOK_ID, NOW);
  const insertPage = db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES (?,?,'native',?,?,'[]',1,?,600,800,?)`,
  );
  for (let page = 1; page <= 13; page++)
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
     VALUES ('ch1',?,'ready','full',NULL,1,1,3,?,?),
       ('ch2',?,'ready','full',NULL,2,2,3,?,?),
       ('ch4',?,'needs_ocr','full',NULL,0,0,0,NULL,?)`,
  ).run(BOOK_ID, NOW, NOW, BOOK_ID, NOW, NOW, BOOK_ID, NOW);
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES ('u1',?,'ch1',0,?,?,2,3,10,?),
       ('u2',?,'ch1',1,?,?,4,4,10,?),
       ('v1',?,'ch2',0,?,?,7,8,10,?),
       ('v2',?,'ch2',1,?,?,9,10,10,?),
       ('v3',?,'ch2',2,?,?,11,11,10,?)`,
  ).run(
    BOOK_ID,
    JSON.stringify(anchor(2)),
    JSON.stringify(anchor(3)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(4)),
    JSON.stringify(anchor(4)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(7)),
    JSON.stringify(anchor(8)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(9)),
    JSON.stringify(anchor(10)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(11)),
    JSON.stringify(anchor(11)),
    NOW,
  );
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES ('c1',?,'ch1',0,'基础论点甲',?,?,?, '[]',4,0,0,?,?),
       ('c2a',?,'ch2',0,'进阶论点甲',?,?,?, '[]',4,0,0,?,?),
       ('c2b',?,'ch2',1,'进阶论点乙',?,?,?, '[]',4,0,0,?,?)`,
  ).run(
    BOOK_ID,
    JSON.stringify([anchor(2)]),
    JSON.stringify(['u1', 'u2']),
    JSON.stringify(['o1', 'o2', 'o3']),
    NOW,
    NOW,
    BOOK_ID,
    JSON.stringify([anchor(7)]),
    JSON.stringify(['v1']),
    JSON.stringify(['o4']),
    NOW,
    NOW,
    BOOK_ID,
    JSON.stringify([anchor(10)]),
    JSON.stringify(['v2', 'v3']),
    JSON.stringify(['o5', 'o6']),
    NOW,
    NOW,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?, ?, ?, ?, 'claim', ?, ?, ?, ?, 0, 1, ?, ?)`,
  );
  insertObject.run(
    'o1',
    BOOK_ID,
    'ch1',
    0,
    '基础知识点一',
    JSON.stringify([anchor(2)]),
    'candidate',
    5,
    NOW,
    NOW,
  );
  insertObject.run(
    'o2',
    BOOK_ID,
    'ch1',
    1,
    '基础知识点二',
    JSON.stringify([anchor(4)]),
    'scheduled',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o3',
    BOOK_ID,
    'ch1',
    2,
    '基础知识点三',
    JSON.stringify([anchor(4)]),
    'scheduled',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o4',
    BOOK_ID,
    'ch2',
    0,
    '进阶知识点甲',
    JSON.stringify([anchor(7)]),
    'candidate',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o5',
    BOOK_ID,
    'ch2',
    1,
    '进阶知识点乙',
    JSON.stringify([anchor(10)]),
    'candidate',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o6',
    BOOK_ID,
    'ch2',
    2,
    '进阶知识点丙',
    JSON.stringify([anchor(10)]),
    'scheduled',
    4,
    NOW,
    NOW,
  );
  db.prepare(
    `INSERT INTO knowledge_edges (id,book_id,layer,source_id,target_id,edge_type,evidence_anchor_json,created_at)
     VALUES ('e1',?,'l2','o1','o5','dependency',?,?),
       ('e2',?,'l2','o2','o6','support',?,?),
       ('e3',?,'l2','o3','o5','contrast',?,?),
       ('e4',?,'l1','c1','c2b','premise_conclusion',?,?)`,
  ).run(
    BOOK_ID,
    JSON.stringify(anchor(2)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(4)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(4)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(2)),
    NOW,
  );
  db.prepare(
    `INSERT INTO review_items (id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,state_version,created_at,updated_at)
     VALUES ('ri-o2',?,'o2',?,'2027-06-01T00:00:00.000Z','hit','good',1,?,?),
       ('ri-o3',?,'o3',?,'2025-12-29T00:00:00.000Z','missed','again',1,?,?)`,
  ).run(
    BOOK_ID,
    JSON.stringify({
      stability: 1000,
      difficulty: 5,
      elapsedDays: 0,
      scheduledDays: 365,
      reps: 2,
      lapses: 0,
      state: 2,
      lastReview: NOW,
      due: '2027-06-01T00:00:00.000Z',
    }),
    NOW,
    NOW,
    BOOK_ID,
    JSON.stringify({
      stability: 1,
      difficulty: 7,
      elapsedDays: 365,
      scheduledDays: 1,
      reps: 2,
      lapses: 1,
      state: 2,
      lastReview: '2025-01-01T00:00:00.000Z',
      due: '2025-12-29T00:00:00.000Z',
    }),
    NOW,
    NOW,
  );
}

describe.skipIf(!hasBrowser())('companion jump-in browser UI', () => {
  let dataDir: string;
  let server: QianduServer;
  let apiUrl: string;
  let vite: ViteDevServer;
  let browser: CdpBrowser;
  let upstream: ReturnType<typeof createHttpServer>;
  let hits: Array<{
    readonly prompt: string;
    readonly input: Record<string, unknown>;
  }>;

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
    dataDir = mkdtempSync(resolve(tmpdir(), 'companion-jump-ui-'));
    server = createQianduServer({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      webDistDir: resolve(dataDir, 'web'),
      authMode: 'none',
      clock: createManualClock(NOW),
      appVersion: 'test',
      purgeSweepIntervalMs: 0,
      acp: { idleSweepIntervalMs: 0 },
      gateway: { maxRetries: 0 },
    });
    const started = await server.start();
    apiUrl = started.url;
    hits = [];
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
      hits.push({ prompt, input });
      const content = stubText(input);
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
          name: 'companion-jump-in-fixture',
          configureServer(instance) {
            instance.middlewares.use(
              '/companion-jump-in-fixture',
              (_request, response) => {
                response.setHeader('content-type', 'text/html; charset=utf-8');
                void instance
                  .transformIndexHtml(
                    '/companion-jump-in-fixture',
                    '<!doctype html><html lang="zh-CN"><body><div id="root"></div><script type="module" src="/test/companion-jump-in-fixture.tsx"></script></body></html>',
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
    hits.length = 0;
    seedBook(server.getDatabase()!.db);
    const base = vite.resolvedUrls!.local[0]!;
    await browser.navigate(
      `${base}companion-jump-in-fixture?bookId=${BOOK_ID}`,
    );
    await wait(`!!one('[data-companion-create-at-page]')`, 30000);
  }, 30000);

  it('creates a jump-in thread from the current page, renders three-state prerequisites and JumpCards, and jumps only when the reader clicks', async () => {
    const eventsBefore = Number(
      (
        server
          .getDatabase()!
          .db.prepare('SELECT count(*) AS n FROM learning_events')
          .get() as { n: number }
      ).n,
    );
    await run(
      `window.__companionJumpFixture.setViewport({ chapterId: 'ch2', page: 10 })`,
    );
    await wait(`one('[data-fixture-viewport]').innerText === 'ch2 · P.10'`);
    await click('[data-companion-create-at-page]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第二章 进阶' && !!one('[data-companion-message-kind="jump_in"]')`,
    );
    await wait(
      `one('[data-companion-message-kind="jump_in"]').innerText.includes('这里是《第二章 进阶》第 10 页') && !!one('[data-companion-prerequisites]') && !!one('[data-companion-message-kind="jump_in"] a[href*="page=2"]')`,
    );
    expect(
      await run<string>(
        `return one('[data-companion-message-kind="jump_in"]').innerText`,
      ),
    ).toContain('第二章 进阶');
    expect(
      await run<boolean>(
        `return !!one('[data-companion-prerequisite-state="unlearned"]') && !!one('[data-companion-prerequisite-state="weak_or_fading"]') && !!one('[data-companion-prerequisite-state="mastered"]')`,
      ),
    ).toBe(true);
    expect(
      await run<string>(
        `return one('[data-companion-prerequisites]').innerText`,
      ),
    ).toContain('基础知识点一');
    const cardText = await run<string>(
      `return one('[data-companion-message-kind="jump_in"] a[href*="page=2"]').innerText`,
    );
    expect(cardText).toContain('[B1]');
    expect(cardText).toContain('伴读进阶书');
    expect(
      await run<string>(`return one('[data-companion-progress]').innerText`),
    ).toBe('论点 2/2 · 第 1/2 段');
    expect(
      await run<boolean>(`return !!one('[data-companion-jump-begin]')`),
    ).toBe(true);
    expect(
      await run<number>(`return window.__companionJumpInJumps.length`),
    ).toBe(0);
    expect(
      await run<string>(`return one('[data-fixture-viewport]').innerText`),
    ).toBe('ch2 · P.10');

    // Clicking the JumpCard is the only action that moves the reading viewport.
    await run(
      `one('[data-companion-message-kind="jump_in"] a[href*="page=2"]').click()`,
    );
    await wait(
      `window.__companionJumpInJumps.some((jump) => jump.anchorPage === 2 && jump.startOffset !== undefined && jump.endOffset !== undefined && jump.layerType === 'native') && one('[data-fixture-viewport]').innerText === 'ch1 · P.2'`,
    );

    // Continuing into the first beat injects prerequisites into the coach prompt.
    await click('[data-companion-jump-begin]');
    await wait(
      `all('[data-companion-message-kind="prediction"]').length === 1`,
    );
    expect(
      await run<number>(`return window.__companionJumpInJumps.length`),
    ).toBe(1);
    expect(
      await run<boolean>(
        `return !!one('[data-companion-message-kind="prediction"] [data-companion-prerequisites]') && !!one('[data-companion-message-kind="prediction"] a[href*="page=2"]')`,
      ),
    ).toBe(true);
    expect(
      await run<string>(`return one('[data-fixture-viewport]').innerText`),
    ).toBe('ch1 · P.2');
    const predictHit = hits.at(-1);
    expect(predictHit?.input.cursorPhase).toBe('beat_predict');
    expect(
      (
        predictHit?.input.prerequisites as Array<{
          readonly id: string;
          readonly state: string;
        }>
      ).map((item) => [item.id, item.state]),
    ).toEqual([
      ['o1', 'unlearned'],
      ['c1', 'weak_or_fading'],
      ['o2', 'mastered'],
      ['o3', 'weak_or_fading'],
    ]);
    const threads = await getThreadsViaApi();
    expect(threads).toHaveLength(1);
    const detail = await getThreadViaApi(threads[0]!.id);
    expect(detail.messages.map((message) => message.kind)).toEqual([
      'jump_in',
      'coach_turn',
      'prediction',
    ]);
    expect(
      detail.messages.some(
        (message) => message.structuredPayload?.action === 'skip',
      ),
    ).toBe(false);
    const eventsAfter = Number(
      (
        server
          .getDatabase()!
          .db.prepare('SELECT count(*) AS n FROM learning_events')
          .get() as { n: number }
      ).n,
    );
    expect(eventsAfter).toBe(eventsBefore);
    browser.assertZeroErrors('companion jump in from current page');
  }, 90000);

  it('supports the header jump button and natural-language jump request without auto-flipping the reader on AI replies', async () => {
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 基础' && !!one('[data-companion-message-kind="opening"]')`,
    );
    const [firstThread] = await getThreadsViaApi();
    await run(
      `window.__companionJumpFixture.setViewport({ chapterId: 'ch2', page: 10 })`,
    );
    await wait(`!!one('[data-companion-sync-banner]')`);
    const unchanged = await getThreadViaApi(firstThread!.id);
    expect(unchanged.cursor.chapterId).toBe('ch1');
    expect(
      await run<number>(`return window.__companionJumpInJumps.length`),
    ).toBe(0);

    await click('[data-companion-jump-current-page]');
    await wait(
      `all('[data-companion-message-kind="jump_in"]').length === 1 && all('[data-companion-message-kind="prediction"]').length === 1 && !!one('[data-companion-message-kind="jump_in"] [data-companion-prerequisites]') && !!one('[data-companion-message-kind="jump_in"] a[href*="page=2"]')`,
    );
    expect(
      await run<string>(`return one('[data-companion-progress]').innerText`),
    ).toBe('论点 2/2 · 第 1/2 段');
    expect(
      await run<number>(`return window.__companionJumpInJumps.length`),
    ).toBe(0);
    expect(
      await run<string>(`return one('[data-fixture-viewport]').innerText`),
    ).toBe('ch2 · P.10');
    const jumpHit = hits.find(
      (hit) => hit.input.cursorPhase === 'jump_in_intro',
    );
    expect(jumpHit?.input.jumpIn).toMatchObject({
      physicalPage: 10,
      clusterId: 'c2b',
      clusterIndex: 2,
      beatIndex: 1,
    });
    expect(
      (
        jumpHit?.input.prerequisites as Array<{
          readonly id: string;
          readonly state: string;
        }>
      ).map((item) => [item.id, item.state]),
    ).toEqual([
      ['o1', 'unlearned'],
      ['c1', 'weak_or_fading'],
      ['o2', 'mastered'],
      ['o3', 'weak_or_fading'],
    ]);

    await run(
      `one('[data-companion-message-kind="jump_in"] a[href*="page=2"]').click()`,
    );
    await wait(
      `window.__companionJumpInJumps.some((jump) => jump.anchorPage === 2 && jump.startOffset !== undefined && jump.endOffset !== undefined && jump.layerType === 'native') && one('[data-fixture-viewport]').innerText === 'ch1 · P.2'`,
    );

    await run(`window.__companionJumpInJumps = []`);
    await run(
      `window.__companionJumpFixture.setViewport({ chapterId: 'ch2', page: 10 })`,
    );
    await wait(`one('[data-fixture-viewport]').innerText === 'ch2 · P.10'`);
    await sendComposerText('我想从当前这页开始读');
    await wait(
      `all('[data-companion-message-kind="jump_in"]').length === 2 && all('[data-companion-message-kind="prediction"]').length === 2 && all('[data-companion-message-kind="jump_in"]').at(-1).innerText.includes('空降定位')`,
    );
    expect(
      await run<number>(`return window.__companionJumpInJumps.length`),
    ).toBe(0);
    expect(
      await run<string>(`return one('[data-fixture-viewport]').innerText`),
    ).toBe('ch2 · P.10');
    const naturalHit = [...hits]
      .reverse()
      .find((hit) => hit.input.cursorPhase === 'jump_in_intro');
    expect(naturalHit?.input.readerMessage).toBe('我想从当前这页开始读');
    expect(naturalHit?.input.jumpIn).toMatchObject({
      physicalPage: 10,
      clusterId: 'c2b',
      clusterIndex: 2,
      beatIndex: 1,
    });
    expect(
      (naturalHit?.input.prerequisites as unknown[] | undefined)?.length,
    ).toBe(4);
    browser.assertZeroErrors('companion header and natural-language jump');
  }, 90000);

  it('shows honest guidance with a suggested prepared-page jump button when jumping onto off-body pages', async () => {
    await run(
      `window.__companionJumpFixture.setViewport({ chapterId: 'front', page: 1 })`,
    );
    await wait(`one('[data-fixture-viewport]').innerText === 'front · P.1'`);
    await click('[data-companion-create-at-page]');
    await wait(
      `!!one('[data-companion-honest-notice]') && !!one('[data-companion-suggested-jump]')`,
    );
    const notice = await run<string>(
      `return one('[data-companion-honest-notice]').innerText`,
    );
    expect(notice).toContain('前置辅文');
    expect(notice).toContain('不在正文伴读范围');
    expect(
      await run<string>(
        `return one('[data-companion-suggested-jump]').innerText`,
      ),
    ).toContain('第一章 基础');
    expect(
      await run<string>(
        `return one('[data-companion-suggested-jump]').innerText`,
      ),
    ).toContain('第 2 页');
    expect(
      await run<number>(`return window.__companionJumpInJumps.length`),
    ).toBe(0);
    expect(
      await run<string>(`return one('[data-fixture-viewport]').innerText`),
    ).toBe('front · P.1');
    await click('[data-companion-suggested-jump]');
    await wait(
      `window.__companionJumpInJumps.some((jump) => jump.page === 2) && one('[data-fixture-viewport]').innerText === 'ch1 · P.2'`,
    );
    const threads = await getThreadsViaApi();
    const detail = await getThreadViaApi(threads[0]!.id);
    expect(detail.cursor.phase).toBe('chapter_done');
    expect(detail.messages[0]!.structuredPayload?.honestNotice).toContain(
      '前置辅文',
    );
    expect(detail.messages[0]!.structuredPayload?.redirect).toMatchObject({
      chapterId: 'ch1',
      physicalPage: 2,
      action: 'jump',
    });
    browser.assertZeroErrors('companion honest guidance');
  }, 90000);
});
