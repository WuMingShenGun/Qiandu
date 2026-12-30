import type { DatabaseSync } from 'node:sqlite';
import type {
  ArchivedCheckpointMessage,
  BookLearningRecordsResponse,
  LearningSessionStatus,
  PointVerdict,
  FsrsRating,
  QuoteAnchor,
} from '@qiandu/shared';

export function extractIntentionText(answer: string) {
  const text = answer.trim();
  if (text.startsWith('{')) {
    try {
      const value = JSON.parse(text);
      return typeof value.intentionText === 'string'
        ? value.intentionText.trim() || null
        : null;
    } catch {
      return null;
    }
  }
  return (
    text.match(
      /(?:\bif\b[\s\S]+?\bthen\b|(?:如果|若|当)[\s\S]+?(?:那么|就|则|我会))[\s\S]+/iu,
    )?.[0] ?? null
  );
}

export function readLearningRecords(
  db: DatabaseSync,
  bookId: string,
): BookLearningRecordsResponse {
  const sessions = db
    .prepare(
      `SELECT s.id AS sessionId,s.chapter_id AS chapterId,ch.title AS chapterTitle,
    s.stage,s.status,s.started_at AS startedAt,s.closed_at AS closedAt,
    (SELECT count(*) FROM learning_events e WHERE e.session_id=s.id AND e.book_id=s.book_id) AS eventCount
    FROM learning_sessions s LEFT JOIN book_chapters ch ON ch.id=s.chapter_id AND ch.book_id=s.book_id
    WHERE s.book_id=? ORDER BY s.started_at DESC,s.rowid DESC LIMIT 20`,
    )
    .all(bookId)
    .map((row) => ({
      sessionId: String(row.sessionId),
      chapterId: row.chapterId as string | null,
      chapterTitle: row.chapterTitle as string | null,
      stage: String(row.stage),
      status: row.status as LearningSessionStatus,
      startedAt: String(row.startedAt),
      closedAt: row.closedAt as string | null,
      eventCount: Number(row.eventCount),
    }));
  const weakPoints = db
    .prepare(
      `SELECT ko.id AS objectId,ko.chapter_id AS chapterId,ch.title AS chapterTitle,
    ko.statement,ri.last_verdict AS lastVerdict,ri.last_rating AS lastRating,ri.due_at AS dueAt,ko.anchors_json AS anchors
    FROM knowledge_objects ko JOIN review_items ri ON ri.knowledge_object_id=ko.id AND ri.book_id=ko.book_id
    LEFT JOIN book_chapters ch ON ch.id=ko.chapter_id AND ch.book_id=ko.book_id
    WHERE ko.book_id=? AND ko.is_orphaned=0 AND ko.status!='disabled' AND
    (ch.id IS NULL OR ch.section_kind='content') AND
    (ri.last_verdict IN ('missed','partial') OR ri.last_rating IN ('again','hard')) ORDER BY ri.due_at,ri.rowid`,
    )
    .all(bookId)
    .map((row) => ({
      objectId: String(row.objectId),
      chapterId: row.chapterId as string | null,
      chapterTitle: row.chapterTitle as string | null,
      statement: String(row.statement),
      lastVerdict: row.lastVerdict as PointVerdict | null,
      lastRating: row.lastRating as FsrsRating | null,
      dueAt: String(row.dueAt),
      anchors: JSON.parse(String(row.anchors)) as QuoteAnchor[],
    }));
  const explanations = db
    .prepare(
      `SELECT e.id,e.chapter_id,ch.title,json_extract(e.question_snapshot_json,'$.explain.summary') AS summary,
    (SELECT json_group_array(DISTINCT ko.statement) FROM json_each(e.question_snapshot_json,'$.explain.turns') turn
      JOIN json_each(turn.value,'$.exposedWeakObjectIds') weak JOIN knowledge_objects ko ON ko.id=weak.value AND ko.book_id=e.book_id
      JOIN book_chapters koch ON koch.id=ko.chapter_id AND koch.book_id=ko.book_id AND koch.section_kind='content') AS weaknesses
    FROM learning_events e LEFT JOIN book_chapters ch ON ch.id=e.chapter_id AND ch.book_id=e.book_id
    WHERE e.book_id=? AND e.event_type='post_explain' AND e.confirmed_at IS NOT NULL AND json_extract(e.question_snapshot_json,'$.explain.summary') IS NOT NULL
    ORDER BY e.created_at DESC,e.rowid DESC`,
    )
    .all(bookId)
    .map((row) => ({
      eventId: String(row.id),
      chapterId: row.chapter_id as string | null,
      chapterTitle: row.title as string | null,
      summary: String(row.summary),
      weakStatements: JSON.parse(String(row.weaknesses)) as string[],
    }));
  // SQL 仅筛选 event_type='post_apply'；stance_choice(读前) 与 mental_self_check(复习) 不会出现在此，故不改 SQL。
  const implementationIntentions = db
    .prepare(
      `SELECT e.id,e.chapter_id,ch.title,e.answer_text,e.created_at,
    json_extract(e.question_snapshot_json,'$.evidenceAnchors') AS evidence,
    (SELECT ko.anchors_json FROM json_each(e.object_ids_json) member JOIN knowledge_objects ko ON ko.id=member.value
      JOIN book_chapters koch ON koch.id=ko.chapter_id AND koch.book_id=ko.book_id AND koch.section_kind='content'
      WHERE ko.book_id=e.book_id ORDER BY member.key LIMIT 1) AS fallback
    FROM learning_events e LEFT JOIN book_chapters ch ON ch.id=e.chapter_id AND ch.book_id=e.book_id
    WHERE e.book_id=? AND e.event_type='post_apply' AND e.answer_mode NOT IN ('draft','skipped') ORDER BY e.created_at DESC,e.rowid DESC`,
    )
    .all(bookId)
    .flatMap((row) => {
      const intention = extractIntentionText(String(row.answer_text));
      if (!intention) return [];
      const evidence = JSON.parse(
        String(row.evidence ?? '[]'),
      ) as QuoteAnchor[];
      return [
        {
          eventId: String(row.id),
          chapterId: row.chapter_id as string | null,
          chapterTitle: row.title as string | null,
          intentionText: intention,
          createdAt: String(row.created_at),
          anchors: evidence.length
            ? evidence
            : (JSON.parse(String(row.fallback ?? '[]')) as QuoteAnchor[]),
        },
      ];
    });
  const archivedMessageRows = db
    .prepare(
      `SELECT m.thread_id AS threadId,m.id AS messageId,m.role,m.intent,m.content,m.thought,m.evidence_anchors_json AS evidenceAnchorsJson,m.created_at AS createdAt
    FROM checkpoint_messages m WHERE m.book_id=? ORDER BY m.created_at ASC,m.rowid ASC`,
    )
    .all(bookId) as Array<{
    threadId: string;
    messageId: string;
    role: 'user' | 'assistant';
    intent: ArchivedCheckpointMessage['intent'];
    content: string;
    thought: string | null;
    evidenceAnchorsJson: string;
    createdAt: string;
  }>;
  const archivedMessagesByThread = new Map<
    string,
    ArchivedCheckpointMessage[]
  >();
  for (const row of archivedMessageRows) {
    const list = archivedMessagesByThread.get(row.threadId) ?? [];
    let evidenceAnchors: readonly QuoteAnchor[] = [];
    try {
      const parsed = JSON.parse(row.evidenceAnchorsJson) as unknown;
      if (Array.isArray(parsed)) evidenceAnchors = parsed as QuoteAnchor[];
    } catch {
      evidenceAnchors = [];
    }
    list.push({
      messageId: row.messageId,
      seq: list.length + 1,
      role: row.role,
      intent: row.intent,
      content: row.content,
      thought: row.thought,
      evidenceAnchors,
      createdAt: row.createdAt,
    });
    archivedMessagesByThread.set(row.threadId, list);
  }
  const archivedCheckpoints = db
    .prepare(
      `SELECT t.id AS threadId,t.chapter_id AS chapterId,ch.title AS chapterTitle,
    t.question_id AS questionId,q.stem AS questionStem,t.title,t.seq,
    t.is_confirmed AS isConfirmed,t.created_at AS createdAt,t.updated_at AS updatedAt
    FROM checkpoint_threads t
    LEFT JOIN book_chapters ch ON ch.id=t.chapter_id AND ch.book_id=t.book_id
    LEFT JOIN questions q ON q.id=t.question_id AND q.book_id=t.book_id
    WHERE t.book_id=?
    ORDER BY ch.chapter_index IS NULL,ch.chapter_index ASC,t.seq ASC,t.created_at ASC,t.rowid ASC`,
    )
    .all(bookId)
    .map((row) => ({
      threadId: String(row.threadId),
      chapterId: String(row.chapterId),
      chapterTitle: row.chapterTitle as string | null,
      questionId: String(row.questionId),
      questionStem: row.questionStem as string | null,
      title: String(row.title),
      seq: Number(row.seq),
      isConfirmed: Number(row.isConfirmed) === 1,
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
      messages: archivedMessagesByThread.get(String(row.threadId)) ?? [],
    }));
  const counts = db
    .prepare(
      `SELECT (SELECT count(*) FROM learning_sessions WHERE book_id=?) AS sessions,
    (SELECT count(*) FROM learning_events WHERE book_id=?) AS events,
    count(*) FILTER (WHERE is_orphaned=0 AND status NOT IN ('candidate','disabled')
      AND (COALESCE((SELECT ch.section_kind FROM book_chapters ch WHERE ch.id=knowledge_objects.chapter_id),'content')='content')) AS evaluated,
    count(*) FILTER (WHERE is_orphaned=1
      AND (COALESCE((SELECT ch.section_kind FROM book_chapters ch WHERE ch.id=knowledge_objects.chapter_id),'content')='content')) AS orphans FROM knowledge_objects WHERE book_id=?`,
    )
    .get(bookId, bookId, bookId)!;
  return {
    bookId,
    archivedCheckpoints,
    sessions,
    weakPoints,
    explanations,
    implementationIntentions,
    summary: {
      totalSessions: Number(counts.sessions),
      totalEvents: Number(counts.events),
      evaluatedCount: Number(counts.evaluated),
      weakCount: weakPoints.length,
      orphanedCount: Number(counts.orphans),
    },
  };
}
