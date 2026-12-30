import type { ReadingMode } from '@qiandu/shared';

export type SidebarTab = 'companion' | 'dialogue' | 'notes';

export function sidebarTabs(
  readingMode: ReadingMode,
  isOffline: boolean,
): readonly SidebarTab[] {
  if (isOffline) return ['notes'];
  return readingMode === 'cognitive'
    ? ['companion', 'dialogue', 'notes']
    : ['dialogue', 'notes'];
}

function defaultSidebarTab(
  readingMode: ReadingMode,
  isOffline: boolean,
): SidebarTab {
  return !isOffline && readingMode === 'cognitive' ? 'companion' : 'notes';
}

export function resolveSidebarTab(
  tab: SidebarTab,
  readingMode: ReadingMode,
  isOffline: boolean,
): SidebarTab {
  return sidebarTabs(readingMode, isOffline).includes(tab)
    ? tab
    : defaultSidebarTab(readingMode, isOffline);
}

export function sidebarToggleText(
  readingMode: ReadingMode,
  isOffline: boolean,
) {
  return !isOffline && readingMode === 'cognitive' ? '伴读' : '笔记';
}
