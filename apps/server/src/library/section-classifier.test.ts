import { describe, expect, it } from 'vitest';
import {
  classifyChaptersByRules,
  classifyPageFeature,
  classifySectionKind,
  computeChapterPrepRanges,
} from './section-classifier.ts';

function chapter(
  chapterIndex: number,
  level: number,
  startPhysicalPage: number,
  endPhysicalPage: number,
  source: 'outline' | 'heuristic' | 'fallback' = 'outline',
) {
  return {
    chapterIndex,
    level,
    startPhysicalPage,
    endPhysicalPage,
    source,
  };
}

function page(physicalPage: number, canonicalText: string) {
  return { physicalPage, canonicalText };
}

describe('section classifier rules', () => {
  it.each([
    ['前言', 'content'],
    ['序', 'content'],
    ['序言', 'content'],
    ['引言', 'content'],
    ['后记', 'content'],
    ['Preface', 'content'],
    ['Foreword', 'content'],
    ['Introduction', 'content'],
    ['Epilogue', 'content'],
    ['Afterword', 'content'],
    ['推荐序', 'front_matter'],
    ['译者序', 'front_matter'],
    ['出版说明', 'front_matter'],
    ['内容简介', 'front_matter'],
    ['版权', 'front_matter'],
    ['封面', 'front_matter'],
    ['书名', 'front_matter'],
    ["Translator's Preface", 'front_matter'],
    ["Publisher's Note", 'front_matter'],
    ['About the Book', 'front_matter'],
    ['Copyright', 'front_matter'],
    ['Cover', 'front_matter'],
    ['Title Page', 'front_matter'],
    ['致谢', 'back_matter'],
    ['年表', 'back_matter'],
    ['参考文献', 'back_matter'],
    ['参考数据', 'back_matter'],
    ['尾注', 'back_matter'],
    ['注释', 'back_matter'],
    ['索引', 'back_matter'],
    ['Acknowledgments', 'back_matter'],
    ['Chronology', 'back_matter'],
    ['References', 'back_matter'],
    ['Endnotes', 'back_matter'],
    ['Index', 'back_matter'],
    ['目录', 'toc'],
    ['Contents', 'toc'],
    ['Table of Contents', 'toc'],
  ])('classifies title %s as %s', (title, kind) => {
    expect(classifySectionKind({ title })).toMatchObject({ kind });
    expect(classifySectionKind({ title }).confidence).toBeGreaterThan(0.5);
  });

  it('defaults unlisted titles to content with lower confidence', () => {
    expect(classifySectionKind({ title: '第一部分 认知革命' })).toEqual({
      kind: 'content',
      confidence: 0.5,
    });
    expect(classifySectionKind({ title: 'Chapter 3 Memory' })).toEqual({
      kind: 'content',
      confidence: 0.5,
    });
  });

  it.each([
    ['第三章 参考文献', 'back_matter'],
    ['第 5 章 致谢', 'back_matter'],
    ['附录 A 索引', 'back_matter'],
    ['5. 注释', 'back_matter'],
    ['Part IV References', 'back_matter'],
    ['Appendix B: Chronology', 'back_matter'],
    ['二、译者序', 'front_matter'],
    ['Chapter 12 Notes', 'back_matter'],
    ['推荐序言', 'front_matter'],
    ['版权页', 'front_matter'],
    ['书名页', 'front_matter'],
    ['注释表', 'back_matter'],
    ['Indexes', 'back_matter'],
    ['Index of Names', 'back_matter'],
    ['参考文献（第 1–3 章）', 'back_matter'],
    ['References: Selected Works', 'back_matter'],
    ['Notes 1', 'back_matter'],
  ])('classifies prefixed or delimited aux title %s as %s', (title, kind) => {
    expect(classifySectionKind({ title })).toMatchObject({ kind });
    expect(classifySectionKind({ title }).confidence).toBeGreaterThan(0.5);
  });

  it.each([
    '如何阅读参考文献',
    '参考文献在正文中的引用方式',
    '索引结构的设计',
    '注释与参考文献的区别',
    '致谢与反思',
    '前言写作方法',
    'Indexing Algorithms',
    'References to the Author',
    'Notes on Chapter 3',
    'Appendix On References',
    '一般参考文献',
    'Chapter 3: The References',
    'A Guide to References',
  ])('keeps ambiguous or prose title %s as content', (title) => {
    expect(classifySectionKind({ title })).toEqual({
      kind: 'content',
      confidence: 0.5,
    });
  });

  it('uses short-page publication features when the title is not decisive', () => {
    const copyrightText =
      'ISBN 978-7-5426-1234-5\n图书在版编目（CIP）数据\n开本：787×1092 1/16\n印次：2021年3月第3次印刷\n定价：68.00元\n© 2020 作者';
    expect(classifyPageFeature(copyrightText)).toBe('copyright');
    expect(
      classifySectionKind({
        title: 'Page 4',
        pageTexts: [copyrightText],
      }),
    ).toEqual({ kind: 'front_matter', confidence: 0.8 });
    expect(
      classifySectionKind({
        title: 'Page 3',
        pageTexts: [
          '目录\n第一章 认知革命 ........ 1\n第二章 农业革命 ........ 25',
        ],
      }),
    ).toEqual({ kind: 'toc', confidence: 0.8 });
  });

  it('does not treat a long content page that mentions publication details as copyright', () => {
    const text = '定价策略与印刷成本之间的关系是本章讨论的核心问题。'.repeat(
      30,
    );
    expect(classifyPageFeature(text)).toBeNull();
    expect(
      classifySectionKind({ title: 'Chapter 4', pageTexts: [text] }),
    ).toEqual({
      kind: 'content',
      confidence: 0.5,
    });
  });

  it('detects copyright pages by each listed feature and English rights notices', () => {
    for (const line of [
      'ISBN 978-0-123456-78-9',
      'CIP 核字（2020）第12345号',
      '定价：45.00元',
      '开本：880mm×1230mm',
      '印次：第2次印刷',
      '© 2019 Example Press',
      'All rights reserved.',
    ]) {
      expect(classifyPageFeature(line)).toBe('copyright');
    }
  });

  it('detects table of contents pages by an English heading or repeated dot leaders', () => {
    expect(
      classifyPageFeature('Contents\n1. Memory ...... 3\n2. Review ...... 17'),
    ).toBe('toc');
    expect(
      classifyPageFeature(
        'Chapter One Memory .... 1\nChapter Two Review .... 19\nChapter Three Forgetting .... 41',
      ),
    ).toBe('toc');
  });
});

describe('chapter own-page ranges', () => {
  it('gives a parent only the pages before its first child and leaves leaves unchanged', () => {
    const chapters = [
      chapter(0, 1, 4, 9, 'outline'),
      chapter(1, 2, 6, 7, 'outline'),
      chapter(2, 2, 8, 9, 'outline'),
      chapter(3, 1, 10, 11, 'outline'),
    ];
    const ranges = computeChapterPrepRanges(chapters, []);
    expect(ranges.get(0)).toEqual({
      prepStartPhysicalPage: 4,
      prepEndPhysicalPage: 5,
    });
    expect(ranges.get(1)).toEqual({
      prepStartPhysicalPage: 6,
      prepEndPhysicalPage: 7,
    });
    expect(ranges.get(2)).toEqual({
      prepStartPhysicalPage: 8,
      prepEndPhysicalPage: 9,
    });
    expect(ranges.get(3)).toEqual({
      prepStartPhysicalPage: 10,
      prepEndPhysicalPage: 11,
    });
  });

  it('marks a parent with no own pages as having a null range', () => {
    const chapters = [
      chapter(0, 1, 4, 9, 'outline'),
      chapter(1, 2, 4, 6, 'outline'),
      chapter(2, 2, 7, 9, 'outline'),
    ];
    const ranges = computeChapterPrepRanges(chapters, []);
    expect(ranges.get(0)).toEqual({
      prepStartPhysicalPage: null,
      prepEndPhysicalPage: null,
    });
    expect(ranges.get(1)).toEqual({
      prepStartPhysicalPage: 4,
      prepEndPhysicalPage: 6,
    });
  });

  it('trims copyright and table-of-contents pages from fallback chunk ranges', () => {
    const chapters = [chapter(0, 1, 1, 6, 'fallback')];
    const pages = [
      page(1, '封面'),
      page(2, 'ISBN 978-0-123456-78-9\n定价：68.00元'),
      page(3, '目录\n第一章 .... 1\n第二章 .... 9'),
      page(4, 'Active recall strengthens memory.'),
      page(5, 'Spaced reviews reduce forgetting.'),
      page(6, '© 2020 Example Press'),
    ];
    expect(computeChapterPrepRanges(chapters, pages).get(0)).toEqual({
      prepStartPhysicalPage: 1,
      prepEndPhysicalPage: 5,
    });
  });

  it('keeps interior excluded pages inside the recorded range for input filtering', () => {
    const chapters = [chapter(0, 1, 1, 5, 'fallback')];
    const pages = [
      page(1, 'Active recall strengthens memory.'),
      page(2, 'ISBN 978-0-123456-78-9'),
      page(3, '目录\nChapter 1 .... 1'),
      page(4, 'Spaced reviews reduce forgetting.'),
      page(5, 'Feedback corrects errors.'),
    ];
    expect(computeChapterPrepRanges(chapters, pages).get(0)).toEqual({
      prepStartPhysicalPage: 1,
      prepEndPhysicalPage: 5,
    });
  });

  it('produces a null range when every page of a fallback chunk is excluded', () => {
    const chapters = [chapter(0, 1, 1, 2, 'fallback')];
    const pages = [
      page(1, 'ISBN 978-0-123456-78-9\n定价：68.00元'),
      page(2, '目录\n第一章 .... 1\n第二章 .... 9'),
    ];
    expect(computeChapterPrepRanges(chapters, pages).get(0)).toEqual({
      prepStartPhysicalPage: null,
      prepEndPhysicalPage: null,
    });
  });

  it('does not drop publication pages from outline chapters', () => {
    const chapters = [chapter(0, 1, 1, 2, 'outline')];
    const pages = [
      page(1, 'ISBN 978-0-123456-78-9\n定价：68.00元'),
      page(2, 'Body text.'),
    ];
    expect(computeChapterPrepRanges(chapters, pages).get(0)).toEqual({
      prepStartPhysicalPage: 1,
      prepEndPhysicalPage: 2,
    });
  });
});

describe('part-divider heuristic fallback', () => {
  it('classifies a 1-page parent part divider with only title and short caption as front_matter', () => {
    const chapters = [
      { ...chapter(0, 1, 4, 10, 'outline'), title: '第一部分 认知革命' },
      { ...chapter(1, 2, 5, 7, 'outline'), title: '第一章 人类' },
      { ...chapter(2, 2, 8, 10, 'outline'), title: '第二章 知善恶树' },
    ];
    const pages = [
      page(4, '第一部分\n认知革命\n图1 约3万年前，在法国洞穴墙上留下的手印。'),
      page(5, '第一章正文开始。'.repeat(30)),
      page(8, '第二章正文开始。'.repeat(30)),
    ];
    const classified = classifyChaptersByRules(chapters, pages);
    expect(classified.get(0)).toMatchObject({
      sectionKind: 'front_matter',
      kindSource: 'rule',
      prepStartPhysicalPage: 4,
      prepEndPhysicalPage: 4,
    });
    expect(classified.get(0)!.kindConfidence).toBeGreaterThan(0.5);
    expect(classified.get(1)).toMatchObject({ sectionKind: 'content' });
    expect(classified.get(2)).toMatchObject({ sectionKind: 'content' });
  });

  it('classifies a 1-page blank/image-only or 2-page low-text parent divider as front_matter', () => {
    const chapters = [
      { ...chapter(0, 1, 1, 4, 'outline'), title: 'Part I Origins' },
      { ...chapter(1, 2, 2, 4, 'outline'), title: 'Chapter 1' },
      { ...chapter(2, 1, 5, 10, 'outline'), title: 'Part II Agriculture' },
      { ...chapter(3, 2, 7, 10, 'outline'), title: 'Chapter 2' },
    ];
    const pages = [
      page(1, ''),
      page(2, 'Substantive chapter one body prose. '.repeat(20)),
      page(5, 'PART TWO\nThe Agricultural Revolution'),
      page(6, 'Illustration: Early wheat fields in the Fertile Crescent.'),
      page(7, 'Substantive chapter two body prose. '.repeat(20)),
    ];
    const classified = classifyChaptersByRules(chapters, pages);
    expect(classified.get(0)?.sectionKind).toBe('front_matter');
    expect(classified.get(2)?.sectionKind).toBe('front_matter');
    expect(classified.get(1)?.sectionKind).toBe('content');
    expect(classified.get(3)?.sectionKind).toBe('content');
  });

  it('keeps a parent chapter with substantive introductory prose on its own pages as content', () => {
    const intro =
      '在进入认知革命的具体章节之前，我们需要先理解人类在七万年前为何突然展现出全新的群体协作与想象能力。'.repeat(
        6,
      );
    const chapters = [
      { ...chapter(0, 1, 4, 10, 'outline'), title: '第一部分 认知革命' },
      { ...chapter(1, 2, 5, 10, 'outline'), title: '第一章 人类' },
    ];
    const pages = [
      page(4, `第一部分 认知革命\n${intro}`),
      page(5, '第一章正文。'.repeat(30)),
    ];
    const classified = classifyChaptersByRules(chapters, pages);
    expect(classified.get(0)).toMatchObject({
      sectionKind: 'content',
      kindSource: 'rule',
      prepStartPhysicalPage: 4,
      prepEndPhysicalPage: 4,
    });
  });

  it('does not apply the part-divider heuristic to leaf chapters, 3+ own-page parents, 0-own-page parents, or explicit intro titles', () => {
    const chapters = [
      { ...chapter(0, 1, 1, 1, 'outline'), title: '短章' },
      { ...chapter(1, 1, 2, 7, 'outline'), title: '第一部分' },
      { ...chapter(2, 2, 5, 7, 'outline'), title: '子章' },
      { ...chapter(3, 1, 8, 10, 'outline'), title: '第二部分' },
      { ...chapter(4, 2, 8, 10, 'outline'), title: '同页子章' },
      { ...chapter(5, 1, 11, 14, 'outline'), title: '导论' },
      { ...chapter(6, 2, 12, 14, 'outline'), title: '第一节' },
    ];
    const pages = [
      page(1, '只有一句话的短章。'),
      page(2, '第一部分'),
      page(3, ''),
      page(4, '配图'),
      page(5, '子章正文。'.repeat(30)),
      page(8, '同页子章正文。'.repeat(30)),
      page(11, '简短导论。'),
      page(12, '第一节正文。'.repeat(30)),
    ];
    const classified = classifyChaptersByRules(chapters, pages);
    expect(classified.get(0)?.sectionKind).toBe('content');
    expect(classified.get(1)?.sectionKind).toBe('content');
    expect(classified.get(3)?.sectionKind).toBe('content');
    expect(classified.get(5)?.sectionKind).toBe('content');
  });
});
