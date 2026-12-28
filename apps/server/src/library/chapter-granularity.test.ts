import { describe, expect, it } from 'vitest';
import {
  foldChapterAnchors,
  isFragmentedUnhierarchicalOutline,
  mergeFragmentedFlatChapters,
  type RawChapterAnchor,
} from './chapter-granularity.ts';

function makePowerOfNowHierarchicalAnchors(): RawChapterAnchor[] {
  // 10 chapters across 200 pages, each chapter ~18-20 pages with 6-7 fine subsections (2-3 pages each)
  const anchors: RawChapterAnchor[] = [
    { title: '封面', level: 1, startPhysicalPage: 1, order: 0 },
    { title: '前言', level: 1, startPhysicalPage: 3, order: 1 },
  ];
  let order = 2;
  const cnNumbers = [
    '一',
    '二',
    '三',
    '四',
    '五',
    '六',
    '七',
    '八',
    '九',
    '十',
  ];
  for (let ch = 0; ch < 10; ch += 1) {
    const chStart = 11 + ch * 18;
    anchors.push({
      title: `第${cnNumbers[ch]}章 主题${ch + 1}`,
      level: 1,
      startPhysicalPage: chStart,
      order: order++,
    });
    for (let sub = 0; sub < 6; sub += 1) {
      anchors.push({
        title: `小节 ${ch + 1}.${sub + 1}`,
        level: 2,
        startPhysicalPage: chStart + sub * 3,
        order: order++,
      });
    }
  }
  anchors.push({ title: '后记', level: 1, startPhysicalPage: 191, order });
  return anchors;
}

describe('foldChapterAnchors', () => {
  it('folds fine subsections under chapters in auto mode (Power of Now style)', () => {
    const anchors = makePowerOfNowHierarchicalAnchors();
    const folded = foldChapterAnchors(anchors, 200, 'auto');

    expect(folded.map((a) => [a.title, a.level, a.startPhysicalPage])).toEqual([
      ['封面', 1, 1],
      ['前言', 1, 3],
      ['第一章 主题1', 1, 11],
      ['第二章 主题2', 1, 29],
      ['第三章 主题3', 1, 47],
      ['第四章 主题4', 1, 65],
      ['第五章 主题5', 1, 83],
      ['第六章 主题6', 1, 101],
      ['第七章 主题7', 1, 119],
      ['第八章 主题8', 1, 137],
      ['第九章 主题9', 1, 155],
      ['第十章 主题10', 1, 173],
      ['后记', 1, 191],
    ]);
  });

  it('preserves Part -> Chapter containers in auto mode (Sapiens style)', () => {
    const anchors: RawChapterAnchor[] = [
      { title: '第一部分 认知革命', level: 1, startPhysicalPage: 4, order: 0 },
      { title: '第1章 人类', level: 2, startPhysicalPage: 5, order: 1 },
      { title: '第2章 知善恶树', level: 2, startPhysicalPage: 20, order: 2 },
      { title: '第二部分 农业革命', level: 1, startPhysicalPage: 40, order: 3 },
      {
        title: '第3章 史上最大骗局',
        level: 2,
        startPhysicalPage: 41,
        order: 4,
      },
      { title: '第4章 记忆过载', level: 2, startPhysicalPage: 60, order: 5 },
    ];

    const folded = foldChapterAnchors(anchors, 80, 'auto');
    expect(folded.map((a) => [a.title, a.level])).toEqual([
      ['第一部分 认知革命', 1],
      ['第1章 人类', 2],
      ['第2章 知善恶树', 2],
      ['第二部分 农业革命', 1],
      ['第3章 史上最大骗局', 2],
      ['第4章 记忆过载', 2],
    ]);
  });

  it('protects non-standard containers whose direct children are explicit chapters', () => {
    const anchors: RawChapterAnchor[] = [
      { title: '认知基础', level: 1, startPhysicalPage: 1, order: 0 },
      { title: '第一章 注意力', level: 2, startPhysicalPage: 2, order: 1 },
      { title: '第二章 记忆', level: 2, startPhysicalPage: 12, order: 2 },
      { title: '实践应用', level: 1, startPhysicalPage: 22, order: 3 },
      { title: '第三章 迁移', level: 2, startPhysicalPage: 23, order: 4 },
    ];

    const folded = foldChapterAnchors(anchors, 35, 'auto');
    expect(folded.map((a) => [a.title, a.level])).toEqual([
      ['认知基础', 1],
      ['第一章 注意力', 2],
      ['第二章 记忆', 2],
      ['实践应用', 1],
      ['第三章 迁移', 2],
    ]);
  });

  it('preserves Part -> Chapter and folds only level-3 subsections in 3-level trees', () => {
    const anchors: RawChapterAnchor[] = [
      { title: '第一部分 基础', level: 1, startPhysicalPage: 1, order: 0 },
      { title: '第一章 认知', level: 2, startPhysicalPage: 2, order: 1 },
      { title: '注意力的边界', level: 3, startPhysicalPage: 2, order: 2 },
      { title: '工作记忆容量', level: 3, startPhysicalPage: 5, order: 3 },
      { title: '第二章 实践', level: 2, startPhysicalPage: 12, order: 4 },
      { title: '刻意练习', level: 3, startPhysicalPage: 12, order: 5 },
      { title: '反馈循环', level: 3, startPhysicalPage: 16, order: 6 },
      { title: '第二部分 进阶', level: 1, startPhysicalPage: 25, order: 7 },
      { title: '第三章 迁移', level: 2, startPhysicalPage: 26, order: 8 },
      { title: '类比思维', level: 3, startPhysicalPage: 26, order: 9 },
      { title: '参考文献', level: 1, startPhysicalPage: 40, order: 10 },
    ];

    const folded = foldChapterAnchors(anchors, 50, 'auto');
    expect(folded.map((a) => [a.title, a.level])).toEqual([
      ['第一部分 基础', 1],
      ['第一章 认知', 2],
      ['第二章 实践', 2],
      ['第二部分 进阶', 1],
      ['第三章 迁移', 2],
      ['参考文献', 1],
    ]);
  });

  it('keeps substantial sections inside giant textbook chapters (> 45p, mean >= 8p, median > 5p) and folds borderline cases', () => {
    // 60p chapter with 6 sections of 10p each -> KEEP
    const giantTextbook: RawChapterAnchor[] = [
      {
        title: 'Chapter 1 Foundations',
        level: 1,
        startPhysicalPage: 1,
        order: 0,
      },
      { title: '1.1 Vectors', level: 2, startPhysicalPage: 1, order: 1 },
      { title: '1.2 Matrices', level: 2, startPhysicalPage: 11, order: 2 },
      { title: '1.3 Eigenvalues', level: 2, startPhysicalPage: 21, order: 3 },
      { title: '1.4 Norms', level: 2, startPhysicalPage: 31, order: 4 },
      { title: '1.5 SVD', level: 2, startPhysicalPage: 41, order: 5 },
      { title: '1.6 Projections', level: 2, startPhysicalPage: 51, order: 6 },
    ];
    expect(foldChapterAnchors(giantTextbook, 60, 'auto')).toHaveLength(7);

    // Same 60p chapter with 10 sections of 6p each (mean < 8) -> FOLD
    const mediumSubs: RawChapterAnchor[] = [
      { title: 'Chapter 1 Medium', level: 1, startPhysicalPage: 1, order: 0 },
      ...Array.from({ length: 10 }, (_, idx) => ({
        title: `1.${idx + 1} Sub`,
        level: 2,
        startPhysicalPage: 1 + idx * 6,
        order: idx + 1,
      })),
    ];
    expect(
      foldChapterAnchors(mediumSubs, 60, 'auto').map((a) => a.title),
    ).toEqual(['Chapter 1 Medium']);

    // 60p chapter skewed: six 2p subsections + one 48p trailing section (mean 8.57, median 2 <= 5) -> FOLD
    const skewedSubs: RawChapterAnchor[] = [
      { title: 'Chapter 1 Skewed', level: 1, startPhysicalPage: 1, order: 0 },
      { title: '1.1 Tiny', level: 2, startPhysicalPage: 1, order: 1 },
      { title: '1.2 Tiny', level: 2, startPhysicalPage: 3, order: 2 },
      { title: '1.3 Tiny', level: 2, startPhysicalPage: 5, order: 3 },
      { title: '1.4 Tiny', level: 2, startPhysicalPage: 7, order: 4 },
      { title: '1.5 Tiny', level: 2, startPhysicalPage: 9, order: 5 },
      { title: '1.6 Tiny', level: 2, startPhysicalPage: 11, order: 6 },
      { title: '1.7 Long', level: 2, startPhysicalPage: 13, order: 7 },
    ];
    expect(
      foldChapterAnchors(skewedSubs, 60, 'auto').map((a) => a.title),
    ).toEqual(['Chapter 1 Skewed']);

    // Exactly 45p chapter with five 9p sections (span <= 45) -> FOLD
    const boundary45: RawChapterAnchor[] = [
      { title: 'Chapter 1 Exact 45', level: 1, startPhysicalPage: 1, order: 0 },
      ...Array.from({ length: 5 }, (_, idx) => ({
        title: `1.${idx + 1} Section`,
        level: 2,
        startPhysicalPage: 1 + idx * 9,
        order: idx + 1,
      })),
    ];
    expect(
      foldChapterAnchors(boundary45, 45, 'auto').map((a) => a.title),
    ).toEqual(['Chapter 1 Exact 45']);

    // Giant textbook with level-3 fine subsections under kept level-2 sections -> recurse and fold level 3 only
    const threeLevelGiant: RawChapterAnchor[] = [
      { title: 'Chapter 1 Calculus', level: 1, startPhysicalPage: 1, order: 0 },
      { title: '1.1 Limits', level: 2, startPhysicalPage: 1, order: 1 },
      {
        title: '1.1.1 Epsilon-Delta',
        level: 3,
        startPhysicalPage: 1,
        order: 2,
      },
      {
        title: '1.1.2 One-sided Limits',
        level: 3,
        startPhysicalPage: 5,
        order: 3,
      },
      { title: '1.2 Derivatives', level: 2, startPhysicalPage: 16, order: 4 },
      { title: '1.3 Integrals', level: 2, startPhysicalPage: 31, order: 5 },
      { title: '1.4 Series', level: 2, startPhysicalPage: 46, order: 6 },
    ];
    expect(
      foldChapterAnchors(threeLevelGiant, 60, 'auto').map((a) => [
        a.title,
        a.level,
      ]),
    ).toEqual([
      ['Chapter 1 Calculus', 1],
      ['1.1 Limits', 2],
      ['1.2 Derivatives', 2],
      ['1.3 Integrals', 2],
      ['1.4 Series', 2],
    ]);
  });

  it('supports manual level1 and level2 granularity modes', () => {
    const anchors: RawChapterAnchor[] = [
      { title: 'Part 1', level: 1, startPhysicalPage: 1, order: 0 },
      { title: 'Chapter 1', level: 2, startPhysicalPage: 2, order: 1 },
      { title: 'Sub 1.1', level: 3, startPhysicalPage: 2, order: 2 },
      { title: 'Sub 1.2', level: 3, startPhysicalPage: 5, order: 3 },
      { title: 'Part 2', level: 1, startPhysicalPage: 20, order: 4 },
      { title: 'Chapter 2', level: 2, startPhysicalPage: 21, order: 5 },
    ];

    expect(
      foldChapterAnchors(anchors, 40, 'level1').map((a) => a.title),
    ).toEqual(['Part 1', 'Part 2']);
    expect(
      foldChapterAnchors(anchors, 40, 'level2').map((a) => a.title),
    ).toEqual(['Part 1', 'Chapter 1', 'Part 2', 'Chapter 2']);

    const powerOfNow = makePowerOfNowHierarchicalAnchors();
    expect(foldChapterAnchors(powerOfNow, 200, 'level1')).toHaveLength(13);
    expect(foldChapterAnchors(powerOfNow, 200, 'level2')).toHaveLength(73);
  });
});

describe('fragmented unhierarchical outline detection and fallback', () => {
  it('flags dense unhierarchical flat outlines (>= 30 entries and avg span < 3 pages) and leaves structured outlines untouched', () => {
    const denseFlat = Array.from({ length: 40 }, (_, i) => ({
      chapterIndex: i,
      title: `Topic Note ${i + 1}`,
      level: 1,
      startPhysicalPage: i * 2 + 1,
      endPhysicalPage: i * 2 + 2,
      startPrintedPage: String(i * 2 + 1),
      endPrintedPage: String(i * 2 + 2),
      source: 'outline' as const,
      confidence: 0.95,
    }));
    expect(isFragmentedUnhierarchicalOutline(denseFlat, 80)).toBe(true);

    // Explicit chapters even if short should NOT be treated as unhierarchical
    const explicitChapters = denseFlat.map((c, i) => ({
      ...c,
      title: `第${i + 1}章 短章`,
    }));
    expect(isFragmentedUnhierarchicalOutline(explicitChapters, 80)).toBe(false);

    // Multi-level outlines should NOT be treated as unhierarchical
    const hierarchical = denseFlat.map((c, i) => ({
      ...c,
      level: i % 4 === 0 ? 1 : 2,
    }));
    expect(isFragmentedUnhierarchicalOutline(hierarchical, 80)).toBe(false);

    // Normal length (< 30) should NOT trigger
    expect(isFragmentedUnhierarchicalOutline(denseFlat.slice(0, 20), 40)).toBe(
      false,
    );

    // Local granularity fallback merges tiny flat bookmarks into readable ~12-15p chunks
    const merged = mergeFragmentedFlatChapters(denseFlat, 80);
    expect(merged.length).toBeGreaterThanOrEqual(5);
    expect(merged.length).toBeLessThanOrEqual(10);
    expect(merged[0]!.startPhysicalPage).toBe(1);
    expect(merged.at(-1)!.endPhysicalPage).toBe(80);
    expect(merged[0]!.title).toBe('Topic Note 1');
    for (let i = 1; i < merged.length; i += 1) {
      expect(merged[i]!.startPhysicalPage).toBe(
        merged[i - 1]!.endPhysicalPage + 1,
      );
      expect(merged[i]!.chapterIndex).toBe(i);
    }
  });
});
