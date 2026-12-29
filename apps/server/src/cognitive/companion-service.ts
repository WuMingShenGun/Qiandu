import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  COMPANION_INTENSITIES,
  COMPANION_STANCE_KEYS,
  COMPANION_TRACK_MODES,
  COMPANION_TURN_ACTIONS,
  type BookQaLanguage,
  type CognitiveArchetype,
  type CompanionActiveBeatSpan,
  type CompanionCreateThreadRequest,
  type CompanionCursor,
  type CompanionCursorPhase,
  type CompanionDeleteThreadResponse,
  type CompanionIntensity,
  type CompanionMessageKind,
  type CompanionMessageRecord,
  type CompanionMessageStructuredPayload,
  type CompanionModelMeta,
  type CompanionStanceKey,
  type CompanionStreamEvent,
  type CompanionThreadDetail,
  type CompanionThreadResponse,
  type CompanionThreadSummary,
  type CompanionThreadsResponse,
  type CompanionTrackMode,
  type CompanionTurnAction,
  type CompanionTurnRequest,
  type CompanionUpdateThreadRequest,
  type HintLevel,
  type QuoteAnchor,
  type SectionKind,
} from '@qiandu/shared';
import { withImmediateTransaction } from '../db/database.ts';
import { ModelServiceError } from '../models/errors.ts';
import { ACTIVE_CHAPTER_SQL } from './active-chapter-sql.ts';
import { buildCompanionCoachPrompt } from './companion-prompts.ts';
import {
  planCompanionChapter,
  type CompanionBeatPlan,
  type CompanionChapterPlan,
  type CompanionClusterPlan,
  type CompanionPlannerCluster,
  type CompanionPlannerObject,
  type CompanionPlannerUnit,
} from './companion-beat-planner.ts';
import { createCognitiveAiGate } from './cognitive-ai-gate.ts';
import { visibleL1Sql, visibleL2Sql } from './graph-corrections-sql.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

interface BookRow {
  readonly id: string;
  readonly title: string;
  readonly qa_language: BookQaLanguage;
  readonly cognitive_archetype: CognitiveArchetype;
  readonly reading_goal: string | null;
  readonly page_count: number;
}

interface ChapterRow {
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

interface PreReadingMapShape {
  readonly questions: readonly {
    readonly stem: string;
    readonly whyItMatters: string | null;
  }[];
  readonly stance: {
    readonly stem: string;
    readonly options: readonly {
      readonly key: CompanionStanceKey;
      readonly label: string;
    }[];
  } | null;
}

interface LoadedChapter {
  readonly chapter: ChapterRow;
  readonly plan: CompanionChapterPlan;
  readonly preReadingMap: PreReadingMapShape | null;
}

interface ThreadRow {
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

interface MessageRow {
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

interface CursorState {
  readonly chapterId: string | null;
  readonly clusterId: string | null;
  readonly unitId: string | null;
  readonly phase: CompanionCursorPhase;
  readonly trackMode: CompanionTrackMode;
  readonly tempTrackOverride: 'coach_explain' | null;
  readonly intensity: CompanionIntensity;
  readonly activeHintLevel: HintLevel;
}

interface BeatPosition {
  readonly mode: 'cluster' | 'unit';
  readonly cluster: CompanionClusterPlan | null;
  readonly clusterIndex: number | null;
  readonly clusterTotal: number;
  readonly beats: readonly CompanionBeatPlan[];
  readonly beat: CompanionBeatPlan;
}

interface DraftMessage {
  readonly role: 'user' | 'assistant';
  readonly kind: CompanionMessageKind;
  readonly content: string;
  readonly thought: string | null;
  readonly structuredPayload: CompanionMessageStructuredPayload | null;
  readonly cursorSnapshot: CompanionCursor;
  readonly requestId: string | null;
  readonly modelMeta: CompanionModelMeta | null;
}

type TurnResult = Omit<Extract<CompanionStreamEvent, { type: 'done' }>, 'type'>;

interface NormalizedTurnInput {
  readonly requestId: string;
  readonly action: CompanionTurnAction;
  readonly text: string;
  readonly stanceKey: CompanionStanceKey | null;
  readonly currentPhysicalPage: number | null;
  readonly modelId: string | undefined;
  readonly reasoningLevel: CompanionTurnRequest['reasoningLevel'];
  readonly chapterId: string | null;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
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

function parsePreReadingMap(raw: unknown): PreReadingMapShape | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = parseJson<unknown>(raw, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return null;
  const record = parsed as Record<string, unknown>;
  if (record.schemaVer !== 1 || !Array.isArray(record.questions)) return null;
  const questions = record.questions.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const item = entry as Record<string, unknown>;
    if (typeof item.stem !== 'string' || !item.stem.trim()) return [];
    return [
      {
        stem: item.stem.trim(),
        whyItMatters:
          typeof item.whyItMatters === 'string' && item.whyItMatters.trim()
            ? item.whyItMatters.trim()
            : null,
      },
    ];
  });
  const stanceRaw = record.stance;
  let stance: PreReadingMapShape['stance'] = null;
  if (stanceRaw && typeof stanceRaw === 'object' && !Array.isArray(stanceRaw)) {
    const stanceRecord = stanceRaw as Record<string, unknown>;
    const options: Array<{
      readonly key: CompanionStanceKey;
      readonly label: string;
    }> = [];
    if (Array.isArray(stanceRecord.options)) {
      for (const option of stanceRecord.options) {
        if (!option || typeof option !== 'object' || Array.isArray(option))
          continue;
        const item = option as Record<string, unknown>;
        if (
          (item.key === 'A' || item.key === 'B' || item.key === 'C') &&
          typeof item.label === 'string' &&
          item.label.trim()
        )
          options.push({ key: item.key, label: item.label.trim() });
      }
    }
    if (options.length > 0)
      stance = {
        stem:
          typeof stanceRecord.stem === 'string' && stanceRecord.stem.trim()
            ? stanceRecord.stem.trim()
            : '',
        options,
      };
  }
  return { questions, stance };
}

function isActiveChapter(chapter: ChapterRow): boolean {
  return chapter.section_kind === 'content' && chapter.prep_enabled === 1;
}

function hasPlayableContent(loaded: LoadedChapter | null): boolean {
  if (!loaded || !isActiveChapter(loaded.chapter)) return false;
  const { plan } = loaded;
  return (
    plan.clusters.some((cluster) => cluster.beats.length > 0) ||
    plan.unitBeats.length > 0 ||
    plan.orphanChallenges.length > 0
  );
}

function stateFromThread(row: ThreadRow): CursorState {
  return {
    chapterId: row.cursor_chapter_id,
    clusterId: row.cursor_cluster_id,
    unitId: row.cursor_unit_id,
    phase: row.cursor_phase,
    trackMode: row.track_mode,
    tempTrackOverride: row.temp_track_override,
    intensity: row.intensity,
    activeHintLevel: row.active_hint_level,
  };
}

function effectiveTrackMode(state: CursorState): CompanionTrackMode {
  return state.tempTrackOverride ?? state.trackMode;
}

function computeCursor(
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

function findBeatIndex(
  beats: readonly CompanionBeatPlan[],
  unitId: string | null,
): number {
  if (beats.length === 0) return -1;
  if (unitId === null) return beats.length === 1 ? 0 : -1;
  return beats.findIndex(
    (beat) => beat.unitId === unitId || beat.unitIds.includes(unitId),
  );
}

function beatPosition(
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
      clusterIndex: index + 1,
      clusterTotal: plan.clusters.length,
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
      clusterIndex: null,
      clusterTotal: plan.clusters.length,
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
  const { beat } = position;
  return {
    startAnchor: beat.startAnchor,
    endAnchor: beat.endAnchor,
    startPhysicalPage: beat.startPhysicalPage,
    endPhysicalPage: beat.endPhysicalPage,
    beatIndex: beat.beatIndex,
    beatTotal: beat.beatTotal,
    clusterIndex: position.clusterIndex,
    clusterTotal: position.clusterTotal,
    clusterId: position.cluster?.clusterId ?? null,
    unitId: beat.unitId,
  };
}

function toMessage(row: MessageRow): CompanionMessageRecord {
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

function normalizeRequestId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200)
    sessionError(400, 'requestId 必须是 1 至 200 字符的非空文本。');
  return value.trim();
}

function normalizeAction(value: unknown): CompanionTurnAction {
  if (value === undefined) return 'message';
  if (
    typeof value !== 'string' ||
    !(COMPANION_TURN_ACTIONS as readonly string[]).includes(value)
  )
    sessionError(400, '不支持的伴读操作。');
  return value as CompanionTurnAction;
}

function assertTrackMode(value: unknown): CompanionTrackMode {
  if (
    typeof value !== 'string' ||
    !(COMPANION_TRACK_MODES as readonly string[]).includes(value)
  )
    sessionError(400, '伴读方式无效。');
  return value as CompanionTrackMode;
}

function assertIntensity(value: unknown): CompanionIntensity {
  if (
    typeof value !== 'string' ||
    !(COMPANION_INTENSITIES as readonly string[]).includes(value)
  )
    sessionError(400, '专注强度无效。');
  return value as CompanionIntensity;
}

function assertTitle(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200)
    sessionError(400, '伴读对话标题必须是 1 至 200 字符的非空文本。');
  return value.trim();
}

function assertOptionalChapterId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.includes('/') ||
    value.includes('\0')
  )
    sessionError(400, 'chapterId 无效。');
  return value;
}

function assertStanceKey(value: unknown): CompanionStanceKey | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    !(COMPANION_STANCE_KEYS as readonly string[]).includes(value)
  )
    sessionError(400, 'stanceKey 无效。');
  return value as CompanionStanceKey;
}

function parseMilestones(raw: string): readonly unknown[] {
  const parsed = parseJson<unknown>(raw, []);
  return Array.isArray(parsed) ? parsed : [];
}

function createPlanLoader(db: DatabaseSync, bookId: string) {
  const cache = new Map<string, LoadedChapter | null>();
  const chapterStatement = db.prepare(
    `SELECT id, chapter_index, title, start_physical_page, end_physical_page,
       prep_start_physical_page, prep_end_physical_page, section_kind, prep_enabled
     FROM book_chapters WHERE id=? AND book_id=?`,
  );
  function loadChapter(chapterId: string): LoadedChapter | null {
    const chapter = chapterStatement.get(chapterId, bookId) as
      ChapterRow | undefined;
    if (!chapter) return null;
    const prepState = db
      .prepare(
        `SELECT pre_reading_map_json FROM chapter_prep_states
         WHERE chapter_id=? AND book_id=?`,
      )
      .get(chapterId, bookId) as
      { pre_reading_map_json: string | null } | undefined;
    const preReadingMap = parsePreReadingMap(prepState?.pre_reading_map_json);
    if (!isActiveChapter(chapter))
      return {
        chapter,
        plan: planCompanionChapter({
          clusters: [],
          units: [],
          isolatedObjects: [],
        }),
        preReadingMap,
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
    };
  }
  return (chapterId: string | null): LoadedChapter | null => {
    if (!chapterId) return null;
    if (!cache.has(chapterId)) cache.set(chapterId, loadChapter(chapterId));
    return cache.get(chapterId) ?? null;
  };
}

type PlanLoader = ReturnType<typeof createPlanLoader>;

function nextActiveChapter(
  db: DatabaseSync,
  bookId: string,
  current: ChapterRow | null,
): ChapterRow | null {
  const ordered = db
    .prepare(
      `SELECT id, chapter_index, title, start_physical_page, end_physical_page,
         prep_start_physical_page, prep_end_physical_page, section_kind, prep_enabled
       FROM book_chapters ch WHERE ch.book_id=? AND ${ACTIVE_CHAPTER_SQL}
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

function hasCompanionLesson(db: DatabaseSync, chapterId: string): boolean {
  const column = db
    .prepare(
      "SELECT 1 AS present FROM pragma_table_info('chapter_prep_states') WHERE name='companion_lesson_json'",
    )
    .get() as { present: number } | undefined;
  if (!column) return false;
  const row = db
    .prepare(
      'SELECT companion_lesson_json AS lesson FROM chapter_prep_states WHERE chapter_id=?',
    )
    .get(chapterId) as { lesson?: unknown } | undefined;
  return typeof row?.lesson === 'string' && row.lesson.trim().length > 0;
}

function buildContradictionMap(loaded: LoadedChapter): {
  readonly coreQuestion: string;
  readonly targetMisconception: string;
} {
  const map = loaded.preReadingMap;
  const firstQuestion = map?.questions[0];
  const firstCluster = loaded.plan.clusters[0];
  const firstOrphan = loaded.plan.orphanChallenges[0];
  const coreQuestion =
    map?.stance?.stem ||
    firstQuestion?.stem ||
    firstCluster?.claim ||
    firstOrphan?.statement ||
    `本章「${loaded.chapter.title}」的核心问题是什么？`;
  const targetMisconception =
    map?.questions.find((question) => question.whyItMatters)?.whyItMatters ??
    '先别急着下结论——带着自己的直觉去读，看看原文在哪里推翻或修正它。';
  return { coreQuestion, targetMisconception };
}

function buildStancePrompt(loaded: LoadedChapter, coreQuestion: string) {
  const stance = loaded.preReadingMap?.stance;
  const question = stance?.stem || coreQuestion;
  const configured = (stance?.options ?? [])
    .filter((option) => option.key !== 'C')
    .slice(0, 2);
  const options: Array<{
    readonly key: CompanionStanceKey;
    readonly label: string;
  }> = [...configured];
  if (!options.some((option) => option.key === 'A'))
    options.unshift({
      key: 'A',
      label: '凭直觉先猜：这个说法多半成立',
    });
  if (!options.some((option) => option.key === 'B'))
    options.push({
      key: 'B',
      label: '凭直觉先猜：这里多半有反例或前提',
    });
  return {
    question,
    options: options.slice(0, 2),
    skipLabel: '暂无直觉',
  };
}

interface OpeningView {
  readonly phase: 'chapter_opening' | 'chapter_done';
  readonly content: string;
  readonly structuredPayload: CompanionMessageStructuredPayload;
}

function buildOpeningView(
  book: BookRow,
  loaded: LoadedChapter | null,
  intensity: CompanionIntensity,
  nextChapter: ChapterRow | null,
): OpeningView {
  const continuation = {
    nextChapterId: nextChapter?.id ?? null,
    nextChapterTitle: nextChapter?.title ?? null,
    isLastChapter: nextChapter === null,
  };
  if (!hasPlayableContent(loaded)) {
    return {
      phase: 'chapter_done',
      content:
        '这一章暂时还没有可供伴读的备课内容或正文段落，所以还不能开始分拍领读。你可以先完成本章备课，或切换到其他章节再开始对话。',
      structuredPayload: {
        honestNotice: '当前章尚未备课，或正文暂时为空。',
        chapterContinuation: continuation,
      },
    };
  }
  const chapter = loaded!;
  const plan = chapter.plan;
  const contradictionMap = buildContradictionMap(chapter);
  const teasers = plan.clusters.map((cluster) => {
    const earliestAnchor = cluster.anchors[0];
    return {
      clusterId: cluster.clusterId,
      claim: cluster.claim,
      physicalPage:
        earliestAnchor?.physicalPage ??
        cluster.beats[0]?.startPhysicalPage ??
        null,
    };
  });
  const teaserSort = (
    left: (typeof teasers)[number],
    right: (typeof teasers)[number],
  ) =>
    (left.physicalPage ?? Number.MAX_SAFE_INTEGER) -
      (right.physicalPage ?? Number.MAX_SAFE_INTEGER) ||
    plan.clusters.findIndex((cluster) => cluster.clusterId === left.clusterId) -
      plan.clusters.findIndex(
        (cluster) => cluster.clusterId === right.clusterId,
      );
  teasers.sort(teaserSort);
  const stancePrompt =
    intensity === 'light'
      ? null
      : buildStancePrompt(chapter, contradictionMap.coreQuestion);
  const lines: string[] = [
    `**本章核心问题**：${contradictionMap.coreQuestion}`,
    `**先留意这个旧直觉**：${contradictionMap.targetMisconception}`,
  ];
  if (teasers.length > 0) {
    lines.push(`**这一章会依次经过 ${teasers.length} 个论点**：`);
    teasers.forEach((teaser, index) => {
      lines.push(
        `${index + 1}. ${teaser.claim}${teaser.physicalPage ? `（第 ${teaser.physicalPage} 页）` : ''}`,
      );
    });
  } else if (plan.orphanChallenges.length > 0) {
    lines.push(
      '这一章没有成组的论点，我们会按原文顺序一小段一小段读过去，并挑一两个关键知识点轻轻过招。',
    );
  } else {
    lines.push('这一章没有成组的论点，我们会按原文顺序一小段一小段读过去。');
  }
  if (intensity === 'light') {
    lines.push(
      '今天用轻度模式，省去预测追问，我们直接顺着正文一小段一小段推进。',
    );
  } else if (stancePrompt) {
    lines.push(`**先说说你的直觉**：${stancePrompt.question}`);
  }
  return {
    phase: 'chapter_opening',
    content: lines.join('\n\n'),
    structuredPayload: {
      contradictionMap,
      argumentTeasers: teasers,
      ...(stancePrompt ? { stancePrompt } : {}),
    },
  };
}

export function createCompanionService(runtime: PrepRuntime) {
  const { db, clock, gateway, appRoot, promptsDir } = runtime;
  const gate = createCognitiveAiGate(db);
  const active = new Map<
    string,
    {
      readonly controller: AbortController;
      readonly requestId: string;
      readonly fingerprint: string;
    }
  >();
  const inflight = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly promise: Promise<TurnResult>;
    }
  >();

  function requireBook(bookId: string): BookRow {
    const row = db
      .prepare(
        `SELECT id, title, qa_language, cognitive_archetype, reading_goal, page_count
         FROM books WHERE id=? AND deleted_at IS NULL`,
      )
      .get(bookId) as BookRow | undefined;
    if (!row) sessionError(404, 'Book not found.');
    return row;
  }

  function requireThread(bookId: string, threadId: string): ThreadRow {
    requireBook(bookId);
    const row = db
      .prepare(`SELECT * FROM companion_threads WHERE id=? AND book_id=?`)
      .get(threadId, bookId) as ThreadRow | undefined;
    if (!row) sessionError(404, 'Companion thread not found.');
    return row;
  }

  function checkChapterExists(bookId: string, chapterId: string) {
    const row = db
      .prepare('SELECT 1 AS ok FROM book_chapters WHERE book_id=? AND id=?')
      .get(bookId, chapterId);
    if (!row) sessionError(422, 'Chapter does not belong to this book.');
  }

  function defaultChapterForBook(bookId: string): ChapterRow | null {
    const progress = db
      .prepare(
        'SELECT current_chapter_id FROM reading_progress WHERE book_id=?',
      )
      .get(bookId) as { current_chapter_id: string | null } | undefined;
    if (progress?.current_chapter_id) {
      const current = db
        .prepare(
          `SELECT id, chapter_index, title, start_physical_page, end_physical_page,
             prep_start_physical_page, prep_end_physical_page, section_kind, prep_enabled
           FROM book_chapters ch WHERE ch.id=? AND ch.book_id=? AND ${ACTIVE_CHAPTER_SQL}`,
        )
        .get(progress.current_chapter_id, bookId) as ChapterRow | undefined;
      if (current) return current;
    }
    const prepared = db
      .prepare(
        `SELECT ch.id, ch.chapter_index, ch.title, ch.start_physical_page, ch.end_physical_page,
           ch.prep_start_physical_page, ch.prep_end_physical_page, ch.section_kind, ch.prep_enabled
         FROM book_chapters ch JOIN chapter_prep_states ps ON ps.chapter_id=ch.id AND ps.book_id=ch.book_id
         WHERE ch.book_id=? AND ${ACTIVE_CHAPTER_SQL}
           AND ps.status IN ('ready','partial_available')
         ORDER BY ch.chapter_index ASC, ch.rowid ASC LIMIT 1`,
      )
      .get(bookId) as ChapterRow | undefined;
    if (prepared) return prepared;
    const firstActive = db
      .prepare(
        `SELECT id, chapter_index, title, start_physical_page, end_physical_page,
           prep_start_physical_page, prep_end_physical_page, section_kind, prep_enabled
         FROM book_chapters ch WHERE ch.book_id=? AND ${ACTIVE_CHAPTER_SQL}
         ORDER BY ch.chapter_index ASC, ch.rowid ASC LIMIT 1`,
      )
      .get(bookId) as ChapterRow | undefined;
    if (firstActive) return firstActive;
    return (
      (db
        .prepare(
          `SELECT id, chapter_index, title, start_physical_page, end_physical_page,
             prep_start_physical_page, prep_end_physical_page, section_kind, prep_enabled
           FROM book_chapters WHERE book_id=?
           ORDER BY chapter_index ASC, rowid ASC LIMIT 1`,
        )
        .get(bookId) as ChapterRow | undefined) ?? null
    );
  }

  function threadSummary(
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

  function detailFor(
    bookId: string,
    threadId: string,
    loadPlan: PlanLoader = createPlanLoader(db, bookId),
  ): CompanionThreadDetail {
    const row = requireThread(bookId, threadId);
    const loaded = loadPlan(row.cursor_chapter_id);
    const messages = (
      db
        .prepare(
          'SELECT * FROM companion_messages WHERE thread_id=? ORDER BY seq ASC',
        )
        .all(threadId) as unknown as MessageRow[]
    ).map(toMessage);
    const state = stateFromThread(row);
    return {
      thread: threadSummary(row, loadPlan),
      messages,
      cursor: computeCursor(state, loaded),
      activeBeatSpan: activeBeatSpanFor(state, loaded),
      needsLessonUpgrade: row.cursor_chapter_id
        ? !hasCompanionLesson(db, row.cursor_chapter_id)
        : false,
    };
  }

  function listThreads(bookId: string): CompanionThreadsResponse {
    requireBook(bookId);
    const loadPlan = createPlanLoader(db, bookId);
    const rows = db
      .prepare(
        `SELECT * FROM companion_threads WHERE book_id=?
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(bookId) as unknown as ThreadRow[];
    return { threads: rows.map((row) => threadSummary(row, loadPlan)) };
  }

  function getThread(
    bookId: string,
    threadId: string,
  ): CompanionThreadResponse {
    return { detail: detailFor(bookId, threadId) };
  }

  function insertMessageInTx(
    threadId: string,
    seq: number,
    draft: DraftMessage,
    createdAt: string,
    extraPayload?: Record<string, unknown>,
  ): string {
    const id = randomUUID();
    const payload = draft.structuredPayload
      ? { ...draft.structuredPayload, ...(extraPayload ?? {}) }
      : extraPayload
        ? extraPayload
        : null;
    db.prepare(
      `INSERT INTO companion_messages (
         id, thread_id, seq, role, kind, content, thought,
         structured_payload_json, cursor_snapshot_json, learning_event_id,
         request_id, model_meta_json, created_at
       ) VALUES (?,?,?,?,?,?,?,?,?,NULL,?,?,?)`,
    ).run(
      id,
      threadId,
      seq,
      draft.role,
      draft.kind,
      draft.content,
      draft.thought,
      payload ? JSON.stringify(payload) : null,
      JSON.stringify(draft.cursorSnapshot),
      draft.requestId,
      draft.modelMeta ? JSON.stringify(draft.modelMeta) : null,
      createdAt,
    );
    return id;
  }

  function buildThreadResponse(
    bookId: string,
    threadId: string,
    newMessages: readonly CompanionMessageRecord[],
    loadPlan: PlanLoader,
  ): TurnResult {
    const row = requireThread(bookId, threadId);
    const loaded = loadPlan(row.cursor_chapter_id);
    const state = stateFromThread(row);
    return {
      threadId,
      thread: threadSummary(row, loadPlan),
      cursor: computeCursor(state, loaded),
      activeBeatSpan: activeBeatSpanFor(state, loaded),
      needsLessonUpgrade: row.cursor_chapter_id
        ? !hasCompanionLesson(db, row.cursor_chapter_id)
        : false,
      messages: newMessages,
    };
  }

  function createThread(
    bookId: string,
    request: CompanionCreateThreadRequest = {},
  ): CompanionThreadResponse {
    const book = requireBook(bookId);
    const now = clock.toIsoString();
    const explicitChapterId =
      request.chapterId === undefined
        ? null
        : assertOptionalChapterId(request.chapterId);
    if (explicitChapterId) checkChapterExists(bookId, explicitChapterId);
    const chapter = explicitChapterId
      ? ((db
          .prepare(
            `SELECT id, chapter_index, title, start_physical_page, end_physical_page,
               prep_start_physical_page, prep_end_physical_page, section_kind, prep_enabled
             FROM book_chapters WHERE id=? AND book_id=?`,
          )
          .get(explicitChapterId, bookId) as ChapterRow | undefined) ?? null)
      : defaultChapterForBook(bookId);
    const trackMode =
      request.trackMode === undefined
        ? 'read_guided'
        : assertTrackMode(request.trackMode);
    const intensity =
      request.intensity === undefined
        ? 'standard'
        : assertIntensity(request.intensity);
    const title =
      request.title === undefined
        ? chapter?.title?.trim() || '伴读对话'
        : assertTitle(request.title);
    const loadPlan = createPlanLoader(db, bookId);
    const loaded = loadPlan(chapter?.id ?? null);
    const next = nextActiveChapter(db, bookId, chapter);
    const opening = buildOpeningView(book, loaded, intensity, next);
    const state: CursorState = {
      chapterId: chapter?.id ?? null,
      clusterId: null,
      unitId: null,
      phase: opening.phase,
      trackMode,
      tempTrackOverride: null,
      intensity,
      activeHintLevel: 'none',
    };
    const cursor = computeCursor(state, loaded);
    const threadId = randomUUID();
    const openingDraft: DraftMessage = {
      role: 'assistant',
      kind: 'opening',
      content: opening.content,
      thought: null,
      structuredPayload: opening.structuredPayload,
      cursorSnapshot: cursor,
      requestId: null,
      modelMeta: null,
    };
    const detail = withImmediateTransaction(db, () => {
      db.prepare(
        `INSERT INTO companion_threads (
           id, book_id, title, parent_thread_id, forked_before_message_id,
           cursor_chapter_id, cursor_cluster_id, cursor_unit_id, cursor_phase,
           track_mode, temp_track_override, intensity, active_hint_level,
           milestone_digests_json, pending_confirm_event_id, created_at, updated_at
         ) VALUES (?,?,?,NULL,NULL,?,NULL,NULL,?,?,NULL,?,?,'[]',NULL,?,?)`,
      ).run(
        threadId,
        bookId,
        title,
        state.chapterId,
        state.phase,
        state.trackMode,
        state.intensity,
        state.activeHintLevel,
        now,
        now,
      );
      insertMessageInTx(threadId, 1, openingDraft, now);
      return detailFor(bookId, threadId, loadPlan);
    });
    return { detail };
  }

  function updateThread(
    bookId: string,
    threadId: string,
    request: CompanionUpdateThreadRequest,
  ): CompanionThreadResponse {
    const book = requireBook(bookId);
    const current = requireThread(bookId, threadId);
    if (active.has(threadId))
      sessionError(409, '这条伴读对话正在生成回复，暂时不能修改。');
    const now = clock.toIsoString();
    const loadPlan = createPlanLoader(db, bookId);
    const title =
      request.title === undefined ? undefined : assertTitle(request.title);
    const trackMode =
      request.trackMode === undefined
        ? undefined
        : assertTrackMode(request.trackMode);
    const intensity =
      request.intensity === undefined
        ? undefined
        : assertIntensity(request.intensity);
    const chapterId =
      request.chapterId === undefined
        ? undefined
        : assertOptionalChapterId(request.chapterId);
    if (chapterId !== undefined) {
      if (!chapterId) sessionError(400, 'chapterId 无效。');
      checkChapterExists(bookId, chapterId);
    }
    withImmediateTransaction(db, () => {
      db.prepare(
        `UPDATE companion_threads SET title=?, track_mode=?, intensity=?, updated_at=?
         WHERE id=? AND book_id=?`,
      ).run(
        title ?? current.title,
        trackMode ?? current.track_mode,
        intensity ?? current.intensity,
        now,
        threadId,
        bookId,
      );
      if (chapterId) {
        const chapter = db
          .prepare(
            `SELECT id, chapter_index, title, start_physical_page, end_physical_page,
               prep_start_physical_page, prep_end_physical_page, section_kind, prep_enabled
             FROM book_chapters WHERE id=? AND book_id=?`,
          )
          .get(chapterId, bookId) as unknown as ChapterRow;
        const loaded = loadPlan(chapter.id);
        const next = nextActiveChapter(db, bookId, chapter);
        const opening = buildOpeningView(
          book,
          loaded,
          intensity ?? current.intensity,
          next,
        );
        const state: CursorState = {
          chapterId: chapter.id,
          clusterId: null,
          unitId: null,
          phase: opening.phase,
          trackMode: trackMode ?? current.track_mode,
          tempTrackOverride: null,
          intensity: intensity ?? current.intensity,
          activeHintLevel: 'none',
        };
        const cursor = computeCursor(state, loaded);
        const content = `（已把这条对话切到《${chapter.title}》。）\n\n${opening.content}`;
        const nextSeq =
          Number(
            (
              db
                .prepare(
                  'SELECT COALESCE(MAX(seq),0) AS max_seq FROM companion_messages WHERE thread_id=?',
                )
                .get(threadId) as { max_seq: number }
            ).max_seq,
          ) + 1;
        insertMessageInTx(
          threadId,
          nextSeq,
          {
            role: 'assistant',
            kind: 'opening',
            content,
            thought: null,
            structuredPayload: opening.structuredPayload,
            cursorSnapshot: cursor,
            requestId: null,
            modelMeta: null,
          },
          now,
        );
        db.prepare(
          `UPDATE companion_threads SET cursor_chapter_id=?, cursor_cluster_id=NULL,
             cursor_unit_id=NULL, cursor_phase=?, temp_track_override=NULL,
             active_hint_level='none', updated_at=? WHERE id=? AND book_id=?`,
        ).run(chapter.id, opening.phase, now, threadId, bookId);
      }
    });
    return { detail: detailFor(bookId, threadId, loadPlan) };
  }

  function deleteThread(
    bookId: string,
    threadId: string,
  ): CompanionDeleteThreadResponse {
    requireThread(bookId, threadId);
    const running = active.get(threadId);
    if (running)
      running.controller.abort(
        new DOMException('Thread deleted.', 'AbortError'),
      );
    withImmediateTransaction(db, () => {
      db.prepare('DELETE FROM companion_threads WHERE id=? AND book_id=?').run(
        threadId,
        bookId,
      );
    });
    return { deletedThreadId: threadId };
  }

  function cancelThread(
    bookId: string,
    threadId: string,
    requestId?: string,
  ): boolean {
    requireThread(bookId, threadId);
    const normalized =
      requestId === undefined ? undefined : normalizeRequestId(requestId);
    const running = active.get(threadId);
    if (!running || (normalized && running.requestId !== normalized))
      return false;
    running.controller.abort(
      new DOMException('Canceled by reader.', 'AbortError'),
    );
    return true;
  }

  function checkPhysicalPage(book: BookRow, page: number) {
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > Number(book.page_count ?? 0)
    )
      sessionError(400, '页码超出当前书范围。');
  }

  function loadBeatSourceText(bookId: string, beat: CompanionBeatPlan): string {
    const rows = db
      .prepare(
        `SELECT physical_page, layer_type, canonical_text, has_native_text
         FROM book_pages WHERE book_id=? AND physical_page BETWEEN ? AND ?
         ORDER BY physical_page ASC,
           CASE WHEN layer_type='native' AND has_native_text=1 THEN 0
                WHEN layer_type='ocr' THEN 1 ELSE 2 END`,
      )
      .all(bookId, beat.startPhysicalPage, beat.endPhysicalPage) as Array<{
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

  function normalizedTurnInput(
    input: CompanionTurnRequest,
  ): NormalizedTurnInput {
    const requestId = normalizeRequestId(input.requestId);
    const action = normalizeAction(input.action);
    if (input.text !== undefined && typeof input.text !== 'string')
      sessionError(400, 'text 必须是文本。');
    const text = (input.text ?? '').trim();
    if (action === 'message' && !text) sessionError(400, '消息内容不能为空。');
    if (text.length > 8000) sessionError(400, '消息内容过长。');
    const stanceKey = assertStanceKey(input.stanceKey);
    if (action === 'select_stance' && !stanceKey)
      sessionError(400, 'select_stance 需要 stanceKey。');
    const currentPhysicalPage =
      input.currentPhysicalPage === undefined
        ? null
        : input.currentPhysicalPage;
    if (
      currentPhysicalPage !== null &&
      (typeof currentPhysicalPage !== 'number' ||
        !Number.isSafeInteger(currentPhysicalPage) ||
        currentPhysicalPage < 1)
    )
      sessionError(400, '页码无效。');
    if (input.modelId !== undefined) {
      if (typeof input.modelId !== 'string' || !input.modelId.trim())
        sessionError(400, 'modelId 无效。');
    }
    const reasoningLevel = input.reasoningLevel;
    if (
      reasoningLevel !== undefined &&
      !['minimal', 'low', 'medium', 'high', 'max'].includes(reasoningLevel)
    )
      sessionError(400, '思考档位无效。');
    const chapterId =
      input.chapterId === undefined
        ? null
        : assertOptionalChapterId(input.chapterId);
    return {
      requestId,
      action,
      text,
      stanceKey,
      currentPhysicalPage,
      modelId: input.modelId?.trim(),
      reasoningLevel,
      chapterId,
    };
  }

  function turnFingerprint(
    bookId: string,
    threadId: string,
    input: NormalizedTurnInput,
  ): string {
    return createHash('sha256')
      .update(
        JSON.stringify([
          bookId,
          threadId,
          input.action,
          input.text,
          input.stanceKey,
          input.chapterId,
          input.currentPhysicalPage,
          input.modelId ?? null,
          input.reasoningLevel ?? null,
        ]),
      )
      .digest('hex');
  }

  function readRequestFingerprint(raw: string | null): string | null {
    const parsed = parseJson<Record<string, unknown> | null>(raw, null);
    return parsed && typeof parsed.requestFingerprint === 'string'
      ? parsed.requestFingerprint
      : null;
  }

  function replayTurn(
    bookId: string,
    threadId: string,
    duplicate: MessageRow,
  ): TurnResult {
    const loadPlan = createPlanLoader(db, bookId);
    const nextUser = db
      .prepare(
        `SELECT seq FROM companion_messages
         WHERE thread_id=? AND seq>? AND role='user'
         ORDER BY seq ASC LIMIT 1`,
      )
      .get(threadId, duplicate.seq) as { seq: number } | undefined;
    const rows = (nextUser
      ? db
          .prepare(
            `SELECT * FROM companion_messages
               WHERE thread_id=? AND seq>=? AND seq<? ORDER BY seq ASC`,
          )
          .all(threadId, duplicate.seq, nextUser.seq)
      : db
          .prepare(
            `SELECT * FROM companion_messages
               WHERE thread_id=? AND seq>=? ORDER BY seq ASC`,
          )
          .all(threadId, duplicate.seq)) as unknown as MessageRow[];
    return buildThreadResponse(bookId, threadId, rows.map(toMessage), loadPlan);
  }

  async function executeTurn(
    book: BookRow,
    thread: ThreadRow,
    input: NormalizedTurnInput,
    fingerprint: string,
    signal: AbortSignal,
    onEvent: ((event: CompanionStreamEvent) => void) | undefined,
    emitCursor: (cursor: CompanionCursor) => void,
  ): Promise<TurnResult> {
    const bookId = book.id;
    const threadId = thread.id;
    const now = clock.toIsoString();
    const loadPlan = createPlanLoader(db, bookId);
    const existingRows = db
      .prepare(
        'SELECT * FROM companion_messages WHERE thread_id=? ORDER BY seq ASC',
      )
      .all(threadId) as unknown as MessageRow[];
    const existingMessages = existingRows.map(toMessage);
    const drafts: DraftMessage[] = [];
    let state = stateFromThread(thread);
    let callCounter = 0;

    const throwIfAborted = () => {
      if (!signal.aborted) return;
      throw signal.reason ?? new DOMException('Canceled.', 'AbortError');
    };
    const emit = (event: CompanionStreamEvent) => {
      if (signal.aborted) return;
      onEvent?.(event);
    };
    const loadedFor = (): LoadedChapter | null => loadPlan(state.chapterId);
    const cursorNow = () => computeCursor(state, loadedFor());
    const publishCursor = () => {
      emitCursor(cursorNow());
    };
    const attachSnapshot = (payload: Record<string, unknown>) => ({
      ...payload,
      requestFingerprint: fingerprint,
    });

    function pushUserMessage(
      content: string,
      payload: CompanionMessageStructuredPayload,
    ) {
      drafts.push({
        role: 'user',
        kind: 'coach_turn',
        content,
        thought: null,
        structuredPayload: payload,
        cursorSnapshot: computeCursor(state, loadedFor()),
        requestId: input.requestId,
        modelMeta: null,
      });
    }

    function pushAssistantMessage(
      kind: CompanionMessageKind,
      content: string,
      payload: CompanionMessageStructuredPayload | null,
      thought: string | null,
      modelMeta: CompanionModelMeta | null,
    ) {
      drafts.push({
        role: 'assistant',
        kind,
        content,
        thought,
        structuredPayload: payload,
        cursorSnapshot: cursorNow(),
        requestId: null,
        modelMeta,
      });
    }

    function recentMessagesPayload() {
      const rows: MessageRow[] = existingRows.slice(-6);
      return [
        ...rows.map((row) => ({
          role: row.role,
          kind: row.kind,
          content: row.content.slice(0, 600),
        })),
        ...drafts.slice(-6).map((draft) => ({
          role: draft.role,
          kind: draft.kind,
          content: draft.content.slice(0, 600),
        })),
      ].slice(-8);
    }

    function lastPredictionText(): string | null {
      const all: Array<{
        role: string;
        content: string;
        payload: CompanionMessageStructuredPayload | null;
        snapshot: CompanionCursor | null;
      }> = [
        ...existingMessages.map((message) => ({
          role: message.role,
          content: message.content,
          payload: message.structuredPayload,
          snapshot: message.cursorSnapshot,
        })),
        ...drafts.map((draft) => ({
          role: draft.role,
          content: draft.content,
          payload: draft.structuredPayload,
          snapshot: draft.cursorSnapshot,
        })),
      ];
      for (let index = all.length - 1; index >= 0; index--) {
        const item = all[index]!;
        if (
          item.role === 'user' &&
          item.payload?.action === 'message' &&
          item.snapshot?.phase === 'beat_predict' &&
          item.snapshot.clusterId === state.clusterId &&
          item.snapshot.unitId === state.unitId
        )
          return item.content;
      }
      return null;
    }

    async function callCoach(
      promptPhase: CompanionCursorPhase,
      extra: Record<string, unknown> = {},
    ): Promise<{
      readonly text: string;
      readonly thought: string | null;
      readonly modelMeta: CompanionModelMeta;
    }> {
      throwIfAborted();
      const loaded = loadedFor();
      const position = beatPosition(loaded, state);
      const cluster = position?.cluster ?? null;
      const beat = position?.beat ?? null;
      const modelRequestId = `${input.requestId}#c${callCounter++}`;
      gateway.assertRequestAvailable(modelRequestId);
      const selection = {
        requestId: modelRequestId,
        taskType: 'chat' as const,
        model: input.modelId,
        reasoningLevel: input.reasoningLevel,
      };
      gateway.validateModelSelection(selection);
      const nextChapter = loaded
        ? nextActiveChapter(db, bookId, loaded.chapter)
        : nextActiveChapter(db, bookId, null);
      const promptInput: Record<string, unknown> = {
        bookTitle: book.title,
        qaLanguage: book.qa_language,
        cognitiveArchetype: book.cognitive_archetype,
        readingGoal: book.reading_goal,
        trackMode: effectiveTrackMode(state),
        intensity: state.intensity,
        cursorPhase: promptPhase,
        hintLevel: state.activeHintLevel,
        chapter: loaded
          ? {
              chapterId: loaded.chapter.id,
              title: loaded.chapter.title,
              chapterIndex: loaded.chapter.chapter_index,
              isLastChapter: nextChapter === null,
            }
          : null,
        cluster: cluster
          ? {
              clusterId: cluster.clusterId,
              claim: cluster.claim,
              clusterIndex: position?.clusterIndex ?? null,
              clusterTotal: position?.clusterTotal ?? 0,
              importance: cluster.importance,
              beatTotal: cluster.beats.length,
            }
          : null,
        beat: beat
          ? {
              beatIndex: beat.beatIndex,
              beatTotal: beat.beatTotal,
              startPhysicalPage: beat.startPhysicalPage,
              endPhysicalPage: beat.endPhysicalPage,
              startAnchor: beat.startAnchor,
              endAnchor: beat.endAnchor,
              isFinal: beat.isFinal,
              unitIds: beat.unitIds,
            }
          : null,
        unitSourceText:
          loaded && beat ? loadBeatSourceText(bookId, beat) : null,
        readerMessage: input.text || null,
        readerPhysicalPage: input.currentPhysicalPage,
        previousPrediction: lastPredictionText(),
        recentMessages: recentMessagesPayload(),
        milestoneDigests: parseMilestones(thread.milestone_digests_json),
        ...extra,
      };
      const prompt = buildCompanionCoachPrompt(
        appRoot,
        promptInput,
        promptsDir,
      );
      let streamedText = '';
      let streamedThought = '';
      let sawText = false;
      let sawThought = false;
      const response = await gateway.invoke(
        {
          bookId,
          taskType: 'chat',
          model: input.modelId,
          reasoningLevel: input.reasoningLevel,
          requestId: modelRequestId,
          messages: [{ role: 'user', content: prompt }],
        },
        {
          conversationId: threadId,
          ephemeral: true,
          signal,
          onEvent(event) {
            if (event.type === 'thought_delta') {
              sawThought = true;
              streamedThought += event.text;
              emit({ type: 'thought_delta', text: event.text });
            } else if (event.type === 'text_delta') {
              sawText = true;
              streamedText += event.text;
              emit({ type: 'text_delta', text: event.text });
            }
          },
        },
      );
      throwIfAborted();
      if (!sawThought && response.thought)
        emit({ type: 'thought_delta', text: response.thought });
      if (!sawText && response.text)
        emit({ type: 'text_delta', text: response.text });
      const content = (response.text || streamedText).trim();
      if (!content)
        throw new ModelServiceError({
          statusCode: 422,
          code: 'QUALITY_GATE_FAILED',
          category: 'task_failed',
          message: '伴读模型返回了空回复，请重试。',
          retryable: true,
          requestId: modelRequestId,
        });
      return {
        text: content,
        thought: response.thought || streamedThought || null,
        modelMeta: {
          modelUsed: response.execution.modelId,
          providerName: response.execution.providerName,
          reasoningLevel: response.execution.reasoningLevel ?? null,
        },
      };
    }

    function readingTaskPayload(
      loaded: LoadedChapter,
      beat: CompanionBeatPlan,
      clusterIndex: number | null,
      clusterTotal: number,
    ): CompanionMessageStructuredPayload {
      return {
        readingTask: {
          startAnchor: beat.startAnchor,
          endAnchor: beat.endAnchor,
          startPhysicalPage: beat.startPhysicalPage,
          endPhysicalPage: beat.endPhysicalPage,
          clusterIndex,
          clusterTotal,
          beatIndex: beat.beatIndex,
          beatTotal: beat.beatTotal,
          clusterId: state.clusterId,
          unitId: beat.unitId,
        },
      };
    }

    function readingTaskText(
      beat: CompanionBeatPlan,
      clusterIndex: number | null,
      clusterTotal: number,
    ): string {
      const pages =
        beat.startPhysicalPage === beat.endPhysicalPage
          ? `PDF 第 ${beat.startPhysicalPage} 页`
          : `PDF 第 ${beat.startPhysicalPage}–${beat.endPhysicalPage} 页`;
      const progress =
        clusterIndex !== null && clusterTotal > 0
          ? `论点 ${clusterIndex}/${clusterTotal} · 第 ${beat.beatIndex}/${beat.beatTotal} 段`
          : `第 ${beat.beatIndex}/${beat.beatTotal} 段`;
      return `现在读这一小段（${progress}）：${pages}。读完后点「我读完了」；如果暂时读不下去，也可以点「跳过」。`;
    }

    function enterBeatReading(
      loaded: LoadedChapter,
      beat: CompanionBeatPlan,
      clusterIndex: number | null,
      clusterTotal: number,
    ) {
      state = {
        ...state,
        chapterId: loaded.chapter.id,
        phase: 'beat_reading',
        unitId: beat.unitId,
      };
      publishCursor();
      pushAssistantMessage(
        'reading_task',
        readingTaskText(beat, clusterIndex, clusterTotal),
        readingTaskPayload(loaded, beat, clusterIndex, clusterTotal),
        null,
        null,
      );
    }

    async function enterBeatPredict(
      loaded: LoadedChapter,
      beat: CompanionBeatPlan,
      clusterIndex: number | null,
      clusterTotal: number,
    ) {
      state = {
        ...state,
        chapterId: loaded.chapter.id,
        phase: 'beat_predict',
        unitId: beat.unitId,
      };
      publishCursor();
      const result = await callCoach('beat_predict', {
        beatIndex: beat.beatIndex,
        beatTotal: beat.beatTotal,
        clusterIndex,
        clusterTotal,
      });
      pushAssistantMessage(
        'prediction',
        result.text,
        null,
        result.thought,
        result.modelMeta,
      );
    }

    async function enterBeat(
      loaded: LoadedChapter,
      beat: CompanionBeatPlan,
      clusterIndex: number | null,
      clusterTotal: number,
    ) {
      if (state.intensity === 'light') {
        enterBeatReading(loaded, beat, clusterIndex, clusterTotal);
        return;
      }
      await enterBeatPredict(loaded, beat, clusterIndex, clusterTotal);
    }

    function clusterById(
      loaded: LoadedChapter,
      clusterId: string | null,
    ): { cluster: CompanionClusterPlan; index: number } | null {
      if (!clusterId) return null;
      const index = loaded.plan.clusters.findIndex(
        (cluster) => cluster.clusterId === clusterId,
      );
      if (index < 0) return null;
      return { cluster: loaded.plan.clusters[index]!, index };
    }

    function orphanChallengedCount(loaded: LoadedChapter): number {
      const challenged = new Set<string>();
      const scan = (
        kind: string,
        payload: CompanionMessageStructuredPayload | null,
        role: string,
        snapshot: CompanionCursor | null,
      ) => {
        if (
          role === 'assistant' &&
          kind === 'challenge' &&
          payload?.challenge?.kind === 'orphan' &&
          payload.challenge.objectId &&
          snapshot?.chapterId === loaded.chapter.id
        )
          challenged.add(payload.challenge.objectId);
      };
      for (const message of existingMessages)
        scan(
          message.kind,
          message.structuredPayload,
          message.role,
          message.cursorSnapshot,
        );
      for (const draft of drafts)
        scan(
          draft.kind,
          draft.structuredPayload,
          draft.role,
          draft.cursorSnapshot,
        );
      return challenged.size;
    }

    async function enterOrphanChallenge(
      loaded: LoadedChapter,
      index: number,
    ): Promise<boolean> {
      const orphan = loaded.plan.orphanChallenges[index];
      if (!orphan) return false;
      state = {
        ...state,
        chapterId: loaded.chapter.id,
        clusterId: null,
        unitId: null,
        phase: 'cluster_challenge',
      };
      publishCursor();
      const challenge = {
        kind: 'orphan' as const,
        clusterId: null,
        objectId: orphan.objectId,
        label: orphan.statement,
      };
      const result = await callCoach('cluster_challenge', {
        challengeTarget: challenge,
        orphanIndex: index + 1,
        orphanTotal: loaded.plan.orphanChallenges.length,
      });
      pushAssistantMessage(
        'challenge',
        result.text,
        { challenge },
        result.thought,
        result.modelMeta,
      );
      return true;
    }

    async function enterClusterChallenge(
      loaded: LoadedChapter,
      cluster: CompanionClusterPlan,
      clusterIndex: number,
      lastBeat: CompanionBeatPlan,
    ) {
      state = {
        ...state,
        chapterId: loaded.chapter.id,
        clusterId: cluster.clusterId,
        unitId: lastBeat.unitId,
        phase: 'cluster_challenge',
      };
      publishCursor();
      const challenge = {
        kind: 'cluster' as const,
        clusterId: cluster.clusterId,
        objectId: null,
        label: cluster.claim,
      };
      const result = await callCoach('cluster_challenge', {
        challengeTarget: challenge,
        clusterIndex,
        clusterTotal: loaded.plan.clusters.length,
      });
      pushAssistantMessage(
        'challenge',
        result.text,
        { challenge },
        result.thought,
        result.modelMeta,
      );
    }

    async function enterChapterClosing(loaded: LoadedChapter) {
      const next = nextActiveChapter(db, bookId, loaded.chapter);
      const continuation = {
        nextChapterId: next?.id ?? null,
        nextChapterTitle: next?.title ?? null,
        isLastChapter: next === null,
      };
      state = {
        ...state,
        chapterId: loaded.chapter.id,
        clusterId: null,
        unitId: null,
        phase: 'chapter_closing',
        tempTrackOverride: null,
        activeHintLevel: 'none',
      };
      publishCursor();
      const result = await callCoach('chapter_closing', {
        chapterContinuation: continuation,
        nextChapterTitle: next?.title ?? null,
      });
      pushAssistantMessage(
        'closing',
        result.text,
        { chapterContinuation: continuation },
        result.thought,
        result.modelMeta,
      );
      state = { ...state, phase: 'chapter_done' };
      publishCursor();
    }

    async function startCluster(loaded: LoadedChapter, clusterIndex: number) {
      const cluster = loaded.plan.clusters[clusterIndex];
      if (!cluster) return false;
      const beat = cluster.beats[0];
      if (!beat) return false;
      state = {
        ...state,
        chapterId: loaded.chapter.id,
        clusterId: cluster.clusterId,
        unitId: beat.unitId,
        tempTrackOverride: null,
        activeHintLevel: 'none',
      };
      await enterBeat(
        loaded,
        beat,
        clusterIndex + 1,
        loaded.plan.clusters.length,
      );
      return true;
    }

    async function startFirstItem(loaded: LoadedChapter): Promise<boolean> {
      if (loaded.plan.clusters.length > 0) {
        return startCluster(loaded, 0);
      }
      if (loaded.plan.unitBeats.length > 0) {
        const beat = loaded.plan.unitBeats[0]!;
        state = {
          ...state,
          chapterId: loaded.chapter.id,
          clusterId: null,
          unitId: beat.unitId,
          tempTrackOverride: null,
          activeHintLevel: 'none',
        };
        await enterBeat(loaded, beat, null, 0);
        return true;
      }
      if (loaded.plan.orphanChallenges.length > 0) {
        return enterOrphanChallenge(loaded, 0);
      }
      return false;
    }

    async function advanceAfterCluster(
      loaded: LoadedChapter,
      clusterIndex: number,
    ): Promise<void> {
      const nextIndex = clusterIndex + 1;
      if (nextIndex < loaded.plan.clusters.length) {
        await startCluster(loaded, nextIndex);
        return;
      }
      await enterChapterClosing(loaded);
    }

    async function advanceToNextUnitBeatOrChallenge(
      loaded: LoadedChapter,
      currentBeat: CompanionBeatPlan,
      position: BeatPosition | null,
    ): Promise<void> {
      const beats = position?.beats ?? [];
      const index = findBeatIndex(beats, currentBeat.unitId);
      const nextBeat = index >= 0 ? beats[index + 1] : undefined;
      if (nextBeat) {
        await enterBeat(loaded, nextBeat, null, 0);
        return;
      }
      if (
        loaded.plan.mode === 'unit_reading_with_checks' &&
        loaded.plan.orphanChallenges.length > 0
      ) {
        const challenged = orphanChallengedCount(loaded);
        if (challenged < loaded.plan.orphanChallenges.length) {
          await enterOrphanChallenge(loaded, challenged);
          return;
        }
      }
      await enterChapterClosing(loaded);
    }

    async function finishBeat(
      loaded: LoadedChapter,
      position: BeatPosition,
      skipped: boolean,
    ): Promise<void> {
      if (skipped) {
        if (position.mode === 'cluster' && position.cluster) {
          const clusterIndex = (position.clusterIndex ?? 1) - 1;
          if (!position.beat.isFinal) {
            const beats = position.beats;
            const index = findBeatIndex(beats, position.beat.unitId);
            const nextBeat = beats[index + 1];
            if (nextBeat) {
              await enterBeat(
                loaded,
                nextBeat,
                position.clusterIndex,
                position.clusterTotal,
              );
              return;
            }
          }
          await advanceAfterCluster(loaded, clusterIndex);
          return;
        }
        await advanceToNextUnitBeatOrChallenge(loaded, position.beat, position);
        return;
      }
      state = { ...state, phase: 'beat_debrief' };
      publishCursor();
      const nextBeatInList = (() => {
        const beats = position.beats;
        const index = findBeatIndex(beats, position.beat.unitId);
        return index >= 0 ? beats[index + 1] : undefined;
      })();
      const currentClusterZero =
        position.mode === 'cluster' ? (position.clusterIndex ?? 1) - 1 : null;
      const nextCluster =
        currentClusterZero !== null
          ? loaded.plan.clusters[currentClusterZero + 1]
          : undefined;
      const nextBeatPayload = nextBeatInList
        ? {
            beatIndex: nextBeatInList.beatIndex,
            beatTotal: nextBeatInList.beatTotal,
            startPhysicalPage: nextBeatInList.startPhysicalPage,
            endPhysicalPage: nextBeatInList.endPhysicalPage,
          }
        : null;
      const result = await callCoach('beat_debrief', {
        beatIsFinal: position.beat.isFinal,
        nextBeat: nextBeatPayload,
        clusterIndex: position.clusterIndex,
        clusterTotal: position.clusterTotal,
        ...(nextCluster ? { nextClusterClaim: nextCluster.claim } : {}),
      });
      pushAssistantMessage(
        'debrief',
        result.text,
        null,
        result.thought,
        result.modelMeta,
      );
      if (!position.beat.isFinal) {
        const beats = position.beats;
        const index = findBeatIndex(beats, position.beat.unitId);
        const nextBeat = beats[index + 1];
        if (!nextBeat) return;
        if (position.mode === 'cluster') {
          await enterBeat(
            loaded,
            nextBeat,
            position.clusterIndex,
            position.clusterTotal,
          );
        } else {
          await enterBeat(loaded, nextBeat, null, 0);
        }
        return;
      }
      if (position.mode === 'cluster' && position.cluster) {
        const clusterIndex = (position.clusterIndex ?? 1) - 1;
        const isLightCore =
          state.intensity === 'light' && position.cluster.importance < 4;
        if (isLightCore) {
          await advanceAfterCluster(loaded, clusterIndex);
          return;
        }
        await enterClusterChallenge(
          loaded,
          position.cluster,
          position.clusterIndex ?? 1,
          position.beat,
        );
        return;
      }
      await advanceToNextUnitBeatOrChallenge(loaded, position.beat, position);
    }

    async function advanceAfterChallenge(loaded: LoadedChapter): Promise<void> {
      if (state.clusterId) {
        const found = clusterById(loaded, state.clusterId);
        if (!found) {
          await enterChapterClosing(loaded);
          return;
        }
        await advanceAfterCluster(loaded, found.index);
        return;
      }
      const challenged = orphanChallengedCount(loaded);
      if (
        challenged < loaded.plan.orphanChallenges.length &&
        loaded.plan.orphanChallenges.length > 0
      ) {
        const entered = await enterOrphanChallenge(loaded, challenged);
        if (entered) return;
      }
      await enterChapterClosing(loaded);
    }

    async function switchChapterTo(
      chapter: ChapterRow,
      introPrefix: string,
    ): Promise<void> {
      const loaded = loadPlan(chapter.id);
      const next = nextActiveChapter(db, bookId, chapter);
      const opening = buildOpeningView(book, loaded, state.intensity, next);
      state = {
        ...state,
        chapterId: chapter.id,
        clusterId: null,
        unitId: null,
        phase: opening.phase,
        tempTrackOverride: null,
        activeHintLevel: 'none',
      };
      publishCursor();
      pushAssistantMessage(
        'opening',
        introPrefix ? `${introPrefix}\n\n${opening.content}` : opening.content,
        opening.structuredPayload,
        null,
        null,
      );
    }

    // Validate action availability before mutating anything.
    const currentLoaded = loadedFor();
    if (input.action === 'select_stance' && state.phase !== 'chapter_opening')
      sessionError(409, '当前不在章节开场，不能选择立场。');
    if (input.action === 'continue_next_chapter') {
      if (state.phase !== 'chapter_done' && state.phase !== 'chapter_closing')
        sessionError(409, '当前阶段不能继续下一章。');
    }
    if (input.action === 'start_chapter' && !input.chapterId)
      sessionError(400, 'start_chapter 需要 chapterId。');
    if (
      input.action === 'read_done' &&
      !['beat_predict', 'beat_reading'].includes(state.phase)
    )
      sessionError(409, '当前阶段没有可提交的阅读完成。');

    const userContent = (() => {
      switch (input.action) {
        case 'select_stance': {
          const key = input.stanceKey!;
          if (key === 'C')
            return input.text ? `暂无直觉：${input.text}` : '暂无直觉 · 跳过';
          return input.text ? `我选 ${key}：${input.text}` : `我选 ${key}`;
        }
        case 'read_done':
          return input.text || '我读完了';
        case 'skip':
          return input.text || '跳过';
        case 'continue_next_chapter':
          return '在这条对话里继续下一章';
        case 'start_chapter':
          return input.text || '开始这一章';
        case 'message':
          return input.text;
      }
    })();
    const userPayload: CompanionMessageStructuredPayload = {
      action: input.action,
      ...(input.stanceKey ? { stanceKey: input.stanceKey } : {}),
    };
    pushUserMessage(userContent, userPayload);

    if (input.action === 'start_chapter') {
      const chapter = db
        .prepare(
          `SELECT id, chapter_index, title, start_physical_page, end_physical_page,
             prep_start_physical_page, prep_end_physical_page, section_kind, prep_enabled
           FROM book_chapters WHERE id=? AND book_id=?`,
        )
        .get(input.chapterId!, bookId) as ChapterRow | undefined;
      if (!chapter) sessionError(422, 'Chapter does not belong to this book.');
      await switchChapterTo(
        chapter,
        `（已把这条对话切到《${chapter.title}》。）`,
      );
    } else if (input.action === 'continue_next_chapter') {
      const currentChapter = currentLoaded?.chapter ?? null;
      const next = nextActiveChapter(db, bookId, currentChapter);
      if (!next) {
        pushAssistantMessage(
          'transition',
          '已经是最后一章了，没有下一章可以继续。你可以重新浏览这本文库里的其他书，或回到前面的章节复读。',
          {
            chapterContinuation: {
              nextChapterId: null,
              nextChapterTitle: null,
              isLastChapter: true,
            },
          },
          null,
          null,
        );
      } else {
        await switchChapterTo(next, `（我们继续读下一章《${next.title}》。）`);
      }
    } else if (state.phase === 'chapter_opening') {
      const loaded = currentLoaded;
      if (!loaded || !hasPlayableContent(loaded)) {
        state = { ...state, phase: 'chapter_done' };
        publishCursor();
        pushAssistantMessage(
          'transition',
          '这一章暂时还没有可供伴读的备课内容或正文段落，你可以先完成本章备课，或切换到其他章节再开始。',
          {
            honestNotice: '当前章尚未备课，或正文暂时为空。',
            chapterContinuation: {
              nextChapterId:
                nextActiveChapter(db, bookId, loaded?.chapter ?? null)?.id ??
                null,
              nextChapterTitle:
                nextActiveChapter(db, bookId, loaded?.chapter ?? null)?.title ??
                null,
              isLastChapter:
                nextActiveChapter(db, bookId, loaded?.chapter ?? null) === null,
            },
          },
          null,
          null,
        );
      } else {
        const started = await startFirstItem(loaded);
        if (!started) await enterChapterClosing(loaded);
      }
    } else if (state.phase === 'beat_predict') {
      const loaded = currentLoaded;
      const position = beatPosition(loaded, state);
      if (!loaded || !position) sessionError(409, '当前阅读拍已失效。');
      if (
        input.action === 'skip' ||
        input.action === 'read_done' ||
        input.action === 'message'
      ) {
        enterBeatReading(
          loaded,
          position.beat,
          position.clusterIndex,
          position.clusterTotal,
        );
      } else if (input.action === 'select_stance') {
        sessionError(409, '当前不在章节开场，不能选择立场。');
      } else {
        sessionError(409, '当前阶段不支持此操作。');
      }
    } else if (state.phase === 'beat_reading') {
      const loaded = currentLoaded;
      const position = beatPosition(loaded, state);
      if (!loaded || !position) sessionError(409, '当前阅读拍已失效。');
      if (input.action === 'read_done' || input.action === 'message') {
        await finishBeat(loaded, position, false);
      } else if (input.action === 'skip') {
        await finishBeat(loaded, position, true);
      } else {
        sessionError(409, '当前阶段不支持此操作。');
      }
    } else if (state.phase === 'cluster_challenge') {
      const loaded = currentLoaded;
      if (!loaded) sessionError(409, '当前章节已失效。');
      if (input.action === 'skip') {
        await advanceAfterChallenge(loaded);
      } else if (input.action === 'message') {
        const target = state.clusterId
          ? clusterById(loaded, state.clusterId)
          : null;
        if (target) {
          const result = await callCoach('cluster_challenge', {
            challengeTarget: {
              kind: 'cluster',
              clusterId: target.cluster.clusterId,
              objectId: null,
              label: target.cluster.claim,
            },
            clusterIndex: target.index + 1,
            clusterTotal: loaded.plan.clusters.length,
          });
          pushAssistantMessage(
            'coach_turn',
            result.text,
            null,
            result.thought,
            result.modelMeta,
          );
        } else {
          const orphanIndex = Math.max(0, orphanChallengedCount(loaded) - 1);
          const orphan = loaded.plan.orphanChallenges[orphanIndex];
          const challenge = orphan
            ? {
                kind: 'orphan' as const,
                clusterId: null,
                objectId: orphan.objectId,
                label: orphan.statement,
              }
            : null;
          const result = await callCoach('cluster_challenge', {
            challengeTarget: challenge,
            clusterIndex: null,
            clusterTotal: loaded.plan.clusters.length,
          });
          pushAssistantMessage(
            'coach_turn',
            result.text,
            null,
            result.thought,
            result.modelMeta,
          );
        }
        await advanceAfterChallenge(loaded);
      } else {
        sessionError(409, '当前阶段不支持此操作。');
      }
    } else if (
      state.phase === 'chapter_done' ||
      state.phase === 'chapter_closing'
    ) {
      const loaded = currentLoaded;
      const next = nextActiveChapter(db, bookId, loaded?.chapter ?? null);
      if (input.action === 'message' || input.action === 'skip') {
        pushAssistantMessage(
          'transition',
          '这一章已经收束了。你可以在这条对话里继续下一章，或新开一条对话读下一章。',
          {
            chapterContinuation: {
              nextChapterId: next?.id ?? null,
              nextChapterTitle: next?.title ?? null,
              isLastChapter: next === null,
            },
          },
          null,
          null,
        );
        if (state.phase === 'chapter_closing')
          state = { ...state, phase: 'chapter_done' };
        publishCursor();
      } else if (input.action === 'read_done') {
        sessionError(409, '当前阶段没有可提交的阅读完成。');
      }
    } else {
      sessionError(409, '当前阶段不支持此操作。');
    }

    throwIfAborted();

    // Persist user message + assistant messages + cursor atomically.
    const persisted = withImmediateTransaction(db, () => {
      throwIfAborted();
      const fresh = db
        .prepare('SELECT * FROM companion_threads WHERE id=? AND book_id=?')
        .get(threadId, bookId) as ThreadRow | undefined;
      if (!fresh) sessionError(404, 'Companion thread not found.');
      if (
        fresh.cursor_chapter_id !== thread.cursor_chapter_id ||
        fresh.cursor_cluster_id !== thread.cursor_cluster_id ||
        fresh.cursor_unit_id !== thread.cursor_unit_id ||
        fresh.cursor_phase !== thread.cursor_phase ||
        fresh.track_mode !== thread.track_mode ||
        fresh.temp_track_override !== thread.temp_track_override ||
        fresh.intensity !== thread.intensity ||
        fresh.active_hint_level !== thread.active_hint_level
      )
        sessionError(409, '伴读游标在生成过程中发生变化，请重试。');
      let seq = Number(
        (
          db
            .prepare(
              'SELECT COALESCE(MAX(seq),0) AS max_seq FROM companion_messages WHERE thread_id=?',
            )
            .get(threadId) as { max_seq: number }
        ).max_seq,
      );
      const insertedIds: string[] = [];
      for (const draft of drafts) {
        seq += 1;
        const id = insertMessageInTx(
          threadId,
          seq,
          draft,
          now,
          draft.role === 'user'
            ? attachSnapshot(
                draft.structuredPayload ? { ...draft.structuredPayload } : {},
              )
            : undefined,
        );
        insertedIds.push(id);
      }
      db.prepare(
        `UPDATE companion_threads SET cursor_chapter_id=?, cursor_cluster_id=?,
           cursor_unit_id=?, cursor_phase=?, track_mode=?, temp_track_override=?,
           intensity=?, active_hint_level=?, updated_at=?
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
        now,
        threadId,
        bookId,
      );
      const records = insertedIds.map((id) => {
        const row = db
          .prepare('SELECT * FROM companion_messages WHERE id=?')
          .get(id) as unknown as MessageRow;
        return toMessage(row);
      });
      return {
        records,
        finalRow: db
          .prepare('SELECT * FROM companion_threads WHERE id=?')
          .get(threadId) as unknown as ThreadRow,
      };
    });
    const finalLoaded = loadPlan(persisted.finalRow.cursor_chapter_id);
    const finalState = stateFromThread(persisted.finalRow);
    const finalCursor = computeCursor(finalState, finalLoaded);
    emitCursor(finalCursor);
    return buildThreadResponse(bookId, threadId, persisted.records, loadPlan);
  }

  function turn(
    bookId: string,
    threadId: string,
    rawInput: CompanionTurnRequest,
    options: {
      readonly signal?: AbortSignal;
      readonly onEvent?: (event: CompanionStreamEvent) => void;
    } = {},
  ): Promise<TurnResult> {
    const book = requireBook(bookId);
    const thread = requireThread(bookId, threadId);
    const input = normalizedTurnInput(rawInput);
    const fingerprint = turnFingerprint(bookId, threadId, input);

    const running = inflight.get(input.requestId);
    if (running) {
      if (running.fingerprint !== fingerprint)
        sessionError(409, 'requestId 已用于不同的伴读操作。');
      return running.promise;
    }
    const duplicate = db
      .prepare('SELECT * FROM companion_messages WHERE request_id=?')
      .get(input.requestId) as MessageRow | undefined;
    if (duplicate) {
      if (duplicate.thread_id !== threadId || duplicate.role !== 'user')
        sessionError(409, 'requestId 已用于不同的伴读操作。');
      if (
        readRequestFingerprint(duplicate.structured_payload_json) !==
        fingerprint
      )
        sessionError(409, 'requestId 已用于不同的伴读操作。');
      return Promise.resolve(replayTurn(bookId, threadId, duplicate));
    }
    if (active.has(threadId))
      sessionError(409, '这条伴读对话正在生成回复，请稍候。');
    gate.assertBookAiAllowed(bookId, input.requestId);
    if (input.currentPhysicalPage !== null)
      checkPhysicalPage(book, input.currentPhysicalPage);

    const controller = new AbortController();
    const external = options.signal;
    const abortFromExternal = () =>
      controller.abort(
        external?.reason ?? new DOMException('Canceled.', 'AbortError'),
      );
    if (external?.aborted) abortFromExternal();
    else external?.addEventListener('abort', abortFromExternal, { once: true });

    const record = { controller, requestId: input.requestId, fingerprint };
    active.set(threadId, record);
    const promise = (async () => {
      try {
        return await executeTurn(
          book,
          thread,
          input,
          fingerprint,
          controller.signal,
          options.onEvent,
          (cursor) => {
            if (!controller.signal.aborted)
              options.onEvent?.({ type: 'cursor_updated', cursor });
          },
        );
      } finally {
        if (active.get(threadId) === record) active.delete(threadId);
        external?.removeEventListener('abort', abortFromExternal);
        inflight.delete(input.requestId);
      }
    })();
    inflight.set(input.requestId, { fingerprint, promise });
    return promise;
  }

  return {
    listThreads,
    createThread,
    getThread,
    updateThread,
    deleteThread,
    turn,
    cancelThread,
    shutdown() {
      for (const item of active.values())
        item.controller.abort(
          new DOMException('Companion service stopped.', 'AbortError'),
        );
    },
  };
}

export type CompanionService = ReturnType<typeof createCompanionService>;
