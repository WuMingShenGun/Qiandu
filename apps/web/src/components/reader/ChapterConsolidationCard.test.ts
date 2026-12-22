import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChapterConsolidationSummary } from '@qiandu/shared';
import { ChapterConsolidationCard } from './ChapterConsolidationCard.tsx';

const baseObject = {
  objectType: 'claim' as const,
  anchors: [],
  lastVerdict: null,
  lastRating: null,
  dueAt: null,
  isOrphaned: false,
  importance: 3,
};

function summary(
  objects: ChapterConsolidationSummary['objects'],
): ChapterConsolidationSummary {
  return {
    verdictCounts: {
      hit: 0,
      partial: 0,
      missed: 0,
      skippedOrUnassessed: 0,
      disabled: 0,
    },
    clusters: [],
    objects,
    orphanedObjects: [],
    implementationIntention: null,
    completedMode: null,
  };
}

describe('ChapterConsolidationCard mastery visibility', () => {
  it('renders mastery scores and dynamic colors beside the next review date', () => {
    const html = renderToStaticMarkup(
      createElement(ChapterConsolidationCard, {
        summary: summary([
          {
            ...baseObject,
            objectId: 'assessed',
            statement: '已评估知识点',
            status: 'scheduled',
            lastVerdict: 'hit',
            lastRating: 'good',
            dueAt: '2027-01-01T12:00:00Z',
            masteryScore: 82,
            masteryColor: 'green',
          },
          {
            ...baseObject,
            objectId: 'unassessed',
            statement: '未评估知识点',
            status: 'candidate',
            masteryScore: null,
            masteryColor: 'gray',
          },
        ]),
        onJump: () => undefined,
      }),
    );
    expect(html).toContain('已评估知识点');
    expect(html).toContain('82 分');
    expect(html).toContain('data-mastery-color="green"');
    expect(html).toContain('复习');
    expect(html).toContain('未评估知识点');
    expect(html).toContain('未评估');
    expect(html).toContain('data-mastery-color="gray"');
  });

  it('omits mastery scores for disabled knowledge objects', () => {
    const html = renderToStaticMarkup(
      createElement(ChapterConsolidationCard, {
        summary: summary([
          {
            ...baseObject,
            objectId: 'disabled',
            statement: '已停用知识点',
            status: 'disabled',
            masteryScore: null,
            masteryColor: 'gray',
          },
        ]),
        onJump: () => undefined,
      }),
    );
    expect(html).toContain('已停用');
    expect(html).not.toContain('data-mastery-color');
    expect(html).not.toContain('未评估');
  });
});
