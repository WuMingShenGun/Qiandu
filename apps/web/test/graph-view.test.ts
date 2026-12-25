import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
import {
  CdpBrowser,
  detectChromiumBinary,
} from '../../../scripts/lib/cdp-browser.ts';

const hasBrowser = () => {
  try {
    return !!detectChromiumBinary();
  } catch {
    return false;
  }
};

async function withGraphPage(check: (browser: CdpBrowser) => Promise<void>) {
  const cacheDir = mkdtempSync(join(tmpdir(), 'graph-view-'));
  const server = await createServer({
    root: join(import.meta.dirname, '..'),
    cacheDir,
    configFile: false,
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    plugins: [
      tailwindcss(),
      {
        name: 'graph-view-fixture',
        configureServer(instance) {
          instance.middlewares.use('/graph-fixture', (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            void instance
              .transformIndexHtml(
                '/graph-fixture',
                '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /></head><body><div id="root"></div><script type="module" src="/test/graph-view-fixture.tsx"></script></body></html>',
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
      await browser.setViewport(1280, 900);
      await browser.navigate(server.resolvedUrls!.local[0] + 'graph-fixture');
      await browser.waitFor(
        'graph canvas ready',
        'Boolean(document.querySelector(\'[data-graph-node="cluster-long"]\'))',
        8000,
      );
      await check(browser);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

it.skipIf(!hasBrowser())(
  'renders sharp unblurred graph surface, full-text non-overlapping dynamic cards, 5-line cluster clamp, fullscreen overlay drawer with Esc exit, and keyboard traversal',
  () =>
    withGraphPage(async (browser) => {
      // Expand cluster to inspect knowledge object cards alongside chapter and cluster cards.
      await browser.evaluate(
        `document.querySelector('[data-graph-toggle="cluster:cluster-long"]').click()`,
      );
      await browser.waitFor(
        'expanded objects visible',
        `document.querySelectorAll('[data-graph-kind="object"]').length === 2`,
        5000,
      );

      const metrics = await browser.evaluate<{
        willChange: string;
        normalCanvasHeight: number;
        chapterClamp: string;
        chapterOverflow: boolean;
        objectClamp: string;
        objectOverflow: boolean;
        objectTextFits: boolean;
        clusterClamp: string;
        clusterLineClamp: string;
        clusterTruncated: boolean;
        clusterRectHeight: number;
        hasOverlap: boolean;
        overlapDetail: string;
      }>(`(() => {
        const surface = document.querySelector('.graph-surface');
        const canvas = document.querySelector('.graph-canvas');
        const chapter = document.querySelector('[data-graph-node="ch-1"] strong');
        const chapterNode = document.querySelector('[data-graph-node="ch-1"]');
        const obj = document.querySelector('[data-graph-node="obj-long"] strong');
        const objNode = document.querySelector('[data-graph-node="obj-long"]');
        const cluster = document.querySelector('[data-graph-node="cluster-long"] strong');
        const wraps = Array.from(document.querySelectorAll('.graph-node-wrap'));
        let hasOverlap = false;
        let overlapDetail = '';
        for (let i = 0; i < wraps.length; i++) {
          const a = wraps[i].getBoundingClientRect();
          for (let j = i + 1; j < wraps.length; j++) {
            const b = wraps[j].getBoundingClientRect();
            const overlapX = a.left < b.right - 0.5 && a.right > b.left + 0.5;
            const overlapY = a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
            if (overlapX && overlapY) {
              hasOverlap = true;
              overlapDetail = i + ':' + j + ' ' + JSON.stringify({ a, b });
            }
          }
        }
        const csSurface = getComputedStyle(surface);
        const csChapter = getComputedStyle(chapter);
        const csObj = getComputedStyle(obj);
        const csCluster = getComputedStyle(cluster);
        return {
          willChange: csSurface.willChange,
          normalCanvasHeight: canvas.getBoundingClientRect().height,
          chapterClamp: csChapter.webkitLineClamp,
          chapterOverflow: chapterNode.scrollHeight > chapterNode.clientHeight + 1,
          objectClamp: csObj.webkitLineClamp,
          objectOverflow: objNode.scrollHeight > objNode.clientHeight + 1,
          objectTextFits: obj.scrollHeight <= obj.clientHeight + 1,
          clusterClamp: csCluster.display,
          clusterLineClamp: csCluster.webkitLineClamp,
          clusterTruncated: cluster.scrollHeight > cluster.clientHeight + 1,
          clusterRectHeight: cluster.getBoundingClientRect().height,
          hasOverlap,
          overlapDetail,
        };
      })()`);

      expect(metrics.willChange).not.toContain('transform');
      // 900px tall viewport: min(76vh=684px, 860px) -> comfortably taller than old 62vh (558px) cap.
      expect(metrics.normalCanvasHeight).toBeGreaterThanOrEqual(660);
      expect(metrics.chapterClamp).toBe('none');
      expect(metrics.chapterOverflow).toBe(false);
      expect(metrics.objectClamp).toBe('none');
      expect(metrics.objectOverflow).toBe(false);
      expect(metrics.objectTextFits).toBe(true);
      expect(metrics.clusterLineClamp).toBe('5');
      expect(metrics.clusterTruncated).toBe(true);
      expect(metrics.hasOverlap, metrics.overlapDetail).toBe(false);

      // Keyboard navigation across interactive nodes (chapter -> cluster -> object).
      await browser.evaluate(
        `document.querySelector('[data-graph-node="ch-1"]').focus()`,
      );
      await browser.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'ArrowRight',
        code: 'ArrowRight',
        windowsVirtualKeyCode: 39,
      });
      await browser.waitFor(
        'focus moved to cluster',
        `document.activeElement?.getAttribute('data-graph-node') === 'cluster-long'`,
        3000,
      );

      // Enter fullscreen mode: 100vw x 100vh overlay, header/legend/missing hidden, canvas fills width.
      await browser.evaluate(
        `document.querySelector('.graph-fullscreen-toggle').click()`,
      );
      await browser.waitFor(
        'fullscreen active',
        `document.querySelector('.graph-workspace')?.getAttribute('data-fullscreen') === 'true'`,
        3000,
      );
      const fsMetrics = await browser.evaluate<{
        wsWidth: number;
        wsHeight: number;
        canvasWidth: number;
        headerDisplay: string;
        legendDisplay: string;
        missingDisplay: string;
        detailsOpen: string | null;
        detailsVisibility: string;
        detailsInert: boolean;
        toggleText: string;
      }>(`(() => {
        const ws = document.querySelector('.graph-workspace').getBoundingClientRect();
        const canvas = document.querySelector('.graph-canvas').getBoundingClientRect();
        const details = document.querySelector('.graph-details');
        return {
          wsWidth: ws.width,
          wsHeight: ws.height,
          canvasWidth: canvas.width,
          headerDisplay: getComputedStyle(document.querySelector('.graph-header')).display,
          legendDisplay: getComputedStyle(document.querySelector('.graph-legend')).display,
          missingDisplay: getComputedStyle(document.querySelector('.graph-missing')).display,
          detailsOpen: details.getAttribute('data-open'),
          detailsVisibility: getComputedStyle(details).visibility,
          detailsInert: details.inert,
          toggleText: document.querySelector('.graph-fullscreen-toggle').textContent,
        };
      })()`);
      expect(fsMetrics.wsWidth).toBe(1280);
      expect(fsMetrics.wsHeight).toBe(900);
      expect(fsMetrics.canvasWidth).toBeGreaterThan(1200);
      expect(fsMetrics.headerDisplay).toBe('none');
      expect(fsMetrics.legendDisplay).toBe('none');
      expect(fsMetrics.missingDisplay).toBe('none');
      expect(fsMetrics.detailsOpen).toBe('false');
      expect(fsMetrics.detailsInert).toBe(true);
      expect(fsMetrics.toggleText).toBe('退出全屏');

      // Clicking a node opens floating right details drawer; close button hides it again.
      await browser.evaluate(
        `document.querySelector('[data-graph-node="obj-long"]').click()`,
      );
      await browser.waitFor(
        'overlay details drawer opened',
        `document.querySelector('.graph-details')?.getAttribute('data-open') === 'true'`,
        3000,
      );
      await browser.waitFor(
        'overlay details drawer slid in',
        `Math.abs(document.querySelector('.graph-details').getBoundingClientRect().right - 1280) < 0.01`,
        3000,
      );
      const drawerPosition = await browser.evaluate<{
        position: string;
        right: number;
      }>(`(() => {
        const el = document.querySelector('.graph-details');
        const rect = el.getBoundingClientRect();
        return { position: getComputedStyle(el).position, right: rect.right };
      })()`);
      expect(drawerPosition.position).toBe('fixed');
      expect(Math.round(drawerPosition.right)).toBe(1280);

      await browser.evaluate(
        `document.querySelector('[aria-label="关闭节点详情"]').click()`,
      );
      await browser.waitFor(
        'overlay details drawer closed',
        `document.querySelector('.graph-details')?.getAttribute('data-open') === 'false'`,
        3000,
      );

      // Pressing Esc exits fullscreen and restores normal layout.
      await browser.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27,
      });
      await browser.waitFor(
        'fullscreen exited via Esc',
        `!document.querySelector('.graph-workspace')?.hasAttribute('data-fullscreen')`,
        3000,
      );
      const restoredHeader = await browser.evaluate<string>(
        `getComputedStyle(document.querySelector('.graph-header')).display`,
      );
      expect(restoredHeader).not.toBe('none');
    }),
  20000,
);
