import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createManualClock } from '@qiandu/shared';
import { writeZipArchive } from '../../../../scripts/lib/zip-archive.ts';
import { openDatabase, type QianduDatabase } from '../db/database.ts';
import { createLocalIndex } from '../retrieval/local-index.ts';
import { initializeDataDir } from '../storage/data-dir.ts';
import { parseAndPersistEpubBook } from './epub-parser.ts';
import { reparseEpubSpine, shiftAnchorsJson } from './epub-spine-reparse.ts';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const tempDirs: string[] = [];
const openDbs: QianduDatabase[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qiandu-epub-reparse-'));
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

function repeatSeed(seed: string, length: number): string {
  let out = '';
  while (out.length < length) {
    out += seed;
  }
  return out.slice(0, length);
}

function buildThreeSpineEpub(options: {
  spine1BodyHtml: string;
  spine2BodyHtml?: string;
  spine3BodyHtml?: string;
}): Buffer {
  const s2ParaA = `第二章起始段落讨论反馈回路的核心机制。${repeatSeed('乙', 900)}`;
  const s2ParaB = `第二章进阶段落阐述负反馈如何维持系统稳定。${repeatSeed('丙', 900)}`;
  const s2Body =
    options.spine2BodyHtml ??
    `<h1>第二章 反馈</h1><p>${s2ParaA}<a epub:type="noteref" href="#fn2">[1]</a></p><figure><img src="../images/diag.png" alt="系统图"/></figure><p>${s2ParaB}</p><aside id="fn2" epub:type="footnote"><p>第二章脚注说明。</p></aside>`;
  const s3Body =
    options.spine3BodyHtml ??
    `<h1>第三章 结语</h1><p>第三章总结全文论点与后续阅读路径。</p>`;

  return Buffer.from(
    writeZipArchive([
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
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:epub-reparse-test</dc:identifier>
    <dc:title>平移测试书</dc:title>
    <dc:language>zh</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="s1" href="text/s1.xhtml" media-type="application/xhtml+xml"/>
    <item id="s2" href="text/s2.xhtml" media-type="application/xhtml+xml"/>
    <item id="s3" href="text/s3.xhtml" media-type="application/xhtml+xml"/>
    <item id="img1" href="images/diag.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="s1"/>
    <itemref idref="s2"/>
    <itemref idref="s3"/>
  </spine>
</package>`,
      },
      {
        path: 'OEBPS/nav.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="text/s1.xhtml">第一章 引言</a></li><li><a href="text/s2.xhtml">第二章 反馈</a></li><li><a href="text/s3.xhtml">第三章 结语</a></li></ol></nav></body></html>`,
      },
      {
        path: 'OEBPS/text/s1.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>${options.spine1BodyHtml}</body></html>`,
      },
      {
        path: 'OEBPS/text/s2.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>${s2Body}</body></html>`,
      },
      {
        path: 'OEBPS/text/s3.xhtml',
        content: `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>${s3Body}</body></html>`,
      },
      { path: 'OEBPS/images/diag.png', content: TINY_PNG },
    ]),
  );
}

function setupBookFixture(initialEpubBytes: Buffer) {
  const dir = makeTempDir();
  const dataDir = initializeDataDir(dir);
  const clock = createManualClock('2026-12-27T12:00:00.000Z');
  const dbHandle = openDatabase({ dataDir, clock });
  openDbs.push(dbHandle);
  const { db } = dbHandle;
  const nowIso = clock.toIsoString();

  // Install local-index triggers too so we verify real trigger interaction.
  const localIndex = createLocalIndex(db, clock);

  const bookId = 'book_reparse_1';
  const otherBookId = 'book_other_1';
  const bookRelPath = `books/${bookId}/original.epub`;
  const absBookPath = dataDir.resolveRelative('books', bookId, 'original.epub');
  mkdirSync(dirname(absBookPath.absolutePath), { recursive: true });
  writeFileSync(absBookPath.absolutePath, initialEpubBytes);

  db.prepare(
    `INSERT INTO books (
       id, file_hash, title, original_filename, file_size_bytes,
       original_pdf_path, file_format, preferred_render_mode, page_count,
       reading_mode, allow_outbound_content, import_status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'epub', 'reflow', 1, 'cognitive', 1, 'readable', ?, ?)`,
  ).run(
    bookId,
    'hash_reparse_1',
    '平移测试书',
    'reparse.epub',
    initialEpubBytes.byteLength,
    bookRelPath,
    nowIso,
    nowIso,
  );

  db.prepare(
    `INSERT INTO books (
       id, file_hash, title, original_filename, file_size_bytes,
       original_pdf_path, file_format, preferred_render_mode, page_count,
       reading_mode, allow_outbound_content, import_status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'epub', 'reflow', 10, 'cognitive', 1, 'readable', ?, ?)`,
  ).run(
    otherBookId,
    'hash_other_1',
    '另一本书',
    'other.epub',
    100,
    `books/${otherBookId}/original.epub`,
    nowIso,
    nowIso,
  );

  const persisted = parseAndPersistEpubBook({
    db,
    dataDir,
    bookId,
    epubBytes: initialEpubBytes,
    nowIso,
  });
  expect(persisted.pageCount).toBe(5);

  localIndex.indexBook(bookId);

  const pages = db
    .prepare(
      `SELECT physical_page, spine_item_id, canonical_text
       FROM book_pages
       WHERE book_id = ? AND layer_type = 'native'
       ORDER BY physical_page ASC`,
    )
    .all(bookId) as Array<{
    physical_page: number;
    spine_item_id: string;
    canonical_text: string;
  }>;
  expect(pages.map((p) => p.spine_item_id)).toEqual([
    's1',
    's1',
    's2',
    's2',
    's3',
  ]);

  const chapters = db
    .prepare(
      `SELECT id, chapter_index, start_physical_page, end_physical_page
       FROM book_chapters WHERE book_id = ? ORDER BY chapter_index ASC`,
    )
    .all(bookId) as Array<{
    id: string;
    chapter_index: number;
    start_physical_page: number;
    end_physical_page: number;
  }>;
  const ch1 = chapters[0]!;
  const ch2 = chapters[1]!;
  const ch3 = chapters[2]!;

  function insertQuoteNote(id: string, physicalPage: number, quote: string) {
    const pageRow = pages.find((p) => p.physical_page === physicalPage)!;
    const startOffset = pageRow.canonical_text.indexOf(quote);
    expect(startOffset).toBeGreaterThanOrEqual(0);
    const endOffset = startOffset + quote.length;
    const contextBefore = pageRow.canonical_text.slice(
      Math.max(0, startOffset - 8),
      startOffset,
    );
    const contextAfter = pageRow.canonical_text.slice(endOffset, endOffset + 8);
    const chapterId =
      physicalPage <= 2 ? ch1.id : physicalPage <= 4 ? ch2.id : ch3.id;

    db.prepare(
      `INSERT INTO notes (
         id, book_id, type, body, category, anchor_kind,
         physical_page, printed_page, layer_type, start_offset, end_offset,
         quote, context_before, context_after, chapter_id, anchor_status,
         created_at, updated_at
       ) VALUES (?, ?, 'margin', ?, 'thought', 'quote', ?, ?, 'native', ?, ?, ?, ?, ?, ?, 'anchored', ?, ?)`,
    ).run(
      id,
      bookId,
      `笔记-${id}`,
      physicalPage,
      String(physicalPage),
      startOffset,
      endOffset,
      quote,
      contextBefore,
      contextAfter,
      chapterId,
      nowIso,
      nowIso,
    );
  }

  insertQuoteNote('n_s1_p1', 1, '第一章保留锚点句');
  insertQuoteNote('n_s1_p2', 2, '第一章第二页将被删除句');
  insertQuoteNote('n_s2_p3', 3, '第二章起始段落讨论反馈回路的核心机制。');
  insertQuoteNote('n_s2_p4', 4, '第二章进阶段落阐述负反馈如何维持系统稳定。');

  // Seed reading_units
  db.prepare(
    `INSERT INTO reading_units (
       id, book_id, chapter_id, unit_index, title,
       start_anchor_json, end_anchor_json,
       start_physical_page, end_physical_page, char_count, created_at
     ) VALUES ('u_1', ?, ?, 0, '单元1', ?, ?, 1, 2, 100, ?),
              ('u_2', ?, ?, 0, '单元2', ?, ?, 3, 4, 100, ?)`,
  ).run(
    bookId,
    ch1.id,
    JSON.stringify({ physicalPage: 1 }),
    JSON.stringify({ physicalPage: 2 }),
    nowIso,
    bookId,
    ch2.id,
    JSON.stringify({ physicalPage: 3 }),
    JSON.stringify({ physicalPage: 4 }),
    nowIso,
  );

  // Seed knowledge_objects, knowledge_edges, argument_clusters, questions, chapter_prep_states
  db.prepare(
    `INSERT INTO knowledge_objects (
       id, book_id, chapter_id, chapter_seq, object_type, statement,
       anchors_json, status, importance, is_orphaned, state_version, created_at, updated_at
     ) VALUES ('ko_2', ?, ?, 0, 'claim', '反馈稳定', ?, 'candidate', 3, 0, 1, ?, ?)`,
  ).run(
    bookId,
    ch2.id,
    JSON.stringify([
      { physicalPage: 3, printedPage: '3', quote: '反馈回路' },
      { physicalPage: 4, printedPage: '4', quote: '负反馈' },
    ]),
    nowIso,
    nowIso,
  );

  db.prepare(
    `INSERT INTO knowledge_edges (
       id, book_id, layer, source_id, target_id, edge_type, evidence_anchor_json, created_at
     ) VALUES ('ke_2', ?, 'l2', 'ko_2', 'ko_2', 'support', ?, ?)`,
  ).run(
    bookId,
    JSON.stringify({ physicalPage: 3, printedPage: '3', quote: '核心机制' }),
    nowIso,
  );

  db.prepare(
    `INSERT INTO argument_clusters (
       id, book_id, chapter_id, cluster_seq, claim, anchors_json,
       unit_ids_json, child_object_ids_json, child_snapshots_json,
       importance, stale, is_orphaned, created_at, updated_at
     ) VALUES ('cl_2', ?, ?, 0, '簇主论点', ?, '["u_2"]', '["ko_2"]', '[]', 3, 0, 0, ?, ?)`,
  ).run(
    bookId,
    ch2.id,
    JSON.stringify([{ physicalPage: 4, printedPage: '4', quote: '系统稳定' }]),
    nowIso,
    nowIso,
  );

  db.prepare(
    `INSERT INTO questions (
       id, book_id, chapter_id, cluster_id, question_type, stem,
       answer_points_json, coverage_object_ids_json, evidence_anchors_json,
       question_version, qc_status, used_count, created_at
     ) VALUES ('q_2', ?, ?, 'cl_2', 'causal', '为何稳定？', '["负反馈"]', '["ko_2"]', ?, 1, 'passed', 0, ?)`,
  ).run(
    bookId,
    ch2.id,
    JSON.stringify([{ physicalPage: 4, printedPage: '4', quote: '系统稳定' }]),
    nowIso,
  );

  db.prepare(
    `INSERT INTO chapter_prep_states (
       chapter_id, book_id, status, pre_reading_map_json,
       companion_lesson_json, updated_at
     ) VALUES (?, ?, 'ready', ?, ?, ?)`,
  ).run(
    ch2.id,
    bookId,
    JSON.stringify({
      focus: '反馈',
      anchors: [{ physicalPage: 3, printedPage: '3' }],
    }),
    JSON.stringify({
      lessonVersion: 1,
      cognitiveArchetype: 'general',
      qaLanguage: 'zh',
      contradictionMap: null,
      priorHook: null,
      orderedClusterIds: ['cl_2'],
      clusters: {
        cl_2: {
          clusterId: 'cl_2',
          teaser: '为什么调高温度反而更冷？',
          dilemmaCase: {
            prompt: '温度调高后反而更冷，可能发生了什么？',
            anchor: { physicalPage: 3, printedPage: '3', quote: '反馈回路' },
            antiSpoilerCheckNote: '隐去了反馈极性的机制。',
          },
          commonMisconceptions: ['反馈只会让系统更稳定。'],
          boundaryStressTests: ['如果反馈延迟很久，系统还稳定吗？'],
          unitBeatGuides: [
            {
              unitId: 'u_2',
              focusHint: '留意反馈的正负方向。',
              anchor: { physicalPage: 4, printedPage: '4', quote: '负反馈' },
            },
          ],
        },
      },
    }),
    nowIso,
  );

  // Seed chat_threads (one book-scoped, one library-scoped with mixed bookIds)
  db.prepare(
    `INSERT INTO chat_threads (id, kind, book_id, chapter_id, title, scope, created_at, updated_at)
     VALUES ('th_book', 'free_chat', ?, ?, '本书问答', 'book', ?, ?),
            ('th_lib', 'free_chat', NULL, NULL, '跨书问答', 'library', ?, ?)`,
  ).run(bookId, ch2.id, nowIso, nowIso, nowIso, nowIso);

  db.prepare(
    `INSERT INTO chat_messages (
       id, thread_id, role, content, citations_json, jump_cards_json, created_at
     ) VALUES ('cm_book', 'th_book', 'assistant', '参见第二章', '[]', ?, ?),
              ('cm_lib', 'th_lib', 'assistant', '跨书引用', '[]', ?, ?)`,
  ).run(
    JSON.stringify([
      { bookId, physicalPage: 3, printedPage: '3', label: 'p.3' },
      { bookId, physicalPage: 4, printedPage: '4', label: 'p.4' },
    ]),
    nowIso,
    JSON.stringify([
      { bookId, physicalPage: 3, printedPage: '3', label: '本书 p.3' },
      {
        bookId: otherBookId,
        physicalPage: 3,
        printedPage: '3',
        label: '他书 p.3',
      },
    ]),
    nowIso,
  );

  // Seed companion_threads & companion_messages with page-bearing JSON payloads
  db.prepare(
    `INSERT INTO companion_threads (
       id, book_id, title, cursor_chapter_id, cursor_cluster_id, cursor_unit_id,
       cursor_phase, track_mode, temp_track_override, intensity,
       active_hint_level, milestone_digests_json, pending_confirm_event_id,
       created_at, updated_at
     ) VALUES ('ct_1', ?, '伴读对话', ?, 'cl_2', 'u_2', 'beat_reading',
       'read_guided', NULL, 'standard', 'none', '[]', NULL, ?, ?)`,
  ).run(bookId, ch2.id, nowIso, nowIso);
  db.prepare(
    `INSERT INTO companion_messages (
       id, thread_id, seq, role, kind, content, structured_payload_json,
       cursor_snapshot_json, created_at
     ) VALUES ('cmx_1', 'ct_1', 1, 'assistant', 'reading_task', '读这一小段', ?, ?, ?)`,
  ).run(
    JSON.stringify({
      readingTask: {
        startAnchor: { physicalPage: 3, printedPage: '3', quote: '起点' },
        endAnchor: { physicalPage: 4, printedPage: '4', quote: '终点' },
        startPhysicalPage: 3,
        endPhysicalPage: 4,
      },
      jumpCards: [
        {
          bookId,
          physicalPage: 3,
          printedPage: '3',
          targetHashUrl: `#/books/${bookId}/read?page=3&startOffset=1&endOffset=5&layerType=native`,
        },
      ],
      takeaway: { anchorPage: 3, title: '触发器' },
    }),
    JSON.stringify({
      chapterId: ch2.id,
      phase: 'beat_reading',
      physicalPage: 3,
    }),
    nowIso,
  );

  // Seed checkpoint_threads & checkpoint_messages
  db.prepare(
    `INSERT INTO checkpoint_threads (id, book_id, chapter_id, question_id, seq, title, created_at, updated_at)
     VALUES ('cp_1', ?, ?, 'q_2', 1, '检验对话', ?, ?)`,
  ).run(bookId, ch2.id, nowIso, nowIso);

  db.prepare(
    `INSERT INTO checkpoint_messages (
       id, thread_id, book_id, role, intent, content, evidence_anchors_json, created_at
     ) VALUES ('cpm_1', 'cp_1', ?, 'assistant', 'grade_feedback', '反馈', ?, ?)`,
  ).run(
    bookId,
    JSON.stringify([{ physicalPage: 4, printedPage: '4' }]),
    nowIso,
  );

  // Seed quiz_sessions & quiz_items
  db.prepare(
    `INSERT INTO quiz_sessions (id, book_id, scope_kind, allowed_chapter_ids_json, lenses_json, item_count, status, created_at, updated_at)
     VALUES ('qs_1', ?, 'selected_chapters', ?, '["boundary_failure"]', 1, 'active', ?, ?)`,
  ).run(bookId, JSON.stringify([ch2.id]), nowIso, nowIso);

  db.prepare(
    `INSERT INTO quiz_items (
       id, quiz_session_id, book_id, item_index, lens,
       target_object_ids_json, target_cluster_ids_json,
       stem_json, evidence_anchors_json, jump_cards_json, created_at
     ) VALUES ('qi_1', 'qs_1', ?, 0, 'boundary_failure', '["ko_2"]', '["cl_2"]', '{}', ?, ?, ?)`,
  ).run(
    bookId,
    JSON.stringify([{ physicalPage: 3, printedPage: '3' }]),
    JSON.stringify([{ bookId, physicalPage: 4, printedPage: '4' }]),
    nowIso,
  );

  // Seed reading_progress pointing at p.4
  db.prepare(
    `INSERT INTO reading_progress (
       book_id, current_physical_page, current_chapter_id, updated_at
     ) VALUES (?, 4, ?, ?)`,
  ).run(bookId, ch2.id, nowIso);

  return {
    db,
    dataDir,
    bookId,
    otherBookId,
    epubAbsPath: absBookPath.absolutePath,
    nowIso: '2026-12-27T12:05:00.000Z',
  };
}

describe('shiftAnchorsJson', () => {
  it('shifts physicalPage >= afterPage recursively, respects targetBookId, and ignores invalid JSON', () => {
    expect(shiftAnchorsJson(null, 3, 1)).toBeNull();
    expect(shiftAnchorsJson('not-json', 3, 1)).toBe('not-json');
    expect(
      shiftAnchorsJson(
        JSON.stringify([{ physicalPage: 2 }, { physicalPage: 3 }]),
        3,
        0,
      ),
    ).toBe(JSON.stringify([{ physicalPage: 2 }, { physicalPage: 3 }]));

    const mixed = JSON.stringify({
      nested: [
        { bookId: 'b1', physicalPage: 2, printedPage: '2' },
        { bookId: 'b1', physicalPage: 3, printedPage: '3' },
        { bookId: 'b2', physicalPage: 4, printedPage: '4' },
      ],
    });
    const shifted = JSON.parse(
      shiftAnchorsJson(mixed, 3, 1, { targetBookId: 'b1' })!,
    );
    expect(shifted.nested).toEqual([
      { bookId: 'b1', physicalPage: 2, printedPage: '2' },
      { bookId: 'b1', physicalPage: 4, printedPage: '4' },
      { bookId: 'b2', physicalPage: 4, printedPage: '4' },
    ]);
  });
});

describe('reparseEpubSpine two-phase large-offset transactional shift', () => {
  it('expands Spine 1 (delta = +1) without UNIQUE constraint errors and shifts all trailing tables & JSON anchors by +1 with exact quote offsets', () => {
    const initialEpub = buildThreeSpineEpub({
      spine1BodyHtml: `<h1>第一章 引言</h1><p>第一章保留锚点句。${repeatSeed('甲', 900)}</p><p>第一章第二页将被删除句。${repeatSeed('丁', 900)}</p>`,
    });
    const fixture = setupBookFixture(initialEpub);
    const { db, dataDir, bookId, otherBookId, nowIso } = fixture;

    // Force Spine 1 into 3 pages (p.1..3) by lowering targetPageChars
    const result = reparseEpubSpine({
      db,
      dataDir,
      bookId,
      spineItemId: 's1',
      targetPageChars: 750,
      nowIso,
    });

    expect(result.delta).toBe(1);
    expect(result.oldSpineStartPage).toBe(1);
    expect(result.oldSpineEndPage).toBe(2);
    expect(result.newSpinePageCount).toBe(3);
    expect(result.bookPageCount).toBe(6);

    const bookRow = db
      .prepare('SELECT page_count FROM books WHERE id = ?')
      .get(bookId) as { page_count: number };
    expect(bookRow.page_count).toBe(6);

    // Check spine layout: s1=1,2,3; s2=4,5; s3=6
    const pages = db
      .prepare(
        `SELECT physical_page, spine_item_id, canonical_text
         FROM book_pages WHERE book_id = ? AND layer_type = 'native'
         ORDER BY physical_page ASC`,
      )
      .all(bookId) as Array<{
      physical_page: number;
      spine_item_id: string;
      canonical_text: string;
    }>;
    expect(pages.map((p) => [p.physical_page, p.spine_item_id])).toEqual([
      [1, 's1'],
      [2, 's1'],
      [3, 's1'],
      [4, 's2'],
      [5, 's2'],
      [6, 's3'],
    ]);

    // Verify all notes remain anchored and slice(startOffset, endOffset) === quote 100%
    const notes = db
      .prepare(
        `SELECT id, physical_page, start_offset, end_offset, quote, anchor_status
         FROM notes WHERE book_id = ? ORDER BY id ASC`,
      )
      .all(bookId) as Array<{
      id: string;
      physical_page: number;
      start_offset: number;
      end_offset: number;
      quote: string;
      anchor_status: string;
    }>;
    const byId = new Map(notes.map((n) => [n.id, n]));
    expect(byId.get('n_s2_p3')!.physical_page).toBe(4);
    expect(byId.get('n_s2_p4')!.physical_page).toBe(5);
    for (const note of notes) {
      expect(note.anchor_status).toBe('anchored');
      const page = pages.find((p) => p.physical_page === note.physical_page)!;
      expect(
        page.canonical_text.slice(note.start_offset, note.end_offset),
      ).toBe(note.quote);
    }

    // Chapters shifted cleanly
    const chapters = db
      .prepare(
        `SELECT chapter_index, start_physical_page, end_physical_page, prep_start_physical_page, prep_end_physical_page
         FROM book_chapters WHERE book_id = ? ORDER BY chapter_index ASC`,
      )
      .all(bookId) as Array<{
      chapter_index: number;
      start_physical_page: number;
      end_physical_page: number;
      prep_start_physical_page: number;
      prep_end_physical_page: number;
    }>;
    expect(chapters).toEqual([
      {
        chapter_index: 0,
        start_physical_page: 1,
        end_physical_page: 3,
        prep_start_physical_page: 1,
        prep_end_physical_page: 3,
      },
      {
        chapter_index: 1,
        start_physical_page: 4,
        end_physical_page: 5,
        prep_start_physical_page: 4,
        prep_end_physical_page: 5,
      },
      {
        chapter_index: 2,
        start_physical_page: 6,
        end_physical_page: 6,
        prep_start_physical_page: 6,
        prep_end_physical_page: 6,
      },
    ]);

    // Reading units shifted
    const units = db
      .prepare(
        `SELECT id, start_physical_page, end_physical_page, start_anchor_json, end_anchor_json FROM reading_units WHERE book_id = ? ORDER BY id`,
      )
      .all(bookId);
    expect(units).toEqual([
      {
        id: 'u_1',
        start_physical_page: 1,
        end_physical_page: 3,
        start_anchor_json: JSON.stringify({ physicalPage: 1 }),
        end_anchor_json: JSON.stringify({ physicalPage: 2 }),
      },
      {
        id: 'u_2',
        start_physical_page: 4,
        end_physical_page: 5,
        start_anchor_json: JSON.stringify({ physicalPage: 4 }),
        end_anchor_json: JSON.stringify({ physicalPage: 5 }),
      },
    ]);

    // Media assets for Spine 2 shifted from 3 -> 4
    const s2Assets = db
      .prepare(
        `SELECT asset_kind, physical_page FROM book_media_assets WHERE book_id = ? ORDER BY asset_kind`,
      )
      .all(bookId) as Array<{ asset_kind: string; physical_page: number }>;
    expect(s2Assets.every((a) => a.physical_page === 4)).toBe(true);

    // JSON anchors shifted +1 across all active tables
    const ko = db
      .prepare(`SELECT anchors_json FROM knowledge_objects WHERE id = 'ko_2'`)
      .get() as { anchors_json: string };
    expect(JSON.parse(ko.anchors_json)).toEqual([
      { physicalPage: 4, printedPage: '4', quote: '反馈回路' },
      { physicalPage: 5, printedPage: '5', quote: '负反馈' },
    ]);

    const ke = db
      .prepare(
        `SELECT evidence_anchor_json FROM knowledge_edges WHERE id = 'ke_2'`,
      )
      .get() as { evidence_anchor_json: string };
    expect(JSON.parse(ke.evidence_anchor_json)).toEqual({
      physicalPage: 4,
      printedPage: '4',
      quote: '核心机制',
    });

    const cl = db
      .prepare(`SELECT anchors_json FROM argument_clusters WHERE id = 'cl_2'`)
      .get() as { anchors_json: string };
    expect(JSON.parse(cl.anchors_json)).toEqual([
      { physicalPage: 5, printedPage: '5', quote: '系统稳定' },
    ]);

    const q = db
      .prepare(`SELECT evidence_anchors_json FROM questions WHERE id = 'q_2'`)
      .get() as { evidence_anchors_json: string };
    expect(JSON.parse(q.evidence_anchors_json)).toEqual([
      { physicalPage: 5, printedPage: '5', quote: '系统稳定' },
    ]);

    const prep = db
      .prepare(
        `SELECT pre_reading_map_json FROM chapter_prep_states WHERE book_id = ?`,
      )
      .get(bookId) as { pre_reading_map_json: string };
    expect(JSON.parse(prep.pre_reading_map_json).anchors).toEqual([
      { physicalPage: 4, printedPage: '4' },
    ]);

    const lessonRow = db
      .prepare(
        `SELECT companion_lesson_json FROM chapter_prep_states WHERE book_id = ?`,
      )
      .get(bookId) as { companion_lesson_json: string };
    const lesson = JSON.parse(lessonRow.companion_lesson_json) as {
      orderedClusterIds: string[];
      clusters: Record<
        string,
        {
          dilemmaCase: {
            anchor: {
              physicalPage: number;
              printedPage: string;
              quote: string;
            };
          };
          unitBeatGuides: Array<{
            anchor: {
              physicalPage: number;
              printedPage: string;
              quote: string;
            };
          }>;
        }
      >;
    };
    expect(lesson.orderedClusterIds).toEqual(['cl_2']);
    expect(lesson.clusters.cl_2?.dilemmaCase.anchor).toEqual({
      physicalPage: 4,
      printedPage: '4',
      quote: '反馈回路',
    });
    expect(lesson.clusters.cl_2?.unitBeatGuides[0]?.anchor).toEqual({
      physicalPage: 5,
      printedPage: '5',
      quote: '负反馈',
    });

    const cmBook = db
      .prepare(`SELECT jump_cards_json FROM chat_messages WHERE id = 'cm_book'`)
      .get() as { jump_cards_json: string };
    expect(JSON.parse(cmBook.jump_cards_json)).toEqual([
      { bookId, physicalPage: 4, printedPage: '4', label: 'p.3' },
      { bookId, physicalPage: 5, printedPage: '5', label: 'p.4' },
    ]);

    const companionMessage = db
      .prepare(
        `SELECT structured_payload_json, cursor_snapshot_json
         FROM companion_messages WHERE id = 'cmx_1'`,
      )
      .get() as {
      structured_payload_json: string;
      cursor_snapshot_json: string;
    };
    expect(JSON.parse(companionMessage.structured_payload_json)).toMatchObject({
      readingTask: {
        startPhysicalPage: 4,
        endPhysicalPage: 5,
        startAnchor: { physicalPage: 4, printedPage: '4' },
        endAnchor: { physicalPage: 5, printedPage: '5' },
      },
      jumpCards: [
        {
          physicalPage: 4,
          printedPage: '4',
          targetHashUrl: `#/books/${bookId}/read?page=4&startOffset=1&endOffset=5&layerType=native`,
        },
      ],
      takeaway: { anchorPage: 4 },
    });
    expect(JSON.parse(companionMessage.cursor_snapshot_json)).toMatchObject({
      physicalPage: 4,
    });

    // Library-scoped thread must shift ONLY targetBookId, leaving otherBookId untouched!
    const cmLib = db
      .prepare(`SELECT jump_cards_json FROM chat_messages WHERE id = 'cm_lib'`)
      .get() as { jump_cards_json: string };
    expect(JSON.parse(cmLib.jump_cards_json)).toEqual([
      { bookId, physicalPage: 4, printedPage: '4', label: '本书 p.3' },
      {
        bookId: otherBookId,
        physicalPage: 3,
        printedPage: '3',
        label: '他书 p.3',
      },
    ]);

    const cpm = db
      .prepare(
        `SELECT evidence_anchors_json FROM checkpoint_messages WHERE id = 'cpm_1'`,
      )
      .get() as { evidence_anchors_json: string };
    expect(JSON.parse(cpm.evidence_anchors_json)).toEqual([
      { physicalPage: 5, printedPage: '5' },
    ]);

    const qi = db
      .prepare(
        `SELECT evidence_anchors_json, jump_cards_json FROM quiz_items WHERE id = 'qi_1'`,
      )
      .get() as { evidence_anchors_json: string; jump_cards_json: string };
    expect(JSON.parse(qi.evidence_anchors_json)).toEqual([
      { physicalPage: 4, printedPage: '4' },
    ]);
    expect(JSON.parse(qi.jump_cards_json)).toEqual([
      { bookId, physicalPage: 5, printedPage: '5' },
    ]);

    // Reading progress shifted 4 -> 5
    const progress = db
      .prepare(
        `SELECT current_physical_page FROM reading_progress WHERE book_id = ?`,
      )
      .get(bookId) as { current_physical_page: number };
    expect(progress.current_physical_page).toBe(5);

    // book_chunks IDs & physical_page shifted cleanly, zero FK violations
    const chunkRows = db
      .prepare(
        `SELECT id, physical_page FROM book_chunks WHERE book_id = ? ORDER BY physical_page ASC, chunk_index ASC`,
      )
      .all(bookId) as Array<{ id: string; physical_page: number }>;
    expect(chunkRows.length).toBeGreaterThanOrEqual(6);
    for (const row of chunkRows) {
      expect(row.id.startsWith(`${bookId}:${row.physical_page}:native:`)).toBe(
        true,
      );
    }
    expect(db.prepare('PRAGMA foreign_key_check;').all()).toEqual([]);
  });

  it('contracts Spine 1 (delta = -1), shifts trailing pages/JSON by -1, re-anchors surviving note, and degrades removed quote to needs_reanchor with zero note loss', () => {
    const initialEpub = buildThreeSpineEpub({
      spine1BodyHtml: `<h1>第一章 引言</h1><p>第一章保留锚点句。${repeatSeed('甲', 900)}</p><p>第一章第二页将被删除句。${repeatSeed('丁', 900)}</p>`,
    });
    const fixture = setupBookFixture(initialEpub);
    const { db, dataDir, bookId, epubAbsPath, nowIso } = fixture;

    // Rewrite EPUB with Spine 1 shrunk to 1 page and the second paragraph removed
    const shrunkEpub = buildThreeSpineEpub({
      spine1BodyHtml: `<h1>第一章 引言</h1><p>前置新增短语。第一章保留锚点句。${repeatSeed('甲', 400)}</p>`,
    });
    writeFileSync(epubAbsPath, shrunkEpub);

    const result = reparseEpubSpine({
      db,
      dataDir,
      bookId,
      spineItemId: 's1',
      nowIso,
    });

    expect(result.delta).toBe(-1);
    expect(result.newSpinePageCount).toBe(1);
    expect(result.bookPageCount).toBe(4);
    expect(result.reanchoredNotesCount).toBe(1);
    expect(result.needsReanchorCount).toBe(1);

    const pages = db
      .prepare(
        `SELECT physical_page, spine_item_id, canonical_text
         FROM book_pages WHERE book_id = ? AND layer_type = 'native'
         ORDER BY physical_page ASC`,
      )
      .all(bookId) as Array<{
      physical_page: number;
      spine_item_id: string;
      canonical_text: string;
    }>;
    expect(pages.map((p) => [p.physical_page, p.spine_item_id])).toEqual([
      [1, 's1'],
      [2, 's2'],
      [3, 's2'],
      [4, 's3'],
    ]);

    const notes = db
      .prepare(
        `SELECT id, physical_page, start_offset, end_offset, quote, anchor_status
         FROM notes WHERE book_id = ? ORDER BY id ASC`,
      )
      .all(bookId) as Array<{
      id: string;
      physical_page: number;
      start_offset: number;
      end_offset: number;
      quote: string;
      anchor_status: string;
    }>;
    expect(notes).toHaveLength(4);
    const byId = new Map(notes.map((n) => [n.id, n]));

    // Surviving Spine 1 note re-anchored cleanly despite prefix shift!
    const kept = byId.get('n_s1_p1')!;
    expect(kept.anchor_status).toBe('anchored');
    expect(kept.physical_page).toBe(1);
    expect(
      pages[0]!.canonical_text.slice(kept.start_offset, kept.end_offset),
    ).toBe(kept.quote);

    // Removed Spine 1 note preserved verbatim, clamped to page 1, needs_reanchor
    const removed = byId.get('n_s1_p2')!;
    expect(removed.anchor_status).toBe('needs_reanchor');
    expect(removed.physical_page).toBe(1);
    expect(removed.quote).toBe('第一章第二页将被删除句');

    // Trailing Spine 2 notes shifted -1 accurately
    expect(byId.get('n_s2_p3')!.physical_page).toBe(2);
    expect(byId.get('n_s2_p4')!.physical_page).toBe(3);

    const chapters = db
      .prepare(
        `SELECT chapter_index, start_physical_page, end_physical_page
         FROM book_chapters WHERE book_id = ? ORDER BY chapter_index ASC`,
      )
      .all(bookId);
    expect(chapters).toEqual([
      { chapter_index: 0, start_physical_page: 1, end_physical_page: 1 },
      { chapter_index: 1, start_physical_page: 2, end_physical_page: 3 },
      { chapter_index: 2, start_physical_page: 4, end_physical_page: 4 },
    ]);

    const ko = db
      .prepare(`SELECT anchors_json FROM knowledge_objects WHERE id = 'ko_2'`)
      .get() as { anchors_json: string };
    expect(JSON.parse(ko.anchors_json)).toEqual([
      { physicalPage: 2, printedPage: '2', quote: '反馈回路' },
      { physicalPage: 3, printedPage: '3', quote: '负反馈' },
    ]);

    const lessonRow = db
      .prepare(
        `SELECT companion_lesson_json FROM chapter_prep_states WHERE book_id = ?`,
      )
      .get(bookId) as { companion_lesson_json: string };
    const lesson = JSON.parse(lessonRow.companion_lesson_json) as {
      clusters: Record<
        string,
        {
          dilemmaCase: {
            anchor: {
              physicalPage: number;
              printedPage: string;
              quote: string;
            };
          };
          unitBeatGuides: Array<{
            anchor: {
              physicalPage: number;
              printedPage: string;
              quote: string;
            };
          }>;
        }
      >;
    };
    expect(lesson.clusters.cl_2?.dilemmaCase.anchor).toEqual({
      physicalPage: 2,
      printedPage: '2',
      quote: '反馈回路',
    });
    expect(lesson.clusters.cl_2?.unitBeatGuides[0]?.anchor).toEqual({
      physicalPage: 3,
      printedPage: '3',
      quote: '负反馈',
    });

    const cmBook = db
      .prepare(`SELECT jump_cards_json FROM chat_messages WHERE id = 'cm_book'`)
      .get() as { jump_cards_json: string };
    expect(JSON.parse(cmBook.jump_cards_json)).toEqual([
      { bookId, physicalPage: 2, printedPage: '2', label: 'p.3' },
      { bookId, physicalPage: 3, printedPage: '3', label: 'p.4' },
    ]);

    const companionMessage = db
      .prepare(
        `SELECT structured_payload_json, cursor_snapshot_json
         FROM companion_messages WHERE id = 'cmx_1'`,
      )
      .get() as {
      structured_payload_json: string;
      cursor_snapshot_json: string;
    };
    expect(JSON.parse(companionMessage.structured_payload_json)).toMatchObject({
      readingTask: {
        startPhysicalPage: 2,
        endPhysicalPage: 3,
        startAnchor: { physicalPage: 2, printedPage: '2' },
        endAnchor: { physicalPage: 3, printedPage: '3' },
      },
      jumpCards: [
        {
          physicalPage: 2,
          printedPage: '2',
          targetHashUrl: `#/books/${bookId}/read?page=2&startOffset=1&endOffset=5&layerType=native`,
        },
      ],
      takeaway: { anchorPage: 2 },
    });
    expect(JSON.parse(companionMessage.cursor_snapshot_json)).toMatchObject({
      physicalPage: 2,
    });

    const progress = db
      .prepare(
        `SELECT current_physical_page FROM reading_progress WHERE book_id = ?`,
      )
      .get(bookId) as { current_physical_page: number };
    expect(progress.current_physical_page).toBe(3);
  });
});
