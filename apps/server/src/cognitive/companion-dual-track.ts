import type { DatabaseSync } from 'node:sqlite';
import type {
  CompanionChallengeTarget,
  CompanionIntensity,
  CompanionTrackMode,
  JumpCard,
  QuoteAnchor,
} from '@qiandu/shared';
import {
  buildVerifiedJumpCards,
  coverageForChallenge,
} from './companion-assessment.ts';
import type {
  CompanionBeatPlan,
  CompanionClusterPlan,
} from './companion-beat-planner.ts';
import type { CursorState, LoadedChapter } from './companion-store.ts';

/** Clusters at or above this importance stay mandatory in light mode. */
export const LIGHT_CORE_IMPORTANCE = 4;
/** A light-mode chapter opening is one compact contradiction map. */
export const LIGHT_OPENING_MAX_SENTENCES = 3;

const ORAL_COMMAND_MAX_CHARS = 40;

const LIGHT_OFF_PATTERNS: readonly RegExp[] = [
  /(?:恢复|切回|回到|调回)(?:到)?(?:标准|正常|普通)/,
  /(?:退出|关闭|取消|关掉)轻度/,
  /标准模式/,
  /不要轻度|别轻度/,
];

const LIGHT_ON_PATTERNS: readonly RegExp[] = [
  /今天(?:太|好|有点|有些)?累了?/,
  /(?:太|好|有点|有些)累了/,
  /切(?:到|换到?|成)?轻度/,
  /(?:开启?|打开|进入|启用)轻度/,
  /轻度模式/,
  /少考我(?:一点|点|些)?/,
  /少考(?:一点|点|些)/,
];

const ESCAPE_PATTERNS: readonly RegExp[] = [
  /直接揭底/,
  /(?:不用|别|不要|甭|不必)考我/,
  /跳过(?:这次)?(?:考核|过招|测试|提问|环节)/,
  /免考/,
  /^(?:(?:好|嗯|行|那|那就|麻烦|请)[，,、\s]*)*(?:你)?(?:直接|快点)讲(?:完|吧|给我听|一下)*(?:就行|就好)?[。！!？?]*$/,
  /直接(?:告诉|说|给)我答案/,
  /不想答了|不答了|不想做了/,
];

const BARE_SKIP_PATTERN = /^跳过[。！!？?]*$/;
const IF_THEN_SKIP_PATTERN = /^跳过(?:这一步|这步)?[。！!？?]*$/;

function shortUtterance(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (Array.from(trimmed).length > ORAL_COMMAND_MAX_CHARS) return null;
  return trimmed;
}

/**
 * Deterministic oral intensity commands. Exit phrases are checked first so
 * "退出轻度模式" never reads as "开启轻度模式".
 */
export function detectIntensityCommand(
  text: string,
): CompanionIntensity | null {
  const trimmed = shortUtterance(text);
  if (!trimmed) return null;
  if (LIGHT_OFF_PATTERNS.some((pattern) => pattern.test(trimmed)))
    return 'standard';
  if (LIGHT_ON_PATTERNS.some((pattern) => pattern.test(trimmed)))
    return 'light';
  return null;
}

/** Deterministic oral escape hatch phrases for challenge / rescue scenes. */
export function looksLikeEscapeReveal(text: string): boolean {
  const trimmed = shortUtterance(text);
  if (!trimmed) return false;
  if (BARE_SKIP_PATTERN.test(trimmed)) return true;
  return ESCAPE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** Oral skip command for the optional If-Then closing step. */
export function looksLikeIfThenSkip(text: string): boolean {
  const trimmed = shortUtterance(text);
  if (!trimmed) return false;
  return IF_THEN_SKIP_PATTERN.test(trimmed);
}

export function intensitySwitchNotice(intensity: CompanionIntensity): string {
  return intensity === 'light'
    ? '好，已经切到轻度模式：接下来省去小段预测，只保留核心论点的简短过招，章末也只用一条可选行动触发器收尾。'
    : '好，已经切回标准模式：接下来恢复小段预测、完整论点过招和章末收束。';
}

function firstSentence(text: string): string {
  const trimmed = text.trim();
  const stop = trimmed.search(/[。！？!?]/);
  return stop < 0 ? trimmed : trimmed.slice(0, stop + 1);
}

/** At most three sentences: core question, old intuition, light transition. */
export function lightOpeningContent(map: {
  readonly coreQuestion: string;
  readonly targetMisconception: string;
}): string {
  return [
    `**本章核心问题**：${firstSentence(map.coreQuestion)}`,
    `**先留意这个旧直觉**：${firstSentence(map.targetMisconception)}`,
    '今天用轻度模式，省去预测与追问，我们顺着正文一小段一小段推进。',
  ].join('\n\n');
}

export function resolveCompanionTrackMode(
  state: Pick<CursorState, 'trackMode' | 'tempTrackOverride'>,
): CompanionTrackMode {
  return state.tempTrackOverride ?? state.trackMode;
}

export function isCoachExplainTrack(
  state: Pick<CursorState, 'trackMode' | 'tempTrackOverride'>,
): boolean {
  return resolveCompanionTrackMode(state) === 'coach_explain';
}

/**
 * Temporary bubble override applies only while the default track is
 * read_guided and a beat is waiting for the reader.
 */
export function canStartTempCoachExplain(
  state: Pick<CursorState, 'trackMode' | 'tempTrackOverride' | 'phase'>,
  hasBeat: boolean,
): boolean {
  return (
    hasBeat &&
    resolveCompanionTrackMode(state) === 'read_guided' &&
    (state.phase === 'beat_predict' || state.phase === 'beat_reading')
  );
}

/**
 * Light mode trims checking to high-importance core clusters (importance >= 4
 * or the chapter's highest-importance cluster); other clusters advance without
 * a challenge and without FSRS writes.
 */
export function isLightCoreCluster(
  importance: number,
  chapterImportances: readonly number[],
): boolean {
  if (importance >= LIGHT_CORE_IMPORTANCE) return true;
  if (chapterImportances.length === 0) return false;
  const highest = Math.max(...chapterImportances);
  return highest > 0 && importance === highest;
}

export function shouldSkipClusterChallenge(
  intensity: CompanionIntensity,
  importance: number,
  chapterImportances: readonly number[],
): boolean {
  return (
    intensity === 'light' && !isLightCoreCluster(importance, chapterImportances)
  );
}

export function shouldSkipBeatPrediction(
  intensity: CompanionIntensity,
): boolean {
  return intensity === 'light';
}

export function shouldSkipRescue(intensity: CompanionIntensity): boolean {
  return intensity === 'light';
}

function bookAllowsOutboundContent(db: DatabaseSync, bookId: string): boolean {
  const row = db
    .prepare(
      'SELECT allow_outbound_content AS allowed FROM books WHERE id=? AND deleted_at IS NULL',
    )
    .get(bookId) as { allowed?: number } | undefined;
  return Number(row?.allowed ?? 0) === 1;
}

/**
 * Server-verified source Jump Cards for an AI coach explanation or escape
 * reveal. Never returns excerpts when outbound content is unauthorized; every
 * card is re-verified against canonical page text and offsets.
 */
export function buildCoachExplainJumpCards(input: {
  readonly db: DatabaseSync;
  readonly bookId: string;
  readonly bookTitle: string;
  readonly loaded: LoadedChapter;
  readonly cluster: CompanionClusterPlan | null;
  readonly beat: CompanionBeatPlan | null;
  readonly challenge?: CompanionChallengeTarget | null;
}): JumpCard[] {
  if (!bookAllowsOutboundContent(input.db, input.bookId)) return [];
  const challenge: CompanionChallengeTarget | null =
    input.challenge ??
    (input.cluster
      ? {
          kind: 'cluster',
          clusterId: input.cluster.clusterId,
          objectId: null,
          label: input.cluster.claim,
        }
      : null);
  const coverage = challenge
    ? coverageForChallenge(input.db, input.bookId, input.loaded, challenge)
    : [];
  const anchors: QuoteAnchor[] = [
    ...(input.cluster?.anchors ?? []),
    ...coverage.flatMap((object) => object.anchors),
    ...(input.beat ? [input.beat.startAnchor, input.beat.endAnchor] : []),
  ];
  return buildVerifiedJumpCards(
    input.db,
    input.bookId,
    input.bookTitle,
    input.loaded,
    anchors,
  );
}
