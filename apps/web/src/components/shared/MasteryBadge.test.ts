import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MasteryBadge } from './MasteryBadge.tsx';

describe('MasteryBadge', () => {
  it('renders each dynamic mastery color with its semantic token and score', () => {
    const render = (
      score: number,
      color: 'gray' | 'red' | 'yellow' | 'green',
    ) => renderToStaticMarkup(createElement(MasteryBadge, { score, color }));
    const green = render(82, 'green');
    expect(green).toContain('82 分');
    expect(green).toContain('data-mastery-color="green"');
    expect(green).toContain('--qiandu-ok-text');
    expect(green).toContain('--qiandu-sage');
    const yellow = render(64, 'yellow');
    expect(yellow).toContain('64 分');
    expect(yellow).toContain('data-mastery-color="yellow"');
    expect(yellow).toContain('--qiandu-warn-text');
    expect(yellow).toContain('--qiandu-warn-bg');
    expect(yellow).toContain('--qiandu-warn-border');
    const red = render(30, 'red');
    expect(red).toContain('30 分');
    expect(red).toContain('data-mastery-color="red"');
    expect(red).toContain('--qiandu-danger-text');
    expect(red).toContain('--qiandu-danger-bg');
    expect(red).toContain('--qiandu-danger-border');
    const gray = render(0, 'gray');
    expect(gray).toContain('0 分');
    expect(gray).toContain('data-mastery-color="gray"');
    expect(gray).toContain('--qiandu-muted');
  });

  it('renders an unassessed gray badge for null or missing scores', () => {
    const nullScore = renderToStaticMarkup(
      createElement(MasteryBadge, { score: null, color: 'gray' }),
    );
    expect(nullScore).toContain('未评估');
    expect(nullScore).toContain('data-mastery-color="gray"');
    const missing = renderToStaticMarkup(
      createElement(MasteryBadge, { score: undefined, color: 'green' }),
    );
    expect(missing).toContain('未评估');
    expect(missing).toContain('data-mastery-color="gray"');
  });
});
