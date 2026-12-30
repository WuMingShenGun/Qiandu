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

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function shrinkLongestString(
  digests: CompanionMilestoneDigest[],
): CompanionMilestoneDigest[] | null {
  let longest: {
    readonly digestIndex: number;
    readonly field: 'readerGoals' | 'openConfusions';
    readonly itemIndex: number;
    readonly length: number;
  } | null = null;
  for (let digestIndex = 0; digestIndex < digests.length; digestIndex++) {
    const digest = digests[digestIndex]!;
    for (const field of ['readerGoals', 'openConfusions'] as const) {
      const items = digest[field];
      for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
        const length = Array.from(items[itemIndex]!).length;
        if (length <= 1) continue;
        if (!longest || length > longest.length)
          longest = { digestIndex, field, itemIndex, length };
      }
    }
  }
  if (!longest) return null;
  const target = digests[longest.digestIndex]!;
  const items = [...target[longest.field]];
  items[longest.itemIndex] = trimChars(
    items[longest.itemIndex]!,
    longest.length - 1,
  );
  const updated = { ...target, [longest.field]: items };
  return digests.map((entry, index) =>
    index === longest.digestIndex ? updated : entry,
  );
}

function fitDigestsToBudget(
  digests: CompanionMilestoneDigest[],
  budget: number,
): CompanionMilestoneDigest[] {
  let current = digests;
  const fits = () => JSON.stringify(current).length <= budget;
  if (fits()) return current;
  // Drop non-essential detail from the newest chapter first.
  current = current.map((digest, index) =>
    index === current.length - 1 &&
    (digest.masteredTakeaways.length > 0 ||
      digest.ifThenTriggers.length > 0 ||
      digest.chapterSummary)
      ? {
          ...digest,
          masteredTakeaways: [],
          ifThenTriggers: [],
          chapterSummary: '',
        }
      : digest,
  );
  if (fits()) return current;
  // Older chapters lose non-essential detail before anything else.
  current = current.map((digest) => ({
    ...digest,
    masteredTakeaways: [],
    ifThenTriggers: [],
    chapterSummary: '',
  }));
  if (fits()) return current;
  while (!fits()) {
    const shrunk = shrinkLongestString(current);
    if (!shrunk) break;
    current = shrunk;
  }
  return current;
}

/**
 * Bounds completed-chapter milestone digests to a total character budget.
 * Over budget, recent chapters keep more detail while every chapter's
 * readerGoals and openConfusions are preserved (carried into the newest
 * digest when an older chapter must be dropped).
 */
export function boundMilestoneDigests(
  digests: readonly CompanionMilestoneDigest[],
  budget: number = MILESTONE_TOTAL_CHAR_BUDGET,
): CompanionMilestoneDigest[] {
  const normalized = digests
    .map((digest) => normalizeMilestoneDigest(digest))
    .filter((digest): digest is CompanionMilestoneDigest => digest !== null);
  if (normalized.length === 0) return [];
  if (JSON.stringify(normalized).length <= budget) return normalized;

  const newest = normalized[normalized.length - 1]!;
  const older = normalized.slice(0, -1);
  const keptOlder: CompanionMilestoneDigest[] = [];
  const carriedGoals: string[] = [];
  const carriedConfusions: string[] = [];
  for (let index = older.length - 1; index >= 0; index--) {
    const digest = older[index]!;
    const compact: CompanionMilestoneDigest = {
      chapterId: digest.chapterId,
      chapterTitle: digest.chapterTitle,
      completedAt: digest.completedAt,
      chapterSummary: '',
      readerGoals: [...digest.readerGoals],
      openConfusions: [...digest.openConfusions],
      masteredTakeaways: [],
      ifThenTriggers: [],
    };
    const candidate = [compact, ...keptOlder, newest];
    if (JSON.stringify(candidate).length <= budget) {
      keptOlder.unshift(compact);
    } else {
      carriedGoals.unshift(...digest.readerGoals);
      carriedConfusions.unshift(...digest.openConfusions);
    }
  }
  const mergedNewest: CompanionMilestoneDigest =
    carriedGoals.length > 0 || carriedConfusions.length > 0
      ? {
          ...newest,
          readerGoals: uniqueStrings([...newest.readerGoals, ...carriedGoals]),
          openConfusions: uniqueStrings([
            ...newest.openConfusions,
            ...carriedConfusions,
          ]),
        }
      : newest;
  const result = fitDigestsToBudget([...keptOlder, mergedNewest], budget);
  return result;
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
