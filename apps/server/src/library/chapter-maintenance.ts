import type { DatabaseSync } from 'node:sqlite';
import type { BookDetailResponse } from '@qiandu/shared';

type ChapterMaintenanceSummary = NonNullable<
  BookDetailResponse['chapterMaintenance']
>;

export function chapterHasPrep(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
): boolean {
  const escapedChapterId = chapterId.replace(/[\\%_]/g, '\\$&');
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM chapter_prep_states WHERE chapter_id=? AND status NOT IN ('not_started','needs_ocr') " +
          'UNION ALL SELECT 1 FROM reading_units WHERE chapter_id=? ' +
          'UNION ALL SELECT 1 FROM knowledge_objects WHERE chapter_id=? ' +
          'UNION ALL SELECT 1 FROM argument_clusters WHERE chapter_id=? ' +
          'UNION ALL SELECT 1 FROM questions WHERE chapter_id=? ' +
          'UNION ALL SELECT 1 FROM graph_corrections WHERE book_id=? AND (' +
          'target_id IN (SELECT id FROM knowledge_objects WHERE chapter_id=?) ' +
          'OR target_id IN (SELECT id FROM argument_clusters WHERE chapter_id=?) ' +
          'OR secondary_id IN (SELECT id FROM knowledge_objects WHERE chapter_id=?) ' +
          'OR secondary_id IN (SELECT id FROM argument_clusters WHERE chapter_id=?) ' +
          "OR json_extract(payload_json, '$.chapterId')=? " +
          "OR EXISTS (SELECT 1 FROM json_each(json_extract(payload_json, '$.chapterIds')) WHERE value=?) ) " +
          "UNION ALL SELECT 1 FROM parse_checkpoints WHERE book_id=? AND stage IN ('prep','qc') " +
          "AND item_key LIKE ? ESCAPE '\\' LIMIT 1",
      )
      .get(
        chapterId,
        chapterId,
        chapterId,
        chapterId,
        chapterId,
        bookId,
        chapterId,
        chapterId,
        chapterId,
        chapterId,
        chapterId,
        bookId,
        'chapter:' + escapedChapterId + ':%',
      ),
  );
}

export function chapterHasRealLearningHistory(
  db: DatabaseSync,
  chapterId: string,
): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM learning_events WHERE chapter_id=? AND answer_mode!='skipped' " +
          'UNION ALL SELECT 1 FROM checkpoint_threads WHERE chapter_id=? ' +
          'UNION ALL SELECT 1 FROM review_items ri JOIN knowledge_objects ko ' +
          'ON ko.id=ri.knowledge_object_id WHERE ko.chapter_id=? ' +
          'UNION ALL SELECT 1 FROM review_logs rl JOIN review_items ri ' +
          'ON ri.id=rl.review_item_id JOIN knowledge_objects ko ' +
          'ON ko.id=ri.knowledge_object_id WHERE ko.chapter_id=? LIMIT 1',
      )
      .get(chapterId, chapterId, chapterId, chapterId),
  );
}

export function getChapterMaintenanceSummary(
  db: DatabaseSync,
  bookId: string,
): ChapterMaintenanceSummary {
  const activeJob = db
    .prepare(
      `SELECT 1 FROM async_jobs WHERE book_id=?
       AND status IN ('queued','running','retrying') LIMIT 1`,
    )
    .get(bookId);
  const book = db
    .prepare('SELECT prep_status FROM books WHERE id=? AND deleted_at IS NULL')
    .get(bookId) as { prep_status: string } | undefined;
  const hasExistingPrep = Boolean(
    book?.prep_status !== 'not_started' ||
    db
      .prepare(
        `SELECT 1 FROM chapter_prep_states WHERE book_id=? AND status NOT IN ('not_started','needs_ocr')
         UNION ALL SELECT 1 FROM reading_units WHERE book_id=?
         UNION ALL SELECT 1 FROM knowledge_objects WHERE book_id=?
         UNION ALL SELECT 1 FROM argument_clusters WHERE book_id=?
         UNION ALL SELECT 1 FROM questions WHERE book_id=?
         UNION ALL SELECT 1 FROM graph_corrections WHERE book_id=?
         UNION ALL SELECT 1 FROM async_jobs WHERE book_id=? AND job_type IN ('prep','qc')
         LIMIT 1`,
      )
      .get(bookId, bookId, bookId, bookId, bookId, bookId, bookId),
  );
  const hasRealLearningHistory = Boolean(
    db
      .prepare(
        `SELECT 1 FROM learning_events WHERE book_id=? AND answer_mode!='skipped'
         UNION ALL SELECT 1 FROM checkpoint_threads WHERE book_id=?
         UNION ALL SELECT 1 FROM review_items WHERE book_id=?
         UNION ALL SELECT 1 FROM review_logs WHERE book_id=? LIMIT 1`,
      )
      .get(bookId, bookId, bookId, bookId),
  );
  const chapters = db
    .prepare(
      'SELECT id FROM book_chapters WHERE book_id=? ORDER BY chapter_index',
    )
    .all(bookId) as Array<{ id: string }>;
  return {
    hasActiveJob: Boolean(activeJob),
    hasExistingPrep,
    hasRealLearningHistory,
    chapters: chapters.map(({ id }) => ({
      chapterId: id,
      hasPrep: chapterHasPrep(db, bookId, id),
      hasRealLearningHistory: chapterHasRealLearningHistory(db, id),
    })),
  };
}
