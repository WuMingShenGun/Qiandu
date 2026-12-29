import { describe, expect, it } from 'vitest';
import { writeTestZip } from '../../test/mineru-stub.ts';
import { parseMinerUResultZip } from './mineru-result-parser.ts';
import { isSafeZipEntryPath, openZipBuffer } from './zip-reader.ts';

describe('zip-reader & MinerU result parser', () => {
  it('rejects unsafe ZIP entry paths and symlinks, and enforces uncompressed size cap', () => {
    expect(isSafeZipEntryPath('middle.json')).toBe(true);
    expect(isSafeZipEntryPath('nested/content_list.json')).toBe(true);
    expect(isSafeZipEntryPath('../evil.json')).toBe(false);
    expect(isSafeZipEntryPath('/etc/passwd')).toBe(false);
    expect(isSafeZipEntryPath(['C', ':', '\\\\dir\\\\file'].join(''))).toBe(
      false,
    );
    expect(isSafeZipEntryPath('a\0b')).toBe(false);

    const traversalZip = writeTestZip([
      { path: '../escape.json', content: '{}' },
    ]);
    expect(() => openZipBuffer(traversalZip)).toThrow(/unsafe/i);

    const symlinkZip = writeTestZip([
      { path: 'middle.json', symlinkTarget: '/etc/passwd' },
    ]);
    expect(() => openZipBuffer(symlinkZip)).toThrow(/symlink/i);

    const largeZip = writeTestZip([
      { path: 'middle.json', content: 'A'.repeat(4096) },
    ]);
    const archive = openZipBuffer(largeZip, { maxEntryBytes: 1024 });
    expect(() => archive.readEntry(archive.entries[0]!)).toThrow(/size limit/i);

    const totalZip = writeTestZip([
      { path: 'a.txt', content: 'A'.repeat(600) },
      { path: 'b.txt', content: 'B'.repeat(600) },
    ]);
    const totalArchive = openZipBuffer(totalZip, {
      maxEntryBytes: 1024,
      maxTotalBytes: 1000,
    });
    expect(totalArchive.readEntry(totalArchive.entries[0]!).length).toBe(600);
    expect(() => totalArchive.readEntry(totalArchive.entries[1]!)).toThrow(
      /size limit/i,
    );
  });

  it('parses docvortex.middle 2.1 (middle_json.json) with source transforms, group *_body boxes, tables, and equations', () => {
    const middleJson = {
      schema: 'docvortex.middle',
      schema_version: '2.1',
      pages: [
        {
          page_idx: 0,
          blocks: [
            {
              type: 'text',
              bbox: [0.1, 0.1, 0.9, 0.18],
              content: '学习方法导论',
            },
            {
              type: 'table',
              bbox: [0.05, 0.2, 0.95, 0.5],
              children: [
                {
                  type: 'table_caption',
                  bbox: [0.05, 0.2, 0.95, 0.25],
                  content: '表 1 对比',
                },
                {
                  type: 'table_body',
                  bbox: [0.1, 0.26, 0.9, 0.45],
                  html: '<table><tr><th>方法</th><th>效果</th></tr><tr><td>费曼技巧</td><td>显著</td></tr></table>',
                },
              ],
            },
            {
              type: 'interline_equation',
              bbox: [0.2, 0.55, 0.8, 0.65],
              latex: 'E = mc^2',
            },
          ],
        },
      ],
      extensions: {
        docvortex_layout: {
          pages: [{ page_idx: 0, width_pt: 600, height_pt: 800 }],
        },
        mineru_source_transforms: {
          '0': [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
          ],
        },
      },
    };

    const zip = writeTestZip([
      { path: 'middle_json.json', content: JSON.stringify(middleJson) },
    ]);
    const parsed = parseMinerUResultZip({
      zipBytes: zip,
      fallbackWidth: 1200,
      fallbackHeight: 1600,
    });

    expect(parsed.pageWidth).toBe(600);
    expect(parsed.pageHeight).toBe(800);
    expect(parsed.canonicalText).toContain('学习方法导论');
    expect(parsed.canonicalText).toContain('表 1 对比');
    expect(parsed.canonicalText).toContain('方法 | 效果');
    expect(parsed.canonicalText).toContain('费曼技巧 | 显著');
    expect(parsed.canonicalText).toContain('E = mc^2');
    expect(parsed.wordBoxes.length).toBeGreaterThan(0);

    for (const box of parsed.wordBoxes) {
      expect(parsed.canonicalText.slice(box.startOffset, box.endOffset)).toBe(
        box.text,
      );
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(1.00001);
      expect(box.y + box.height).toBeLessThanOrEqual(1.00001);
    }
  });

  it('parses legacy cloud v4 middle.json using page_size normalization', () => {
    const legacyMiddle = {
      pdf_info: [
        {
          page_idx: 0,
          page_size: [1000, 2000],
          para_blocks: [
            {
              type: 'text',
              bbox: [100, 200, 900, 280],
              lines: [
                {
                  bbox: [100, 200, 900, 280],
                  spans: [
                    {
                      type: 'text',
                      content: 'Hello ',
                      bbox: [100, 200, 400, 280],
                    },
                    {
                      type: 'inline_equation',
                      content: 'a^2+b^2=c^2',
                      bbox: [410, 200, 900, 280],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const zip = writeTestZip([
      { path: 'out/middle.json', content: JSON.stringify(legacyMiddle) },
    ]);
    const parsed = parseMinerUResultZip({
      zipBytes: zip,
      fallbackWidth: 800,
      fallbackHeight: 1000,
    });

    expect(parsed.pageWidth).toBe(1000);
    expect(parsed.pageHeight).toBe(2000);
    expect(parsed.canonicalText).toContain('Hello');
    expect(parsed.canonicalText).toContain('a^2+b^2=c^2');
    expect(parsed.wordBoxes[0]!.x).toBeCloseTo(0.1, 3);
    expect(parsed.wordBoxes[0]!.y).toBeCloseTo(0.1, 3);
  });

  it('parses content_list.json with 0..1000 bbox normalization and falls back to markdown', () => {
    const contentList = [
      {
        type: 'text',
        text: '快速理解核心概念',
        text_level: 1,
        bbox: [100, 100, 900, 160],
        page_idx: 0,
      },
      {
        type: 'table',
        table_body:
          '<table><tr><td>维度</td><td>说明</td></tr><tr><td>深度</td><td>本质</td></tr></table>',
        bbox: [100, 200, 900, 400],
        page_idx: 0,
      },
      {
        type: 'equation',
        text: '$$\\sum_{i=1}^n x_i$$',
        bbox: [200, 450, 800, 520],
        page_idx: 0,
      },
    ];
    const zip = writeTestZip([
      { path: 'abc_content_list.json', content: JSON.stringify(contentList) },
    ]);
    const parsed = parseMinerUResultZip({
      zipBytes: zip,
      fallbackWidth: 1200,
      fallbackHeight: 1600,
    });
    expect(parsed.canonicalText).toContain('快速理解核心概念');
    expect(parsed.canonicalText).toContain('维度 | 说明');
    expect(parsed.canonicalText).toContain('深度 | 本质');
    expect(parsed.canonicalText).toContain('\\sum_{i=1}^n x_i');
    expect(parsed.wordBoxes[0]!.x).toBeCloseTo(0.1, 3);
    expect(parsed.wordBoxes[0]!.y).toBeCloseTo(0.1, 3);

    const mdOnlyZip = writeTestZip([
      { path: 'full.md', content: '# 标题\n\n这是纯 Markdown 兜底段落。' },
    ]);
    const mdParsed = parseMinerUResultZip({
      zipBytes: mdOnlyZip,
      fallbackWidth: 1200,
      fallbackHeight: 1600,
    });
    expect(mdParsed.canonicalText).toContain('标题');
    expect(mdParsed.canonicalText).toContain('这是纯 Markdown 兜底段落。');
    expect(mdParsed.wordBoxes).toEqual([]);
  });

  it('classifies corrupt JSON inside result ZIP as non-retryable task_failed OcrEngineError', () => {
    const corruptZip = writeTestZip([
      { path: 'middle.json', content: '{not valid json' },
    ]);
    let caught: unknown;
    try {
      parseMinerUResultZip({
        zipBytes: corruptZip,
        fallbackWidth: 1000,
        fallbackHeight: 1400,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      category: 'task_failed',
      code: 'TASK_FAILED',
      retryable: false,
    });
  });

  it('resolves docvortex.middle page dimensions and source transforms per page_idx', () => {
    const multiPageDoc = {
      schema: 'docvortex.middle',
      schema_version: '2.1',
      pages: [
        {
          page_idx: 0,
          blocks: [
            { type: 'text', bbox: [0.1, 0.1, 0.5, 0.2], content: '首页' },
          ],
        },
        {
          page_idx: 1,
          blocks: [
            { type: 'text', bbox: [0.5, 0.5, 0.9, 0.6], content: '次页' },
          ],
        },
      ],
      extensions: {
        docvortex_layout: {
          pages: [
            { page_idx: 0, width_pt: 500, height_pt: 700 },
            { page_idx: 1, width_pt: 1000, height_pt: 1400 },
          ],
        },
        mineru_source_transforms: {
          '0': [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
          ],
          '1': [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
          ],
        },
      },
    };
    const zip = writeTestZip([
      { path: 'middle.json', content: JSON.stringify(multiPageDoc) },
    ]);
    const parsed = parseMinerUResultZip({
      zipBytes: zip,
      fallbackWidth: 800,
      fallbackHeight: 1000,
    });
    expect(parsed.canonicalText).toContain('首页');
    expect(parsed.canonicalText).toContain('次页');
    const secondPageBox = parsed.wordBoxes.find((w) => w.text === '次');
    expect(secondPageBox).toBeDefined();
    expect(secondPageBox!.x).toBeCloseTo(0.5, 2);
    expect(secondPageBox!.y).toBeCloseTo(0.5, 2);
  });
});
