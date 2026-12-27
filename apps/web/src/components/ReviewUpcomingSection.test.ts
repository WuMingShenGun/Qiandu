import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  ReviewUpcomingItem,
  ReviewUpcomingResponse,
} from '@qiandu/shared';
import { ReviewUpcomingSection } from './ReviewUpcomingSection.tsx';

function item(overrides: Partial<ReviewUpcomingItem> = {}): ReviewUpcomingItem {
  return {
    objectId: 'object-1',
    bookId: 'book-1',
    bookTitle: '认知书',
    chapterId: 'chapter-1',
    chapterTitle: '第一章',
    statement: '主动回忆能巩固记忆',
    status: 'judged',
    dueAt: '2026-12-11T06:00:00.000Z',
    bucket: 'tomorrow',
    waitingForNextDayAdmission: true,
    masteryScore: 100,
    masteryColor: 'green',
    needsRelearn: false,
    ...overrides,
  };
}

function plan(upcoming: readonly ReviewUpcomingItem[]): ReviewUpcomingResponse {
  return {
    localDay: '2026-12-10',
    total: upcoming.length,
    counts: {
      tomorrow: upcoming.filter((entry) => entry.bucket === 'tomorrow').length,
      next_7_days: upcoming.filter((entry) => entry.bucket === 'next_7_days')
        .length,
      later: upcoming.filter((entry) => entry.bucket === 'later').length,
    },
    items: upcoming,
  };
}

function render(upcoming: ReviewUpcomingResponse | null, tzOffset?: number) {
  return renderToStaticMarkup(
    createElement(ReviewUpcomingSection, { upcoming, tzOffset }),
  );
}

describe('ReviewUpcomingSection', () => {
  it('groups items into tomorrow, next 7 days and later with source, mastery badge and status', () => {
    const html = render(
      plan([
        item({ objectId: 't1' }),
        item({
          objectId: 's1',
          statement: '间隔重复延缓遗忘',
          bookTitle: '记忆书',
          chapterTitle: '第二章',
          status: 'scheduled',
          bucket: 'next_7_days',
          dueAt: '2026-12-16T12:00:00.000Z',
          waitingForNextDayAdmission: false,
          masteryScore: 78,
          masteryColor: 'yellow',
        }),
        item({
          objectId: 'l1',
          statement: '变式迁移检验理解',
          bookTitle: '方法书',
          chapterTitle: '第三章',
          bucket: 'later',
          dueAt: '2026-12-25T12:00:00.000Z',
          masteryScore: null,
          masteryColor: 'gray',
        }),
      ]),
      0,
    );
    expect(html).toContain('近期复习计划');
    expect(html.indexOf('data-upcoming-bucket="tomorrow"')).toBeGreaterThan(-1);
    expect(html.indexOf('data-upcoming-bucket="tomorrow"')).toBeLessThan(
      html.indexOf('data-upcoming-bucket="next_7_days"'),
    );
    expect(html.indexOf('data-upcoming-bucket="next_7_days"')).toBeLessThan(
      html.indexOf('data-upcoming-bucket="later"'),
    );
    expect(html).toContain('明天');
    expect(html).toContain('未来 7 天');
    expect(html).toContain('更晚');
    for (const text of [
      '主动回忆能巩固记忆',
      '间隔重复延缓遗忘',
      '变式迁移检验理解',
      '《认知书》',
      '第一章',
      '《记忆书》',
      '第二章',
      '《方法书》',
      '第三章',
      '100 分',
      'data-mastery-color="green"',
      '78 分',
      'data-mastery-color="yellow"',
      '未评估',
      'data-mastery-color="gray"',
      '预计复习 2026-12-11',
      '预计复习 2026-12-16',
      '预计复习 2026-12-25',
    ])
      expect(html).toContain(text);
    expect(html.match(/次日等待排入复习/g)).toHaveLength(2);
    expect(html.match(/已排期/g)).toHaveLength(1);
    expect(html).toContain('data-upcoming-status="judged"');
    expect(html).toContain('data-upcoming-status="scheduled"');
  });

  it('renders a red needs-relearn badge without a score for again items', () => {
    const html = render(
      plan([
        item({
          objectId: 'again-1',
          masteryScore: null,
          masteryColor: 'red',
          needsRelearn: true,
        }),
      ]),
      0,
    );
    expect(html).toContain('待重学');
    expect(html).toContain('data-mastery-color="red"');
    expect(html).not.toContain('100 分');
    expect(html).not.toContain('未评估');
    expect(html).not.toContain('data-mastery-color="green"');
  });

  it('omits empty buckets', () => {
    const html = render(
      plan([
        item({
          objectId: 's1',
          status: 'scheduled',
          bucket: 'next_7_days',
          waitingForNextDayAdmission: false,
        }),
      ]),
      0,
    );
    expect(html).toContain('未来 7 天');
    expect(html).not.toContain('明天');
    expect(html).not.toContain('更晚');
    expect(html).not.toContain('data-upcoming-bucket="tomorrow"');
    expect(html).not.toContain('data-upcoming-bucket="later"');
  });

  it('formats due dates using the local calendar day so midnight-crossing timestamps match their bucket', () => {
    const html = render(
      plan([
        item({
          objectId: 't-local',
          dueAt: '2026-12-21T20:00:00.000Z',
          bucket: 'tomorrow',
        }),
      ]),
      480,
    );
    expect(html).toContain('data-upcoming-bucket="tomorrow"');
    expect(html).toContain('预计复习 2026-12-22');
    expect(html).not.toContain('预计复习 2026-12-21');
  });

  it('shows a clear empty state when no upcoming reviews are planned', () => {
    const html = render(plan([]), 0);
    expect(html).toContain('近期复习计划');
    expect(html).toContain('暂无近期复习计划');
    expect(html).not.toContain('data-upcoming-bucket');
    expect(html).not.toContain('明天');
    expect(html).not.toContain('未来 7 天');
    expect(html).not.toContain('更晚');
  });

  it('renders nothing before the upcoming plan has loaded', () => {
    expect(render(null)).toBe('');
  });
});
