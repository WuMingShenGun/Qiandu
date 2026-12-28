import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createManualClock,
  type SemanticBlock,
  type SpanPiece,
} from '@qiandu/shared';
import { writeZipArchive } from '../../../../scripts/lib/zip-archive.ts';
import { openDatabase, type QianduDatabase } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  detectEpubChaptersFromAnchors,
  parseEpubBuffer,
  parseAndPersistEpubBook,
} from './epub-parser.ts';
import {
  classifyChaptersByRules,
  isPreparableChapter,
} from './section-classifier.ts';

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const tempDirs: string[] = [];
const openDbs: QianduDatabase[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-epub-parser-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function repeatTextToLength(seed: string, targetLength: number): string {
  let out = '';
  while (out.length < targetLength) {
    out += seed;
  }
  return out.slice(0, targetLength);
}

function assertPiecesMatchCanonicalText(
  blocks: readonly SemanticBlock[],
  canonicalText: string,
): void {
  const checkPieces = (text: string, pieces: readonly SpanPiece[]) => {
    for (const piece of pieces) {
      expect(text.slice(piece.renderedStart, piece.renderedEnd)).toBe(
        canonicalText.slice(piece.rawStartOffset, piece.rawEndOffset),
      );
    }
  };

  for (const block of blocks) {
    switch (block.kind) {
      case 'heading':
      case 'paragraph':
      case 'blockquote':
      case 'code':
        checkPieces(block.text, block.pieces);
        break;
      case 'list':
        for (const item of block.items) {
          checkPieces(item.text, item.pieces);
        }
        break;
      case 'table':
        checkPieces(
          block.rows.map((r) => r.join('\t')).join('\n'),
          block.pieces,
        );
        break;
      case 'figure':
      case 'divider':
        break;
    }
  }
}

function buildThreeSpineEpub(options?: {
  readonly useNcxOnly?: boolean;
  readonly injectXxeAndScript?: boolean;
}): Buffer {
  const spine1Body = repeatTextToLength('第一幕开篇说明文字。', 200);
  // 4,200 chars split across 7 paragraphs of 600 chars each so ~1,800/page -> 3 pages (2, 3, 4)
  const p600 = repeatTextToLength(
    '这是第二幕关于系统反馈与结构洞察的正文段落。',
    600,
  );
  const spine3Body = repeatTextToLength('尾声收束与后续阅读建议。', 600);

  const xxeDoctype = options?.injectXxeAndScript
    ? `<!DOCTYPE html [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
  <!ENTITY evil "SHOULD_NOT_EXPAND">
]>`
    : '<!DOCTYPE html>';

  const dangerousPayload = options?.injectXxeAndScript
    ? `<script>alert('xss')</script><style>.x{display:none}</style><iframe src="https://evil.example"></iframe><p onclick="alert(1)">&xxe; <a href="javascript:alert(2)">危险链接</a>安全文本。</p>`
    : '';

  const manifestItems = [
    options?.useNcxOnly
      ? `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`
      : `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `<item id="sp1" href="text/s1.xhtml" media-type="application/xhtml+xml"/>`,
    `<item id="sp2" href="text/s2.xhtml" media-type="application/xhtml+xml"/>`,
    `<item id="sp3" href="text/s3.xhtml" media-type="application/xhtml+xml"/>`,
    `<item id="img1" href="images/diagram.png" media-type="image/png"/>`,
  ].join('\n    ');

  const spineAttr = options?.useNcxOnly ? ' toc="ncx"' : '';

  const entries: Array<{ path: string; content: string | Uint8Array }> = [
    { path: 'mimetype', content: 'application/epub+zip' },
    {
      path: 'META-INF/container.xml',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    },
    {
      path: 'OEBPS/content.opf',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="${options?.useNcxOnly ? '2.0' : '3.0'}" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:test-epub-3spine</dc:identifier>
    <dc:title>三章测试书</dc:title>
    <dc:creator>测试作者</dc:creator>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    ${manifestItems}
  </manifest>
  <spine${spineAttr}>
    <itemref idref="sp1"/>
    <itemref idref="sp2"/>
    <itemref idref="sp3"/>
  </spine>
</package>`,
    },
    {
      path: 'OEBPS/text/s1.xhtml',
      content: `${xxeDoctype}
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>序幕</title></head>
<body>
  <h1>第一章 序幕</h1>
  <p>${spine1Body}</p>
  ${dangerousPayload}
</body>
</html>`,
    },
    {
      path: 'OEBPS/text/s2.xhtml',
      content: `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>主体章节</title></head>
<body>
  <h1>第二章 主体</h1>
  <p>${p600}<a epub:type="noteref" href="#fn1">[1]</a></p>
  <figure>
    <img src="../images/diagram.png" alt="结构图"/>
    <figcaption>图 2-1 系统闭环</figcaption>
  </figure>
  <p>${p600}</p>
  <p>${p600}</p>
  <p>${p600}</p>
  <p>${p600}</p>
  <p>${p600}</p>
  <p>${p600}</p>
  <aside id="fn1" epub:type="footnote"><p>这是第一条页内脚注说明文字。</p></aside>
</body>
</html>`,
    },
    {
      path: 'OEBPS/text/s3.xhtml',
      content: `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>尾声</title></head>
<body>
  <h1>第三章 尾声</h1>
  <p>${spine3Body}</p>
</body>
</html>`,
    },
    {
      path: 'OEBPS/images/diagram.png',
      content: TINY_PNG,
    },
  ];

  if (options?.useNcxOnly) {
    entries.push({
      path: 'OEBPS/toc.ncx',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np1" playOrder="1"><navLabel><text>第一章 序幕</text></navLabel><content src="text/s1.xhtml"/></navPoint>
    <navPoint id="np2" playOrder="2"><navLabel><text>第二章 主体</text></navLabel><content src="text/s2.xhtml"/></navPoint>
    <navPoint id="np3" playOrder="3"><navLabel><text>第三章 尾声</text></navLabel><content src="text/s3.xhtml"/></navPoint>
  </navMap>
</ncx>`,
    });
  } else {
    entries.push({
      path: 'OEBPS/nav.xhtml',
      content: `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="text/s1.xhtml">第一章 序幕</a></li>
      <li><a href="text/s2.xhtml">第二章 主体</a></li>
      <li><a href="text/s3.xhtml">第三章 尾声</a></li>
    </ol>
  </nav>
</body>
</html>`,
    });
  }

  return writeZipArchive(entries);
}

describe('epub-parser', () => {
  it('enforces spine hard page breaks, ~1,800-char virtual pagination, SpanPiece identity, images, and footnotes', () => {
    const epubBytes = buildThreeSpineEpub();
    const parsed = parseEpubBuffer(epubBytes);

    expect(parsed.metadata.title).toBe('三章测试书');
    expect(parsed.metadata.author).toBe('测试作者');
    expect(parsed.pages.length).toBe(5);

    // Spine 1 (200 chars) owns physical_page 1 exclusively.
    expect(parsed.pages[0]!.physicalPage).toBe(1);
    expect(parsed.pages[0]!.spineItemId).toBe('sp1');

    // Spine 2 (4,200 chars + image + footnote) occupies pages 2..4.
    expect(parsed.pages.slice(1, 4).map((p) => p.physicalPage)).toEqual([
      2, 3, 4,
    ]);
    expect(parsed.pages.slice(1, 4).map((p) => p.spineItemId)).toEqual([
      'sp2',
      'sp2',
      'sp2',
    ]);
    expect(parsed.pages[1]!.hasVisualFigures).toBe(true);

    // Spine 3 (600 chars) starts fresh on page 5.
    expect(parsed.pages[4]!.physicalPage).toBe(5);
    expect(parsed.pages[4]!.spineItemId).toBe('sp3');

    // Exact SpanPiece alignment on every virtual page.
    for (const page of parsed.pages) {
      assertPiecesMatchCanonicalText(page.blocks, page.canonicalText);
    }

    // Image & footnote assets extracted cleanly.
    expect(parsed.images).toHaveLength(1);
    expect(parsed.images[0]!.mimeType).toBe('image/png');
    expect(parsed.images[0]!.width).toBe(1);
    expect(parsed.images[0]!.height).toBe(1);
    expect(parsed.images[0]!.physicalPage).toBe(2);

    expect(parsed.footnotes).toHaveLength(1);
    expect(parsed.footnotes[0]!.footnoteText).toContain('第一条页内脚注');
    const paraWithNote = parsed.pages[1]!.blocks.find(
      (b) =>
        b.kind === 'paragraph' && b.footnoteRefs && b.footnoteRefs.length > 0,
    );
    expect(paraWithNote).toBeDefined();

    // Chapters from EPUB 3 nav match spine page ranges.
    expect(
      parsed.chapters.map((c) => [
        c.title,
        c.startPhysicalPage,
        c.endPhysicalPage,
      ]),
    ).toEqual([
      ['第一章 序幕', 1, 1],
      ['第二章 主体', 2, 4],
      ['第三章 尾声', 5, 5],
    ]);
  });

  it('neutralizes XXE external entities, scripts, styles, iframes, on* handlers, and javascript: links', () => {
    const epubBytes = buildThreeSpineEpub({ injectXxeAndScript: true });
    const parsed = parseEpubBuffer(epubBytes);
    const page1Text = parsed.pages[0]!.canonicalText;
    const serializedBlocks = JSON.stringify(parsed.pages[0]!.blocks);

    expect(page1Text).not.toContain('root:x:0:0');
    expect(page1Text).not.toContain('alert(');
    expect(page1Text).not.toContain('display:none');
    expect(page1Text).not.toContain('evil.example');
    expect(serializedBlocks).not.toContain('onclick');
    expect(serializedBlocks).not.toContain('javascript:');
    expect(page1Text).toContain('安全文本。');
  });

  it('parses EPUB 2 NCX TOC and persists pages, blocks, chapters, and media assets atomically', () => {
    const rootDir = makeTempDir();
    const dataDir = initializeDataDir(rootDir);
    const clock = createManualClock('2026-12-27T10:00:00.000Z');
    const dbHandle = openDatabase({ dataDir, clock });
    openDbs.push(dbHandle);

    const bookId = 'book_epub_test_1';
    const nowIso = clock.toIsoString();
    dbHandle.db
      .prepare(
        `INSERT INTO books (
           id, file_hash, title, original_filename, file_size_bytes,
           original_pdf_path, file_format, preferred_render_mode,
           reading_mode, prep_strategy, sub_genre, allow_outbound_content,
           page_count, import_status, created_at, updated_at
         )
         VALUES (?, 'hash_epub_1', 'NCX Test', 'ncx.epub', 1000, 'books/book_epub_test_1/original.epub', 'epub', 'reflow', 'cognitive', 'progressive', 'undecided', 1, 0, 'parsing', ?, ?)`,
      )
      .run(bookId, nowIso, nowIso);

    const epubBytes = buildThreeSpineEpub({ useNcxOnly: true });
    const result = parseAndPersistEpubBook({
      db: dbHandle.db,
      dataDir,
      bookId,
      epubBytes,
      nowIso,
    });

    expect(result.pageCount).toBe(5);
    expect(result.chapters).toHaveLength(3);

    const storedPages = dbHandle.db
      .prepare(
        'SELECT physical_page, spine_item_id, has_visual_figures FROM book_pages WHERE book_id = ? ORDER BY physical_page ASC',
      )
      .all(bookId) as Array<{
      physical_page: number;
      spine_item_id: string;
      has_visual_figures: number;
    }>;
    expect(storedPages).toEqual([
      { physical_page: 1, spine_item_id: 'sp1', has_visual_figures: 0 },
      { physical_page: 2, spine_item_id: 'sp2', has_visual_figures: 1 },
      { physical_page: 3, spine_item_id: 'sp2', has_visual_figures: 0 },
      { physical_page: 4, spine_item_id: 'sp2', has_visual_figures: 0 },
      { physical_page: 5, spine_item_id: 'sp3', has_visual_figures: 0 },
    ]);

    const assets = dbHandle.db
      .prepare(
        'SELECT asset_kind, physical_page, mime_type, derived_rel_path, footnote_text FROM book_media_assets WHERE book_id = ? ORDER BY asset_kind ASC',
      )
      .all(bookId) as Array<{
      asset_kind: string;
      physical_page: number;
      mime_type: string | null;
      derived_rel_path: string | null;
      footnote_text: string | null;
    }>;
    expect(assets).toHaveLength(2);
    expect(assets[0]!.asset_kind).toBe('footnote');
    expect(assets[1]!.asset_kind).toBe('image');
    const rel = assets[1]!.derived_rel_path!;
    expect(rel.startsWith(`derived/epub-assets/${bookId}/`)).toBe(true);
    const absImgPath = join(dataDir.rootDir, rel);
    expect(existsSync(absImgPath)).toBe(true);
    expect(readFileSync(absImgPath).equals(TINY_PNG)).toBe(true);

    const bookRow = dbHandle.db
      .prepare(
        'SELECT file_format, preferred_render_mode, page_count FROM books WHERE id = ?',
      )
      .get(bookId) as {
      file_format: string;
      preferred_render_mode: string;
      page_count: number;
    };
    expect(bookRow).toEqual({
      file_format: 'epub',
      preferred_render_mode: 'reflow',
      page_count: 5,
    });
  });

  it('folds fine subsections in multi-level and flat EPUB TOCs and preserves Part -> Chapter containers', () => {
    const spineItems = Array.from({ length: 8 }, (_, idx) => {
      const id = `sp${idx + 1}`;
      return {
        id,
        path: `OEBPS/text/${id}.xhtml`,
        body: repeatTextToLength(`第${idx + 1}节正文内容说明。`, 400),
      };
    });

    const buildCustomEpub = (navHtml: string): Buffer =>
      writeZipArchive([
        { path: 'mimetype', content: 'application/epub+zip' },
        {
          path: 'META-INF/container.xml',
          content: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
        },
        {
          path: 'OEBPS/content.opf',
          content: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:epub-folding</dc:identifier>
    <dc:title>折叠测试书</dc:title>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    ${spineItems.map((s) => `<item id="${s.id}" href="text/${s.id}.xhtml" media-type="application/xhtml+xml"/>`).join('\n    ')}
  </manifest>
  <spine>
    ${spineItems.map((s) => `<itemref idref="${s.id}"/>`).join('\n    ')}
  </spine>
</package>`,
        },
        ...spineItems.map((s) => ({
          path: s.path,
          content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body><p>${s.body}</p></body></html>`,
        })),
        {
          path: 'OEBPS/nav.xhtml',
          content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc">${navHtml}</nav></body></html>`,
        },
      ]);

    // 1. Multi-level Chapter -> fine subsections
    const twoLevelEpub = buildCustomEpub(`<ol>
      <li><a href="text/sp1.xhtml">第一章 开端</a>
        <ol>
          <li><a href="text/sp1.xhtml">小节 1.1</a></li>
          <li><a href="text/sp2.xhtml">小节 1.2</a></li>
          <li><a href="text/sp3.xhtml">小节 1.3</a></li>
        </ol>
      </li>
      <li><a href="text/sp4.xhtml">第二章 发展</a>
        <ol>
          <li><a href="text/sp4.xhtml">小节 2.1</a></li>
          <li><a href="text/sp5.xhtml">小节 2.2</a></li>
          <li><a href="text/sp6.xhtml">小节 2.3</a></li>
        </ol>
      </li>
      <li><a href="text/sp7.xhtml">第三章 收束</a>
        <ol>
          <li><a href="text/sp8.xhtml">小节 3.1</a></li>
        </ol>
      </li>
    </ol>`);

    const autoParsed = parseEpubBuffer(twoLevelEpub);
    expect(
      autoParsed.chapters.map((c) => [
        c.title,
        c.level,
        c.startPhysicalPage,
        c.endPhysicalPage,
      ]),
    ).toEqual([
      ['第一章 开端', 1, 1, 3],
      ['第二章 发展', 1, 4, 6],
      ['第三章 收束', 1, 7, 8],
    ]);
    // Folded parent chapters MUST be preparable content chapters with full own-page ranges (not 0-own-page containers)
    const sectionFields = classifyChaptersByRules(
      autoParsed.chapters,
      autoParsed.pages,
    );
    for (const ch of autoParsed.chapters) {
      const sf = sectionFields.get(ch.chapterIndex)!;
      expect(isPreparableChapter(sf)).toBe(true);
      expect(sf.prepStartPhysicalPage).toBe(ch.startPhysicalPage);
      expect(sf.prepEndPhysicalPage).toBe(ch.endPhysicalPage);
    }

    // Switching to level2 keeps subsections
    const level2Chapters = detectEpubChaptersFromAnchors(
      autoParsed.rawChapterAnchors,
      autoParsed.pages,
      autoParsed.chapterSource,
      autoParsed.metadata.title ?? '正文',
      'level2',
    );
    expect(level2Chapters).toHaveLength(10);

    // 2. 3-level Part -> Chapter -> subsections
    const threeLevelEpub = buildCustomEpub(`<ol>
      <li><a href="text/sp1.xhtml">第一部分 基础</a>
        <ol>
          <li><a href="text/sp2.xhtml">第一章 认知</a>
            <ol>
              <li><a href="text/sp2.xhtml">注意力的边界</a></li>
              <li><a href="text/sp3.xhtml">记忆容量</a></li>
            </ol>
          </li>
          <li><a href="text/sp4.xhtml">第二章 实践</a>
            <ol>
              <li><a href="text/sp4.xhtml">刻意练习</a></li>
              <li><a href="text/sp5.xhtml">反馈</a></li>
            </ol>
          </li>
        </ol>
      </li>
      <li><a href="text/sp6.xhtml">第二部分 进阶</a>
        <ol>
          <li><a href="text/sp7.xhtml">第三章 迁移</a>
            <ol>
              <li><a href="text/sp8.xhtml">类比思维</a></li>
            </ol>
          </li>
        </ol>
      </li>
    </ol>`);

    const threeLevelParsed = parseEpubBuffer(threeLevelEpub);
    expect(
      threeLevelParsed.chapters.map((c) => [
        c.title,
        c.level,
        c.startPhysicalPage,
        c.endPhysicalPage,
      ]),
    ).toEqual([
      ['第一部分 基础', 1, 1, 5],
      ['第一章 认知', 2, 2, 3],
      ['第二章 实践', 2, 4, 5],
      ['第二部分 进阶', 1, 6, 8],
      ['第三章 迁移', 2, 7, 8],
    ]);

    // 3. Flat TOC infers hierarchy and folds subsections automatically
    const flatEpub = buildCustomEpub(`<ol>
      <li><a href="text/sp1.xhtml">第一章 起点</a></li>
      <li><a href="text/sp1.xhtml">小节一</a></li>
      <li><a href="text/sp2.xhtml">小节二</a></li>
      <li><a href="text/sp4.xhtml">第二章 终点</a></li>
      <li><a href="text/sp4.xhtml">小节三</a></li>
      <li><a href="text/sp6.xhtml">小节四</a></li>
      <li><a href="text/sp8.xhtml">后记</a></li>
    </ol>`);

    const flatParsed = parseEpubBuffer(flatEpub);
    expect(
      flatParsed.chapters.map((c) => [
        c.title,
        c.level,
        c.startPhysicalPage,
        c.endPhysicalPage,
      ]),
    ).toEqual([
      ['第一章 起点', 1, 1, 3],
      ['第二章 终点', 1, 4, 7],
      ['后记', 1, 8, 8],
    ]);
  });
});
