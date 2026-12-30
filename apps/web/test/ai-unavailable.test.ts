import { resolve } from 'node:path';
import { createServer } from 'vite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

describe.skipIf(!hasBrowser())('AI setup guidance', () => {
  let browser: CdpBrowser;
  let server: Awaited<ReturnType<typeof createServer>>;
  const wait = (predicate: string) =>
    browser.waitFor(predicate, predicate, 5000);
  const textIn = (selector = 'body') =>
    browser.evaluate(`document.querySelector('${selector}').innerText`);

  beforeAll(async () => {
    const root = resolve(import.meta.dirname, '..');
    server = await createServer({
      root,
      configFile: false,
      cacheDir: resolve(root, 'node_modules/.vite-ai-unavailable'),
      optimizeDeps: {
        include: [
          'react',
          'react-dom/client',
          'lucide-react',
          '@radix-ui/react-dialog',
        ],
      },
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      plugins: [
        {
          name: 'ai-unavailable-test',
          configureServer(instance) {
            instance.middlewares.use('/panel-test', (_request, response) => {
              response.setHeader('content-type', 'text/html; charset=utf-8');
              void instance
                .transformIndexHtml(
                  '/panel-test',
                  '<!doctype html><html lang="zh-CN"><body><main></main><script type="module" src="/test/ai-unavailable-fixture.tsx"></script></body></html>',
                )
                .then((html) => response.end(html));
            });
          },
        },
      ],
    });
    await server.listen();
    browser = await CdpBrowser.launch();
  }, 30000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  beforeEach(async () => {
    await browser.navigate(server.resolvedUrls!.local[0] + 'panel-test');
    await browser.waitFor(
      'bookshelf ready',
      `document.body.innerText.includes('导入第一本 PDF')`,
    );
  }, 30000);

  it('leaves the bookshelf and import mode selection free of AI prompts', async () => {
    expect(await textIn()).not.toContain('连接 AI 后可用');
    await browser.evaluate('openImport()');
    await wait(`document.body.innerText.includes('选择这本书的阅读模式')`);
    expect(await textIn()).not.toContain('连接 AI 后可用');
  });

  it('replaces unavailable chat input with the model settings link', async () => {
    await browser.evaluate(
      `document.querySelector('[aria-label="自由对话"]').click()`,
    );
    await wait(`document.body.innerText.includes('想聊聊什么？')`);
    expect(await textIn('[role="dialog"]')).toContain('连接 AI 后可用');
    expect(
      await browser.evaluate(
        `document.querySelector('a[href="#/settings/models"]')?.innerText`,
      ),
    ).toBe('去设置');
    expect(
      await browser.evaluate(
        `!!document.querySelector('textarea,[role="alert"]')`,
      ),
    ).toBe(false);
  });

  it('preserves manual notes while replacing reflective dialogue actions', async () => {
    await browser.evaluate('openNotes()');
    await wait(`document.body.innerText.includes('页边记录')`);
    for (const area of ['aside', 'footer']) {
      const text = await textIn(area);
      expect(text).toContain('连接 AI 后可用');
      expect(text).toContain('去设置');
      expect(text).toContain('记录本章想法');
      expect(text).not.toContain('开启体悟对话');
    }
  });

  it('keeps annotation and distinguishes an unavailable model from denied book access', async () => {
    await browser.evaluate(`openReader('model_unavailable')`);
    await wait(`document.body.innerText.includes('批注')`);
    expect(await textIn('[role="toolbar"]')).toContain('连接 AI 后可用');
    expect(await textIn('aside')).toContain('连接 AI 后可用');
    expect(await textIn()).not.toContain('查询');
    await browser.evaluate(`openReader('book_not_authorized')`);
    await wait(`document.body.innerText.includes('本书未授权原文外发')`);
    expect(await textIn()).not.toContain('连接 AI 后可用');
  });

  it('renders the retired post-reading surface as a quiet companion flow and degrades offline without errors', async () => {
    await browser.evaluate(`openReader('model_unavailable', false)`);
    await wait(`document.body.innerText.includes('连接 AI 后可用')`);
    const companion = await textIn('aside');
    expect(companion).toContain('连接 AI 后可用');
    expect(companion).not.toContain('进入本章读后回顾');
    expect(companion).not.toContain('经典表单');

    await browser.evaluate(`openReader('model_unavailable', true)`);
    await wait(`document.body.innerText.includes('离线只读模式')`);
    const offline = await textIn('aside');
    expect(offline).toContain('离线只读模式');
    expect(offline).toContain('仍可阅读正文');
    expect(offline).not.toContain('连接 AI 后可用');
    expect(offline).not.toContain('生成运用情境');
  });

  it('replaces book preparation and structure generation actions with reason-specific guidance', async () => {
    await browser.evaluate(`openDetails('provider_not_configured')`);
    await wait(`document.body.innerText.includes('问答输出语言')`);
    const providerMissing = await textIn();
    expect(providerMissing).not.toContain('开始备课');
    expect(providerMissing).not.toContain('生成全书结构');
    expect(providerMissing).toContain('尚未配置模型接入点');
    expect(
      await browser.evaluate(
        `document.querySelectorAll('a[href="#/settings/models"]').length`,
      ),
    ).toBe(2);

    await browser.evaluate(`openDetails('acp_auth_required')`);
    await wait(`document.body.innerText.includes('ACP 接入点尚未登录或验证')`);
    expect(await textIn()).toContain('去设置');

    await browser.evaluate(`openDetails('model_unavailable')`);
    await wait(`document.body.innerText.includes('暂无已启用的可用模型')`);
    expect(await textIn()).toContain('去设置');
  });
});
