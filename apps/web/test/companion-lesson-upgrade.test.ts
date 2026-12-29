import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MODEL_API_ROUTES,
  buildCompanionThreadRoute,
  buildCompanionThreadsRoute,
  buildJobCancelRoute,
  createManualClock,
  type CompanionThreadResponse,
} from '@qiandu/shared';
import {
  createQianduServer,
  type QianduServer,
} from '../../server/src/http/server.ts';
import { prepAnswer, sourceText } from '../../server/test/prep-model.ts';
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
const BOOK_ID = 'book-lesson';
const CHAPTER_ID = 'ch-lesson';

function anchor() {
  return {
    kind: 'quote' as const,
    physicalPage: 1,
    printedPage: '1',
    layerType: 'native' as const,
    startOffset: 0,
    endOffset: sourceText.length,
    quote: sourceText,
    contextBefore: '',
    contextAfter: '',
  };
}

function inputOf(prompt: string): Record<string, unknown> {
  return JSON.parse(prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!) as Record<
    string,
    unknown
  >;
}

function lessonDraftFor(input: Record<string, unknown>) {
  const clusters = (input.orderedClusters ?? []) as Array<{
    clusterKey: string;
    unitIds: string[];
    anchors: Array<{ physicalPage: number; quote: string }>;
  }>;
  const quote = clusters[0]?.anchors[0]?.quote ?? sourceText;
  return {
    contradictionMap: {
      coreQuestion: '怎样让学过的东西真正留在长期记忆里？',
      targetMisconception: '读起来顺畅就说明已经掌握了。',
    },
    priorHook: {
      question: '要记住一段新材料，你平时更常怎么做？',
      options: [
        { key: 'A', label: '反复重读同一段' },
        { key: 'B', label: '合上书试着回想' },
        { key: 'C', label: '暂无直觉' },
      ],
    },
    clusters: clusters.map((cluster) => ({
      clusterKey: cluster.clusterKey,
      teaser: '为什么只靠重读总觉得已经记住了？',
      dilemmaCase: {
        prompt: '合上书后，为什么有些内容过几天还能脱口而出？',
        anchor: { physicalPage: 1, quote },
        antiSpoilerCheckNote: '隐去了主动提取促成长期保持的机制。',
      },
      commonMisconceptions: ['以为读得顺就等于记得牢。'],
      boundaryStressTests: ['如果只在考前突击一次，这个说法还站得住吗？'],
      unitBeatGuides: cluster.unitIds.map((unitId) => ({
        unitId,
        focusHint: '留意每次尝试回想时脑中浮现的线索。',
        anchor: { physicalPage: 1, quote },
      })),
    })),
  };
}

function qcOutputFor(input: Record<string, unknown>) {
  const draft = input.lessonDraft as {
    clusters: Array<{ clusterKey: string }>;
    priorHook: unknown;
  };
  return {
    priorHookVerdict: draft.priorHook
      ? {
          answerableFromBook: true,
          noAnswerLeakage: true,
          guessableBeforeReading: true,
          textAnswerable: true,
          reason: 'ok',
        }
      : null,
    clusterVerdicts: draft.clusters.map((cluster) => ({
      clusterKey: cluster.clusterKey,
      answerableFromBook: true,
      noAnswerLeakage: true,
      dilemmaNoSpoiler: true,
      textAnswerable: true,
      reason: 'ok',
    })),
  };
}

function seedLegacyBook(server: QianduServer) {
  const db = server.getDatabase()!.db;
  db.prepare('DELETE FROM books WHERE id=?').run(BOOK_ID);
  db.prepare(
    `INSERT INTO books (id,file_hash,title,original_filename,file_size_bytes,original_pdf_path,reading_mode,sub_genre,allow_outbound_content,page_count,import_status,created_at,updated_at,source_language,qa_language,cognitive_archetype,archetype_confirmed,reading_goal)
     VALUES (?, 'hash-lesson', '伴读升级测试书', 'book.pdf', 1, 'books/book.pdf', 'cognitive', 'undecided', 1, 1, 'readable', ?, ?, 'zh', 'zh', 'system_tech', 1, '升级测试目标')`,
  ).run(BOOK_ID, NOW, NOW);
  db.prepare(
    `INSERT INTO book_chapters (id,book_id,chapter_index,title,level,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,section_kind,prep_enabled,prep_start_physical_page,prep_end_physical_page)
     VALUES (?, ?, 0, '第一章 记忆提取', 1, 1, 1, '1', '1', 'outline', 1, ?, 'content', 1, 1, 1)`,
  ).run(CHAPTER_ID, BOOK_ID, NOW);
  db.prepare(
    `INSERT INTO book_pages (book_id,physical_page,layer_type,printed_page,canonical_text,paragraphs_json,has_native_text,char_count,width,height,extracted_at)
     VALUES (?, 1, 'native', '1', ?, '[]', 1, ?, 600, 800, ?)`,
  ).run(BOOK_ID, sourceText, sourceText.length, NOW);
  const quote = JSON.stringify(anchor());
  const clusterAnchors = JSON.stringify([anchor()]);
  const primedMap = {
    schemaVer: 1,
    promptVersion: 'prep-questions.v5',
    generatedAt: NOW,
    questions: [
      {
        questionKey: 'legacy-q',
        stem: '怎样让学过的东西留下来？',
        whyItMatters: '旧版读前直觉。',
        evidenceAnchors: [anchor()],
      },
    ],
    stance: {
      questionKey: 'legacy-stance',
      stem: '旧版读前的核心问题是什么？',
      options: [
        { key: 'A', label: '旧版选项甲' },
        { key: 'B', label: '旧版选项乙' },
        { key: 'C', label: '暂无直觉' },
      ],
    },
  };
  db.prepare(
    `INSERT INTO chapter_prep_states (chapter_id,book_id,status,prep_mode,qa_language_used,total_clusters,usable_clusters,total_objects,pre_reading_map_json,prepared_at,updated_at)
     VALUES (?, ?, 'ready', 'full', 'zh', 1, 1, 3, ?, ?, ?)`,
  ).run(CHAPTER_ID, BOOK_ID, JSON.stringify(primedMap), NOW, NOW);
  db.prepare(
    `INSERT INTO reading_units (id,book_id,chapter_id,unit_index,start_anchor_json,end_anchor_json,start_physical_page,end_physical_page,char_count,created_at)
     VALUES ('u1', ?, ?, 0, ?, ?, 1, 1, ?, ?)`,
  ).run(BOOK_ID, CHAPTER_ID, quote, quote, sourceText.length, NOW);
  const objects = [
    '主动回忆能巩固记忆',
    '间隔提取能延长保持',
    '及时反馈能纠正错误',
  ];
  objects.forEach((statement, index) => {
    db.prepare(
      `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
       VALUES (?, ?, ?, ?, 'claim', ?, ?, 'candidate', 4, 0, 1, ?, ?)`,
    ).run(
      `o${index + 1}`,
      BOOK_ID,
      CHAPTER_ID,
      index,
      statement,
      clusterAnchors,
      NOW,
      NOW,
    );
  });
  db.prepare(
    `INSERT INTO argument_clusters (id,book_id,chapter_id,cluster_seq,claim,anchors_json,unit_ids_json,child_object_ids_json,child_snapshots_json,importance,stale,is_orphaned,created_at,updated_at)
     VALUES ('c1', ?, ?, 1, '主动回忆能巩固记忆', ?, '["u1"]', '["o1","o2","o3"]', '[]', 5, 0, 0, ?, ?)`,
  ).run(BOOK_ID, CHAPTER_ID, clusterAnchors, NOW, NOW);
}

describe.skipIf(!hasBrowser())(
  'companion lesson upgrade banner browser flow',
  () => {
    let dataDir: string;
    let server: QianduServer;
    let apiUrl: string;
    let vite: ViteDevServer;
    let browser: CdpBrowser;
    let upstream: ReturnType<typeof createHttpServer>;
    let prompts: string[] = [];
    let failPrep = false;
    let dropLesson = false;
    let holdNextPrep: {
      readonly started: Promise<void>;
      readonly waitRelease: () => Promise<void>;
      readonly release: () => void;
      readonly markStarted: () => void;
    } | null = null;

    function holdPrepPrompt() {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const hold = {
        started: started.promise,
        waitRelease: () => release.promise,
        release: () => release.resolve(),
        markStarted: () => started.resolve(),
      };
      holdNextPrep = hold;
      return hold;
    }

    const run = <Result = void>(code: string) =>
      browser.evaluate<Result>(
        `(async () => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; ${code} })()`,
      );
    const wait = (predicate: string, timeout = 25000) =>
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
    const waitForUpgradeError = async (message: string) => {
      await wait(
        `!!one('[data-companion-lesson-upgrade-error]') && one('[data-companion-lesson-upgrade-error]').innerText.includes(${JSON.stringify(message)})`,
      );
      await wait(
        `!!one('[data-companion-lesson-upgrade]') && !one('[data-companion-lesson-upgrade]').disabled`,
      );
    };

    async function createLegacyThread() {
      const response = await fetch(
        apiUrl + buildCompanionThreadsRoute(BOOK_ID),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chapterId: CHAPTER_ID }),
        },
      );
      expect(response.status).toBe(201);
      return ((await response.json()) as CompanionThreadResponse).detail;
    }

    async function openFixture() {
      const base = vite.resolvedUrls!.local[0]!;
      await browser.navigate(
        `${base}companion-lesson-upgrade-fixture?bookId=${BOOK_ID}&chapterId=${CHAPTER_ID}`,
      );
      await wait(`!!one('[data-companion-dialogue]')`, 30000);
    }

    beforeAll(async () => {
      dataDir = mkdtempSync(resolve(tmpdir(), 'companion-lesson-ui-'));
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
      upstream = createHttpServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req)
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ content?: string }>;
        };
        const prompt = String(body.messages?.[0]?.content ?? '');
        prompts.push(prompt);
        if (prompt.includes('Task prep-') && holdNextPrep) {
          const hold = holdNextPrep;
          hold.markStarted();
          await hold.waitRelease();
        }
        if (res.writableEnded || res.destroyed) return;
        if (failPrep && prompt.includes('Task prep-')) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Synthetic failure.' } }));
          return;
        }
        const answer = prompt.includes('Task prep-qc-companion-lesson')
          ? qcOutputFor(inputOf(prompt))
          : prompt.includes('Task prep-companion-lesson')
            ? dropLesson
              ? {}
              : lessonDraftFor(inputOf(prompt))
            : prompt.includes('Task prep-')
              ? prepAnswer(prompt)
              : '伴读回复';
        const content =
          typeof answer === 'string' ? answer : JSON.stringify(answer);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content },
                finish_reason: 'stop',
              },
            ],
          }),
        );
      });
      await new Promise<void>((ready) =>
        upstream.listen(0, '127.0.0.1', ready),
      );
      const address = upstream.address();
      if (!address || typeof address === 'string')
        throw new Error('missing upstream port');
      const postGit = async (path: string, body: unknown) => {
        const response = await fetch(apiUrl + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(201);
      };
      await postGit(MODEL_API_ROUTES.providers, {
        id: 'ui-provider',
        displayName: 'UI Loopback',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        defaultProtocol: 'openai-chat',
        apiKey: randomUUID(),
      });
      await postGit(MODEL_API_ROUTES.models, {
        providerId: 'ui-provider',
        modelId: 'ui-model',
        tier: 'deep',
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
            name: 'companion-lesson-upgrade-fixture',
            configureServer(instance) {
              instance.middlewares.use(
                '/companion-lesson-upgrade-fixture',
                (_request, response) => {
                  response.setHeader(
                    'content-type',
                    'text/html; charset=utf-8',
                  );
                  void instance
                    .transformIndexHtml(
                      '/companion-lesson-upgrade-fixture',
                      '<!doctype html><html lang="zh-CN"><body><div id="root"></div><script type="module" src="/test/companion-lesson-upgrade-fixture.tsx"></script></body></html>',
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
      prompts = [];
      failPrep = false;
      dropLesson = false;
      holdNextPrep = null;
      seedLegacyBook(server);
      await createLegacyThread();
      await openFixture();
      await wait(
        `!!one('[data-companion-message-kind="opening"]') && !!one('[data-companion-lesson-upgrade-banner]')`,
        30000,
      );
    }, 30000);

    it('shows a dismissible non-blocking upgrade banner and keeps the dialogue usable', async () => {
      expect(
        await run<string>(
          `return one('[data-companion-lesson-upgrade-banner]').innerText`,
        ),
      ).toContain('不会影响已有笔记与复习记录');
      expect(
        await run<boolean>(
          `return !!one('textarea[aria-label="伴读输入"]') && !!one('[data-companion-message-kind="opening"]')`,
        ),
      ).toBe(true);
      await click('[data-companion-lesson-dismiss]');
      await wait(`!one('[data-companion-lesson-upgrade-banner]')`);
      expect(
        await run<boolean>(
          `return !!one('[data-companion-message-kind="opening"]') && !!one('[data-companion-lesson-upgrade]') === false`,
        ),
      ).toBe(true);
      expect(prompts.filter((p) => p.includes('Task prep-'))).toHaveLength(0);
    }, 60000);

    it('calls questions_only once on one-click upgrade and refreshes the thread state', async () => {
      const db = server.getDatabase()!.db;
      const [thread] = (
        (await (
          await fetch(apiUrl + buildCompanionThreadsRoute(BOOK_ID))
        ).json()) as { threads: Array<{ id: string }> }
      ).threads;
      expect(thread).toBeDefined();
      await run(
        `const button = one('[data-companion-lesson-upgrade]'); button.click(); button.click();`,
      );
      await wait(`!one('[data-companion-lesson-upgrade-banner]')`, 30000);
      const jobs = db
        .prepare(
          "SELECT count(*) AS n FROM async_jobs WHERE book_id=? AND job_type='prep'",
        )
        .get(BOOK_ID) as { n: number };
      expect(jobs.n).toBe(1);
      const row = db
        .prepare(
          'SELECT companion_lesson_json FROM chapter_prep_states WHERE chapter_id=?',
        )
        .get(CHAPTER_ID) as { companion_lesson_json: string | null };
      expect(row.companion_lesson_json).toBeTruthy();
      expect(
        prompts.filter((prompt) =>
          prompt.includes('Task prep-companion-lesson'),
        ).length,
      ).toBeGreaterThan(0);
      const detailResponse = await fetch(
        apiUrl + buildCompanionThreadRoute(BOOK_ID, thread!.id),
      );
      expect(detailResponse.status).toBe(200);
      const detail = ((await detailResponse.json()) as CompanionThreadResponse)
        .detail;
      expect(detail.needsLessonUpgrade).toBe(false);
      expect(
        await run<boolean>(
          `return !!one('[data-companion-message-kind="opening"]')`,
        ),
      ).toBe(true);
    }, 60000);

    it('recovers from a failed upgrade job: shows retry copy, re-enables the button, and clears the banner on retry', async () => {
      failPrep = true;
      await click('[data-companion-lesson-upgrade]');
      await waitForUpgradeError('升级备课未能完成，请重试。');
      expect(
        await run<boolean>(
          `return !!one('[data-companion-lesson-upgrade-banner]')`,
        ),
      ).toBe(true);
      failPrep = false;
      await click('[data-companion-lesson-upgrade]');
      await wait(`!one('[data-companion-lesson-upgrade-banner]')`, 30000);
      const db = server.getDatabase()!.db;
      const row = db
        .prepare(
          'SELECT companion_lesson_json FROM chapter_prep_states WHERE chapter_id=?',
        )
        .get(CHAPTER_ID) as { companion_lesson_json: string | null };
      expect(row.companion_lesson_json).toBeTruthy();
    }, 60000);

    it('recovers from a canceled upgrade job and clears the banner on retry', async () => {
      const hold = holdPrepPrompt();
      await click('[data-companion-lesson-upgrade]');
      await hold.started;
      const db = server.getDatabase()!.db;
      const job = db
        .prepare(
          "SELECT id FROM async_jobs WHERE book_id=? AND job_type='prep' ORDER BY rowid DESC LIMIT 1",
        )
        .get(BOOK_ID) as { id: string };
      const cancel = await fetch(apiUrl + buildJobCancelRoute(job.id), {
        method: 'POST',
      });
      expect(cancel.status).toBe(200);
      hold.release();
      holdNextPrep = null;
      await waitForUpgradeError('升级已取消，请重试。');
      await click('[data-companion-lesson-upgrade]');
      await wait(`!one('[data-companion-lesson-upgrade-banner]')`, 30000);
      const row = db
        .prepare(
          'SELECT companion_lesson_json FROM chapter_prep_states WHERE chapter_id=?',
        )
        .get(CHAPTER_ID) as { companion_lesson_json: string | null };
      expect(row.companion_lesson_json).toBeTruthy();
    }, 60000);

    it('surfaces a retry message when a succeeded upgrade still lacks a usable lesson and clears on retry', async () => {
      dropLesson = true;
      await click('[data-companion-lesson-upgrade]');
      await waitForUpgradeError('升级备课未能生成可用的伴读教案，请重试。');
      const db = server.getDatabase()!.db;
      const before = db
        .prepare(
          'SELECT companion_lesson_json FROM chapter_prep_states WHERE chapter_id=?',
        )
        .get(CHAPTER_ID) as { companion_lesson_json: string | null };
      expect(before.companion_lesson_json).toBeNull();
      dropLesson = false;
      await click('[data-companion-lesson-upgrade]');
      await wait(`!one('[data-companion-lesson-upgrade-banner]')`, 30000);
      const row = db
        .prepare(
          'SELECT companion_lesson_json FROM chapter_prep_states WHERE chapter_id=?',
        )
        .get(CHAPTER_ID) as { companion_lesson_json: string | null };
      expect(row.companion_lesson_json).toBeTruthy();
    }, 60000);
  },
);
