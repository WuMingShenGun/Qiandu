import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  NOTE_CATEGORIES,
  OFFLINE_SNAPSHOT_DEFAULT_LIMIT,
  OFFLINE_SNAPSHOT_MAX_LIMIT,
  assertAnswerMode,
  canonicalizeAnchorText,
  computeRetrievability,
  relocateQuoteAnchor,
  type AnchorStatus,
  type BookOfflinePackResponse,
  type Clock,
  type FsrsCardState,
  type FsrsRating,
  type NoteAnchor,
  type NoteCategory,
  type NoteCategorySource,
  type NoteRecord,
  type NoteType,
  type OfflineCreateNoteAction,
  type OfflineMentalReviewAction,
  type OfflinePackPageBlock,
  type OfflineReplayItemResult,
  type OfflineReplayResponse,
  type QuoteAnchor,
  type RegionAnchor,
  type ReviewOfflineSnapshotItem,
  type ReviewOfflineSnapshotResponse,
  type SemanticBlock,
  type TextLayerType,
} from '@qiandu/shared';
import { ACTIVE_CHAPTER_SQL } from '../cognitive/active-chapter-sql.ts';
import { createFsrsWriteService } from '../cognitive/fsrs-write-service.ts';
import { visibleL2Sql } from '../cognitive/graph-corrections-sql.ts';
import { withImmediateTransaction } from '../db/database.ts';
import {
  LibraryServiceError,
  type BookService,
} from '../library/book-service.ts';
import { rebuildBookPageBlocks } from '../library/pdf-reflow-builder.ts';
import type { NoteBackgroundAiService } from '../notes/note-background-ai-service.ts';
import { cropUrl } from '../notes/region-crop-service.ts';

interface OfflineSyncServiceDeps {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  readonly bookService: BookService;
  readonly noteBackground?: NoteBackgroundAiService | null;
}

export interface OfflineSyncService {
  getBookOfflinePack(bookId: string): BookOfflinePackResponse;
  getReviewOfflineSnapshot(limit?: number): ReviewOfflineSnapshotResponse;
  replayOfflineActions(items: readonly unknown[]): OfflineReplayResponse;
}

interface StoredPackBlockRow {
  readonly physical_page: number;
  readonly layer_type: TextLayerType;
  readonly printed_page: string | null;
  readonly canonical_text: string | null;
  readonly char_count: number | null;
  readonly has_visual_figures: number;
  readonly has_stitched_next_prefix: number;
  readonly skipped_head_end_offset: number;
  readonly blocks_json: string;
}

interface OfflineNoteRow {
  readonly id: string;
  readonly book_id: string;
  readonly type: NoteType;
  readonly body: string;
  readonly category: NoteCategory | null;
  readonly category_source: NoteCategorySource | null;
  readonly anchor_kind: 'quote' | 'chapter' | 'book' | 'region';
  readonly region_box_json: string | null;
  readonly crop_image_path: string | null;
  readonly physical_page: number | null;
  readonly printed_page: string | null;
  readonly layer_type: TextLayerType | null;
  readonly start_offset: number | null;
  readonly end_offset: number | null;
  readonly quote: string | null;
  readonly context_before: string | null;
  readonly context_after: string | null;
  readonly chapter_id: string | null;
  readonly anchor_status: AnchorStatus;
  readonly created_at: string;
  readonly updated_at: string;
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function mapOfflineNoteRow(row: OfflineNoteRow): NoteRecord {
  let anchor: NoteAnchor;
  if (row.anchor_kind === 'quote') {
    anchor = {
      kind: 'quote',
      physicalPage: row.physical_page!,
      printedPage: row.printed_page!,
      layerType: row.layer_type!,
      startOffset: row.start_offset!,
      endOffset: row.end_offset!,
      quote: row.quote!,
      contextBefore: row.context_before ?? '',
      contextAfter: row.context_after ?? '',
    };
  } else if (row.anchor_kind === 'chapter' && row.chapter_id !== null) {
    anchor = { kind: 'chapter', chapterId: row.chapter_id };
  } else if (row.anchor_kind === 'region' && row.physical_page !== null) {
    const regionBox: RegionAnchor['regionBox'] = JSON.parse(
      row.region_box_json!,
    );
    anchor = {
      kind: 'region',
      physicalPage: row.physical_page,
      regionBox,
      ...(row.chapter_id ? { chapterId: row.chapter_id } : {}),
    };
  } else {
    anchor = { kind: 'book' };
  }

  return {
    id: row.id,
    bookId: row.book_id,
    type: row.type,
    body: row.body,
    category: row.category,
    categorySource: row.category_source ?? (row.category ? 'manual' : null),
    aiDraft: null,
    anchor,
    regionBox: anchor.kind === 'region' ? anchor.regionBox : null,
    cropImageUrl: row.crop_image_path
      ? cropUrl(row.book_id, row.crop_image_path.split('/').at(-1)!)
      : null,
    anchorStatus: row.anchor_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function backfillLegacyPdfBlocksIfNeeded(
  db: DatabaseSync,
  bookId: string,
  nowIso: string,
): void {
  const layerCounts = db
    .prepare(
      `SELECT p.layer_type,
              COUNT(*) AS page_count,
              (SELECT COUNT(*) FROM book_page_blocks b
                WHERE b.book_id = p.book_id AND b.layer_type = p.layer_type) AS block_count
       FROM book_pages p
       WHERE p.book_id = ?
       GROUP BY p.layer_type`,
    )
    .all(bookId) as unknown as Array<{
    readonly layer_type: TextLayerType;
    readonly page_count: number;
    readonly block_count: number;
  }>;

  for (const row of layerCounts) {
    if (row.page_count > 0 && row.block_count !== row.page_count) {
      rebuildBookPageBlocks(db, bookId, {
        layer: row.layer_type,
        updatedAt: nowIso,
      });
    }
  }
}

const NOTE_CATEGORY_SET: ReadonlySet<string> = new Set(NOTE_CATEGORIES);
const FSRS_RATING_SET: ReadonlySet<string> = new Set([
  'again',
  'hard',
  'good',
  'easy',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseCreateNoteAction(raw: unknown): OfflineCreateNoteAction | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.actionType !== 'create_note') return null;
  if (
    !isNonEmptyString(raw.requestId) ||
    !isNonEmptyString(raw.noteId) ||
    !isNonEmptyString(raw.bookId) ||
    !isNonEmptyString(raw.createdAt)
  ) {
    return null;
  }
  const type = raw.type;
  if (type !== 'highlight' && type !== 'margin') return null;
  const body = typeof raw.body === 'string' ? raw.body : '';
  const chapterId =
    typeof raw.chapterId === 'string' && raw.chapterId.trim().length > 0
      ? raw.chapterId.trim()
      : null;
  const category =
    typeof raw.category === 'string' && NOTE_CATEGORY_SET.has(raw.category)
      ? (raw.category as NoteCategory)
      : undefined;

  if (!isPlainRecord(raw.anchor)) return null;
  const anchorKind = raw.anchor.kind;
  if (anchorKind === 'quote') {
    const physicalPage = raw.anchor.physicalPage;
    const layerType = raw.anchor.layerType;
    const startOffset = raw.anchor.startOffset;
    const endOffset = raw.anchor.endOffset;
    const quote = raw.anchor.quote;
    if (
      typeof physicalPage !== 'number' ||
      !Number.isFinite(physicalPage) ||
      (layerType !== 'native' && layerType !== 'ocr') ||
      typeof startOffset !== 'number' ||
      !Number.isFinite(startOffset) ||
      typeof endOffset !== 'number' ||
      !Number.isFinite(endOffset) ||
      typeof quote !== 'string'
    ) {
      return null;
    }
    return {
      actionType: 'create_note',
      requestId: raw.requestId.trim(),
      noteId: raw.noteId.trim(),
      bookId: raw.bookId.trim(),
      chapterId,
      type,
      ...(category !== undefined ? { category } : {}),
      body,
      anchor: {
        kind: 'quote',
        physicalPage: Math.trunc(physicalPage),
        layerType,
        startOffset: Math.trunc(startOffset),
        endOffset: Math.trunc(endOffset),
        quote,
        contextBefore:
          typeof raw.anchor.contextBefore === 'string'
            ? raw.anchor.contextBefore
            : '',
        contextAfter:
          typeof raw.anchor.contextAfter === 'string'
            ? raw.anchor.contextAfter
            : '',
        ...(typeof raw.anchor.printedPage === 'string'
          ? { printedPage: raw.anchor.printedPage }
          : {}),
      },
      createdAt: raw.createdAt,
    };
  }
  if (anchorKind === 'chapter') {
    return {
      actionType: 'create_note',
      requestId: raw.requestId.trim(),
      noteId: raw.noteId.trim(),
      bookId: raw.bookId.trim(),
      chapterId,
      type,
      ...(category !== undefined ? { category } : {}),
      body,
      anchor: {
        kind: 'chapter',
        chapterId:
          typeof raw.anchor.chapterId === 'string' &&
          raw.anchor.chapterId.trim().length > 0
            ? raw.anchor.chapterId.trim()
            : chapterId,
        physicalPage:
          typeof raw.anchor.physicalPage === 'number' &&
          Number.isFinite(raw.anchor.physicalPage)
            ? Math.trunc(raw.anchor.physicalPage)
            : null,
      },
      createdAt: raw.createdAt,
    };
  }
  if (anchorKind === 'book') {
    return {
      actionType: 'create_note',
      requestId: raw.requestId.trim(),
      noteId: raw.noteId.trim(),
      bookId: raw.bookId.trim(),
      chapterId,
      type,
      ...(category !== undefined ? { category } : {}),
      body,
      anchor: {
        kind: 'book',
        physicalPage:
          typeof raw.anchor.physicalPage === 'number' &&
          Number.isFinite(raw.anchor.physicalPage)
            ? Math.trunc(raw.anchor.physicalPage)
            : null,
      },
      createdAt: raw.createdAt,
    };
  }
  return null;
}

function parseMentalReviewAction(
  raw: unknown,
): OfflineMentalReviewAction | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.actionType !== 'mental_review') return null;
  if (
    !isNonEmptyString(raw.requestId) ||
    !isNonEmptyString(raw.objectId) ||
    !isNonEmptyString(raw.bookId) ||
    !isNonEmptyString(raw.offlineReviewedAt) ||
    !isNonEmptyString(raw.localDay)
  ) {
    return null;
  }
  if (
    typeof raw.expectedStateVersion !== 'number' ||
    !Number.isInteger(raw.expectedStateVersion) ||
    raw.expectedStateVersion < 0
  ) {
    return null;
  }
  if (typeof raw.rating !== 'string' || !FSRS_RATING_SET.has(raw.rating)) {
    return null;
  }
  if (
    typeof raw.tzOffsetMinutes !== 'number' ||
    !Number.isFinite(raw.tzOffsetMinutes)
  ) {
    return null;
  }
  if (!Number.isFinite(Date.parse(raw.offlineReviewedAt))) {
    return null;
  }
  const chapterId =
    typeof raw.chapterId === 'string' && raw.chapterId.trim().length > 0
      ? raw.chapterId.trim()
      : null;
  return {
    actionType: 'mental_review',
    requestId: raw.requestId.trim(),
    objectId: raw.objectId.trim(),
    bookId: raw.bookId.trim(),
    chapterId,
    expectedStateVersion: raw.expectedStateVersion,
    rating: raw.rating as FsrsRating,
    offlineReviewedAt: raw.offlineReviewedAt,
    localDay: raw.localDay.trim(),
    tzOffsetMinutes: Math.trunc(raw.tzOffsetMinutes),
    ...(typeof raw.questionSnapshotJson === 'string'
      ? { questionSnapshotJson: raw.questionSnapshotJson }
      : {}),
  };
}

function normalizeQuestionSnapshotJson(raw: string | undefined): string {
  if (!raw) return '{}';
  try {
    JSON.parse(raw);
    return raw;
  } catch {
    return '{}';
  }
}

export function createOfflineSyncService(
  deps: OfflineSyncServiceDeps,
): OfflineSyncService {
  const { db, clock, bookService, noteBackground } = deps;
  const fsrsWriter = createFsrsWriteService(db);

  function getBookOfflinePack(bookId: string): BookOfflinePackResponse {
    const book = bookService.getBook(bookId);
    if (book.importStatus !== 'readable') {
      throw new LibraryServiceError({
        statusCode: 409,
        code: 'SUBMISSION_CONFLICT',
        message: '书籍尚未解析完成，无法打包离线随身包。',
      });
    }

    const packedAt = clock.toIsoString();
    if (book.fileFormat === 'pdf') {
      backfillLegacyPdfBlocksIfNeeded(db, bookId, packedAt);
    }

    const chapters = bookService.getBookChapters(bookId);

    const blockRows = db
      .prepare(
        `SELECT b.physical_page, b.layer_type,
                p.printed_page, p.canonical_text, p.char_count,
                COALESCE(p.has_visual_figures, 0) AS has_visual_figures,
                b.has_stitched_next_prefix, b.skipped_head_end_offset, b.blocks_json
         FROM book_page_blocks b
         LEFT JOIN book_pages p
           ON p.book_id = b.book_id
          AND p.physical_page = b.physical_page
          AND p.layer_type = b.layer_type
         WHERE b.book_id = ?
         ORDER BY b.physical_page ASC,
                  CASE b.layer_type WHEN 'native' THEN 0 ELSE 1 END ASC`,
      )
      .all(bookId) as unknown as StoredPackBlockRow[];

    const byPage = new Map<number, OfflinePackPageBlock>();
    for (const row of blockRows) {
      const existing = byPage.get(row.physical_page);
      if (existing && row.layer_type === 'ocr' && (row.char_count ?? 0) <= 0) {
        continue;
      }
      byPage.set(row.physical_page, {
        physicalPage: row.physical_page,
        layerType: row.layer_type,
        printedPage: row.printed_page ?? String(row.physical_page),
        canonicalText: row.canonical_text ?? '',
        hasVisualFigures: row.has_visual_figures === 1,
        hasStitchedNextPrefix: row.has_stitched_next_prefix === 1,
        skippedHeadEndOffset: row.skipped_head_end_offset,
        blocks: parseJsonArray<SemanticBlock>(row.blocks_json),
      });
    }

    const pageBlocks = Array.from(byPage.values()).sort(
      (a, b) => a.physicalPage - b.physicalPage,
    );

    const footnoteRows = db
      .prepare(
        `SELECT logical_key, footnote_text
         FROM book_media_assets
         WHERE book_id = ? AND asset_kind = 'footnote' AND footnote_text IS NOT NULL
         ORDER BY physical_page ASC, id ASC`,
      )
      .all(bookId) as unknown as Array<{
      readonly logical_key: string;
      readonly footnote_text: string;
    }>;

    const footnotes: Record<string, string> = {};
    for (const row of footnoteRows) {
      footnotes[row.logical_key] = row.footnote_text;
    }

    const noteRows = db
      .prepare(
        `SELECT id, book_id, type, body, category, category_source,
                anchor_kind, region_box_json, crop_image_path,
                physical_page, printed_page, layer_type,
                start_offset, end_offset, quote, context_before, context_after,
                chapter_id, anchor_status, created_at, updated_at
         FROM notes
         WHERE book_id = ? AND deleted_at IS NULL
         ORDER BY COALESCE(physical_page, 999999) ASC,
                  COALESCE(start_offset, 999999) ASC,
                  created_at ASC`,
      )
      .all(bookId) as unknown as OfflineNoteRow[];

    return {
      book,
      chapters,
      pageBlocks,
      footnotes,
      notes: noteRows.map(mapOfflineNoteRow),
      packedAt,
    };
  }

  function getReviewOfflineSnapshot(
    limit: number = OFFLINE_SNAPSHOT_DEFAULT_LIMIT,
  ): ReviewOfflineSnapshotResponse {
    const safeLimit = Math.max(
      1,
      Math.min(OFFLINE_SNAPSHOT_MAX_LIMIT, Math.trunc(limit)),
    );
    const snapshotAt = clock.toIsoString();

    const settings = db
      .prepare(
        `SELECT vacation_paused_at, target_retention FROM runtime_settings WHERE id = 1`,
      )
      .get() as
      | {
          readonly vacation_paused_at: string | null;
          readonly target_retention: number;
        }
      | undefined;

    if (settings && settings.vacation_paused_at !== null) {
      return { items: [], snapshotAt };
    }
    const targetRetention = settings?.target_retention ?? 0.8;

    // Strictly read-only query: NEVER touches review_leases or review_reservations.
    const rows = db
      .prepare(
        `SELECT k.id AS object_id,
                k.book_id AS book_id,
                b.title AS book_title,
                k.chapter_id AS chapter_id,
                ch.title AS chapter_title,
                k.statement AS statement,
                k.anchors_json AS anchors_json,
                k.state_version AS state_version,
                i.fsrs_state_json AS fsrs_state_json
         FROM knowledge_objects k
         JOIN books b ON b.id = k.book_id
         JOIN review_items i ON i.knowledge_object_id = k.id AND i.book_id = k.book_id
         LEFT JOIN book_chapters ch ON ch.id = k.chapter_id AND ch.book_id = k.book_id
         WHERE b.deleted_at IS NULL
           AND b.reading_mode = 'cognitive'
           AND k.is_orphaned = 0
           AND k.status = 'scheduled'
           AND (k.chapter_id IS NULL OR (${ACTIVE_CHAPTER_SQL}))
           AND ${visibleL2Sql('k')}
           AND i.due_at <= ?
           AND (i.postponed_until_at IS NULL OR i.postponed_until_at <= ?)
         ORDER BY i.due_at ASC, k.id ASC`,
      )
      .all(snapshotAt, snapshotAt) as unknown as Array<{
      readonly object_id: string;
      readonly book_id: string;
      readonly book_title: string;
      readonly chapter_id: string | null;
      readonly chapter_title: string | null;
      readonly statement: string;
      readonly anchors_json: string;
      readonly state_version: number;
      readonly fsrs_state_json: string;
    }>;

    const findQuestion = db.prepare(
      `SELECT stem, answer_points_json, evidence_anchors_json
       FROM questions q
       WHERE q.book_id = ?
         AND q.qc_status = 'passed'
         AND q.question_type IN ('single_checkpoint', 'cluster_checkpoint')
         AND EXISTS (
           SELECT 1 FROM json_each(q.coverage_object_ids_json) cov
           WHERE cov.value = ?
         )
       ORDER BY
         CASE WHEN q.question_type = 'single_checkpoint' THEN 0 ELSE 1 END ASC,
         q.question_version DESC,
         q.id ASC
       LIMIT 1`,
    );

    const items: ReviewOfflineSnapshotItem[] = [];
    for (const row of rows) {
      if (items.length >= safeLimit) break;

      let fsrsState: FsrsCardState;
      try {
        fsrsState = JSON.parse(row.fsrs_state_json) as FsrsCardState;
      } catch {
        continue;
      }

      if (fsrsState.lastReview !== null && fsrsState.stability > 0) {
        const retrievability = computeRetrievability(fsrsState, snapshotAt);
        if (retrievability !== null && retrievability > targetRetention) {
          continue;
        }
      }

      const objectAnchors = parseJsonArray<QuoteAnchor>(row.anchors_json);
      const qRow = findQuestion.get(row.book_id, row.object_id) as
        | {
            readonly stem: string;
            readonly answer_points_json: string;
            readonly evidence_anchors_json: string;
          }
        | undefined;

      const parsedPoints = qRow
        ? parseJsonArray<{ objectId: string; text: string }>(
            qRow.answer_points_json,
          ).filter((pt) => pt.objectId === row.object_id)
        : [];
      const parsedEvidence = qRow
        ? parseJsonArray<QuoteAnchor>(qRow.evidence_anchors_json)
        : [];

      items.push({
        objectId: row.object_id,
        bookId: row.book_id,
        bookTitle: row.book_title,
        chapterId: row.chapter_id,
        chapterTitle: row.chapter_title,
        statement: row.statement,
        currentStateVersion: Number(row.state_version),
        currentLastReview: fsrsState.lastReview ?? null,
        fsrsState,
        questionStem: qRow?.stem ?? '请回忆这一部分的核心观点和依据。',
        answerPoints:
          parsedPoints.length > 0
            ? parsedPoints
            : [{ objectId: row.object_id, text: row.statement }],
        evidenceAnchors:
          parsedEvidence.length > 0 ? parsedEvidence : objectAnchors,
      });
    }

    return { items, snapshotAt };
  }

  function replayCreateNoteInSavepoint(
    item: OfflineCreateNoteAction,
    scheduleAi: Array<{ noteId: string; bookId: string }>,
  ): OfflineReplayItemResult {
    // 1. Idempotency check scoped to book_id by client_request_id or note id
    const existing = db
      .prepare(
        `SELECT id FROM notes WHERE book_id = ? AND (client_request_id = ? OR id = ?) LIMIT 1`,
      )
      .get(item.bookId, item.requestId, item.noteId) as
      { readonly id: string } | undefined;
    if (existing) {
      return {
        requestId: item.requestId,
        actionType: 'create_note',
        itemStatus: 'duplicate_ack',
        noteId: existing.id,
      };
    }

    // 2. Active book existence check
    const bookRow = db
      .prepare(
        `SELECT id, page_count FROM books WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(item.bookId) as
      { readonly id: string; readonly page_count: number } | undefined;
    if (!bookRow) {
      return {
        requestId: item.requestId,
        actionType: 'create_note',
        itemStatus: 'missing_skipped',
      };
    }

    const body = item.body.trim();
    const category = item.category ?? null;
    const categorySource: NoteCategorySource | null = category
      ? 'manual'
      : null;
    const createdAt = item.createdAt;

    if (item.anchor.kind === 'quote') {
      const anchor = item.anchor;
      const pages = db
        .prepare(
          `SELECT physical_page, printed_page, canonical_text
           FROM book_pages
           WHERE book_id = ? AND layer_type = ?
           ORDER BY physical_page ASC`,
        )
        .all(item.bookId, anchor.layerType) as unknown as Array<{
        readonly physical_page: number;
        readonly printed_page: string;
        readonly canonical_text: string;
      }>;

      const pagesByNum = new Map(pages.map((p) => [p.physical_page, p]));
      const maxLayerPage =
        pages.length > 0 ? pages[pages.length - 1]!.physical_page : 0;
      const maxAnyPageRow = db
        .prepare(
          `SELECT MAX(physical_page) AS max_page FROM book_pages WHERE book_id = ?`,
        )
        .get(item.bookId) as { readonly max_page: number | null } | undefined;
      const maxPage = Math.max(
        bookRow.page_count,
        maxLayerPage,
        maxAnyPageRow?.max_page ?? 0,
      );
      const clampedPage =
        maxPage > 0
          ? Math.max(1, Math.min(maxPage, anchor.physicalPage))
          : Math.max(1, anchor.physicalPage);

      const candidatePages: number[] = [];
      const pushCandidate = (pageNum: number) => {
        if (pagesByNum.has(pageNum) && !candidatePages.includes(pageNum)) {
          candidatePages.push(pageNum);
        }
      };
      pushCandidate(anchor.physicalPage);
      pushCandidate(clampedPage);
      pushCandidate(clampedPage - 1);
      pushCandidate(clampedPage + 1);

      // 3. Attempt exact slice + 4-stage anchor-engine relocation
      for (const pageNum of candidatePages) {
        const pageRow = pagesByNum.get(pageNum)!;
        const canonical = canonicalizeAnchorText(pageRow.canonical_text);
        if (canonical.length === 0 || anchor.quote.length === 0) {
          continue;
        }
        const relocated = relocateQuoteAnchor({
          anchor: {
            physicalPage: pageNum,
            printedPage: pageRow.printed_page,
            layerType: anchor.layerType,
            startOffset: anchor.startOffset,
            endOffset: anchor.endOffset,
            quote: anchor.quote,
            contextBefore: anchor.contextBefore,
            contextAfter: anchor.contextAfter,
          },
          pageCanonicalText: canonical,
          pageLayerType: anchor.layerType,
        });

        if (relocated.status === 'anchored') {
          db.prepare(
            `INSERT INTO notes (
               id, book_id, type, body, category, category_source,
               anchor_kind, physical_page, printed_page, layer_type,
               start_offset, end_offset, quote, context_before, context_after,
               anchor_status, client_request_id, created_at, updated_at
             ) VALUES (?, ?, 'margin', ?, ?, ?, 'quote', ?, ?, ?, ?, ?, ?, ?, ?, 'anchored', ?, ?, ?)`,
          ).run(
            item.noteId,
            item.bookId,
            body,
            category,
            categorySource,
            pageNum,
            pageRow.printed_page,
            anchor.layerType,
            relocated.startOffset,
            relocated.endOffset,
            anchor.quote,
            anchor.contextBefore,
            anchor.contextAfter,
            item.requestId,
            createdAt,
            createdAt,
          );
          if (body.length > 0) {
            scheduleAi.push({ noteId: item.noteId, bookId: item.bookId });
          }
          return {
            requestId: item.requestId,
            actionType: 'create_note',
            itemStatus: 'applied',
            noteId: item.noteId,
          };
        }
      }

      // 4. 4-level miss: soft insert with anchor_status='needs_reanchor' (NEVER 4xx!)
      if (anchor.quote.length >= 1) {
        const safeStart = Math.max(0, anchor.startOffset);
        const safeEnd = Math.max(safeStart + 1, anchor.endOffset);
        const safePrinted =
          pagesByNum.get(clampedPage)?.printed_page ??
          anchor.printedPage ??
          String(clampedPage);
        db.prepare(
          `INSERT INTO notes (
             id, book_id, type, body, category, category_source,
             anchor_kind, physical_page, printed_page, layer_type,
             start_offset, end_offset, quote, context_before, context_after,
             anchor_status, client_request_id, created_at, updated_at
           ) VALUES (?, ?, 'margin', ?, ?, ?, 'quote', ?, ?, ?, ?, ?, ?, ?, ?, 'needs_reanchor', ?, ?, ?)`,
        ).run(
          item.noteId,
          item.bookId,
          body,
          category,
          categorySource,
          clampedPage,
          safePrinted,
          anchor.layerType,
          safeStart,
          safeEnd,
          anchor.quote,
          anchor.contextBefore,
          anchor.contextAfter,
          item.requestId,
          createdAt,
          createdAt,
        );
      } else {
        db.prepare(
          `INSERT INTO notes (
             id, book_id, type, body, category, category_source,
             anchor_kind, physical_page, anchor_status,
             client_request_id, created_at, updated_at
           ) VALUES (?, ?, 'margin', ?, ?, ?, 'book', ?, 'needs_reanchor', ?, ?, ?)`,
        ).run(
          item.noteId,
          item.bookId,
          body,
          category,
          categorySource,
          clampedPage,
          item.requestId,
          createdAt,
          createdAt,
        );
      }
      if (body.length > 0) {
        scheduleAi.push({ noteId: item.noteId, bookId: item.bookId });
      }
      return {
        requestId: item.requestId,
        actionType: 'create_note',
        itemStatus: 'applied_reanchor',
        noteId: item.noteId,
      };
    }

    // Non-quote anchors: chapter or book
    const targetChapterId =
      item.anchor.kind === 'chapter'
        ? (item.anchor.chapterId ?? item.chapterId)
        : null;
    const validChapterRow = targetChapterId
      ? db
          .prepare(`SELECT id FROM book_chapters WHERE id = ? AND book_id = ?`)
          .get(targetChapterId, item.bookId)
      : undefined;

    if (item.anchor.kind === 'chapter' && validChapterRow) {
      db.prepare(
        `INSERT INTO notes (
           id, book_id, type, body, category, category_source,
           anchor_kind, chapter_id, anchor_status,
           client_request_id, created_at, updated_at
         ) VALUES (?, ?, 'margin', ?, ?, ?, 'chapter', ?, 'anchored', ?, ?, ?)`,
      ).run(
        item.noteId,
        item.bookId,
        body,
        category,
        categorySource,
        targetChapterId,
        item.requestId,
        createdAt,
        createdAt,
      );
    } else {
      db.prepare(
        `INSERT INTO notes (
           id, book_id, type, body, category, category_source,
           anchor_kind, anchor_status, client_request_id, created_at, updated_at
         ) VALUES (?, ?, 'margin', ?, ?, ?, 'book', 'anchored', ?, ?, ?)`,
      ).run(
        item.noteId,
        item.bookId,
        body,
        category,
        categorySource,
        item.requestId,
        createdAt,
        createdAt,
      );
    }
    if (body.length > 0) {
      scheduleAi.push({ noteId: item.noteId, bookId: item.bookId });
    }
    return {
      requestId: item.requestId,
      actionType: 'create_note',
      itemStatus: 'applied',
      noteId: item.noteId,
    };
  }

  function replayMentalReviewInSavepoint(
    item: OfflineMentalReviewAction,
    targetRetention: number,
    nowIso: string,
  ): OfflineReplayItemResult {
    // 1. Idempotency check by learning_events.request_id
    const existingEvent = db
      .prepare(`SELECT id FROM learning_events WHERE request_id = ? LIMIT 1`)
      .get(item.requestId);
    if (existingEvent) {
      return {
        requestId: item.requestId,
        actionType: 'mental_review',
        itemStatus: 'duplicate_ack',
      };
    }

    // 2. Object & active book existence check
    const row = db
      .prepare(
        `SELECT ko.id, ko.book_id, ko.chapter_id, ko.state_version AS object_version,
                ri.id AS review_item_id, ri.state_version AS item_version, ri.fsrs_state_json
         FROM knowledge_objects ko
         JOIN books b ON b.id = ko.book_id
         LEFT JOIN review_items ri ON ri.knowledge_object_id = ko.id AND ri.book_id = ko.book_id
         WHERE ko.id = ? AND ko.book_id = ? AND ko.is_orphaned = 0 AND b.deleted_at IS NULL`,
      )
      .get(item.objectId, item.bookId) as
      | {
          readonly id: string;
          readonly book_id: string;
          readonly chapter_id: string | null;
          readonly object_version: number;
          readonly review_item_id: string | null;
          readonly item_version: number | null;
          readonly fsrs_state_json: string | null;
        }
      | undefined;

    if (!row || !row.review_item_id || !row.fsrs_state_json) {
      return {
        requestId: item.requestId,
        actionType: 'mental_review',
        itemStatus: 'missing_skipped',
      };
    }

    let currentFsrs: FsrsCardState;
    try {
      currentFsrs = JSON.parse(row.fsrs_state_json) as FsrsCardState;
    } catch {
      return {
        requestId: item.requestId,
        actionType: 'mental_review',
        itemStatus: 'missing_skipped',
      };
    }

    const currentStateVersion = Number(row.object_version);
    const currentLastReview = currentFsrs.lastReview ?? null;
    const offlineMs = Date.parse(item.offlineReviewedAt);
    const currentLastMs = currentLastReview
      ? Date.parse(currentLastReview)
      : null;
    const isNewerThanLast = currentLastMs === null || offlineMs > currentLastMs;

    const requestedChapterId = item.chapterId ?? row.chapter_id;
    const safeChapterId = requestedChapterId
      ? ((
          db
            .prepare(
              `SELECT id FROM book_chapters WHERE id = ? AND book_id = ?`,
            )
            .get(requestedChapterId, row.book_id) as
            { readonly id: string } | undefined
        )?.id ?? null)
      : null;

    const eventId = `le_off_${randomUUID()}`;
    const answerMode = assertAnswerMode('mental_self_check');
    const questionSnapshotJson = normalizeQuestionSnapshotJson(
      item.questionSnapshotJson,
    );

    // 3. Matching version & strictly newer offlineReviewedAt -> advance FSRS
    if (currentStateVersion === item.expectedStateVersion && isNewerThanLast) {
      const written = fsrsWriter.writeOfflineMentalReviewInTx({
        bookId: row.book_id,
        objectId: row.id,
        eventId,
        rating: item.rating,
        offlineReviewedAt: item.offlineReviewedAt,
        localDay: item.localDay,
        targetRetention,
        expectedObjectVersion: currentStateVersion,
        expectedItemVersion: Number(row.item_version),
      });

      db.prepare(
        `INSERT INTO learning_events (
           id, book_id, chapter_id, object_ids_json, event_type, trigger_reason,
           question_snapshot_json, answer_mode, final_rating, rating_source,
           scheduler_before_json, scheduler_after_json, state_write,
           confirmed_at, request_id, started_at, submitted_at,
           local_day, tz_offset, created_at
         ) VALUES (?, ?, ?, ?, 'review', 'due', ?, ?, ?, 'user_self_rated', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        eventId,
        row.book_id,
        safeChapterId,
        JSON.stringify([row.id]),
        questionSnapshotJson,
        answerMode,
        item.rating,
        JSON.stringify({ [row.id]: written.before }),
        JSON.stringify({ [row.id]: written.after }),
        item.offlineReviewedAt,
        item.requestId,
        item.offlineReviewedAt,
        item.offlineReviewedAt,
        item.localDay,
        item.tzOffsetMinutes,
        nowIso,
      );

      return {
        requestId: item.requestId,
        actionType: 'mental_review',
        itemStatus: 'applied',
      };
    }

    // 4. Stale version or non-newer timestamp -> ZERO writes to review_items/knowledge_objects; audit state_write=0
    db.prepare(
      `INSERT INTO learning_events (
         id, book_id, chapter_id, object_ids_json, event_type, trigger_reason,
         question_snapshot_json, answer_mode, final_rating, rating_source,
         scheduler_before_json, scheduler_after_json, state_write,
         confirmed_at, request_id, started_at, submitted_at,
         local_day, tz_offset, created_at
       ) VALUES (?, ?, ?, ?, 'review', 'due', ?, ?, ?, 'user_self_rated', NULL, NULL, 0, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      eventId,
      row.book_id,
      safeChapterId,
      JSON.stringify([row.id]),
      questionSnapshotJson,
      answerMode,
      item.rating,
      item.offlineReviewedAt,
      item.requestId,
      item.offlineReviewedAt,
      item.offlineReviewedAt,
      item.localDay,
      item.tzOffsetMinutes,
      nowIso,
    );

    return {
      requestId: item.requestId,
      actionType: 'mental_review',
      itemStatus: 'superseded_ack',
    };
  }

  function replayOfflineActions(
    items: readonly unknown[],
  ): OfflineReplayResponse {
    const results: OfflineReplayItemResult[] = [];
    const scheduleAi: Array<{ noteId: string; bookId: string }> = [];
    const nowIso = clock.toIsoString();

    withImmediateTransaction(db, () => {
      const settings = db
        .prepare(`SELECT target_retention FROM runtime_settings WHERE id = 1`)
        .get() as { readonly target_retention: number } | undefined;
      const targetRetention = settings?.target_retention ?? 0.8;

      for (let i = 0; i < items.length; i += 1) {
        const rawItem = items[i];
        const savepointName = `sp_item_${i}`;
        db.exec(`SAVEPOINT ${savepointName}`);
        try {
          const noteAction = parseCreateNoteAction(rawItem);
          if (noteAction) {
            results.push(replayCreateNoteInSavepoint(noteAction, scheduleAi));
            db.exec(`RELEASE SAVEPOINT ${savepointName}`);
            continue;
          }

          const reviewAction = parseMentalReviewAction(rawItem);
          if (reviewAction) {
            results.push(
              replayMentalReviewInSavepoint(
                reviewAction,
                targetRetention,
                nowIso,
              ),
            );
            db.exec(`RELEASE SAVEPOINT ${savepointName}`);
            continue;
          }

          db.exec(`RELEASE SAVEPOINT ${savepointName}`);
          const fallbackReqId =
            isPlainRecord(rawItem) && typeof rawItem.requestId === 'string'
              ? rawItem.requestId
              : `invalid-${i}`;
          const fallbackActionType =
            isPlainRecord(rawItem) && rawItem.actionType === 'mental_review'
              ? 'mental_review'
              : 'create_note';
          results.push({
            requestId: fallbackReqId,
            actionType: fallbackActionType,
            itemStatus: 'missing_skipped',
          });
        } catch (err) {
          db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
          db.exec(`RELEASE SAVEPOINT ${savepointName}`);
          const fallbackReqId =
            isPlainRecord(rawItem) && typeof rawItem.requestId === 'string'
              ? rawItem.requestId
              : `error-${i}`;
          if (
            isPlainRecord(rawItem) &&
            rawItem.actionType === 'mental_review'
          ) {
            const errMessage =
              err instanceof Error ? err.message : String(err ?? '');
            const isVersionConflict = /version|conflict|stale/i.test(
              errMessage,
            );
            results.push({
              requestId: fallbackReqId,
              actionType: 'mental_review',
              itemStatus: isVersionConflict
                ? 'superseded_ack'
                : 'missing_skipped',
            });
          } else {
            results.push({
              requestId: fallbackReqId,
              actionType: 'create_note',
              itemStatus: 'missing_skipped',
            });
          }
        }
      }
    });

    for (const target of scheduleAi) {
      noteBackground?.schedule(target.noteId, target.bookId);
    }

    return { results };
  }

  return {
    getBookOfflinePack,
    getReviewOfflineSnapshot,
    replayOfflineActions,
  };
}
