import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { expect, it, onTestFinished } from 'vitest';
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

async function startFixture() {
  const cacheDir = mkdtempSync(resolve(tmpdir(), 'qiandu-checkpoint-threads-'));
  onTestFinished(() => rmSync(cacheDir, { recursive: true, force: true }));
  const root = resolve(import.meta.dirname, '..');
  const vite = await createServer({
    root,
    cacheDir,
    configFile: false,
    appType: 'custom',
    optimizeDeps: {
      include: ['react', 'react-dom/client', 'lucide-react'],
    },
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'checkpoint-multi-thread-test',
        configureServer(instance) {
          instance.middlewares.use(
            '/__checkpoint-multi-thread',
            (_req, res) => {
              res.setHeader('content-type', 'text/html; charset=utf-8');
              res.end(
                '<!doctype html><link rel="icon" href="data:,"><div id="root"></div><script type="module" src="/test/checkpoint-multi-thread-fixture.tsx"></script>',
              );
            },
          );
        },
      },
    ],
  });
  await vite.listen();
  const browser = await CdpBrowser.launch();
  await browser.navigate(
    vite.resolvedUrls!.local[0]! + '__checkpoint-multi-thread',
  );
  const run = <Result = void>(expression: string) =>
    browser.evaluate<Result>(
      `(async () => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; ${expression} })()`,
    );
  const wait = (predicate: string, timeout = 10000) =>
    browser.waitFor(
      predicate,
      `(() => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; return ${predicate}; })()`,
      timeout,
      50,
    );
  const bodyText = () => run<string>('return document.body.innerText;');
  const clickButton = (label: string) =>
    run(
      `const button = all('button').find((node) => node.innerText.trim() === ${JSON.stringify(label)}); if (!button) throw new Error('Missing button: ${label}'); button.click();`,
    );
  const fill = (label: string, value: string) =>
    run(`
      const area = one('textarea[aria-label=${JSON.stringify(label)}]');
      if (!area) throw new Error('Missing textarea: ${label}');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(area, ${JSON.stringify(value)});
      area.dispatchEvent(new Event('input', { bubbles: true }));
    `);
  const selectThread = (title: string) =>
    run(
      `const tab = all('[data-checkpoint-thread]').find((node) => node.querySelector('button')?.innerText.trim() === ${JSON.stringify(title)}); if (!tab) throw new Error('Missing thread: ${title}'); tab.querySelector('button').click();`,
    );
  return {
    vite,
    browser,
    run,
    wait,
    bodyText,
    clickButton,
    fill,
    selectThread,
  };
}

it.skipIf(!hasBrowser())(
  'runs multi-thread checkpoints in Chromium: switch/delete, streaming followup and cancel, backtrack prefill, confirmation, practice update and reload recovery',
  async () => {
    const {
      vite,
      browser,
      run,
      wait,
      bodyText,
      clickButton,
      fill,
      selectThread,
    } = await startFixture();
    try {
      await wait(
        `!!one('section[aria-label="簇 1 · 检查点"]') && !!one('[data-checkpoint-threads]') && all('button').some((node) => node.innerText.trim() === '+ 新开对话')`,
      );
      await clickButton('+ 新开对话');
      await wait(
        `all('[data-checkpoint-thread]').length === 1 && one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 1' && !!one('textarea[aria-label="检查点回答"]') && all('button').some((node) => node.innerText.trim() === '提交回答')`,
      );
      const thread1Id = await run<string>(
        `return one('[data-checkpoint-thread]').dataset.checkpointThread;`,
      );
      await fill('检查点回答', '主动提取能巩固记忆。');
      await clickButton('提交回答');
      await wait(`window.multiThreadHarness.submits.length === 1`);
      const firstSubmit = await run<Record<string, unknown>>(
        `return window.multiThreadHarness.submits[0].body;`,
      );
      expect(firstSubmit.answerText).toBe('主动提取能巩固记忆。');
      expect(firstSubmit.threadId).toBe(thread1Id);
      await run(`
        const handle = window.multiThreadHarness.submits[0];
        handle.emit({ type: 'thought_delta', text: '正在核对主动提取与反馈两个要点。' });
        handle.emit({ type: 'text_delta', text: '整体反馈流式片段。' });
        handle.emit({ type: 'status', message: '正在整理逐点判定与复习排期…' });
      `);
      await wait(
        `!!one('[data-checkpoint-streaming]') && one('[data-checkpoint-streaming] [data-thought-block] button')?.getAttribute('aria-expanded') === 'true' && document.body.innerText.includes('正在核对主动提取与反馈两个要点。') && document.body.innerText.includes('整体反馈流式片段。') && document.body.innerText.includes('正在整理逐点判定与复习排期…') && all('button').some((node) => node.innerText.trim() === '停止生成')`,
      );
      await run(`window.multiThreadHarness.submits[0].complete();`);
      await wait(
        `!one('[data-checkpoint-streaming]') && !!one('[aria-label="待确认判定"]') && all('[data-checkpoint-message]').length === 2 && one('[data-checkpoint-message] [data-thought-block] button')?.getAttribute('aria-expanded') === 'false' && !!one('textarea[aria-label="发送回复"]') && !one('textarea[aria-label="检查点回答"]') && all('[aria-label="待确认判定"] [data-point]').length === 2 && all('button').some((node) => node.innerText.trim() === '发送回复') && all('button').some((node) => node.innerText.trim() === '补充并重判') && !all('button').some((node) => node.innerText.trim() === '继续追问') && one('[data-checkpoint-reply-hint]')?.innerText.trim() === '直接回复不改动上方判定'`,
      );
      const firstPendingText = await bodyText();
      expect(firstPendingText).toContain('我的回答');
      expect(firstPendingText).toContain('主动提取能巩固记忆。');
      expect(firstPendingText).toContain('AI 伴读');
      expect(firstPendingText).toContain(
        '整体反馈：主动提取能巩固记忆。 抓住了要点。',
      );
      const visualHierarchy = await run<{
        userDisplay: string;
        userJustify: string;
        userAlignedRight: boolean;
        hasAiCard: boolean;
        aiLeftBorder: string;
        hitBg: string;
        verdictCardBorder: string;
        hitDarkBg: string;
      }>(`
        const userMsg = one('[data-checkpoint-message][data-message-intent="answer"]');
        const userBubble = userMsg.querySelector('[data-companion-user-bubble]');
        const msgRect = userMsg.getBoundingClientRect();
        const bubbleRect = userBubble.getBoundingClientRect();
        const aiCard = one('[data-companion-ai-card]');
        const hitBadge = one('[data-verdict-tone="hit"]');
        const verdictCard = one('[aria-label="待确认判定"]');
        const hitBg = getComputedStyle(hitBadge).backgroundColor;
        const prevTheme = document.documentElement.getAttribute('data-theme');
        document.documentElement.setAttribute('data-theme', 'dark');
        const hitDarkBg = getComputedStyle(hitBadge).backgroundColor;
        if (prevTheme === null) document.documentElement.removeAttribute('data-theme');
        else document.documentElement.setAttribute('data-theme', prevTheme);
        return {
          userDisplay: getComputedStyle(userMsg).display,
          userJustify: getComputedStyle(userMsg).justifyContent,
          userAlignedRight: Math.abs(msgRect.right - bubbleRect.right) <= 1 && bubbleRect.left > msgRect.left + 8,
          hasAiCard: !!aiCard,
          aiLeftBorder: getComputedStyle(aiCard).borderLeftWidth,
          hitBg,
          hitDarkBg,
          verdictCardBorder: getComputedStyle(verdictCard).borderTopWidth,
        };
      `);
      expect(visualHierarchy.userDisplay).toBe('flex');
      expect(['flex-end', 'flow-end', 'end']).toContain(
        visualHierarchy.userJustify,
      );
      expect(visualHierarchy.userAlignedRight).toBe(true);
      expect(visualHierarchy.hasAiCard).toBe(true);
      expect(visualHierarchy.aiLeftBorder).toBe('3px');
      expect(visualHierarchy.verdictCardBorder).toBe('1px');
      expect(visualHierarchy.hitBg).toBe('rgb(238, 245, 240)');
      expect(visualHierarchy.hitDarkBg).toBe('rgb(37, 52, 43)');
      expect(firstPendingText).toContain('定位原文');
      expect(firstPendingText).not.toContain(
        '逐点核对回答与原文，再整理判定。',
      );
      expect(firstPendingText).not.toContain('100 分');
      const firstVerdictId = await run<string>(
        `return window.multiThreadHarness.state().threads.find((thread) => thread.id === ${JSON.stringify(thread1Id)}).pendingVerdict.eventId;`,
      );
      await clickButton('逐点调整');
      await wait(
        `all('[aria-label="待确认判定"] button').filter((node) => node.innerText.trim() === '这个不用记').length === 2`,
      );

      const pendingPointsBeforeFollowup = await run<unknown>(
        `return window.multiThreadHarness.state().threads.find((thread) => thread.id === ${JSON.stringify(thread1Id)}).pendingVerdict.pointJudgments;`,
      );
      await fill('发送回复', '为什么提取有效？');
      await clickButton('发送回复');
      await wait(`window.multiThreadHarness.followups.length === 1`);
      const followupBody = await run<Record<string, unknown>>(
        `return window.multiThreadHarness.followups[0].body;`,
      );
      expect(followupBody.threadId).toBe(thread1Id);
      expect(followupBody.question).toBe('为什么提取有效？');
      await run(`
        const handle = window.multiThreadHarness.followups[0];
        handle.emit({ type: 'thought_delta', text: '先解释提取机制。' });
        handle.emit({ type: 'text_delta', text: '追问回答流式片段。' });
      `);
      await wait(
        `!!one('[data-checkpoint-streaming]') && document.body.innerText.includes('先解释提取机制。') && document.body.innerText.includes('追问回答流式片段。')`,
      );
      await clickButton('停止生成');
      await wait(
        `window.multiThreadHarness.aborted === 1 && !one('[data-checkpoint-streaming]') && document.body.innerText.includes('已停止生成，回答已保留，可重新提交。') && one('textarea[aria-label="发送回复"]')?.value === '为什么提取有效？' && all('[data-checkpoint-message]').length === 2`,
      );
      await clickButton('发送回复');
      await wait(`window.multiThreadHarness.followups.length === 2`);
      await run(`
        const handle = window.multiThreadHarness.followups[1];
        handle.emit({ type: 'thought_delta', text: '先解释提取机制。' });
        handle.emit({ type: 'text_delta', text: '追问回答流式片段。' });
      `);
      await wait(
        `!!one('[data-checkpoint-streaming]') && document.body.innerText.includes('追问回答流式片段。')`,
      );
      await run(`window.multiThreadHarness.followups[1].complete();`);
      await wait(
        `!one('[data-checkpoint-streaming]') && all('[data-checkpoint-message]').length === 4 && (() => { const msg = all('[data-checkpoint-message]').find((node) => node.dataset.messageIntent === 'followup'); return !!msg && msg.innerText.includes('追问') && msg.innerText.includes('为什么提取有效？'); })() && document.body.innerText.includes('追问回答：为什么提取有效？（p. 1）') && !!one('[aria-label="待确认判定"]') && one('textarea[aria-label="发送回复"]')?.value === ''`,
      );
      expect(await bodyText()).not.toContain('先解释提取机制。');
      const pendingAfterFollowup = await run<{
        eventId: string;
        pointJudgments: unknown;
      }>(
        `const pending = window.multiThreadHarness.state().threads.find((thread) => thread.id === ${JSON.stringify(thread1Id)}).pendingVerdict; return { eventId: pending.eventId, pointJudgments: pending.pointJudgments };`,
      );
      expect(pendingAfterFollowup.eventId).toBe(firstVerdictId);
      expect(pendingAfterFollowup.pointJudgments).toEqual(
        pendingPointsBeforeFollowup,
      );
      expect(
        await run<number>(`return window.multiThreadHarness.submits.length;`),
      ).toBe(1);

      await run(`
        const message = all('[data-checkpoint-message]').find((node) => node.dataset.messageIntent === 'followup');
        message.querySelector('[data-checkpoint-backtrack]').click();
      `);
      await wait(
        `all('[data-checkpoint-thread]').length === 2 && one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 2' && all('[data-checkpoint-message]').length === 2 && one('textarea[aria-label="发送回复"]')?.value === '为什么提取有效？' && document.activeElement === one('textarea[aria-label="发送回复"]')`,
      );
      expect(
        await run<number>(
          `return window.multiThreadHarness.state().threads.find((thread) => thread.id === ${JSON.stringify(thread1Id)}).messages.length;`,
        ),
      ).toBe(4);
      await selectThread('对话 1');
      await wait(
        `one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 1' && all('[data-checkpoint-message]').length === 4`,
      );

      await clickButton('就这样');
      await wait(
        `window.multiThreadHarness.confirmRequests.length === 1 && document.body.innerText.includes('已作答 · 判定已确认') && !one('[aria-label="待确认判定"]') && !one('textarea[aria-label="检查点回答"]') && (() => { const tab = all('[data-checkpoint-thread]').find((node) => node.querySelector('button')?.innerText.trim() === '对话 1'); return !!tab.querySelector('[data-thread-confirmed]') && !tab.querySelector('button[aria-label^="删除"]'); })()`,
      );
      const firstConfirm = await run<Record<string, unknown>>(
        `return window.multiThreadHarness.confirmRequests[0];`,
      );
      expect(firstConfirm.eventId).toBe(firstVerdictId);
      expect(firstConfirm.threadId).toBe(thread1Id);
      expect(firstConfirm.updateConfirmed).toBeUndefined();
      // The confirmed summary leaves the thought to the thread message.
      expect(
        await run<string>(
          `return one('[data-checkpoint-message] [data-thought-block] button')?.getAttribute('aria-expanded');`,
        ),
      ).toBe('false');
      expect(
        await run<number>(
          `return all('[aria-label="已确认的判定"] [data-thought-block]').length;`,
        ),
      ).toBe(0);
      expect(await bodyText()).not.toContain('100 分');
      // After confirmation, the bottom composer keeps 「发送回复」 + hint + 「补充并重判」 and replying does not alter the confirmed verdict above.
      await wait(
        `!!one('textarea[aria-label="发送回复"]') && one('[data-checkpoint-reply-hint]')?.innerText.trim() === '直接回复不改动上方判定' && all('button').some((node) => node.innerText.trim() === '发送回复') && all('button').some((node) => node.innerText.trim() === '补充并重判')`,
      );
      const confirmedSummaryBeforeReply = await run<unknown>(
        `return window.multiThreadHarness.state().confirmedSummary;`,
      );
      await fill('发送回复', '顺手回答加深小问：间隔拉长更有效。');
      await clickButton('发送回复');
      await wait(`window.multiThreadHarness.followups.length === 3`);
      await run(`window.multiThreadHarness.followups[2].complete();`);
      await wait(
        `!one('[data-checkpoint-streaming]') && all('[data-checkpoint-message]').length === 6 && document.body.innerText.includes('追问回答：顺手回答加深小问：间隔拉长更有效。（p. 1）')`,
      );
      expect(
        await run<unknown>(
          `return window.multiThreadHarness.state().confirmedSummary;`,
        ),
      ).toEqual(confirmedSummaryBeforeReply);
      expect(
        await run<number>(`return window.multiThreadHarness.submits.length;`),
      ).toBe(1);

      await run(`
        const tab = all('[data-checkpoint-thread]').find((node) => node.querySelector('button')?.innerText.trim() === '对话 2');
        tab.querySelector('button[aria-label^="删除"]').click();
      `);
      await wait(
        `all('[data-checkpoint-thread]').length === 1 && window.multiThreadHarness.deletedThreadIds.length === 1 && one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 1'`,
      );

      await clickButton('+ 新开对话');
      await wait(
        `all('[data-checkpoint-thread]').length === 2 && one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 2' && !!one('textarea[aria-label="检查点回答"]') && all('button').some((node) => node.innerText.trim() === '提交回答')`,
      );
      await fill('检查点回答', '新的练习回答。');
      await clickButton('提交回答');
      await wait(`window.multiThreadHarness.submits.length === 2`);
      await run(`
        window.multiThreadHarness.submits[1].emit({ type: 'thought_delta', text: '练习判定思考。' });
        window.multiThreadHarness.submits[1].complete();
      `);
      await wait(
        `!one('[data-checkpoint-streaming]') && !!one('[data-checkpoint-practice-notice]') && document.body.innerText.includes('当前仅为练习结果（未改动复习计划）') && all('button').some((node) => node.innerText.trim() === '用本次结果更新判定')`,
      );
      expect(
        await run<boolean>(
          `return !!one('[data-checkpoint-thread] [data-thread-confirmed]') && all('[data-checkpoint-thread]').find((node) => node.querySelector('button')?.innerText.trim() === '对话 1')?.querySelector('[data-thread-confirmed]') !== null;`,
        ),
      ).toBe(true);
      await clickButton('逐点调整');
      await wait(
        `all('[aria-label="待确认判定"] button').filter((node) => node.innerText.trim() === '这个不用记').length === 2`,
      );
      await clickButton('用本次结果更新判定');
      await wait(
        `window.multiThreadHarness.confirmRequests.length === 2 && document.body.innerText.includes('已作答 · 判定已确认') && !one('[data-checkpoint-practice-notice]') && !one('[aria-label="待确认判定"]') && (() => { const tabs = all('[data-checkpoint-thread]'); const first = tabs.find((node) => node.querySelector('button')?.innerText.trim() === '对话 1'); const second = tabs.find((node) => node.querySelector('button')?.innerText.trim() === '对话 2'); return !!second?.querySelector('[data-thread-confirmed]') && !first?.querySelector('[data-thread-confirmed]'); })()`,
      );
      const secondConfirm = await run<Record<string, unknown>>(
        `return window.multiThreadHarness.confirmRequests[1];`,
      );
      expect(secondConfirm.updateConfirmed).toBe(true);
      expect(secondConfirm.threadId).toBe(
        await run<string>(
          `return one('[data-checkpoint-thread] button[aria-pressed="true"]').closest('[data-checkpoint-thread]').dataset.checkpointThread;`,
        ),
      );
      const thread2Id = await run<string>(
        `return one('[data-checkpoint-thread] button[aria-pressed="true"]').closest('[data-checkpoint-thread]').dataset.checkpointThread;`,
      );

      await fill('发送回复', '补充：主动提取还能暴露漏洞。');
      await clickButton('补充并重判');
      await wait(`window.multiThreadHarness.submits.length === 3`);
      const regradeBody = await run<Record<string, unknown>>(
        `return window.multiThreadHarness.submits[2].body;`,
      );
      expect(regradeBody.mode).toBe('supplement_regrade');
      expect(regradeBody.threadId).toBe(thread2Id);
      expect(regradeBody.answerText).toBe('补充：主动提取还能暴露漏洞。');
      await run(`
        window.multiThreadHarness.submits[2].emit({ type: 'thought_delta', text: '补充判定思考。' });
        window.multiThreadHarness.submits[2].emit({ type: 'text_delta', text: '补充反馈流式。' });
      `);
      await wait(
        `!!one('[data-checkpoint-streaming]') && document.body.innerText.includes('补充判定思考。') && document.body.innerText.includes('补充反馈流式。')`,
      );
      await run(`window.multiThreadHarness.submits[2].complete();`);
      await wait(
        `!one('[data-checkpoint-streaming]') && !!one('[data-checkpoint-practice-notice]') && document.body.innerText.includes('当前仅为练习结果（未改动复习计划）') && all('button').some((node) => node.innerText.trim() === '用本次结果更新判定') && !!one('[aria-label="已确认的判定"]') && !!one('[aria-label="待确认判定"]') && all('[data-checkpoint-message]').length === 4 && (() => { const msg = all('[data-checkpoint-message]').find((node) => node.dataset.messageIntent === 'supplement_regrade'); return !!msg && msg.innerText.includes('补充') && msg.innerText.includes('补充：主动提取还能暴露漏洞。'); })()`,
      );

      await browser.reload();
      await wait(
        `!!one('section[aria-label="簇 1 · 检查点"]') && all('[data-checkpoint-thread]').length === 2 && one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 2' && !!one('[data-checkpoint-practice-notice]') && !!one('[aria-label="已确认的判定"]') && !!one('[aria-label="待确认判定"]') && all('[data-checkpoint-message]').length === 4 && one('[data-checkpoint-message] [data-thought-block] button')?.getAttribute('aria-expanded') === 'false'`,
      );
      expect(await bodyText()).not.toContain(
        '逐点核对回答与原文，再整理判定。',
      );
      await run(
        `one('[data-checkpoint-message] [data-thought-block] button').click();`,
      );
      await wait(
        `document.body.innerText.includes('逐点核对回答与原文，再整理判定。')`,
      );
      await clickButton('用本次结果更新判定');
      await wait(
        `window.multiThreadHarness.confirmRequests.length === 1 && !one('[data-checkpoint-practice-notice]') && !one('[aria-label="待确认判定"]') && document.body.innerText.includes('已作答 · 判定已确认')`,
      );
      const finalPendingEventId = await run<string>(
        `return window.multiThreadHarness.state().confirmedSummary.eventId;`,
      );
      expect(finalPendingEventId).toBe(
        await run<string>(
          `return window.multiThreadHarness.state().threads.find((thread) => thread.id === ${JSON.stringify(thread2Id)}).confirmedSummary.eventId;`,
        ),
      );

      await clickButton('+ 新开对话');
      await wait(
        `all('[data-checkpoint-thread]').length === 3 && one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 3' && !!one('textarea[aria-label="检查点回答"]')`,
      );
      await fill('检查点回答', '切换中止保留');
      await clickButton('提交回答');
      await wait(`window.multiThreadHarness.submits.length === 1`);
      await run(
        `window.multiThreadHarness.submits[0].emit({ type: 'thought_delta', text: '仍在生成中的思考。' });`,
      );
      await wait(
        `!!one('[data-checkpoint-streaming]') && document.body.innerText.includes('仍在生成中的思考。')`,
      );
      await selectThread('对话 2');
      await wait(
        `window.multiThreadHarness.aborted === 1 && !one('[data-checkpoint-streaming]') && one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 2' && one('textarea[aria-label="发送回复"]')?.value === ''`,
      );
      expect(await bodyText()).not.toContain('仍在生成中的思考。');
      expect(await bodyText()).not.toContain('切换中止保留');
      expect(
        await run(
          `return window.multiThreadHarness.state().threads.find((thread) => thread.title === '对话 3')?.pendingVerdict ?? null;`,
        ),
      ).toBeNull();
      expect(
        await run(`return window.multiThreadHarness.submits[0].aborted();`),
      ).toBe(true);
      // The unsent draft stays with the thread it was typed in.
      await selectThread('对话 3');
      await wait(
        `one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 3' && one('textarea[aria-label="检查点回答"]')?.value === '切换中止保留'`,
      );
      browser.assertZeroErrors('checkpoint multi-thread');
    } finally {
      await browser?.close();
      await vite.close();
    }
  },
  120000,
);

it.skipIf(!hasBrowser())(
  'confirms a shared pending event on the backtracked thread, clears the sibling card across reload and restarts streamed buffers on a controlled retry',
  async () => {
    const { vite, browser, run, wait, bodyText, clickButton, fill } =
      await startFixture();
    const activeTitle = () =>
      run<string>(
        `return one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() ?? '';`,
      );
    const threadState = (title: string) =>
      run<{
        pending: string | null;
        confirmed: boolean;
      }>(`
        const thread = window.multiThreadHarness.state().threads.find((entry) => entry.title === ${JSON.stringify(title)});
        return { pending: thread?.pendingVerdict?.eventId ?? null, confirmed: !!thread?.isConfirmed };
      `);
    const cardState = (title: string) =>
      run<string>(`
        const tab = all('[data-checkpoint-thread]').find((node) => node.querySelector('button')?.innerText.trim() === ${JSON.stringify(title)});
        if (!tab) return 'missing';
        if (tab.querySelector('[data-thread-confirmed]')) return 'confirmed';
        return tab.querySelector('button[aria-label^="删除"]') ? 'deletable' : 'other';
      `);
    try {
      await wait(
        `!!one('section[aria-label="簇 1 · 检查点"]') && all('button').some((node) => node.innerText.trim() === '+ 新开对话')`,
      );
      await clickButton('+ 新开对话');
      await wait(`!!one('textarea[aria-label="检查点回答"]')`);
      const thread1Id = await run<string>(
        `return one('[data-checkpoint-thread]').dataset.checkpointThread;`,
      );
      await fill('检查点回答', '主动提取能巩固记忆。');
      await clickButton('提交回答');
      await wait(`window.multiThreadHarness.submits.length === 1`);
      await run(`window.multiThreadHarness.submits[0].complete();`);
      await wait(`!!one('[aria-label="待确认判定"]')`);
      const eventId = await run<string>(
        `return window.multiThreadHarness.state().threads[0].pendingVerdict.eventId;`,
      );
      await fill('发送回复', '为什么提取有效？');
      await clickButton('发送回复');
      await wait(`window.multiThreadHarness.followups.length === 1`);
      await run(`window.multiThreadHarness.followups[0].complete();`);
      await wait(`all('[data-checkpoint-message]').length === 4`);
      await run(`
        const message = all('[data-checkpoint-message]').find((node) => node.dataset.messageIntent === 'followup');
        message.querySelector('[data-checkpoint-backtrack]').click();
      `);
      await wait(
        `all('[data-checkpoint-thread]').length === 2 && one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 2'`,
      );
      const thread2Id = await run<string>(
        `return one('[data-checkpoint-thread] button[aria-pressed="true"]').closest('[data-checkpoint-thread]').dataset.checkpointThread;`,
      );
      expect(await threadState('对话 1')).toEqual({
        pending: eventId,
        confirmed: false,
      });
      expect(await threadState('对话 2')).toEqual({
        pending: eventId,
        confirmed: false,
      });

      // Confirming from the backtracked thread settles both threads.
      await clickButton('就这样');
      await wait(
        `window.multiThreadHarness.confirmRequests.length === 1 && document.body.innerText.includes('已作答 · 判定已确认') && !one('[aria-label="待确认判定"]')`,
      );
      const confirmBody = await run<Record<string, unknown>>(
        `return window.multiThreadHarness.confirmRequests[0];`,
      );
      expect(confirmBody.eventId).toBe(eventId);
      expect(confirmBody.threadId).toBe(thread2Id);
      expect(await activeTitle()).toBe('对话 2');
      expect(await cardState('对话 2')).toBe('confirmed');
      expect(await cardState('对话 1')).toBe('deletable');
      expect(await threadState('对话 1')).toEqual({
        pending: null,
        confirmed: false,
      });
      expect(await threadState('对话 2')).toEqual({
        pending: null,
        confirmed: true,
      });
      // The thread message already shows the thought; the summary must not repeat it.
      expect(
        await run<number>(
          `return all('[aria-label="已确认的判定"] [data-thought-block]').length;`,
        ),
      ).toBe(0);
      expect(
        await run<number>(
          `return all('[data-checkpoint-message] [data-thought-block]').length;`,
        ),
      ).toBe(1);

      // Reload keeps ownership on the confirmed thread without a stale card.
      await browser.reload();
      await wait(
        `all('[data-checkpoint-thread]').length === 2 && one('[data-checkpoint-thread] button[aria-pressed="true"]')?.innerText.trim() === '对话 2' && document.body.innerText.includes('已作答 · 判定已确认') && !one('[aria-label="待确认判定"]')`,
      );
      expect(await cardState('对话 2')).toBe('confirmed');
      expect(await cardState('对话 1')).toBe('deletable');
      expect(await threadState('对话 1')).toEqual({
        pending: null,
        confirmed: false,
      });
      expect(await threadState('对话 2')).toEqual({
        pending: null,
        confirmed: true,
      });
      expect(
        await run<string>(
          `return window.multiThreadHarness.state().confirmedThreadId;`,
        ),
      ).toBe(thread2Id);

      // The original thread deletes cleanly: no 409 from stale ownership.
      await run(`
        const tab = all('[data-checkpoint-thread]').find((node) => node.querySelector('button')?.innerText.trim() === '对话 1');
        tab.querySelector('button[aria-label^="删除"]').click();
      `);
      await wait(
        `all('[data-checkpoint-thread]').length === 1 && window.multiThreadHarness.deletedThreadIds.length === 1 && window.multiThreadHarness.deletedThreadIds[0] === ${JSON.stringify(thread1Id)}`,
      );
      expect(await bodyText()).not.toContain('未能完成请求');

      // A controlled retry shows only the second attempt.
      await clickButton('+ 新开对话');
      await wait(
        `all('[data-checkpoint-thread]').length === 2 && !!one('textarea[aria-label="检查点回答"]')`,
      );
      await fill('检查点回答', '再用自己的话讲一遍。');
      await clickButton('提交回答');
      await wait(`window.multiThreadHarness.submits.length === 1`);
      await run(`
        const handle = window.multiThreadHarness.submits[0];
        handle.emit({ type: 'thought_delta', text: '第一次尝试的思考。' });
        handle.emit({ type: 'text_delta', text: '第一次尝试的反馈。' });
      `);
      await wait(
        `document.body.innerText.includes('第一次尝试的思考。') && document.body.innerText.includes('第一次尝试的反馈。')`,
      );
      await run(`
        const handle = window.multiThreadHarness.submits[0];
        handle.emit({ type: 'status', message: ${JSON.stringify('正在重新核对逐点判定与复习排期…')} });
        handle.emit({ type: 'thought_delta', text: '第二次尝试的思考。' });
        handle.emit({ type: 'text_delta', text: '第二次尝试的反馈。' });
      `);
      await wait(
        `!!one('[data-checkpoint-streaming]') && document.body.innerText.includes('第二次尝试的思考。') && document.body.innerText.includes('第二次尝试的反馈。') && document.body.innerText.includes(${JSON.stringify('正在重新核对逐点判定与复习排期…')})`,
      );
      const duringRetry = await bodyText();
      expect(duringRetry).not.toContain('第一次尝试的思考。');
      expect(duringRetry).not.toContain('第一次尝试的反馈。');
      await run(`window.multiThreadHarness.submits[0].complete();`);
      await wait(
        `!one('[data-checkpoint-streaming]') && !!one('[aria-label="待确认判定"]')`,
      );
      expect(await bodyText()).not.toContain('第一次尝试的反馈。');
      browser.assertZeroErrors('checkpoint thread ownership');
    } finally {
      await browser.close();
      await vite.close();
    }
  },
  120000,
);
