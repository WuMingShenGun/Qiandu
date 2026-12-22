import {
  createEmptyCard,
  dateDiffInDays,
  fsrs,
  Rating,
  type Card,
  type Grade,
} from 'ts-fsrs';
import { forgettingCurve, FSRS6_DEFAULT_WEIGHTS } from 'ts-fsrs/models/fsrs-6';
import type {
  FsrsRating,
  HintLevel,
  PointAdjustmentAction,
  PointVerdict,
} from './cognitive-contracts.ts';

export interface FsrsCardState {
  readonly stability: number;
  readonly difficulty: number;
  readonly elapsedDays: number;
  readonly scheduledDays: number;
  readonly reps: number;
  readonly lapses: number;
  readonly state: Card['state'];
  readonly lastReview: string | null;
  readonly due: string;
}

const grades: Record<FsrsRating, Grade> = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
};

function snapshot(card: Card, elapsedDays: number): FsrsCardState {
  return {
    stability: card.stability,
    difficulty: card.difficulty,
    elapsedDays,
    scheduledDays: card.scheduled_days,
    reps: card.reps,
    lapses: card.lapses,
    state: card.state,
    lastReview: card.last_review?.toISOString() ?? null,
    due: card.due.toISOString(),
  };
}

export function createInitialFsrsCardState(nowIso: string): FsrsCardState {
  return snapshot(createEmptyCard(nowIso), 0);
}

interface ReviewInput {
  rating: FsrsRating;
  nowIso: string;
  targetRetention?: number;
}

export function scheduleFsrsReview({
  state,
  rating,
  nowIso,
  targetRetention = 0.8,
}: ReviewInput & { state: FsrsCardState }) {
  if (!(targetRetention >= 0.75 && targetRetention <= 0.9))
    throw new RangeError('Target retention must be in [0.75, 0.9].');
  const scheduler = fsrs({
    enable_short_term: false,
    enable_fuzz: false,
    request_retention: targetRetention,
  });
  const { card } = scheduler.next(
    {
      due: state.due,
      stability: state.stability,
      difficulty: state.difficulty,
      reps: state.reps,
      lapses: state.lapses,
      state: state.state,
      last_review: state.lastReview,
      scheduled_days: state.scheduledDays,
      learning_steps: 0,
    },
    nowIso,
    grades[rating],
  );
  const elapsedDays =
    state.lastReview === null
      ? 0
      : dateDiffInDays(new Date(state.lastReview), new Date(nowIso));
  const after = snapshot(card, elapsedDays);
  return { before: state, after, dueAt: after.due };
}

export function scheduleSameDayOverwrite({
  baselineBeforeToday,
  ...review
}: ReviewInput & { baselineBeforeToday: FsrsCardState }) {
  return scheduleFsrsReview({ ...review, state: baselineBeforeToday });
}

export function computeRetrievability(
  state: FsrsCardState,
  nowIso: string,
): number | null {
  if (state.lastReview === null || state.stability <= 0) return null;
  const elapsed =
    Math.max(0, Date.parse(nowIso) - Date.parse(state.lastReview)) / 86_400_000;
  return elapsed === 0
    ? 1
    : forgettingCurve(FSRS6_DEFAULT_WEIGHTS, elapsed, state.stability);
}

export function computeMasteryScore(
  retrievability: number | null,
): number | null {
  if (retrievability === null) return null;
  return Math.max(0, Math.min(100, Math.round(100 * retrievability)));
}

export function computeMasteryColor(
  retrievability: number | null,
  targetRetention: number,
): 'gray' | 'green' | 'yellow' | 'red' {
  if (retrievability === null) return 'gray';
  if (retrievability > targetRetention) return 'green';
  return retrievability + Number.EPSILON >= 0.75 * targetRetention
    ? 'yellow'
    : 'red';
}

type BaseRating = Exclude<FsrsRating, 'easy'>;

export function mapVerdictToBaseRating(verdict: PointVerdict): BaseRating {
  return ({ hit: 'good', partial: 'hard', missed: 'again' } as const)[verdict];
}

export function applyHintCapToRating(
  rating: BaseRating,
  hintLevel: HintLevel,
): BaseRating | null {
  if (hintLevel === 'full_answer') return null;
  return hintLevel === 'half_answer' && rating === 'good' ? 'hard' : rating;
}

export function computeWholeQuestionSuggestedRating(
  verdicts: readonly PointVerdict[],
  hintLevel: HintLevel,
): BaseRating | null {
  if (!verdicts.length) return null;
  const hits = verdicts.filter((verdict) => verdict === 'hit').length;
  const partials = verdicts.filter((verdict) => verdict === 'partial').length;
  const score = (hits + 0.5 * partials) / verdicts.length;
  return applyHintCapToRating(
    score >= 0.8 ? 'good' : score >= 0.4 ? 'hard' : 'again',
    hintLevel,
  );
}

export function applyCheckpointAdjustment(
  suggested: BaseRating,
  action: PointAdjustmentAction,
): { finalRating: BaseRating | null; disable: boolean } {
  if (action === 'disable') return { finalRating: null, disable: true };
  const lowered = suggested === 'good' ? 'hard' : 'again';
  return {
    finalRating: action === 'accept' ? suggested : lowered,
    disable: false,
  };
}

export function resolvePostJudgmentStatus({
  currentActiveCount,
  bookDenominator,
  denominatorLocked,
  perBookRatio,
  hardCap = 500,
}: {
  currentActiveCount: number;
  bookDenominator: number;
  denominatorLocked: boolean;
  perBookRatio: number;
  hardCap?: number;
}): 'judged' | 'paused_quota' {
  const limit = denominatorLocked
    ? Math.min(hardCap, Math.ceil(bookDenominator * perBookRatio))
    : hardCap;
  return currentActiveCount >= limit ? 'paused_quota' : 'judged';
}
