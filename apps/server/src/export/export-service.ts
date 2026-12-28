import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  formatDualPageLabel,
  type AnchorStatus,
  type BookExportJsonResponse,
  type BookFileFormat,
  type BookTakeawayItem,
  type Clock,
  type LibraryExportJson,
  type NoteCategory,
  type NoteType,
  type ReadingMode,
  type TakeawayKind,
} from '@qiandu/shared';
import { readBookTakeaways } from '../cognitive/book-takeaways-service.ts';
import { readBookGraph } from '../cognitive/graph-service.ts';
import { LibraryServiceError } from '../library/book-service.ts';
import type { DataDirLayout } from '../storage/data-dir.ts';
import { writeExportZip, type ExportZipEntry } from './export-zip.ts';

export interface ExportContext {
  readonly db: DatabaseSync;
  readonly dataDir: DataDirLayout;
  readonly clock: Clock;
}

interface ExportAssetFile {
  readonly relativePath: string;
  readonly bytes: Buffer;
}

interface PreparedBookExport {
  readonly safeTitle: string;
  readonly markdown: string;
  readonly assets: readonly ExportAssetFile[];
  readonly json: BookExportJsonResponse;
}

const TAKEAWAY_GROUP_LABELS: readonly {
  readonly kind: TakeawayKind;
  readonly heading: string;
}[] = [
  { kind: 'if_then', heading: '行动意图（If-Then）' },
  { kind: 'belief_reversal', heading: '认知反转' },
  { kind: 'synthesis', heading: '全书/分部收官统合' },
  { kind: 'insight', heading: '体悟卡片' },
];

const CATEGORY_LABELS: Readonly<Record<NoteCategory, string>> = {
  thought: '想法',
  question: '疑问',
  disagree: '存疑',
  connection: '关联',
};

function stripUnsafeFilenameChars(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || '<>:"/\\|?*'.includes(ch)) {
      out += '-';
    } else {
      out += ch;
    }
  }
  return out;
}

function sanitizePathSegment(raw: string, fallback: string): string {
  const cleaned = stripUnsafeFilenameChars(raw)
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 80)
    .trim();
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned;
}

function sanitizeCropFilename(rawName: string): string | null {
  const base = basename(rawName.replace(/\\/g, '/'));
  if (!base || base === '.' || base === '..' || base.includes('\0')) {
    return null;
  }
  if (!/\.png$/i.test(base)) {
    return null;
  }
  const stem = base.slice(0, -4).replace(/[^A-Za-z0-9._-]+/g, '-');
  const trimmed = stem.replace(/^[.-]+|[.-]+$/g, '');
  if (!trimmed) {
    return null;
  }
  return `${trimmed.slice(0, 80)}.png`;
}

function yamlDoubleQuote(value: string): string {
  let out = '"';
  for (const ch of value) {
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\0') out += '\\u0000';
    else if (ch === '\u2028') out += '\\u2028';
    else if (ch === '\u2029') out += '\\u2029';
    else out += ch;
  }
  return `${out}"`;
}

function formatBlockquote(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line.length > 0 ? `> ${line}` : '>'))
    .join('\n');
}

function escapeClosingDetails(text: string): string {
  return text.replace(/<\/details>/gi, '&lt;/details&gt;');
}

function isInsideDir(baseDir: string, candidate: string): boolean {
  const rel = relative(baseDir, candidate);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function readSafeCropPng(
  dataDir: DataDirLayout,
  bookId: string,
  cropImagePath: string,
): { readonly originalFilename: string; readonly bytes: Buffer } | null {
  const expectedPrefix = `derived/crops/${bookId}/`;
  const normalized = cropImagePath.replace(/\\/g, '/');
  if (!normalized.startsWith(expectedPrefix)) {
    return null;
  }
  const filePart = normalized.slice(expectedPrefix.length);
  if (
    !filePart ||
    filePart.includes('/') ||
    filePart.includes('..') ||
    filePart.includes('\0') ||
    !/\.png$/i.test(filePart)
  ) {
    return null;
  }

  let cropsDirAbs: string;
  let candidateAbs: string;
  try {
    cropsDirAbs = dataDir.resolveRelative(
      'derived',
      'crops',
      bookId,
    ).absolutePath;
    candidateAbs = dataDir.resolveRelative(
      'derived',
      'crops',
      bookId,
      filePart,
    ).absolutePath;
  } catch {
    return null;
  }

  try {
    const stat = lstatSync(candidateAbs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    const realBase = realpathSync(cropsDirAbs);
    const realFile = realpathSync(candidateAbs);
    if (!isInsideDir(realBase, realFile)) {
      return null;
    }
    return { originalFilename: filePart, bytes: readFileSync(realFile) };
  } catch {
    return null;
  }
}

function parseRegionBox(raw: string | null): {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
} | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.x === 'number' &&
      typeof obj.y === 'number' &&
      typeof obj.w === 'number' &&
      typeof obj.h === 'number' &&
      Number.isFinite(obj.x) &&
      Number.isFinite(obj.y) &&
      Number.isFinite(obj.w) &&
      Number.isFinite(obj.h)
    ) {
      return { x: obj.x, y: obj.y, w: obj.w, h: obj.h };
    }
    return null;
  } catch {
    return null;
  }
}

function formatMasteryStatus(
  obj: {
    readonly status: string;
    readonly masteryScore: number | null;
    readonly retrievability: number | null;
    readonly needsRelearn: boolean;
    readonly exempt: boolean;
    readonly dueAt: string | null;
  },
  lastRating: string | null,
): string {
  const parts: string[] = [];
  if (obj.needsRelearn) {
    parts.push('待重学');
  } else if (obj.exempt) {
    parts.push('顺延豁免');
  }
  const score = obj.retrievability ?? obj.masteryScore;
  if (score !== null) {
    parts.push(`回忆概率 ${Math.round(score * 100)}%`);
  } else if (obj.status === 'candidate') {
    parts.push('未评估');
  } else if (obj.status === 'paused_quota') {
    parts.push('配额暂停');
  } else if (obj.status === 'disabled') {
    parts.push('已停用');
  } else if (!obj.needsRelearn) {
    parts.push('待首轮复习');
  }
  if (lastRating) {
    parts.push(`上次自评 ${lastRating}`);
  }
  if (obj.dueAt) {
    parts.push(`下次到期 ${obj.dueAt.slice(0, 10)}`);
  }
  return parts.join(' · ');
}

function prepareBookExport(
  ctx: ExportContext,
  bookId: string,
  exportedAt: string,
): PreparedBookExport {
  const { db, dataDir, clock } = ctx;
  const bookRow = db
    .prepare(
      `SELECT id, title, original_filename, reading_mode, cognitive_archetype,
              sub_genre, file_format, page_count, page_offset, reading_goal,
              created_at, updated_at
       FROM books
       WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(bookId) as
    | {
        id: string;
        title: string;
        original_filename: string;
        reading_mode: ReadingMode;
        cognitive_archetype: string;
        sub_genre: string;
        file_format: BookFileFormat;
        page_count: number;
        page_offset: number | null;
        reading_goal: string | null;
        created_at: string;
        updated_at: string;
      }
    | undefined;

  if (!bookRow) {
    throw new LibraryServiceError({
      statusCode: 404,
      code: 'NOT_FOUND',
      message: `Book not found: ${bookId}`,
    });
  }

  const chapterRows = db
    .prepare(
      `SELECT id, chapter_index, title, level, start_physical_page, end_physical_page,
              start_printed_page, end_printed_page, section_kind, prep_enabled
       FROM book_chapters
       WHERE book_id = ?
       ORDER BY chapter_index ASC, id ASC`,
    )
    .all(bookId) as Array<{
    id: string;
    chapter_index: number;
    title: string;
    level: number;
    start_physical_page: number;
    end_physical_page: number;
    start_printed_page: string;
    end_printed_page: string;
    section_kind: string;
    prep_enabled: number;
  }>;

  const noteRows = db
    .prepare(
      `SELECT n.id, n.type, n.body, n.category, n.anchor_kind, n.anchor_status,
              n.chapter_id, n.physical_page, n.printed_page, n.start_offset,
              n.end_offset, n.quote, n.region_box_json, n.crop_image_path,
              n.created_at, n.updated_at,
              d.category AS draft_category, d.title AS draft_title,
              d.summary AS draft_summary, d.model_display_name AS draft_model,
              d.created_at AS draft_created_at, d.updated_at AS draft_updated_at
       FROM notes n
       LEFT JOIN note_ai_drafts d ON d.note_id = n.id AND d.book_id = n.book_id
       WHERE n.book_id = ? AND n.deleted_at IS NULL
       ORDER BY CASE WHEN n.physical_page IS NULL THEN 1 ELSE 0 END ASC,
                n.physical_page ASC,
                CASE WHEN n.start_offset IS NULL THEN 1 ELSE 0 END ASC,
                n.start_offset ASC,
                n.created_at ASC,
                n.id ASC`,
    )
    .all(bookId) as Array<{
    id: string;
    type: NoteType;
    body: string;
    category: NoteCategory | null;
    anchor_kind: 'quote' | 'chapter' | 'book' | 'region';
    anchor_status: AnchorStatus;
    chapter_id: string | null;
    physical_page: number | null;
    printed_page: string | null;
    start_offset: number | null;
    end_offset: number | null;
    quote: string | null;
    region_box_json: string | null;
    crop_image_path: string | null;
    created_at: string;
    updated_at: string;
    draft_category: 'question' | 'disagree' | null;
    draft_title: string | null;
    draft_summary: string | null;
    draft_model: string | null;
    draft_created_at: string | null;
    draft_updated_at: string | null;
  }>;

  const synthesisRows = db
    .prepare(
      `SELECT id, scope_kind, part_chapter_id, status, bridge_attempt_text,
              bridge_feedback_md, saved_note_id, created_at, updated_at
       FROM book_syntheses
       WHERE book_id = ?
       ORDER BY updated_at DESC, id ASC`,
    )
    .all(bookId) as Array<{
    id: string;
    scope_kind: 'book' | 'part';
    part_chapter_id: string | null;
    status: 'active' | 'completed';
    bridge_attempt_text: string | null;
    bridge_feedback_md: string | null;
    saved_note_id: string | null;
    created_at: string;
    updated_at: string;
  }>;

  const reviewMetaRows = db
    .prepare(
      `SELECT knowledge_object_id, last_rating, is_stabilized, consecutive_easy, updated_at
       FROM review_items
       WHERE book_id = ?`,
    )
    .all(bookId) as Array<{
    knowledge_object_id: string;
    last_rating: string | null;
    is_stabilized: number;
    consecutive_easy: number;
    updated_at: string;
  }>;
  const reviewMetaByObj = new Map(
    reviewMetaRows.map((row) => [row.knowledge_object_id, row]),
  );

  // Reuse authoritative domain services
  const takeaways = readBookTakeaways(db, bookId);
  const graph = readBookGraph({ db, clock }, bookId);

  // Deduplicate and verify region crop PNG assets safely inside <dataDir>/derived/crops/<bookId>/
  const assets: ExportAssetFile[] = [];
  const usedAssetNames = new Set<string>();
  const sourcePathToAssetPath = new Map<string, string>();
  const noteAssetPath = new Map<string, string | null>();

  for (const row of noteRows) {
    if (row.anchor_kind !== 'region' || !row.crop_image_path) {
      noteAssetPath.set(row.id, null);
      continue;
    }
    const existing = sourcePathToAssetPath.get(row.crop_image_path);
    if (existing !== undefined) {
      noteAssetPath.set(row.id, existing);
      continue;
    }
    const loaded = readSafeCropPng(dataDir, bookId, row.crop_image_path);
    if (!loaded) {
      noteAssetPath.set(row.id, null);
      continue;
    }
    const baseSafeName = sanitizeCropFilename(loaded.originalFilename);
    if (!baseSafeName) {
      noteAssetPath.set(row.id, null);
      continue;
    }
    let uniqueName = baseSafeName;
    if (usedAssetNames.has(uniqueName)) {
      const stem = baseSafeName.slice(0, -4);
      let suffix = 2;
      while (usedAssetNames.has(`${stem}-${suffix}.png`)) {
        suffix += 1;
      }
      uniqueName = `${stem}-${suffix}.png`;
    }
    usedAssetNames.add(uniqueName);
    const relPath = `assets/${uniqueName}`;
    sourcePathToAssetPath.set(row.crop_image_path, relPath);
    noteAssetPath.set(row.id, relPath);
    assets.push({ relativePath: relPath, bytes: loaded.bytes });
  }

  // Explicit whitelisted JSON representation
  const exportedBook: BookExportJsonResponse['book'] = {
    id: bookRow.id,
    title: bookRow.title,
    originalFilename: bookRow.original_filename,
    readingMode: bookRow.reading_mode,
    cognitiveArchetype: bookRow.cognitive_archetype,
    subGenre: bookRow.sub_genre,
    fileFormat: bookRow.file_format,
    pageCount: bookRow.page_count,
    pageOffset: bookRow.page_offset,
    readingGoal: bookRow.reading_goal,
    createdAt: bookRow.created_at,
    updatedAt: bookRow.updated_at,
  };

  const exportedChapters: BookExportJsonResponse['chapters'] = chapterRows.map(
    (ch) => ({
      id: ch.id,
      chapterIndex: ch.chapter_index,
      title: ch.title,
      level: ch.level,
      startPhysicalPage: ch.start_physical_page,
      endPhysicalPage: ch.end_physical_page,
      startPrintedPage: ch.start_printed_page,
      endPrintedPage: ch.end_printed_page,
      sectionKind: ch.section_kind,
      prepEnabled: ch.prep_enabled === 1,
    }),
  );

  const exportedTakeaways: readonly BookTakeawayItem[] = takeaways.items.map(
    (item) => ({
      id: item.id,
      schemaVer: 1,
      kind: item.kind,
      title: item.title,
      body: item.body,
      source: {
        chapterId: item.source.chapterId,
        objectIds: [...item.source.objectIds],
        noteId: item.source.noteId,
        anchorPage: item.source.anchorPage,
      },
      chapterTitle: item.chapterTitle,
      createdAt: item.createdAt,
    }),
  );

  const exportedNotes: BookExportJsonResponse['notes'] = noteRows.map(
    (row) => ({
      id: row.id,
      type: row.type,
      body: row.body,
      category: row.category,
      anchorKind: row.anchor_kind,
      anchorStatus: row.anchor_status,
      chapterId: row.chapter_id,
      physicalPage: row.physical_page,
      printedPage: row.printed_page,
      startOffset: row.start_offset,
      endOffset: row.end_offset,
      quote: row.quote,
      regionBox: parseRegionBox(row.region_box_json),
      assetPath: noteAssetPath.get(row.id) ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      aiDraft:
        row.draft_title !== null &&
        row.draft_summary !== null &&
        row.draft_category !== null &&
        row.draft_created_at !== null &&
        row.draft_updated_at !== null
          ? {
              category: row.draft_category,
              title: row.draft_title,
              summary: row.draft_summary,
              modelDisplayName: row.draft_model,
              createdAt: row.draft_created_at,
              updatedAt: row.draft_updated_at,
            }
          : null,
    }),
  );

  const exportedClusters: BookExportJsonResponse['knowledgeStructure']['clusters'] =
    graph.clusters.map((cluster) => ({
      id: cluster.id,
      chapterId: cluster.chapterId,
      clusterSeq: cluster.clusterSeq,
      claim: cluster.claim,
      importance: cluster.importance,
      childObjectIds: [...cluster.childObjectIds],
      stale: cluster.stale,
      isOrphaned: cluster.isOrphaned,
      coverageRatio: cluster.coverage,
    }));

  const exportedObjects: BookExportJsonResponse['knowledgeStructure']['objects'] =
    graph.objects.map((obj) => ({
      id: obj.id,
      chapterId: obj.chapterId,
      chapterSeq: obj.chapterSeq,
      objectType: obj.objectType,
      statement: obj.statement,
      status: obj.status,
      importance: obj.importance,
      isOrphaned: obj.isOrphaned,
    }));

  const exportedEdges: BookExportJsonResponse['knowledgeStructure']['edges'] =
    graph.edges.map((edge) => ({
      id: edge.id,
      layer: edge.layer,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      edgeType: edge.edgeType,
    }));

  const exportedReviewStates: BookExportJsonResponse['reviewStates'] =
    graph.objects
      .filter((obj) => reviewMetaByObj.has(obj.id))
      .map((obj) => {
        const meta = reviewMetaByObj.get(obj.id)!;
        return {
          knowledgeObjectId: obj.id,
          status: obj.status,
          dueAt: obj.dueAt,
          postponedUntilAt: obj.postponedUntilAt,
          lastVerdict: obj.lastVerdict,
          lastRating: meta.last_rating,
          retrievability: obj.retrievability,
          masteryScore: obj.masteryScore,
          masteryColor: obj.masteryColor,
          needsRelearn: obj.needsRelearn,
          exempt: obj.exempt,
          isStabilized: meta.is_stabilized === 1,
          consecutiveEasy: meta.consecutive_easy,
          updatedAt: meta.updated_at,
        };
      });

  const exportedSyntheses: BookExportJsonResponse['syntheses'] =
    synthesisRows.map((syn) => ({
      id: syn.id,
      scopeKind: syn.scope_kind,
      partChapterId: syn.part_chapter_id,
      status: syn.status,
      bridgeAttemptText: syn.bridge_attempt_text,
      bridgeFeedbackMd: syn.bridge_feedback_md,
      savedNoteId: syn.saved_note_id,
      createdAt: syn.created_at,
      updatedAt: syn.updated_at,
    }));

  const json: BookExportJsonResponse = {
    schemaVer: 1,
    exportedAt,
    book: exportedBook,
    chapters: exportedChapters,
    takeaways: exportedTakeaways,
    notes: exportedNotes,
    knowledgeStructure: {
      clusters: exportedClusters,
      objects: exportedObjects,
      edges: exportedEdges,
    },
    reviewStates: exportedReviewStates,
    syntheses: exportedSyntheses,
  };

  // Render Obsidian Markdown
  const lines: string[] = [];
  lines.push('---');
  lines.push(`title: ${yamlDoubleQuote(bookRow.title)}`);
  lines.push(`reading_mode: ${bookRow.reading_mode}`);
  lines.push(`archetype: ${bookRow.cognitive_archetype}`);
  lines.push(`format: ${bookRow.file_format}`);
  lines.push(`exported_at: ${yamlDoubleQuote(exportedAt)}`);
  lines.push('tags:');
  lines.push('  - qiandu-export');
  lines.push('---');
  lines.push('');
  lines.push(`# ${bookRow.title}`);
  lines.push('');

  // Mandatory first ## heading: 我的本书收获清单
  lines.push('## 我的本书收获清单');
  lines.push('');
  if (exportedTakeaways.length === 0) {
    lines.push('_暂无已沉淀的收获条目_');
    lines.push('');
  } else {
    for (const group of TAKEAWAY_GROUP_LABELS) {
      const groupItems = exportedTakeaways.filter(
        (item) => item.kind === group.kind,
      );
      if (groupItems.length === 0) continue;
      lines.push(`### ${group.heading}`);
      lines.push('');
      for (const item of groupItems) {
        const metaParts: string[] = [];
        if (item.chapterTitle) metaParts.push(item.chapterTitle);
        if (item.source.anchorPage !== null) {
          metaParts.push(
            formatDualPageLabel(
              item.source.anchorPage,
              null,
              bookRow.page_offset,
            ),
          );
        }
        const metaSuffix =
          metaParts.length > 0 ? `（${metaParts.join(' · ')}）` : '';
        const titlePrefix =
          item.title.trim().length > 0 && item.title.trim() !== group.heading
            ? `**${item.title.trim()}**：`
            : '';
        lines.push(`- ${titlePrefix}${item.body}${metaSuffix}`);
      }
      lines.push('');
    }
  }

  // Per-chapter notes & highlights
  const notesByChapter = new Map<
    string | null,
    (typeof exportedNotes)[number][]
  >();
  for (const note of exportedNotes) {
    const key = note.chapterId;
    const bucket = notesByChapter.get(key) ?? [];
    bucket.push(note);
    notesByChapter.set(key, bucket);
  }

  const chapterGroups: Array<{
    readonly heading: string;
    readonly items: readonly (typeof exportedNotes)[number][];
  }> = [];
  for (const chapter of exportedChapters) {
    const items = notesByChapter.get(chapter.id);
    if (items && items.length > 0) {
      chapterGroups.push({ heading: chapter.title, items });
    }
  }
  const unchapteredIds = new Set(exportedChapters.map((c) => c.id));
  const orphanNotes = exportedNotes.filter(
    (note) => note.chapterId === null || !unchapteredIds.has(note.chapterId),
  );
  if (orphanNotes.length > 0) {
    chapterGroups.push({ heading: '未归章笔记', items: orphanNotes });
  }

  for (const group of chapterGroups) {
    lines.push(`## ${group.heading}`);
    lines.push('');
    for (const note of group.items) {
      const headerParts: string[] = [];
      if (note.category) {
        headerParts.push(`[${CATEGORY_LABELS[note.category]}]`);
      } else if (note.type === 'insight') {
        headerParts.push('[体悟]');
      }
      if (note.physicalPage !== null) {
        headerParts.push(
          formatDualPageLabel(
            note.physicalPage,
            note.printedPage,
            bookRow.page_offset,
          ),
        );
      }
      if (note.anchorStatus === 'needs_reanchor') {
        headerParts.push('⚠️ [位置待重绑 · 原文引文已完整保留]');
      }
      if (headerParts.length > 0) {
        lines.push(`**${headerParts.join(' · ')}**`);
        lines.push('');
      }
      if (note.anchorKind === 'region') {
        if (note.assetPath) {
          const pdfLabel =
            note.physicalPage !== null
              ? `PDF 第 ${note.physicalPage} 页`
              : '区域';
          lines.push(`![框选截图 · ${pdfLabel}](${note.assetPath})`);
        } else {
          lines.push('⚠️ [框选截图文件缺失]');
        }
        lines.push('');
      }
      if (note.quote) {
        lines.push(formatBlockquote(note.quote));
        lines.push('');
      }
      if (note.body.trim().length > 0) {
        lines.push(note.body.trim());
        lines.push('');
      }
      if (note.aiDraft) {
        lines.push('<details>');
        lines.push('<summary>🤖 AI 伴读参考草稿（非读者亲笔）</summary>');
        lines.push('');
        lines.push(`**${escapeClosingDetails(note.aiDraft.title)}**`);
        lines.push('');
        lines.push(escapeClosingDetails(note.aiDraft.summary));
        lines.push('');
        lines.push('</details>');
        lines.push('');
      }
    }
  }

  // Final section for cognitive books with prepared knowledge structure
  if (
    bookRow.reading_mode === 'cognitive' &&
    (graph.clusters.length > 0 || graph.objects.length > 0)
  ) {
    lines.push('## 核心论点与掌握度摘要');
    lines.push('');
    const objectById = new Map(graph.objects.map((obj) => [obj.id, obj]));
    const clusteredObjectIds = new Set<string>();
    const chapterTitleById = new Map(
      exportedChapters.map((c) => [c.id, c.title]),
    );
    const clustersByChapter = new Map<
      string,
      (typeof graph.clusters)[number][]
    >();
    for (const cluster of graph.clusters) {
      const list = clustersByChapter.get(cluster.chapterId) ?? [];
      list.push(cluster);
      clustersByChapter.set(cluster.chapterId, list);
    }

    for (const chapter of exportedChapters) {
      const chapterClusters = clustersByChapter.get(chapter.id);
      if (!chapterClusters || chapterClusters.length === 0) continue;
      lines.push(`### ${chapterTitleById.get(chapter.id) ?? chapter.title}`);
      lines.push('');
      chapterClusters.forEach((cluster, index) => {
        lines.push(`#### 论点 ${index + 1}：${cluster.claim}`);
        lines.push('');
        for (const childId of cluster.childObjectIds) {
          const obj = objectById.get(childId);
          if (!obj) continue;
          clusteredObjectIds.add(obj.id);
          const status = formatMasteryStatus(
            obj,
            reviewMetaByObj.get(obj.id)?.last_rating ?? null,
          );
          lines.push(`- ${obj.statement}（${status}）`);
        }
        lines.push('');
      });
    }

    const standalone = graph.objects.filter(
      (obj) => !clusteredObjectIds.has(obj.id),
    );
    if (standalone.length > 0) {
      lines.push('### 其他知识点');
      lines.push('');
      for (const obj of standalone) {
        const status = formatMasteryStatus(
          obj,
          reviewMetaByObj.get(obj.id)?.last_rating ?? null,
        );
        lines.push(`- ${obj.statement}（${status}）`);
      }
      lines.push('');
    }
  }

  return {
    safeTitle: sanitizePathSegment(
      bookRow.title,
      `book-${bookRow.id.slice(0, 8)}`,
    ),
    markdown: `${lines.join('\n').trimEnd()}\n`,
    assets,
    json,
  };
}

export function exportBookMarkdownBundle(
  ctx: ExportContext,
  bookId: string,
  requestedBundle?: 'zip' | 'md',
): {
  readonly kind: 'zip' | 'md';
  readonly filename: string;
  readonly contentType: string;
  readonly body: Buffer;
} {
  const exportedAt = ctx.clock.toIsoString();
  const prepared = prepareBookExport(ctx, bookId, exportedAt);
  const useZip =
    requestedBundle === 'zip' ||
    (requestedBundle === undefined && prepared.assets.length > 0);

  if (useZip) {
    const entries: ExportZipEntry[] = [
      { path: `${prepared.safeTitle}.md`, content: prepared.markdown },
      ...prepared.assets.map((asset) => ({
        path: asset.relativePath,
        content: asset.bytes,
        store: true,
      })),
    ];
    return {
      kind: 'zip',
      filename: `${prepared.safeTitle}-obsidian.zip`,
      contentType: 'application/zip',
      body: writeExportZip(entries),
    };
  }

  return {
    kind: 'md',
    filename: `${prepared.safeTitle}.md`,
    contentType: 'text/markdown; charset=utf-8',
    body: Buffer.from(prepared.markdown, 'utf8'),
  };
}

export function exportBookJsonBundle(
  ctx: ExportContext,
  bookId: string,
): {
  readonly filename: string;
  readonly payload: BookExportJsonResponse;
} {
  const exportedAt = ctx.clock.toIsoString();
  const prepared = prepareBookExport(ctx, bookId, exportedAt);
  return {
    filename: `${prepared.safeTitle}.json`,
    payload: prepared.json,
  };
}

export function exportLibraryZipBundle(ctx: ExportContext): {
  readonly filename: string;
  readonly body: Buffer;
} {
  const exportedAt = ctx.clock.toIsoString();
  const bookRows = ctx.db
    .prepare(
      `SELECT id
       FROM books
       WHERE deleted_at IS NULL
       ORDER BY updated_at DESC, id ASC`,
    )
    .all() as Array<{ id: string }>;

  const entries: ExportZipEntry[] = [];
  const booksJson: BookExportJsonResponse[] = [];
  const usedFolders = new Set<string>();

  for (const row of bookRows) {
    const prepared = prepareBookExport(ctx, row.id, exportedAt);
    booksJson.push(prepared.json);

    let folder = prepared.safeTitle;
    if (usedFolders.has(folder)) {
      folder = sanitizePathSegment(
        `${prepared.safeTitle}-${row.id.slice(0, 8)}`,
        `book-${row.id}`,
      );
      let counter = 2;
      while (usedFolders.has(folder)) {
        folder = `${prepared.safeTitle}-${counter}`;
        counter += 1;
      }
    }
    usedFolders.add(folder);

    entries.push({
      path: `books/${folder}/${prepared.safeTitle}.md`,
      content: prepared.markdown,
    });
    for (const asset of prepared.assets) {
      entries.push({
        path: `books/${folder}/${asset.relativePath}`,
        content: asset.bytes,
        store: true,
      });
    }
  }

  const libraryJson: LibraryExportJson = {
    schemaVer: 1,
    exportedAt,
    bookCount: booksJson.length,
    books: booksJson,
  };

  const allEntries: ExportZipEntry[] = [
    { path: 'library.json', content: JSON.stringify(libraryJson, null, 2) },
    ...entries,
  ];

  return {
    filename: 'qiandu-library.zip',
    body: writeExportZip(allEntries),
  };
}
