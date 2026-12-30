import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cognitiveModel } from '../apps/server/test/p1-model.ts';
import { CdpBrowser } from './lib/cdp-browser.ts';
import {
  expandProvider,
  openProviderForm,
} from './lib/model-settings-smoke.ts';
import { startLlmUpstreamStub } from './lib/e2e-stubs.ts';
import { mockCli, withSmokeServer } from './lib/p1-smoke.ts';

import { cognitiveBrowser } from './lib/cognitive-browser.ts';

const json = JSON.stringify;

await withSmokeServer('browser', async (server, url, resources) => {
  const db = server.getDatabase()!.db;
  const model = cognitiveModel();
  const key = randomUUID();
  const password = randomUUID();
  const subscription = Promise.withResolvers<void>();
  const stub = await startLlmUpstreamStub(key, async (prompt) => {
    if (prompt.includes('Task prep-extract')) await subscription.promise;
    return model.answer(prompt);
  });
  resources.defer(() => stub.close());
  resources.defer(() => subscription.resolve());
  const launching = CdpBrowser.launch({ width: 1280, height: 800 });
  resources.defer(async () => (await launching).close());
  const browser = await launching;
  await browser.onNewDocument(`
    new MutationObserver(()=>{
      if ((location.hash.startsWith('#/books/') || location.hash.startsWith('#/import')) && /分钟|预计用时/.test(document.body?.innerText)) console.error('Unexpected duration in cognitive UI');
    }).observe(document,{childList:true,subtree:true,characterData:true});
    window.jobStreams=[];
    const originalFetch=window.fetch;
    window.fetch=async (...args)=>{
      const response=await originalFetch(...args);
      if(response.headers.get('content-type')?.includes('text/event-stream')) window.jobStreams.push(response.url);
      return response;
    };
  `);
  const {
    evaluate,
    wait,
    text,
    go,
    click,
    press,
    select,
    fill,
    answer,
    configureModel,
    importBook,
  } = cognitiveBrowser(browser);
  const openCompanion = async () => {
    await wait(
      `one('aside[aria-label="阅读侧栏"][data-state="open"]') || one('[aria-label="展开阅读侧栏"]')`,
    );
    await evaluate(`one('[aria-label="展开阅读侧栏"]')?.click()`);
    await press('伴读', `one('[aria-label="阅读侧栏内容"]')`);
  };
  const drawerButton = async (label: string, aria = '展开阅读侧栏') => {
    await wait(
      `(() => { const button = one(${json(`[aria-label="${aria}"]`)}); return !!button && button.innerText.includes(${json(label)}) && button.title.includes(${json(label)}); })()`,
    );
  };
  const start = performance.now();
  let previous = start;
  function step(title: string) {
    browser.assertZeroErrors(title);
    const now = performance.now();
    console.info(`[P1] ${title} PASS ${Math.round(now - previous)}ms`);
    previous = now;
  }
  await browser.navigate(url);
  await text('首次启动');
  await evaluate(
    `fill(label('设置密码'),${json(password)});fill(label('确认密码'),${json(password)})`,
  );
  await press('完成初始化并进入');
  await text('书架');
  await go('#/settings/access');
  await press('退出登录');
  await text('登录你的个人书房');
  await evaluate(`fill(label('访问密码'),${json(password)})`);
  await press('登录');
  await text('备课并行章节数');
  await wait(
    `label('备课并行章节数').value==='3' && !label('答题框允许粘贴').checked`,
  );
  await evaluate(`fill(label('备课并行章节数'),'2')`);
  await wait(
    `(await api('settings/cognitive')).prepMaxParallel===2 && !label('答题框允许粘贴').disabled`,
  );
  await click(`label('答题框允许粘贴')`);
  await wait(`(await api('settings/cognitive')).allowAnswerPaste===true`);
  await go('#/settings/models');
  const catalogId = await configureModel(stub.baseUrl, key);
  await fill('[aria-label="快速思考强度"]', 'high');
  await wait(
    `(await api('models/routing-defaults')).slots.find(slot=>slot.tier==='fast').reasoningLevel==='high'`,
  );
  await browser.reload();
  await wait(`one('[aria-label="管理模型 Loopback"]')`);
  await wait(`one('[aria-label="快速思考强度"]').value==='high'`);
  await wait(
    `['快速','标准','深度','视觉'].every(name=>one('[aria-label="'+name+'默认模型"]')?.dataset.value===${json('model:' + catalogId)})`,
  );
  await expandProvider(browser, 'Loopback');
  await press('已启用', 'modelRow');
  await wait(
    `one('[aria-label="快速默认模型"]')?.textContent.includes('不可用 ·')`,
  );
  await select('[aria-label="快速默认模型"]');
  await wait(`!!one('[role="option"][data-value=""]')`);
  await select('[role="option"][data-value=""]');
  await wait(
    `(await api('models/routing-defaults')).slots.find(slot=>slot.tier==='fast').catalogModelId===null`,
  );
  await press('已停用', 'modelRow');
  await wait(
    `!!one('[aria-label="快速默认模型"]') && !one('[aria-label="快速默认模型"]').matches(':disabled')`,
  );
  await select('[aria-label="快速默认模型"]');
  await wait(
    `!!one('[role="option"][data-value=${json('model:' + catalogId)}]')`,
  );
  await select(`[role="option"][data-value=${json('model:' + catalogId)}]`);
  await wait(
    `(await api('models/routing-defaults')).slots.find(slot=>slot.tier==='fast').catalogModelId===${json(catalogId)}`,
  );
  await openProviderForm(browser, 'ACP');
  await evaluate(`const form=section('ACP 本地子进程托管接入点');
    fill(label('名称',form),'Mock Agy ACP');fill(label('CLI 命令',form),${json(process.execPath)});
    fill(label('启动参数',form),${json(`${mockCli} acp`)});fill(label('acp.env',form),'MOCK_ACP_TRIGGER_GUARDRAILS=1')`);
  await press('新增 ACP 接入点');
  await press('OAuth 登录', 'acpRow');
  await wait(`!!one('a[href*="accounts.example.test"]')`);
  await evaluate(`const callback=new URL(one('a[href*="accounts.example.test"]').href).searchParams.get('redirect_uri');
    fill(one('input[placeholder*="回调 URL"]'),callback+'?code=p1-test&state=state-123')`);
  await press('完成登录');
  await wait(`acpRow.innerText.includes('已登录')`);
  await press('测试连接', 'acpRow');
  await wait(
    `has('ACP 连通成功') && has('tool_call=0') && has('已拒绝权限请求 1') && has('已拦截方法 2')`,
  );
  step('Login, settings, D9, routing and ACP');

  await importBook();
  await text('备课中');
  const bookId = String(
    db
      .prepare(
        'SELECT id FROM books WHERE allow_outbound_content=1 AND reading_goal IS NOT NULL',
      )
      .get()!.id,
  );
  const book = `books/${bookId}`;
  const prepJob = db
    .prepare("SELECT id FROM async_jobs WHERE job_type='prep'")
    .get()!.id;
  await wait(
    `window.jobStreams.some(path=>path.endsWith('/${prepJob}/events'))`,
  );
  subscription.resolve();
  await text('已备课');
  await wait(
    `(await api('${book}/prep')).chapters[0].chapterPrepState.status==='ready'`,
  );
  for (const task of [
    'prep-extract',
    'prep-structure',
    'prep-questions',
    'prep-qc',
    'prep-companion-lesson',
    'prep-qc-companion-lesson',
  ] as const)
    assert(model.hits[task] > 0);
  const chapterRow = db
    .prepare(
      'SELECT chapter_id AS id, companion_lesson_json FROM chapter_prep_states WHERE book_id=? AND companion_lesson_json IS NOT NULL LIMIT 1',
    )
    .get(bookId) as { id: string; companion_lesson_json: string } | undefined;
  assert(chapterRow, 'expected a persisted companion lesson');
  const lesson = JSON.parse(chapterRow.companion_lesson_json) as {
    lessonVersion: number;
    orderedClusterIds: string[];
    clusters: Record<string, unknown>;
  };
  assert.equal(lesson.lessonVersion, 1);
  assert.equal(lesson.orderedClusterIds.length, 2);
  assert.equal(Object.keys(lesson.clusters).length, 2);
  // Seed a verified one-hop prerequisite object and L2 edge for the jump-in bridge.
  const targetCluster = db
    .prepare(
      'SELECT child_object_ids_json FROM argument_clusters WHERE book_id=? AND claim=?',
    )
    .get(bookId, '提取后反馈帮助纠错。') as
    { child_object_ids_json: string } | undefined;
  assert(targetCluster);
  const targetObjectId = (
    JSON.parse(targetCluster.child_object_ids_json) as string[]
  )[0]!;
  const pageOneText = (
    db
      .prepare(
        'SELECT canonical_text AS text FROM book_pages WHERE book_id=? AND physical_page=1',
      )
      .get(bookId) as { text: string }
  ).text;
  const prereqAnchor = {
    kind: 'quote',
    physicalPage: 1,
    printedPage: '1',
    layerType: 'native',
    startOffset: 0,
    endOffset: pageOneText.length,
    quote: pageOneText,
    contextBefore: '',
    contextAfter: '',
  };
  db.prepare(
    `INSERT INTO knowledge_objects (id,book_id,chapter_id,chapter_seq,object_type,statement,anchors_json,status,importance,is_orphaned,state_version,created_at,updated_at)
     VALUES ('e2e-prereq-object',?,?,?,'concept','先修知识点：提取练习',?,'candidate',4,0,1,?,?)`,
  ).run(
    bookId,
    chapterRow.id,
    99,
    JSON.stringify([prereqAnchor]),
    '2026-12-29T00:00:00.000Z',
    '2026-12-29T00:00:00.000Z',
  );
  db.prepare(
    `INSERT INTO knowledge_edges (id,book_id,layer,source_id,target_id,edge_type,evidence_anchor_json,created_at)
     VALUES ('e2e-prereq-edge',?,'l2','e2e-prereq-object',?,'dependency',?,?)`,
  ).run(
    bookId,
    targetObjectId,
    JSON.stringify(prereqAnchor),
    '2026-12-29T00:00:00.000Z',
  );
  db.prepare('UPDATE runtime_settings SET per_book_ratio=1 WHERE id=1').run();
  step('Import and SSE preparation with companion lesson');

  await browser.setViewport(1280, 800);
  await press('进入阅读工作台');
  await wait(
    `!!one('article[data-physical-page="1"] .qiandu-pdf-stage canvas') && !!one('form[title*="物理页"]')`,
  );
  await drawerButton('伴读');
  await openCompanion();
  await wait(
    `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open' && !!one('[data-companion-create-thread]') && !one('[data-companion-mode-switch]') && !one('nav[aria-label="本章伴读阶段"]') && !one('[data-cluster-tab]') && !has('经典表单')`,
  );
  await select('[data-companion-create-thread]');
  await wait(
    `!!one('[data-companion-thread-title]') && !!one('[data-companion-contradiction-map]') && !!one('[data-companion-stance="A"]') && !!one('[data-companion-stance="B"]') && !!one('[data-companion-stance="skip"]') && has('怎样让学过的内容真正留在长期记忆里？') && has('读起来顺畅就说明已经掌握') && has('要记住一段新材料，你平时更常怎么做？')`,
  );
  await wait(
    `one('[data-companion-progress]')?.innerText.includes('论点 0/2')`,
  );
  await select('[data-companion-stance="A"]');
  await wait(
    `all('[data-companion-message-kind="prediction"]').length === 1 && one('[data-companion-progress]')?.innerText.includes('论点 1/2') && has('预测一下')`,
  );
  // Stateless interjection leaves the mainline cursor untouched.
  await answer('伴读输入', '为什么主动回忆更有效？');
  await press('发送');
  await wait(
    `!!one('[data-companion-message-kind="interjection_q"]') && !!one('[data-companion-message-kind="interjection_a"]') && one('[data-companion-progress]')?.innerText.includes('论点 1/2') && all('[data-companion-confirm-card]').length === 0`,
  );
  assert(model.hits['companion-interjection'] > 0);
  await answer('伴读输入', '我猜反复朗读就能记住。');
  await press('发送');
  await wait(
    `!!one('[data-companion-message-kind="reading_task"]') && !!one('[data-companion-read-done]') && !!one('[data-companion-reading-jump]') && !!one('[data-companion-temp-coach-explain]') && !!one('[data-companion-read-skip]') && all('[data-active-beat-highlight]').length === 2 && !!one('[data-active-beat-track]') && !one('[data-cluster-bracket]') && !one('[data-cluster-edge]')`,
  );
  const highlightPages = await evaluate<string[]>(
    `return all('[data-active-beat-highlight]').map((el) => el.closest('[data-physical-page]')?.getAttribute('data-physical-page') ?? '')`,
  );
  assert.deepEqual(highlightPages.sort(), ['1', '2']);
  const readingBarText = await evaluate<string>(
    `return one('[data-companion-reading-bar]').innerText`,
  );
  assert(readingBarText.includes('跳转起点 P.1 ↗'));
  assert(readingBarText.includes('我读完了'));
  assert(readingBarText.includes('这段你直接讲'));
  assert(readingBarText.includes('跳过'));

  // Narrow layout: 4px active-beat edge bar and 45% bottom drawer.
  await browser.setViewport(720, 900);
  await wait(
    `one('[data-reader-sidebar-layout="bottom-drawer"]') && one('[data-mobile-three-snap-drawer]')?.getBoundingClientRect().height === 405 && one('[data-active-beat-edge]')?.getBoundingClientRect().width === 4 && !!one('nav[aria-label="本段阅读进度"]')`,
  );
  await browser.setViewport(1280, 800);
  await wait(
    `one('[data-reader-sidebar-layout="right-docked"]') && all('[data-active-beat-highlight]').length === 2`,
  );
  step(
    'Companion opening, interjection, beat highlight and narrow 4px/45% drawer',
  );

  await select('[data-companion-read-done]');
  await wait(
    `all('[data-companion-message-kind="debrief"]').length === 1 && all('[data-companion-message-kind="challenge"]').length === 1 && !!one('[data-companion-challenge="cluster"]') && !one('[data-active-beat-highlight]') && !one('[data-active-beat-track]')`,
  );
  await answer('伴读输入', '主动练习能巩固记忆，提取后的反馈能纠正错误。');
  await press('发送');
  await wait(
    `!!one('[data-companion-confirm-card="pending"]') && !one('[data-companion-confirm-point]') && one('[data-companion-confirm-expanded]')?.getAttribute('data-companion-confirm-expanded') === 'false'`,
  );
  await select('[data-companion-confirm-toggle]');
  await wait(
    `all('[data-companion-confirm-point]').length === 3 && one('[data-companion-confirm-expanded]')?.getAttribute('data-companion-confirm-expanded') === 'true'`,
  );
  await select(
    '[data-companion-confirm-point] [data-companion-adjust="downgrade_one"]',
  );
  await wait(`has('已调整 1 点')`);
  await select('[data-companion-confirm-primary]');
  await wait(
    `!!one('[data-companion-confirm-card="confirmed"]') && all('[data-companion-message-kind="prediction"]').length === 2 && one('[data-companion-progress]')?.innerText.includes('论点 2/2')`,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM knowledge_objects WHERE status='judged'",
      )
      .get()!.n,
    3,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM review_items WHERE last_rating='hard'",
      )
      .get()!.n,
    1,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM review_items WHERE last_rating='good'",
      )
      .get()!.n,
    2,
  );
  const answerModes = () =>
    (
      db
        .prepare(
          "SELECT answer_mode AS mode FROM learning_events WHERE book_id=? AND event_type='checkpoint' AND confirmed_at IS NOT NULL ORDER BY rowid",
        )
        .all(bookId) as Array<{ mode: string }>
    ).map((row) => ({ mode: row.mode }));
  assert.deepEqual(answerModes(), [{ mode: 'free_text' }]);
  assert(model.hits['companion-grade'] > 0);
  step(
    'Cluster challenge, collapsed inline confirm card, D45 downgrade and FSRS write',
  );

  // Arbitrary-page jump-in with one-hop prerequisite JumpCard.
  await select('[aria-label="下一页"]');
  await wait(`!!one('form[title*="物理页 2 /"]')`);
  await select('[aria-label="下一页"]');
  await wait(`!!one('form[title*="物理页 3 /"]')`);
  await select('[data-companion-jump-current-page]');
  await wait(
    `!!one('[data-companion-message-kind="jump_in"]') && !!one('[data-companion-prerequisites]') && one('[data-companion-prerequisite-state="unlearned"]')?.innerText.includes('先修知识点') && !!one('[data-companion-message-kind="jump_in"] a[href*="#/books/${bookId}/read?page=1"]') && has('前文知识点速览') && has('未学过 · 先铺垫') && has('从当前位置切入')`,
  );
  const prereqText = await evaluate<string>(
    `return one('[data-companion-prerequisites]').innerText`,
  );
  assert(prereqText.includes('先修知识点：提取练习'));
  const jumpCardText = await evaluate<string>(
    `return one('[data-companion-message-kind="jump_in"] a[href*="#/books/${bookId}/read?page=1"]').innerText`,
  );
  assert(jumpCardText.includes('Active recall'));
  await wait(
    `all('[data-companion-message-kind="prediction"]').length === 3 && one('[data-companion-progress]')?.innerText.includes('论点 2/2')`,
  );

  // Dual track: switch to AI 脚手架讲书 (coach_explain) and verify reveal JumpCard.
  await select('[data-companion-track-mode="coach_explain"]');
  await wait(
    `one('[data-companion-track-mode="coach_explain"]')?.getAttribute('aria-pressed') === 'true' && (await api('${book}/companion/threads')).threads[0].cursor.trackMode === 'coach_explain'`,
  );
  await answer('伴读输入', '请直接讲这一段');
  await press('发送');
  await wait(
    `!!one('[data-companion-message-kind="debrief"] a[href="#/books/${bookId}/read?page=3"]') && all('[data-companion-message-kind="challenge"]').length === 2 && has('对撞揭底')`,
  );
  await answer('伴读输入', '提取后的反馈能帮助纠正错误。');
  await press('发送');
  await wait(
    `!!one('[data-companion-confirm-card="pending"]') && !one('[data-companion-confirm-card="pending"] [data-companion-confirm-point]')`,
  );
  // Light mode lowers the load: rescue is skipped and closing keeps one optional If-Then.
  await select('[data-companion-light-mode]');
  await wait(
    `one('[data-companion-light-mode]')?.getAttribute('aria-pressed') === 'true' && (await api('${book}/companion/threads')).threads[0].cursor.intensity === 'light'`,
  );
  await select(
    '[data-companion-confirm-card="pending"] [data-companion-confirm-primary]',
  );
  await wait(
    `all('[data-companion-confirm-card="confirmed"]').length === 2 && !!one('[data-companion-message-kind="closing"]') && !!one('[data-companion-if-then-skip]') && !one('[data-companion-challenge="rescue"]') && has('把这一章用进你的日常')`,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM knowledge_objects WHERE status='judged'",
      )
      .get()!.n,
    6,
  );
  assert.deepEqual(answerModes(), [
    { mode: 'free_text' },
    { mode: 'coach_guided' },
  ]);
  step('Jump-in prerequisite, coach_explain reveal and light mode');

  const intention = '如果读完一段，我就合上书回忆一次。';
  await answer('伴读输入', intention);
  await press('发送');
  await wait(
    `!!one('[data-companion-takeaway]') && one('[data-companion-takeaway]').innerText.includes('已记入收获清单：提取练习') && !!one('[data-companion-continuation-bar]') && has('已读到全书最后一章')`,
  );
  assert(model.hits['companion-milestone'] > 0);
  const takeawayRow = db
    .prepare(
      "SELECT takeaway_json, answer_text FROM learning_events WHERE book_id=? AND event_type='post_apply' ORDER BY rowid DESC LIMIT 1",
    )
    .get(bookId) as { takeaway_json: string; answer_text: string } | undefined;
  assert(takeawayRow);
  const takeaway = JSON.parse(takeawayRow.takeaway_json) as {
    kind: string;
    title: string;
    body: string;
  };
  assert.equal(takeaway.kind, 'if_then');
  assert.equal(takeaway.title, '提取练习');
  assert.equal(takeaway.body, intention);
  assert.equal(takeawayRow.answer_text, intention);
  const milestoneRow = db
    .prepare(
      'SELECT milestone_digests_json FROM companion_threads WHERE book_id=? LIMIT 1',
    )
    .get(bookId) as { milestone_digests_json: string };
  assert(JSON.parse(milestoneRow.milestone_digests_json).length >= 1);

  await go('#/' + book);
  await wait(
    `!!one('[data-book-takeaways-section]') && one('[data-book-takeaways-section]').innerText.includes(${json(intention)}) && one('[data-book-takeaways-section]').innerText.includes('行动意图（if-then）')`,
  );
  const verifyLearningRecords = () =>
    wait(
      `!!section('学习记录') && section('学习记录').innerText.includes(${json(intention)}) && !section('学习记录').querySelector('input,textarea')`,
    );
  await verifyLearningRecords();

  const preservationSnapshot = (includeClusters: boolean) => ({
    events: db
      .prepare('SELECT * FROM learning_events WHERE book_id=? ORDER BY id')
      .all(bookId),
    knowledgeObjects: db
      .prepare(
        "SELECT id,status,statement FROM knowledge_objects WHERE book_id=? AND id<>'e2e-prereq-object' ORDER BY id",
      )
      .all(bookId),
    reviewItems: db
      .prepare('SELECT * FROM review_items WHERE book_id=? ORDER BY id')
      .all(bookId),
    reviewLogs: db
      .prepare('SELECT * FROM review_logs WHERE book_id=? ORDER BY id')
      .all(bookId),
    ...(includeClusters
      ? {
          clusters: db
            .prepare(
              'SELECT id,claim FROM argument_clusters WHERE book_id=? ORDER BY id',
            )
            .all(bookId),
        }
      : {}),
  });
  const beforeKeepHistory = preservationSnapshot(false);
  assert(beforeKeepHistory.events.length >= 3);
  const hitsBeforeKeepHistory = {
    extract: model.hits['prep-extract'],
    questions: model.hits['prep-questions'],
    qc: model.hits['prep-qc'],
  };
  await press('重跑备课');
  await text('仅重新出题');
  await text('只重跑结构与出题');
  await text('保留学习历史重跑');
  await text('清空历史重跑');
  await select('input[name=strategy][value=keep_history]');
  await press('保留并重跑');
  await wait(
    `(await api('${book}/prep')).latestPrepJob.id!=='${prepJob}' && (await api('${book}/prep')).prepStatus==='completed'`,
  );
  await text('已备课');
  assert.equal(model.hits['prep-extract'], hitsBeforeKeepHistory.extract + 1);
  assert.equal(
    model.hits['prep-questions'],
    hitsBeforeKeepHistory.questions + 1,
  );
  assert.equal(model.hits['prep-qc'], hitsBeforeKeepHistory.qc + 1);
  assert.deepEqual(preservationSnapshot(false), beforeKeepHistory);
  await browser.reload();
  await verifyLearningRecords();
  step('Prep rerun keep_history preserves learning history');

  const beforeQuestionsOnly = preservationSnapshot(true);
  const hitsBeforeQuestionsOnly = {
    extract: model.hits['prep-extract'],
    structure: model.hits['prep-structure'],
    questions: model.hits['prep-questions'],
    qc: model.hits['prep-qc'],
  };
  const previousJobId = await evaluate<string>(
    `return (await api('${book}/prep')).latestPrepJob.id`,
  );
  await press('重跑备课');
  await text('仅重新出题');
  await text('保留学习历史重跑');
  await select('input[name=strategy][value=questions_only]');
  await press('仅重新出题');
  await wait(
    `(await api('${book}/prep')).latestPrepJob.id!=='${previousJobId}' && (await api('${book}/prep')).prepStatus==='completed'`,
  );
  await text('已备课');
  assert.equal(model.hits['prep-extract'], hitsBeforeQuestionsOnly.extract);
  assert.equal(model.hits['prep-structure'], hitsBeforeQuestionsOnly.structure);
  assert(model.hits['prep-questions'] > hitsBeforeQuestionsOnly.questions);
  assert(model.hits['prep-qc'] > hitsBeforeQuestionsOnly.qc);
  assert.deepEqual(preservationSnapshot(true), beforeQuestionsOnly);
  await browser.reload();
  await verifyLearningRecords();
  step('Prep rerun questions_only through PrepRerunDialog');

  await go('#/review');
  await wait(
    `has('近期复习计划') && all('[data-upcoming-status="judged"]').length === 6 && !!one('[aria-label="未来 7 天"]') && has('预计复习') && document.documentElement.scrollWidth <= innerWidth`,
  );
  step('If-Then takeaway, learning records and review center scheduling');

  await go('#/settings/access');
  await press('AI 已开启（点击关闭）');
  await text('AI 已关闭（点击开启）');
  const chatRequestsBeforeReadOnly = stub.getChatRequestCount();
  const companionMessagesBeforeReadOnly = (
    db
      .prepare(
        'SELECT count(*) AS n FROM companion_messages m JOIN companion_threads t ON t.id=m.thread_id WHERE t.book_id=?',
      )
      .get(bookId) as { n: number }
  ).n;
  const threadRowsBeforeReadOnly = db
    .prepare('SELECT * FROM companion_threads WHERE book_id=? ORDER BY id')
    .all(bookId);
  await go(`#/${book}/read`);
  await wait(`!!one('.qiandu-zen-workbench')`);
  await browser.reload();
  await openCompanion();
  await wait(
    `has('安静阅读') && has('全局 AI 已关闭') && !has('ai_off') && !has('book_not_authorized') && has('仍可阅读原文和记录笔记') && !!one('.textLayer span') && !!one('[data-companion-thread-title]') && has('把这一章用进你的日常') && one('[aria-label="伴读输入"]')?.disabled === true && one('[data-companion-new-thread]')?.disabled === true`,
  );
  const readOnlyControls = await evaluate<{
    backtrack: boolean;
    rename: boolean;
    remove: boolean;
    input: boolean;
  }>(
    `return { backtrack: all('[data-companion-backtrack]').length > 0 && all('[data-companion-backtrack]').every((button) => button.disabled), rename: one('[data-companion-rename-start]')?.disabled === true, remove: one('[data-companion-delete-thread]')?.disabled === true, input: one('[aria-label="伴读输入"]')?.disabled === true };`,
  );
  assert.deepEqual(readOnlyControls, {
    backtrack: true,
    rename: true,
    remove: true,
    input: true,
  });
  await select('[data-companion-overview-toggle]');
  await wait(
    `!!one('[data-companion-overview-drawer="true"]') && !!one('[data-companion-overview-clusters="true"]') && has('论点进度') && one('[data-companion-synthesis-open]')?.disabled === true`,
  );
  assert.equal(stub.getChatRequestCount(), chatRequestsBeforeReadOnly);
  assert.equal(
    (
      db
        .prepare(
          'SELECT count(*) AS n FROM companion_messages m JOIN companion_threads t ON t.id=m.thread_id WHERE t.book_id=?',
        )
        .get(bookId) as { n: number }
    ).n,
    companionMessagesBeforeReadOnly,
  );
  assert.deepEqual(
    db
      .prepare('SELECT * FROM companion_threads WHERE book_id=? ORDER BY id')
      .all(bookId),
    threadRowsBeforeReadOnly,
  );
  await press('笔记', `one('[aria-label="阅读侧栏内容"]')`);
  await wait(`!one('[data-cluster-bracket]') && !one('[data-cluster-edge]')`);
  await select('[data-sidebar-chapter-thought]');
  await fill('textarea[data-note-editor]', '本地阅读记录');
  await wait(
    `(await api('${book}/notes')).notes.some(note=>note.body==='本地阅读记录')`,
  );
  step('AI off, local PDF and notes');
  for (const task of [
    'prep-extract',
    'prep-structure',
    'prep-questions',
    'prep-qc',
    'prep-companion-lesson',
    'prep-qc-companion-lesson',
    'companion-coach',
    'companion-grade',
    'companion-interjection',
    'companion-milestone',
  ] as const)
    assert(model.hits[task] > 0, task);
  console.info(
    '[P1] elapsed',
    Math.round(performance.now() - start),
    'ms, HTTP',
    stub.getChatRequestCount(),
    model.hits,
  );
});
