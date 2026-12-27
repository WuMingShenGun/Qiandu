import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect } from 'vitest';
import type { PendingMergeConfirmationView } from '@qiandu/shared';
import { GraphMergeConfirmBanner } from './GraphMergeConfirmBanner.tsx';

const pending: PendingMergeConfirmationView = {
  correctionId: 'record',
  targetLayer: 'l2',
  primaryStatementSnapshot: '原主节点',
  secondaryStatementSnapshot: '原副节点',
  candidatePrimaryId: 'primary',
  candidatePrimaryStatement: '候选甲',
  candidateSecondaryId: 'secondary',
  candidateSecondaryStatement: '候选乙',
  primaryOverlap: 0.65,
  secondaryOverlap: 0.9,
  reason: 'low_overlap',
  createdAt: 'now',
};

it('compares both snapshots with candidates before continuing or cancelling a merge', () => {
  function render(items: PendingMergeConfirmationView[]) {
    return renderToStaticMarkup(
      createElement(GraphMergeConfirmBanner, {
        items,
        busy: false,
        onResolve: () => undefined,
      }),
    );
  }
  expect(render([])).toBe('');
  const html = render([pending]);
  for (const label of [
    '原主节点',
    '原副节点',
    '候选甲',
    '候选乙',
    '确认延续合并',
    '取消此合并',
  ])
    expect(html).toContain(label);
  expect(html).not.toContain('disabled=""');
  expect(
    render([
      {
        ...pending,
        candidatePrimaryId: null,
        candidatePrimaryStatement: null,
        reason: 'unmatched',
      },
    ]),
  ).toMatch(/<button[^>]*disabled=""[^>]*>确认延续合并/);
});
