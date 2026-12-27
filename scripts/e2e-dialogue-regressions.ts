import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  ChatMessageRecord,
  SendChatMessageRequest,
} from '../packages/shared/src/index.ts';
import { buildValidPdfFixture } from '../apps/server/test/pdf-fixture.ts';
import { CdpBrowser } from './lib/cdp-browser.ts';
import { withSmokeServer } from './lib/p1-smoke.ts';

await withSmokeServer('dialogue', async (server, url, resources) => {
  const db = server.getDatabase()!.db;
  const requests: Array<{
    messages: Array<{ role: string; content: string }>;
  }> = [];
  const held = new Map<string, ServerResponse>();
  const counts = new Map<string, number>();
  const delta = (content: string) =>
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    requests.push(payload);
    const question = payload.messages.at(-1).content as string;
    const count = (counts.get(question) ?? 0) + 1;
    counts.set(question, count);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(delta('Loopback delta'));
    if (
      (question.startsWith('Hold') && count === 1) ||
      question.startsWith('Anchor') ||
      (question.startsWith('Revoke') && count === 1) ||
      question.startsWith('Click send')
    ) {
      held.set(question, res);
      return;
    }
    res.end(
      delta(
        ' Answer [B1] [N1]' +
          (question.startsWith('Keyboard')
            ? '\n\n' + 'Dialogue scroll line.\n\n'.repeat(40)
            : ''),
      ) + 'data: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, '127.0.0.1', resolve),
  );
  resources.defer(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  async function api<Result>(
    path: string,
    body?: object,
    method = body ? 'POST' : 'GET',
  ): Promise<Result> {
    const response = await fetch(url + '/v1/' + path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert(
      response.ok,
      `${path} ${response.status} ${await response.clone().text()}`,
    );
    return (await response.json()) as Result;
  }
  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  await api('providers', {
    id: 'local',
    displayName: 'Local',
    defaultProtocol: 'openai-chat',
    baseUrl,
    apiKey: randomUUID(),
  });
  for (const modelId of ['model-one', 'model-two'])
    await api('models', {
      providerId: 'local',
      modelId,
      tier: 'standard',
      contextWindow: 32000,
      maxOutput: 4096,
      reasoningLevels: ['low', 'high'],
    });
  async function upload(pageCount: number) {
    const response = await fetch(
      url + '/v1/books?readingMode=reflective&allowOutboundContent=true',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/pdf',
          'x-filename': `Synthetic-${pageCount}.pdf`,
        },
        body: Uint8Array.from(
          buildValidPdfFixture({
            pages: Array.from({ length: pageCount }, (_, index) => ({
              lines: [
                {
                  text:
                    index === 0
                      ? `Active recall strengthens memory. Book ${pageCount} Page 1`
                      : `Other Page ${index + 1} Book ${pageCount}`,
                  y: 670,
                },
              ],
            })),
            outlines: [{ title: 'Synthetic Chapter', pageNumber: 1 }],
          }),
        ),
      },
    );
    assert.equal(response.status, 201);
    const { book, job } = (await response.json()) as {
      book: { id: string };
      job: { id: string };
    };
    await (await fetch(`${url}/v1/jobs/${job.id}/events`)).text();
    assert.equal(
      server.getParseJobQueue()!.getLatestJobForBook(book.id)?.status,
      'succeeded',
    );
    db.prepare('UPDATE books SET entry_card_dismissed=1 WHERE id=?').run(
      book.id,
    );
    return book.id;
  }
  const longBook = await upload(18);
  const narrowBook = await upload(12);
  const shortBook = await upload(3);
  db.exec(
    'UPDATE runtime_settings SET allow_ai_read_notes=1,auto_classify_notes=0',
  );
  const browser = await CdpBrowser.launch({ width: 1280, height: 800 });
  resources.defer(() => browser.close());
  const helpers = `const one=selector=>document.querySelector(selector), all=selector=>[...document.querySelectorAll(selector)], openSidebar=one('aside[aria-label="阅读侧栏"][data-state="open"]'), host=one('aside[aria-label="阅读侧栏"][data-state="open"] [data-dialogue-host]')||one('[data-dialogue-drawer]'), drawer=host&&host.getClientRects().length>0?host:null, canvas=one('.qiandu-zen-workbench'), label=name=>one('[aria-label="'+name+'"]'), button=name=>all('button').find(node=>node.innerText.trim()===name), has=text=>drawer?.innerText.includes(text);
    const pageInput = one('[data-mobile-reader-hud] input[aria-label="阅读进度"]') ?? label('输入印刷页码跳转');
    function fill(node,value){Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),'value').set.call(node,value);for(const type of ['input','change'])node.dispatchEvent(new Event(type,{bubbles:true}));}`;
  const evaluate = <Result = void>(code: string) =>
    browser.evaluate<Result>(`(()=>{${helpers}${code}})()`);
  const wait = (condition: string) =>
    browser.waitFor(
      condition,
      `(()=>{${helpers}return ${condition}})()`,
      12000,
      50,
    );
  const click = async (selector: string) => {
    await wait(selector);
    await evaluate(`(${selector}).click()`);
  };
  const mouseClick = async (selector: string) => {
    await wait(selector);
    await evaluate(
      `(${selector}).scrollIntoView({block:'center',behavior:'instant'})`,
    );
    await browser.waitFor(
      `stable hit target for ${selector}`,
      `(async()=>{${helpers}const node=(${selector});if(!node)return false;const before=node.getBoundingClientRect();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const after=node.getBoundingClientRect();const x=after.left+after.width/2,y=after.top+after.height/2;const hit=document.elementFromPoint(x,y);return node.isConnected&&Math.abs(before.left-after.left)<0.5&&Math.abs(before.top-after.top)<0.5&&!!hit&&(node===hit||node.contains(hit));})()`,
      12000,
      50,
    );
    const point = await evaluate<{ x: number; y: number }>(
      `const rect=(${selector}).getBoundingClientRect();return {x:rect.left+rect.width/2,y:rect.top+rect.height/2}`,
    );
    for (const type of ['mousePressed', 'mouseReleased'])
      await browser.send('Input.dispatchMouseEvent', {
        type,
        ...point,
        button: 'left',
        clickCount: 1,
      });
  };
  const focused = async (selector: string) => {
    const result = await evaluate<string>(
      `return document.activeElement===(${selector})?'ok':document.activeElement.outerHTML.slice(0,100)`,
    );
    assert.equal(
      result,
      'ok',
      `Expected focus on ${selector}, found ${result}`,
    );
  };
  const key = async (name: string, modifiers = 0) => {
    const codes: Record<string, number> = {
      j: 74,
      Tab: 9,
      PageDown: 34,
      PageUp: 33,
      ArrowDown: 40,
      ArrowUp: 38,
      ArrowLeft: 37,
      ArrowRight: 39,
      Escape: 27,
    };
    for (const type of ['keyDown', 'keyUp'])
      await browser.send('Input.dispatchKeyEvent', {
        type,
        key: name,
        code: name === 'j' ? 'KeyJ' : name,
        windowsVirtualKeyCode: codes[name],
        modifiers,
      });
  };
  const close = async () => {
    if (await evaluate<boolean>('return !!drawer')) {
      await click(`label('关闭对话')`);
      await wait('!drawer');
    }
  };
  const route = async (bookId: string, page: number) => {
    await close();
    await evaluate(`location.hash='#/'`);
    await wait('!canvas');
    await evaluate(`location.hash='#/books/${bookId}/read?page=${page}'`);
    await wait(
      `canvas && pageInput?.value==='${page}' && one('[data-physical-page="${page}"] .textLayer span')`,
    );
  };
  const open = async () => {
    if (
      await evaluate<boolean>(
        `return !!drawer && !!label('对话输入') && !label('对话输入').disabled`,
      )
    ) {
      await evaluate(`drawer.focus()`);
      return;
    }
    await evaluate(`label('自由对话').focus()`);
    await focused(`label('自由对话')`);
    await key('j', 2);
    await wait(`drawer && label('对话输入') && !label('对话输入').disabled`);
    await evaluate(`drawer.focus()`);
  };
  const send = async (question: string) => {
    await evaluate(`fill(label('对话输入'),${JSON.stringify(question)})`);
    await click(`button('发送')`);
    await wait(`has('Loopback delta')`);
  };
  const history = async (id: string) => {
    await open();
    await evaluate(`fill(label('切换会话'),${JSON.stringify(id)})`);
    await wait(
      `label('切换会话')?.value===${JSON.stringify(id)} && button('重试') && !button('重试').disabled`,
    );
  };
  const geometry = () =>
    evaluate<{ page: number; ratio: number; hud: number; top: number }>(
      `const boxes=all('[data-physical-page]').map(node=>({page:Number(node.dataset.physicalPage),rect:node.getBoundingClientRect(),height:(node.querySelector('.qiandu-pdf-stage,[data-page-placeholder]')||node).getBoundingClientRect().height}));const reference=canvas.getBoundingClientRect().top+56;const hit=boxes.find(box=>box.rect.top<=reference&&box.rect.top+box.height>reference)||boxes.find(box=>box.rect.top>reference);return {page:hit.page,ratio:Math.max(0,(reference-hit.rect.top)/hit.height),hud:Number(pageInput.value),top:canvas.scrollTop}`,
    );
  const failures: string[] = [];
  const check = (condition: unknown, description: string) => {
    if (!condition) failures.push(description);
  };
  const scenario = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
      console.info(`${name} completed`);
    } catch (error) {
      failures.push(`${name} ${String(error)}`);
    }
  };
  await browser.navigate(url);
  await evaluate(
    `window.dialogueSends=[];const originalFetch=window.fetch;window.fetch=function(input,init){if(window.failCapabilities&&String(input).includes('/capabilities')){window.failCapabilities=false;return Promise.reject(new TypeError('Synthetic capabilities loading failure'))}if(String(input).includes('/chat/threads/')&&String(input).endsWith('/messages')&&init?.body)window.dialogueSends.push(JSON.parse(init.body));return originalFetch.apply(this,arguments)}`,
  );

  await scenario('Spec 2 resize geometry', async () => {
    await route(longBook, 9);
    await open();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const wheel = await evaluate<number>(
      `return one('[data-physical-page="9"]').getBoundingClientRect().top`,
    );
    assert(wheel > 0);
    await browser.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: 300,
      y: 300,
      deltaY: wheel,
      deltaX: 0,
    });
    await wait(
      `Math.abs(one('[data-physical-page="9"]').getBoundingClientRect().top)<2`,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = await geometry();
    assert.equal(before.page, 9);
    assert(before.ratio > 0 && before.hud === 9);
    const drag = async (targetWidth: number) => {
      const box = await evaluate<{ left: number; width: number }>(
        `const rect=label('阅读侧栏').getBoundingClientRect();return {left:rect.left,width:rect.width}`,
      );
      const target = box.left - (targetWidth - box.width);
      for (const [type, horizontalPosition] of [
        ['mousePressed', box.left],
        ['mouseMoved', target],
        ['mouseReleased', target],
      ] as const)
        await browser.send('Input.dispatchMouseEvent', {
          type,
          x: horizontalPosition,
          y: 310,
          button: 'left',
          buttons: type === 'mouseReleased' ? 0 : 1,
          clickCount: 1,
        });
      await wait(
        `Math.abs(label('阅读侧栏').getBoundingClientRect().width-${targetWidth})<2`,
      );
      await new Promise((resolve) => setTimeout(resolve, 650));
      const after = await geometry();
      check(
        after.page === before.page &&
          after.hud === before.page &&
          Math.abs(after.ratio - before.ratio) < 0.02,
        `Spec 2 geometry before ${JSON.stringify(before)} after ${JSON.stringify(after)}`,
      );
      await send(`Geometry ${targetWidth}`);
      await wait(`has('缓存写入')`);
      const context = requests.at(-1)!.messages[0]!.content;
      check(
        context.includes('Other Page 9 Book 18') &&
          /"page":9,"current":true/.test(context),
        'Spec 2 upstream current page must be visible page 9',
      );
      const { progress } = await api<{
        progress: { currentPhysicalPage: number; scrollRatio: number };
      }>(`books/${longBook}/progress`);
      check(
        progress.currentPhysicalPage === 9 &&
          Math.abs(progress.scrollRatio - before.ratio) < 0.02,
        `Spec 2 persisted progress ${JSON.stringify(progress)}`,
      );
      const local = await evaluate<{
        physicalPage: number;
        scrollRatio: number;
      }>(
        `return JSON.parse(localStorage.getItem('qiandu:reading-positions:v1'))[${JSON.stringify(longBook)}]`,
      );
      check(
        local.physicalPage === 9 &&
          Math.abs(local.scrollRatio - before.ratio) < 0.02,
        'Spec 2 browser saved page and ratio',
      );
      const hudFits = await evaluate<boolean>(
        `const rect=label('下一页').getBoundingClientRect();return rect.right<=label('阅读侧栏').getBoundingClientRect().left`,
      );
      check(hudFits, 'Spec 2 HUD next-page control stays in remaining canvas');
      console.info(
        `Spec 2 geometry target ${targetWidth} before ${JSON.stringify(before)} after ${JSON.stringify(after)} saved ${progress.currentPhysicalPage} ratio ${progress.scrollRatio}`,
      );
    };
    await drag(400);
    await drag(300);
    await close();
    await new Promise((resolve) => setTimeout(resolve, 350));
    const afterClose = await geometry();
    check(
      afterClose.page === 9 && Math.abs(afterClose.ratio - before.ratio) < 0.02,
      'Spec 2 close preserves reading position',
    );
    await evaluate(`location.hash='#/'`);
    await wait('!canvas');
    await evaluate(`location.hash='#/books/${longBook}/read'`);
    await wait(
      `canvas && pageInput?.value==='9' && one('[data-physical-page="9"] .textLayer span')`,
    );
    const restored = await geometry();
    check(
      restored.page === 9 && Math.abs(restored.ratio - before.ratio) < 0.02,
      'Spec 2 exit and reopen restore page and ratio',
    );
  });

  for (const [width, height, book, page, destination] of [
    [720, 900, narrowBook, 1, 'shelf'],
    [720, 900, shortBook, 3, 'shelf'],
    [1280, 800, shortBook, 3, 'page'],
    [1280, 800, shortBook, 3, 'model'],
    [1280, 800, shortBook, 3, 'new'],
    [720, 900, shortBook, 3, 'page'],
    [720, 900, shortBook, 3, 'model'],
    [720, 900, shortBook, 3, 'new'],
  ] as const) {
    await scenario(
      `Standards S4 Spec 1 retry ${width} page ${page} ${destination}`,
      async () => {
        await browser.setViewport(width, height);
        await route(book, page);
        await open();
        const question = `Hold ${width} ${book} ${destination}`;
        await send(question);
        const initial = await evaluate<SendChatMessageRequest>(
          `return window.dialogueSends.at(-1)`,
        );
        const id = await evaluate<string>(`return label('切换会话').value`);
        await click(`button('停止生成')`);
        const first = db
          .prepare(
            "SELECT request_id,model_meta_json FROM chat_messages WHERE thread_id=? AND role='user'",
          )
          .get(id)!;
        const original = JSON.parse(
          String(first.model_meta_json),
        ).requestOptions;
        assert.equal(original.physicalPage, page);
        await close();
        if (destination === 'shelf') {
          await evaluate(`location.hash='#/'`);
          await wait('!canvas');
        } else {
          await click(`label('上一页')`);
          await wait(`pageInput.value==='2'`);
        }
        await history(id);
        const edited = destination === 'model';
        const fresh = destination === 'new';
        const nextQuestion = fresh ? `New ${width}` : question;
        if (edited) await evaluate(`fill(label('对话模型'),'local/model-two')`);
        if (fresh)
          await evaluate(
            `fill(label('对话输入'),${JSON.stringify(nextQuestion)})`,
          );
        const labels = await evaluate<{ scope: string; retry: string }>(
          `return {scope:label('检索范围').selectedOptions[0].text,retry:button('重试').parentElement.innerText}`,
        );
        check(
          labels.retry.includes(`第 ${page} 页`) &&
            (destination === 'shelf'
              ? !labels.scope.includes('页')
              : labels.scope.includes('第 2 页')),
          `S4 ${width} ${destination} before click ${JSON.stringify(labels)}`,
        );
        const beforeCount = requests.length;
        await click(fresh ? `button('发送')` : `button('重试')`);
        await wait(`has('缓存写入')`);
        const sent = await evaluate<SendChatMessageRequest>(
          `return window.dialogueSends.at(-1)`,
        );
        const targetPage = fresh ? 2 : page;
        assert.equal(requests.length, beforeCount + 1);
        assert.equal(sent.physicalPage, targetPage);
        assert.equal(sent.content, nextQuestion);
        if (edited || fresh) assert.notEqual(sent.requestId, first.request_id);
        else assert.deepEqual(sent, initial);
        if (edited) assert.equal(sent.model, 'local/model-two');
        const upstreamRequest = requests.at(-1)!;
        if (page === 3)
          assert(
            upstreamRequest.messages[0]!.content.includes(
              `Other Page ${targetPage} Book 3`,
            ),
          );
        check(
          upstreamRequest.messages.filter(
            (message) =>
              message.role === 'user' && message.content === nextQuestion,
          ).length === (edited ? 2 : 1),
          'S4 upstream question count',
        );
        check(
          upstreamRequest.messages[0]!.content.includes(
            `"page":${targetPage},"current":true`,
          ),
          'S4 upstream original page current true',
        );
        const rows = db
          .prepare(
            'SELECT role FROM chat_messages WHERE thread_id=? ORDER BY rowid',
          )
          .all(id);
        const userCount = edited || fresh ? 2 : 1;
        assert.deepEqual(
          rows.map((row) => row.role),
          [...Array<string>(userCount).fill('user'), 'assistant'],
        );
        assert.equal(
          db
            .prepare(
              `SELECT json_extract(model_meta_json,'$.requestOptions.physicalPage') AS page FROM chat_messages WHERE thread_id=? AND request_id=?`,
            )
            .get(id, sent.requestId)?.page,
          targetPage,
        );
        check(
          await evaluate(
            `return all('[data-message-role="user"]').length===${userCount}`,
          ),
          'S4 UI reader question count',
        );
        console.info(
          `S4 ${width} ${destination} ${JSON.stringify(labels)} sent ${targetPage} SQLite ${JSON.stringify(rows)}`,
        );
      },
    );
  }

  async function checkKeys(focus: string) {
    const before = await geometry();
    for (const name of [
      'PageDown',
      'PageUp',
      'ArrowDown',
      'ArrowUp',
      'ArrowLeft',
      'ArrowRight',
    ]) {
      await focused(focus);
      await key(name);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const after = await geometry();
      assert(
        before.page === after.page &&
          before.hud === after.hud &&
          Math.abs(before.top - after.top) < 1,
        `${focus} ${name} moved ${JSON.stringify(before)} ${JSON.stringify(after)}`,
      );
    }
  }
  for (const [width, height] of [
    [1280, 800],
    [720, 900],
  ] as const) {
    await scenario(`Spec 3 keyboard isolation ${width}`, async () => {
      await browser.setViewport(width!, height!);
      await route(shortBook, 1);
      await open();
      await send(`Keyboard ${width}`);
      await wait(`has('缓存写入') && drawer.querySelector('a')`);
      for (const focus of [
        'drawer',
        `label('关闭对话')`,
        `label('对话输入')`,
        `drawer.querySelector('a')`,
      ]) {
        await evaluate(`(${focus}).focus()`);
        await checkKeys(focus);
      }
      const log = await evaluate<{ x: number; y: number; top: number }>(
        `const scroller=one('[data-dialogue-scroll]'),rect=scroller.getBoundingClientRect();return {x:rect.left+60,y:rect.top+Math.min(rect.height-10,rect.height/2),top:scroller.scrollTop}`,
      );
      assert(log.top > 0);
      const beforeScroll = await geometry();
      await browser.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: log.x,
        y: log.y,
        deltaX: 0,
        deltaY: -300,
      });
      await wait(`one('[data-dialogue-scroll]').scrollTop<${log.top}`);
      const afterScroll = await geometry();
      check(
        beforeScroll.page === afterScroll.page &&
          Math.abs(beforeScroll.top - afterScroll.top) < 1,
        'Spec 3 drawer scroll remains isolated',
      );
      if (width === 1280) {
        await evaluate(`canvas.tabIndex=-1;canvas.focus()`);
        await focused('canvas');
        const before = await geometry();
        await key('PageDown');
        await wait(`Number(pageInput.value)>${before.hud}`);
        await evaluate(`drawer.focus()`);
        await focused('drawer');
      }
      await key('Escape');
      await wait('!drawer');
      await wait(`document.activeElement===label('自由对话')`);
    });
    const mouseSend = async (text: string) => {
      await route(shortBook, 1);
      await open();
      await mouseClick(`label('对话输入')`);
      await browser.send('Input.insertText', { text });
      await mouseClick(`button('发送')`);
      await wait(`has('Loopback delta') && button('停止生成')`);
      assert.equal(counts.get(text), 1);
    };
    await scenario(`Spec 3 focused stop completion ${width}`, async () => {
      const text = `Click send tab ${width}`;
      await mouseSend(text);
      const stop = `button('停止生成')`;
      for (let index = 0; index < 20; index++) {
        await key('Tab');
        if (await evaluate<boolean>(`return document.activeElement===${stop}`))
          break;
      }
      await focused(stop);
      assert.equal((await geometry()).hud, 1);
      held.get(text)!.end(delta(' completed') + 'data: [DONE]\n\n');
      await wait(`!${stop} && has('completed') && has('缓存写入')`);
      await focused('drawer');
      await checkKeys('drawer');
      await key('Escape');
      await wait(`!drawer && document.activeElement===label('自由对话')`);
    });
    await scenario(`Spec 3 mouse send ${width}`, async () => {
      const text = `Click send ${width}`;
      await mouseSend(text);
      check(
        await evaluate(`return drawer.contains(document.activeElement)`),
        `Spec 3 ${width} send focus lost during stream`,
      );
      await checkKeys('drawer');
      if (width === 1280) {
        await evaluate(`canvas.tabIndex=-1;canvas.focus()`);
        await focused('canvas');
      }
      held.get(text)!.end(delta(' completed') + 'data: [DONE]\n\n');
      await wait(`has('缓存写入')`);
      if (width === 1280) {
        await focused('canvas');
        await key('PageDown');
        await wait(`pageInput.value==='2'`);
        await close();
        await open();
        await evaluate(`fill(label('对话输入'),'Mouse send completed')`);
        await mouseClick(`button('发送')`);
        await wait(`has('缓存写入')`);
      }
      await checkKeys('drawer');
      await key('Escape');
      await wait(`!drawer && document.activeElement===label('自由对话')`);
    });
    let id = '';
    const entry = `one('[data-open-reflective-dialogue]')`;
    const readerWords = `Reader insight ${width}`;
    const selectHistory = async () => {
      assert(id);
      await open();
      await evaluate(`fill(label('切换会话'),${JSON.stringify(id)})`);
      await wait(
        `has('缓存写入') && has('${readerWords}') && button('存为体悟卡')`,
      );
      await focused('drawer');
    };
    await scenario(`Spec 3 page 3 highlight ${width}`, async () => {
      await route(shortBook, 3);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await evaluate(
        `const span=one('[data-physical-page="3"] .textLayer span');window.getSelection().selectAllChildren(span);span.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}))`,
      );
      await click(`one('[data-toolbar-action="highlight"]')`);
      await wait(`one('[data-physical-page="3"] [data-highlight-note-id]')`);
      await mouseClick(entry);
      await wait(`drawer && label('对话输入') && !label('对话输入').disabled`);
      assert(await evaluate(`return has('我的划线') && has('Other Page 3')`));
      await send(readerWords);
      await wait(`has('缓存写入') && button('存为体悟卡')`);
      id = await evaluate(`return label('切换会话').value`);
      assert.equal((await geometry()).hud, 3);
    });
    for (const [index, action] of [
      [0, 'Escape'],
      [1, 'Escape'],
      [1, '取消'],
      [0, '保存'],
    ] as const) {
      await scenario(
        `Spec 3 ${width} insight trigger ${index} ${action}`,
        async () => {
          if (!(await evaluate<boolean>(`return !!drawer`)))
            await selectHistory();
          const trigger = `all('button').filter(node=>node.innerText.trim()==='存为体悟卡')[${index}]`;
          await evaluate(`window.expectedTrigger=${trigger}`);
          await mouseClick(trigger);
          await wait(
            `label('体悟卡正文')?.value===${JSON.stringify(readerWords)} && document.activeElement===label('体悟卡正文')`,
          );
          if (index === 0 && action === 'Escape') {
            for (const focus of [
              `one('[data-dialogue-surface]')`,
              `label('体悟卡正文')`,
              `button('保存')`,
            ]) {
              await evaluate(`(${focus}).focus()`);
              await checkKeys(focus);
            }
          }
          if (action === 'Escape') {
            await new Promise((resolve) => setTimeout(resolve, 200));
            await focused(
              index === 0 ? `button('保存')` : `label('体悟卡正文')`,
            );
            await key('Escape');
          } else await mouseClick(`button('${action}')`);
          await wait(`!label('体悟卡正文') && drawer`);
          if (action === '保存') await wait(`has('已存为体悟卡')`);
          await new Promise((resolve) => setTimeout(resolve, 420));
          await checkKeys('window.expectedTrigger');
          if (action === 'Escape') {
            await focused('window.expectedTrigger');
            await key('Escape');
            await wait('!drawer');
            await new Promise((resolve) => setTimeout(resolve, 200));
            await focused(index === 0 ? entry : `label('自由对话')`);
          }
        },
      );
    }
    await scenario(`Spec 3 ${width} history alone`, async () => {
      await close();
      await selectHistory();
      await key('Escape');
      await wait('!drawer');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await focused(`label('自由对话')`);
    });
    await scenario(`Spec 3 ${width} unavailable trigger`, async () => {
      await selectHistory();
      await mouseClick(`button('存为体悟卡')`);
      await wait(`document.activeElement===label('体悟卡正文')`);
      await evaluate(`button('存为体悟卡').remove()`);
      await mouseClick(`button('取消')`);
      await wait(`!label('体悟卡正文') && drawer===document.activeElement`);
      await checkKeys('drawer');
      await key('Escape');
      await wait(`!drawer && document.activeElement===label('自由对话')`);
    });
    await scenario(
      `Spec 3 ${width} route unmount with insight open`,
      async () => {
        await selectHistory();
        await mouseClick(`button('存为体悟卡')`);
        await wait(`document.activeElement===label('体悟卡正文')`);
        await evaluate(`location.hash='#/'`);
        await wait(
          `!canvas && !drawer && !label('体悟卡正文') && label('自由对话')`,
        );
        await evaluate(`label('自由对话').focus()`);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await focused(`label('自由对话')`);
      },
    );
    if (width === 1280) {
      await route(longBook, 1);
      db.prepare(`DELETE FROM notes WHERE book_id=?`).run(shortBook);
    }
  }

  await scenario('Standards B no page on library retry', async () => {
    await route(shortBook, 3);
    await open();
    await evaluate(`fill(label('检索范围'),'library')`);
    const text = 'Hold library retry';
    await send(text);
    const original = await evaluate<SendChatMessageRequest>(
      `return window.dialogueSends.at(-1)`,
    );
    assert.equal(original.scope, 'library');
    assert.equal(original.physicalPage, undefined);
    await click(`button('停止生成')`);
    await wait(`button('重试')`);
    assert(
      await evaluate(
        `return label('检索范围').selectedOptions[0].text==='全书库' && button('重试').parentElement.innerText.includes('重试范围：全书库') && !button('重试').parentElement.innerText.includes('页')`,
      ),
    );
    await click(`button('重试')`);
    await wait(`has('缓存写入')`);
    assert.deepEqual(
      await evaluate<SendChatMessageRequest>(
        `return window.dialogueSends.at(-1)`,
      ),
      original,
    );
    assert.equal(counts.get(text), 2);
    assert(!requests.at(-1)!.messages[0]!.content.includes('"current":true'));
    await close();
  });

  await scenario(
    'Standards S4 explicit model and search option edits',
    async () => {
      await route(shortBook, 3);
      await open();
      const question = 'Hold explicit changes';
      await send(question);
      const id = await evaluate<string>(`return label('切换会话').value`);
      const original = await evaluate<SendChatMessageRequest>(
        `return window.dialogueSends.at(-1)`,
      );
      await click(`button('停止生成')`);
      await evaluate(
        `fill(label('对话模型'),'local/model-two');fill(label('推理强度'),'high')`,
      );
      await click(
        `all('label').find(node=>node.innerText==='笔记').querySelector('input')`,
      );
      await click(`button('重试')`);
      await wait(`has('缓存写入')`);
      const edited = await evaluate<SendChatMessageRequest>(
        `return window.dialogueSends.at(-1)`,
      );
      assert.notEqual(edited.requestId, original.requestId);
      assert.equal(edited.model, 'local/model-two');
      assert.equal(edited.reasoningLevel, 'high');
      assert.equal(edited.useNoteSearch, true);
      assert.equal(edited.physicalPage, 3);
      const users = db
        .prepare(
          "SELECT request_id FROM chat_messages WHERE thread_id=? AND role='user'",
        )
        .all(id);
      assert.equal(users.length, 2);
      await close();
    },
  );

  await scenario(
    'Standards S4 passive note capability changes preserve the request',
    async () => {
      await route(shortBook, 3);
      await open();
      await click(
        `all('label').find(node=>node.innerText==='笔记').querySelector('input')`,
      );
      await send('Hold passive capability');
      const original = await evaluate<SendChatMessageRequest>(
        `return window.dialogueSends.at(-1)`,
      );
      const id = await evaluate<string>(`return label('切换会话').value`);
      await click(`button('停止生成')`);
      await close();
      db.exec('UPDATE runtime_settings SET allow_ai_read_notes=0');
      await history(id);
      assert(
        await evaluate(
          `const input=all('label').find(node=>node.innerText==='笔记').querySelector('input');return input.disabled&&input.checked`,
        ),
      );
      await click(`button('重试')`);
      await wait(`has('缓存写入')`);
      assert.deepEqual(
        await evaluate<SendChatMessageRequest>(
          `return window.dialogueSends.at(-1)`,
        ),
        original,
      );
      assert.equal(
        db
          .prepare(
            "SELECT count(*) AS count FROM chat_messages WHERE thread_id=? AND role='user'",
          )
          .get(id)?.count,
        1,
      );
      db.exec('UPDATE runtime_settings SET allow_ai_read_notes=1');
      await close();
    },
  );

  await scenario('Standards S6 capability retry gate', async () => {
    await route(shortBook, 1);
    await open();
    await send('Hold capability');
    const id = await evaluate<string>(`return label('切换会话').value`);
    await click(`button('停止生成')`);
    await close();
    db.exec('UPDATE runtime_settings SET ai_enabled=0');
    await evaluate(`label('自由对话').focus()`);
    await focused(`label('自由对话')`);
    await key('j', 2);
    await wait(`drawer && all('option').some(node=>node.value==='${id}')`);
    await evaluate(`fill(label('切换会话'),${JSON.stringify(id)})`);
    await wait(`has('上次回复尚未完成')`);
    const before = requests.length;
    check(
      await evaluate(`return button('重试').disabled && has('AI 已关闭')`),
      'S6 retry disabled and explains AI off',
    );
    await click(`button('重试')`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    check(
      requests.length === before,
      'S6 disabled actual click sends zero requests',
    );
    db.exec('UPDATE runtime_settings SET ai_enabled=1');
    await click(`button('重新检查权限')`);
    await wait(
      `button('重试') && !button('重试').disabled && !label('对话输入').disabled`,
    );
    await click(`button('重试')`);
    await wait(`has('缓存写入')`);
    check(requests.length === before + 1, 'S6 restored AI permits one retry');
  });
  await scenario(
    'Standards S6 initialization loading failure can reload',
    async () => {
      await close();
      await evaluate(`window.failCapabilities=true;label('自由对话').focus()`);
      await focused(`label('自由对话')`);
      await key('j', 2);
      await wait(
        `has('Synthetic capabilities loading failure') && button('重试')`,
      );
      assert(await evaluate(`return !button('重试').disabled`));
      const before = requests.length;
      await click(`button('重试')`);
      await wait(`label('对话输入') && !label('对话输入').disabled`);
      assert.equal(requests.length, before);
    },
  );
  await scenario(
    'Standards S5 Spec 4 cross-page reanchor during stream',
    async () => {
      await route(shortBook, 1);
      db.prepare(
        `INSERT INTO notes (id,book_id,type,body,anchor_kind,physical_page,printed_page,layer_type,start_offset,end_offset,quote,created_at,updated_at) VALUES ('trace',?,'margin','','quote',1,'1','native',0,13,'Active recall','now','now')`,
      ).run(shortBook);
      await open();
      await click(
        `all('label').find(node=>node.innerText==='笔记').querySelector('input')`,
      );
      const question = 'Anchor Active';
      await send(question);
      const id = await evaluate<string>(`return label('切换会话').value`);
      assert(
        requests
          .at(-1)!
          .messages[0]!.content.includes(
            '[N1] {"body":"","quote":"Active recall"}',
          ),
      );
      const anchor = {
        kind: 'quote',
        physicalPage: 2,
        printedPage: '2',
        layerType: 'native',
        startOffset: 0,
        endOffset: 12,
        quote: 'Other Page 2',
        contextBefore: '',
        contextAfter: '',
      };
      await api('notes/trace/reanchor', { anchor });
      assert.deepEqual(
        {
          ...db
            .prepare(
              "SELECT anchor_status,physical_page,start_offset,end_offset,quote FROM notes WHERE id='trace'",
            )
            .get(),
        },
        {
          anchor_status: 'anchored',
          physical_page: 2,
          start_offset: 0,
          end_offset: 12,
          quote: 'Other Page 2',
        },
      );
      held.get(question)!.end(delta(' [N1]') + 'data: [DONE]\n\n');
      await wait(`has('缓存写入')`);
      const result = await api<{ messages: ChatMessageRecord[] }>(
        `chat/threads/${id}`,
      );
      assert.deepEqual(result.messages.at(-1)!.jumpCards, []);
      assert.equal(
        db
          .prepare(
            "SELECT jump_cards_json FROM chat_messages WHERE thread_id=? AND role='assistant'",
          )
          .get(id)?.jump_cards_json,
        '[]',
      );
      assert(
        await evaluate(
          `return !drawer.querySelector('a[href*="noteId="]') && has('[N1]')`,
        ),
      );
    },
  );
  await scenario('Standards S1 Spec 5 revoke and click retry', async () => {
    await close();
    await evaluate(`location.hash='#/'`);
    await wait('!canvas');
    await open();
    const question = 'Revoke strengthens';
    await send(question);
    const first = await evaluate<SendChatMessageRequest>(
      `return window.dialogueSends.at(-1)`,
    );
    assert(
      requests
        .at(-1)!
        .messages[0]!.content.includes('Active recall strengthens memory'),
    );
    db.exec('UPDATE books SET allow_outbound_content=0');
    held
      .get(question)!
      .end(
        delta(' Active recall strengthens memory. [B1]') + 'data: [DONE]\n\n',
      );
    await wait(`button('重试') && !button('停止生成')`);
    assert(
      await evaluate(`return has('book_not_authorized') || has('未授权')`),
    );
    await click(`button('重试')`);
    await wait(`has('缓存写入')`);
    const second = await evaluate<SendChatMessageRequest>(
      `return window.dialogueSends.at(-1)`,
    );
    assert.deepEqual(first, second);
    assert.equal(counts.get(question), 2);
    assert(!JSON.stringify(requests.at(-1)).includes('Active recall'));
    db.exec("UPDATE books SET deleted_at='expired',purge_after_ms=1");
    assert.equal(server.purgeExpiredBooks().purgedCount, 3);
    assert.equal(
      db
        .prepare('SELECT 1 FROM gateway_idempotency WHERE request_id=?')
        .get(first.requestId),
      undefined,
    );
    assert(
      !JSON.stringify(db.prepare('SELECT * FROM chat_messages').all()).includes(
        'Active recall strengthens memory',
      ),
    );
  });
  assert(requests.length > 0);
  if (failures.length) throw new Error(failures.join('\n'));
  browser.assertZeroErrors('dialogue regressions');
  console.info(
    `Dialogue regression evidence passed with ${requests.length} real loopback calls`,
  );
});
