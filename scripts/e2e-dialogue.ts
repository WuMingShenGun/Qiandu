import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildValidPdfFixture } from '../apps/server/test/pdf-fixture.ts';
import { CdpBrowser } from './lib/cdp-browser.ts';
import { withSmokeServer } from './lib/p1-smoke.ts';

await withSmokeServer('dialogue', async (server, url, resources) => {
  const db = server.getDatabase()!.db;
  const requests: string[] = [];
  let interrupted = 0;
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const question = body.messages.at(-1).content;
    requests.push(raw);
    const delta = (content: string) =>
      `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(delta('**阅读回应**'));
    if (question.startsWith('Leave while streaming')) {
      res.on('close', () => {
        interrupted++;
      });
      return;
    }
    if (
      question === 'Hold this request' &&
      requests.filter((value) => value.includes(question)).length === 1
    )
      return;
    res.end(delta(' 引用 [B1] [N1] [B99]') + 'data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, '127.0.0.1', resolve),
  );
  resources.defer(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  async function post(path: string, body: object) {
    const result = await fetch(url + '/v1/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(result.status, 201, await result.text());
  }
  async function upload(text: string) {
    const result = await fetch(
      url + '/v1/books?readingMode=reflective&allowOutboundContent=true',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/pdf',
          'x-filename': 'Book.pdf',
        },
        body: Uint8Array.from(
          buildValidPdfFixture({
            pages: [{ lines: [{ text, y: 670 }] }],
            outlines: [{ title: 'Chapter', pageNumber: 1 }],
          }),
        ),
      },
    );
    assert.equal(result.status, 201);
    const { book, job } = (await result.json()) as {
      book: { id: string };
      job: { id: string };
    };
    await (await fetch(`${url}/v1/jobs/${job.id}/events`)).text();
    assert.equal(
      server.getParseJobQueue()!.getLatestJobForBook(book.id)?.status,
      'succeeded',
    );
    return book.id;
  }
  const first = await upload(
    'Active recall strengthens memory through practice.',
  );
  const second = await upload('Spaced reviews reduce forgetting over time.');
  db.exec(
    `UPDATE books SET entry_card_dismissed=1; UPDATE runtime_settings SET allow_ai_read_notes=1,auto_classify_notes=0;`,
  );
  db.prepare(
    `INSERT INTO notes (id, book_id,type,body,anchor_kind,physical_page,printed_page,layer_type,start_offset,end_offset,quote,created_at,updated_at) VALUES ('trace',?,'margin','My memory trace','quote',1,'1','native',0,13,'Active recall','now','now')`,
  ).run(first);
  await post('providers', {
    id: 'local',
    displayName: 'Local',
    defaultProtocol: 'openai-chat',
    baseUrl,
    apiKey: randomUUID(),
  });
  await post('models', {
    providerId: 'local',
    modelId: 'local-model',
    tier: 'standard',
    contextWindow: 32000,
    maxOutput: 4096,
    reasoningLevels: ['low', 'high'],
  });
  const browser = await CdpBrowser.launch({ width: 1280, height: 800 });
  resources.defer(() => browser.close());
  const helpers = `const one=selector=>document.querySelector(selector), all=selector=>[...document.querySelectorAll(selector)], openSidebar=one('aside[aria-label="阅读侧栏"][data-state="open"]'), drawer=one('aside[aria-label="阅读侧栏"][data-state="open"] [data-dialogue-host]')||one('[data-dialogue-drawer]'), has=text=>drawer?.innerText.includes(text), button=name=>all('button').find(el=>el.innerText.trim()===name && !el.disabled), label=name=>one('[aria-label="'+name+'"]');
  function fill(node,value){Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),'value').set.call(node,value);for(const name of ['input','change'])node.dispatchEvent(new Event(name,{bubbles:true}));}`;
  const evaluate = <Result = void>(code: string) =>
    browser.evaluate<Result>(`(()=>{${helpers}${code}})()`);
  const wait = (condition: string) =>
    browser.waitFor(
      condition,
      `(()=>{${helpers}return ${condition}})()`,
      10000,
      50,
    );
  const click = async (selector: string) => {
    await wait(selector);
    await evaluate(`(${selector}).click()`);
  };
  const keys = (meta = false) =>
    evaluate(
      `window.dispatchEvent(new KeyboardEvent('keydown',{key:'j',${meta ? 'metaKey' : 'ctrlKey'}:true,cancelable:true}))`,
    );
  const send = async (content: string) => {
    await wait(`label('对话输入') && !label('对话输入').disabled`);
    await evaluate(`fill(label('对话输入'),${JSON.stringify(content)})`);
    await click(`button('发送')`);
  };
  const close = async () => {
    await click(`label('关闭对话')`);
    await wait('!drawer');
  };
  const query = async () => {
    await wait(
      `(() => {
        const span = one('.textLayer span');
        if (!span || !span.innerText.includes('Active')) return false;
        const selection = window.getSelection();
        if (!selection) return false;
        selection.selectAllChildren(span);
        span.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        return Boolean(one('[data-toolbar-action="query"]:enabled'));
      })()`,
    );
    await click(`one('[data-toolbar-action="query"]:enabled')`);
    await wait(`has('输入已锁定') && !label('对话输入') && has('缓存写入')`);
  };
  const history = async (id: string) => {
    await keys();
    await wait(`label('切换会话')?.options.length>1`);
    await evaluate(`fill(label('切换会话'),${JSON.stringify(id)})`);
    await wait(`has('缓存命中')`);
  };
  const source = `one('[data-dialogue-host] a[href*="startOffset="]')`;
  const note = `one('[data-dialogue-host] a[href*="noteId="]')`;
  await browser.navigate(url);
  await click(`label('自由对话')`);
  await wait(
    `label('检索范围')?.value==='library' && drawer.contains(document.activeElement)`,
  );
  await send('Spaced');
  await wait(`${source} && location.hash===''`);
  await click(source);
  await wait(
    `location.hash.includes('${second}') && one('[data-source-pulse="range"]') && !drawer`,
  );
  await evaluate(`location.hash='#/books/${first}/read'`);
  await wait(`one('.textLayer span')?.innerText.includes('Active')`);
  await click(`label('展开阅读侧栏')`);
  await wait(
    `!!openSidebar && Math.abs(openSidebar.getBoundingClientRect().right - innerWidth) < 1`,
  );
  await keys(true);
  await wait(
    `drawer && openSidebar && one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed')==='true' && !one('[data-dialogue-drawer]') && label('检索范围')?.value==='book' && has('第 1 页')`,
  );
  await wait(
    `Math.abs(openSidebar.getBoundingClientRect().right - innerWidth) < 1`,
  );
  const mouse = (type: string, x: number) =>
    browser.send('Input.dispatchMouseEvent', {
      type,
      x,
      y: 310,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: 1,
    });
  const resize = await evaluate<{ left: number; target: number }>(
    `const left=openSidebar.getBoundingClientRect().left;return {left,target:left-(420-(innerWidth-left))}`,
  );
  await mouse('mousePressed', resize.left);
  await mouse('mouseMoved', resize.target);
  await mouse('mouseReleased', resize.target);
  await wait(
    `Math.abs(openSidebar.getBoundingClientRect().width-420)<2 && all('[data-dialogue-host]').length===1 && all('[data-dialogue-drawer]').length===0`,
  );
  await click(`one('[data-sidebar-tab="notes"]')`);
  await wait(
    `one('[data-sidebar-tab="notes"]').getAttribute('aria-pressed')==='true' && !!one('[data-sidebar-reflective-dialogue]')`,
  );
  await click(`one('[data-sidebar-reflective-dialogue]')`);
  await wait(
    `has('My memory trace') && openSidebar && one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed')==='true' && !one('[data-dialogue-drawer]')`,
  );
  await send('Only the reader said this');
  await wait(`has('缓存写入')`);
  await click(`button('存为体悟卡')`);
  await wait(`label('体悟卡正文')?.value==='Only the reader said this'`);
  await click(`button('保存')`);
  await wait(`has('已存为体悟卡')`);
  await close();
  assert.equal(
    db.prepare("SELECT body FROM notes WHERE type='insight'").get()?.body,
    'Only the reader said this',
  );
  await click(`one('[data-open-reflective-dialogue]')`);
  await wait(`has('体悟对话') && one('[data-message-role="assistant"]')`);
  await close();
  await query();
  await click(`button('带此片段另开自由对话')`);
  await wait(`has('自由对话') && has('Active recall')`);
  await click(
    `all('label').find(node=>node.innerText==='笔记')?.querySelector('input')`,
  );
  await send('memory');
  await wait(`${source} && ${note}`);
  const id = await evaluate<string>(`return label('切换会话').value`);
  assert.equal(await evaluate(`return drawer.querySelectorAll('a').length`), 2);
  await click(source);
  await wait(`one('[data-source-pulse="range"]')`);
  await evaluate(`window.firstPulse=one('[data-source-pulse]')`);
  await history(id);
  await click(source);
  await wait(
    `one('[data-source-pulse="range"]') && one('[data-source-pulse]')!==window.firstPulse`,
  );
  await history(id);
  await click(note);
  await wait(`one('[data-source-pulse="trace"]')`);
  await click(`label('自由对话')`);
  await send('Hold this request');
  await wait(`has('阅读回应') && button('停止生成')`);
  await click(`button('停止生成')`);
  await click(`button('重试')`);
  await wait(`has('缓存写入')`);
  await send('Leave while streaming 1');
  await wait(`button('停止生成') && has('阅读回应')`);
  await evaluate(`fill(label('切换会话'),${JSON.stringify(id)})`);
  await wait(
    `has('Active recall') && !has('Leave while streaming') && ${source}`,
  );
  assert.equal(interrupted, 1);
  await close();
  browser.assertZeroErrors('desktop dialogue');
  console.info(
    '1280x800 dialogue, drag, selection, fork, reflection, cancel, retry and verified navigation passed',
  );
  await browser.setViewport(720, 900);
  await query();
  await wait(
    `openSidebar?.dataset.readerSidebarLayout==='bottom-drawer' && one('[data-sidebar-tab="dialogue"]').getAttribute('aria-pressed')==='true' && !!drawer && drawer.contains(document.activeElement) && !one('[data-dialogue-drawer]')`,
  );
  await click(`button('新对话')`);
  await wait(`label('对话输入') && !label('对话输入').disabled`);
  await send('Spaced');
  await wait(`has('缓存写入')`);
  await close();
  await keys();
  await wait(`drawer && !has('阅读回应')`);
  await send('Leave while streaming 2');
  await wait(`button('停止生成') && has('阅读回应')`);
  await evaluate(`location.hash='#/books/${second}/read'`);
  await wait(`!drawer && one('.textLayer span')?.innerText.includes('Spaced')`);
  assert.equal(interrupted, 2);
  db.prepare('UPDATE books SET allow_outbound_content=0 WHERE id=?').run(
    second,
  );
  await browser.reload();
  await wait(`one('.textLayer span')?.innerText.includes('Spaced')`);
  await evaluate(
    `const span=one('.textLayer span');window.getSelection().selectAllChildren(span);span.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))`,
  );
  await wait(
    `one('[data-toolbar-action="query"]:disabled') && document.body.innerText.includes('本书未授权')`,
  );
  await keys();
  await wait(`has('本书未授权') && label('检索范围')?.value==='book'`);
  await send('General question');
  await wait(`has('缓存写入')`);
  assert(requests.at(-1)?.includes('General question'));
  assert(!requests.at(-1)?.includes('Spaced reviews'));
  await close();
  await browser.setOffline(true);
  await wait(`one('[data-offline-page-hit] p')`);
  await evaluate(
    `const paragraph=one('[data-offline-page-hit] p');window.getSelection().selectAllChildren(paragraph);paragraph.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))`,
  );
  await wait(
    `one('[data-toolbar-action="query"]:disabled') && label('自由对话').disabled`,
  );
  await keys();
  assert.equal(await evaluate('return !!drawer'), false);
  browser.assertZeroErrors('narrow dialogue');
  assert(requests.length > 0);
  assert(requests.every((raw) => !Object.hasOwn(JSON.parse(raw), 'tools')));
  console.info(
    `720x900 dialogue and book change passed, ${requests.length} loopback calls`,
  );
});

await import('./e2e-dialogue-regressions.ts');
