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

function pageText(page: number) {
  return page === 2 || page === 3
    ? `第${page}页原文：旁路缓存的一致性依赖先更新数据库再删除缓存，延迟双删可以兜底防止旧值回填。`
    : `第${page}页原文：这一段只记录阅读进度与普通说明文字，不涉及其他主题。`;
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
  if (prompt.includes('# Companion interjection v1')) {
    const evidenceText = String(input.evidenceText ?? '');
    if (input.readerNote && evidenceText.includes('[N1]'))
      return '这条批注的疑问可以结合原文来看 [N1]。答完这句，我们回到刚才暂停的主线继续。';
    if (evidenceText.includes('[B1]'))
      return '延迟双删是在删除缓存后再延迟删一次兜底 [B1]。答完这句，我们回到刚才暂停的主线继续。';
    return '本轮材料没有直接涉及这一点。答完这句，我们回到刚才暂停的主线继续。';
  }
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
      if (input.closingStage === 'if_then')
        return '收束：把这一章用到你的日常场景里。';
      return '收束：本章完成。';
    default:
      return `回复：${String(input.cursorPhase)}`;
  }
}

function seedBook(
  db: NonNullable<ReturnType<QianduServer['getDatabase']>>['db'],
) {
  db.prepare('DELETE FROM books WHERE id=?').run(BOOK_ID);
  db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at,source_language,qa_language,cognitive_archetype,reading_goal,active_l2_denominator)
     VALUES (?,'hash','伴读协作界面书','book.pdf',1,'books/book.pdf','cognitive','undecided',1,6,'readable',?,?,'zh','zh','system_tech','浏览器协作测试目标',10)`,
  ).run(BOOK_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES ('ch1',?,1,'第一章 旁路缓存',1,2,3,'2','3','outline',1,?,'content',1,2,3)`,
  ).run(BOOK_ID, NOW);
  const insertPage = db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES (?,?,'native',?,?,'[]',1,?,600,800,?)`,
  );
  for (let page = 1; page <= 6; page++)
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
     VALUES ('ch1',?,'ready','full',NULL,2,2,5,?,?)`,
  ).run(BOOK_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES ('u1',?,'ch1',0,?,?,2,2,10,?),
       ('u2',?,'ch1',1,?,?,3,3,10,?)`,
  ).run(
    BOOK_ID,
    JSON.stringify(anchor(2)),
    JSON.stringify(anchor(2)),
    NOW,
    BOOK_ID,
    JSON.stringify(anchor(3)),
    JSON.stringify(anchor(3)),
    NOW,
  );
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES ('c_late',?,'ch1',0,'先删缓存存在并发旧值回填',?,?,?, '[]',4,0,0,?,?),
       ('c_early',?,'ch1',5,'旁路缓存先更新数据库再删缓存',?,?,?, '[]',5,0,0,?,?)`,
  ).run(
    BOOK_ID,
    JSON.stringify([anchor(3)]),
    JSON.stringify(['u2']),
    JSON.stringify(['o3', 'o4']),
    NOW,
    NOW,
    BOOK_ID,
    JSON.stringify([anchor(2)]),
    JSON.stringify(['u1']),
    JSON.stringify(['o1', 'o2']),
    NOW,
    NOW,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?,?,'ch1',?,'claim',?,?,?,?,0,1,?,?)`,
  );
  insertObject.run(
    'o1',
    BOOK_ID,
    0,
    '先更新数据库',
    JSON.stringify([anchor(2)]),
    'candidate',
    5,
    NOW,
    NOW,
  );
  insertObject.run(
    'o2',
    BOOK_ID,
    1,
    '再删除缓存',
    JSON.stringify([anchor(3)]),
    'candidate',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o3',
    BOOK_ID,
    2,
    '延迟双删兜底',
    JSON.stringify([anchor(3)]),
    'scheduled',
    4,
    NOW,
    NOW,
  );
  insertObject.run(
    'o4',
    BOOK_ID,
    3,
    '删除失败重试',
    JSON.stringify([anchor(3)]),
    'candidate',
    3,
    NOW,
    NOW,
  );
  insertObject.run(
    'o_iso',
    BOOK_ID,
    4,
    '并发读回填旧值',
    JSON.stringify([anchor(3)]),
    'scheduled',
    3,
    NOW,
    NOW,
  );
  const insertReview = db.prepare(
    `INSERT INTO review_items (id,book_id,knowledge_object_id,fsrs_state_json,due_at,last_verdict,last_rating,state_version,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,1,?,?)`,
  );
  insertReview.run(
    'ri-o3',
    BOOK_ID,
    'o3',
    JSON.stringify({
      stability: 10,
      difficulty: 5,
      elapsedDays: 0,
      scheduledDays: 10,
      reps: 1,
      lapses: 0,
      state: 2,
      lastReview: '2026-12-29T12:00:00.000Z',
      due: '2027-01-08T00:00:00.000Z',
    }),
    '2027-01-08T00:00:00.000Z',
    'hit',
    'good',
    NOW,
    NOW,
  );
  insertReview.run(
    'ri-iso',
    BOOK_ID,
    'o_iso',
    JSON.stringify({
      stability: 2,
      difficulty: 6,
      elapsedDays: 0,
      scheduledDays: 2,
      reps: 1,
      lapses: 0,
      state: 2,
      lastReview: '2026-12-29T12:00:00.000Z',
      due: '2027-01-05T00:00:00.000Z',
    }),
    '2027-01-05T00:00:00.000Z',
    'partial',
    'hard',
    NOW,
    NOW,
  );
  const insertNote = db.prepare(
    `INSERT INTO notes (id,book_id,type,body,category,anchor_kind,physical_page,printed_page,layer_type,start_offset,end_offset,quote,context_before,context_after,chapter_id,anchor_status,deleted_at,created_at,updated_at)
     VALUES (?,?,'margin',?,?,?,?,?,?,?,?,?,'','',?,'anchored',?,?,?)`,
  );
  insertNote.run(
    'n_d',
    BOOK_ID,
    '我反对先删缓存的直觉',
    'disagree',
    'quote',
    2,
    '2',
    'native',
    10,
    14,
    '旁路缓存',
    'ch1',
    null,
    NOW,
    NOW,
  );
  insertNote.run(
    'n_q',
    BOOK_ID,
    '延迟双删是不是要删两次？',
    'question',
    'quote',
    3,
    '3',
    'native',
    4,
    8,
    '延迟双删',
    'ch1',
    null,
    NOW,
    NOW,
  );
  insertNote.run(
    'n_thought',
    BOOK_ID,
    '只是随手想法',
    'thought',
    'quote',
    2,
    '2',
    'native',
    0,
    4,
    '第2页原',
    'ch1',
    null,
    NOW,
    NOW,
  );
  insertNote.run(
    'n_deleted',
    BOOK_ID,
    '已删除的疑问',
    'question',
    'quote',
    2,
    '2',
    'native',
    0,
    4,
    '第2页原',
    'ch1',
    NOW,
    NOW,
    NOW,
  );
}

describe.skipIf(!hasBrowser())('companion collaboration browser UI', () => {
  let dataDir: string;
  let server: QianduServer;
  let apiUrl: string;
  let vite: ViteDevServer;
  let browser: CdpBrowser;
  let upstream: ReturnType<typeof createHttpServer>;
  let hits: string[];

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
    await wait(`!!one('textarea[aria-label="伴读输入"]')`);
    await run(
      `const ta = one('textarea[aria-label="伴读输入"]'); setValue(ta, ${JSON.stringify(text)});`,
    );
    await wait(
      `all('button').some((el) => el.innerText.trim() === '发送' && !el.disabled)`,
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
    dataDir = mkdtempSync(resolve(tmpdir(), 'companion-collab-ui-'));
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
      hits.push(prompt);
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
          name: 'companion-collab-fixture',
          configureServer(instance) {
            instance.middlewares.use(
              '/companion-collab-fixture',
              (_request, response) => {
                response.setHeader('content-type', 'text/html; charset=utf-8');
                void instance
                  .transformIndexHtml(
                    '/companion-collab-fixture',
                    '<!doctype html><html lang="zh-CN"><body><div id="root"></div><script type="module" src="/test/companion-collab-fixture.tsx"></script></body></html>',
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
    hits = [];
    const base = vite.resolvedUrls!.local[0]!;
    await browser.navigate(`${base}companion-collab-fixture?bookId=${BOOK_ID}`);
    await wait(`!!one('[data-companion-create-thread]')`, 30000);
  }, 30000);

  it('routes selection ask-companion into the active stream while default query stays in the dialogue tab', async () => {
    await wait(`!!one('[data-toolbar-action="ask_companion"]')`);
    expect(
      await run<string>(
        `return one('[data-toolbar-action="ask_companion"]').innerText.trim()`,
      ),
    ).toBe('问伴读');

    // Without an existing thread, ask-companion auto-creates the current chapter thread.
    await click('[data-toolbar-action="ask_companion"]');
    await wait(
      `!!one('[data-companion-thread-title]') && !!one('[data-companion-message-kind="interjection_q"]') && !!one('[data-companion-message-kind="interjection_a"]')`,
      30000,
    );
    expect(
      await run<string>(
        `return one('[data-companion-message-kind="interjection_q"]').innerText`,
      ),
    ).toContain('第2页原文');
    expect(
      await run<string>(
        `return one('[data-companion-message-kind="interjection_a"]').innerText`,
      ),
    ).toContain('[B1]');
    expect(
      await run<boolean>(
        `return !!one('[data-companion-message-kind="interjection_a"] a[href*="#/books/book-ui"]')`,
      ),
    ).toBe(true);
    expect(
      await run<string>(`return one('[data-fixture-page]').innerText`),
    ).toBe('ch1 · P.2');
    expect(
      await run<number>(`return window.__companionCollabJumps.length`),
    ).toBe(0);
    expect(
      await run<string>(
        `return one('[data-fixture-dialogue-target]').dataset.fixtureDialogueTarget`,
      ),
    ).toBe('none');
    const threads = await getThreadsViaApi();
    expect(threads).toHaveLength(1);
    const detail = await getThreadViaApi(threads[0]!.id);
    expect(detail.cursor).toMatchObject({
      chapterId: 'ch1',
      phase: 'chapter_opening',
      activeHintLevel: 'none',
    });
    expect(detail.messages.map((message) => message.kind)).toEqual([
      'opening',
      'interjection_q',
      'interjection_a',
    ]);
    expect(
      detail.messages[1]!.structuredPayload?.selectionQuote?.content,
    ).toContain('第2页原文');
    expect(hits.at(-1)).toContain('# Companion interjection v1');

    // Default query still routes to the separate dialogue tab, unchanged.
    await click('[data-toolbar-action="query"]');
    await wait(
      `one('[data-fixture-dialogue-target]')?.getAttribute('data-fixture-dialogue-target') === 'selection_query'`,
    );
    expect(
      await run<string>(
        `return one('[data-fixture-dialogue-seq]').getAttribute('data-fixture-dialogue-seq')`,
      ),
    ).toBe('1');
    const afterQuery = await getThreadViaApi(threads[0]!.id);
    expect(afterQuery.messages).toHaveLength(3);
    const db = server.getDatabase()!.db;
    expect(
      (
        db
          .prepare('SELECT count(*) AS n FROM learning_events WHERE book_id=?')
          .get(BOOK_ID) as { n: number }
      ).n,
    ).toBe(0);

    // Companion ask action only renders when cognitive companion sidebar is active.
    await run(`window.__companionCollabFixture.setSidebarOpen(false)`);
    await wait(
      `!one('[data-toolbar-action="ask_companion"]') && !!one('[data-toolbar-action="query"]')`,
    );
    await run(`window.__companionCollabFixture.setSidebarOpen(true)`);
    await wait(`!!one('[data-toolbar-action="ask_companion"]')`);
    await run(`window.__companionCollabFixture.setActiveTab('dialogue')`);
    await wait(`!one('[data-toolbar-action="ask_companion"]')`);
    await run(`window.__companionCollabFixture.setActiveTab('companion')`);
    await wait(`!!one('[data-toolbar-action="ask_companion"]')`);
    await run(`window.__companionCollabFixture.setMode('legacy')`);
    await wait(
      `!one('[data-toolbar-action="ask_companion"]') && !!one('[data-toolbar-action="query"]')`,
    );
    await run(`window.__companionCollabFixture.setMode('dialogue')`);
    await wait(`!!one('[data-toolbar-action="ask_companion"]')`);
    browser.assertZeroErrors('companion selection ask');
  }, 90000);

  it('forks a thread from a user message non-destructively and confirms re-answers through explicit updateConfirmed', async () => {
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 旁路缓存' && !!one('[data-companion-message-kind="opening"]')`,
    );
    await click('[data-companion-stance="A"]');
    await wait(`!!one('[data-companion-message-kind="prediction"]')`);
    await sendComposerText('我猜并发读会把旧值回填回来');
    await wait(`!!one('[data-companion-reading-bar]')`);
    await click('[data-companion-read-done]');
    await wait(
      `!!one('[data-companion-message-kind="challenge"] [data-companion-challenge="cluster"]')`,
    );
    const answerText = '先更新数据库再删除缓存，避免并发读回填';
    await sendComposerText(answerText);
    await wait(
      `!!one('[data-companion-confirm-card="pending"]') && one('[data-companion-confirm-has-prior]')?.getAttribute('data-companion-confirm-has-prior') === 'false'`,
    );
    expect(
      await run<string>(
        `return one('[data-companion-confirm-primary]').innerText.trim()`,
      ),
    ).toBe('确认并进入下一幕');
    await click('[data-companion-confirm-primary]');
    await wait(`!!one('[data-companion-confirm-card="confirmed"]')`);

    const threads = await getThreadsViaApi();
    expect(threads).toHaveLength(1);
    const sourceThreadId = threads[0]!.id;
    const sourceDetailBefore = await getThreadViaApi(sourceThreadId);
    const answerMessage = sourceDetailBefore.messages.find(
      (message) => message.role === 'user' && message.content === answerText,
    )!;
    expect(answerMessage).toBeDefined();

    await click(`[data-companion-backtrack="${answerMessage.id}"]`);
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 旁路缓存（分叉）' && all('[data-companion-thread-select] option').length === 2 && !!one('[data-companion-message-kind="challenge"]')`,
    );
    const afterForkThreads = await getThreadsViaApi();
    expect(afterForkThreads).toHaveLength(2);
    const forkSummary = afterForkThreads.find(
      (thread) => thread.parentThreadId === sourceThreadId,
    )!;
    expect(forkSummary).toBeDefined();
    expect(forkSummary.forkedBeforeMessageId).toBe(answerMessage.id);
    const forkDetail = await getThreadViaApi(forkSummary.id);
    expect(forkDetail.cursor).toMatchObject({
      phase: 'cluster_challenge',
      clusterId: 'c_early',
      activeHintLevel: 'none',
    });
    expect(forkDetail.messages).toHaveLength(
      sourceDetailBefore.messages.filter(
        (message) => message.seq < answerMessage.seq,
      ).length,
    );
    expect(
      forkDetail.messages.every((message) => message.requestId === null),
    ).toBe(true);
    // The source thread is completely untouched by forking.
    expect(await getThreadViaApi(sourceThreadId)).toEqual(sourceDetailBefore);

    // Re-answer the already-confirmed argument in the fork.
    await sendComposerText('先写库再删缓存，失败就重试');
    await wait(
      `!!one('[data-companion-confirm-card="pending"]') && one('[data-companion-confirm-has-prior]')?.getAttribute('data-companion-confirm-has-prior') === 'true'`,
    );
    expect(
      await run<string>(
        `return one('[data-companion-confirm-prior]')?.innerText ?? ''`,
      ),
    ).toContain('不会重复叠加复习次数');
    expect(
      await run<string>(
        `return one('[data-companion-confirm-primary]').innerText.trim()`,
      ),
    ).toBe('确认更新原判定');
    await click('[data-companion-confirm-primary]');
    await wait(`!!one('[data-companion-confirm-card="confirmed"]')`);

    const db = server.getDatabase()!.db;
    const events = db
      .prepare(
        `SELECT id, supersedes, superseded_by, confirmed_at
         FROM learning_events
         WHERE book_id=? AND question_id='companion-cluster:c_early'
         ORDER BY rowid`,
      )
      .all(BOOK_ID) as Array<{
      id: string;
      supersedes: string | null;
      superseded_by: string | null;
      confirmed_at: string | null;
    }>;
    expect(events).toHaveLength(2);
    expect(events[0]!.supersedes).toBeNull();
    expect(events[0]!.superseded_by).toBe(events[1]!.id);
    expect(events[1]!.supersedes).toBe(events[0]!.id);
    expect(events[1]!.superseded_by).toBeNull();
    expect(events[1]!.confirmed_at).not.toBeNull();
    const reps = db
      .prepare(
        `SELECT ri.knowledge_object_id AS objectId,
           json_extract(ri.fsrs_state_json, '$.reps') AS reps
         FROM review_items ri
         WHERE ri.book_id=? AND ri.knowledge_object_id IN ('o1','o2')
         ORDER BY ri.knowledge_object_id`,
      )
      .all(BOOK_ID) as Array<{ objectId: string; reps: number }>;
    expect(reps).toEqual([
      { objectId: 'o1', reps: 1 },
      { objectId: 'o2', reps: 1 },
    ]);
    browser.assertZeroErrors('companion backtrack and update confirmed');
  }, 120000);

  it('opens the chapter overview drawer read-only, keeps drafts, and pulls question notes as stateless interjections', async () => {
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 旁路缓存' && !!one('[data-companion-message-kind="opening"]')`,
    );
    const draftText = '还没发送的草稿';
    await run(
      `const ta = one('textarea[aria-label="伴读输入"]'); setValue(ta, ${JSON.stringify(draftText)});`,
    );
    const hitsBefore = hits.length;
    await click('[data-companion-overview-toggle]');
    await wait(
      `!!one('[data-companion-overview-drawer]') && all('[data-companion-overview-cluster]').length === 2`,
      30000,
    );
    expect(hits).toHaveLength(hitsBefore);
    expect(
      await run<string[]>(
        `return all('[data-companion-overview-cluster]').map((el) => el.getAttribute('data-companion-overview-cluster'))`,
      ),
    ).toEqual(['c_early', 'c_late']);
    const clustersText = await run<string>(
      `return one('[data-companion-overview-clusters]').innerText`,
    );
    expect(clustersText).toContain('论点 1/2 · 旁路缓存先更新数据库再删缓存');
    expect(clustersText).toContain('论点 2/2 · 先删缓存存在并发旧值回填');
    expect(clustersText.indexOf('旁路缓存先更新数据库再删缓存')).toBeLessThan(
      clustersText.indexOf('先删缓存存在并发旧值回填'),
    );
    expect(
      await run<string>(
        `return one('[data-companion-cluster-progress="c_early"]').innerText`,
      ),
    ).toBe('已评 0/2 个知识点');
    expect(
      await run<string>(
        `return one('[data-companion-cluster-progress="c_late"]').innerText`,
      ),
    ).toBe('已评 1/2 个知识点');
    expect(
      await run<string>(
        `return one('[data-companion-overview-point="o3"]').innerText`,
      ),
    ).toContain('下次回顾');
    expect(
      await run<boolean>(
        `return !!one('[data-companion-overview-point="o3"] [data-mastery-color]')`,
      ),
    ).toBe(true);
    const isolatedText = await run<string>(
      `return one('[data-companion-overview-isolated]').innerText`,
    );
    expect(isolatedText).toContain('并发读回填旧值');
    expect(isolatedText).toContain('下次回顾');
    expect(
      await run<string[]>(
        `return all('[data-companion-overview-note]').map((el) => el.getAttribute('data-companion-overview-note'))`,
      ),
    ).toEqual(['n_d', 'n_q']);
    const notesText = await run<string>(
      `return one('[data-companion-overview-notes]').innerText`,
    );
    expect(notesText).toContain('我反对先删缓存的直觉');
    expect(notesText).toContain('延迟双删是不是要删两次？');
    expect(notesText).not.toContain('随手想法');
    expect(notesText).not.toContain('已删除的疑问');
    expect(await run<string>(`return document.body.innerText`)).not.toMatch(
      /分钟|倒计时/,
    );
    const synthesisText = await run<string>(
      `return one('[data-companion-overview-synthesis]').innerText`,
    );
    expect(synthesisText).toContain('整书收官统合台');
    await click('[data-companion-synthesis-open]');
    await wait(
      `!!one('[data-companion-synthesis-panel] [data-book-synthesis-panel]')`,
    );

    // Opening the drawer and synthesis entry neither triggered AI nor review writes.
    const db = server.getDatabase()!.db;
    const countsBeforePull = {
      learning: (
        db
          .prepare('SELECT count(*) AS n FROM learning_events WHERE book_id=?')
          .get(BOOK_ID) as { n: number }
      ).n,
      reviews: (
        db
          .prepare('SELECT count(*) AS n FROM review_items WHERE book_id=?')
          .get(BOOK_ID) as { n: number }
      ).n,
      notes: (
        db
          .prepare('SELECT count(*) AS n FROM notes WHERE book_id=?')
          .get(BOOK_ID) as { n: number }
      ).n,
    };
    expect(countsBeforePull).toEqual({ learning: 0, reviews: 2, notes: 4 });
    expect(hits).toHaveLength(hitsBefore);
    const notesSnapshot = db
      .prepare(
        'SELECT id, body, updated_at FROM notes WHERE book_id=? ORDER BY id',
      )
      .all(BOOK_ID);
    const cursorBefore = (await getThreadsViaApi())[0]!.cursor;

    // Pull a question note into the stream as a stateless interjection.
    await click('[data-companion-pull-note="n_q"]');
    await wait(
      `!one('[data-companion-overview-drawer]') && !!one('[data-companion-message-kind="interjection_q"]') && !!one('[data-companion-message-kind="interjection_a"]')`,
      30000,
    );
    expect(
      await run<string>(
        `return one('[data-companion-message-kind="interjection_q"]').innerText`,
      ),
    ).toContain('延迟双删是不是要删两次？');
    expect(
      await run<string>(
        `return one('[data-companion-message-kind="interjection_a"]').innerText`,
      ),
    ).toContain('[N1]');
    expect(
      await run<boolean>(
        `return !!one('[data-companion-message-kind="interjection_a"] a[href*="noteId=n_q"]')`,
      ),
    ).toBe(true);
    expect(hits).toHaveLength(hitsBefore + 1);
    expect(
      await run<string>(
        `return document.querySelector('textarea[aria-label="伴读输入"]').value`,
      ),
    ).toBe(draftText);
    expect(
      db
        .prepare(
          'SELECT id, body, updated_at FROM notes WHERE book_id=? ORDER BY id',
        )
        .all(BOOK_ID),
    ).toEqual(notesSnapshot);
    expect({
      learning: (
        db
          .prepare('SELECT count(*) AS n FROM learning_events WHERE book_id=?')
          .get(BOOK_ID) as { n: number }
      ).n,
      reviews: (
        db
          .prepare('SELECT count(*) AS n FROM review_items WHERE book_id=?')
          .get(BOOK_ID) as { n: number }
      ).n,
      notes: (
        db
          .prepare('SELECT count(*) AS n FROM notes WHERE book_id=?')
          .get(BOOK_ID) as { n: number }
      ).n,
    }).toEqual(countsBeforePull);
    const detail = await getThreadViaApi((await getThreadsViaApi())[0]!.id);
    expect(detail.cursor).toEqual(cursorBefore);
    expect(detail.messages.map((message) => message.kind)).toEqual([
      'opening',
      'interjection_q',
      'interjection_a',
    ]);
    browser.assertZeroErrors('companion overview drawer');
  }, 120000);
});
