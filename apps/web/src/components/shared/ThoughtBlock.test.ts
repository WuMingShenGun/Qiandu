import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ThoughtBlock, thoughtBlockOpen } from './ThoughtBlock.tsx';

const render = (thought?: string | null, streaming = false) =>
  renderToStaticMarkup(createElement(ThoughtBlock, { thought, streaming }));

it('hides empty or whitespace-only thought content', () => {
  for (const thought of [undefined, null, '', '   \n\t '])
    expect(render(thought)).toBe('');
});

it('starts expanded while streaming and collapsed for persisted history', () => {
  const streaming = render('正在推理的思考内容', true);
  expect(streaming).toContain('aria-expanded="true"');
  expect(streaming).toContain('正在推理的思考内容');
  expect(streaming).toContain('思考过程');
  const persisted = render('已经保存的思考内容');
  expect(persisted).toContain('aria-expanded="false"');
  expect(persisted).not.toContain('已经保存的思考内容');
  expect(persisted).toContain('思考过程');
});

it('auto-expands on streaming, auto-collapses when finished, and toggles on click', () => {
  let open = thoughtBlockOpen(false, 'streaming');
  expect(open).toBe(true);
  // While streaming, readers can explicitly collapse it.
  open = thoughtBlockOpen(open, 'toggle');
  expect(open).toBe(false);
  open = thoughtBlockOpen(open, 'toggle');
  expect(open).toBe(true);
  // Finishing collapses the block; subsequent clicks expand/collapse history.
  open = thoughtBlockOpen(open, 'finished');
  expect(open).toBe(false);
  open = thoughtBlockOpen(open, 'toggle');
  expect(open).toBe(true);
  open = thoughtBlockOpen(open, 'toggle');
  expect(open).toBe(false);
});
