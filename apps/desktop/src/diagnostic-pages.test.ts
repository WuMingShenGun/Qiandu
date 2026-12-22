import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  htmlToDataUrl,
  renderErrorPageHtml,
  renderLoadingPageHtml,
} from './diagnostic-pages.ts';

describe('desktop diagnostic pages', () => {
  it('renders a self-contained loading page without scripts', () => {
    const html = renderLoadingPageHtml();
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('lang="zh-CN"');
    expect(html).toContain('潜读');
    expect(html).toContain('正在启动本地服务');
    expect(html).not.toContain('<script');
    const dataUrl = htmlToDataUrl(html);
    expect(dataUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    expect(
      decodeURIComponent(dataUrl.slice('data:text/html;charset=utf-8,'.length)),
    ).toBe(html);
  });

  it('renders a copyable startup error page with escaped error details and the logs directory', () => {
    const html = renderErrorPageHtml({
      message: 'Backend failed: <script>alert("x")</script> & exit 7',
      details: 'stderr <boom> at /tmp/demo',
      logsDir: '/tmp/qiandu-demo/data/logs',
      dataDir: '/tmp/qiandu-demo/data',
    });

    expect(html).toContain('潜读启动失败');
    expect(html).toContain(
      'Backend failed: &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; exit 7',
    );
    expect(html).toContain('stderr &lt;boom&gt; at /tmp/demo');
    expect(html).toContain('/tmp/qiandu-demo/data/logs');
    expect(html).toContain('/tmp/qiandu-demo/data');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<boom>');
    expect(html).toContain('<pre');
    expect(html).not.toContain('<script');
  });

  it('escapes all HTML metacharacters', () => {
    expect(escapeHtml(`<a href="x">'&`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;',
    );
  });
});
