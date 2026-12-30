import { describe, expect, it } from 'vitest';
import {
  appendMilestoneDigest,
  boundMilestoneDigests,
  boundUnitSourceText,
  buildDeterministicMilestoneDigest,
  buildSlidingWindow,
  MILESTONE_TOTAL_CHAR_BUDGET,
  parseMilestoneDigestList,
  type CompanionMilestoneDigest,
  type CompanionWindowMessage,
} from './companion-milestone.ts';

function digest(
  chapterId: string,
  overrides: Partial<CompanionMilestoneDigest> = {},
): CompanionMilestoneDigest {
  return {
    chapterId,
    chapterTitle: `章节 ${chapterId}`,
    completedAt: '2026-12-29T00:00:00.000Z',
    chapterSummary: `本章 ${chapterId} 的摘要内容`,
    readerGoals: [`读者目标 ${chapterId}`],
    masteredTakeaways: [`核心收获 ${chapterId}`],
    openConfusions: [`待解困惑 ${chapterId}`],
    ifThenTriggers: [`如果遇到场景 ${chapterId} 就行动`],
    ...overrides,
  };
}

describe('companion milestone digests', () => {
  it('parses, normalizes and deduplicates chapter digests by chapterId', () => {
    const raw = JSON.stringify([
      {
        chapterId: 'ch1',
        chapterTitle: '第一章',
        completedAt: 't1',
        chapterSummary: '摘要一',
        readerGoals: ['目标一', 7, '  '],
        masteredTakeaways: ['收获一'],
        openConfusions: ['困惑一'],
        ifThenTriggers: [],
      },
      { chapterId: 'ch2', chapterTitle: '第二章', chapterSummary: '摘要二' },
      { chapterTitle: '没有章节标识' },
      'garbage',
    ]);
    const parsed = parseMilestoneDigestList(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.readerGoals).toEqual(['目标一']);
    expect(parsed[1]?.chapterSummary).toBe('摘要二');
    expect(parseMilestoneDigestList('not-json')).toEqual([]);

    const replaced = appendMilestoneDigest(
      JSON.stringify(parsed),
      digest('ch1', { chapterSummary: '更新后的第一章摘要' }),
    );
    const list = parseMilestoneDigestList(replaced);
    expect(list).toHaveLength(2);
    expect(list.map((item) => item.chapterId)).toEqual(['ch2', 'ch1']);
    expect(list.at(-1)?.chapterSummary).toBe('更新后的第一章摘要');
  });

  it('returns full digests untouched when within budget', () => {
    const digests = [digest('ch1'), digest('ch2')];
    expect(boundMilestoneDigests(digests)).toEqual(digests);
  });

  it('bounds long multi-chapter milestones while preserving the newest chapter and every readerGoal/openConfusion', () => {
    const digests = [
      digest('ch1', {
        chapterSummary: '长摘要'.repeat(80),
        readerGoals: ['想用方法解决工作一'],
        openConfusions: ['困惑一还没想通'],
        masteredTakeaways: ['收获一'],
        ifThenTriggers: ['如果场景一就行动一'],
      }),
      digest('ch2', {
        chapterSummary: '长摘要'.repeat(80),
        readerGoals: ['想用方法解决生活二'],
        openConfusions: ['困惑二还没想通'],
        masteredTakeaways: ['收获二'],
        ifThenTriggers: ['如果场景二就行动二'],
      }),
      digest('ch3', {
        chapterSummary: '长摘要'.repeat(80),
        readerGoals: ['想用方法解决学习三'],
        openConfusions: ['困惑三还没想通'],
        masteredTakeaways: ['收获三'],
        ifThenTriggers: ['如果场景三就行动三'],
      }),
      digest('ch4', {
        chapterSummary: '最新章的摘要内容',
        readerGoals: ['最新目标四'],
        openConfusions: ['最新困惑四'],
        masteredTakeaways: ['最新收获四'],
        ifThenTriggers: ['如果场景四就行动四'],
      }),
    ];
    const bounded = boundMilestoneDigests(digests, MILESTONE_TOTAL_CHAR_BUDGET);
    const serialized = JSON.stringify(bounded);
    expect(serialized.length).toBeLessThanOrEqual(MILESTONE_TOTAL_CHAR_BUDGET);
    expect(bounded.some((item) => item.chapterId === 'ch4')).toBe(true);
    expect(serialized).toContain('最新章的摘要内容');
    for (const goal of [
      '想用方法解决工作一',
      '想用方法解决生活二',
      '想用方法解决学习三',
      '最新目标四',
    ])
      expect(serialized).toContain(goal);
    for (const confusion of [
      '困惑一还没想通',
      '困惑二还没想通',
      '困惑三还没想通',
      '最新困惑四',
    ])
      expect(serialized).toContain(confusion);
    // Older chapters drop non-essential detail before the newest one does.
    const oldest = bounded.find((item) => item.chapterId === 'ch1');
    expect(oldest).toBeDefined();
    expect(oldest!.masteredTakeaways).toEqual([]);
    expect(oldest!.ifThenTriggers).toEqual([]);
  });

  it('hard-bounds realistic 12/20/40-chapter threads without fragmenting goals or confusions', () => {
    for (const count of [12, 20, 40]) {
      const digests = Array.from({ length: count }, (_, index) =>
        digest(`ch${index + 1}`, {
          chapterSummary: `第 ${index + 1} 章梳理了缓存一致性与主动回忆之间的张力，并落到一个可执行的小结。`,
          readerGoals: [
            `想把第 ${index + 1} 章的要点用到自己的工作复盘里，避免只停留在划线收藏`,
            `希望第 ${index + 1} 章的方法真正迁移到日常学习与项目排查中`,
          ],
          openConfusions: [
            `第 ${index + 1} 章里并发回填的边界条件还没完全想通`,
          ],
          masteredTakeaways: [
            `第 ${index + 1} 章核心收获：先更新数据库再删除缓存`,
          ],
          ifThenTriggers: [
            `如果第 ${index + 1} 章遇到缓存不一致，我就先检查写库顺序`,
          ],
        }),
      );
      const bounded = boundMilestoneDigests(
        digests,
        MILESTONE_TOTAL_CHAR_BUDGET,
      );
      const serialized = JSON.stringify(bounded);
      expect(serialized.length).toBeLessThanOrEqual(
        MILESTONE_TOTAL_CHAR_BUDGET,
      );
      const newest = bounded.at(-1)!;
      expect(newest.chapterId).toBe(`ch${count}`);
      expect(newest.chapterSummary).toBe(digests.at(-1)!.chapterSummary);
      const newestDigest = digests.at(-1)!;
      expect(
        newest.readerGoals.slice(0, newestDigest.readerGoals.length),
      ).toEqual(newestDigest.readerGoals);
      expect(
        newest.openConfusions.slice(0, newestDigest.openConfusions.length),
      ).toEqual(newestDigest.openConfusions);
      const originalItems = new Set(
        digests.flatMap((item) => [
          ...item.readerGoals,
          ...item.openConfusions,
        ]),
      );
      for (const item of bounded) {
        for (const value of [...item.readerGoals, ...item.openConfusions]) {
          expect(originalItems.has(value)).toBe(true);
        }
      }
    }
  });

  it('preserves all readerGoals and openConfusions across six chapters within budget', () => {
    const digests = Array.from({ length: 6 }, (_, index) =>
      digest(`ch${index + 1}`, {
        chapterSummary: `本章摘要${index + 1}`.repeat(20),
        readerGoals: [`目标甲${index + 1}`, `目标乙${index + 1}`],
        openConfusions: [`困惑甲${index + 1}`, `困惑乙${index + 1}`],
      }),
    );
    const bounded = boundMilestoneDigests(digests, MILESTONE_TOTAL_CHAR_BUDGET);
    const serialized = JSON.stringify(bounded);
    expect(serialized.length).toBeLessThanOrEqual(MILESTONE_TOTAL_CHAR_BUDGET);
    expect(bounded.at(-1)?.chapterId).toBe('ch6');
    for (let index = 1; index <= 6; index++) {
      expect(serialized).toContain(`目标甲${index}`);
      expect(serialized).toContain(`目标乙${index}`);
      expect(serialized).toContain(`困惑甲${index}`);
      expect(serialized).toContain(`困惑乙${index}`);
    }
  });

  it('drops whole older digests when needed and carries their goals/confusions into the newest digest', () => {
    const digests = [
      digest('ch1', {
        chapterSummary: '摘要'.repeat(120),
        readerGoals: ['旧目标甲'],
        openConfusions: ['旧困惑甲'],
        masteredTakeaways: ['旧收获甲'],
        ifThenTriggers: ['旧触发甲'],
      }),
      digest('ch2', {
        chapterSummary: '摘要'.repeat(120),
        readerGoals: ['旧目标乙'],
        openConfusions: ['旧困惑乙'],
      }),
      digest('ch3', {
        chapterSummary: '最新摘要'.repeat(30),
        readerGoals: ['新目标'],
        openConfusions: ['新困惑'],
      }),
    ];
    const budget = 520;
    const bounded = boundMilestoneDigests(digests, budget);
    const serialized = JSON.stringify(bounded);
    expect(serialized.length).toBeLessThanOrEqual(budget);
    expect(bounded.at(-1)?.chapterId).toBe('ch3');
    expect(serialized).toContain('旧目标甲');
    expect(serialized).toContain('旧目标乙');
    expect(serialized).toContain('旧困惑甲');
    expect(serialized).toContain('旧困惑乙');
    expect(serialized).toContain('新目标');
    expect(serialized).toContain('新困惑');
  });
});

describe('bounded sliding window and unit source text', () => {
  it('limits to the current chapter, caps message count, and enforces the character budget', () => {
    const messages: CompanionWindowMessage[] = [];
    for (let index = 0; index < 6; index++)
      messages.push({
        role: index % 2 === 0 ? 'user' : 'assistant',
        kind: index % 2 === 0 ? 'coach_turn' : 'prediction',
        content: `旧章消息${index}`,
        chapterId: 'ch1',
      });
    for (let index = 0; index < 14; index++)
      messages.push({
        role: index % 2 === 0 ? 'user' : 'assistant',
        kind: index % 2 === 0 ? 'coach_turn' : 'debrief',
        content: `当前章消息${index}-${'内容'.repeat(120)}`,
        chapterId: 'ch2',
      });
    const window = buildSlidingWindow(messages, 'ch2', {
      maxMessages: 6,
      charBudget: 900,
      perMessageCap: 200,
    });
    expect(window.length).toBeGreaterThan(0);
    expect(window.length).toBeLessThanOrEqual(6);
    expect(JSON.stringify(window).length).toBeLessThanOrEqual(900);
    expect(window.every((item) => !item.content.includes('旧章消息'))).toBe(
      true,
    );
    expect(window.at(-1)?.content).toContain('当前章消息13');
    expect(window.every((item) => item.content.length <= 200)).toBe(true);
  });

  it('truncates overly long unit source text by code points', () => {
    const text = '原文'.repeat(3000);
    const bounded = boundUnitSourceText(text, 120);
    expect(Array.from(bounded)).toHaveLength(120);
    expect(bounded).toBe('原文'.repeat(60));
    expect(boundUnitSourceText('短文本')).toBe('短文本');
  });
});

describe('deterministic milestone fallback', () => {
  it('builds a compact milestone from real chapter claims, reading goal and reader triggers', () => {
    const fallback = buildDeterministicMilestoneDigest({
      chapterId: 'ch1',
      chapterTitle: '第一章 缓存一致性',
      completedAt: '2026-12-29T12:00:00.000Z',
      claims: ['先更新数据库再删除缓存', '延迟双删兜底'],
      readingGoal: '把主动回忆用到日常学习',
      readerMessages: [
        '我一开始以为先删缓存就没事了',
        '如果遇到并发旧值，我就先检查写库顺序',
        '若下次要做缓存方案，我就先写清失效时序',
      ],
    });
    expect(fallback).toMatchObject({
      chapterId: 'ch1',
      chapterTitle: '第一章 缓存一致性',
      completedAt: '2026-12-29T12:00:00.000Z',
    });
    expect(fallback.chapterSummary).toContain('第一章 缓存一致性');
    expect(fallback.chapterSummary).toContain('先更新数据库再删除缓存');
    expect(fallback.readerGoals).toEqual(['把主动回忆用到日常学习']);
    expect(fallback.masteredTakeaways).toEqual([
      '先更新数据库再删除缓存',
      '延迟双删兜底',
    ]);
    expect(fallback.ifThenTriggers).toEqual([
      '如果遇到并发旧值，我就先检查写库顺序',
      '若下次要做缓存方案，我就先写清失效时序',
    ]);
    expect(fallback.openConfusions).toEqual([]);
  });
});
