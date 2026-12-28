import type { PdfParagraph } from '@qiandu/shared';
import { describe, expect, it } from 'vitest';
import { buildValidPdfFixture } from '../../test/pdf-fixture.ts';
import {
  buildDetectedChapters,
  detectBookChaptersDetailed,
  detectTextChapters,
  detectTocPages,
  inferFlatOutlineLevels,
  type ChapterPageInput,
  type RawChapterAnchor,
} from './chapter-detector.ts';
import { openPdfDocument } from './pdf-parser.ts';

function makeParagraph(
  index: number,
  text: string,
  fontSize = 12,
): PdfParagraph {
  return {
    index,
    text,
    startOffset: 0,
    endOffset: text.length,
    yTop: 700 - index * 30,
    yBottom: 685 - index * 30,
    fontSize,
    lineCount: 1,
  };
}

function makePage(
  physicalPage: number,
  paragraphs: readonly (string | { text: string; fontSize?: number })[],
): ChapterPageInput {
  const built = paragraphs.map((entry, idx) =>
    typeof entry === 'string'
      ? makeParagraph(idx, entry)
      : makeParagraph(idx, entry.text, entry.fontSize ?? 12),
  );
  return {
    physicalPage,
    printedPage: String(physicalPage),
    canonicalText: built.map((p) => p.text).join('\n\n'),
    paragraphs: built,
  };
}

describe('chapter-detector hardened rules', () => {
  it('rejects SuperStar/PDG per-page junk outlines and resolves clean chapters from printed TOC with verified offset', async () => {
    // Reproduces the exact failure mode of scanned PDG-to-PDF books:
    // cov001, bok001, leg001, !00001..!00002, 000001..000025 per-page bookmarks.
    const totalPages = 30;
    const outlines = [
      { title: 'cov001', pageNumber: 1 },
      { title: 'bok001', pageNumber: 2 },
      { title: 'leg001', pageNumber: 3 },
      { title: '!00001', pageNumber: 4 },
      { title: '!00002', pageNumber: 5 },
      ...Array.from({ length: totalPages - 5 }, (_, idx) => ({
        title: String(idx + 1).padStart(6, '0'),
        pageNumber: idx + 6,
      })),
    ];

    const pdfBytes = buildValidPdfFixture({
      outlines,
      pages: Array.from({ length: totalPages }, (_, idx) => ({
        lines: [{ text: `Page ${idx + 1}`, y: 700, fontSize: 12 }],
      })),
    });

    const pages: ChapterPageInput[] = Array.from(
      { length: totalPages },
      (_, idx) => {
        const p = idx + 1;
        if (p === 1) return makePage(p, ['生命的心流']);
        if (p === 2) return makePage(p, ['扉页']);
        if (p === 3)
          return makePage(p, ['图书在版编目(CIP)数据 ISBN 978-7-5086-1406-9']);
        if (p === 4) {
          return makePage(p, [
            '目录',
            '第一章日常生活的构成/ 1',
            '何谓美好人生/3如何活得更好/ 5',
            '第二章心流何时有/ 9',
            '快乐何来/ 11心流体验/ 14',
          ]);
        }
        if (p === 5) {
          return makePage(p, [
            '第三章工作的悖论/ 17',
            '工作带来心流/ 20',
            '目录',
          ]);
        }
        if (p === 6) {
          return makePage(p, [
            { text: '第一章', fontSize: 60 },
            { text: '日常生活的构成', fontSize: 40 },
          ]);
        }
        if (p === 14) {
          return makePage(p, [
            { text: '第二章', fontSize: 60 },
            { text: '心流何时有', fontSize: 40 },
          ]);
        }
        if (p === 22) {
          return makePage(p, [
            { text: '而非家中; 第三章', fontSize: 60 },
            { text: '工作的悖论', fontSize: 40 },
          ]);
        }
        // Even pages include repeated running footers like the real book.
        const footer =
          p < 14
            ? '第一章日常生活的构成'
            : p < 22
              ? '第二章心流何时有'
              : '第三章工作的悖论';
        return makePage(p, [
          '这是正文第一段，讨论日常生活中的注意力分配与体验品质。',
          '这是正文第二段，包含足够长度以确定正文字号基准。',
          ...(p % 2 === 0 ? [footer] : []),
        ]);
      },
    );

    const opened = await openPdfDocument(pdfBytes);
    try {
      const report = await detectBookChaptersDetailed({
        doc: opened.doc,
        pages,
        bookTitle: '生命的心流',
      });
      expect(report.outlineRejectedAsJunk).toBe(true);
      expect(report.method).toBe('toc');
      expect(report.tocPages).toEqual([4, 5]);
      expect(report.tocVerifiedCount).toBe(3);
      expect(
        report.chapters.map((c) => ({
          title: c.title,
          start: c.startPhysicalPage,
          end: c.endPhysicalPage,
          source: c.source,
        })),
      ).toEqual([
        {
          title: '第一章日常生活的构成',
          start: 6,
          end: 13,
          source: 'heuristic',
        },
        { title: '第二章心流何时有', start: 14, end: 21, source: 'heuristic' },
        { title: '第三章工作的悖论', start: 22, end: 30, source: 'heuristic' },
      ]);
    } finally {
      await opened.destroy();
    }
  });

  it('rejects generic Page-N outlines and single-root stub outlines on long PDFs', async () => {
    const pageCount = 24;
    const pageNumberOutlines = Array.from({ length: pageCount }, (_, i) => ({
      title: `Page ${i + 1}`,
      pageNumber: i + 1,
    }));
    const pdfWithPageNums = buildValidPdfFixture({
      outlines: pageNumberOutlines,
      pages: Array.from({ length: pageCount }, (_, i) => ({
        lines: [{ text: `Body text on page ${i + 1}`, y: 700, fontSize: 12 }],
      })),
    });
    const pages = Array.from({ length: pageCount }, (_, i) =>
      makePage(i + 1, [
        i === 0
          ? { text: 'Chapter 1 Foundations', fontSize: 20 }
          : i === 12
            ? { text: 'Chapter 2 Practice', fontSize: 20 }
            : 'Ordinary body prose explaining core ideas clearly.',
      ]),
    );

    const opened1 = await openPdfDocument(pdfWithPageNums);
    try {
      const report1 = await detectBookChaptersDetailed({
        doc: opened1.doc,
        pages,
        bookTitle: 'Test',
      });
      expect(report1.outlineRejectedAsJunk).toBe(true);
      expect(report1.method).toBe('heuristic');
      expect(report1.chapters).toHaveLength(2);
    } finally {
      await opened1.destroy();
    }

    const pdfWithSingleStub = buildValidPdfFixture({
      outlines: [{ title: 'Cover', pageNumber: 1 }],
      pages: Array.from({ length: pageCount }, (_, i) => ({
        lines: [{ text: `Body text on page ${i + 1}`, y: 700, fontSize: 12 }],
      })),
    });
    const opened2 = await openPdfDocument(pdfWithSingleStub);
    try {
      const report2 = await detectBookChaptersDetailed({
        doc: opened2.doc,
        pages,
        bookTitle: 'Test',
      });
      expect(report2.outlineRejectedAsJunk).toBe(true);
      expect(report2.chapters).toHaveLength(2);
    } finally {
      await opened2.destroy();
    }
  });

  it('excludes TOC pages, running headers/footers, chart numbers, and merges split titles in heuristic detection', () => {
    const pages: ChapterPageInput[] = [
      makePage(1, ['图书在版编目(CIP)数据 ISBN 978-7-0000-0000-0']),
      makePage(2, [
        '目录',
        '第一章 认知起点 ...... 1',
        '第二章 深度实践 ...... 5',
      ]),
      // No offset-verifiable TOC match here because page numbers are intentionally wrong (1 & 5 vs actual 3 & 10)
      makePage(3, [
        { text: '第一章', fontSize: 36 },
        { text: '认知起点', fontSize: 28 },
        '正文开篇讲述第一部分的背景与核心概念。',
      ]),
      makePage(4, [
        '继续阐述第一章内容，这里有很多详细案例与论证细节。',
        '第一章 认知起点',
      ]),
      makePage(5, [
        '更多关于第一章的说明，以及实验观察数据。',
        { text: '7.5 7 ■自得其乐性格 6.5 ■非自得其乐性格', fontSize: 24 },
      ]),
      makePage(6, [
        '再次出现页脚重复，不应该被拆成新章节。',
        '第一章 认知起点',
      ]),
      makePage(7, [
        { text: '而非家中; 第二章', fontSize: 36 },
        { text: '深度实践', fontSize: 28 },
        '第二章正文开始讨论实践方法。',
      ]),
      makePage(8, ['第二章后续内容，展示完整的论证链条。', '第二章 深度实践']),
    ];

    expect(detectTocPages(pages)).toEqual([2]);
    const chapters = detectTextChapters(pages, '测试书');
    expect(
      chapters.map((c) => ({
        title: c.title,
        start: c.startPhysicalPage,
        end: c.endPhysicalPage,
      })),
    ).toEqual([
      { title: '第一章 认知起点', start: 3, end: 6 },
      { title: '第二章 深度实践', start: 7, end: 8 },
    ]);
  });

  it('does not merge an OCR-glued prose sentence into a bare chapter heading', () => {
    const pages: ChapterPageInput[] = [
      makePage(1, [
        { text: '第一章', fontSize: 40 },
        {
          text: '投资时间则成为个人最重要的决定。 日常生活的构成',
          fontSize: 24,
        },
        '正文段落需要足够长度用来估算基准字号，确保计算稳定。',
      ]),
      makePage(2, [
        { text: '第二章', fontSize: 40 },
        { text: '心流何时有', fontSize: 24 },
        '第二章正文段落同样具有足够长度，用来保持基准字号。',
      ]),
    ];

    const chapters = detectTextChapters(pages, '测试');
    expect(chapters.map((c) => c.title)).toEqual([
      '第一章',
      '第二章 心流何时有',
    ]);
  });
});

describe('inferFlatOutlineLevels', () => {
  it('restores chapter -> sub-section hierarchy on a flat Power of Now outline', () => {
    const anchors: RawChapterAnchor[] = [
      { title: '封面', level: 1, startPhysicalPage: 1, order: 0 },
      { title: '书名', level: 1, startPhysicalPage: 2, order: 1 },
      { title: '版权', level: 1, startPhysicalPage: 3, order: 2 },
      { title: '前言', level: 1, startPhysicalPage: 5, order: 3 },
      { title: '目录', level: 1, startPhysicalPage: 10, order: 4 },
      {
        title: '第一章 你不等于你的大脑',
        level: 1,
        startPhysicalPage: 29,
        order: 5,
      },
      { title: '开悟的最大障碍', level: 1, startPhysicalPage: 29, order: 6 },
      {
        title: '从你的大脑中解放出来',
        level: 1,
        startPhysicalPage: 36,
        order: 7,
      },
      {
        title: '第二章 意识：摆脱痛苦的途径',
        level: 1,
        startPhysicalPage: 55,
        order: 8,
      },
      {
        title: '别在当下制造更多的痛苦',
        level: 1,
        startPhysicalPage: 55,
        order: 9,
      },
      {
        title: '第三章 思维逃避当下的策略',
        level: 1,
        startPhysicalPage: 103,
        order: 10,
      },
      {
        title: '丧失当下时刻：幻象的核心',
        level: 1,
        startPhysicalPage: 103,
        order: 11,
      },
      { title: '后记', level: 1, startPhysicalPage: 120, order: 12 },
      { title: '致谢', level: 1, startPhysicalPage: 125, order: 13 },
    ];

    const inferred = inferFlatOutlineLevels(anchors);
    expect(inferred.map((a) => ({ title: a.title, level: a.level }))).toEqual([
      { title: '封面', level: 1 },
      { title: '书名', level: 1 },
      { title: '版权', level: 1 },
      { title: '前言', level: 1 },
      { title: '目录', level: 1 },
      { title: '第一章 你不等于你的大脑', level: 1 },
      { title: '开悟的最大障碍', level: 2 },
      { title: '从你的大脑中解放出来', level: 2 },
      { title: '第二章 意识：摆脱痛苦的途径', level: 1 },
      { title: '别在当下制造更多的痛苦', level: 2 },
      { title: '第三章 思维逃避当下的策略', level: 1 },
      { title: '丧失当下时刻：幻象的核心', level: 2 },
      { title: '后记', level: 1 },
      { title: '致谢', level: 1 },
    ]);

    const pages = Array.from({ length: 130 }, (_, i) =>
      makePage(i + 1, [`Page ${i + 1}`]),
    );
    const detected = buildDetectedChapters(inferred, pages, 'outline', 0.95);
    const byTitle = new Map(detected.map((c) => [c.title, c]));
    expect(byTitle.get('第一章 你不等于你的大脑')).toMatchObject({
      level: 1,
      startPhysicalPage: 29,
      endPhysicalPage: 54,
    });
    expect(byTitle.get('开悟的最大障碍')).toMatchObject({
      level: 2,
      startPhysicalPage: 29,
      endPhysicalPage: 35,
    });
    expect(byTitle.get('从你的大脑中解放出来')).toMatchObject({
      level: 2,
      startPhysicalPage: 36,
      endPhysicalPage: 54,
    });
    expect(byTitle.get('第二章 意识：摆脱痛苦的途径')).toMatchObject({
      level: 1,
      startPhysicalPage: 55,
      endPhysicalPage: 102,
    });
    expect(byTitle.get('别在当下制造更多的痛苦')).toMatchObject({
      level: 2,
      startPhysicalPage: 55,
      endPhysicalPage: 102,
    });
    expect(byTitle.get('第三章 思维逃避当下的策略')).toMatchObject({
      level: 1,
      startPhysicalPage: 103,
      endPhysicalPage: 119,
    });
    expect(byTitle.get('丧失当下时刻：幻象的核心')).toMatchObject({
      level: 2,
      startPhysicalPage: 103,
      endPhysicalPage: 119,
    });
  });

  it('restores 3-level part -> chapter -> sub-section hierarchy and closes scope on trailing back matter', () => {
    const anchors: RawChapterAnchor[] = [
      { title: '第一部分 基础', level: 1, startPhysicalPage: 1, order: 0 },
      { title: '第一章 认知', level: 1, startPhysicalPage: 2, order: 1 },
      { title: '注意力的边界', level: 1, startPhysicalPage: 2, order: 2 },
      { title: '第二部分 进阶', level: 1, startPhysicalPage: 20, order: 3 },
      { title: '第二章 实践', level: 1, startPhysicalPage: 21, order: 4 },
      { title: '刻意练习', level: 1, startPhysicalPage: 21, order: 5 },
      { title: '参考文献', level: 1, startPhysicalPage: 40, order: 6 },
    ];

    const inferred = inferFlatOutlineLevels(anchors);
    expect(inferred.map((a) => ({ title: a.title, level: a.level }))).toEqual([
      { title: '第一部分 基础', level: 1 },
      { title: '第一章 认知', level: 2 },
      { title: '注意力的边界', level: 3 },
      { title: '第二部分 进阶', level: 1 },
      { title: '第二章 实践', level: 2 },
      { title: '刻意练习', level: 3 },
      { title: '参考文献', level: 1 },
    ]);
  });

  it('nests chapter-internal intro/conclusion while keeping leading and trailing book-level intro/conclusion at top level', () => {
    const anchors: RawChapterAnchor[] = [
      { title: '前言', level: 1, startPhysicalPage: 1, order: 0 },
      { title: '第一章 起点', level: 1, startPhysicalPage: 5, order: 1 },
      { title: '引言', level: 1, startPhysicalPage: 5, order: 2 },
      { title: '结语', level: 1, startPhysicalPage: 10, order: 3 },
      { title: '第二章 终点', level: 1, startPhysicalPage: 12, order: 4 },
      { title: '引言', level: 1, startPhysicalPage: 12, order: 5 },
      { title: '结语', level: 1, startPhysicalPage: 20, order: 6 },
    ];

    const inferred = inferFlatOutlineLevels(anchors);
    expect(
      inferred.map((a) => [a.title, a.startPhysicalPage, a.level]),
    ).toEqual([
      ['前言', 1, 1],
      ['第一章 起点', 5, 1],
      ['引言', 5, 2],
      ['结语', 10, 2],
      ['第二章 终点', 12, 1],
      ['引言', 12, 2],
      ['结语', 20, 1],
    ]);
  });

  it('restores part -> sub-section hierarchy when a flat outline has parts without chapters', () => {
    const anchors: RawChapterAnchor[] = [
      { title: 'Part I', level: 1, startPhysicalPage: 1, order: 0 },
      { title: 'Overview', level: 1, startPhysicalPage: 2, order: 1 },
      { title: 'Part II', level: 1, startPhysicalPage: 10, order: 2 },
      { title: 'Application', level: 1, startPhysicalPage: 11, order: 3 },
    ];

    const inferred = inferFlatOutlineLevels(anchors);
    expect(inferred.map((a) => [a.title, a.level])).toEqual([
      ['Part I', 1],
      ['Overview', 2],
      ['Part II', 1],
      ['Application', 2],
    ]);
  });

  it('keeps unspaced appendix labels at top level instead of nesting under the final chapter', () => {
    const anchors: RawChapterAnchor[] = [
      { title: '第一章 基础', level: 1, startPhysicalPage: 1, order: 0 },
      { title: '核心概念', level: 1, startPhysicalPage: 1, order: 1 },
      { title: '第二章 进阶', level: 1, startPhysicalPage: 10, order: 2 },
      { title: '应用实践', level: 1, startPhysicalPage: 10, order: 3 },
      { title: '附录A 术语表', level: 1, startPhysicalPage: 20, order: 4 },
      { title: '附录1 数据表', level: 1, startPhysicalPage: 22, order: 5 },
      { title: '附录一 补充说明', level: 1, startPhysicalPage: 24, order: 6 },
      { title: 'Appendix A Notes', level: 1, startPhysicalPage: 26, order: 7 },
    ];

    const inferred = inferFlatOutlineLevels(anchors);
    expect(inferred.map((a) => [a.title, a.level])).toEqual([
      ['第一章 基础', 1],
      ['核心概念', 2],
      ['第二章 进阶', 1],
      ['应用实践', 2],
      ['附录A 术语表', 1],
      ['附录1 数据表', 1],
      ['附录一 补充说明', 1],
      ['Appendix A Notes', 1],
    ]);
  });

  it('keeps an isolated stray entry inside the active part when part-chapter mode does not nest others under chapters', () => {
    const anchors: RawChapterAnchor[] = [
      { title: '第一部分', level: 1, startPhysicalPage: 1, order: 0 },
      { title: '第一章', level: 1, startPhysicalPage: 2, order: 1 },
      { title: '第二章', level: 1, startPhysicalPage: 10, order: 2 },
      { title: '思考题', level: 1, startPhysicalPage: 18, order: 3 },
      { title: '第三章', level: 1, startPhysicalPage: 20, order: 4 },
      { title: '第二部分', level: 1, startPhysicalPage: 30, order: 5 },
      { title: '第四章', level: 1, startPhysicalPage: 31, order: 6 },
    ];

    const inferred = inferFlatOutlineLevels(anchors);
    expect(inferred.map((a) => [a.title, a.level])).toEqual([
      ['第一部分', 1],
      ['第一章', 2],
      ['第二章', 2],
      ['思考题', 2],
      ['第三章', 2],
      ['第二部分', 1],
      ['第四章', 2],
    ]);

    const pages = Array.from({ length: 40 }, (_, i) =>
      makePage(i + 1, [`Page ${i + 1}`]),
    );
    const detected = buildDetectedChapters(inferred, pages, 'outline', 0.95);
    const byTitle = new Map(detected.map((c) => [c.title, c]));
    expect(byTitle.get('第一部分')).toMatchObject({
      level: 1,
      startPhysicalPage: 1,
      endPhysicalPage: 29,
    });
    expect(byTitle.get('思考题')).toMatchObject({
      level: 2,
      startPhysicalPage: 18,
      endPhysicalPage: 19,
    });
    expect(byTitle.get('第三章')).toMatchObject({
      level: 2,
      startPhysicalPage: 20,
      endPhysicalPage: 29,
    });
  });

  it('preserves input array order while computing levels in canonical page order', () => {
    const anchors: RawChapterAnchor[] = [
      { title: '第二章 终点', level: 1, startPhysicalPage: 10, order: 2 },
      { title: '小节一', level: 1, startPhysicalPage: 1, order: 1 },
      { title: '小节二', level: 1, startPhysicalPage: 10, order: 3 },
      { title: '第一章 起点', level: 1, startPhysicalPage: 1, order: 0 },
    ];

    const inferred = inferFlatOutlineLevels(anchors);
    expect(
      inferred.map((a) => ({
        title: a.title,
        startPhysicalPage: a.startPhysicalPage,
        order: a.order,
        level: a.level,
      })),
    ).toEqual([
      { title: '第二章 终点', startPhysicalPage: 10, order: 2, level: 1 },
      { title: '小节一', startPhysicalPage: 1, order: 1, level: 2 },
      { title: '小节二', startPhysicalPage: 10, order: 3, level: 2 },
      { title: '第一章 起点', startPhysicalPage: 1, order: 0, level: 1 },
    ]);
  });

  it('leaves flat outlines without sub-sections and already-hierarchical outlines untouched', () => {
    const flatNoSubs: RawChapterAnchor[] = [
      { title: 'Chapter 1', level: 1, startPhysicalPage: 1, order: 0 },
      { title: 'Chapter 2', level: 1, startPhysicalPage: 10, order: 1 },
      { title: '作者的话', level: 1, startPhysicalPage: 20, order: 2 },
    ];
    expect(inferFlatOutlineLevels(flatNoSubs)).toEqual(flatNoSubs);

    const alreadyHierarchical: RawChapterAnchor[] = [
      { title: '第一章', level: 1, startPhysicalPage: 1, order: 0 },
      { title: '第一节', level: 2, startPhysicalPage: 1, order: 1 },
      { title: '第二章', level: 1, startPhysicalPage: 10, order: 2 },
    ];
    expect(inferFlatOutlineLevels(alreadyHierarchical)).toEqual(
      alreadyHierarchical,
    );
  });

  it('infers flat PDF outline levels and auto-folds fine subsections while keeping level2 opt-in', async () => {
    const pdfBytes = buildValidPdfFixture({
      outlines: [
        { title: '封面', pageNumber: 1 },
        { title: '第一章 你不等于你的大脑', pageNumber: 2 },
        { title: '开悟的最大障碍', pageNumber: 2 },
        { title: '第二章 意识：摆脱痛苦的途径', pageNumber: 4 },
        { title: '别在当下制造更多的痛苦', pageNumber: 5 },
      ],
      pages: Array.from({ length: 6 }, (_, i) => ({
        lines: [{ text: `Page ${i + 1}`, y: 700, fontSize: 12 }],
      })),
    });
    const pages = Array.from({ length: 6 }, (_, i) =>
      makePage(i + 1, [`Page ${i + 1}`]),
    );
    const opened = await openPdfDocument(pdfBytes);
    try {
      const autoReport = await detectBookChaptersDetailed({
        doc: opened.doc,
        pages,
        bookTitle: '当下的力量',
      });
      expect(autoReport.method).toBe('outline');
      expect(
        autoReport.chapters.map((c) => [
          c.title,
          c.level,
          c.startPhysicalPage,
          c.endPhysicalPage,
        ]),
      ).toEqual([
        ['封面', 1, 1, 1],
        ['第一章 你不等于你的大脑', 1, 2, 3],
        ['第二章 意识：摆脱痛苦的途径', 1, 4, 6],
      ]);

      const level2Report = await detectBookChaptersDetailed({
        doc: opened.doc,
        pages,
        bookTitle: '当下的力量',
        granularity: 'level2',
      });
      expect(level2Report.chapters.map((c) => [c.title, c.level])).toEqual([
        ['封面', 1],
        ['第一章 你不等于你的大脑', 1],
        ['开悟的最大障碍', 2],
        ['第二章 意识：摆脱痛苦的途径', 1],
        ['别在当下制造更多的痛苦', 2],
      ]);
    } finally {
      await opened.destroy();
    }
  });
});
