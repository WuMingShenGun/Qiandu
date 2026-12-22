const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

const BASE_STYLES = `
      :root { color-scheme: light dark; }
      * { box-sizing: border-box; }
      html, body { height: 100%; margin: 0; }
      body {
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 32px;
        background: #f5f3ee;
        color: #1f2933;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
        line-height: 1.6;
      }
      .card {
        width: min(720px, 100%);
        padding: 32px;
        border: 1px solid #ddd7ca;
        border-radius: 16px;
        background: #fffdf8;
        box-shadow: 0 12px 32px rgba(31, 41, 51, 0.08);
      }
      h1 { margin: 0 0 12px; font-size: 22px; font-weight: 650; }
      p { margin: 0 0 12px; }
      .muted { color: #5b6570; font-size: 14px; }
      pre {
        margin: 0 0 16px;
        padding: 12px 14px;
        overflow-x: auto;
        border: 1px solid #e2ddd2;
        border-radius: 10px;
        background: #f8f5ee;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 13px;
        white-space: pre-wrap;
        word-break: break-word;
        user-select: all;
      }
      code {
        padding: 2px 6px;
        border-radius: 6px;
        background: #f1ede4;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 13px;
        word-break: break-all;
        user-select: all;
      }
      .meta { margin: 0 0 16px; }
      .meta dt { margin-top: 8px; color: #5b6570; font-size: 13px; }
      .meta dd { margin: 2px 0 0; }
      .spinner {
        width: 28px;
        height: 28px;
        margin-bottom: 16px;
        border: 3px solid #e2ddd2;
        border-top-color: #8a5a2b;
        border-radius: 50%;
        animation: qiandu-spin 0.9s linear infinite;
      }
      @keyframes qiandu-spin { to { transform: rotate(360deg); } }
      @media (prefers-color-scheme: dark) {
        body { background: #17191c; color: #e8e6e1; }
        .card { border-color: #33373d; background: #202328; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35); }
        .muted, .meta dt { color: #a2acb6; }
        pre, code { border-color: #3a3f46; background: #2a2e34; }
      }
`;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function htmlToDataUrl(html: string): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function renderLoadingPageHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}" />
    <title>潜读 · 正在启动</title>
    <style>${BASE_STYLES}</style>
  </head>
  <body>
    <main class="card" role="status" aria-live="polite">
      <div class="spinner" aria-hidden="true"></div>
      <h1>潜读</h1>
      <p>正在启动本地服务，请稍候…</p>
      <p class="muted">所有阅读数据仅保存在程序同级的 data 目录中。首次启动可能需要几秒钟。</p>
    </main>
  </body>
</html>
`;
}

export interface StartupErrorPageInput {
  readonly message: string;
  readonly details?: string;
  readonly logsDir: string;
  readonly dataDir?: string;
}

export function renderErrorPageHtml(input: StartupErrorPageInput): string {
  const detailsBlock =
    input.details && input.details.trim().length > 0
      ? `<h2 style="font-size: 15px; margin: 20px 0 8px">错误详情</h2>
      <pre>${escapeHtml(input.details)}</pre>`
      : '';
  const dataDirBlock =
    input.dataDir !== undefined
      ? `<dt>数据目录</dt><dd><code>${escapeHtml(input.dataDir)}</code></dd>`
      : '';
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}" />
    <title>潜读 · 启动失败</title>
    <style>${BASE_STYLES}</style>
  </head>
  <body>
    <main class="card" role="alert">
      <h1>潜读启动失败</h1>
      <p>本地服务未能正常启动。请检查下方错误信息与日志目录，关闭窗口后重试。</p>
      <pre>${escapeHtml(input.message)}</pre>
      ${detailsBlock}
      <dl class="meta">
        <dt>日志目录</dt>
        <dd><code>${escapeHtml(input.logsDir)}</code></dd>
        ${dataDirBlock}
      </dl>
      <p class="muted">以上错误信息与路径均可直接选中复制。</p>
    </main>
  </body>
</html>
`;
}
