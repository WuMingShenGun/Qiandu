import type {
  CapabilitiesResponse,
  CapabilityReasonCode,
  CompanionCursorPhase,
  CompanionMessageRecord,
  HintLevel,
  PointAdjustmentAction,
  PointVerdict,
} from '@qiandu/shared';

const HINT_PROGRESS: Record<HintLevel, number> = {
  none: 0,
  direction: 1,
  keywords: 2,
  half_answer: 3,
  full_answer: 4,
};

export function hintProgressLabel(level: HintLevel): string {
  return `提示 ${HINT_PROGRESS[level]}/4`;
}

export function nextHintTier(level: HintLevel): Exclude<HintLevel, 'none'> {
  switch (level) {
    case 'none':
      return 'direction';
    case 'direction':
      return 'keywords';
    case 'keywords':
      return 'half_answer';
    case 'half_answer':
    case 'full_answer':
      return 'full_answer';
  }
}

export function hintActionLabel(level: HintLevel): string {
  switch (level) {
    case 'none':
      return '提示一下 · 1/4';
    case 'direction':
      return '再提示一步 · 2/4';
    case 'keywords':
      return '再提示一步 · 3/4';
    case 'half_answer':
      return '看完整讲解 · 4/4';
    case 'full_answer':
      return '提示一下 · 1/4';
  }
}

function isRescueAwaiting(
  messages: readonly CompanionMessageRecord[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === 'assistant' && message.kind === 'hint') continue;
    if (message.role === 'user') continue;
    if (
      message.role === 'assistant' &&
      message.kind === 'challenge' &&
      message.structuredPayload?.challenge?.kind === 'rescue'
    )
      return true;
    if (message.role === 'assistant') return false;
  }
  return false;
}

export function hintBarVisible(
  phase: CompanionCursorPhase | undefined,
  messages: readonly CompanionMessageRecord[],
): boolean {
  if (phase === 'cluster_challenge') return true;
  if (phase === 'chapter_closing') return isRescueAwaiting(messages);
  return false;
}

export function verdictLabel(verdict: PointVerdict): string {
  switch (verdict) {
    case 'hit':
      return '命中';
    case 'partial':
      return '部分';
    case 'missed':
      return '未命中';
  }
}

export function verdictCounts(verdicts: readonly PointVerdict[]): {
  readonly hit: number;
  readonly partial: number;
  readonly missed: number;
} {
  let hit = 0;
  let partial = 0;
  let missed = 0;
  for (const verdict of verdicts) {
    if (verdict === 'hit') hit += 1;
    else if (verdict === 'partial') partial += 1;
    else missed += 1;
  }
  return { hit, partial, missed };
}

export function verdictSummaryText(
  counts: ReturnType<typeof verdictCounts>,
): string {
  return `命中 ${counts.hit} · 部分 ${counts.partial} · 未命中 ${counts.missed}`;
}

export const ratingLabels: Record<'again' | 'hard' | 'good', string> = {
  again: '重来',
  hard: '吃力',
  good: '良好',
};

export function effectiveAdjustmentAction(
  adjustments: Readonly<Record<string, PointAdjustmentAction>>,
  downgradeAll: boolean,
  objectId: string,
): PointAdjustmentAction {
  const explicit = adjustments[objectId];
  if (explicit) return explicit;
  return downgradeAll ? 'downgrade_one' : 'accept';
}

export function companionQuietReason(
  capabilities: CapabilitiesResponse | null,
  allowOutboundContent: boolean | undefined,
): CapabilityReasonCode | null {
  if (!capabilities) return null;
  if (!capabilities.aiEnabled) return 'ai_off';
  if (!allowOutboundContent) return 'book_not_authorized';
  if (!capabilities.features.checkpoint.available)
    return capabilities.features.checkpoint.reason ?? 'feature_disabled';
  return null;
}
