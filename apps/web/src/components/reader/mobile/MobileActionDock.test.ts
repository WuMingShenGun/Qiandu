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
