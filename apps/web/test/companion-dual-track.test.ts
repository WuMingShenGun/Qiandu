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
import { MODEL_API_ROUTES, createManualClock } from '@qiandu/shared';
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
  return `第${page}页原文：先更新数据库再删除缓存，避免并发读回填旧值；间隔提取能延长记忆保持。`;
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
        extractedIfThen: null,
      });
    }
    const objects =
      (input.coverageObjects as Array<{ objectId: string }> | undefined) ?? [];
    return JSON.stringify({
      feedback: '说清了核心机制，还可以再补一句边界条件。',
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
  if (input.escapeReveal === true) {
    const target = input.challengeTarget as { label?: string } | null;
    return `揭底：${target?.label ?? '这一段'} 的关键是先更新数据库再删缓存。`;
  }
  if (String(input.hintLevel ?? 'none') !== 'none')
    return `提示（${String(input.hintLevel)}）：想想并发读写交错的顺序。`;
  const cluster = input.cluster as { claim?: string } | null;
  const beat = input.beat as { beatIndex?: number; beatTotal?: number } | null;
  const challenge = input.challengeTarget as { label?: string } | null;
  switch (input.cursorPhase) {
    case 'beat_predict':
      return `情境预测：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段为什么容易出错？`;
    case 'beat_debrief':
      return `拆讲：${cluster?.claim ?? ''} 第 ${beat?.beatIndex ?? 1}/${beat?.beatTotal ?? 1} 段的核心机制是先写库再删缓存。`;
    case 'cluster_challenge': {
      const label = challenge?.label ?? cluster?.claim ?? '';
      return input.lightCoreChallenge === true
        ? `轻复述：用一句话说说「${label}」的关键顺序。`
        : `过招：请用自己的话讲清「${label}」。`;
    }
    case 'chapter_closing':
      if (input.closingStage === 'rescue_recall')
        return '漏点回忆：本章还有没拿下的核心要点，试着说说。';
      if (input.lightOptionalIfThen === true)
        return '可选收束：如果遇到缓存脏读，你会先检查哪一步？';
      return '收束：把这一章用到你的日常场景里，如果遇到什么场景，你会怎么做？';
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
     VALUES (?,'hash','双轨界面书','book.pdf',1,'books/book.pdf','cognitive','undecided',1,10,'readable',?,?,'zh','zh','system_tech','把主动回忆用到日常学习',10)`,
  ).run(BOOK_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES ('ch1',?,1,'第一章 旁路缓存',1,2,6,'2','6','outline',1,?,'content',1,2,6),
       ('ch2',?,2,'第二章 记忆提取',1,8,8,'8','8','outline',1,?,'content',1,8,8)`,
  ).run(BOOK_ID, NOW, BOOK_ID, NOW);
  const insertPage = db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES (?,?,'native',?,?,'[]',1,?,600,800,?)`,
  );
  for (let page = 1; page <= 10; page++)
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
     VALUES ('ch1',?,'ready','full',NULL,2,2,4,?,?),
       ('ch2',?,'ready','full',NULL,1,1,1,?,?)`,
  ).run(BOOK_ID, NOW, NOW, BOOK_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES ('u1',?,'ch1',0,?,?,2,3,10,?),
       ('u2',?,'ch1',1,?,?,4,5,10,?),
       ('u3',?,'ch1',2,?,?,6,6,10,?),
       ('u4',?,'ch2',0,?,?,8,8,10,?)`,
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
    JSON.stringify(anchor(8)),
    JSON.stringify(anchor(8)),
    NOW,
  );
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES ('c_low',?,'ch1',0,'低重要度铺垫论点',?,?,?, '[]',3,0,0,?,?),
       ('c_core',?,'ch1',1,'核心论点先更新数据库再删缓存',?,?,?, '[]',5,0,0,?,?),
       ('c_ch2',?,'ch2',0,'第二章核心论点',?,?,?, '[]',4,0,0,?,?)`,
  ).run(
    BOOK_ID,
    JSON.stringify([anchor(2)]),
    JSON.stringify(['u1']),
    JSON.stringify(['o_low1', 'o_low2']),
    NOW,
    NOW,
    BOOK_ID,
    JSON.stringify([anchor(4)]),
    JSON.stringify(['u2', 'u3']),
    JSON.stringify(['o_core1', 'o_core2']),
    NOW,
    NOW,
    BOOK_ID,
    JSON.stringify([anchor(8)]),
    JSON.stringify(['u4']),
    JSON.stringify(['o_ch2']),
    NOW,
    NOW,
  );
  const insertObject = db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES (?,?,?,?,'claim',?,?,'candidate',?,0,1,?,?)`,
  );
  const objects: Array<[string, string, number, string, number, number]> = [
    ['o_low1', 'ch1', 0, '低重要度要点一', 3, 2],
    ['o_low2', 'ch1', 1, '低重要度要点二', 3, 3],
    ['o_core1', 'ch1', 2, '先更新数据库', 5, 4],
    ['o_core2', 'ch1', 3, '再删除缓存并重试', 4, 6],
    ['o_ch2', 'ch2', 0, '第二章要点', 4, 8],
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

describe.skipIf(!hasBrowser())('companion dual-track browser UI', () => {
  let dataDir: string;
  let server: QianduServer;
  let apiUrl: string;
  let vite: ViteDevServer;
  let browser: CdpBrowser;
  let upstream: ReturnType<typeof createHttpServer>;
  let holdCoach: {
    readonly started: PromiseWithResolvers<Record<string, unknown>>;
    readonly release: PromiseWithResolvers<void>;
  } | null = null;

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
    `${vite.resolvedUrls!.local[0]!}companion-dual-track-fixture?bookId=${BOOK_ID}`;
  const threadRow = () => {
    const db = server.getDatabase()!.db;
    return db
      .prepare(
        'SELECT id, track_mode, temp_track_override, intensity, cursor_phase, cursor_cluster_id FROM companion_threads WHERE book_id=? ORDER BY created_at DESC LIMIT 1',
      )
      .get(BOOK_ID) as {
      id: string;
      track_mode: string;
      temp_track_override: string | null;
      intensity: string;
      cursor_phase: string;
      cursor_cluster_id: string | null;
    };
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(resolve(tmpdir(), 'companion-dual-ui-'));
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
      const currentHold =
        holdCoach && prompt.includes('# Companion coach v1') ? holdCoach : null;
      if (currentHold) currentHold.started.resolve(input);
      const content = stubText(prompt, input);
      if (currentHold) await currentHold.release.promise;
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
          name: 'companion-dual-track-fixture',
          configureServer(instance) {
            instance.middlewares.use(
              '/companion-dual-track-fixture',
              (_request, response) => {
                response.setHeader('content-type', 'text/html; charset=utf-8');
                void instance
                  .transformIndexHtml(
                    '/companion-dual-track-fixture',
                    '<!doctype html><html lang="zh-CN"><body><div id="root"></div><script type="module" src="/test/companion-dual-track-fixture.tsx"></script></body></html>',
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
    holdCoach?.release.resolve();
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
    holdCoach = null;
    seedBook(server.getDatabase()!.db);
    await browser.navigate(fixtureUrl());
    await wait(`!!one('[data-companion-create-thread]')`, 30000);
  }, 30000);

  it('supports the header track switch, temporary bubble explain, verified Jump Cards, and oral light commands', async () => {
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 旁路缓存' && !!one('[data-companion-message-kind="opening"]')`,
    );
    expect(
      await run<string>(
        `return one('[data-companion-track-mode="read_guided"]').getAttribute('aria-pressed')`,
      ),
    ).toBe('true');
    expect(
      await run<string>(
        `return one('[data-companion-track-mode="coach_explain"]').getAttribute('aria-pressed')`,
      ),
    ).toBe('false');
    expect(
      await run<string>(
        `return one('[data-companion-light-mode]').getAttribute('aria-pressed')`,
      ),
    ).toBe('false');

    await click('[data-companion-stance="A"]');
    await wait(`!!one('[data-companion-message-kind="prediction"]')`);
    await sendComposerText('我猜并发读会回填旧值');
    await wait(
      `!!one('[data-companion-message-kind="reading_task"]') && !!one('[data-companion-temp-coach-explain]')`,
    );
    expect(
      await run<string>(
        `return one('[data-companion-temp-coach-explain]').innerText.trim()`,
      ),
    ).toBe('这段你直接讲');

    await click('[data-companion-temp-coach-explain]');
    await wait(
      `!!one('[data-companion-message-kind="debrief"] a[href*="page="]') && !!one('[data-companion-escape-reveal]')`,
    );
    expect(threadRow()).toMatchObject({
      track_mode: 'read_guided',
      temp_track_override: 'coach_explain',
      cursor_phase: 'cluster_challenge',
    });
    await run(
      `one('[data-companion-message-kind="debrief"] a[href*="page="]').click()`,
    );
    await wait(
      `window.__companionDualTrackJumps.length === 1 && window.__companionDualTrackJumps[0].page === 2`,
    );
    expect(
      await run<Record<string, unknown>>(
        `return window.__companionDualTrackJumps[0]`,
      ),
    ).toMatchObject({
      page: 2,
      startOffset: 0,
      endOffset: pageText(2).length,
      layerType: 'native',
    });

    await click('[data-companion-track-mode="read_guided"]');
    await expect.poll(() => threadRow().temp_track_override).toBeNull();

    await click('[data-companion-track-mode="coach_explain"]');
    await wait(
      `one('[data-companion-track-mode="coach_explain"]').getAttribute('aria-pressed') === 'true'`,
    );
    expect(threadRow()).toMatchObject({
      track_mode: 'coach_explain',
      temp_track_override: null,
    });
    await click('[data-companion-track-mode="read_guided"]');
    await wait(
      `one('[data-companion-track-mode="read_guided"]').getAttribute('aria-pressed') === 'true'`,
    );
    await expect.poll(() => threadRow().track_mode).toBe('read_guided');

    await sendComposerText('今天累了');
    await wait(
      `one('[data-companion-light-mode]').getAttribute('aria-pressed') === 'true' && one('[data-companion-progress]')?.innerText.includes('论点 2/2') === true`,
    );
    await expect.poll(() => threadRow().intensity).toBe('light');
    expect(
      await run<boolean>(
        `return all('[data-companion-message-kind]').some((el) => el.innerText.includes('已经切到轻度模式'))`,
      ),
    ).toBe(true);
    expect(
      await run<string>(
        `return all('[data-companion-message-kind]').at(-1)?.getAttribute('data-companion-message-kind') ?? ''`,
      ),
    ).toBe('reading_task');
    await sendComposerText('恢复标准模式');
    await wait(
      `one('[data-companion-light-mode]').getAttribute('aria-pressed') === 'false'`,
    );
    await expect.poll(() => threadRow().intensity).toBe('standard');
    browser.assertZeroErrors('companion dual track');
  }, 90000);

  it('toggles light mode, omits the stop button while confirming, and renders Jump Cards under assistant explain', async () => {
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 旁路缓存'`,
    );
    await click('[data-companion-light-mode]');
    await wait(
      `one('[data-companion-light-mode]').getAttribute('aria-pressed') === 'true'`,
    );
    await expect.poll(() => threadRow().intensity).toBe('light');
    await click('[data-companion-light-mode]');
    await wait(
      `one('[data-companion-light-mode]').getAttribute('aria-pressed') === 'false'`,
    );
    await expect.poll(() => threadRow().intensity).toBe('standard');

    await click('[data-companion-stance="A"]');
    await wait(`!!one('[data-companion-message-kind="prediction"]')`);
    await sendComposerText('我猜并发读会回填旧值');
    await wait(`!!one('[data-companion-read-done]')`);
    await click('[data-companion-read-done]');
    await wait(`!!one('[data-companion-message-kind="challenge"]')`);
    await sendComposerText('先更新数据库再删除缓存，避免旧值回填。');
    await wait(
      `!!one('[data-companion-confirm-card="pending"]') && !!one('[data-companion-confirm-primary]')`,
    );

    holdCoach = {
      started: Promise.withResolvers<Record<string, unknown>>(),
      release: Promise.withResolvers<void>(),
    };
    await click('[data-companion-confirm-primary]');
    await holdCoach.started.promise;
    expect(
      await run<boolean>(`return document.body.innerText.includes('停止生成')`),
    ).toBe(false);
    expect(
      await run<boolean>(
        `return one('textarea[aria-label="伴读输入"]').disabled`,
      ),
    ).toBe(true);
    holdCoach.release.resolve();
    await wait(`!!one('[data-companion-confirm-card="confirmed"]')`, 30000);
    holdCoach = null;

    const db = server.getDatabase()!.db;
    expect(
      db
        .prepare(
          'SELECT answer_mode FROM learning_events WHERE book_id=? AND confirmed_at IS NOT NULL',
        )
        .get(BOOK_ID),
    ).toEqual({ answer_mode: 'free_text' });

    await click('[data-companion-track-mode="coach_explain"]');
    await wait(
      `one('[data-companion-track-mode="coach_explain"]').getAttribute('aria-pressed') === 'true'`,
    );
    expect(threadRow()).toMatchObject({
      track_mode: 'coach_explain',
      temp_track_override: null,
    });
    await sendComposerText('我猜第一段在讲先写库');
    await wait(
      `!!one('[data-companion-message-kind="debrief"] a[href*="page="]')`,
      30000,
    );
    expect(threadRow()).toMatchObject({
      track_mode: 'coach_explain',
      temp_track_override: null,
    });
    browser.assertZeroErrors('companion dual track confirm');
  }, 90000);

  it('keeps the start-reading action available when switching to light mode at the chapter opening', async () => {
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 旁路缓存' && !!one('[data-companion-message-kind="opening"]')`,
    );
    expect(
      await run<boolean>(`return !!one('[data-companion-start-reading]')`),
    ).toBe(false);
    await click('[data-companion-light-mode]');
    await wait(
      `one('[data-companion-light-mode]').getAttribute('aria-pressed') === 'true' && !!one('[data-companion-start-reading]')`,
    );
    await expect.poll(() => threadRow().intensity).toBe('light');
    expect(
      await run<boolean>(`return !!one('[data-companion-stance-prompt]')`),
    ).toBe(false);
    await click('[data-companion-start-reading]');
    await wait(`!!one('[data-companion-message-kind="reading_task"]')`);
    expect(threadRow().cursor_phase).toBe('beat_reading');
    browser.assertZeroErrors('companion dual track light opening');
  }, 90000);

  it('trims the opening on an oral light command and keeps the start-reading action available', async () => {
    await click('[data-companion-create-thread]');
    await wait(
      `one('[data-companion-thread-title]')?.innerText === '第一章 旁路缓存' && !!one('[data-companion-message-kind="opening"]')`,
    );
    await sendComposerText('今天累了');
    await wait(
      `one('[data-companion-light-mode]').getAttribute('aria-pressed') === 'true' && !!one('[data-companion-start-reading]') && all('[data-companion-message-kind="opening"]').at(-1)?.innerText.includes('轻度模式') === true`,
      30000,
    );
    expect(
      await run<boolean>(
        `return all('[data-companion-message-kind="opening"]').at(-1).innerText.includes('这一章会依次经过') === false && !one('[data-companion-stance-prompt]')`,
      ),
    ).toBe(true);
    expect(threadRow()).toMatchObject({
      intensity: 'light',
      cursor_phase: 'chapter_opening',
    });
    await click('[data-companion-start-reading]');
    await wait(`!!one('[data-companion-message-kind="reading_task"]')`);
    expect(threadRow().cursor_phase).toBe('beat_reading');
    browser.assertZeroErrors('oral light opening');
  }, 90000);
});
