import assert from 'node:assert/strict';
import type { UploadBookResponse } from '../packages/shared/src/index.ts';
import { buildValidPdfFixture } from '../apps/server/test/pdf-fixture.ts';
import { sourceText } from '../apps/server/test/prep-model.ts';
import { CdpBrowser } from './lib/cdp-browser.ts';
import { withSmokeServer } from './lib/p1-smoke.ts';
import { p2Fixture } from './lib/p2-fixture.ts';

const helpers = `
const one=selector=>document.querySelector(selector), all=selector=>[...document.querySelectorAll(selector)];
const has=text=>document.body.innerText.includes(text);
const label=text=>one('[aria-label="'+text+'"]');
const button=text=>all('button:enabled,a').find(el=>el.innerText.includes(text)&&el.getClientRects().length);
const field=(text,section=document)=>[...section.querySelectorAll('label')].find(el=>el.innerText.includes(text))?.querySelector('select,input');
const embedding=one('[aria-labelledby="embedding-heading"]'), web=one('[aria-labelledby="web-search-heading"]');
const openSidebar=one('aside[aria-label="阅读侧栏"][data-state="open"]');
const drawer=one('aside[aria-label="阅读侧栏"][data-state="open"] [data-dialogue-host]')||one('[data-dialogue-drawer]');
function fill(node,value){Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),'value').set.call(node,value);for(const name of ['input','change'])node.dispatchEvent(new Event(name,{bubbles:true}));}
const get=async path=>(await fetch('/v1/'+path)).json();`;
const json = JSON.stringify;
for (const [width, height] of [
  [1280, 800],
  [720, 900],
] as const) {
  await withSmokeServer('dialogue', async (server, url, resources) => {
    const db = server.getDatabase()!.db;
    const { api, key, baseUrl, prompts, searches, vectors } = await p2Fixture(
      url,
      resources,
    );
    const browser = await CdpBrowser.launch({ width, height });
    resources.defer(() => browser.close());
    await browser.onNewDocument(`
      const original=window.fetch;
      window.fetch=async(...args)=>{
        const [input,options]=args;
        if((options?.method??input.method)==='PATCH' && new URL(input.url??input,location.href).pathname==='/v1/settings/privacy')window.privacyPatchSent=true;
        try {const result=await original(...args);if(!result.ok)console.error('HTTP',result.status,result.url);return result;}
        catch(error){if(error.name!=='AbortError')console.error('Network',String(error));throw error;}
      };
      new MutationObserver(()=>{if(/有 AI 回复|停留时长|回读次数/.test(document.body?.innerText))console.error('unexpected reading indicator')}).observe(document,{childList:true,subtree:true});
    `);
    const run = <Result = void>(source: string) =>
      browser.evaluate<Result>(`(async()=>{${helpers}\n${source}})()`);
    const wait = (condition: string, timeout = 10000) =>
      browser.waitFor(
        condition,
        `(async()=>{${helpers}\nreturn ${condition}})()`,
        timeout,
        60,
      );
    async function visiblePoint(target: string) {
      await wait(`(${target}) && !(${target}).matches(':disabled')`);
      await wait(`await (async()=>{
        const node=(${target});
        if (!node || !node.isConnected) return false;
        const rect0=node.getBoundingClientRect();
        const x0=(Math.max(0,rect0.left)+Math.min(innerWidth,rect0.right))/2;
        const y0=(Math.max(0,rect0.top)+Math.min(innerHeight,rect0.bottom))/2;
        const hit0=document.elementFromPoint(x0,y0);
        if (!hit0 || !(node===hit0 || node.contains(hit0))) {
          node.scrollIntoView({block:'center',inline:'center'});
        }
        const before=node.getBoundingClientRect();
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const after=node.getBoundingClientRect();
        if (!node.isConnected || !['x','y','width','height'].every(key=>Math.abs(before[key]-after[key])<0.5)) return false;
        const x=(Math.max(0,after.left)+Math.min(innerWidth,after.right))/2;
        const y=(Math.max(0,after.top)+Math.min(innerHeight,after.bottom))/2;
        const hit=document.elementFromPoint(x,y);
        return node.checkVisibility({opacityProperty:true,visibilityProperty:true}) && after.width>0 && after.height>0 && x>=0 && x<innerWidth && y>=0 && y<innerHeight && !!hit && (node===hit || node.contains(hit));
      })()`);
      return run<{
        x: number;
        y: number;
        rect: Record<string, number>;
        hit: string;
      }>(`
        const node=(${target}), rect=node.getBoundingClientRect();
        const x=(Math.max(0,rect.left)+Math.min(innerWidth,rect.right))/2;
        const y=(Math.max(0,rect.top)+Math.min(innerHeight,rect.bottom))/2;
        const hit=document.elementFromPoint(x,y);
        const visible=node.checkVisibility({opacityProperty:true,visibilityProperty:true});
        if(!visible||rect.width<=0||rect.height<=0||x<0||x>=innerWidth||y<0||y>=innerHeight||!hit||!(node===hit||node.contains(hit)))throw new Error('Control is not visible and reachable: '+${json(target)}+' hit='+(hit?.outerHTML?.slice(0,120)??'null')+' rect='+JSON.stringify(rect.toJSON()));
        return {x,y,rect:rect.toJSON(),hit:hit.tagName};`);
    }
    async function click(target: string) {
      const { x, y } = await visiblePoint(target);
      await browser.clickPoint(x, y);
    }
    const press = (text: string) => click(`button(${json(text)})`);
    async function fill(target: string, value: string) {
      await wait(`(${target}) && !(${target}).matches(':disabled')`);
      await run(`fill(${target},${json(value)})`);
    }
    const go = (hash: string) => run(`location.hash=${json(hash)}`);
    async function check(stage: string) {
      browser.assertZeroErrors(stage);
      const overflow = await run<string[]>(
        `return all('button,summary,[data-note-card],h1,h2,[data-message-role]').filter(el=>el.clientWidth>0 && el.scrollWidth>el.clientWidth+2 && !['hidden','auto'].includes(getComputedStyle(el).overflowX)).map(el=>el.innerText.slice(0,50))`,
      );
      assert.deepEqual(overflow, [], stage);
      assert(
        await run('return document.documentElement.scrollWidth<=innerWidth'),
        stage,
      );
      console.info('[P2]', width, height, stage);
    }
    await browser.navigate(`${url}/#/settings/access`);
    const privacy = `field('允许 AI 读取我的笔记')`;
    const before = await visiblePoint(privacy);
    await browser.clickPoint(before.x, before.y);
    try {
      await wait(`(await get('settings/privacy')).allowAiReadNotes`);
    } catch (cause) {
      const after = await run(`return {
        rect: ${privacy}?.getBoundingClientRect().toJSON(),
        hit: document.elementFromPoint(${before.x}, ${before.y})?.tagName,
        patchSent: Boolean(window.privacyPatchSent)
      }`);
      throw new Error(`Privacy toggle timed out ${json({ before, after })}`, {
        cause,
      });
    }
    await go('#/settings/models');
    await fill(`embedding?.querySelector('select')`, 'custom');
    await fill(`field('服务地址',embedding)`, baseUrl + '/v1');
    await fill(`field('模型 ID',embedding)`, 'vector');
    await fill(`field('向量维度',embedding)`, '64');
    await fill(`field('API 密钥',embedding)`, key);
    await click(`field('启用向量检索',embedding)`);
    await press('保存配置');
    await wait(`has('向量配置已保存')`);
    await click(
      `Array.from(embedding.querySelectorAll('button:enabled')).find(el=>el.innerText.includes('测试连接'))`,
    );
    await wait(`has('实际向量维度为 64')`);
    await fill(`web?.querySelector('select')`, 'deepseek-search');
    await fill(`field('服务地址',web)`, baseUrl);
    await fill(`web.querySelector('input[type=password]')`, key);
    for (const name of ['启用此搜索源', '设为默认搜索源'])
      if (!(await run<boolean>(`return field('${name}',web).checked`)))
        await click(`field('${name}',web)`);
    await press('保存搜索源');
    await wait(`has('搜索源已保存')`);
    await press('测试已存配置');
    await wait(`has('已存配置连接成功')`);
    assert.equal(searches.length, 1);
    assert(vectors.length > 0);
    await check('privacy, embedding and web settings');
    const pdf = (text: string) =>
      buildValidPdfFixture({
        pages: [{ lines: [{ text, y: 670 }] }],
        outlines: [{ title: 'Practice', pageNumber: 1 }],
      });
    await go('#/import');
    await wait(`one('input[type=file]')`);
    await run(
      `const input=one('input[type=file]'),transfer=new DataTransfer();transfer.items.add(new File([new Uint8Array(${json([...pdf(sourceText)])})],'Practice.pdf',{type:'application/pdf'}));input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}))`,
    );
    await press('下一步：选择模式');
    await press('阅读体悟');
    await press('下一步：原文外发授权');
    await click(`one('input[name=outboundAuth]')`);
    await press('上传并开始解析');
    await wait(`has('系统初步推断为「回忆录')`);
    await press('回忆录');
    await press('下一步：设定阅读目标');
    await press('个人反思');
    await press('完成导入');
    await press('查看书籍详情');
    await wait(`button('生成全书结构')`);
    assert(prompts.some((prompt) => prompt.includes('Task reflective-infer')));
    assert(!prompts.some((prompt) => prompt.includes('Task prep-')));
    const id = String(
      db
        .prepare(
          "SELECT id FROM books WHERE sub_genre='memoir' AND reading_goal='个人反思'",
        )
        .get()!.id,
    );
    const book = `books/${id}`;
    const disposable = await api<{ thread: { id: string } }>(
      'chat/threads',
      { kind: 'free_chat', bookId: id, title: '待删除会话' },
      'POST',
      201,
    );
    await press('进入阅读工作台');
    await wait(
      `label('阅读进入卡') && one('canvas')?.width>300 && one('.textLayer span')?.textContent.includes('Active') && !button('切换阅读模式') && label('展开阅读侧栏')?.innerText.includes('笔记') && label('展开阅读侧栏')?.title.includes('笔记')`,
    );
    await click(`label('阅读进入卡').querySelector('button')`);
    await wait(
      `!label('阅读进入卡') && (await get('${book}/reflective/entry-card')).entryCard.dismissed`,
    );
    const select = async (action: string) => {
      await run(
        `const span=one('.textLayer span');getSelection().selectAllChildren(span);span.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))`,
      );
      await click(`one('[data-toolbar-action="${action}"]:enabled')`);
    };
    await select('annotate');
    const body = '为什么 Active recall 能帮助记忆？';
    await fill(`one('[data-note-editor]')`, body);
    await wait(`one('[data-note-card] details summary')`, 25000);
    await visiblePoint(`one('[data-note-card] details summary')`);
    assert(
      await run(
        `return !one('[data-note-card] details').open && !one('[role=dialog]:not([aria-label="阅读侧栏"]),[data-dialogue-drawer],[data-unread],[data-notification],[data-note-card] [role=alert]')`,
      ),
    );
    assert.equal(searches.length, 1);
    await check('import, entry and silent draft');
    await click(`label('关闭阅读侧栏')`);
    await select('query');
    await wait(
      `drawer?.innerText.includes('输入已锁定')&&!label('对话输入')&&label('阅读侧栏')&&one('[data-sidebar-tab="dialogue"]')?.getAttribute('aria-pressed')==='true'&&!one('[data-dialogue-drawer]')`,
    );
    await click(`label('关闭对话')`);
    await wait(`!openSidebar`);
    await go('#/' + book);
    await press('生成全书结构');
    await wait(`has('主动回忆有助于巩固记忆')`);
    assert(
      await run(
        `const links=all('ol a[href*="/read?page=1"]'),probe=document.createElement('span');probe.style.color='var(--qiandu-ink)';document.body.append(probe);const neutral=getComputedStyle(probe).color;probe.remove();return links.length===4 && links.every(link=>getComputedStyle(link).color===neutral)`,
      ),
    );
    assert.equal(
      db.prepare('SELECT count(*) AS total FROM questions').get()!.total,
      0,
    );
    assert(
      !(await run<boolean>(
        `return /掌握度|覆盖率|检查题/.test(document.body.innerText)`,
      )),
    );
    await check('locked selection and neutral structure');
    await press('进入阅读工作台');
    await wait(
      `one('canvas')?.width>300 && !!one('[data-open-reflective-dialogue]')`,
    );
    await click(`one('[data-open-reflective-dialogue]')`);
    await wait(`drawer?.innerText.includes(${json(body)})`);
    const words = '原话独存，想起练习时的感受。';
    await fill(`label('对话输入')`, words);
    await press('发送');
    await wait(`drawer?.innerText.includes('读后回应')`);
    await press('存为体悟卡');
    await wait(`label('体悟卡正文')?.value===${json(words)}`);
    await press('保存');
    await wait(`has('已存为体悟卡')`);
    await click(`label('关闭对话')`);
    const insight = db
      .prepare("SELECT id FROM notes WHERE type='insight' AND body=?")
      .get(words)!.id;
    await go('#/notes');
    await fill(`label('笔记类型')`, 'insight');
    await wait(
      `all('[data-note-card]').length===1 && one('[data-note-kind=insight]')`,
    );
    for (const term of ['独存', 'strengthens']) {
      await fill(`one('#notes-search')`, term);
      await wait(
        `all('[data-notes-page] mark').some(el=>el.innerText.includes('${term}')) && one('a[href*="noteId=${insight}"]')`,
      );
    }
    await check('reader-only insight, type filter and dual search');
    await click(`one('a[href*="noteId=${insight}"]')`);
    await wait(
      `one('[data-source-pulse="${insight}"] span') && location.hash.includes('/read?page=1')`,
    );
    await go('#/');
    await click(`one('summary[aria-label*="操作菜单"]')`);
    await press('切换阅读模式');
    await wait(`has('两套记录都会保留') && has('补题')`);
    await press('确认切换');
    await wait(`(await get('${book}/prep')).chapters[0].questionCount>0`);
    assert.equal(
      prompts.filter((prompt) => prompt.includes('Task prep-extract')).length,
      1,
    );
    await go('#/' + book);
    await press('切换阅读模式');
    await wait(`has('不会回溯处理旧批注')`);
    await press('确认切换');
    await wait(`!one('[role=dialog]') && has('全书结构')`);
    const other = await api<UploadBookResponse>(
      'books?readingMode=reflective&allowOutboundContent=true',
      pdf('Distant memory in another book.'),
      'POST',
      201,
    );
    await api(`jobs/${other.job!.id}/events`);
    await api(
      'chat/threads',
      { kind: 'free_chat', bookId: other.book.id, title: '另一本书会话' },
      'POST',
      201,
    );
    await wait(`(await get('settings/embedding/status')).indexedChunks>=2`);
    await press('进入阅读工作台');
    await wait(
      `label('展开阅读侧栏')?.innerText.includes('笔记') && label('展开阅读侧栏')?.title.includes('笔记')`,
    );
    await click(`label('展开阅读侧栏')`);
    await wait(
      `openSidebar && label('收起阅读侧栏')?.innerText.includes('笔记') && one('[data-sidebar-tab="dialogue"]')?.getAttribute('aria-pressed')==='true'`,
    );
    await click(`one('[data-sidebar-tab="notes"]')`);
    await wait(
      `openSidebar && one('[data-sidebar-tab="notes"]')?.getAttribute('aria-pressed')==='true'`,
    );
    await run(
      `window.dispatchEvent(new KeyboardEvent('keydown',{key:'j',${width === 720 ? 'metaKey' : 'ctrlKey'}:true,cancelable:true}))`,
    );
    await wait(
      `drawer&&openSidebar&&one('[data-sidebar-tab="dialogue"]')?.getAttribute('aria-pressed')==='true'&&!one('[data-dialogue-drawer]') && label('检索范围')?.value==='book'`,
    );
    await fill(`label('检索范围')`, 'library');
    for (const name of ['笔记', '联网']) await click(`field('${name}',drawer)`);
    const question = 'Active recall';
    await fill(`label('对话输入')`, question);
    await press('发送');
    const destination = `one('[data-dialogue-host] a[href*="${other.book.id}"][href*="startOffset="]')`;
    await wait(
      `${destination} && drawer.querySelector('a[href*="noteId="]') && drawer.querySelector('a[href="https://example.org/recall"]')`,
    );
    assert.equal(searches.at(-1), question);
    assert(vectors.includes(question));
    assert(prompts.at(-1)?.includes('Distant memory'));
    assert(prompts.at(-1)?.includes('Recall study'));
    assert(
      await run(
        `return location.hash.startsWith('#/${book}/read') && all('[data-dialogue-host="sidebar"]').length===1 && all('[data-dialogue-drawer]').length===0`,
      ),
    );
    await check('mode switch, cross-book vector hit, notes and web');
    const currentId = await run<string>(`return label('切换会话').value`);
    assert(currentId);
    assert(
      await run<boolean>(
        `return one('[data-thread-filter="book"]')?.getAttribute('aria-pressed') === 'true'`,
      ),
    );
    const bookOptions = await run<string>(
      `return all('[aria-label="切换会话"] option').map((node) => node.innerText).join('|')`,
    );
    assert(
      !bookOptions.includes('另一本书会话') &&
        bookOptions.includes('待删除会话'),
      bookOptions,
    );
    await click(`one('[data-thread-filter="all"]')`);
    await wait(
      `all('[aria-label="切换会话"] option').some((node) => node.innerText.includes('另一本书会话')) && one('[data-thread-filter="all"]').getAttribute('aria-pressed')==='true'`,
    );
    await click(`one('[data-thread-filter="book"]')`);
    await wait(
      `!all('[aria-label="切换会话"] option').some((node) => node.innerText.includes('另一本书会话')) && one('[data-thread-filter="book"]').getAttribute('aria-pressed')==='true'`,
    );
    await fill(`label('切换会话')`, disposable.thread.id);
    await wait(`label('切换会话')?.value===${json(disposable.thread.id)}`);
    await press('新对话');
    await wait(
      `label('切换会话')?.value==='' && label('对话输入') && !label('对话输入').disabled && has('想聊聊什么')`,
    );
    await fill(`label('切换会话')`, currentId);
    await wait(
      `label('切换会话')?.value===${json(currentId)} && has('Active recall') && !!${destination}`,
    );
    await fill(`label('切换会话')`, disposable.thread.id);
    await wait(`label('切换会话')?.value===${json(disposable.thread.id)}`);
    await click(`label('删除对话')`);
    await wait(
      `label('删除对话') && one('[data-thread-delete-dialog]')?.innerText.includes('删除会话及其聊天记录，不会影响已保存的体悟卡')`,
    );
    await click(`one('[data-confirm-delete-thread]')`);
    await wait(
      `!one('[data-thread-delete-dialog]') && label('切换会话')?.value==='' && !all('[aria-label="切换会话"] option').some((node) => node.innerText.includes('待删除会话')) && has('想聊聊什么')`,
    );
    assert.equal(
      db
        .prepare('SELECT 1 FROM chat_threads WHERE id=?')
        .get(disposable.thread.id),
      undefined,
    );
    assert(
      Number(
        db
          .prepare("SELECT count(*) AS total FROM notes WHERE type='insight'")
          .get()!.total,
      ) >= 1,
    );
    await fill(`label('切换会话')`, currentId);
    await wait(
      `label('切换会话')?.value===${json(currentId)} && !!${destination}`,
    );
    await check('sidebar dialogue filter, new, switch and delete');
    await click(destination);
    await wait(
      `!drawer && location.hash.includes('${other.book.id}') && one('[data-source-pulse="range"] span')`,
    );
    await check('explicit jump');
    await go('#/');
    await wait(`!one('.qiandu-zen-workbench') && label('自由对话')`);
    await click(`label('自由对话')`);
    await wait(
      `one('[data-dialogue-drawer]') && !label('阅读侧栏') && all('[data-thread-filter]').length===0 && all('[aria-label="切换会话"] option').some((node) => node.innerText.includes('另一本书会话')) && all('[aria-label="切换会话"] option').some((node) => node.innerText.includes('Active recall'))`,
    );
    await click(`label('关闭对话')`);
    await wait(`!one('[data-dialogue-drawer]')`);
    await run(
      `window.dispatchEvent(new KeyboardEvent('keydown',{key:'j',${width === 720 ? 'metaKey' : 'ctrlKey'}:true,cancelable:true}))`,
    );
    await wait(
      `one('[data-dialogue-drawer]') && all('[aria-label="切换会话"] option').some((node) => node.innerText.includes('另一本书会话'))`,
    );
    await click(`label('关闭对话')`);
    await wait(`!one('[data-dialogue-drawer]')`);
    await check('external floating drawer outside reader');
  });
}

console.info('[P2] reflective entry gate');
await import('./e2e-reflective-entry.ts');
console.info('[P2] shared dialogue and retrieval gate');
await import('./e2e-dialogue.ts');
console.info('[P2] dual-viewport Chromium smoke passed');
