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
    expect(html).toContain('data-verdict-tone="neutral"');
  });

  it('renders semantic green/yellow/red/neutral verdict badges distinct from MasteryBadge', () => {
    const html = renderToStaticMarkup(
      createElement(ChapterConsolidationCard, {
        summary: summary([
          {
            ...baseObject,
            objectId: 'o-hit',
            statement: '命中点',
            status: 'scheduled',
            lastVerdict: 'hit',
            lastRating: 'good',
            masteryScore: 85,
            masteryColor: 'green',
          },
          {
            ...baseObject,
            objectId: 'o-partial',
            statement: '部分点',
            status: 'scheduled',
            lastVerdict: 'partial',
            lastRating: 'hard',
            masteryScore: 60,
            masteryColor: 'yellow',
          },
          {
            ...baseObject,
            objectId: 'o-missed',
            statement: '未命中点',
            status: 'scheduled',
            lastVerdict: 'missed',
            lastRating: 'again',
            masteryScore: 30,
            masteryColor: 'red',
          },
          {
            ...baseObject,
            objectId: 'o-skip',
            statement: '未评点',
            status: 'candidate',
            lastVerdict: null,
            masteryScore: null,
            masteryColor: 'gray',
          },
        ]),
        onJump: () => undefined,
      }),
    );

    const badgeMatches = [
      ...html.matchAll(
        /<span[^>]*data-verdict-tone="([^"]+)"[^>]*>([\s\S]*?)<\/span>\s*/g,
      ),
    ];
    expect(badgeMatches.map((m) => m[1])).toEqual([
      'hit',
      'partial',
      'missed',
      'neutral',
    ]);

    const hitTag =
      /<span[^>]*data-verdict-tone="hit"[^>]*>/.exec(html)?.[0] ?? '';
    const partialTag =
      /<span[^>]*data-verdict-tone="partial"[^>]*>/.exec(html)?.[0] ?? '';
    const missedTag =
      /<span[^>]*data-verdict-tone="missed"[^>]*>/.exec(html)?.[0] ?? '';
    const neutralTag =
      /<span[^>]*data-verdict-tone="neutral"[^>]*>/.exec(html)?.[0] ?? '';

    expect(hitTag).toContain('--qiandu-ok-bg');
    expect(hitTag).toContain('--qiandu-ok-border');
    expect(hitTag).toContain('--qiandu-ok-text');
    expect(hitTag).toContain('py-0.5');
    expect(hitTag).toContain('font-semibold');
    expect(partialTag).toContain('--qiandu-warn-bg');
    expect(partialTag).toContain('--qiandu-warn-border');
    expect(partialTag).toContain('--qiandu-warn-text');
    expect(missedTag).toContain('--qiandu-danger-bg');
    expect(missedTag).toContain('--qiandu-danger-border');
    expect(missedTag).toContain('--qiandu-danger-text');
    expect(neutralTag).toContain('--qiandu-wash');
    expect(neutralTag).toContain('--qiandu-muted');
    expect(html).toContain('全对');
    expect(html).toContain('部分');
    expect(html).toContain('错');
    expect(html).toContain('跳过/未评');
  });
});
