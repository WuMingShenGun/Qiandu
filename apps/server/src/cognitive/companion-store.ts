import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  BookQaLanguage,
  CognitiveArchetype,
  CompanionActiveBeatSpan,
  CompanionCursor,
  CompanionLessonAsset,
  CompanionCursorPhase,
  CompanionIntensity,
  CompanionMessageKind,
  CompanionMessageRecord,
  CompanionMessageStructuredPayload,
  CompanionModelMeta,
  CompanionPendingConfirmDraft,
  CompanionStreamEvent,
  CompanionThreadDetail,
  CompanionThreadSummary,
  CompanionTrackMode,
  HintLevel,
  PreReadingMapView,
  QuoteAnchor,
  SectionKind,
} from '@qiandu/shared';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import {
  planCompanionChapter,
  type CompanionBeatPlan,
  type CompanionChapterPlan,
  type CompanionClusterPlan,
  type CompanionPlannerCluster,
  type CompanionPlannerObject,
  type CompanionPlannerUnit,
} from './companion-beat-planner.ts';
import { visibleL1Sql, visibleL2Sql } from './graph-corrections-sql.ts';
import { parsePreReadingMap } from './pre-reading-service.ts';
import { parseStoredCompanionLesson } from './companion-lesson-gate.ts';
import { sessionError } from './reading-progress-service.ts';

export interface BookRow {
  readonly id: string;
  readonly title: string;
  readonly qa_language: BookQaLanguage;
  readonly cognitive_archetype: CognitiveArchetype;
  readonly reading_goal: string | null;
  readonly page_count: number;
}

export interface ChapterRow {
  readonly id: string;
  readonly chapter_index: number;
  readonly title: string;
  readonly start_physical_page: number;
  readonly end_physical_page: number;
  readonly prep_start_physical_page: number | null;
  readonly prep_end_physical_page: number | null;
  readonly section_kind: SectionKind;
  readonly prep_enabled: number;
}

export interface LoadedChapter {
  readonly chapter: ChapterRow;
  readonly plan: CompanionChapterPlan;
  readonly preReadingMap: PreReadingMapView | null;
  readonly companionLesson: CompanionLessonAsset | null;
}

export interface ThreadRow {
  readonly id: string;
  readonly book_id: string;
  readonly title: string;
  readonly parent_thread_id: string | null;
  readonly forked_before_message_id: string | null;
  readonly cursor_chapter_id: string | null;
  readonly cursor_cluster_id: string | null;
  readonly cursor_unit_id: string | null;
  readonly cursor_phase: CompanionCursorPhase;
  readonly track_mode: CompanionTrackMode;
  readonly temp_track_override: 'coach_explain' | null;
  readonly intensity: CompanionIntensity;
  readonly active_hint_level: HintLevel;
  readonly milestone_digests_json: string;
  readonly pending_confirm_event_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly seq: number;
  readonly role: 'user' | 'assistant';
  readonly kind: CompanionMessageKind;
  readonly content: string;
  readonly thought: string | null;
  readonly structured_payload_json: string | null;
  readonly cursor_snapshot_json: string | null;
  readonly learning_event_id: string | null;
  readonly request_id: string | null;
  readonly model_meta_json: string | null;
  readonly created_at: string;
}

export interface CursorState {
  readonly chapterId: string | null;
  readonly clusterId: string | null;
  readonly unitId: string | null;
  readonly phase: CompanionCursorPhase;
  readonly trackMode: CompanionTrackMode;
  readonly tempTrackOverride: 'coach_explain' | null;
  readonly intensity: CompanionIntensity;
  readonly activeHintLevel: HintLevel;
  readonly pendingConfirmEventId: string | null;
}

export interface ClusterPosition {
  readonly clusterIndex: number | null;
  readonly clusterTotal: number;
}

export interface BeatPosition {
  readonly mode: 'cluster' | 'unit';
  readonly cluster: CompanionClusterPlan | null;
  readonly clusterPosition: ClusterPosition;
  readonly beats: readonly CompanionBeatPlan[];
  readonly beat: CompanionBeatPlan;
}

export interface DraftMessage {
  readonly role: 'user' | 'assistant';
  readonly kind: CompanionMessageKind;
  readonly content: string;
  readonly thought: string | null;
  readonly structuredPayload: CompanionMessageStructuredPayload | null;
  readonly cursorSnapshot: CompanionCursor;
  readonly requestId: string | null;
  readonly modelMeta: CompanionModelMeta | null;
  readonly learningEventId?: string | null;
}

export type TurnResult = Omit<
  Extract<CompanionStreamEvent, { type: 'done' }>,
  'type'
>;

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseAnchorsFromJson(
  raw: string | null | undefined,
): QuoteAnchor[] {
  return parseAnchors(raw);
}

function parseAnchorValue(item: unknown): QuoteAnchor | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const value = item as Partial<QuoteAnchor>;
  if (
    typeof value.physicalPage !== 'number' ||
    typeof value.startOffset !== 'number' ||
    typeof value.endOffset !== 'number' ||
    typeof value.quote !== 'string'
  )
    return null;
  return {
    kind: 'quote',
    physicalPage: value.physicalPage,
    printedPage:
      typeof value.printedPage === 'string'
        ? value.printedPage
        : String(value.physicalPage),
    layerType: value.layerType === 'ocr' ? 'ocr' : 'native',
    startOffset: value.startOffset,
    endOffset: value.endOffset,
    quote: value.quote,
    contextBefore:
      typeof value.contextBefore === 'string' ? value.contextBefore : '',
    contextAfter:
      typeof value.contextAfter === 'string' ? value.contextAfter : '',
  };
}

function parseAnchors(raw: string | null | undefined): QuoteAnchor[] {
  const parsed = parseJson<unknown>(raw ?? null, []);
  if (!Array.isArray(parsed)) {
    const single = parseAnchorValue(parsed);
    return single ? [single] : [];
  }
  return parsed.flatMap((item) => {
    const anchor = parseAnchorValue(item);
    return anchor ? [anchor] : [];
  });
}

function parseStringArray(raw: string | null | undefined): string[] {
  const parsed = parseJson<unknown>(raw ?? null, []);
  return Array.isArray(parsed)
    ? parsed.filter((value): value is string => typeof value === 'string')
    : [];
}

function isActiveChapter(chapter: ChapterRow): boolean {
  return chapter.section_kind === 'content' && chapter.prep_enabled === 1;
}

export function hasPlayableContent(loaded: LoadedChapter | null): boolean {
  if (!loaded || !isActiveChapter(loaded.chapter)) return false;
  const { plan } = loaded;
  return (
    plan.clusters.some((cluster) => cluster.beats.length > 0) ||
    plan.unitBeats.length > 0 ||
    plan.orphanChallenges.length > 0
  );
}

export function stateFromThread(row: ThreadRow): CursorState {
  return {
    chapterId: row.cursor_chapter_id,
    clusterId: row.cursor_cluster_id,
    unitId: row.cursor_unit_id,
    phase: row.cursor_phase,
    trackMode: row.track_mode,
    tempTrackOverride: row.temp_track_override,
    intensity: row.intensity,
    activeHintLevel: row.active_hint_level,
    pendingConfirmEventId: row.pending_confirm_event_id,
  };
}

export function effectiveTrackMode(state: CursorState): CompanionTrackMode {
  return state.tempTrackOverride ?? state.trackMode;
}

export function computeCursor(
  state: CursorState,
  loaded: LoadedChapter | null,
): CompanionCursor {
  let clusterIndex: number | null = null;
  let clusterTotal = 0;
  let beatIndex: number | null = null;
  let beatTotal: number | null = null;
  let physicalPage: number | null = null;
  const chapter = loaded?.chapter ?? null;
  const plan = loaded?.plan ?? null;
  if (chapter && plan) {
    clusterTotal = plan.clusters.length;
    if (state.clusterId) {
      const index = plan.clusters.findIndex(
        (cluster) => cluster.clusterId === state.clusterId,
      );
      if (index >= 0) {
        clusterIndex = index + 1;
        const cluster = plan.clusters[index]!;
        const beat = state.unitId
          ? cluster.beats.find(
              (candidate) =>
                candidate.unitId === state.unitId ||
                candidate.unitIds.includes(state.unitId!),
            )
          : cluster.beats[0];
        if (beat) {
          beatIndex = beat.beatIndex;
          beatTotal = beat.beatTotal;
          physicalPage = beat.startPhysicalPage;
        } else if (
          state.phase === 'chapter_closing' ||
          state.phase === 'chapter_done'
        ) {
          physicalPage =
            cluster.beats.at(-1)?.endPhysicalPage ??
            chapter.prep_end_physical_page ??
            chapter.end_physical_page;
        }
      }
    } else if (state.unitId) {
      const beat = plan.unitBeats.find(
        (candidate) =>
          candidate.unitId === state.unitId ||
          candidate.unitIds.includes(state.unitId!),
      );
      if (beat) {
        beatIndex = beat.beatIndex;
        beatTotal = beat.beatTotal;
        physicalPage = beat.startPhysicalPage;
      }
    }
    if (physicalPage === null) {
      if (state.phase === 'chapter_closing' || state.phase === 'chapter_done') {
        const lastBeat =
          plan.clusters.at(-1)?.beats.at(-1) ?? plan.unitBeats.at(-1);
        physicalPage =
          lastBeat?.endPhysicalPage ??
          chapter.prep_end_physical_page ??
          chapter.end_physical_page;
      } else {
        physicalPage =
          chapter.prep_start_physical_page ?? chapter.start_physical_page;
      }
    }
  }
  return {
    chapterId: state.chapterId,
    chapterTitle: chapter?.title ?? null,
    clusterId: state.clusterId,
    clusterIndex,
    clusterTotal,
    unitId: state.unitId,
    beatIndex,
    beatTotal,
    phase: state.phase,
    trackMode: state.trackMode,
    tempTrackOverride: state.tempTrackOverride,
    intensity: state.intensity,
    activeHintLevel: state.activeHintLevel,
    physicalPage,
  };
}

export function findBeatIndex(
  beats: readonly CompanionBeatPlan[],
  unitId: string | null,
): number {
  if (beats.length === 0) return -1;
  if (unitId === null) return beats.length === 1 ? 0 : -1;
  return beats.findIndex(
    (beat) => beat.unitId === unitId || beat.unitIds.includes(unitId),
  );
}

export function beatPosition(
  loaded: LoadedChapter | null,
  state: CursorState,
): BeatPosition | null {
  if (!loaded) return null;
  const { plan } = loaded;
  if (state.clusterId) {
    const index = plan.clusters.findIndex(
      (cluster) => cluster.clusterId === state.clusterId,
    );
    if (index < 0) return null;
    const cluster = plan.clusters[index]!;
    const beat =
      (state.unitId
        ? cluster.beats.find(
            (candidate) =>
              candidate.unitId === state.unitId ||
              candidate.unitIds.includes(state.unitId!),
          )
        : undefined) ?? cluster.beats[0];
    if (!beat) return null;
    return {
      mode: 'cluster',
      cluster,
      clusterPosition: {
        clusterIndex: index + 1,
        clusterTotal: plan.clusters.length,
      },
      beats: cluster.beats,
      beat,
    };
  }
  if (state.unitId) {
    const index = findBeatIndex(plan.unitBeats, state.unitId);
    if (index < 0) return null;
    const beat = plan.unitBeats[index]!;
    return {
      mode: 'unit',
      cluster: null,
      clusterPosition: {
        clusterIndex: null,
        clusterTotal: plan.clusters.length,
      },
      beats: plan.unitBeats,
      beat,
    };
  }
  return null;
}

function activeBeatSpanFor(
  state: CursorState,
  loaded: LoadedChapter | null,
): CompanionActiveBeatSpan | null {
  if (
    state.phase !== 'beat_predict' &&
    state.phase !== 'beat_reading' &&
    state.phase !== 'beat_debrief'
  )
    return null;
  const position = beatPosition(loaded, state);
  if (!position) return null;
  const { beat, clusterPosition } = position;
  return {
    startAnchor: beat.startAnchor,
    endAnchor: beat.endAnchor,
    startPhysicalPage: beat.startPhysicalPage,
    endPhysicalPage: beat.endPhysicalPage,
    beatIndex: beat.beatIndex,
    beatTotal: beat.beatTotal,
    clusterIndex: clusterPosition.clusterIndex,
    clusterTotal: clusterPosition.clusterTotal,
    clusterId: position.cluster?.clusterId ?? null,
    unitId: beat.unitId,
  };
}

export function toMessage(row: MessageRow): CompanionMessageRecord {
  let structuredPayload: CompanionMessageStructuredPayload | null = null;
  if (row.structured_payload_json) {
    const raw = parseJson<Record<string, unknown> | null>(
      row.structured_payload_json,
      null,
    );
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const { requestFingerprint: _fingerprint, ...publicPayload } = raw;
      structuredPayload = publicPayload as CompanionMessageStructuredPayload;
    }
  }
  const cursorSnapshot = row.cursor_snapshot_json
    ? parseJson<CompanionCursor | null>(row.cursor_snapshot_json, null)
    : null;
  const modelMeta = row.model_meta_json
    ? parseJson<CompanionModelMeta | null>(row.model_meta_json, null)
    : null;
  return {
    id: row.id,
    threadId: row.thread_id,
    seq: Number(row.seq),
    role: row.role,
    kind: row.kind,
    content: row.content,
    thought: row.thought,
    structuredPayload,
    cursorSnapshot,
    learningEventId: row.learning_event_id,
    requestId: row.request_id,
    modelMeta,
    createdAt: row.created_at,
  };
}

const CHAPTER_ROW_COLUMNS =
  'ch.id, ch.chapter_index, ch.title, ch.start_physical_page, ch.end_physical_page, ' +
  'ch.prep_start_physical_page, ch.prep_end_physical_page, ch.section_kind, ch.prep_enabled';

function findChapterRow(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
): ChapterRow | null {
  const row = db
    .prepare(
      `SELECT ${CHAPTER_ROW_COLUMNS} FROM book_chapters ch
       WHERE ch.id=? AND ch.book_id=?`,
    )
    .get(chapterId, bookId) as ChapterRow | undefined;
  return row ?? null;
}

export function checkChapterExists(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
): ChapterRow {
  const row = findChapterRow(db, bookId, chapterId);
  if (!row) sessionError(422, 'Chapter does not belong to this book.');
  return row;
}

export function defaultChapterForBook(
  db: DatabaseSync,
  bookId: string,
): ChapterRow | null {
  const progress = db
    .prepare('SELECT current_chapter_id FROM reading_progress WHERE book_id=?')
    .get(bookId) as { current_chapter_id: string | null } | undefined;
  if (progress?.current_chapter_id) {
    const current = db
      .prepare(
        `SELECT ${CHAPTER_ROW_COLUMNS} FROM book_chapters ch
         WHERE ch.id=? AND ch.book_id=? AND ${ACTIVE_CHAPTER_SQL}`,
      )
      .get(progress.current_chapter_id, bookId) as ChapterRow | undefined;
    if (current) return current;
  }
  const prepared = db
    .prepare(
      `SELECT ${CHAPTER_ROW_COLUMNS}
       FROM book_chapters ch JOIN chapter_prep_states ps
         ON ps.chapter_id=ch.id AND ps.book_id=ch.book_id
       WHERE ch.book_id=? AND ${ACTIVE_CHAPTER_SQL}
         AND ps.status IN ('ready','partial_available')
       ORDER BY ch.chapter_index ASC, ch.rowid ASC LIMIT 1`,
    )
    .get(bookId) as ChapterRow | undefined;
  if (prepared) return prepared;
  const firstActive = db
    .prepare(
      `SELECT ${CHAPTER_ROW_COLUMNS} FROM book_chapters ch
       WHERE ch.book_id=? AND ${ACTIVE_CHAPTER_SQL}
       ORDER BY ch.chapter_index ASC, ch.rowid ASC LIMIT 1`,
    )
    .get(bookId) as ChapterRow | undefined;
  if (firstActive) return firstActive;
  return findFirstChapterRow(db, bookId) ?? null;
}

function findFirstChapterRow(
  db: DatabaseSync,
  bookId: string,
): ChapterRow | undefined {
  return db
    .prepare(
      `SELECT ${CHAPTER_ROW_COLUMNS} FROM book_chapters ch
       WHERE ch.book_id=?
       ORDER BY ch.chapter_index ASC, ch.rowid ASC LIMIT 1`,
    )
    .get(bookId) as ChapterRow | undefined;
}

export function nextActiveChapter(
  db: DatabaseSync,
  bookId: string,
  current: ChapterRow | null,
): ChapterRow | null {
  const ordered = db
    .prepare(
      `SELECT ${CHAPTER_ROW_COLUMNS} FROM book_chapters ch
       WHERE ch.book_id=? AND ${ACTIVE_CHAPTER_SQL}
       ORDER BY ch.chapter_index ASC, ch.rowid ASC`,
    )
    .all(bookId) as unknown as ChapterRow[];
  if (ordered.length === 0) return null;
  if (!current) return ordered[0] ?? null;
  const index = ordered.findIndex((chapter) => chapter.id === current.id);
  if (index >= 0) return ordered[index + 1] ?? null;
  return (
    ordered.find((chapter) => chapter.chapter_index > current.chapter_index) ??
    null
  );
}

export function createPlanLoader(db: DatabaseSync, bookId: string) {
  const cache = new Map<string, LoadedChapter | null>();
  const chapterStatement = db.prepare(
    `SELECT ${CHAPTER_ROW_COLUMNS} FROM book_chapters ch
     WHERE ch.id=? AND ch.book_id=?`,
  );
  function loadChapter(chapterId: string): LoadedChapter | null {
    const chapter = chapterStatement.get(chapterId, bookId) as
      ChapterRow | undefined;
    if (!chapter) return null;
    const prepState = db
      .prepare(
        `SELECT pre_reading_map_json, companion_lesson_json FROM chapter_prep_states
         WHERE chapter_id=? AND book_id=?`,
      )
      .get(chapterId, bookId) as
      | {
          pre_reading_map_json: string | null;
          companion_lesson_json: string | null;
        }
      | undefined;
    const preReadingMap = parsePreReadingMap(prepState?.pre_reading_map_json);
    const companionLesson = parseStoredCompanionLesson(
      prepState?.companion_lesson_json ?? null,
    );
    if (!isActiveChapter(chapter))
      return {
        chapter,
        plan: planCompanionChapter({
          clusters: [],
          units: [],
          isolatedObjects: [],
        }),
        preReadingMap,
        companionLesson,
      };
    const units: CompanionPlannerUnit[] = (
      db
        .prepare(
          `SELECT id, unit_index, start_anchor_json, end_anchor_json,
             start_physical_page, end_physical_page
           FROM reading_units WHERE book_id=? AND chapter_id=?
           ORDER BY unit_index ASC, id ASC`,
        )
        .all(bookId, chapterId) as Array<{
        id: string;
        unit_index: number;
        start_anchor_json: string;
        end_anchor_json: string;
        start_physical_page: number;
        end_physical_page: number;
      }>
    ).map((row) => {
      const startAnchors = parseAnchors(row.start_anchor_json);
      const endAnchors = parseAnchors(row.end_anchor_json);
      const fallbackStart: QuoteAnchor = {
        kind: 'quote',
        physicalPage: Number(row.start_physical_page),
        printedPage: String(row.start_physical_page),
        layerType: 'native',
        startOffset: 0,
        endOffset: 0,
        quote: '',
        contextBefore: '',
        contextAfter: '',
      };
      return {
        id: row.id,
        unitIndex: Number(row.unit_index),
        startAnchor: startAnchors[0] ?? fallbackStart,
        endAnchor: endAnchors[0] ?? {
          ...fallbackStart,
          physicalPage: Number(row.end_physical_page),
          printedPage: String(row.end_physical_page),
        },
        startPhysicalPage: Number(row.start_physical_page),
        endPhysicalPage: Number(row.end_physical_page),
      };
    });
    const clusters: CompanionPlannerCluster[] = (
      db
        .prepare(
          `SELECT ac.id, ac.cluster_seq, ac.claim, ac.importance,
             ac.anchors_json, ac.unit_ids_json, ac.child_object_ids_json
           FROM argument_clusters ac
           WHERE ac.book_id=? AND ac.chapter_id=? AND ac.is_orphaned=0
             AND ac.stale=0
             AND ${visibleL1Sql('ac')}
           ORDER BY ac.cluster_seq ASC, ac.rowid ASC`,
        )
        .all(bookId, chapterId) as Array<{
        id: string;
        cluster_seq: number;
        claim: string;
        importance: number;
        anchors_json: string;
        unit_ids_json: string;
        child_object_ids_json: string;
      }>
    ).map((row) => ({
      id: row.id,
      clusterSeq: Number(row.cluster_seq),
      claim: String(row.claim),
      importance: Number(row.importance),
      anchors: parseAnchors(row.anchors_json),
      unitIds: parseStringArray(row.unit_ids_json),
      objectIds: parseStringArray(row.child_object_ids_json),
    }));
    const clusteredObjectIds = new Set(
      clusters.flatMap((cluster) => cluster.objectIds),
    );
    const isolatedObjects: CompanionPlannerObject[] = (
      db
        .prepare(
          `SELECT ko.id, ko.statement, ko.importance, ko.anchors_json
           FROM knowledge_objects ko
           WHERE ko.book_id=? AND ko.chapter_id=? AND ko.is_orphaned=0
             AND ko.status!='disabled' AND ${visibleL2Sql('ko')}
           ORDER BY ko.chapter_seq ASC, ko.rowid ASC`,
        )
        .all(bookId, chapterId) as Array<{
        id: string;
        statement: string;
        importance: number;
        anchors_json: string;
      }>
    )
      .filter((row) => !clusteredObjectIds.has(row.id))
      .map((row) => ({
        id: row.id,
        statement: String(row.statement),
        importance: Number(row.importance),
        anchors: parseAnchors(row.anchors_json),
      }));
    return {
      chapter,
      plan: planCompanionChapter({ clusters, units, isolatedObjects }),
      preReadingMap,
      companionLesson,
    };
  }
  return (chapterId: string | null): LoadedChapter | null => {
    if (!chapterId) return null;
    if (!cache.has(chapterId)) cache.set(chapterId, loadChapter(chapterId));
    return cache.get(chapterId) ?? null;
  };
}

type PlanLoader = ReturnType<typeof createPlanLoader>;

export function requireBook(db: DatabaseSync, bookId: string): BookRow {
  const row = db
    .prepare(
      `SELECT id, title, qa_language, cognitive_archetype, reading_goal, page_count
       FROM books WHERE id=? AND deleted_at IS NULL`,
    )
    .get(bookId) as BookRow | undefined;
  if (!row) sessionError(404, 'Book not found.');
  return row;
}

export function loadThreadRow(
  db: DatabaseSync,
  bookId: string,
  threadId: string,
): ThreadRow | null {
  const row = db
    .prepare(`SELECT * FROM companion_threads WHERE id=? AND book_id=?`)
    .get(threadId, bookId) as ThreadRow | undefined;
  return row ?? null;
}

export function requireThread(
  db: DatabaseSync,
  bookId: string,
  threadId: string,
): ThreadRow {
  requireBook(db, bookId);
  const row = loadThreadRow(db, bookId, threadId);
  if (!row) sessionError(404, 'Companion thread not found.');
  return row;
}

export function listThreadRows(db: DatabaseSync, bookId: string): ThreadRow[] {
  return db
    .prepare(
      `SELECT * FROM companion_threads WHERE book_id=?
       ORDER BY updated_at DESC, rowid DESC`,
    )
    .all(bookId) as unknown as ThreadRow[];
}

export function listMessageRows(
  db: DatabaseSync,
  threadId: string,
): MessageRow[] {
  return db
    .prepare(
      'SELECT * FROM companion_messages WHERE thread_id=? ORDER BY seq ASC',
    )
    .all(threadId) as unknown as MessageRow[];
}

export function loadReplayMessageRows(
  db: DatabaseSync,
  threadId: string,
  fromSeq: number,
): MessageRow[] {
  const nextUser = db
    .prepare(
      `SELECT seq FROM companion_messages
       WHERE thread_id=? AND seq>? AND role='user'
       ORDER BY seq ASC LIMIT 1`,
    )
    .get(threadId, fromSeq) as { seq: number } | undefined;
  return (nextUser
    ? db
        .prepare(
          `SELECT * FROM companion_messages
             WHERE thread_id=? AND seq>=? AND seq<? ORDER BY seq ASC`,
        )
        .all(threadId, fromSeq, nextUser.seq)
    : db
        .prepare(
          `SELECT * FROM companion_messages
             WHERE thread_id=? AND seq>=? ORDER BY seq ASC`,
        )
        .all(threadId, fromSeq)) as unknown as MessageRow[];
}

export function findMessageByRequestId(
  db: DatabaseSync,
  requestId: string,
): MessageRow | undefined {
  return db
    .prepare('SELECT * FROM companion_messages WHERE request_id=?')
    .get(requestId) as MessageRow | undefined;
}

export function maxMessageSeq(db: DatabaseSync, threadId: string): number {
  return Number(
    (
      db
        .prepare(
          'SELECT COALESCE(MAX(seq),0) AS max_seq FROM companion_messages WHERE thread_id=?',
        )
        .get(threadId) as { max_seq: number }
    ).max_seq,
  );
}

export function insertMessageRow(
  db: DatabaseSync,
  threadId: string,
  seq: number,
  draft: DraftMessage,
  createdAt: string,
): MessageRow {
  const id = randomUUID();
  const payload = draft.structuredPayload
    ? JSON.stringify(draft.structuredPayload)
    : null;
  db.prepare(
    `INSERT INTO companion_messages (
       id, thread_id, seq, role, kind, content, thought,
       structured_payload_json, cursor_snapshot_json, learning_event_id,
       request_id, model_meta_json, created_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    threadId,
    seq,
    draft.role,
    draft.kind,
    draft.content,
    draft.thought,
    payload,
    JSON.stringify(draft.cursorSnapshot),
    draft.learningEventId ?? null,
    draft.requestId,
    draft.modelMeta ? JSON.stringify(draft.modelMeta) : null,
    createdAt,
  );
  return db
    .prepare('SELECT * FROM companion_messages WHERE id=?')
    .get(id) as unknown as MessageRow;
}

export function insertThreadRow(
  db: DatabaseSync,
  input: {
    readonly id: string;
    readonly bookId: string;
    readonly title: string;
    readonly state: CursorState;
    readonly createdAt: string;
  },
): void {
  db.prepare(
    `INSERT INTO companion_threads (
       id, book_id, title, parent_thread_id, forked_before_message_id,
       cursor_chapter_id, cursor_cluster_id, cursor_unit_id, cursor_phase,
       track_mode, temp_track_override, intensity, active_hint_level,
       milestone_digests_json, pending_confirm_event_id, created_at, updated_at
     ) VALUES (?,?,?,NULL,NULL,?,?,?,?,?,?,?,?,'[]',NULL,?,?)`,
  ).run(
    input.id,
    input.bookId,
    input.title,
    input.state.chapterId,
    input.state.clusterId,
    input.state.unitId,
    input.state.phase,
    input.state.trackMode,
    input.state.tempTrackOverride,
    input.state.intensity,
    input.state.activeHintLevel,
    input.createdAt,
    input.createdAt,
  );
}

export function updateThreadRowSettings(
  db: DatabaseSync,
  input: {
    readonly threadId: string;
    readonly bookId: string;
    readonly title: string;
    readonly trackMode: CompanionTrackMode;
    readonly tempTrackOverride: 'coach_explain' | null;
    readonly intensity: CompanionIntensity;
    readonly updatedAt: string;
  },
): void {
  db.prepare(
    `UPDATE companion_threads
       SET title=?, track_mode=?, temp_track_override=?, intensity=?, updated_at=?
     WHERE id=? AND book_id=?`,
  ).run(
    input.title,
    input.trackMode,
    input.tempTrackOverride,
    input.intensity,
    input.updatedAt,
    input.threadId,
    input.bookId,
  );
}

export function saveThreadCursor(
  db: DatabaseSync,
  threadId: string,
  bookId: string,
  state: CursorState,
  updatedAt: string,
): void {
  db.prepare(
    `UPDATE companion_threads SET cursor_chapter_id=?, cursor_cluster_id=?,
       cursor_unit_id=?, cursor_phase=?, track_mode=?, temp_track_override=?,
       intensity=?, active_hint_level=?, pending_confirm_event_id=?, updated_at=?
     WHERE id=? AND book_id=?`,
  ).run(
    state.chapterId,
    state.clusterId,
    state.unitId,
    state.phase,
    state.trackMode,
    state.tempTrackOverride,
    state.intensity,
    state.activeHintLevel,
    state.pendingConfirmEventId,
    updatedAt,
    threadId,
    bookId,
  );
}

export function saveThreadMilestones(
  db: DatabaseSync,
  threadId: string,
  bookId: string,
  milestoneDigestsJson: string,
  updatedAt: string,
): void {
  db.prepare(
    `UPDATE companion_threads SET milestone_digests_json=?, updated_at=?
     WHERE id=? AND book_id=?`,
  ).run(milestoneDigestsJson, updatedAt, threadId, bookId);
}

export function deleteThreadRow(
  db: DatabaseSync,
  bookId: string,
  threadId: string,
): void {
  db.prepare('DELETE FROM companion_threads WHERE id=? AND book_id=?').run(
    threadId,
    bookId,
  );
}

export function loadPageRangeSourceText(
  db: DatabaseSync,
  bookId: string,
  startPhysicalPage: number,
  endPhysicalPage: number,
): string {
  const rows = db
    .prepare(
      `SELECT physical_page, layer_type, canonical_text, has_native_text
       FROM book_pages WHERE book_id=? AND physical_page BETWEEN ? AND ?
       ORDER BY physical_page ASC,
         CASE WHEN layer_type='native' AND has_native_text=1 THEN 0
              WHEN layer_type='ocr' THEN 1 ELSE 2 END`,
    )
    .all(bookId, startPhysicalPage, endPhysicalPage) as Array<{
    physical_page: number;
    layer_type: string;
    canonical_text: string;
    has_native_text: number;
  }>;
  const seen = new Set<number>();
  const pages: string[] = [];
  for (const row of rows) {
    const page = Number(row.physical_page);
    if (seen.has(page)) continue;
    const text = String(row.canonical_text ?? '');
    if (!text.trim()) continue;
    if (!(row.layer_type === 'ocr' || row.has_native_text === 1)) continue;
    seen.add(page);
    pages.push(`[Page ${page}]\n${text.trim()}`);
  }
  const joined = pages.join('\n');
  const chars = Array.from(joined);
  return chars.length > 6000 ? chars.slice(0, 6000).join('') : joined;
}

export function loadBeatSourceText(
  db: DatabaseSync,
  bookId: string,
  beat: CompanionBeatPlan,
): string {
  return loadPageRangeSourceText(
    db,
    bookId,
    beat.startPhysicalPage,
    beat.endPhysicalPage,
  );
}

export function loadChapterObjectIds(
  db: DatabaseSync,
  bookId: string,
  chapterId: string,
): string[] {
  return (
    db
      .prepare(
        `SELECT ko.id FROM knowledge_objects ko
         WHERE ko.book_id=? AND ko.chapter_id=? AND ko.is_orphaned=0
           AND ko.status!='disabled' AND ${visibleL2Sql('ko')}
         ORDER BY ko.chapter_seq ASC, ko.rowid ASC`,
      )
      .all(bookId, chapterId) as Array<{ id: string }>
  ).map((row) => row.id);
}

export function threadSummary(
  row: ThreadRow,
  loadPlan: PlanLoader,
): CompanionThreadSummary {
  const loaded = loadPlan(row.cursor_chapter_id);
  return {
    id: row.id,
    bookId: row.book_id,
    title: row.title,
    parentThreadId: row.parent_thread_id,
    forkedBeforeMessageId: row.forked_before_message_id,
    cursor: computeCursor(stateFromThread(row), loaded),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

type PendingConfirmDraftLoader = (
  row: ThreadRow,
) => CompanionPendingConfirmDraft | null;

export function detailFor(
  db: DatabaseSync,
  bookId: string,
  threadId: string,
  loadPlan: PlanLoader = createPlanLoader(db, bookId),
  pendingDraftLoader?: PendingConfirmDraftLoader,
): CompanionThreadDetail {
  const row = requireThread(db, bookId, threadId);
  const loaded = loadPlan(row.cursor_chapter_id);
  const messages = listMessageRows(db, threadId).map(toMessage);
  const state = stateFromThread(row);
  return {
    thread: threadSummary(row, loadPlan),
    messages,
    cursor: computeCursor(state, loaded),
    activeBeatSpan: activeBeatSpanFor(state, loaded),
    needsLessonUpgrade:
      loaded !== null &&
      hasPlayableContent(loaded) &&
      loaded.companionLesson === null,
    pendingConfirmDraft: pendingDraftLoader ? pendingDraftLoader(row) : null,
  };
}

export function buildThreadResponse(
  db: DatabaseSync,
  bookId: string,
  threadId: string,
  newMessages: readonly CompanionMessageRecord[],
  loadPlan: PlanLoader,
  pendingDraftLoader?: PendingConfirmDraftLoader,
): TurnResult {
  const row = requireThread(db, bookId, threadId);
  const loaded = loadPlan(row.cursor_chapter_id);
  const state = stateFromThread(row);
  return {
    threadId,
    thread: threadSummary(row, loadPlan),
    cursor: computeCursor(state, loaded),
    activeBeatSpan: activeBeatSpanFor(state, loaded),
    needsLessonUpgrade:
      loaded !== null &&
      hasPlayableContent(loaded) &&
      loaded.companionLesson === null,
    pendingConfirmDraft: pendingDraftLoader ? pendingDraftLoader(row) : null,
    messages: newMessages,
  };
}
