import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  applyCheckpointAdjustment,
  applyHintCapToRating,
  mapVerdictToBaseRating,
  type CheckpointPointResult,
  type CheckpointRating,
  type ConfirmCheckpointResponse,
  type FsrsCardState,
  type HintLevel,
  type PendingCheckpointVerdict,
  type PointAdjustmentAction,
  type PointJudgment,
  type PointVerdict,
  type PreviewCheckpointAdjustRequest,
} from '@qiandu/shared';
import { createCognitiveSettingsService } from './cognitive-settings.ts';
import { createFsrsWriteService, masteryAt } from './fsrs-write-service.ts';
import type { PrepRuntime } from './prep-pipeline.ts';
import { sessionError } from './reading-progress-service.ts';

function configuredOffset(timeZone: string, now: number) {
  const zone = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'longOffset',
  })
    .formatToParts(now)
    .find((part) => part.type === 'timeZoneName')!.value;
  if (zone === 'GMT') return 0;
  const [hours, minutes] = zone.slice(4).split(':').map(Number);
  return (zone[3] === '-' ? -1 : 1) * (hours! * 60 + minutes!);
}

interface EventOptions {
  sessionId?: string;
  tzOffset?: number;
  localDay?: string;
}

export interface JudgmentTiming {
  readonly nowIso: string;
  readonly localDay: string;
  readonly tzOffset: number;
  readonly targetRetention: number;
}

/** 判定范围：旧检查点按 `questionId`，新伴读按 `clusterId`（或直接按事件）。 */
interface JudgmentChainScope {
  readonly bookId: string;
  readonly eventType?: string;
  readonly chapterId?: string | null;
  readonly questionId?: string | null;
  readonly clusterId?: string | null;
  readonly eventId?: string | null;
}

interface JudgmentEventRow {
  readonly id: string;
  readonly book_id: string;
  readonly chapter_id: string | null;
  readonly question_id: string | null;
  readonly cluster_id: string | null;
  readonly event_type: string;
  readonly answer_mode: string;
  readonly answer_text: string;
  readonly thought: string | null;
  readonly pending_draft_json: string | null;
  readonly point_judgments_json: string | null;
  readonly explicit_exclusions_json: string | null;
  readonly scheduler_before_json: string | null;
  readonly scheduler_after_json: string | null;
  readonly model_suggested_rating: string | null;
  readonly final_rating: string | null;
  readonly rating_source: string | null;
  readonly state_write: number;
  readonly confirmed_at: string | null;
  readonly request_id: string | null;
  readonly payload_hash: string | null;
  readonly supersedes: string | null;
  readonly superseded_by: string | null;
  readonly session_id: string | null;
  readonly object_ids_json: string | null;
  readonly question_version: number | null;
  readonly local_day: string | null;
  readonly tz_offset: number | null;
  readonly created_at: string;
}

interface ConfirmedChain {
  readonly existing: JudgmentEventRow;
  readonly chain: readonly JudgmentEventRow[];
  readonly root: JudgmentEventRow;
  readonly baselines: Record<string, FsrsCardState>;
}

export interface JudgmentConfirmInput {
  readonly eventId: string;
  readonly requestId: string;
  readonly sessionId?: string;
  readonly localDay?: string;
  readonly tzOffset?: number;
  readonly adjustments?: Readonly<Record<string, PointAdjustmentAction>>;
  readonly downgradeAll?: boolean;
  readonly updateConfirmed?: boolean;
}

interface JudgmentSchedule {
  readonly bookId: string;
  readonly eventId: string;
  readonly nowIso: string;
  readonly localDay: string;
  readonly tzOffset: number;
  readonly targetRetention: number;
  readonly points: ReturnType<typeof decisions>;
  readonly baselines?: Record<string, FsrsCardState>;
  readonly supersedes?: string;
}

interface ConfirmJudgmentOutcome {
  readonly eventId: string;
  readonly confirmedAt: string;
  readonly results: readonly CheckpointPointResult[];
  readonly idempotentReplay: boolean;
  readonly supersededEventId: string | null;
}

/**
 * 逐点薄弱环节映射与提示封顶：半答案封顶 `Hard`，全答案返回 `null`（不写状态）。
 */
export function suggestPointRating(
  verdict: PointVerdict,
  hintLevel: HintLevel,
): CheckpointRating | null {
  return applyHintCapToRating(mapVerdictToBaseRating(verdict), hintLevel);
}

/** D45 逐点决定：显式调整覆盖 `downgradeAll`，仅允许 accept/downgrade_one/disable。 */
export function decisions(
  verdict: PendingCheckpointVerdict,
  input: Pick<PreviewCheckpointAdjustRequest, 'adjustments' | 'downgradeAll'>,
) {
  const { adjustments = {}, downgradeAll } = input;
  for (const id of Object.keys(adjustments)) {
    if (!verdict.pointJudgments.some((point) => point.objectId === id))
      sessionError(400, 'Unknown adjustment object.');
  }
  return verdict.pointJudgments.map((point) => {
    const adjustmentAction: PointAdjustmentAction = Object.hasOwn(
      adjustments,
      point.objectId,
    )
      ? adjustments[point.objectId]!
      : downgradeAll
        ? 'downgrade_one'
        : 'accept';
    return { ...point, adjustmentAction };
  });
}

/** 确认幂等指纹：`scopeKey` 兼容旧 `questionId` 与新伴读 `clusterId`/`eventId`。 */
export function fingerprint(
  bookId: string,
  scopeKey: string,
  input: JudgmentConfirmInput,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        bookId,
        scopeKey,
        input.eventId,
        input.sessionId,
        input.localDay,
        input.tzOffset,
        input.downgradeAll,
        !!input.updateConfirmed,
        input.adjustments &&
          Object.entries(input.adjustments).sort(([left], [right]) =>
            left < right ? -1 : left === right ? 0 : 1,
          ),
      ]),
    )
    .digest('hex');
}

export function createJudgmentService(runtime: PrepRuntime) {
  const { db, clock } = runtime;
  const scheduler = createFsrsWriteService(db);
  const settings = createCognitiveSettingsService(db, clock);

  function timing(input: EventOptions): JudgmentTiming {
    const nowIso = clock.toIsoString();
    const { timezone, targetRetention } = settings.getCognitiveSettings();
    const now = Date.parse(nowIso);
    const tzOffset = input.tzOffset ?? configuredOffset(timezone, now);
    const localDay =
      input.localDay ??
      new Date(now + tzOffset * 60000).toISOString().slice(0, 10);
    return { nowIso, targetRetention, localDay, tzOffset };
  }
  return { timing, scheduler };
}

function scopeFilter(scope: JudgmentChainScope) {
  const clauses = ['book_id=?', 'event_type=?'];
  const params: string[] = [scope.bookId, scope.eventType ?? 'checkpoint'];
  if (scope.chapterId != null) {
    clauses.push('chapter_id=?');
    params.push(scope.chapterId);
  }
  if (scope.questionId != null) {
    clauses.push('question_id=?');
    params.push(scope.questionId);
  }
  if (scope.clusterId != null) {
    clauses.push('cluster_id=?');
    params.push(scope.clusterId);
  }
  if (scope.eventId != null) {
    clauses.push('id=?');
    params.push(scope.eventId);
  }
  return { where: clauses.join(' AND '), params };
}

/**
 * 沿 `supersedes` 链回溯到根事件，提取根事件的 `scheduler_before_json` 作为重算基线。
 * 兼容自由输入（`free_text`）与伴读脚手架（`coach_guided`）两类主动提取事件。
 */
export function confirmedChain(
  db: DatabaseSync,
  scope: JudgmentChainScope,
): ConfirmedChain | undefined {
  const filter = scopeFilter(scope);
  const existing = db
    .prepare(
      `SELECT * FROM learning_events
       WHERE ${filter.where}
         AND confirmed_at IS NOT NULL
         AND answer_mode IN ('free_text', 'coach_guided')
       ORDER BY confirmed_at DESC, created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(...filter.params) as JudgmentEventRow | undefined;
  if (!existing) return undefined;
  const chain: JudgmentEventRow[] = [];
  const seen = new Set<string>();
  let cursor: JudgmentEventRow | undefined = existing;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    chain.push(cursor);
    if (!cursor.supersedes) break;
    cursor = db
      .prepare(
        `SELECT * FROM learning_events
         WHERE id=? AND ${filter.where} AND confirmed_at IS NOT NULL`,
      )
      .get(cursor.supersedes, ...filter.params) as JudgmentEventRow | undefined;
  }
  const root = chain.at(-1)!;
  let baselines: Record<string, FsrsCardState> = {};
  if (root.scheduler_before_json) {
    try {
      const parsed: unknown = JSON.parse(root.scheduler_before_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        baselines = parsed as Record<string, FsrsCardState>;
    } catch {
      baselines = {};
    }
  }
  return { existing, chain, root, baselines };
}

const NEWER_REVIEW_CONFLICT_MESSAGE =
  '确认后已有新的复习记录，无法用本次判定覆盖当前复习进度。';

/**
 * 并发冲突守卫：根事件确认之后，若覆盖对象存在链外的新复习记录，则拒绝覆盖。
 */
function hasNewerReviewAfterConfirmedRoot(
  db: DatabaseSync,
  input: {
    readonly bookId: string;
    readonly coverageObjectIds: readonly string[];
    readonly rootConfirmedAt: string;
    readonly chainIds: readonly string[];
  },
): boolean {
  if (!input.chainIds.length) return false;
  const placeholders = input.chainIds.map(() => '?').join(',');
  const newerReview = db
    .prepare(
      `SELECT 1 FROM review_logs rl
       JOIN review_items ri ON ri.id=rl.review_item_id
       WHERE rl.book_id=? AND ri.book_id=? AND rl.reviewed_at >= ?
         AND ri.knowledge_object_id IN (SELECT value FROM json_each(?))
         AND (rl.learning_event_id IS NULL OR rl.learning_event_id NOT IN (${placeholders}))
       LIMIT 1`,
    )
    .get(
      input.bookId,
      input.bookId,
      input.rootConfirmedAt,
      JSON.stringify(input.coverageObjectIds),
      ...input.chainIds,
    );
  return !!newerReview;
}

function assertNoNewerReview(
  db: DatabaseSync,
  input: {
    readonly bookId: string;
    readonly coverageObjectIds: readonly string[];
    readonly rootConfirmedAt: string;
    readonly chainIds: readonly string[];
  },
) {
  if (hasNewerReviewAfterConfirmedRoot(db, input))
    sessionError(409, NEWER_REVIEW_CONFLICT_MESSAGE);
}

/** 重答预览使用：返回该范围是否已有确认判定，以及是否因链外新复习被阻塞。 */
export function priorConfirmedState(
  db: DatabaseSync,
  scope: JudgmentChainScope,
  coverageObjectIds: readonly string[],
): {
  readonly hasPriorConfirmed: boolean;
  readonly updateBlockedReason: string | null;
} {
  const chain = confirmedChain(db, scope);
  if (!chain) return { hasPriorConfirmed: false, updateBlockedReason: null };
  const blocked = hasNewerReviewAfterConfirmedRoot(db, {
    bookId: scope.bookId,
    coverageObjectIds,
    rootConfirmedAt:
      chain.root.confirmed_at ?? chain.existing.confirmed_at ?? '',
    chainIds: chain.chain.map((entry) => entry.id),
  });
  return {
    hasPriorConfirmed: true,
    updateBlockedReason: blocked ? NEWER_REVIEW_CONFLICT_MESSAGE : null,
  };
}

function confirmedResults(event: JudgmentEventRow): CheckpointPointResult[] {
  const confirmedAt = event.confirmed_at;
  if (!confirmedAt) return [];
  const judgments = JSON.parse(event.point_judgments_json ?? '[]') as Array<{
    result: Omit<CheckpointPointResult, 'masteryColor' | 'masteryScore'>;
    targetRetention: number;
  }>;
  const after: Record<string, FsrsCardState> = JSON.parse(
    event.scheduler_after_json ?? '{}',
  );
  return judgments.map(({ result, targetRetention }) => ({
    ...result,
    ...masteryAt(after[result.objectId] ?? null, confirmedAt, targetRetention),
  }));
}

/**
 * 同事务落盘 `learning_events` 确认字段、`review_items` 与 `review_logs`。
 * `stateWrite=false` 的点位（停用或全答案提示）不写复习状态。
 */
export function finalizeJudgmentInTx(
  { db }: Pick<PrepRuntime, 'db'>,
  verdict: PendingCheckpointVerdict,
  schedule: JudgmentSchedule,
  input: Pick<JudgmentConfirmInput, 'requestId' | 'sessionId'>,
  hash: string,
  extraExclusions?: readonly { objectId: string; reason: string }[],
): ConfirmCheckpointResponse {
  const scheduler = createFsrsWriteService(db);
  const { eventId, nowIso, localDay, tzOffset, targetRetention } = schedule;
  const { results, schedulerBefore, schedulerAfter } =
    scheduler.writeInTx(schedule);
  const judgments = schedule.points.map(
    ({ adjustmentAction, ...point }, index) => {
      const {
        masteryScore: _score,
        masteryColor: _color,
        ...result
      } = results[index]!;
      const judgment: PointJudgment = {
        objectId: point.objectId,
        explanation: point.feedback,
        verdict: point.verdict,
        modelSuggestedRating: point.suggestedRating,
        adjustment: result.stateWrite ? adjustmentAction : 'disable',
        finalRating: result.finalRating,
        ratingSource: result.ratingSource,
      };
      return { ...point, ...judgment, result, targetRetention };
    },
  );
  const exclusions = [
    ...results
      .filter((point) => !point.stateWrite)
      .map(({ objectId }) => ({ objectId, reason: 'disabled' })),
    ...(extraExclusions ?? []),
  ];
  const writes = results.some((point) => point.stateWrite);
  const lowered = judgments.some(
    ({ finalRating, suggestedRating }) =>
      finalRating !== null && finalRating !== suggestedRating,
  );
  const finalRating = writes
    ? applyCheckpointAdjustment(
        verdict.wholeSuggestedRating,
        lowered ? 'downgrade_one' : 'accept',
      ).finalRating
    : null;
  const updated = db
    .prepare(
      `UPDATE learning_events SET session_id=coalesce(?,session_id),point_judgments_json=?,explicit_exclusions_json=?,
        model_suggested_rating=?,final_rating=?,rating_source=?,scheduler_before_json=?,scheduler_after_json=?,state_write=?,
        pending_draft_json=NULL,confirmed_at=?,local_day=?,tz_offset=?,request_id=?,payload_hash=?,
        supersedes=coalesce(?,supersedes) WHERE id=? AND book_id=? AND confirmed_at IS NULL`,
    )
    .run(
      input.sessionId ?? null,
      JSON.stringify(judgments),
      JSON.stringify(exclusions),
      verdict.wholeSuggestedRating,
      finalRating,
      writes ? (lowered ? 'user_downgraded' : 'user_confirmed') : null,
      JSON.stringify(schedulerBefore),
      JSON.stringify(schedulerAfter),
      Number(writes),
      nowIso,
      localDay,
      tzOffset,
      input.requestId,
      hash,
      schedule.supersedes ?? null,
      eventId,
      schedule.bookId,
    );
  if (updated.changes !== 1) sessionError(409, 'No matching pending verdict.');
  return { eventId, idempotentReplay: false, confirmedAt: nowIso, results };
}

/**
 * 统一判定确认入口：幂等回放、`request_id`/`payload_hash` 冲突检测、D60 确认锁、
 * 沿 `supersedes` 链根基线重算与链外新复习 `409` 守卫，全部在同一事务内完成。
 */
export function confirmJudgment(params: {
  readonly db: DatabaseSync;
  readonly bookId: string;
  readonly scope: JudgmentChainScope;
  readonly scopeKey: string;
  readonly input: JudgmentConfirmInput;
  readonly timing: JudgmentTiming;
  readonly coverageObjectIds: readonly string[];
  /** 首次确认路径上解析并校验待确认判定；幂等回放不会调用。 */
  readonly resolveVerdict: () => PendingCheckpointVerdict;
  readonly extraExclusions?: readonly { objectId: string; reason: string }[];
  readonly beforeFinalize?: () => void;
}): ConfirmJudgmentOutcome {
  const { db, bookId, scope, scopeKey, input, timing, coverageObjectIds } =
    params;
  if (!db.isTransaction)
    throw new Error('Expected a learning event transaction.');
  const hash = fingerprint(bookId, scopeKey, input);
  const replay = db
    .prepare('SELECT * FROM learning_events WHERE request_id=?')
    .get(input.requestId) as JudgmentEventRow | undefined;
  if (replay) {
    const latest = confirmedChain(db, scope)?.existing;
    if (!latest || latest.id !== replay.id || hash !== replay.payload_hash)
      sessionError(409, 'Request ID already used.');
    return {
      eventId: replay.id,
      confirmedAt: replay.confirmed_at!,
      results: confirmedResults(replay),
      idempotentReplay: true,
      supersededEventId: null,
    };
  }
  const verdict = params.resolveVerdict();
  const chainInfo = confirmedChain(db, scope);
  const existing = chainInfo?.existing;
  if (existing && input.updateConfirmed !== true)
    sessionError(
      409,
      'Checkpoint already has a confirmed judgment; resubmit with updateConfirmed: true to update.',
    );
  let baselines: Record<string, FsrsCardState> | undefined;
  let supersedes: string | undefined;
  if (chainInfo && existing) {
    assertNoNewerReview(db, {
      bookId,
      coverageObjectIds,
      rootConfirmedAt: chainInfo.root.confirmed_at ?? existing.confirmed_at!,
      chainIds: chainInfo.chain.map((entry) => entry.id),
    });
    baselines = chainInfo.baselines;
    supersedes = existing.id;
  }
  params.beforeFinalize?.();
  const schedule: JudgmentSchedule = {
    bookId,
    eventId: input.eventId,
    ...timing,
    points: decisions(verdict, input),
    ...(baselines ? { baselines } : {}),
    ...(supersedes ? { supersedes } : {}),
  };
  const response = finalizeJudgmentInTx(
    { db },
    verdict,
    schedule,
    input,
    hash,
    params.extraExclusions,
  );
  if (existing)
    db.prepare(
      'UPDATE learning_events SET superseded_by=? WHERE id=? AND book_id=?',
    ).run(response.eventId, existing.id, bookId);
  return {
    eventId: response.eventId,
    confirmedAt: response.confirmedAt,
    results: response.results,
    idempotentReplay: false,
    supersededEventId: existing?.id ?? null,
  };
}
