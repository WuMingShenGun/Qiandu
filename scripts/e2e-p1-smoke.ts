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
    closeSidebar,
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
  ] as const)
    assert(model.hits[task] > 0);
  step('Import and SSE preparation');

  await browser.setViewport(1280, 800);
  await press('进入阅读工作台');
  await drawerButton('伴读');
  await wait(`(() => {
    const page = one('article[data-physical-page="1"]');
    const brackets = page ? [...page.querySelectorAll('[data-cluster-bracket]')] : [];
    const badge = page?.querySelector('[data-cluster-badge]');
    if (brackets.length !== 1 || !badge) return false;
    const rect = badge.getBoundingClientRect();
    const workbench = one('.qiandu-zen-workbench').getBoundingClientRect();
    return badge.textContent.trim() === '簇 1' && brackets[0].title === '论点 1 范围 · 点击查看本部分伴读' && brackets[0].getAttribute('aria-label') === '查看论点 1 对应部分伴读' && brackets[0].dataset.clusterNumber === '1' && rect.width > 0 && rect.height > 0 && rect.left >= workbench.left - 0.5 && rect.right <= workbench.right + 0.5 && rect.right <= innerWidth;
  })()`);
  await select('[aria-label="自由对话"]');
  await wait(
    `!!one('[data-dialogue-host="sidebar"]') && !!one('[aria-label="阅读侧栏"]') && !one('[data-dialogue-drawer]') && one('[data-sidebar-tab="dialogue"]')?.getAttribute('aria-pressed') === 'true' && !!one('[aria-label="对话模型"]')`,
  );
  await wait(
    `one('[aria-label="对话模型"]').selectedOptions[0].textContent === 'e2e-chat-model（默认） · Loopback' && one('[aria-label="推理强度"]').selectedOptions[0].textContent === '推理 · 默认（中）' && !one('[aria-label="推理强度"]').matches(':disabled')`,
  );
  await wait(`(() => {
    const drawer = one('[data-dialogue-host="sidebar"]');
    const bounds = drawer.getBoundingClientRect();
    const selects = [one('[aria-label="对话模型"]'), one('[aria-label="推理强度"]')];
    return selects.every((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width >= 80 && rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && rect.right <= innerWidth + 0.5;
    }) && drawer.scrollWidth <= drawer.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
  })()`);
  await select('[aria-label="关闭对话"]');
  await wait(
    `!one('[data-dialogue-drawer]') && !one('aside[aria-label="阅读侧栏"][data-state="open"]')`,
  );
  await openCompanion();
  await drawerButton('伴读', '收起阅读侧栏');
  await wait(
    `has('猜错不计分') && !one('[data-cluster-bracket]') && !one('[data-cluster-edge]')`,
  );
  await wait(
    `!!one('aside[aria-label="阅读侧栏"] textarea[aria-label="预问 1"]')`,
  );
  const preReadingBaseFontSize = await evaluate<number>(
    `return parseFloat(getComputedStyle(one('aside[aria-label="阅读侧栏"] textarea[aria-label="预问 1"]')).fontSize)`,
  );
  await select(
    'aside[aria-label="阅读侧栏"] [data-sidebar-font-size-action="increase"]',
  );
  await wait(
    `document.documentElement.dataset.sidebarFontSize === 'lg' && localStorage.getItem('qiandu:sidebar-font-size:v1') === 'lg' && one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-label]').textContent === '大' && parseFloat(getComputedStyle(one('aside[aria-label="阅读侧栏"] textarea[aria-label="预问 1"]')).fontSize) > ${preReadingBaseFontSize}`,
  );
  await press('笔记', `one('[aria-label="阅读侧栏内容"]')`);
  await wait(
    `!!one('[aria-label="阅读侧栏内容"] button[aria-pressed="true"]') && one('[aria-label="阅读侧栏内容"] button[aria-pressed="true"]').innerText.includes('笔记') && !one('[data-cluster-bracket]') && !one('[data-cluster-edge]')`,
  );
  await press('伴读', `one('[aria-label="阅读侧栏内容"]')`);
  await wait(
    `has('猜错不计分') && !has('查看原文依据') && !one('aside[aria-label="阅读侧栏"] figure')`,
  );
  await answer('本章目标', '理解记忆机制');
  await press('保存本章目标');
  const guess = '我猜反复阅读就能记住';
  await answer('预问 1', guess);
  await press('提交猜测');
  await wait(
    `has('我的猜测') && !has('查看原文依据') && !one('aside[aria-label="阅读侧栏"] figure')`,
  );
  await closeSidebar();
  await select('[aria-label="下一页"]');
  await wait(`!!one('form[title*="物理页 2 /"]')`);
  await wait(`(() => {
    const brackets = all('[data-cluster-bracket]');
    const badges = all('[data-cluster-badge]');
    return brackets.length > 0 && brackets.every((el) => el.dataset.clusterNumber === '1') && badges.length > 0 && badges.every((el) => el.textContent.trim() === '簇 1') && !one('article[data-physical-page="3"] [data-cluster-bracket]') && one('article[data-physical-page="2"]').querySelectorAll('[data-cluster-bracket]').length === 1;
  })()`);
  await select('article[data-physical-page="2"] [data-cluster-bracket]');
  await text('如何巩固记忆？');
  await wait(`(() => {
    const brackets = all('[data-cluster-bracket]');
    const badges = all('[data-cluster-badge]');
    return !!one('aside[aria-label="阅读侧栏"]') && !!one('form[title*="物理页 2 /"]') && !one('[data-reader-jump-highlight]') && brackets.length > 0 && brackets.every((el) => el.dataset.clusterNumber === '1') && badges.length > 0 && badges.every((el) => el.textContent.trim() === '簇 1') && all('[data-cluster-edge]').length === 1 && one('[aria-label="本章论证簇进度"] [data-cluster-badge]').textContent.trim() === '簇 1';
  })()`);
  await closeSidebar();
  await wait(`!!one('form[title*="物理页 2 /"]')`);
  await text('本簇检查点就绪');
  assert(
    await evaluate<boolean>(
      `return !one('[role=dialog][data-state="open"]') && !one('aside[aria-label="阅读侧栏"][data-state="open"]')`,
    ),
  );
  await press('开始回顾');
  await wait(
    `one('[aria-label="判定模型"]').selectedOptions[0].textContent === 'e2e-chat-model（默认） · Loopback' && one('[aria-label="推理强度"]').selectedOptions[0].textContent === '推理 · 默认（中）' && !one('[aria-label="推理强度"]').matches(':disabled')`,
  );
  await evaluate(
    `one('aside[aria-label="阅读侧栏"] [role=separator]').dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}))`,
  );
  await wait(`one('aside[aria-label="阅读侧栏"]').style.width === '280px'`);
  await wait(`(() => {
    const aside = one('aside[aria-label="阅读侧栏"]');
    const bounds = aside.getBoundingClientRect();
    const selects = [one('[aria-label="判定模型"]'), one('[aria-label="推理强度"]')];
    return selects.every((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width >= 80 && rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && rect.right <= innerWidth + 0.5;
    }) && aside.scrollWidth <= aside.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
  })()`);
  await wait(`(() => {
    const stem = one('[data-checkpoint-stem]');
    const root = stem?.firstElementChild;
    const aside = one('aside[aria-label="阅读侧栏"]');
    if (!stem || !root || !aside) return false;
    const style = getComputedStyle(root);
    const rect = stem.getBoundingClientRect();
    const bounds = aside.getBoundingClientRect();
    return !!one('section[aria-label="簇 1 · 检查点"]') && has('跳转至对应部分起点') && /覆盖 \\d+ 个知识点/.test(document.body.innerText) && has('如何巩固记忆？') && !has('主动回忆能巩固记忆。') && !has('本簇核心主张') && !one('[data-cluster-claim]') && Number(style.fontWeight) >= 600 && parseFloat(style.fontSize) >= 15.5 && rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && aside.scrollWidth <= aside.clientWidth + 1;
  })()`);
  const desktopLgStemFontSize = await evaluate<number>(
    `return parseFloat(getComputedStyle(one('[data-checkpoint-stem] > div')).fontSize)`,
  );
  await select(
    'aside[aria-label="阅读侧栏"] [data-sidebar-font-size-action="increase"]',
  );
  await wait(
    `document.documentElement.dataset.sidebarFontSize === 'xl' && localStorage.getItem('qiandu:sidebar-font-size:v1') === 'xl' && one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-label]').textContent === '特大' && one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-action="increase"]').disabled && parseFloat(getComputedStyle(one('[data-checkpoint-stem] > div')).fontSize) > ${desktopLgStemFontSize}`,
  );
  await wait(`(() => {
    const aside = one('aside[aria-label="阅读侧栏"]');
    const bounds = aside.getBoundingClientRect();
    const controls = [...aside.querySelectorAll('button, select')];
    return document.documentElement.dataset.sidebarFontSize === 'xl' && aside.scrollWidth <= aside.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1 && controls.every((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return true;
      const clipped = el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2 && !['hidden', 'auto'].includes(getComputedStyle(el).overflowX);
      return rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && rect.right <= innerWidth + 0.5 && !clipped;
    });
  })()`);
  const desktopXlStemFontSize = await evaluate<number>(
    `return parseFloat(getComputedStyle(one('[data-checkpoint-stem] > div')).fontSize)`,
  );
  await fill('[aria-label="推理强度"]', 'high');
  await wait(
    `(() => { const saved = JSON.parse(sessionStorage.getItem('qiandu:checkpoint-model:${bookId}') ?? 'null'); return saved?.reasoningLevel === 'high' && !saved?.model && one('[aria-label="判定模型"]').value === '' && one('[aria-label="推理强度"]').value === 'high'; })()`,
  );
  const overrideStart = stub.getChatRequests().length;
  await press('方向提示');
  await text('想想提取练习');
  await answer('检查点回答', '用练习主动回忆');
  await press('提交回答');
  await wait(
    `has('逐点调整') && has('本簇核心主张') && has('主动回忆能巩固记忆。') && !!one('[data-cluster-claim]')`,
  );
  const overrideRequests = stub.getChatRequests().slice(overrideStart);
  assert(overrideRequests.length > 0);
  for (const request of overrideRequests) {
    assert.equal(request.model, 'e2e-chat-model');
    assert.equal(request.reasoning_effort, 'high');
  }
  await browser.reload();
  await wait(
    `has('逐点调整') && all('[data-point]').length===3 && has('定位原文') && has('本簇核心主张') && has('主动回忆能巩固记忆。') && !!one('[data-cluster-claim]') && all('[aria-pressed=true]').some(el=>el.innerText.includes('伴读'))`,
  );
  await wait(
    `document.documentElement.dataset.sidebarFontSize === 'xl' && localStorage.getItem('qiandu:sidebar-font-size:v1') === 'xl' && one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-label]')?.textContent === '特大' && one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-action="increase"]')?.disabled === true && Math.abs(parseFloat(getComputedStyle(one('[data-checkpoint-stem] > div')).fontSize) - ${desktopXlStemFontSize}) < 0.2`,
  );
  const order = () =>
    evaluate<string[]>(`return all('[data-point]').map(el=>el.dataset.point)`);
  const judged = await order();
  await press('逐点调整');
  await press('下调一档', `one('[data-point]')`);
  await wait(`has('已调整 1 点') && !has('正在重算')`);
  assert.deepEqual(await order(), judged);
  await press('就这样');
  await wait(
    `has('已作答 · 判定已确认') && has('本簇核心主张') && has('主动回忆能巩固记忆。') && !!one('[data-cluster-claim]')`,
  );
  assert(
    !(await evaluate<boolean>(`return !!one('[aria-label="检查点回答"]')`)),
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM review_items WHERE last_rating='hard'",
      )
      .get()!.n,
    1,
  );
  step('Desktop pre-reading, cue, refresh and D45');

  await closeSidebar();
  await browser.setViewport(720, 900);
  await drawerButton('伴读');
  await wait(
    `one('[aria-label="本章论证簇进度"]').getBoundingClientRect().width===4 && all('[data-cluster-edge]').length===1 && one('[data-cluster-edge]').dataset.clusterNumber==='1' && one('[aria-label="本章论证簇进度"] [data-cluster-badge]').textContent.trim()==='簇 1' && (() => { const rect = one('[aria-label="本章论证簇进度"] [data-cluster-badge]').getBoundingClientRect(); return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth + 0.5; })() && !!one('[aria-label="查看论点 1 对应部分伴读"]') && one('[aria-label="查看论点 1 对应部分伴读"]').title === '论点 1 范围 · 点击查看本部分伴读' && !one('[aria-label="查看论点 2 对应部分伴读"]')`,
  );
  await select('[aria-label="下一页"]');
  await wait(
    `!!one('form[title*="物理页 3 /"]') && all('[data-cluster-edge]').length===1 && one('[data-cluster-edge]').dataset.clusterNumber==='2' && one('[aria-label="本章论证簇进度"] [data-cluster-badge]').textContent.trim()==='簇 2' && !!one('[aria-label="查看论点 2 对应部分伴读"]') && one('[aria-label="查看论点 2 对应部分伴读"]').title === '论点 2 范围 · 点击查看本部分伴读' && !one('[aria-label="查看论点 1 对应部分伴读"]')`,
  );
  await select('[aria-label="查看论点 2 对应部分伴读"]');
  await text('如何纠正错误？');
  await wait(
    `one('[data-reader-sidebar-layout="bottom-drawer"]').style.height==='45dvh'`,
  );
  await wait(
    `has('如何纠正错误？') && !!one('section[aria-label="簇 2 · 检查点"]') && has('跳转至对应部分起点') && !one('[data-reader-jump-highlight]') && !has('提取后反馈帮助纠错。') && !has('本簇核心主张') && !one('[data-cluster-claim]')`,
  );
  await wait(`(() => {
    const stem = one('[data-checkpoint-stem]');
    const root = stem?.firstElementChild;
    const aside = one('aside[aria-label="阅读侧栏"]');
    if (!stem || !root || !aside) return false;
    const style = getComputedStyle(root);
    const rect = stem.getBoundingClientRect();
    const bounds = aside.getBoundingClientRect();
    return Number(style.fontWeight) >= 600 && parseFloat(style.fontSize) >= 15.5 && rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && aside.scrollWidth <= aside.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
  })()`);
  await wait(`(() => {
    const aside = one('aside[aria-label="阅读侧栏"]');
    const bounds = aside.getBoundingClientRect();
    const controls = [...aside.querySelectorAll('button, select')];
    return document.documentElement.dataset.sidebarFontSize === 'xl' && aside.scrollWidth <= aside.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1 && one('aside[aria-label="阅读侧栏"] [data-sidebar-font-size-action="increase"]').disabled === true && controls.every((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return true;
      const clipped = el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2 && !['hidden', 'auto'].includes(getComputedStyle(el).overflowX);
      return rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && rect.right <= innerWidth + 0.5 && !clipped;
    });
  })()`);
  await wait(
    `one('[aria-label="判定模型"]').value === '' && one('[aria-label="推理强度"]').value === 'high' && one('[aria-label="判定模型"]').selectedOptions[0].textContent === 'e2e-chat-model（默认） · Loopback' && one('[aria-label="推理强度"]').selectedOptions[0].textContent === '推理 · 高' && one('[aria-label="推理强度"]').options[0].textContent === '推理 · 默认（中）'`,
  );
  await wait(`(() => {
    const aside = one('aside[aria-label="阅读侧栏"]');
    const bounds = aside.getBoundingClientRect();
    const selects = [one('[aria-label="判定模型"]'), one('[aria-label="推理强度"]')];
    return selects.every((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width >= 80 && rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && rect.right <= innerWidth + 0.5;
    }) && aside.scrollWidth <= aside.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
  })()`);
  await evaluate(
    `one('aside [role=separator]').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}))`,
  );
  await wait(`one('aside[role=dialog]').style.height==='96dvh'`);
  await press('直接给我讲清楚');
  await wait(
    `has('已救援') && has('反馈能够纠正') && has('本簇核心主张') && has('提取后反馈帮助纠错。') && !!one('[data-cluster-claim]') && one('aside[aria-label="阅读侧栏"]').scrollWidth <= one('aside[aria-label="阅读侧栏"]').clientWidth + 1 && !button('提交回答')`,
  );
  const reviews = () =>
    db
      .prepare(
        "SELECT knowledge_object_id AS id,json_extract(fsrs_state_json,'$.reps') AS reps FROM review_items ORDER BY rowid",
      )
      .all();
  assert.deepEqual(
    reviews()
      .map((row) => row.id)
      .sort(),
    judged.toSorted(),
  );
  await wait(
    `all('[data-cluster-edge]').length===1 && one('[data-cluster-edge]').dataset.clusterNumber==='2' && one('[aria-label="本章论证簇进度"] [data-cluster-badge]').textContent.trim()==='簇 2'`,
  );
  await select('[data-cluster-tab="1"]');
  await wait(
    `!!one('form[title*="物理页 3 /"]') && !one('[data-reader-jump-highlight]') && !!one('aside[data-reader-sidebar-layout="bottom-drawer"]') && !!one('[data-cluster-tab="1"][aria-pressed="true"]') && !!one('section[aria-label="簇 1 · 检查点"]')`,
  );
  await wait(
    `all('[data-cluster-edge]').length===1 && one('[data-cluster-edge]').dataset.clusterNumber==='1' && one('[aria-label="本章论证簇进度"] [data-cluster-badge]').textContent.trim()==='簇 1'`,
  );
  await select('[aria-label="上一页"]');
  await wait(
    `!!one('form[title*="物理页 2 /"]') && !one('[data-reader-jump-highlight]')`,
  );
  await evaluate(`return new Promise((resolve) => setTimeout(resolve, 150))`);
  const narrowScrollBefore = await evaluate<number>(
    `return one('.qiandu-zen-workbench').scrollTop`,
  );
  await select('[data-cluster-tab="1"]');
  await evaluate(`return new Promise((resolve) => setTimeout(resolve, 250))`);
  assert.equal(
    await evaluate<boolean>(
      `return !!one('form[title*="物理页 2 /"]') && !one('[data-reader-jump-highlight]')`,
    ),
    true,
  );
  assert.equal(
    await evaluate<number>(`return one('.qiandu-zen-workbench').scrollTop`),
    narrowScrollBefore,
  );
  await select('[data-cluster-tab="2"]');
  await evaluate(`return new Promise((resolve) => setTimeout(resolve, 250))`);
  assert.equal(
    await evaluate<boolean>(
      `return !!one('form[title*="物理页 2 /"]') && !one('[data-reader-jump-highlight]') && !!one('[data-cluster-tab="2"][aria-pressed="true"]') && !!one('section[aria-label="簇 2 · 检查点"]')`,
    ),
    true,
  );
  assert.equal(
    await evaluate<number>(`return one('.qiandu-zen-workbench').scrollTop`),
    narrowScrollBefore,
  );
  assert.equal(
    await evaluate<boolean>(
      `return one('section[aria-label="簇 2 · 检查点"] [data-checkpoint-start-jump]')?.textContent.includes('跳转至对应部分起点') === true`,
    ),
    true,
  );
  await select(
    'section[aria-label="簇 2 · 检查点"] [data-checkpoint-start-jump]',
  );
  await wait(
    `!!one('form[title*="物理页 3 /"]') && !!one('[data-reader-jump-highlight="first-line"]') && !!one('aside[data-reader-sidebar-layout="bottom-drawer"]') && !!one('[data-cluster-tab="2"][aria-pressed="true"]')`,
  );
  await wait(`!one('[data-reader-jump-highlight]')`);
  await press('读后', `one('nav[aria-label="本章伴读阶段"]')`);
  await wait(
    `has('本章读后回顾') && !one('[data-cluster-edge]') && !one('[data-cluster-bracket]')`,
  );
  await press('读前', `one('nav[aria-label="本章伴读阶段"]')`);
  await wait(
    `has('猜错不计分') && !one('[data-cluster-edge]') && !one('[data-cluster-bracket]')`,
  );
  await press('笔记', `one('[aria-label="阅读侧栏内容"]')`);
  await wait(
    `one('[aria-label="阅读侧栏内容"] button[aria-pressed="true"]').innerText.includes('笔记') && !one('[data-cluster-edge]') && !one('[data-cluster-bracket]')`,
  );
  await press('伴读', `one('[aria-label="阅读侧栏内容"]')`);
  await wait(
    `one('[aria-label="阅读侧栏内容"] button[aria-pressed="true"]').innerText.includes('伴读') && !one('[data-cluster-edge]') && !one('[data-cluster-bracket]')`,
  );
  step('Narrow 4px edge, drawer and rescue');

  await closeSidebar();
  await browser.setViewport(1280, 800);
  await press('进入本章读后回顾');
  await text('本章读后回顾');
  await wait(`!one('[data-cluster-bracket]') && !one('[data-cluster-edge]')`);
  await evaluate(`return new Promise((resolve) => setTimeout(resolve, 150))`);
  const desktopPostScroll = await evaluate<number>(
    `return one('.qiandu-zen-workbench').scrollTop`,
  );
  await select('[data-cluster-tab="1"]');
  await wait(
    `!!one('form[title*="物理页 3 /"]') && !one('[data-reader-jump-highlight]') && !!one('aside[aria-label="阅读侧栏"]') && !!one('[data-cluster-tab="1"][aria-pressed="true"]') && !!one('section[aria-label="簇 1 · 检查点"]')`,
  );
  await evaluate(`return new Promise((resolve) => setTimeout(resolve, 250))`);
  assert.equal(
    await evaluate<boolean>(
      `return !!one('form[title*="物理页 3 /"]') && !one('[data-reader-jump-highlight]')`,
    ),
    true,
  );
  assert.equal(
    await evaluate<number>(`return one('.qiandu-zen-workbench').scrollTop`),
    desktopPostScroll,
  );
  assert.equal(
    await evaluate<boolean>(
      `return one('section[aria-label="簇 1 · 检查点"] [data-checkpoint-start-jump]')?.textContent.includes('跳转至对应部分起点') === true`,
    ),
    true,
  );
  await select(
    'section[aria-label="簇 1 · 检查点"] [data-checkpoint-start-jump]',
  );
  await wait(
    `!!one('form[title*="物理页 1 /"]') && !!one('[data-reader-jump-highlight="first-line"]') && !!one('aside[aria-label="阅读侧栏"]') && !!one('[data-cluster-tab="1"][aria-pressed="true"]')`,
  );
  await wait(`(() => {
    const brackets = all('[data-cluster-bracket]');
    const badges = all('[data-cluster-badge]');
    return brackets.length > 0 && brackets.every((el) => el.dataset.clusterNumber === '1') && badges.length > 0 && badges.every((el) => el.textContent.trim() === '簇 1') && !one('[data-cluster-bracket][data-cluster-number="2"]');
  })()`);
  await wait(`!one('[data-reader-jump-highlight]')`);
  await select('[aria-label="下一页"]');
  await wait(`!!one('form[title*="物理页 2 /"]')`);
  await evaluate(`return new Promise((resolve) => setTimeout(resolve, 150))`);
  const desktopScrollBefore = await evaluate<number>(
    `return one('.qiandu-zen-workbench').scrollTop`,
  );
  await select('[data-cluster-tab="1"]');
  await evaluate(`return new Promise((resolve) => setTimeout(resolve, 250))`);
  assert.equal(
    await evaluate<boolean>(
      `return !!one('form[title*="物理页 2 /"]') && !one('[data-reader-jump-highlight]')`,
    ),
    true,
  );
  assert.equal(
    await evaluate<number>(`return one('.qiandu-zen-workbench').scrollTop`),
    desktopScrollBefore,
  );
  await select('[data-cluster-tab="2"]');
  await evaluate(`return new Promise((resolve) => setTimeout(resolve, 250))`);
  assert.equal(
    await evaluate<boolean>(
      `return !!one('form[title*="物理页 2 /"]') && !one('[data-reader-jump-highlight]') && !!one('[data-cluster-tab="2"][aria-pressed="true"]') && !!one('section[aria-label="簇 2 · 检查点"]')`,
    ),
    true,
  );
  assert.equal(
    await evaluate<number>(`return one('.qiandu-zen-workbench').scrollTop`),
    desktopScrollBefore,
  );
  await select(
    'section[aria-label="簇 2 · 检查点"] [data-checkpoint-start-jump]',
  );
  await wait(
    `!!one('form[title*="物理页 3 /"]') && !!one('[data-reader-jump-highlight="first-line"]') && !!one('aside[aria-label="阅读侧栏"]') && !!one('[data-cluster-tab="2"][aria-pressed="true"]')`,
  );
  await wait(`(() => {
    const brackets = all('[data-cluster-bracket]');
    const badges = all('[data-cluster-badge]');
    return brackets.length > 0 && brackets.every((el) => el.dataset.clusterNumber === '2') && badges.length > 0 && badges.every((el) => el.textContent.trim() === '簇 2') && !one('[data-cluster-bracket][data-cluster-number="1"]');
  })()`);
  await wait(`!one('[data-reader-jump-highlight]')`);
  const desktopPageThreeScroll = await evaluate<number>(
    `return one('.qiandu-zen-workbench').scrollTop`,
  );
  await select('[data-cluster-tab="2"]');
  await evaluate(`return new Promise((resolve) => setTimeout(resolve, 250))`);
  assert.equal(
    await evaluate<boolean>(
      `return !!one('form[title*="物理页 3 /"]') && !one('[data-reader-jump-highlight]')`,
    ),
    true,
  );
  assert.equal(
    await evaluate<number>(`return one('.qiandu-zen-workbench').scrollTop`),
    desktopPageThreeScroll,
  );
  await press('读后', `one('nav[aria-label="本章伴读阶段"]')`);
  await text('本章读后回顾');
  await wait(`!one('[data-cluster-bracket]') && !one('[data-cluster-edge]')`);
  await press('完整版（4 步）');
  await wait(
    `one('[aria-label="读后模型"]')?.selectedOptions[0].textContent === 'e2e-chat-model（默认） · Loopback' && one('[aria-label="推理强度"]')?.selectedOptions[0].textContent === '推理 · 默认（高）' && !one('[aria-label="推理强度"]').matches(':disabled')`,
  );
  await wait(`(() => {
    const aside = one('aside[aria-label="阅读侧栏"]');
    const bounds = aside.getBoundingClientRect();
    const selects = [one('[aria-label="读后模型"]'), one('[aria-label="推理强度"]')];
    return selects.every((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width >= 80 && rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && rect.right <= innerWidth + 0.5;
    }) && aside.scrollWidth <= aside.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
  })()`);
  await evaluate(
    `one('aside[aria-label="阅读侧栏"] [role=separator]').dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}))`,
  );
  await wait(`one('aside[aria-label="阅读侧栏"]').style.width === '280px'`);
  await wait(`(() => {
    const aside = one('aside[aria-label="阅读侧栏"]');
    const bounds = aside.getBoundingClientRect();
    const selects = [one('[aria-label="读后模型"]'), one('[aria-label="推理强度"]')];
    return selects.every((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width >= 80 && rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && rect.right <= innerWidth + 0.5;
    }) && aside.scrollWidth <= aside.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
  })()`);
  await wait(
    `all('[aria-label="推理强度"] option').every((el) => !/^(?:minimal|low|medium|high|xhigh|max)$/.test(el.textContent.trim())) && one('[aria-label="推理强度"]').options[0].textContent === '推理 · 默认（高）'`,
  );
  await fill('[aria-label="推理强度"]', 'low');
  await wait(
    `(() => { const saved = JSON.parse(sessionStorage.getItem('qiandu:post-model:${bookId}') ?? 'null'); return saved?.reasoningLevel === 'low' && !saved?.model; })()`,
  );
  await answer('自由回忆', '主动提取巩固记忆，提取后的反馈可以帮助纠正错误。');
  const postRequestStart = stub.getChatRequests().length;
  await press('提交回忆');
  await wait(`all('[data-point]').length===6`);
  const postRequests = stub.getChatRequests().slice(postRequestStart);
  assert(postRequests.length > 0);
  for (const request of postRequests) {
    assert.equal(request.model, 'e2e-chat-model');
    assert.equal(request.reasoning_effort, 'low');
  }
  await press('就这样');
  await text('开始讲解');
  assert.deepEqual(
    reviews().map((row) => row.reps),
    [1, 1, 1, 1, 1, 1],
  );
  const allPoints = db
    .prepare('SELECT id FROM knowledge_objects')
    .all()
    .map((row) => row.id)
    .sort();
  assert.deepEqual(
    reviews()
      .map((row) => row.id)
      .sort(),
    allPoints,
  );
  await press('开始讲解');
  await text('为何要主动提取？');
  await answer('讲解', '主动回忆比反复阅读更能检验理解。');
  await press('提交讲解');
  await text('讲解已定稿，接下来进入「运用」');
  await press('生成运用情境');
  await text('怎样安排词汇复习？');
  await answer('运用', '用词汇卡片测试自己。');
  const intention = '如果吃完晚饭，我就回忆今天的新词。';
  await fill('[placeholder="如果……，我就……"]', intention);
  await press('保存并继续');
  await text(guess);
  await wait(
    `has('本章证据') && has('定位原文') && one('aside[aria-label="阅读侧栏"] figure blockquote')?.innerText.includes('Active recall strengthens memory through practice.')`,
  );
  await answer('回收读前预问', '把反复阅读改为主动回忆。');
  await press('保存并继续');
  await wait(
    `one('[aria-label="本章沉淀"]') && has('全对 6 · 部分 0 · 错 0 · 跳过/未评 0') && has('论证簇 · 2') && has('知识点 · 6') && has('复习 ')`,
  );
  await wait(`!!one('form[title*="物理页 3 /"]')`);
  await press('定位原文', `one('[aria-label="本章沉淀"]')`);
  await wait(`!!one('form[title*="物理页 1 /"]')`);
  step('Full recall, explain, apply, reclaim and citations');

  await go('#/' + book);
  const record = `section('学习记录')`;
  const verifyHistory = () =>
    wait(
      `${record}.innerText.includes(${json(intention)}) && has('讲解清晰，注意反馈时机') && has('最近会话') && !${record}.querySelector('input,textarea')`,
    );
  await verifyHistory();
  await click(`${record}.querySelector('a[href*="?page="]')`);
  await wait(`!!one('main[aria-label="PDF 阅读画布"]')`);
  await go('#/' + book);
  await verifyHistory();
  const events = () =>
    db.prepare('SELECT id FROM learning_events ORDER BY rowid').all();
  const before = events();
  assert(before.length >= 7);
  await press('重跑备课');
  await select('input[name=strategy][value=keep_history]');
  await press('保留并重跑');
  await wait(
    `(await api('${book}/prep')).latestPrepJob.id!=='${prepJob}' && (await api('${book}/prep')).prepStatus==='completed'`,
  );
  await text('已备课');
  assert.equal(model.hits['prep-extract'], 2);
  assert.deepEqual(events(), before);
  await browser.reload();
  await verifyHistory();
  step('Learning records and keep_history rerun');

  const questionsOnlyStart = {
    extract: model.hits['prep-extract'],
    structure: model.hits['prep-structure'],
    questions: model.hits['prep-questions'],
    qc: model.hits['prep-qc'],
  };
  const previousJobId = await evaluate<string>(
    `return (await api('${book}/prep')).latestPrepJob.id`,
  );
  const objectsBefore = db
    .prepare('SELECT id FROM knowledge_objects ORDER BY id')
    .all();
  const clustersBefore = db
    .prepare('SELECT id FROM argument_clusters ORDER BY id')
    .all();
  const reviewItemsBefore = db
    .prepare('SELECT * FROM review_items ORDER BY id')
    .all();
  const reviewLogsBefore = db
    .prepare('SELECT * FROM review_logs ORDER BY id')
    .all();
  await press('重跑备课');
  await text('仅重新出题');
  await text('保留学习历史重跑');
  await text('清空历史重跑');
  await select('input[name=strategy][value=questions_only]');
  await press('仅重新出题');
  await wait(
    `(await api('${book}/prep')).latestPrepJob.id!=='${previousJobId}' && (await api('${book}/prep')).prepStatus==='completed'`,
  );
  await text('已备课');
  assert.equal(model.hits['prep-extract'], questionsOnlyStart.extract);
  assert.equal(model.hits['prep-structure'], questionsOnlyStart.structure);
  assert(model.hits['prep-questions'] > questionsOnlyStart.questions);
  assert(model.hits['prep-qc'] > questionsOnlyStart.qc);
  assert.deepEqual(events(), before);
  assert.deepEqual(
    db.prepare('SELECT id FROM knowledge_objects ORDER BY id').all(),
    objectsBefore,
  );
  assert.deepEqual(
    db.prepare('SELECT id FROM argument_clusters ORDER BY id').all(),
    clustersBefore,
  );
  assert.deepEqual(
    db.prepare('SELECT * FROM review_items ORDER BY id').all(),
    reviewItemsBefore,
  );
  assert.deepEqual(
    db.prepare('SELECT * FROM review_logs ORDER BY id').all(),
    reviewLogsBefore,
  );
  await browser.reload();
  await verifyHistory();
  step('questions_only rerun through PrepRerunDialog');

  await go('#/settings/access');
  await press('AI 已开启（点击关闭）');
  await text('AI 已关闭（点击开启）');
  await go(`#/${book}/read`);
  await wait(`!!one('.qiandu-zen-workbench')`);
  await browser.reload();
  await openCompanion();
  await wait(
    `has('安静阅读') && has('ai_off') && has('仍可阅读原文和记录笔记') && !!one('.textLayer span')`,
  );
  await press('笔记', `one('[aria-label="阅读侧栏内容"]')`);
  await wait(`!one('[data-cluster-bracket]') && !one('[data-cluster-edge]')`);
  await select('[data-sidebar-chapter-thought]');
  await fill('textarea[data-note-editor]', '本地阅读记录');
  await wait(
    `(await api('${book}/notes')).notes.some(note=>note.body==='本地阅读记录')`,
  );
  step('AI off, local PDF and notes');
  for (const [task, count] of Object.entries(model.hits))
    assert(count > 0, task);
  console.info(
    '[P1] elapsed',
    Math.round(performance.now() - start),
    'ms, HTTP',
    stub.getChatRequestCount(),
    model.hits,
  );
});
