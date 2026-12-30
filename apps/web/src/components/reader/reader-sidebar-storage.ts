import { getStorage } from './browser-storage.ts';
import type { SidebarTab } from './reader-sidebar-state.ts';

const SIDEBAR_TAB_KEY_PREFIX = 'qiandu:reader-sidebar-tab:v1:';
const VALID_SIDEBAR_TABS: readonly SidebarTab[] = [
  'companion',
  'dialogue',
  'notes',
];

const memoryTabs = new Map<string, SidebarTab>();
const memoryTabsOnly = new Set<string>();

function tabStorageKey(bookId: string): string {
  return `${SIDEBAR_TAB_KEY_PREFIX}${bookId}`;
}

function parseSidebarTab(raw: string | null): SidebarTab | null {
  if (!raw) return null;
  return VALID_SIDEBAR_TABS.find((tab) => tab === raw) ?? null;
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

export function resetSidebarTabMemoryForTests(): void {
  memoryTabs.clear();
  memoryTabsOnly.clear();
}
