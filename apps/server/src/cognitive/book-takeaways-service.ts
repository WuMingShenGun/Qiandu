import type { DatabaseSync } from 'node:sqlite';
import {
  TAKEAWAY_KINDS,
  type BookTakeawayItem,
  type BookTakeawaysResponse,
  type TakeawayKind,
  type TakeawayPayload,
} from '@qiandu/shared';
import { extractIntentionText } from './learning-records-service.ts';
import { activeBook } from './reading-progress-service.ts';

const TAKEAWAY_KIND_SET: ReadonlySet<string> = new Set(TAKEAWAY_KINDS);

export function serializeTakeawayJson(payload: TakeawayPayload): string {
  return JSON.stringify(payload);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function parseTakeawayJson(raw: string): TakeawayPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (
    record.schemaVer !== 1 ||
    typeof record.kind !== 'string' ||
    !TAKEAWAY_KIND_SET.has(record.kind) ||
    typeof record.title !== 'string' ||
    typeof record.body !== 'string' ||
    !record.source ||
    typeof record.source !== 'object'
  ) {
    return null;
  }
  const source = record.source as Record<string, unknown>;
  if (
    (source.chapterId !== null && typeof source.chapterId !== 'string') ||
    !isStringArray(source.objectIds) ||
    (source.noteId !== null && typeof source.noteId !== 'string') ||
    (source.anchorPage !== null &&
      (typeof source.anchorPage !== 'number' ||
        !Number.isSafeInteger(source.anchorPage) ||
        source.anchorPage < 1))
  ) {
    return null;
  }
  return {
    schemaVer: 1,
    kind: record.kind as TakeawayKind,
    title: record.title,
    body: record.body,
    source: {
      chapterId: source.chapterId,
      objectIds: source.objectIds,
      noteId: source.noteId,
      anchorPage: source.anchorPage,
    },
  };
}

function parseObjectIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return isStringArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseSynthesisTakeaway(rawSkeleton: string, rawNoteBody: string) {
  let envelope: {
    distilledTakeawayTitle?: unknown;
    distilledTakeawayBody?: unknown;
    evidenceAnchors?: unknown;
  } = {};
  try {
    envelope = JSON.parse(rawSkeleton) as typeof envelope;
  } catch {
    // The saved note remains the source of truth for a completed synthesis.
  }
  const separator = rawNoteBody.indexOf('\n\n');
  const titleFromNote =
    separator >= 0 ? rawNoteBody.slice(0, separator).trim() : '';
  const bodyFromNote =
    separator >= 0
      ? rawNoteBody.slice(separator + 2).trim()
      : rawNoteBody.trim();
  const title =
    titleFromNote ||
    (typeof envelope.distilledTakeawayTitle === 'string'
      ? envelope.distilledTakeawayTitle.trim()
      : '');
  const body =
    bodyFromNote ||
    (typeof envelope.distilledTakeawayBody === 'string'
      ? envelope.distilledTakeawayBody.trim()
      : '');
  const anchors = Array.isArray(envelope.evidenceAnchors)
    ? envelope.evidenceAnchors
    : [];
  const anchorPage = anchors.find(
    (anchor): anchor is { physicalPage: number } =>
      typeof anchor === 'object' &&
      anchor !== null &&
      typeof (anchor as { physicalPage?: unknown }).physicalPage === 'number',
  )?.physicalPage;
  return { title, body, anchorPage: anchorPage ?? null };
}

export function readBookTakeaways(
  db: DatabaseSync,
  bookId: string,
): BookTakeawaysResponse {
  activeBook(db, bookId);

  const items: BookTakeawayItem[] = [];
  const seenEventIds = new Set<string>();

  // Query 1: Structured takeaways written directly on learning_events.
  const eventRows = db
    .prepare(
      `SELECT e.id, e.chapter_id, e.takeaway_json, e.created_at, c.title AS chapter_title
       FROM learning_events e
       LEFT JOIN book_chapters c ON c.id = e.chapter_id AND c.book_id = e.book_id
       WHERE e.book_id = ? AND e.takeaway_json IS NOT NULL AND e.superseded_by IS NULL
       ORDER BY e.created_at ASC, e.rowid ASC`,
    )
    .all(bookId) as Array<{
    id: string;
    chapter_id: string | null;
    takeaway_json: string;
    created_at: string;
    chapter_title: string | null;
  }>;

  for (const row of eventRows) {
    const payload = parseTakeawayJson(row.takeaway_json);
    if (!payload) {
      console.warn(
        `[takeaways] Skipping invalid takeaway_json for event ${row.id}`,
      );
      continue;
    }
    seenEventIds.add(row.id);
    items.push({
      ...payload,
      id: row.id,
      chapterTitle: row.chapter_title,
      createdAt: row.created_at,
    });
  }

  // Query 2: Read-only fallback for legacy post_apply events without takeaway_json.
  const legacyApplyRows = db
    .prepare(
      `SELECT e.id, e.chapter_id, e.object_ids_json, e.answer_text, e.created_at, c.title AS chapter_title
       FROM learning_events e
       LEFT JOIN book_chapters c ON c.id = e.chapter_id AND c.book_id = e.book_id
       WHERE e.book_id = ?
         AND e.event_type = 'post_apply'
         AND e.takeaway_json IS NULL
         AND e.answer_mode NOT IN ('draft', 'skipped')
         AND e.superseded_by IS NULL
       ORDER BY e.created_at ASC, e.rowid ASC`,
    )
    .all(bookId) as Array<{
    id: string;
    chapter_id: string | null;
    object_ids_json: string | null;
    answer_text: string;
    created_at: string;
    chapter_title: string | null;
  }>;

  for (const row of legacyApplyRows) {
    if (seenEventIds.has(row.id)) continue;
    const intention = extractIntentionText(row.answer_text);
    if (!intention) continue;
    seenEventIds.add(row.id);
    items.push({
      id: row.id,
      schemaVer: 1,
      kind: 'if_then',
      title: '行动意图',
      body: intention,
      source: {
        chapterId: row.chapter_id,
        objectIds: parseObjectIds(row.object_ids_json),
        noteId: null,
        anchorPage: null,
      },
      chapterTitle: row.chapter_title,
      createdAt: row.created_at,
    });
  }

  // Query 3: Read-only projection of reflective insight notes.
  const insightRows = db
    .prepare(
      `SELECT n.id, n.chapter_id, n.body, n.quote, n.physical_page, n.created_at, c.title AS chapter_title
       FROM notes n
       LEFT JOIN book_chapters c ON c.id = n.chapter_id AND c.book_id = n.book_id
       WHERE n.book_id = ? AND n.type = 'insight' AND n.deleted_at IS NULL
       ORDER BY n.created_at ASC, n.rowid ASC`,
    )
    .all(bookId) as Array<{
    id: string;
    chapter_id: string | null;
    body: string;
    quote: string | null;
    physical_page: number | null;
    created_at: string;
    chapter_title: string | null;
  }>;

  for (const row of insightRows) {
    const body = row.body.trim() || row.quote?.trim() || '';
    items.push({
      id: `insight:${row.id}`,
      schemaVer: 1,
      kind: 'insight',
      title: '体悟卡片',
      body,
      source: {
        chapterId: row.chapter_id,
        objectIds: [],
        noteId: row.id,
        anchorPage: row.physical_page,
      },
      chapterTitle: row.chapter_title,
      createdAt: row.created_at,
    });
  }

  // A completed book synthesis keeps its canonical note and synthesis row even
  // when its learning event is cleared during chapter redetection. Project it
  // only when no structured event still supplies the same takeaway.
  const synthesisRows = db
    .prepare(
      'SELECT bs.id, bs.part_chapter_id, bs.skeleton_json, bs.saved_note_id, ' +
        'n.body, n.created_at, c.title AS chapter_title ' +
        'FROM book_syntheses bs ' +
        'JOIN notes n ON n.id = bs.saved_note_id AND n.book_id = bs.book_id ' +
        'LEFT JOIN book_chapters c ON c.id = bs.part_chapter_id AND c.book_id = bs.book_id ' +
        "WHERE bs.book_id = ? AND bs.status = 'completed' " +
        'AND n.deleted_at IS NULL ' +
        'AND NOT EXISTS (SELECT 1 FROM learning_events e ' +
        'WHERE e.book_id = bs.book_id AND e.takeaway_json IS NOT NULL ' +
        'AND e.superseded_by IS NULL ' +
        "AND json_extract(e.takeaway_json, '$.kind') = 'synthesis' " +
        "AND json_extract(e.takeaway_json, '$.source.noteId') = bs.saved_note_id) " +
        'ORDER BY n.created_at ASC, n.rowid ASC',
    )
    .all(bookId) as Array<{
    id: string;
    part_chapter_id: string | null;
    skeleton_json: string;
    saved_note_id: string;
    body: string;
    created_at: string;
    chapter_title: string | null;
  }>;

  for (const row of synthesisRows) {
    const takeaway = parseSynthesisTakeaway(row.skeleton_json, row.body);
    if (!takeaway.title || !takeaway.body) continue;
    items.push({
      id: 'synthesis:' + row.id,
      schemaVer: 1,
      kind: 'synthesis',
      title: takeaway.title,
      body: takeaway.body,
      source: {
        chapterId: row.part_chapter_id,
        objectIds: [],
        noteId: row.saved_note_id,
        anchorPage: takeaway.anchorPage,
      },
      chapterTitle: row.chapter_title,
      createdAt: row.created_at,
    });
  }

  items.sort((a, b) => {
    const byTime = b.createdAt.localeCompare(a.createdAt);
    if (byTime !== 0) return byTime;
    return b.id.localeCompare(a.id);
  });

  const countsByKind: Record<TakeawayKind, number> = {
    if_then: 0,
    belief_reversal: 0,
    synthesis: 0,
    insight: 0,
  };
  for (const item of items) {
    countsByKind[item.kind] += 1;
  }

  return { bookId, items, countsByKind };
}
