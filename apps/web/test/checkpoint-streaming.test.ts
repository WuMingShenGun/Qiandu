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

const FINALIZING_STATUS = '正在整理逐点判定与复习排期…';
const LONG_THOUGHT = Array.from(
  { length: 24 },
  (_, index) => `第 ${index + 1} 步：先核对核心概念，再整理逐点判定。`,
).join('\n');

it.skipIf(!hasBrowser())(
  'streams checkpoint thought, feedback and finalizing status in Chromium, preserves the answer on stop or network loss, and collapses persisted thought across reload and confirm',
  async () => {
    const cacheDir = mkdtempSync(resolve(tmpdir(), 'qiandu-checkpoint-vite-'));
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
          name: 'checkpoint-streaming-test',
          configureServer(instance) {
            instance.middlewares.use('/__checkpoint-streaming', (_req, res) => {
              res.setHeader('content-type', 'text/html; charset=utf-8');
              res.end(
                '<!doctype html><link rel="icon" href="data:,"><div id="root"></div><script type="module" src="/test/checkpoint-streaming-fixture.tsx"></script>',
              );
            });
          },
        },
      ],
    });
    let browser: CdpBrowser | undefined;
    try {
      await vite.listen();
      browser = await CdpBrowser.launch();
      const url = vite.resolvedUrls!.local[0]! + '__checkpoint-streaming';
      await browser.navigate(url);
      const run = <Result = void>(expression: string) =>
        browser!.evaluate<Result>(
          `(async () => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; ${expression} })()`,
        );
      const wait = (predicate: string, timeout = 10000) =>
        browser!.waitFor(
          predicate,
          `(() => { const one = (s) => document.querySelector(s), all = (s) => [...document.querySelectorAll(s)]; return ${predicate}; })()`,
          timeout,
          50,
        );
      const clickButton = (label: string) =>
        run(
          `const button = all('button').find((node) => node.innerText.trim() === ${JSON.stringify(label)}); if (!button) throw new Error('Missing button: ${label}'); button.click();`,
        );
      const bodyText = () => run<string>('return document.body.innerText;');

      await wait(
        `one('textarea[aria-label="检查点回答"]')?.value === '初始草稿' && all('select[aria-label="判定模型"] option').some((node) => node.value === 'model-1')`,
      );
      await run(`
        const area = one('textarea[aria-label="检查点回答"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(area, '我的回答');
        area.dispatchEvent(new Event('input', { bubbles: true }));
      `);
      await wait(
        `one('textarea[aria-label="检查点回答"]')?.value === '我的回答'`,
      );

      // Live streaming exposes expanded thought, Markdown feedback, status and stop control.
      await clickButton('提交回答');
      await wait(`window.harness.submits.length === 1`);
      const submittedBody = await run<Record<string, unknown>>(
        `return window.harness.submits[0].body;`,
      );
      expect(submittedBody.answerText).toBe('我的回答');
      await run(
        `window.harness.submits[0].emit({ type: 'thought_delta', text: ${JSON.stringify(LONG_THOUGHT)} });`,
      );
      await run(
        `window.harness.submits[0].emit({ type: 'text_delta', text: '**逐点反馈**：回答清晰。' });`,
      );
      await run(
        `window.harness.submits[0].emit({ type: 'status', message: ${JSON.stringify(FINALIZING_STATUS)} });`,
      );
      await wait(
        `!!one('[data-checkpoint-streaming]') && one('[data-checkpoint-streaming] [data-thought-block] button')?.getAttribute('aria-expanded') === 'true' && document.body.innerText.includes('逐点反馈：回答清晰。') && document.body.innerText.includes(${JSON.stringify(FINALIZING_STATUS)}) && !!all('button').find((node) => node.innerText.trim() === '停止生成')`,
      );
      await wait(
        `(() => { const button = one('[data-checkpoint-streaming] [data-thought-block] button'); const panel = button && document.getElementById(button.getAttribute('aria-controls')); return !!panel && panel.scrollHeight > panel.clientHeight && panel.scrollTop > 0 && Math.abs(panel.scrollHeight - panel.clientHeight - panel.scrollTop) <= 2; })()`,
      );
      const liveScroller = await run<{
        maxHeight: string;
        overflowY: string;
        clientHeight: number;
        scrollHeight: number;
        scrollTop: number;
      }>(`
        const button = one('[data-checkpoint-streaming] [data-thought-block] button');
        const panel = document.getElementById(button.getAttribute('aria-controls'));
        const style = getComputedStyle(panel);
        return {
          maxHeight: style.maxHeight,
          overflowY: style.overflowY,
          clientHeight: panel.clientHeight,
          scrollHeight: panel.scrollHeight,
          scrollTop: panel.scrollTop,
        };
      `);
      expect(liveScroller.maxHeight).toBe('224px');
      expect(liveScroller.overflowY).toBe('auto');
      expect(liveScroller.scrollHeight).toBeGreaterThan(
        liveScroller.clientHeight,
      );
      expect(liveScroller.scrollTop).toBeGreaterThan(0);

      // Clicking stop aborts the stream, explains recovery and preserves the typed answer.
      await clickButton('停止生成');
      await wait(
        `window.harness.aborted === 1 && window.harness.submits[0].aborted() && !one('[data-checkpoint-streaming]') && document.body.innerText.includes('已停止生成，回答已保留，可重新提交。')`,
      );
      const afterCancel = await run<{
        answer: string;
        disabled: boolean;
        pending: unknown;
      }>(`
        const area = one('textarea[aria-label="检查点回答"]');
        return {
          answer: area.value,
          disabled: area.disabled,
          pending: window.harness.server().pendingVerdict,
        };
      `);
      expect(afterCancel).toEqual({
        answer: '我的回答',
        disabled: false,
        pending: null,
      });

      // A stream that ends without a terminal event reports an interruption and keeps the answer.
      await clickButton('提交回答');
      await wait(`window.harness.submits.length === 2`);
      await run(
        `window.harness.submits[1].emit({ type: 'thought_delta', text: '尚未完成的一半思考' });`,
      );
      await wait(
        `document.body.innerText.includes('尚未完成的一半思考') && !!one('[data-checkpoint-streaming]')`,
      );
      await run(`window.harness.submits[1].close();`);
      await wait(
        `!one('[data-checkpoint-streaming]') && document.body.innerText.includes('网络连接中断，请重试')`,
      );
      expect(
        await run<string>(
          `return one('textarea[aria-label="检查点回答"]').value;`,
        ),
      ).toBe('我的回答');
      expect(
        await run(`return window.harness.server().pendingVerdict;`),
      ).toBeNull();

      // Structured SSE errors also surface a recoverable message without clearing the draft.
      await clickButton('提交回答');
      await wait(`window.harness.submits.length === 3`);
      await run(`
        window.harness.submits[2].emit({
          type: 'error',
          error: {
            error: {
              code: 'UPSTREAM_ERROR',
              category: 'upstream',
              message: '模型服务暂时不可用，请稍后重试。',
              retryable: true,
            },
          },
        });
        window.harness.submits[2].close();
      `);
      await wait(
        `!one('[data-checkpoint-streaming]') && document.body.innerText.includes('模型服务暂时不可用，请稍后重试。')`,
      );
      expect(
        await run<string>(
          `return one('textarea[aria-label="检查点回答"]').value;`,
        ),
      ).toBe('我的回答');

      // A successful stream collapses the final thought on the pending card and persists it.
      const fullThought =
        '先检查回答是否抓住了主动提取。\n再核对表达是否来自自己的话。\n最后整理逐点判定与复习排期。';
      const hiddenPhrase = '再核对表达是否来自自己的话。';
      const verdict = {
        eventId: 'event-1',
        modelUsed: 'synth-model',
        providerName: '合成提供方',
        reasoningLevel: 'medium',
        thought: fullThought,
        wholeSuggestedRating: 'good',
        overallFeedback: '**整体反馈**：回答准确，继续保持。',
        pointJudgments: [
          {
            objectId: 'o1',
            statement: '主动提取能巩固记忆',
            verdict: 'hit',
            suggestedRating: 'good',
            feedback: '**命中**：回答抓住了主动提取。',
            verbatimCopyDetected: false,
            evidenceAnchors: [],
            evidenceSource: 'prepared',
          },
        ],
        previewDueByObjectId: { o1: '2026-12-24T00:00:00.000Z' },
      };
      await clickButton('提交回答');
      await wait(`window.harness.submits.length === 4`);
      await run(`
        const handle = window.harness.submits[3];
        handle.emit({ type: 'thought_delta', text: '先检查回答是否抓住了主动提取。\\n' });
        handle.emit({ type: 'thought_delta', text: '再核对表达是否来自自己的话。\\n最后整理逐点判定与复习排期。' });
        handle.emit({ type: 'text_delta', text: '**整体反馈**：回答准确，继续保持。' });
        handle.emit({ type: 'status', message: ${JSON.stringify(FINALIZING_STATUS)} });
      `);
      await wait(
        `one('[data-checkpoint-streaming] [data-thought-block] button')?.getAttribute('aria-expanded') === 'true' && document.body.innerText.includes(${JSON.stringify(hiddenPhrase)}) && document.body.innerText.includes('整体反馈：回答准确，继续保持。') && document.body.innerText.includes(${JSON.stringify(FINALIZING_STATUS)})`,
      );
      await run(`
        const handle = window.harness.submits[3];
        handle.emit({ type: 'done', verdict: ${JSON.stringify(verdict)} });
        handle.close();
      `);
      await wait(
        `!one('[data-checkpoint-streaming]') && !!one('[aria-label="待确认判定"]') && one('[aria-label="待确认判定"] [data-thought-block] button')?.getAttribute('aria-expanded') === 'false'`,
      );
      expect(await bodyText()).not.toContain('再核对表达是否来自自己的话。');
      expect(
        await run<string | null>(
          `return window.harness.server().pendingVerdict?.thought ?? null;`,
        ),
      ).toBe(fullThought);
      expect(
        await run<boolean>(
          `const bubble = one('[data-companion-user-bubble]'); if (!bubble || !bubble.innerText.includes('我的回答') || !bubble.parentElement) return false; const rowRect = bubble.parentElement.getBoundingClientRect(); const bubbleRect = bubble.getBoundingClientRect(); return getComputedStyle(bubble.parentElement).display === 'flex' && Math.abs(rowRect.right - bubbleRect.right) <= 1 && bubbleRect.left > rowRect.left + 8;`,
        ),
      ).toBe(true);
      await run(
        `one('[aria-label="待确认判定"] [data-thought-block] button').click();`,
      );
      await wait(
        `one('[aria-label="待确认判定"] [data-thought-block] button')?.getAttribute('aria-expanded') === 'true' && document.body.innerText.includes(${JSON.stringify(hiddenPhrase)})`,
      );

      // Reload restores the pending verdict with collapsed persisted thought that can expand.
      await browser.reload();
      await wait(
        `!!one('[aria-label="待确认判定"]') && one('[aria-label="待确认判定"] [data-thought-block] button')?.getAttribute('aria-expanded') === 'false' && !!one('[data-companion-user-bubble]') && one('[data-companion-user-bubble]').innerText.includes('我的回答')`,
      );
      expect(await bodyText()).not.toContain('再核对表达是否来自自己的话。');
      await run(
        `one('[aria-label="待确认判定"] [data-thought-block] button').click();`,
      );
      await wait(
        `document.body.innerText.includes(${JSON.stringify(hiddenPhrase)})`,
      );

      // Confirming carries the thought into the answered summary, still collapsed until opened.
      await clickButton('就这样');
      await wait(
        `window.harness.confirmRequests.length === 1 && document.body.innerText.includes('已作答 · 判定已确认') && !one('[aria-label="待确认判定"]') && one('[aria-label="已确认的判定"] [data-thought-block] button')?.getAttribute('aria-expanded') === 'false'`,
      );
      expect(await bodyText()).not.toContain('再核对表达是否来自自己的话。');
      expect(
        await run<string | null>(
          `return window.harness.server().confirmedSummary?.thought ?? null;`,
        ),
      ).toBe(fullThought);
      await run(
        `one('[aria-label="已确认的判定"] [data-thought-block] button').click();`,
      );
      await wait(
        `document.body.innerText.includes(${JSON.stringify(hiddenPhrase)})`,
      );

      // Reload after confirmation keeps the summary and collapsed thought persisted.
      await browser.reload();
      await wait(
        `document.body.innerText.includes('已作答 · 判定已确认') && one('[aria-label="已确认的判定"] [data-thought-block] button')?.getAttribute('aria-expanded') === 'false'`,
      );
      expect(await bodyText()).not.toContain('再核对表达是否来自自己的话。');
      await run(
        `one('[aria-label="已确认的判定"] [data-thought-block] button').click();`,
      );
      await wait(
        `document.body.innerText.includes(${JSON.stringify(hiddenPhrase)})`,
      );
      browser.assertZeroErrors('checkpoint streaming');
    } finally {
      await browser?.close();
      await vite.close();
    }
  },
  120000,
);
