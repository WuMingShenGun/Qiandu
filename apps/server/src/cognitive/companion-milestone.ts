export interface CompanionMilestoneDigest {
  readonly chapterId: string;
  readonly chapterTitle: string;
  readonly completedAt: string;
  readonly chapterSummary: string;
  readonly readerGoals: readonly string[];
  readonly masteredTakeaways: readonly string[];
  readonly openConfusions: readonly string[];
  readonly ifThenTriggers: readonly string[];
}

export const MILESTONE_TOTAL_CHAR_BUDGET = 1200;
const SLIDING_WINDOW_MAX_MESSAGES = 8;
const SLIDING_WINDOW_CHAR_BUDGET = 2000;
const SLIDING_WINDOW_PER_MESSAGE_CHAR_CAP = 300;
const UNIT_SOURCE_CHAR_BUDGET = 4500;

function trimChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : value;
}

function normalizeList(
  value: unknown,
  cap: number,
  maxItemChars: number,
): readonly string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = trimChars(entry.trim(), maxItemChars);
    if (!trimmed) continue;
    result.push(trimmed);
    if (result.length >= cap) break;
  }
  return result;
}

export function normalizeMilestoneDigest(
  raw: unknown,
): CompanionMilestoneDigest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.chapterId !== 'string' || !item.chapterId.trim()) return null;
  return {
    chapterId: item.chapterId.trim(),
    chapterTitle:
      typeof item.chapterTitle === 'string' ? item.chapterTitle.trim() : '',
    completedAt:
      typeof item.completedAt === 'string' ? item.completedAt.trim() : '',
    chapterSummary:
      typeof item.chapterSummary === 'string'
        ? trimChars(item.chapterSummary.trim(), 160)
        : '',
    readerGoals: normalizeList(item.readerGoals, 3, 100),
    masteredTakeaways: normalizeList(item.masteredTakeaways, 4, 100),
    openConfusions: normalizeList(item.openConfusions, 3, 100),
    ifThenTriggers: normalizeList(item.ifThenTriggers, 2, 120),
  };
}

export function parseMilestoneDigestList(
  raw: string | readonly unknown[],
): CompanionMilestoneDigest[] {
  let source: unknown = raw;
  if (typeof raw === 'string') {
    try {
      source = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(source)) return [];
  return source
    .map((entry) => normalizeMilestoneDigest(entry))
    .filter((entry): entry is CompanionMilestoneDigest => entry !== null);
}

export function appendMilestoneDigest(
  rawJson: string,
  digest: CompanionMilestoneDigest,
): string {
  const normalized = normalizeMilestoneDigest(digest);
  if (!normalized) return rawJson;
  const existing = parseMilestoneDigestList(rawJson).filter(
    (entry) => entry.chapterId !== normalized.chapterId,
  );
  return JSON.stringify([...existing, normalized]);
}

const MAX_MERGED_GOALS = 6;
const MAX_MERGED_CONFUSIONS = 6;

function compactOlderDigest(
  digest: CompanionMilestoneDigest,
): CompanionMilestoneDigest {
  return {
    ...digest,
    chapterSummary: '',
    masteredTakeaways: [],
    ifThenTriggers: [],
  };
}

function fitsBudget(value: unknown, budget: number): boolean {
  return JSON.stringify(value).length <= budget;
}

function fitNewestDigest(
  newest: CompanionMilestoneDigest,
  budget: number,
): CompanionMilestoneDigest {
  if (fitsBudget([newest], budget)) return newest;
  let candidate: CompanionMilestoneDigest = {
    ...newest,
    masteredTakeaways: [],
    ifThenTriggers: [],
  };
  if (fitsBudget([candidate], budget)) return candidate;
  candidate = { ...candidate, chapterSummary: '' };
  if (fitsBudget([candidate], budget)) return candidate;
  const goals = [...candidate.readerGoals];
  const confusions = [...candidate.openConfusions];
  while (
    !fitsBudget(
      [{ ...candidate, readerGoals: goals, openConfusions: confusions }],
      budget,
    ) &&
    (goals.length > 0 || confusions.length > 0)
  ) {
    if (confusions.length >= goals.length && confusions.length > 0)
      confusions.pop();
    else goals.pop();
  }
  return { ...candidate, readerGoals: goals, openConfusions: confusions };
}

function mergeCarriedItems(
  newest: CompanionMilestoneDigest,
  dropped: readonly CompanionMilestoneDigest[],
  kept: readonly CompanionMilestoneDigest[],
  budget: number,
): { readonly digest: CompanionMilestoneDigest; readonly missing: boolean } {
  const goals = [...newest.readerGoals];
  const confusions = [...newest.openConfusions];
  let missing = false;
  const candidate = () => ({
    ...newest,
    readerGoals: goals,
    openConfusions: confusions,
  });
  const fits = () => fitsBudget([...kept, candidate()], budget);
  // Most recently dropped chapters have priority for carrying items.
  for (const digest of [...dropped].reverse()) {
    for (const goal of digest.readerGoals) {
      if (goals.includes(goal)) continue;
      if (goals.length >= MAX_MERGED_GOALS) continue;
      goals.push(goal);
      if (!fits()) {
        goals.pop();
        missing = true;
      }
    }
    for (const confusion of digest.openConfusions) {
      if (confusions.includes(confusion)) continue;
      if (confusions.length >= MAX_MERGED_CONFUSIONS) continue;
      confusions.push(confusion);
      if (!fits()) {
        confusions.pop();
        missing = true;
      }
    }
  }
  return { digest: candidate(), missing };
}

/**
 * Bounds completed-chapter milestone digests to a total character budget.
 * The newest chapter keeps its full summary, goals and confusions whenever
 * they fit; older chapters drop non-essential detail first, and when an
 * older chapter must be dropped its readerGoals/openConfusions are carried
 * into the newest digest as whole items in recency priority order (never
 * truncated into fragments) up to capped counts. The returned JSON length is
 * always hard-bounded by `budget` whenever the newest chapter alone fits.
 */
export function boundMilestoneDigests(
  digests: readonly CompanionMilestoneDigest[],
  budget: number = MILESTONE_TOTAL_CHAR_BUDGET,
): CompanionMilestoneDigest[] {
  const normalized = digests
    .map((digest) => normalizeMilestoneDigest(digest))
    .filter((digest): digest is CompanionMilestoneDigest => digest !== null);
  if (normalized.length === 0) return [];
  if (fitsBudget(normalized, budget)) return normalized;

  const newest = fitNewestDigest(normalized[normalized.length - 1]!, budget);
  const kept = normalized.slice(0, -1).map(compactOlderDigest);
  const dropped: CompanionMilestoneDigest[] = [];
  let merged = mergeCarriedItems(newest, dropped, kept, budget);
  while (
    kept.length > 0 &&
    (merged.missing || !fitsBudget([...kept, merged.digest], budget))
  ) {
    dropped.push(kept.shift()!);
    merged = mergeCarriedItems(newest, dropped, kept, budget);
  }
  const result = [...kept, merged.digest];
  if (fitsBudget(result, budget)) return result;
  // Last-resort hard cap: drop whole carried items from the end.
  const tail = result[result.length - 1]!;
  const goals = [...tail.readerGoals];
  const confusions = [...tail.openConfusions];
  while (
    !fitsBudget(
      [...kept, { ...tail, readerGoals: goals, openConfusions: confusions }],
      budget,
    ) &&
    (goals.length > 0 || confusions.length > 0)
  ) {
    if (confusions.length >= goals.length && confusions.length > 0)
      confusions.pop();
    else goals.pop();
  }
  return [...kept, { ...tail, readerGoals: goals, openConfusions: confusions }];
}

export interface CompanionWindowMessage {
  readonly role: string;
  readonly kind: string;
  readonly content: string;
  readonly chapterId?: string | null;
}

interface SlidingWindowOptions {
  readonly maxMessages?: number;
  readonly charBudget?: number;
  readonly perMessageCap?: number;
}

export interface CompanionWindowEntry {
  readonly role: string;
  readonly kind: string;
  readonly content: string;
}

export function buildSlidingWindow(
  messages: readonly CompanionWindowMessage[],
  currentChapterId: string | null,
  options: SlidingWindowOptions = {},
): CompanionWindowEntry[] {
  const maxMessages = options.maxMessages ?? SLIDING_WINDOW_MAX_MESSAGES;
  const charBudget = options.charBudget ?? SLIDING_WINDOW_CHAR_BUDGET;
  const perMessageCap =
    options.perMessageCap ?? SLIDING_WINDOW_PER_MESSAGE_CHAR_CAP;
  const filtered =
    currentChapterId === null
      ? messages
      : messages.filter(
          (message) => (message.chapterId ?? null) === currentChapterId,
        );
  const chosen: CompanionWindowEntry[] = [];
  for (let index = filtered.length - 1; index >= 0; index--) {
    if (chosen.length >= maxMessages) break;
    const raw = filtered[index]!;
    const entry: CompanionWindowEntry = {
      role: raw.role,
      kind: raw.kind,
      content: trimChars(raw.content ?? '', perMessageCap),
    };
    if (JSON.stringify([entry, ...chosen]).length <= charBudget) {
      chosen.unshift(entry);
      continue;
    }
    if (chosen.length === 0) {
      let content = entry.content;
      while (content.length > 0) {
        const candidate = { ...entry, content };
        if (JSON.stringify([candidate]).length <= charBudget) break;
        content = content.slice(0, -1);
      }
      chosen.unshift({ ...entry, content });
    }
    break;
  }
  return chosen;
}

export function boundUnitSourceText(
  text: string,
  maxChars: number = UNIT_SOURCE_CHAR_BUDGET,
): string {
  return trimChars(text, maxChars);
}

interface DeterministicMilestoneInput {
  readonly chapterId: string;
  readonly chapterTitle: string;
  readonly completedAt: string;
  readonly claims: readonly string[];
  readonly readingGoal: string | null;
  readonly readerMessages: readonly string[];
}

export function buildDeterministicMilestoneDigest(
  input: DeterministicMilestoneInput,
): CompanionMilestoneDigest {
  const claims = input.claims
    .map((claim) => trimChars(claim.trim(), 100))
    .filter(Boolean);
  const goal = (input.readingGoal ?? '').trim();
  const triggers: string[] = [];
  const triggerPattern =
    /(?:如果|若|当)[^。！？\n]{1,60}(?:就|那么|则)[^。！？\n]{1,60}/;
  for (const message of input.readerMessages) {
    const match = triggerPattern.exec(message);
    const extracted = match?.[0]?.trim();
    if (!extracted || triggers.includes(extracted)) continue;
    triggers.push(trimChars(extracted, 120));
    if (triggers.length >= 2) break;
  }
  const summary = claims.length
    ? `完成了《${input.chapterTitle}》的伴读，走过论点：${claims.slice(0, 2).join('；')}。`
    : `完成了《${input.chapterTitle}》的伴读。`;
  return {
    chapterId: input.chapterId,
    chapterTitle: input.chapterTitle,
    completedAt: input.completedAt,
    chapterSummary: trimChars(summary, 120),
    readerGoals: goal ? [trimChars(goal, 100)] : [],
    masteredTakeaways: claims.slice(0, 4),
    openConfusions: [],
    ifThenTriggers: input.readerMessages.some((message) =>
      triggerPattern.test(message),
    )
      ? triggers
      : [],
  };
}
