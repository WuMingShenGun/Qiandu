import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import {
  MobileActionDock,
  detectSentenceDoubleTap,
} from './MobileActionDock.tsx';
import { ReflowBlock } from '../ReflowBlock.tsx';

const first = { sentenceId: 'a', time: 0, x: 20, y: 70 };
it.each([
  [{ time: 180 }, true],
  [{ time: 279 }, true],
  [{ time: 280 }, false],
  [{ time: 320 }, false],
  [{ sentenceId: 'b' }, false],
  [{ x: 60 }, false],
  [{ y: 94 }, false],
  [{ x: 40, y: 90 }, false],
] as const)('detects a second tap with %o', (change, expected) => {
  expect(
    detectSentenceDoubleTap(first, { ...first, time: 180, ...change }),
  ).toBe(expected);
});
it('exposes all five touch actions', () => {
  const html = renderToStaticMarkup(
    createElement(MobileActionDock, {
      onHighlight: vi.fn(),
      onAnnotate: vi.fn(),
      onQuery: vi.fn(),
      onCopy: vi.fn(),
      onExtend: vi.fn(),
    }),
  );
  for (const label of ['划线', '记批注', '问 AI', '扩选下一句', '复制'])
    expect(html).toContain(label);
  expect(html.match(/min-h-11/g)).toHaveLength(5);
});
it('renders ask-companion and disables it while busy or gated', () => {
  const base = {
    onHighlight: vi.fn(),
    onAnnotate: vi.fn(),
    onQuery: vi.fn(),
    onCopy: vi.fn(),
    onExtend: vi.fn(),
    onAskCompanion: vi.fn(),
  };
  const html = renderToStaticMarkup(createElement(MobileActionDock, base));
  expect(html).toContain('问伴读');
  expect(html).toContain('data-toolbar-action="ask_companion"');
  expect(html).toContain('grid-cols-6');
  expect(html.match(/min-h-11/g)).toHaveLength(6);
  expect(html).not.toMatch(
    /data-toolbar-action="ask_companion"[^>]*\sdisabled=""/,
  );
  const busy = renderToStaticMarkup(
    createElement(MobileActionDock, { ...base, busy: true }),
  );
  expect(busy).toMatch(/data-toolbar-action="ask_companion"[^>]*\sdisabled=""/);
  const companionBusy = renderToStaticMarkup(
    createElement(MobileActionDock, { ...base, askCompanionBusy: true }),
  );
  expect(companionBusy).toMatch(
    /data-toolbar-action="ask_companion"[^>]*\sdisabled=""/,
  );
  expect(companionBusy).not.toMatch(
    /data-toolbar-action="query"[^>]*\sdisabled=""/,
  );
  const gated = renderToStaticMarkup(
    createElement(MobileActionDock, { ...base, queryReason: '离线只读' }),
  );
  expect(gated).toMatch(
    /data-toolbar-action="ask_companion"[^>]*\sdisabled=""/,
  );
});
it('disables double-tap zoom on sentence spans', () => {
  const piece = {
    renderedStart: 0,
    renderedEnd: 2,
    physicalPage: 1,
    rawStartOffset: 0,
    rawEndOffset: 2,
  };
  const html = renderToStaticMarkup(
    createElement(ReflowBlock, {
      layer: 'native',
      block: {
        kind: 'paragraph',
        text: 'A.',
        blockId: 'a',
        pieces: [piece],
        sentences: [{ ...piece, sentenceId: 'a' }],
      },
    }),
  );
  expect(html).toContain('data-sentence-id="a"');
  expect(html).toContain('touch-action:manipulation');
});
