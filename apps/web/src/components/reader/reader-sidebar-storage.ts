import type { CheckpointItemView } from '@qiandu/shared';
import { getStorage } from './browser-storage.ts';
import { recoverCheckpoint, type SidebarTab } from './checkpoint-ui-state.ts';

type PersistedCompanionView =
  | { readonly kind: 'pre_reading' }
  | { readonly kind: 'cluster'; readonly questionId: string }
  | { readonly kind: 'post_reading' }
  | { readonly kind: 'consolidation' };

const SIDEBAR_TAB_KEY_PREFIX = 'qiandu:reader-sidebar-tab:v1:';
const COMPANION_VIEW_KEY_PREFIX = 'qiandu:reader-companion-view:v1:';
const VALID_SIDEBAR_TABS: readonly SidebarTab[] = [
  'companion',
  'dialogue',
  'notes',
];

const memoryTabs = new Map<string, SidebarTab>();
const memoryTabsOnly = new Set<string>();
const memoryViews = new Map<string, PersistedCompanionView>();
const memoryViewsOnly = new Set<string>();

function tabStorageKey(bookId: string): string {
  return `${SIDEBAR_TAB_KEY_PREFIX}${bookId}`;
}

function companionViewStorageKey(bookId: string, chapterId: string): string {
  return `${COMPANION_VIEW_KEY_PREFIX}${bookId}:${chapterId}`;
}

function parseSidebarTab(raw: string | null): SidebarTab | null {
  if (!raw) return null;
  return VALID_SIDEBAR_TABS.find((tab) => tab === raw) ?? null;
}

export function formatCompanionView(view: PersistedCompanionView): string {
  return view.kind === 'cluster' ? `cluster:${view.questionId}` : view.kind;
}

export function parseCompanionView(
  raw: string | null,
): PersistedCompanionView | null {
  if (!raw) return null;
  if (
    raw === 'pre_reading' ||
    raw === 'post_reading' ||
    raw === 'consolidation'
  ) {
    return { kind: raw };
  }
  if (raw.startsWith('cluster:')) {
    const questionId = raw.slice('cluster:'.length);
    return questionId ? { kind: 'cluster', questionId } : null;
  }
  return null;
}

export function readSidebarTab(bookId: string): SidebarTab | null {
  const storage = getStorage();
  if (!storage) {
    return memoryTabs.get(bookId) ?? null;
  }
  try {
    const raw = storage.getItem(tabStorageKey(bookId));
    if (raw === null) {
      return memoryTabsOnly.has(bookId)
        ? (memoryTabs.get(bookId) ?? null)
        : null;
    }
    const parsed = parseSidebarTab(raw);
    if (parsed) memoryTabs.set(bookId, parsed);
    return parsed;
  } catch {
    return memoryTabs.get(bookId) ?? null;
  }
}

export function writeSidebarTab(bookId: string, tab: SidebarTab): SidebarTab {
  memoryTabs.set(bookId, tab);
  const storage = getStorage();
  if (!storage) {
    memoryTabsOnly.add(bookId);
    return tab;
  }
  try {
    storage.setItem(tabStorageKey(bookId), tab);
    memoryTabsOnly.delete(bookId);
  } catch {
    memoryTabsOnly.add(bookId);
  }
  return tab;
}

export function readCompanionView(
  bookId: string,
  chapterId: string,
): PersistedCompanionView | null {
  const cacheKey = companionViewStorageKey(bookId, chapterId);
  const storage = getStorage();
  if (!storage) {
    return memoryViews.get(cacheKey) ?? null;
  }
  try {
    const raw = storage.getItem(cacheKey);
    if (raw === null) {
      return memoryViewsOnly.has(cacheKey)
        ? (memoryViews.get(cacheKey) ?? null)
        : null;
    }
    const parsed = parseCompanionView(raw);
    if (parsed) memoryViews.set(cacheKey, parsed);
    return parsed;
  } catch {
    return memoryViews.get(cacheKey) ?? null;
  }
}

export function writeCompanionView(
  bookId: string,
  chapterId: string,
  view: PersistedCompanionView,
): void {
  const cacheKey = companionViewStorageKey(bookId, chapterId);
  memoryViews.set(cacheKey, view);
  const storage = getStorage();
  if (!storage) {
    memoryViewsOnly.add(cacheKey);
    return;
  }
  try {
    storage.setItem(cacheKey, formatCompanionView(view));
    memoryViewsOnly.delete(cacheKey);
  } catch {
    memoryViewsOnly.add(cacheKey);
  }
}

export function resolveInitialCompanionView({
  items,
  openedEvents,
  persisted,
}: {
  readonly items: readonly CheckpointItemView[];
  readonly openedEvents: Set<string>;
  readonly persisted: PersistedCompanionView | null;
}): {
  readonly selected: string | null;
  readonly postViewStage: 'post_reading' | 'consolidation' | null;
  readonly openCompanion: boolean;
  readonly shouldPersist: PersistedCompanionView | null;
} {
  const recovery = recoverCheckpoint(items, openedEvents);
  if (recovery.openCompanion) {
    return {
      selected: recovery.selected,
      postViewStage: null,
      openCompanion: true,
      shouldPersist: recovery.selected
        ? { kind: 'cluster', questionId: recovery.selected }
        : null,
    };
  }
  if (persisted !== null) {
    if (persisted.kind === 'pre_reading') {
      return {
        selected: null,
        postViewStage: null,
        openCompanion: false,
        shouldPersist: null,
      };
    }
    if (persisted.kind === 'cluster') {
      if (items.some((item) => item.questionId === persisted.questionId)) {
        return {
          selected: persisted.questionId,
          postViewStage: null,
          openCompanion: false,
          shouldPersist: null,
        };
      }
    } else {
      return {
        selected: null,
        postViewStage: persisted.kind,
        openCompanion: false,
        shouldPersist: null,
      };
    }
  }
  return {
    selected: recovery.selected,
    postViewStage: null,
    openCompanion: false,
    shouldPersist: null,
  };
}

export function resolvePostViewValidation({
  stage,
  hasConsolidation,
  hasPost,
  checkpointsLoading,
}: {
  readonly stage: 'post_reading' | 'consolidation';
  readonly hasConsolidation: boolean;
  readonly hasPost: boolean;
  readonly checkpointsLoading: boolean;
}): 'keep' | 'post_reading' | 'clear' | 'defer' {
  if (checkpointsLoading) return 'defer';
  if (stage === 'consolidation' && !hasConsolidation) {
    return hasPost ? 'post_reading' : 'clear';
  }
  if (stage === 'post_reading' && !hasPost) {
    return 'clear';
  }
  return 'keep';
}

interface CompanionFocus {
  readonly chapterId: string;
  readonly subView: string;
  readonly updatedAtMs: number;
}
const memoryFocus = new Map<string, CompanionFocus>();
const memoryFocusOnly = new Set<string>();
const focusKey = (bookId: string) =>
  'qiandu:reader-companion-focus:v1:' + bookId;

export function readCompanionFocus(bookId: string): CompanionFocus | null {
  const storage = getStorage();
  if (!storage || memoryFocusOnly.has(bookId))
    return memoryFocus.get(bookId) ?? null;
  let raw;
  try {
    raw = storage.getItem(focusKey(bookId));
  } catch {
    return memoryFocus.get(bookId) ?? null;
  }
  if (!raw) return null;
  try {
    const focus: CompanionFocus | null = JSON.parse(raw);
    if (
      !focus ||
      typeof focus.chapterId !== 'string' ||
      !focus.chapterId.trim() ||
      typeof focus.subView !== 'string' ||
      !parseCompanionView(focus.subView) ||
      !Number.isSafeInteger(focus.updatedAtMs) ||
      focus.updatedAtMs < 0
    )
      return null;
    memoryFocus.set(bookId, focus);
    return focus;
  } catch {
    return null;
  }
}

export function writeCompanionFocus(
  bookId: string,
  value: Omit<CompanionFocus, 'updatedAtMs'>,
) {
  const focus = { ...value, updatedAtMs: Date.now() };
  memoryFocus.set(bookId, focus);
  memoryFocusOnly.add(bookId);
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(focusKey(bookId), JSON.stringify(focus));
    memoryFocusOnly.delete(bookId);
  } catch {
    // Keep the new focus in memory even if storage still has an older value.
  }
}

export function resetSidebarPositionMemoryForTests(): void {
  memoryTabs.clear();
  memoryTabsOnly.clear();
  memoryViews.clear();
  memoryViewsOnly.clear();
  memoryFocus.clear();
  memoryFocusOnly.clear();
}
