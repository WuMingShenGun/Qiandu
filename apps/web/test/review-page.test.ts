import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';

const hasBrowser = () => {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
};

function createReviewApi(initialStage = 'rating') {
  const statements: Record<string, string> = {
    one: '主动提取能巩固记忆',
    two: '间隔重复延缓遗忘',
    three: '变式迁移检验理解',
  };
  const points = ['one', 'two'].map((objectId) => ({
    objectId,
    statement: statements[objectId]!,
    verdict: 'hit',
    suggestedRating: 'good',
    feedback: '命中',
    verbatimCopyDetected: false,
    evidenceAnchors: [],
    evidenceSource: 'prepared',
  }));
  interface MockDraft {
    ratings?: unknown;
    results?: unknown[];
    [key: string]: unknown;
  }
  interface MockSession {
    id: string;
    closedAt: string | null;
    current: Record<string, unknown> | null;
    stage: string | null;
    draft: MockDraft | null;
    [key: string]: unknown;
  }
  const makeSession = (
    stage: string | null,
    objectIds = ['one', 'two'],
  ): MockSession => ({
    id: 'session',
    startedAt: 'now',
    updatedAt: 'now',
    closedAt: null,
    current: {
      bookId: 'book',
      clusterId: null,
      questionId: 'q',
      snapshot: {
        questionType: 'single_checkpoint',
        stem: objectIds.includes('three') ? '第二道问题' : '问题',
        answerPoints: [
          { objectId: objectIds[0], text: '秘密答案不可在结果页展示' },
        ],
        coverageObjectIds: objectIds,
        evidenceAnchors: [],
      },
      coverage: objectIds.map((objectId) => ({
        objectId,
        isNew: false,
        stateVersion: 1,
        itemVersion: 1,
        statement: '',
        anchors: [],
      })),
      leaseToken: 'lease',
      leaseExpiresAt: 'future',
      localDay: 'today',
    },
    stage,
    draft: {
      answerText: '',
      judgments: points,
      keywords: [],
      keywordAnswerText: '',
      keywordJudgments:
        stage === 'evidence'
          ? points.map((point, index) => ({
              ...point,
              verdict: index === 0 ? 'hit' : 'missed',
              feedback: index === 0 ? '关键词已命中' : '关键词后仍遗漏',
            }))
          : [],
      evidence: [],
      variant: null,
      variantQuestionId: null,
      variantFallback: false,
      variantAnswerText: '',
      variantJudgments: points,
      ratings: objectIds.map((objectId) => ({
        ...points[0]!,
        objectId,
        finalRating: 'good',
        ratingSource: 'user_confirmed',
      })),
    },
  });
  let session = makeSession(initialStage);
  let remaining = 1;
  let failNextRating = false;
  let lastRatings: unknown[] = [];
  let upcomingRequests = 0;
  let upcomingQuery = '';
  let deferCount = 0;
  const upcomingPlan = () => ({
    localDay: '2026-12-16',
    total: 3,
    counts: { tomorrow: 1, next_7_days: 1, later: 1 },
    items: [
      {
        objectId: 'plan-judged',
        bookId: 'book',
        bookTitle: '认知入门',
        chapterId: 'chapter',
        chapterTitle: '第一章',
        statement: deferCount ? '延期后更新的计划' : '当前近期复习计划',
        status: 'judged',
        dueAt: '2026-12-17T12:00:00.000Z',
        bucket: 'tomorrow',
        waitingForNextDayAdmission: true,
        masteryScore: 96,
        masteryColor: 'green',
        needsRelearn: false,
      },
      {
        objectId: 'plan-scheduled',
        bookId: 'book',
        bookTitle: '认知入门',
        chapterId: 'chapter-2',
        chapterTitle: '第二章',
        statement: '间隔重复延缓遗忘',
        status: 'scheduled',
        dueAt: '2026-12-20T12:00:00.000Z',
        bucket: 'next_7_days',
        waitingForNextDayAdmission: false,
        masteryScore: 72,
        masteryColor: 'yellow',
        needsRelearn: false,
      },
      {
        objectId: 'plan-relearn',
        bookId: 'book',
        bookTitle: '认知入门',
        chapterId: 'chapter-3',
        chapterTitle: '第三章',
        statement: '刚判定待重学的知识点',
        status: 'judged',
        dueAt: '2026-12-25T12:00:00.000Z',
        bucket: 'later',
        waitingForNextDayAdmission: true,
        masteryScore: null,
        masteryColor: 'red',
        needsRelearn: true,
      },
    ],
  });
  const summary = () => ({
    localDay: 'today',
    dueCount: remaining,
    newCount: 0,
    groupCount: remaining,
    backlogCount: 3,
    waitingCount: 4,
    unauthorizedCount: 2,
    remainingNew: 15,
    remainingTotal: 30,
    freezeState: {
      vacationPausedAt: null,
      backlogSoftLandingUntilDay: null,
      isSoftLandingActive: false,
      effectiveDailyNew: 15,
      configuredDailyNew: 15,
    },
  });
  const send = (
    res: import('node:http').ServerResponse,
    status: number,
    value: unknown,
  ) => {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(value));
  };
  return (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    next: () => void,
  ) => {
    const url = req.url ?? '';
    if (url === '/__conflict') {
      session = { ...session, current: null, draft: null, stage: null };
      send(res, 200, {});
      return;
    }
    if (url.startsWith('/__fail-next-rating')) {
      failNextRating = true;
      send(res, 200, { ok: true });
      return;
    }
    if (url === '/__review-state') {
      send(res, 200, {
        lastRatings,
        closedAt: session.closedAt,
        remaining,
        stage: session.stage,
        upcomingRequests,
        upcomingQuery,
      });
      return;
    }
    if (url === '/v1/settings/cognitive') {
      send(res, 200, { allowAnswerPaste: false });
      return;
    }
    if (!url.startsWith('/v1/review/')) {
      next();
      return;
    }
    const path = url
      .replace('/sessions/new-session', '/sessions/session')
      .replace(/^\/v1\/review/, '');
    if (req.method === 'GET' && path.startsWith('/upcoming')) {
      upcomingRequests += 1;
      upcomingQuery = url;
      send(res, 200, upcomingPlan());
      return;
    }
    if (req.method === 'GET' && path === '/summary') {
      send(res, 200, summary());
      return;
    }
    if (req.method === 'GET' && path === '/sessions/active') {
      send(res, 200, { session });
      return;
    }
    if (
      req.method === 'GET' &&
      path === '/sessions/session' &&
      !url.endsWith('/' + session.id)
    ) {
      send(res, 200, {
        session: {
          ...session,
          id: 'session',
          current: null,
          stage: null,
          draft: null,
          closedAt: 'now',
        },
      });
      return;
    }
    if (req.method === 'GET' && path === '/sessions/session') {
      send(res, 200, { session });
      return;
    }
    let bodyText = '';
    req.on('data', (chunk) => (bodyText += String(chunk)));
    req.on('end', () => {
      const body = bodyText
        ? (JSON.parse(bodyText) as Record<string, unknown>)
        : {};
      if (path === '/sessions/session/draft' && req.method === 'PATCH') {
        send(res, 200, { session });
        return;
      }
      if (path === '/sessions/session/grade' && req.method === 'POST') {
        session = makeSession('keywords');
        send(res, 200, { session });
        return;
      }
      if (path === '/sessions' && req.method === 'POST') {
        session = { ...makeSession(null), id: 'new-session' };
        session = { ...session, current: null, stage: null, draft: null };
        send(res, 200, { session });
        return;
      }
      if (path === '/sessions/session/next' && req.method === 'POST') {
        if (!session.current && remaining > 0) {
          session = { ...makeSession('complete', ['three']), id: session.id };
          remaining -= 1;
        }
        send(res, 200, {
          question: session.current,
          summary: summary(),
          notice: '这个点正在另一台设备上复习',
        });
        return;
      }
      if (path === '/sessions/session/rating' && req.method === 'POST') {
        if (session.closedAt || !session.current) {
          send(res, 409, { error: { message: 'Review is unavailable.' } });
          return;
        }
        if (failNextRating) {
          failNextRating = false;
          send(res, 503, { error: { message: 'Temporary rating failure.' } });
          return;
        }
        lastRatings = body.ratings as unknown[];
        session = {
          ...session,
          draft: {
            ...session.draft,
            ratings: body.ratings,
          },
        };
        send(res, 200, { session });
        return;
      }
      if (path === '/sessions/session/submit' && req.method === 'POST') {
        const results = (body.ratings as Array<Record<string, unknown>>).map(
          (rating) => ({
            ...rating,
            statement: statements[String(rating.objectId)] ?? '知识点陈述',
            finalStatus: 'scheduled',
            stateWrite: false,
            consecutiveEasy: 3,
            isStabilized: rating.objectId === 'one',
            dueAt: '2027-01-01',
            masteryScore: 100,
            masteryColor: 'green',
          }),
        );
        session = {
          ...session,
          stage: 'complete',
          draft: { ...session.draft, results },
        };
        send(res, 200, { session, results });
        return;
      }
      if (path === '/sessions/session/close' && req.method === 'POST') {
        const results =
          (session.draft as unknown as { results?: unknown[] } | null)
            ?.results ?? [];
        session = {
          ...session,
          closedAt: 'now',
          current: null,
          stage: null,
          draft: null,
        };
        remaining = Math.max(0, remaining);
        send(res, 200, { session, results });
        return;
      }
      if (path === '/sessions/session/defer' && req.method === 'POST') {
        if (!session.current) {
          send(res, 409, { error: { message: 'Review is unavailable.' } });
          return;
        }
        session = { ...session, current: null, stage: null, draft: null };
        remaining = Math.max(0, remaining - 1);
        deferCount += 1;
        send(res, 200, { localDay: 'today' });
        return;
      }
      send(res, 404, { error: { message: 'Not found' } });
    });
  };
}

async function withReviewPage(
  stage: string,
  check: (browser: CdpBrowser) => Promise<void>,
) {
  const cacheDir = mkdtempSync(join(tmpdir(), 'review-page-'));
  const api = createReviewApi(stage);
  const server = await createServer({
    root: join(import.meta.dirname, '..'),
    cacheDir,
    configFile: false,
    server: { host: '127.0.0.1', port: 0, hmr: false },
    plugins: [
      {
        name: 'review-fixture',
        configureServer(instance) {
          instance.middlewares.use(api);
          instance.middlewares.use('/review-fixture', (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            void instance
              .transformIndexHtml(
                '/review-fixture',
                '<main></main><script type="module" src="/test/review-page-fixture.tsx"></script>',
              )
              .then((html) => res.end(html));
          });
        },
      },
    ],
  });
  try {
    await server.listen();
    const browser = await CdpBrowser.launch();
    try {
      await browser.navigate(server.resolvedUrls!.local[0] + 'review-fixture');
      await check(browser);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
}
it.skipIf(!hasBrowser())(
  'shows a recoverable result page, saves point rating changes and continues the queue',
  () =>
    withReviewPage('rating', async (browser) => {
      await browser.waitFor(
        'ratings',
        "document.body.innerText.includes('逐点自评')",
        5000,
      );
      expect(
        await browser.evaluate(
          "['重来','吃力','良好','轻松'].every(x=>document.body.innerText.includes(x))",
        ),
      ).toBe(true);
      await browser.evaluate(
        `document.querySelector('[aria-label="one 轻松"]').click()`,
      );
      expect(await browser.evaluate('document.body.innerText')).toContain(
        '与模型建议不同',
      );
      await browser.evaluate("fetch('/__fail-next-rating')");
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='查看复习结果').click()",
      );
      await browser.waitFor(
        'rating error',
        "document.querySelector('[role=alert]')?.innerText.includes('服务暂时不可用，请稍后重试')",
        5000,
      );
      expect(
        await browser.evaluate(
          "fetch('/__review-state').then(r=>r.json()).then(s=>s.stage==='rating'&&s.lastRatings.length===0)",
        ),
      ).toBe(true);
      await browser.waitFor(
        'retry enabled',
        "Array.from(document.querySelectorAll('button:enabled')).some(x=>x.textContent==='查看复习结果')",
        5000,
      );
      await browser.evaluate(`
        const original = window.fetch;
        window.fetch = async (path, options) => {
          const response = await original(path, options);
          if (path.endsWith('/rating')) {
            window.fetch = original;
            await new Promise(resolve => window.releaseRating = resolve);
          }
          return response;
        };
        Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='查看复习结果').click();
      `);
      await browser.waitFor(
        'rating save in flight',
        '!!window.releaseRating',
        5000,
      );
      expect(
        await browser.evaluate(
          'document.querySelector(\'[aria-label="one 重来"]\').disabled',
        ),
      ).toBe(true);
      await browser.evaluate('window.releaseRating()');
      await browser.waitFor(
        'editable result',
        "document.body.innerText.includes('已稳固') && document.querySelector('[aria-label=\"one 重来\"]:enabled')",
        5000,
      );
      expect(
        await browser.evaluate(
          "!document.body.innerText.includes('秘密答案不可在结果页展示')",
        ),
      ).toBe(true);
      await browser.evaluate(
        `document.querySelector('[aria-label="one 重来"]').click()`,
      );
      await browser.evaluate(
        `document.querySelector('[aria-label="two 轻松"]').click()`,
      );
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='结束并保存').click()",
      );
      await browser.waitFor(
        'resume control',
        "Array.from(document.querySelectorAll('button')).some(x=>x.textContent==='继续复习'&&!x.disabled)",
        5000,
      );
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='继续复习').click()",
      );
      await browser.waitFor(
        'resumed queue item',
        "document.body.innerText.includes('第二道问题') && document.querySelector('[aria-label=\"three 轻松\"]:enabled')",
        5000,
      );
      expect(
        await browser.evaluate(
          "fetch('/__review-state').then(r=>r.json()).then(s=>s.lastRatings.some(x=>x.objectId==='two'&&x.finalRating==='easy')&&s.lastRatings.some(x=>x.objectId==='one'&&x.finalRating==='again'))",
        ),
      ).toBe(true);
      await browser.evaluate(
        `document.querySelector('[aria-label="three 轻松"]').click()`,
      );
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='结束并保存').click()",
      );
      await browser.waitFor(
        'result ratings saved on close',
        "fetch('/__review-state').then(r=>r.json()).then(s=>s.lastRatings.some(x=>x.objectId==='three'&&x.finalRating==='easy')&&s.closedAt==='now')",
        5000,
      );
      expect(
        await browser.evaluate(
          "fetch('/__review-state').then(r=>r.json()).then(s=>s.closedAt==='now')",
        ),
      ).toBe(true);
      const rejected = await browser.evaluate(
        "fetch('/v1/review/sessions/session/rating',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({requestId:'late-rating',leaseToken:'lease',ratings:[]})}).then(response=>response.status)",
      );
      expect(rejected).toBe(409);
    }),
  15000,
);
it.skipIf(!hasBrowser())(
  'shows knowledge statements, ratings and dates on the review preview and settlement without mastery score badges',
  () =>
    withReviewPage('rating', async (browser) => {
      await browser.waitFor(
        'rating',
        "document.body.innerText.includes('逐点自评')",
        5000,
      );
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='查看复习结果').click()",
      );
      await browser.waitFor(
        'complete preview',
        "document.body.innerText.includes('本次结果') && document.body.innerText.includes('下次复习 2027-01-01')",
        5000,
      );
      expect(
        await browser.evaluate("!document.body.innerText.includes('100 分')"),
      ).toBe(true);
      expect(
        await browser.evaluate(
          "document.querySelectorAll('[data-mastery-color]').length",
        ),
      ).toBe(0);
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='结束并保存').click()",
      );
      await browser.waitFor(
        'settlement',
        "document.body.innerText.includes('继续复习') && !!document.querySelector('[aria-label=\"复习结果\"]')",
        5000,
      );
      const settlement = await browser.evaluate(
        'document.querySelector(\'[aria-label="复习结果"]\').innerText',
      );
      expect(settlement).toContain('主动提取能巩固记忆');
      expect(settlement).toContain('间隔重复延缓遗忘');
      expect(settlement).toContain('良好');
      expect(settlement).toContain('下次复习 2027-01-01');
      expect(settlement).not.toContain('100 分');
      expect(settlement).not.toMatch(/\b(one|two)\b/);
      expect(
        await browser.evaluate(
          'document.querySelectorAll(\'[aria-label="复习结果"] [data-mastery-color]\').length',
        ),
      ).toBe(0);
    }),
  15000,
);

it.skipIf(!hasBrowser())(
  'shows source evidence only for points still missed after keyword retrieval',
  () =>
    withReviewPage('evidence', async (browser) => {
      await browser.waitFor(
        'evidence stage',
        "document.body.innerText.includes('对照原文')",
        5000,
      );
      const text = await browser.evaluate('document.body.innerText');
      for (const label of [
        '待安排复习 3',
        '4 个已学完，等待排入每日复习',
        '2 个因未授权暂不可复习',
        '今日还可加入：新增 15 · 总量 30',
      ])
        expect(text).toContain(label);
      expect(text).toContain('关键词后仍遗漏');
      expect(text).not.toContain('关键词已命中');
    }),
  15000,
);
it.skipIf(!hasBrowser())(
  'presents closed-book recall and reports the disabled paste preference',
  () =>
    withReviewPage('recall', async (browser) => {
      await browser.waitFor(
        'recall prompt',
        'document.querySelector(\'[aria-label="自由回忆"]\')',
        5000,
      );
      expect(
        await browser.evaluate(
          "document.body.innerText.includes('问题') && !document.body.innerText.includes('秘密答案')",
        ),
      ).toBe(true);
      expect(
        await browser.evaluate(
          "(()=>{const input=document.querySelector('textarea');const event=new ClipboardEvent('paste',{bubbles:true,cancelable:true});input.dispatchEvent(event);return event.defaultPrevented})()",
        ),
      ).toBe(true);
    }),
  15000,
);
it.skipIf(!hasBrowser())(
  'defers the current item, refreshes the queue and ends when it is empty',
  () =>
    withReviewPage('rating', async (browser) => {
      await browser.waitFor(
        'review question',
        "document.body.innerText.includes('问题')",
        5000,
      );
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='延期到明天').click()",
      );
      await browser.waitFor(
        'other device notice',
        "document.body.innerText.includes('这个点正在另一台设备上复习')",
        5000,
      );
      await browser.waitFor(
        'empty queue message',
        "document.body.innerText.includes('本次复习已完成')",
        5000,
      );
      expect(
        await browser.evaluate(
          "document.body.innerText.includes('今天 0 个到期') && fetch('/__review-state').then(r=>r.json()).then(s=>s.remaining===0)",
        ),
      ).toBe(true);
    }),
  15000,
);

it.skipIf(!hasBrowser())(
  'shows the upcoming review plan on the review home and refreshes it after deferring',
  () =>
    withReviewPage('rating', async (browser) => {
      await browser.waitFor(
        'upcoming loaded',
        "fetch('/__review-state').then(r=>r.json()).then(s=>s.upcomingRequests===1)",
        5000,
      );
      const initialQuery = await browser.evaluate<string>(
        "fetch('/__review-state').then(r=>r.json()).then(s=>s.upcomingQuery)",
      );
      expect(initialQuery).toMatch(/^\/v1\/review\/upcoming\?tzOffset=-?\d+$/);
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='延期到明天').click()",
      );
      await browser.waitFor(
        'refreshed upcoming plan',
        "document.body.innerText.includes('本次复习已完成') && document.body.innerText.includes('延期后更新的计划') && document.body.innerText.includes('近期复习计划')",
        5000,
      );
      const state = await browser.evaluate<{ upcomingRequests: number }>(
        "fetch('/__review-state').then(r=>r.json())",
      );
      expect(state.upcomingRequests).toBeGreaterThanOrEqual(2);
      const text = await browser.evaluate<string>('document.body.innerText');
      for (const label of [
        '明天',
        '未来 7 天',
        '更晚',
        '次日等待排入复习',
        '已排期',
        '96 分',
        '72 分',
        '待重学',
        '《认知入门》',
        '第一章',
        '第二章',
        '第三章',
        '预计复习 2026-12-17',
        '预计复习 2026-12-20',
        '预计复习 2026-12-25',
      ])
        expect(text).toContain(label);
      expect(text).not.toContain('100 分');
      expect(
        await browser.evaluate(
          'document.querySelectorAll(\'[aria-label="近期复习计划"] [data-mastery-color="green"]\').length',
        ),
      ).toBe(1);
      expect(
        await browser.evaluate(
          'document.querySelectorAll(\'[aria-label="近期复习计划"] [data-mastery-color="red"]\').length',
        ),
      ).toBe(1);
      expect(
        await browser.evaluate(
          'document.querySelector(\'[aria-label="近期复习计划"] [data-mastery-color="red"]\').innerText',
        ),
      ).toBe('待重学');
    }),
  15000,
);

it.skipIf(!hasBrowser())(
  'ignores a recall autosave response delivered after grading',
  () =>
    withReviewPage('recall', async (browser) => {
      await browser.waitFor(
        'recall',
        "document.querySelector('textarea')",
        5000,
      );
      await browser.evaluate(
        "window.originalFetch=window.fetch;window.fetch=async(...args)=>{const response=await originalFetch(...args); if(args[1]?.method==='PATCH') await new Promise(resolve=>window.releaseDraft=resolve);return response};const input=document.querySelector('textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'answer');input.dispatchEvent(new Event('input',{bubbles:true}))",
      );
      await browser.waitFor('held draft', '!!window.releaseDraft', 5000);
      await browser.evaluate("document.querySelector('form button').click()");
      await browser.waitFor(
        'keywords',
        "document.body.innerText.includes('只看提示词')",
        5000,
      );
      await browser.evaluate(
        'releaseDraft(); new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))',
      );
      expect(await browser.evaluate('document.body.innerText')).toContain(
        '只看提示词',
      );
    }),
  15000,
);
it.skipIf(!hasBrowser())(
  'recovers from a conflict while continuing and can close without resaving',
  () =>
    withReviewPage('complete', async (browser) => {
      await browser.waitFor(
        'complete',
        "document.body.innerText.includes('本次结果')",
        5000,
      );
      await browser.evaluate("fetch('/__conflict')");
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='下一题').click()",
      );
      await browser.waitFor(
        'conflict',
        "document.querySelector('[role=alert]') && Array.from(document.querySelectorAll('button:enabled')).some(x=>x.textContent==='结束复习')",
        5000,
      );
      expect(await browser.evaluate('document.body.innerText')).not.toContain(
        '更新本次评分',
      );
      await browser.evaluate(
        "Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='结束复习').click()",
      );
      await browser.waitFor(
        'closed',
        "document.body.innerText.includes('开始复习')",
        5000,
      );
    }),
  15000,
);
