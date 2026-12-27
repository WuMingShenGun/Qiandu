import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createManualClock,
  locateRawAnchorInBlocks,
  mapRenderedRangeToRawPageSpans,
  type PageBlocksEntry,
  type SemanticBlock,
  type SpanPiece,
} from '@qiandu/shared';
import { openDatabase } from '../db/database.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import {
  buildPdfReflowBlocks,
  getBookPageBlocksWindow,
  rebuildBookPageBlocks,
  type ReflowSourcePage,
} from './pdf-reflow-builder.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function assertPieceInvariant(
  text: string,
  pieces: readonly SpanPiece[],
  rawByPage: ReadonlyMap<number, string>,
): void {
  for (const piece of pieces) {
    const raw = rawByPage.get(piece.physicalPage);
    expect(raw, `missing raw page ${piece.physicalPage}`).toBeDefined();
    expect(raw!.slice(piece.rawStartOffset, piece.rawEndOffset)).toBe(
      text.slice(piece.renderedStart, piece.renderedEnd),
    );
  }
}

function assertAllBlockPieceInvariants(
  pages: readonly PageBlocksEntry[],
  rawByPage: ReadonlyMap<number, string>,
): void {
  for (const page of pages) {
    for (const block of page.blocks) {
      if (block.kind === 'figure' || block.kind === 'divider') {
        continue;
      }
      if (block.kind === 'list') {
        for (const item of block.items) {
          assertPieceInvariant(item.text, item.pieces, rawByPage);
        }
        continue;
      }
      if (block.kind === 'table') {
        continue;
      }
      assertPieceInvariant(block.text, block.pieces, rawByPage);
    }
  }
}

describe('pdf-reflow-builder', () => {
  it('stitches cross-page paragraphs, strips headers without shifting raw offsets, and retains 100%-swallowed page metadata', () => {
    const p10Text = '第 2 章 · 10\n当认知负荷超过工作记忆容量';
    const p11Text =
      '第 2 章 · 11\n时，图式建构就会被迫中断。\n\n第二段正文内容在这里。';
    const p12Text =
      '第 2 章 · 12\n如果工作记忆被无关细节完全占满，那么学习者就会';
    const p13Text = '第 2 章 · 13\n失去把新信息整合进已有长时记忆图式的机会。';

    const sourcePages: readonly ReflowSourcePage[] = [
      { physicalPage: 10, layerType: 'native', canonicalText: p10Text },
      { physicalPage: 11, layerType: 'native', canonicalText: p11Text },
      { physicalPage: 12, layerType: 'native', canonicalText: p12Text },
      { physicalPage: 13, layerType: 'native', canonicalText: p13Text },
    ];
    const rawByPage = new Map(
      sourcePages.map((p) => [p.physicalPage, p.canonicalText]),
    );

    const built = buildPdfReflowBlocks(sourcePages);
    assertAllBlockPieceInvariants(built, rawByPage);

    const p10 = built.find((p) => p.physicalPage === 10)!;
    const p11 = built.find((p) => p.physicalPage === 11)!;
    const p12 = built.find((p) => p.physicalPage === 12)!;
    const p13 = built.find((p) => p.physicalPage === 13)!;

    expect(p10.hasStitchedNextPrefix).toBe(true);
    expect(p10.blocks).toHaveLength(1);
    const stitched10 = p10.blocks[0]!;
    expect(stitched10.kind).toBe('paragraph');
    if (stitched10.kind !== 'paragraph') {
      throw new Error('expected paragraph');
    }
    expect(stitched10.text).toBe(
      '当认知负荷超过工作记忆容量时，图式建构就会被迫中断。',
    );

    // Header stripped without shifting raw offsets on p.10 or p.11
    expect(stitched10.pieces[0]).toEqual({
      renderedStart: 0,
      renderedEnd: 13,
      physicalPage: 10,
      rawStartOffset: p10Text.indexOf('当认知负荷超过工作记忆容量'),
      rawEndOffset: p10Text.length,
    });
    expect(stitched10.pieces[1]).toEqual({
      renderedStart: 13,
      renderedEnd: 26,
      physicalPage: 11,
      rawStartOffset: p11Text.indexOf('时，图式建构就会被迫中断。'),
      rawEndOffset: p11Text.indexOf('时，图式建构就会被迫中断。') + 13,
    });

    // p.11 skipped head offset > 0 and keeps second paragraph with exact raw offset
    expect(p11.skippedHeadEndOffset).toBeGreaterThan(0);
    expect(p11.blocks).toHaveLength(1);
    const p11Second = p11.blocks[0]!;
    expect(p11Second.kind).toBe('paragraph');
    if (p11Second.kind !== 'paragraph') {
      throw new Error('expected paragraph');
    }
    expect(p11Second.text).toBe('第二段正文内容在这里。');
    expect(p11Second.pieces[0]!.rawStartOffset).toBe(
      p11Text.indexOf('第二段正文内容在这里。'),
    );

    // p.12 swallows 100% of p.13; p.13 still emits a metadata row with blocks: []
    expect(p12.hasStitchedNextPrefix).toBe(true);
    expect(p13.blocks).toEqual([]);
    expect(p13.skippedHeadEndOffset).toBe(p13Text.length);

    // Locate anchors pointing into swallowed heads of p.11 (offset 15) and p.13 (offset 10)
    const p11Offset = 15;
    const p11Anchor = locateRawAnchorInBlocks(
      built,
      11,
      p11Offset,
      p11Offset + 4,
    );
    expect(p11Anchor).toEqual({
      ownerPage: 10,
      blockId: stitched10.blockId,
      renderedStart:
        13 + (p11Offset - p11Text.indexOf('时，图式建构就会被迫中断。')),
      renderedEnd:
        13 + (p11Offset + 4 - p11Text.indexOf('时，图式建构就会被迫中断。')),
    });

    const p13Start = p13Text.indexOf(
      '失去把新信息整合进已有长时记忆图式的机会。',
    );
    const p13Anchor = locateRawAnchorInBlocks(
      built,
      13,
      p13Start + 2,
      p13Start + 8,
    );
    expect(p13Anchor).not.toBeNull();
    expect(p13Anchor!.ownerPage).toBe(12);
    expect(p13Anchor!.blockId).toBe(p12.blocks[0]!.blockId);

    // Inverse-map selection across p.10/p.11 boundary
    const crossSpans = mapRenderedRangeToRawPageSpans(stitched10.pieces, 9, 18);
    expect(crossSpans).toHaveLength(2);
    expect(
      p10Text.slice(crossSpans[0]!.rawStartOffset, crossSpans[0]!.rawEndOffset),
    ).toBe(stitched10.text.slice(9, 13));
    expect(
      p11Text.slice(crossSpans[1]!.rawStartOffset, crossSpans[1]!.rawEndOffset),
    ).toBe(stitched10.text.slice(13, 18));

    // Pre-split sentences across page boundary stay non-overlapping and scoped to a single page
    expect(stitched10.sentences).toEqual([
      {
        sentenceId: `${stitched10.blockId}-s0`,
        renderedStart: 0,
        renderedEnd: 13,
        physicalPage: 10,
      },
      {
        sentenceId: `${stitched10.blockId}-s1`,
        renderedStart: 13,
        renderedEnd: 26,
        physicalPage: 11,
      },
    ]);
  });

  it('de-hyphenates English line wraps while preserving exact SpanPiece mappings and detects block kinds', () => {
    const p1Text = [
      '# Introduction',
      '',
      'This is an inter-',
      'national study on cognitive',
      'load theory. Second sentence!',
      '',
      '- First item',
      '- Second item',
      '',
      '> Quoted line one',
      '> and two.',
      '',
      '```ts',
      'const x = 1;',
      'const y = 2;',
      '```',
      '',
      '1',
    ].join('\n');
    const p2Text = '2';

    const rawByPage = new Map([
      [1, p1Text],
      [2, p2Text],
    ]);
    const built = buildPdfReflowBlocks([
      { physicalPage: 1, layerType: 'native', canonicalText: p1Text },
      { physicalPage: 2, layerType: 'native', canonicalText: p2Text },
    ]);
    assertAllBlockPieceInvariants(built, rawByPage);

    const blocks = built[0]!.blocks;
    const kinds = blocks.map((b: SemanticBlock) => b.kind);
    expect(kinds).toEqual([
      'heading',
      'paragraph',
      'list',
      'blockquote',
      'code',
    ]);

    const heading = blocks[0]!;
    if (heading.kind !== 'heading') throw new Error('expected heading');
    expect(heading.level).toBe(1);
    expect(heading.text).toBe('Introduction');

    const para = blocks[1]!;
    if (para.kind !== 'paragraph') throw new Error('expected paragraph');
    expect(para.text).toBe(
      'This is an international study on cognitive load theory. Second sentence!',
    );
    expect(para.pieces[0]).toEqual({
      renderedStart: 0,
      renderedEnd: 16,
      physicalPage: 1,
      rawStartOffset: p1Text.indexOf('This is an inter'),
      rawEndOffset: p1Text.indexOf('This is an inter') + 16,
    });
    expect(para.pieces[1]).toEqual({
      renderedStart: 16,
      renderedEnd: 43,
      physicalPage: 1,
      rawStartOffset: p1Text.indexOf('national study on cognitive'),
      rawEndOffset: p1Text.indexOf('national study on cognitive') + 27,
    });
    expect(para.sentences.length).toBe(2);
    expect(
      para.text.slice(
        para.sentences[0]!.renderedStart,
        para.sentences[0]!.renderedEnd,
      ),
    ).toBe('This is an international study on cognitive load theory.');
    expect(
      para.text.slice(
        para.sentences[1]!.renderedStart,
        para.sentences[1]!.renderedEnd,
      ),
    ).toBe('Second sentence!');

    const list = blocks[2]!;
    if (list.kind !== 'list') throw new Error('expected list');
    expect(list.ordered).toBe(false);
    expect(list.items.map((item) => item.text)).toEqual([
      'First item',
      'Second item',
    ]);

    const quote = blocks[3]!;
    if (quote.kind !== 'blockquote') throw new Error('expected blockquote');
    expect(quote.text).toBe('Quoted line one and two.');

    const code = blocks[4]!;
    if (code.kind !== 'code') throw new Error('expected code');
    expect(code.language).toBe('ts');
    expect(code.text).toBe('const x = 1;\nconst y = 2;');

    // Page 2 only had standalone page number "2"
    expect(built[1]!.blocks).toEqual([]);
  });

  it('persists 100%-swallowed page rows, handles 3-page chains, and leaves canonical_text byte-identical', () => {
    const dir = makeTempDir('qiandu-reflow-db-');
    const now = '2026-12-27T10:00:00.000Z';
    const database = openDatabase({
      dataDir: initializeDataDir(dir),
      clock: createManualClock(now),
    });
    try {
      database.db
        .prepare(
          `INSERT INTO books (id, file_hash, title, original_filename, file_size_bytes, original_pdf_path, page_count, import_status, created_at, updated_at)
           VALUES ('b1', 'hash1', 'Reflow Book', 'reflow.pdf', 100, 'books/b1/original.pdf', 3, 'readable', ?, ?)`,
        )
        .run(now, now);

      const texts = [
        '这一长段落从第一页开始',
        '穿过整整第二页的内容而没有停顿',
        '直到第三页才正式结束。\n\n第三页第二段。',
      ];
      const insertPage = database.db.prepare(
        `INSERT INTO book_pages (book_id, physical_page, layer_type, printed_page, canonical_text, paragraphs_json, has_native_text, char_count, extracted_at)
         VALUES ('b1', ?, 'native', ?, ?, '[]', 1, ?, ?)`,
      );
      texts.forEach((text, i) => {
        insertPage.run(i + 1, String(i + 1), text, text.length, now);
      });

      const rebuilt = rebuildBookPageBlocks(database.db, 'b1', {
        layer: 'native',
        updatedAt: now,
      });
      expect(rebuilt).toHaveLength(3);

      // Verify canonical_text is 100% untouched byte-for-byte
      const storedTexts = database.db
        .prepare(
          `SELECT physical_page, canonical_text FROM book_pages WHERE book_id = 'b1' ORDER BY physical_page ASC`,
        )
        .all() as Array<{ physical_page: number; canonical_text: string }>;
      expect(storedTexts.map((r) => r.canonical_text)).toEqual(texts);

      // Verify page 2 metadata row exists even though blocks_json is '[]'
      const p2Row = database.db
        .prepare(
          `SELECT has_stitched_next_prefix, skipped_head_end_offset, blocks_json
           FROM book_page_blocks WHERE book_id = 'b1' AND physical_page = 2 AND layer_type = 'native'`,
        )
        .get() as {
        has_stitched_next_prefix: number;
        skipped_head_end_offset: number;
        blocks_json: string;
      };
      expect(p2Row).toEqual({
        has_stitched_next_prefix: 0,
        skipped_head_end_offset: texts[1]!.length,
        blocks_json: '[]',
      });

      const windowRes = getBookPageBlocksWindow(database.db, 'b1', {
        from: 1,
        to: 3,
        layer: 'auto',
        updatedAt: now,
      });
      expect(windowRes.totalPages).toBe(3);
      expect(windowRes.pages[0]!.hasStitchedNextPrefix).toBe(true);
      expect(windowRes.pages[1]!.blocks).toEqual([]);
      expect(windowRes.pages[2]!.skippedHeadEndOffset).toBeGreaterThan(0);

      // Anchor inside completely swallowed page 2 locates into page 1's stitched block
      const located = locateRawAnchorInBlocks(windowRes.pages, 2, 3, 9);
      expect(located).toEqual({
        ownerPage: 1,
        blockId: windowRes.pages[0]!.blocks[0]!.blockId,
        renderedStart: texts[0]!.length + 3,
        renderedEnd: texts[0]!.length + 9,
      });
    } finally {
      database.close();
    }
  });
});
