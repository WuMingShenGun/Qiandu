import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createManualClock } from '../packages/shared/src/clock.ts';
import { cognitiveModel, sources } from '../apps/server/test/p1-model.ts';
import { CdpBrowser } from './lib/cdp-browser.ts';
import { cognitiveBrowser } from './lib/cognitive-browser.ts';
import { withSmokeServer } from './lib/p1-smoke.ts';
import { startLlmUpstreamStub } from './lib/e2e-stubs.ts';

for (const [width, height] of [
  [1280, 800],
  [720, 900],
] as const) {
  const clock = createManualClock('2026-12-16T12:00:00.000Z');
  await withSmokeServer(
    'dialogue',
    async (server, url, resources) => {
      const db = server.getDatabase()!.db;
      const secret = randomUUID();
      const model = cognitiveModel();
      let grades = 0;
      const upstream = await startLlmUpstreamStub(secret, (prompt) => {
        if (prompt.includes('# Review keyword extraction v1'))
          return { keywords: ['主动', '练习', '反馈'] };
        const variant = prompt.includes('# Review variant grade');
        if (!variant && !prompt.includes('# Review grade'))
          return model.answer(prompt);
        grades++;
        const input = JSON.parse(
          prompt.split('INPUT JSON\n')[1]!.split('\n')[0]!,
        ) as { coverageObjects: { objectId: string }[] };
        return {
          overallFeedback: '复习判定完成。',
          pointJudgments: input.coverageObjects.map(({ objectId }) => ({
            objectId,
            verdict: variant ? 'hit' : 'missed',
            feedback: variant ? '迁移正确。' : '还需说明练习的作用。',
            verbatimCopyDetected: false,
            evidenceAnchors: [{ physicalPage: 1, quote: sources.en[0] }],
          })),
        };
      });
      resources.defer(() => upstream.close());
      const browser = await CdpBrowser.launch({ width, height });
      resources.defer(() => browser.close());
      const {
        go,
        configureModel,
        importBook,
        press,
        select,
        wait,
        text,
        answer,
        evaluate,
      } = cognitiveBrowser(browser);
      await browser.navigate(url + '/#/settings/models');
      await text('默认模型');
      await text('AI 供应商管理');
      await configureModel(upstream.baseUrl, secret);
      await importBook();
      await text('已备课');
      for (const task of [
        'prep-extract',
        'prep-structure',
        'prep-questions',
        'prep-qc',
        'prep-companion-lesson',
        'prep-qc-companion-lesson',
      ] as const)
        assert(model.hits[task] > 0);
      const bookId = String(db.prepare('SELECT id FROM books').get()!.id);
      await press('进入阅读工作台');
      await wait(
        `!!one('article[data-physical-page="1"] .qiandu-pdf-stage canvas') && !!one('form[title*="物理页"]')`,
      );
      await select('[aria-label="展开阅读侧栏"]');
      await wait(
        `one('aside[aria-label="阅读侧栏"]')?.dataset.state === 'open' && !!one('[data-companion-create-thread]')`,
      );
      await select('[data-companion-create-thread]');
      await wait(
        `!!one('[data-companion-thread-title]') && !!one('[data-companion-stance="A"]')`,
      );
      await select('[data-companion-stance="A"]');
      await wait(`!!one('[data-companion-message-kind="prediction"]')`);
      await answer('伴读输入', '我猜先回忆再核对会记得更牢。');
      await press('发送');
      await wait(`!!one('[data-companion-read-done]')`);
      await select('[data-companion-read-done]');
      await wait(`!!one('[data-companion-message-kind="challenge"]')`);
      await answer(
        '伴读输入',
        '主动练习能巩固记忆，提取后的反馈也能纠正错误。',
      );
      await press('发送');
      await wait(
        `!!one('[data-companion-confirm-card="pending"]') && !one('[data-companion-confirm-point]')`,
      );
      await select('[data-companion-confirm-toggle]');
      await wait(`!!one('[data-companion-confirm-point]')`);
      await select('[data-companion-adjust="downgrade_one"]');
      await wait(`has('已调整 1 点')`);
      await select('[data-companion-confirm-primary]');
      await wait(`!!one('[data-companion-confirm-card="confirmed"]')`);
      assert(model.hits['companion-grade'] > 0);
      assert(model.hits['companion-coach'] > 0);
      assert.equal(
        db
          .prepare(
            `SELECT count(*) AS n FROM knowledge_objects WHERE status='judged'`,
          )
          .get()!.n,
        3,
      );
      assert.equal(
        db.prepare('SELECT count(*) AS n FROM review_reservations').get()!.n,
        0,
      );
      const judgedRows = db
        .prepare(
          `SELECT id,statement FROM knowledge_objects WHERE status='judged' ORDER BY id`,
        )
        .all() as Array<{ id: string; statement: string }>;
      const first = String(
        db
          .prepare(
            `SELECT knowledge_object_id FROM review_items WHERE last_rating='hard'`,
          )
          .get()!.knowledge_object_id,
      );
      const firstStatement = judgedRows.find(
        (row) => row.id === first,
      )!.statement;
      const otherStatements = judgedRows
        .filter((row) => row.id !== first)
        .map((row) => row.statement);
      assert.equal(judgedRows.length, 3);
      await go('#/review');
      await text('近期复习计划');
      await wait(
        `all('[data-upcoming-status="judged"]').length===3 && has('次日等待排入复习') && has('100 分') && !!one('[aria-label="更晚"]')`,
      );
      assert(
        await evaluate(
          `return one('[aria-label="未来 7 天"]').innerText.includes(${JSON.stringify(firstStatement)})`,
        ),
      );
      assert(
        await evaluate(
          `const later=one('[aria-label="更晚"]').innerText;return ${JSON.stringify(otherStatements)}.every(text=>later.includes(text))`,
        ),
      );
      assert(
        await evaluate(
          `return one('[aria-label="近期复习计划"]').innerText.includes('预计复习') && document.documentElement.scrollWidth<=innerWidth`,
        ),
      );
      const day = 86_400_000;
      clock.advanceBy(5 * day);
      await go('#/');
      await wait(
        "one('a[href=\"#/review\"]')?.innerText.includes('1 到期 · 1 新 · 1 组')",
      );
      await select('a[href="#/review"]');
      await text('今天 1 个到期 · 1 个新 · 分 1 组 · 待安排复习 0');
      await press('开始复习');
      await answer('自由回忆', '暂时想不起来。');
      await press('提交回忆');
      await text('只看提示词');
      await answer('关键词再提取', '需要再看一次依据。');
      await press('继续');
      await text('对照原文');
      await text(sources.en[0]!);
      await press('继续到变式题');
      await text('如何迁移方法');
      await answer('变式题回答', '用卡片练习回忆。');
      await press('提交变式回答');
      await text('逐点自评');
      await wait("all('[data-object-id] button').length===4");
      await press('轻松');
      await wait("one('[aria-pressed=true][aria-label$=轻松]')");
      await press('查看复习结果');
      await text('本次结果');
      await press('结束并保存');
      await text('本次复习已完成');
      await wait('!!one(\'[aria-label="复习结果"]\')');
      const settlement = await evaluate<string>(
        'return one(\'[aria-label="复习结果"]\').innerText',
      );
      assert(settlement.includes(firstStatement));
      assert(!settlement.includes(first));
      assert(!settlement.includes('100 分'));
      assert(settlement.includes('轻松'));
      assert(settlement.includes('下次复习'));
      assert(
        await evaluate(
          'return !one(\'[aria-label="复习结果"] [data-mastery-color]\')',
        ),
      );
      assert.equal(grades, 3);
      assert.deepEqual(
        db
          .prepare(
            `SELECT knowledge_object_id FROM review_logs l JOIN review_items i ON i.id=l.review_item_id WHERE l.rating='easy' AND rating_source='user_self_rated'`,
          )
          .all()
          .map((row) => row.knowledge_object_id),
        [first],
      );
      clock.advanceBy(5 * day);
      await browser.reload();
      await text('今天 2 个到期 · 2 个新 · 分 1 组');
      await press('开始复习');
      await text('先合上书');
      await press('延期到明天');
      await text('本次复习已完成');
      assert.equal(
        db.prepare('SELECT count(*) AS n FROM review_deferrals').get()!.n,
        2,
      );
      clock.advanceBy(day);
      await browser.reload();
      await text('今天 2 个到期 · 2 个新 · 分 1 组');
      await press('下一题');
      await answer('自由回忆', '明天继续这道题。');
      await wait(
        `(await api('review/sessions/active')).session?.draft?.answerText==='明天继续这道题。'`,
      );
      const lease = db.prepare(
        'SELECT DISTINCT session_id,token FROM review_leases',
      );
      const active = lease.all();
      assert.equal(active.length, 1);
      await browser.reload();
      await wait(`one('[aria-label="自由回忆"]')?.value==='明天继续这道题。'`);
      assert.deepEqual(lease.all(), active);
      await go('#/books/' + bookId);
      await press('知识图谱');
      await text('2 个论点 · 6 个知识点');
      if (width === 720) {
        await wait("!!one('[data-graph-outline]') && !one('.graph-canvas')");
        await select('[data-graph-outline] summary[data-graph-node]');
        await select('[data-graph-outline] button[data-graph-node]');
        await wait(
          "!!one('[data-graph-outline] .graph-details [aria-label=节点纠错]')",
        );
        await press('切换自由画布');
      }
      await wait(
        '!!one(\'[data-graph-kind="root"]\') && !!one(\'[data-graph-kind="chapter"]\') && !!one(\'[data-graph-kind="cluster"]\') && all(\'[data-graph-kind="object"]\').length===0',
      );
      await press('主动回忆能巩固记忆。');
      await wait("one('.graph-details').innerText.includes('展开知识点')");
      await wait("!one('.graph-relations')");
      await select('[data-graph-toggle^="cluster:"]');
      await wait(
        "all('[data-graph-kind=\"object\"]').length===3 && one('.graph-details').innerText.includes('收起知识点')",
      );
      await select('[data-graph-toggle^="cluster:"]');
      await wait(
        "all('[data-graph-kind=\"object\"]').length===0 && one('.graph-details').innerText.includes('展开知识点')",
      );
      await press('展开知识点');
      await wait(
        "all('[data-graph-kind=\"object\"]').length===3 && one('.graph-details').innerText.includes('收起知识点')",
      );
      await select('[data-graph-toggle^="chapter:"]');
      await wait(
        "all('[data-graph-kind=\"object\"]').length===0 && one('.graph-details').innerText.includes('展开知识点')",
      );
      await press('展开知识点');
      await wait(
        "all('[data-graph-kind=\"object\"]').length===3 && one('.graph-details').innerText.includes('收起知识点')",
      );
      await press('全部展开');
      await press('适应画布');
      await wait('all(\'[data-graph-kind="object"]\').length===6');
      await press('仅看论点');
      await wait('all(\'[data-graph-kind="object"]\').length===0');
      await press('全部展开');
      await press('适应画布');
      await wait('all(\'[data-graph-kind="object"]\').length===6');
      assert(await evaluate("return !one('.graph-relations')"));
      await press('显示全部关系线');
      await wait(
        "one('.graph-relation-toggle').getAttribute('aria-pressed')==='true' && one('.graph-relations')?.textContent.includes('因果')",
      );
      await press('显示全部关系线');
      await wait(
        "one('.graph-relation-toggle').getAttribute('aria-pressed')==='false' && !one('.graph-relations')",
      );
      const edgeSource = String(
        (
          db
            .prepare(
              "SELECT source_id AS id FROM knowledge_edges WHERE book_id=? AND layer='l2' LIMIT 1",
            )
            .get(bookId) as { id?: string } | undefined
        )?.id ?? '',
      );
      assert(edgeSource);
      await select(`[data-graph-node="${edgeSource}"]`);
      await wait(
        "!!one('.graph-relations .graph-relation--highlighted') && one('.graph-relations').textContent.includes('因果')",
      );
      const zoomBefore = await evaluate<string>(
        "return one('[data-graph-zoom]').innerText",
      );
      await press('放大');
      await wait(
        `one('[data-graph-zoom]').innerText!==${JSON.stringify(zoomBefore)}`,
      );
      const zoomIn = await evaluate<string>(
        "return one('[data-graph-zoom]').innerText",
      );
      await press('缩小');
      await wait(
        `one('[data-graph-zoom]').innerText!==${JSON.stringify(zoomIn)}`,
      );
      await press('适应画布');
      const zoomFit = await evaluate<string>(
        "return one('[data-graph-zoom]').innerText",
      );
      await evaluate(
        `const canvas=one('[aria-label="知识图谱画布"]'); const rect=canvas.getBoundingClientRect(); canvas.dispatchEvent(new WheelEvent('wheel',{deltaY:-180,clientX:rect.left+rect.width/2,clientY:rect.top+rect.height/2,bubbles:true,cancelable:true}));`,
      );
      await wait(
        `one('[data-graph-zoom]').innerText!==${JSON.stringify(zoomFit)}`,
      );
      await press('适应画布');
      const beforePan = await evaluate<string>(
        "return one('.graph-surface').style.transform",
      );
      const panPoint = await evaluate<{ x: number; y: number }>(
        `const rect=one('[aria-label="知识图谱画布"]').getBoundingClientRect();
        for(let y=rect.top+24;y<rect.bottom-80;y+=16){
          for(let x=rect.left+24;x<rect.right-24;x+=16){
            const el=document.elementFromPoint(x,y);
            if(el && !el.closest('[data-graph-node],[data-graph-toggle],.graph-canvas-controls')) return {x,y};
          }
        }
        throw Error('No empty canvas point for panning');`,
      );
      await browser.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: panPoint.x,
        y: panPoint.y,
      });
      await browser.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: panPoint.x,
        y: panPoint.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
      });
      await browser.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: panPoint.x + 36,
        y: panPoint.y + 28,
        button: 'left',
        buttons: 1,
      });
      await browser.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: panPoint.x + 36,
        y: panPoint.y + 28,
        button: 'left',
        buttons: 0,
        clickCount: 1,
      });
      await wait(
        `one('.graph-surface').style.transform!==${JSON.stringify(beforePan)}`,
      );
      await press('适应画布');
      await wait('all(\'[data-graph-kind="object"]\').length===6');
      await select(`[data-graph-node="${first}"]`);
      await wait(`one('.graph-details').innerText.includes('轻松')`);
      assert(
        await evaluate(
          'return document.documentElement.scrollWidth<=innerWidth',
        ),
      );
      await evaluate(
        "const original = window.fetch; window.fetch = async (path, options) => { const response = await original(path, options); if(String(path).includes('/pages?')) { window.fetch = original; await new Promise(resolve => window.releasePages = resolve); } return response; }",
      );
      await press('定位原文', "one('.graph-details')");
      await wait('!!window.releasePages');
      await select(
        '[data-graph-kind="object"]:not([data-graph-node="' + first + '"])',
      );
      await wait("!one('.graph-details').innerText.includes('轻松')");
      await evaluate(
        'window.releasePages(); await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));',
      );
      await wait(
        "location.hash.endsWith('/graph') && !one('.graph-details [role=alert]')",
      );
      await select('[data-graph-node="' + first + '"]');
      await press('定位原文', "one('.graph-details')");
      await wait(
        `location.hash.startsWith('#/books/${bookId}/read?page=1') && one('article[data-physical-page="1"] .textLayer')?.textContent.includes('Active recall')`,
      );
      await go('#/books/' + bookId + '/graph');
      if (width === 720) await press('切换自由画布');
      await press('全部展开');
      await press('适应画布');
      const pointSelector = '[data-graph-node="' + edgeSource + '"]';
      // Chromium dispatches the native button click on the Enter keypress (CR).
      async function activateButton() {
        for (const type of ['keyDown', 'keyUp'] as const)
          await browser.send('Input.dispatchKeyEvent', {
            type,
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
            text: type === 'keyDown' ? '\r' : '',
          });
      }
      const menuSelector = '[aria-label="节点纠错"]';
      await select('[data-graph-kind="cluster"]');
      await evaluate("one('[aria-label=节点纠错]').focus()");
      await activateButton();
      await wait("!!one('.graph-menu-actions') && !button('停用复习')");
      await browser.pressKey('Tab');
      await wait("document.activeElement.innerText==='标记不相关'");
      await browser.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'ArrowDown',
        code: 'ArrowDown',
        windowsVirtualKeyCode: 40,
      });
      await browser.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'ArrowDown',
        code: 'ArrowDown',
        windowsVirtualKeyCode: 40,
      });
      await wait("document.activeElement.innerText==='合并到…'");
      await browser.pressKey('Escape');
      await wait(
        "!one('.graph-menu-actions') && document.activeElement===one('[aria-label=节点纠错]')",
      );
      await select(menuSelector);
      await press('标记不相关');
      await wait(
        "one('[name=cascade]')?.checked && has('同时隐藏其下 3 个知识点')",
      );
      await press('确认隐藏');
      await text('1 个论点 · 3 个知识点');
      await press('已隐藏');
      await wait("all('.graph-hidden button').length===4");
      await select('.graph-hidden li:nth-child(2) button');
      await text('1 个论点 · 4 个知识点');
      await wait("all('.graph-hidden button').length===3");
      await select('.graph-hidden li:first-child button');
      await text('2 个论点 · 6 个知识点');
      await press('已隐藏');
      await select(pointSelector);
      await select('[aria-label="删除此关系边"]');
      await text('已删除关系边');
      await press('已隐藏');
      await press('恢复', "one('.graph-hidden')");
      await wait(
        "!!one('[aria-label=删除此关系边]') && !one('.graph-hidden button')",
      );
      await press('已隐藏');
      await select(menuSelector);
      await press('标记不相关');
      await press('确认隐藏');
      await text('2 个论点 · 5 个知识点');
      await press('已隐藏');
      await press('恢复', "one('.graph-hidden')");
      await text('2 个论点 · 6 个知识点');
      await press('已隐藏');
      await select(pointSelector);
      await select(menuSelector);
      await wait(
        '!!one(\'[aria-label="什么是「不相关」"]\') && !!one(\'[aria-label="什么是「停用」"]\')',
      );
      await press('停用复习');
      await text('已停用复习');
      await browser.reload();
      if (width === 720) await press('切换自由画布');
      await select('.graph-disabled summary');
      await select('.graph-disabled button');
      await select(menuSelector);
      await press('恢复复习');
      await text('2 个论点 · 6 个知识点');
      await press('全部展开');
      await press('适应画布');
      await select(pointSelector);
      await select(menuSelector);
      await press('合并到…');
      await text('按 Esc 取消');
      await wait(
        "document.activeElement.matches('[data-graph-kind=object]:not(:disabled)')",
      );
      await activateButton();
      await text('合并操作不可撤销');
      await browser.pressKey('Escape');
      await wait("!has('按 Esc 取消')");
      await select(pointSelector);
      await select(menuSelector);
      await press('合并到…');
      await select('[data-graph-kind="object"]:not(:disabled)');
      await text('合并操作不可撤销');
      await press('确认合并');
      await text('2 个论点 · 5 个知识点');
      await browser.reload();
      await text('2 个论点 · 5 个知识点');
      if (width === 720) await press('切换自由画布');
      assert(
        await evaluate(
          'return document.documentElement.scrollWidth<=innerWidth',
        ),
      );

      // Exercise both outcomes of a low-overlap replay against the real resolve endpoint.
      const [primary, secondary] = await evaluate<string[]>(
        "return all('[data-graph-kind=cluster]').map(el=>el.dataset.graphNode)",
      );
      assert(primary && secondary);
      const pending =
        db.prepare(`INSERT INTO graph_corrections(id,book_id,action_type,target_layer,target_id,secondary_id,anchor_fingerprint_json,statement_snapshot,payload_json,review_status,created_at)
      VALUES (?,?,'merge_node','l1','old-primary','old-secondary','{}','旧论点甲',?,'needs_confirm','now')`);
      for (const choice of ['cancel', 'confirm']) {
        pending.run(
          choice,
          bookId,
          JSON.stringify({
            candidatePrimaryId: primary,
            candidateSecondaryId: secondary,
            secondaryStatementSnapshot: '旧论点乙',
            primaryOverlap: 0.6,
            secondaryOverlap: 0.9,
            confirmReason: 'low_overlap',
          }),
        );
        await browser.reload();
        await wait(
          "has('旧论点甲') && has('旧论点乙') && has('2 个论点 · 5 个知识点')",
        );
        await press(choice === 'cancel' ? '取消此合并' : '确认延续合并');
        await wait("!has('旧论点甲') && !has('旧论点乙')");
        await text(
          choice === 'cancel'
            ? '2 个论点 · 5 个知识点'
            : '1 个论点 · 5 个知识点',
        );
      }
      // Add an unprepared chapter to the imported book for partial reflective navigation.
      db.prepare("UPDATE books SET reading_mode='reflective' WHERE id=?").run(
        bookId,
      );
      db.prepare(
        `INSERT INTO book_chapters(id,book_id,chapter_index,title,start_physical_page,end_physical_page,start_printed_page,end_printed_page,source,confidence,created_at,prep_start_physical_page,prep_end_physical_page) VALUES ('pending',?,1,'新增章节',3,3,'3','3','outline',1,'now',3,3)`,
      ).run(bookId);
      await go('#/books/' + bookId);
      await text('全书结构');
      await press('知识图谱');
      await wait(
        "has('阅读体悟') && has('未备课 · 新增章节') && document.documentElement.scrollWidth<=innerWidth",
      );
      await go('#/settings/access');
      await press('AI 已开启（点击关闭）');
      await text('AI 已关闭（点击开启）');
      await go('#/review');
      await text('连接 AI 后可用');
      await press('去设置');
      await text('AI 供应商管理');
      browser.assertZeroErrors('P3 review and graph ' + width + 'x' + height);
      assert(upstream.getChatRequestCount() > 0);
      console.info(
        '[P3]',
        width + 'x' + height,
        'settings, import, prep, checkpoint, five-step review, Easy, defer, recovery, graph corrections, merge replay, reflective partial readiness, source and AI gate passed',
      );
    },
    clock,
  );
}

await import('./e2e-p3-entry-gates.ts');
