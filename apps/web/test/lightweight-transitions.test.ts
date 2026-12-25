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

function parseDurationMs(value: string): number {
  const first = value.split(',')[0]?.trim() ?? '0s';
  if (first.endsWith('ms')) return Number.parseFloat(first);
  if (first.endsWith('s')) return Number.parseFloat(first) * 1000;
  return 0;
}

async function withTransitionsPage(
  check: (browser: CdpBrowser) => Promise<void>,
) {
  const cacheDir = mkdtempSync(join(tmpdir(), 'transitions-e2e-'));
  const server = await createServer({
    root: join(import.meta.dirname, '..'),
    cacheDir,
    configFile: false,
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    plugins: [
      tailwindcss(),
      {
        name: 'lightweight-transitions-fixture',
        configureServer(instance) {
          instance.middlewares.use('/transitions-fixture', (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            void instance
              .transformIndexHtml(
                '/transitions-fixture',
                '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /></head><body><div id="root"></div><script type="module" src="/test/lightweight-transitions-fixture.tsx"></script></body></html>',
              )
              .then((html) => res.end(html));
          });
        },
      },
    ],
  });
  try {
    await server.listen();
    const browser = await CdpBrowser.launch({ width: 1280, height: 800 });
    try {
      await browser.navigate(
        server.resolvedUrls!.local[0] + 'transitions-fixture',
      );
      await browser.waitFor(
        'harness ready',
        `Boolean(document.querySelector('[data-open-sidebar]'))`,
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
  'applies 180-240ms pure CSS transitions across sidebar, drawers, dialogs, toast, and graph details, disables transition while dragging, and respects prefers-reduced-motion',
  () =>
    withTransitionsPage(async (browser) => {
      // 1. ReaderSidebar desktop stays mounted when closed, inert & aria-hidden, preserves draft & width, and transitions 180-240ms.
      const closedInit = await browser.evaluate<{
        exists: boolean;
        state: string | null;
        ariaHidden: string | null;
        inert: boolean;
        transitionDuration: string;
        transitionProperty: string;
      }>(`(() => {
        const aside = document.querySelector('aside[aria-label="阅读侧栏"]');
        if (!aside) return { exists: false, state: null, ariaHidden: null, inert: false, transitionDuration: '', transitionProperty: '' };
        const cs = getComputedStyle(aside);
        return {
          exists: true,
          state: aside.getAttribute('data-state'),
          ariaHidden: aside.getAttribute('aria-hidden'),
          inert: aside.inert,
          transitionDuration: cs.transitionDuration,
          transitionProperty: cs.transitionProperty,
        };
      })()`);
      expect(closedInit.exists).toBe(true);
      expect(closedInit.state).toBe('closed');
      expect(closedInit.ariaHidden).toBe('true');
      expect(closedInit.inert).toBe(true);
      expect(
        parseDurationMs(closedInit.transitionDuration),
      ).toBeGreaterThanOrEqual(180);
      expect(
        parseDurationMs(closedInit.transitionDuration),
      ).toBeLessThanOrEqual(240);
      expect(closedInit.transitionProperty).toContain('margin-right');

      // Open sidebar, enter dialogue draft, drag resize (verifying transition disabled while dragging), then close.
      await browser.evaluate(
        `document.querySelector('[data-open-sidebar]').click()`,
      );
      await browser.waitFor(
        'sidebar open',
        `document.querySelector('aside[aria-label="阅读侧栏"]')?.getAttribute('data-state') === 'open'`,
        3000,
      );
      await browser.evaluate(
        `document.querySelector('[data-sidebar-tab="dialogue"]').click()`,
      );
      await browser.waitFor(
        'draft input visible',
        `Boolean(document.querySelector('[aria-label="侧栏对话草稿"]'))`,
        3000,
      );
      await browser.evaluate(`
        const input = document.querySelector('[aria-label="侧栏对话草稿"]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '保留草稿');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      `);

      const dragResult = await browser.evaluate<{
        resizingDuringDrag: string | null;
        durationDuringDrag: string;
        resizingAfterUp: string | null;
      }>(`(() => {
        const aside = document.querySelector('aside[aria-label="阅读侧栏"]');
        const sep = aside.querySelector('[role="separator"]');
        const rect = sep.getBoundingClientRect();
        const startX = rect.left + rect.width / 2;
        const startY = rect.top + rect.height / 2;
        sep.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: startX, clientY: startY, bubbles: true }));
        sep.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: startX - 60, clientY: startY, bubbles: true }));
        const resizingDuringDrag = aside.getAttribute('data-resizing');
        const durationDuringDrag = getComputedStyle(aside).transitionDuration;
        sep.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: startX - 60, clientY: startY, bubbles: true }));
        return {
          resizingDuringDrag,
          durationDuringDrag,
          resizingAfterUp: aside.getAttribute('data-resizing'),
        };
      })()`);
      expect(dragResult.resizingDuringDrag).toBe('true');
      expect(parseDurationMs(dragResult.durationDuringDrag)).toBe(0);
      expect(dragResult.resizingAfterUp).toBeNull();
      await browser.waitFor(
        'drag width committed',
        `document.querySelector('aside[aria-label="阅读侧栏"]')?.style.width === '404px'`,
        3000,
      );

      // Close sidebar and verify mounted, inert, draft & width preserved on reopen.
      await browser.evaluate(
        `document.querySelector('[aria-label="关闭阅读侧栏"]').click()`,
      );
      await browser.waitFor(
        'sidebar closed',
        `document.querySelector('aside[aria-label="阅读侧栏"]')?.getAttribute('data-state') === 'closed'`,
        3000,
      );
      const closedState = await browser.evaluate<{
        ariaHidden: string | null;
        inert: boolean;
        draftValue: string;
        width: string;
      }>(`(() => {
        const aside = document.querySelector('aside[aria-label="阅读侧栏"]');
        return {
          ariaHidden: aside.getAttribute('aria-hidden'),
          inert: aside.inert,
          draftValue: document.querySelector('[aria-label="侧栏对话草稿"]')?.value ?? '',
          width: aside.style.width,
        };
      })()`);
      expect(closedState.ariaHidden).toBe('true');
      expect(closedState.inert).toBe(true);
      expect(closedState.draftValue).toBe('保留草稿');
      expect(closedState.width).toBe('404px');

      // 2. ReaderSidebar mobile bottom drawer + backdrop fade transition.
      await browser.setViewport(480, 800);
      await browser.waitFor(
        'mobile layout active',
        `document.querySelector('aside[aria-label="阅读侧栏"]')?.getAttribute('data-reader-sidebar-layout') === 'bottom-drawer'`,
        3000,
      );
      const mobileClosed = await browser.evaluate<{
        drawerTransform: string;
        drawerTransition: string;
        backdropState: string | null;
        backdropOpacity: string;
        backdropTransition: string;
        backdropPointerEvents: string;
      }>(`(() => {
        const aside = document.querySelector('aside[aria-label="阅读侧栏"]');
        const backdrop = document.querySelector('[data-reader-sidebar-backdrop="true"]');
        const csA = getComputedStyle(aside);
        const csB = getComputedStyle(backdrop);
        return {
          drawerTransform: csA.transform,
          drawerTransition: csA.transitionDuration,
          backdropState: backdrop.getAttribute('data-state'),
          backdropOpacity: csB.opacity,
          backdropTransition: csB.transitionDuration,
          backdropPointerEvents: csB.pointerEvents,
        };
      })()`);
      expect(
        parseDurationMs(mobileClosed.drawerTransition),
      ).toBeGreaterThanOrEqual(180);
      expect(
        parseDurationMs(mobileClosed.drawerTransition),
      ).toBeLessThanOrEqual(240);
      expect(mobileClosed.backdropState).toBe('closed');
      expect(
        parseDurationMs(mobileClosed.backdropTransition),
      ).toBeGreaterThanOrEqual(180);
      expect(mobileClosed.backdropPointerEvents).toBe('none');

      await browser.setViewport(1280, 800);
      await browser.waitFor(
        'desktop layout restored',
        `document.querySelector('aside[aria-label="阅读侧栏"]')?.getAttribute('data-reader-sidebar-layout') === 'right-docked'`,
        3000,
      );

      // 3. ReaderChapterDrawer slide + overlay fade.
      await browser.evaluate(
        `document.querySelector('[data-open-chapters]').click()`,
      );
      await browser.waitFor(
        'chapter drawer open',
        `Boolean(document.querySelector('[aria-label="章节目录"]'))`,
        3000,
      );
      const chapterAnim = await browser.evaluate<{
        contentDuration: string;
        contentAnim: string;
      }>(`(() => {
        const el = document.querySelector('[aria-label="章节目录"]');
        const cs = getComputedStyle(el);
        return { contentDuration: cs.animationDuration, contentAnim: cs.animationName };
      })()`);
      expect(chapterAnim.contentAnim).not.toBe('none');
      expect(
        parseDurationMs(chapterAnim.contentDuration),
      ).toBeGreaterThanOrEqual(180);
      expect(parseDurationMs(chapterAnim.contentDuration)).toBeLessThanOrEqual(
        240,
      );
      await browser.evaluate(
        `document.querySelector('[aria-label="关闭目录"]').click()`,
      );
      await browser.waitFor(
        'chapter drawer unmounted after exit',
        `!document.querySelector('[aria-label="章节目录"]')`,
        3000,
      );

      // 4. SharedDialogueDrawer right slide.
      await browser.evaluate(
        `document.querySelector('[aria-label="自由对话"]').click()`,
      );
      await browser.waitFor(
        'global dialogue drawer open',
        `Boolean(document.querySelector('[data-dialogue-drawer="true"]'))`,
        3000,
      );
      const dialogueAnim = await browser.evaluate<{
        duration: string;
        anim: string;
      }>(`(() => {
        const el = document.querySelector('[data-dialogue-drawer="true"]');
        const cs = getComputedStyle(el);
        return { duration: cs.animationDuration, anim: cs.animationName };
      })()`);
      expect(dialogueAnim.anim).not.toBe('none');
      expect(parseDurationMs(dialogueAnim.duration)).toBeGreaterThanOrEqual(
        180,
      );
      expect(parseDurationMs(dialogueAnim.duration)).toBeLessThanOrEqual(240);
      await browser.evaluate(
        `document.querySelector('[aria-label="关闭对话"]').click()`,
      );
      await browser.waitFor(
        'global dialogue drawer unmounted after exit',
        `!document.querySelector('[data-dialogue-drawer="true"]')`,
        3000,
      );

      // 5. Radix Dialog modal (NoteDeleteDialog) fade + subtle scale while staying centered.
      await browser.evaluate(
        `document.querySelector('[data-open-dialog]').click()`,
      );
      await browser.waitFor(
        'delete dialog open',
        `Boolean(document.querySelector('[data-note-delete-dialog="true"]'))`,
        3000,
      );
      const dialogAnim = await browser.evaluate<{
        duration: string;
        anim: string;
        centerX: number;
      }>(`(() => {
        const el = document.querySelector('[data-note-delete-dialog="true"]');
        const cs = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return {
          duration: cs.animationDuration,
          anim: cs.animationName,
          centerX: rect.left + rect.width / 2,
        };
      })()`);
      expect(dialogAnim.anim).not.toBe('none');
      expect(parseDurationMs(dialogAnim.duration)).toBeGreaterThanOrEqual(180);
      expect(parseDurationMs(dialogAnim.duration)).toBeLessThanOrEqual(240);
      expect(Math.abs(dialogAnim.centerX - 640)).toBeLessThan(8);
      await browser.evaluate(
        `document.querySelector('[aria-label="取消删除"]').click()`,
      );
      await browser.waitFor(
        'delete dialog unmounted after exit',
        `!document.querySelector('[data-note-delete-dialog="true"]')`,
        3000,
      );

      // 6. ReaderToastBar enter & exit slide/fade.
      await browser.evaluate(
        `document.querySelector('[data-toggle-toast]').click()`,
      );
      await browser.waitFor(
        'toast visible',
        `Boolean(document.querySelector('[data-reader-toast="true"]'))`,
        3000,
      );
      const toastAnim = await browser.evaluate<{
        duration: string;
        anim: string;
      }>(`(() => {
        const el = document.querySelector('[data-reader-toast="true"]');
        const cs = getComputedStyle(el);
        return { duration: cs.animationDuration, anim: cs.animationName };
      })()`);
      expect(toastAnim.anim).not.toBe('none');
      expect(parseDurationMs(toastAnim.duration)).toBeGreaterThanOrEqual(180);
      expect(parseDurationMs(toastAnim.duration)).toBeLessThanOrEqual(240);
      await browser.evaluate(
        `document.querySelector('[data-toggle-toast]').click()`,
      );
      await browser.waitFor(
        'toast unmounted after exit',
        `!document.querySelector('[data-reader-toast="true"]')`,
        3000,
      );

      // 7. GraphDetails fullscreen overlay drawer slide transition.
      await browser.evaluate(
        `document.querySelector('[data-toggle-graph]').click()`,
      );
      await browser.waitFor(
        'graph rendered',
        `Boolean(document.querySelector('.graph-fullscreen-toggle'))`,
        3000,
      );
      await browser.evaluate(
        `document.querySelector('.graph-fullscreen-toggle').click()`,
      );
      await browser.waitFor(
        'graph fullscreen',
        `document.querySelector('.graph-workspace')?.getAttribute('data-fullscreen') === 'true'`,
        3000,
      );
      const graphClosed = await browser.evaluate<{
        open: string | null;
        duration: string;
        visibility: string;
      }>(`(() => {
        const details = document.querySelector('.graph-details');
        const cs = getComputedStyle(details);
        return {
          open: details.getAttribute('data-open'),
          duration: cs.transitionDuration,
          visibility: cs.visibility,
        };
      })()`);
      expect(graphClosed.open).toBe('false');
      expect(parseDurationMs(graphClosed.duration)).toBeGreaterThanOrEqual(180);
      expect(parseDurationMs(graphClosed.duration)).toBeLessThanOrEqual(240);
      await browser.evaluate(
        `document.querySelector('[data-graph-node="cl-1"]').click()`,
      );
      await browser.waitFor(
        'graph details open',
        `document.querySelector('.graph-details')?.getAttribute('data-open') === 'true'`,
        3000,
      );

      // 8. prefers-reduced-motion: reduce collapses transitions and animations.
      await browser.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      const reduced = await browser.evaluate<{
        sidebarDuration: string;
        graphDuration: string;
      }>(`(() => {
        const aside = document.querySelector('aside[aria-label="阅读侧栏"]');
        const details = document.querySelector('.graph-details');
        return {
          sidebarDuration: getComputedStyle(aside).transitionDuration,
          graphDuration: getComputedStyle(details).transitionDuration,
        };
      })()`);
      expect(parseDurationMs(reduced.sidebarDuration)).toBe(0);
      expect(parseDurationMs(reduced.graphDuration)).toBe(0);

      browser.assertZeroErrors('lightweight transitions');
    }),
  30000,
);
