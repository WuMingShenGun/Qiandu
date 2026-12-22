import type { DatabaseSync } from 'node:sqlite';
import type {
  Clock,
  PdfParagraph,
  PausePointSnapshot,
  ReadingMode,
  ReadingProgressRecord,
  UpdateReadingProgressRequest,
  VisiblePageRange,
} from '@qiandu/shared';
import { truncatePauseFirstSentence } from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { LibraryServiceError } from '../library/book-service.ts';

export interface SessionContext {
  db: DatabaseSync;
  clock: Clock;
}

export function sessionError(
  statusCode: 400 | 403 | 404 | 405 | 409 | 422,
  message: string,
): never {
  throw new LibraryServiceError({
    statusCode,
    message,
    code:
      statusCode === 409
        ? 'SUBMISSION_CONFLICT'
        : statusCode === 404
          ? 'NOT_FOUND'
          : 'VALIDATION_ERROR',
  });
}

export function activeBook(db: DatabaseSync, bookId: string) {
  const book = db
    .prepare(
      `SELECT reading_goal, reading_mode, created_at FROM books WHERE id=? AND deleted_at IS NULL`,
    )
    .get(bookId) as
    | {
        reading_goal: string | null;
        reading_mode: ReadingMode;
        created_at: string;
      }
    | undefined;
  return book ?? sessionError(404, 'Book not found.');
}

export function checkChapter(
  db: DatabaseSync,
  bookId: string,
  chapterId?: string | null,
  status: 404 | 422 = 422,
) {
  if (
    chapterId != null &&
    !db
      .prepare('SELECT 1 FROM book_chapters WHERE book_id=? AND id=?')
      .get(bookId, chapterId)
  )
    sessionError(status, 'Chapter does not belong to this book.');
}

export function createReadingProgressService({ db, clock }: SessionContext) {
  function getProgress(bookId: string): ReadingProgressRecord {
    const book = activeBook(db, bookId);
    const row = db
      .prepare(
        `SELECT book_id AS bookId, current_physical_page AS currentPhysicalPage,
      current_chapter_id AS currentChapterId, current_unit_id AS currentUnitId, last_stage AS lastStage,
      scroll_ratio AS scrollRatio, zoom, chapter_states_json AS chapterStates, updated_at AS updatedAt,
      pause_point_json AS pausePointJson
      FROM reading_progress WHERE book_id=?`,
      )
      .get(bookId) as
      | (Omit<ReadingProgressRecord, 'chapterStates'> & {
          chapterStates: string;
          pausePointJson: string | null;
        })
      | undefined;
    if (row) {
      const { pausePointJson, ...record } = row;
      return {
        ...record,
        chapterStates: JSON.parse(row.chapterStates),
        pausePoint: pausePointJson ? JSON.parse(pausePointJson) : null,
      };
    }
    return {
      bookId,
      currentPhysicalPage: 1,
      currentChapterId: null,
      currentUnitId: null,
      lastStage: 'reading',
      scrollRatio: 0,
      zoom: 1,
      chapterStates: {},
      updatedAt: book.created_at,
      pausePoint: null,
    };
  }

  function locatePausePoint(
    bookId: string,
    page: number,
    ratio: number,
    visiblePageRanges?: readonly VisiblePageRange[],
  ): PausePointSnapshot {
    const readLayers = (physicalPage: number) =>
      db
        .prepare(
          `SELECT layer_type AS layerType,printed_page AS printedPage,canonical_text AS text,height,
         paragraphs_json AS paragraphs,has_native_text AS hasNativeText
         FROM book_pages WHERE book_id=? AND physical_page=?
         ORDER BY CASE WHEN layer_type='native' AND has_native_text=1 THEN 0
                       WHEN layer_type='ocr' THEN 1 ELSE 2 END`,
        )
        .all(bookId, physicalPage) as Array<{
        layerType: 'native' | 'ocr';
        printedPage: string;
        text: string;
        height: number | null;
        paragraphs: string;
        hasNativeText: number;
      }>;
    const readableLayer = (layers: ReturnType<typeof readLayers>) =>
      layers.find(
        (candidate) =>
          candidate.text.trim() &&
          (candidate.layerType === 'ocr' || candidate.hasNativeText === 1),
      );
    function firstVisibleParagraph(
      layer: ReturnType<typeof readableLayer>,
      topRatio: number,
      bottomRatio: number,
    ) {
      if (!layer) return;
      try {
        const paragraphs = JSON.parse(layer.paragraphs) as PdfParagraph[];
        if (!paragraphs.length) return;
        const height =
          layer.height && layer.height > 0
            ? layer.height
            : Math.max(
                ...paragraphs.map((item) => Math.max(item.yTop, item.yBottom)),
              );
        const distanceFromTop = (coordinate: number) =>
          layer.layerType === 'native' ? height - coordinate : coordinate;
        const reference = height * topRatio;
        const limit = height * bottomRatio;
        let nearest: PdfParagraph | undefined;
        let nearestTop = limit;
        for (const item of paragraphs) {
          if (!item.text.trim()) continue;
          const first = distanceFromTop(item.yTop);
          const last = distanceFromTop(item.yBottom);
          const top = Math.min(first, last);
          if (top >= limit || Math.max(first, last) < reference) continue;
          if (top <= reference) return item;
          if (top < nearestTop) {
            nearest = item;
            nearestTop = top;
          }
        }
        return nearest;
      } catch {
        return undefined;
      }
    }
    const layers = readLayers(page);
    let selectedPage = page;
    let layer = readableLayer(layers);
    let paragraph = firstVisibleParagraph(
      layer,
      ratio,
      visiblePageRanges?.[0]?.bottomRatio ?? 1,
    );
    if (layer && !paragraph && visiblePageRanges) {
      for (const range of visiblePageRanges.slice(1)) {
        const candidate = readableLayer(readLayers(range.physicalPage));
        if (!candidate?.height || candidate.height <= 0) continue;
        paragraph = firstVisibleParagraph(
          candidate,
          range.topRatio,
          range.bottomRatio,
        );
        if (!paragraph) continue;
        selectedPage = range.physicalPage;
        layer = candidate;
        break;
      }
    }
    const chapter = db
      .prepare(
        `SELECT id AS chapterId,title AS chapterTitle FROM book_chapters
         WHERE book_id=? AND start_physical_page<=? AND end_physical_page>=?
         ORDER BY level DESC,chapter_index DESC LIMIT 1`,
      )
      .get(bookId, selectedPage, selectedPage) as
      { chapterId: string; chapterTitle: string } | undefined;
    const firstSentence = paragraph
      ? truncatePauseFirstSentence(paragraph.text)
      : '';
    return {
      chapterId: chapter?.chapterId ?? null,
      chapterTitle: chapter?.chapterTitle ?? null,
      physicalPage: selectedPage,
      printedPage: layer?.printedPage ?? layers[0]?.printedPage ?? String(page),
      layerType: layer?.layerType ?? null,
      paragraphIndex: paragraph?.index ?? null,
      firstSentence,
      startOffset: paragraph?.startOffset ?? null,
      endOffset: paragraph?.endOffset ?? null,
      capturedAt: clock.toIsoString(),
    };
  }

  function writeProgressInTx(
    bookId: string,
    input: UpdateReadingProgressRequest,
  ): ReadingProgressRecord {
    const previous = getProgress(bookId);
    const { chapterId, chapterState, visiblePageRanges, ...position } = input;
    const next = { ...previous, ...position, updatedAt: clock.toIsoString() };
    if (
      !Number.isSafeInteger(next.currentPhysicalPage) ||
      next.currentPhysicalPage < 1
    )
      sessionError(422, 'Invalid physical page.');
    const book = db
      .prepare(
        'SELECT page_count AS pageCount FROM books WHERE id=? AND deleted_at IS NULL',
      )
      .get(bookId) as { pageCount: number };
    if (book.pageCount > 0 && next.currentPhysicalPage > book.pageCount)
      sessionError(422, 'Invalid physical page.');
    if (visiblePageRanges) {
      for (const range of visiblePageRanges.slice(1)) {
        if (
          book.pageCount > 0
            ? range.physicalPage > book.pageCount
            : !db
                .prepare(
                  'SELECT 1 FROM book_pages WHERE book_id=? AND physical_page=?',
                )
                .get(bookId, range.physicalPage)
        )
          sessionError(422, 'Invalid visible page.');
      }
    }
    const knownPage =
      book.pageCount > 0 ||
      !!db
        .prepare('SELECT 1 FROM book_pages WHERE book_id=? AND physical_page=?')
        .get(bookId, next.currentPhysicalPage);
    if (
      !knownPage &&
      input.currentPhysicalPage !== undefined &&
      !db
        .prepare(
          `SELECT 1 FROM book_chapters WHERE book_id=? AND ? BETWEEN start_physical_page AND end_physical_page`,
        )
        .get(bookId, next.currentPhysicalPage)
    )
      sessionError(422, 'Unknown physical page.');
    checkChapter(db, bookId, input.currentChapterId);
    checkChapter(db, bookId, chapterId);
    if (
      input.currentUnitId != null &&
      !db
        .prepare('SELECT 1 FROM reading_units WHERE book_id=? AND id=?')
        .get(bookId, input.currentUnitId)
    )
      sessionError(422, 'Reading unit does not belong to this book.');
    if (
      previous.currentChapterId !== next.currentChapterId &&
      input.currentUnitId === undefined
    )
      next.currentUnitId = null;
    if (chapterId && chapterState) {
      const prior = previous.chapterStates[chapterId];
      next.chapterStates = {
        ...previous.chapterStates,
        [chapterId]: {
          chapterGoal: null,
          preReadingStatus: 'not_started',
          ...prior,
          ...chapterState,
          checkpointStates: {
            ...prior?.checkpointStates,
            ...chapterState.checkpointStates,
          },
          updatedAt: next.updatedAt,
        },
      };
    }
    if (
      input.currentPhysicalPage !== undefined ||
      input.scrollRatio !== undefined ||
      input.currentChapterId !== undefined
    ) {
      if (knownPage)
        next.pausePoint = locatePausePoint(
          bookId,
          next.currentPhysicalPage,
          Math.max(0, Math.min(1, next.scrollRatio)),
          visiblePageRanges,
        );
    }
    db.prepare(
      `INSERT INTO reading_progress (book_id,current_physical_page,current_chapter_id,current_unit_id,last_stage,scroll_ratio,zoom,chapter_states_json,updated_at,pause_point_json)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(book_id) DO UPDATE SET
      current_physical_page=excluded.current_physical_page,current_chapter_id=excluded.current_chapter_id,
      current_unit_id=excluded.current_unit_id,last_stage=excluded.last_stage,scroll_ratio=excluded.scroll_ratio,
      zoom=excluded.zoom,chapter_states_json=excluded.chapter_states_json,updated_at=excluded.updated_at,
      pause_point_json=COALESCE(excluded.pause_point_json,reading_progress.pause_point_json)`,
    ).run(
      bookId,
      next.currentPhysicalPage,
      next.currentChapterId,
      next.currentUnitId,
      next.lastStage,
      next.scrollRatio,
      next.zoom,
      JSON.stringify(next.chapterStates),
      next.updatedAt,
      next.pausePoint ? JSON.stringify(next.pausePoint) : null,
    );
    return next;
  }
  return {
    getProgress,
    writeProgressInTx,
    upsertProgress: (bookId: string, input: UpdateReadingProgressRequest) =>
      withImmediateTransaction(db, () => writeProgressInTx(bookId, input)),
  };
}
