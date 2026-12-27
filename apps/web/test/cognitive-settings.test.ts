import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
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

it.skipIf(!hasBrowser())(
  'saves all review preferences and warns about more frequent reviews',
  async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'review-vite-'));
    const server = await createServer({
      root: join(import.meta.dirname, '..'),
      cacheDir,
      configFile: false,
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [
        {
          name: 'review-settings',
          configureServer(instance) {
            instance.middlewares.use('/preferences', (_req, res) => {
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              void instance
                .transformIndexHtml(
                  '/preferences',
                  `<main></main><script type="module">
 import {createElement} from 'react';
 import {createRoot} from 'react-dom/client';
 import {CognitiveSettingsSection} from '/src/components/CognitiveSettingsSection.tsx';
 window.settings={dailyNew:15,dailyTotal:30,targetRetention:0.825,perBookRatio:0.75,timezone:'UTC',prepMaxParallel:3,prepIdleTimeoutSeconds:90,prepHardTimeoutSeconds:900,interactiveIdleTimeoutSeconds:90,prepReasoningLevel:'medium',allowAnswerPaste:false};
 window.fetch=async (url,init)=>{
 if(url!=='/v1/settings/cognitive')throw Error(url);
 if(init.method==='PATCH')Object.assign(settings,JSON.parse(init.body));
 return Response.json(settings);
 };
 createRoot(document.querySelector('main')).render(createElement(CognitiveSettingsSection));
 </script>`,
                )
                .then((html) => res.end(html));
            });
          },
        },
      ],
    });
    try {
      await server.listen();
      const browser = await CdpBrowser.launch();
      try {
        await browser.navigate(server.resolvedUrls!.local[0] + 'preferences');
        await browser.waitFor(
          'preferences loaded',
          '!!document.querySelector("fieldset")',
          5000,
        );
        expect(
          await browser.evaluate(
            "document.getElementsByName('targetRetention')[0].value",
          ),
        ).toBe('0.825');
        const patch = {
          dailyNew: 30,
          dailyTotal: 100,
          perBookRatio: 1,
          timezone: 'Asia/Shanghai',
          targetRetention: 0.9,
          prepIdleTimeoutSeconds: 120,
          prepHardTimeoutSeconds: 600,
          interactiveIdleTimeoutSeconds: 150,
          prepReasoningLevel: 'high',
        };
        for (const [field, value] of Object.entries(patch)) {
          expect(
            await browser.evaluate(
              `!!document.getElementsByName('${field}')[0]`,
            ),
            field,
          ).toBe(true);
          await browser.evaluate(
            `(()=>{const el=document.getElementsByName('${field}')[0];const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value')?.set;if(el.tagName==='INPUT'&&setter){setter.call(el,${JSON.stringify(String(value))});el.dispatchEvent(new Event('input',{bubbles:true}));}else{el.value=${JSON.stringify(String(value))};}el.dispatchEvent(new Event('change',{bubbles:true}));})()`,
          );
          await browser.waitFor(
            field,
            `settings.${field}===${JSON.stringify(value)} && !document.querySelector('fieldset').disabled`,
            3000,
          );
        }
        expect(await browser.evaluate('document.body.innerText')).toMatch(
          /翻倍以上.*2.25/,
        );
        expect(await browser.evaluate('document.body.innerText')).toMatch(
          /备课 · 无响应超时[\s\S]*备课 · 单次调用上限[\s\S]*备课推理强度[\s\S]*越高越慢、越贵，备课更容易超时/,
        );
        expect(
          await browser.evaluate(
            "Array.from(document.getElementsByName('prepReasoningLevel')[0].options).map((option) => option.textContent)",
          ),
        ).toEqual(['极低', '低', '中', '高', '极高', '最高']);
      } finally {
        await browser.close();
      }
    } finally {
      await server.close();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  },
  15000,
);
