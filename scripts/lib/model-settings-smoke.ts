import type { CdpBrowser } from './cdp-browser.ts';

export async function openProviderForm(
  browser: CdpBrowser,
  kind: 'HTTP' | 'ACP',
) {
  const button = `[...document.querySelectorAll('button:enabled')].find(item => item.innerText.trim() === '添加 ${kind} 接入点')`;
  await browser.waitFor(
    'AI settings ready',
    `!!(${button}) && document.querySelectorAll('button[aria-haspopup="listbox"][aria-label$="默认模型"]').length === 4`,
  );
  await browser.evaluate(`(${button}).click()`);
  const heading =
    kind === 'HTTP' ? '新增 HTTP 模型接入点' : 'ACP 本地子进程托管接入点';
  await browser.waitFor(
    heading,
    `document.body.innerText.includes('${heading}')`,
    5000,
  );
}

export async function expandProvider(browser: CdpBrowser, name: string) {
  const toggle = `document.querySelector('[aria-label="管理模型 ${name}"]')`;
  await browser.waitFor(
    'saved provider with model controls',
    `${toggle}?.matches(':enabled')`,
    4000,
  );
  await browser.evaluate(`${toggle}.click()`);
  await browser.waitFor(
    'provider models expanded',
    `${toggle}.getAttribute('aria-expanded') === 'true'`,
  );
}
