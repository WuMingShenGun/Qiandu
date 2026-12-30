import type {
  CapabilitiesResponse,
  CapabilityReasonCode,
  CompanionCursorPhase,
  CompanionMessageRecord,
  HintLevel,
  JumpCard,
  PointAdjustmentAction,
  PointVerdict,
  QuoteAnchor,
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

const NON_MAINLINE_KINDS: ReadonlySet<string> = new Set([
  'interjection_q',
  'interjection_a',
  'hint',
  'coach_turn',
]);

/**
 * Finds the newest assistant message that belongs to the mainline flow.
 * Stateless interjections, hints and coach-turn notices never demote the
 * active mainline bubble's inline controls.
 */
export function lastMainlineAssistantId(
  messages: readonly CompanionMessageRecord[],
): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'assistant') continue;
    if (NON_MAINLINE_KINDS.has(message.kind)) continue;
    return message.id;
  }
  return null;
}

function isRescueAwaiting(
  messages: readonly CompanionMessageRecord[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (
      message.role === 'assistant' &&
      (message.kind === 'hint' ||
        message.kind === 'interjection_a' ||
        message.kind === 'interjection_q')
    )
      continue;
    if (message.kind === 'interjection_q') continue;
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

/**
 * Rebuilds a verified quote-range anchor from a JumpCard's deep link when the
 * card carries valid `startOffset`/`endOffset`/`layerType` query parameters.
 */
export function jumpCardAnchor(card: JumpCard): QuoteAnchor | null {
  if (card.physicalPage === null || card.physicalPage === undefined)
    return null;
  const queryIndex = card.targetHashUrl.indexOf('?');
  if (queryIndex < 0) return null;
  const params = new URLSearchParams(card.targetHashUrl.slice(queryIndex + 1));
  const startOffset = Number(params.get('startOffset'));
  const endOffset = Number(params.get('endOffset'));
  const layerType = params.get('layerType');
  if (
    params.get('startOffset') === null ||
    params.get('endOffset') === null ||
    !Number.isSafeInteger(startOffset) ||
    !Number.isSafeInteger(endOffset) ||
    startOffset < 0 ||
    endOffset <= startOffset ||
    (layerType !== 'native' && layerType !== 'ocr')
  )
    return null;
  return {
    kind: 'quote',
    physicalPage: card.physicalPage,
    printedPage: card.printedPage ?? String(card.physicalPage),
    layerType,
    startOffset,
    endOffset,
    quote: card.excerpt ?? '',
    contextBefore: '',
    contextAfter: '',
  };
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
