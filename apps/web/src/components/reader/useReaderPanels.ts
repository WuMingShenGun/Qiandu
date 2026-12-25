import { useCallback, useState } from 'react';
import { useReaderDialogue } from '../dialogue/DialogueDrawerProvider.tsx';
import { tabForSource, type SidebarTab } from './checkpoint-ui-state.ts';
import { readSidebarTab, writeSidebarTab } from './reader-sidebar-storage.ts';

export function useReaderPanels(
  offline: boolean,
  refreshNotes: () => Promise<void>,
  bookId?: string,
) {
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [sidebarOpen, setSidebar] = useState(false);
  const [tabBookId, setTabBookId] = useState(bookId);
  const [activeTab, setActiveTabState] = useState<SidebarTab>(() =>
    bookId ? (readSidebarTab(bookId) ?? 'companion') : 'companion',
  );
  if (tabBookId !== bookId) {
    setTabBookId(bookId);
    setActiveTabState(
      bookId ? (readSidebarTab(bookId) ?? 'companion') : 'companion',
    );
  }
  const setActiveTab = useCallback(
    (tab: SidebarTab) => {
      if (bookId) writeSidebarTab(bookId, tab);
      setActiveTabState(tab);
    },
    [bookId],
  );
  const closeSidebarDirect = useCallback(() => setSidebar(false), []);
  const closeChapters = useCallback(() => setChaptersOpen(false), []);
  const openDialogueSidebar = useCallback(() => {
    setChaptersOpen(false);
    setActiveTab('dialogue');
    setSidebar(true);
  }, [setActiveTab]);
  const dialogueOpen = sidebarOpen && activeTab === 'dialogue';
  const { reflect } = useReaderDialogue(
    offline,
    closeSidebarDirect,
    refreshNotes,
    { sidebarOpen, dialogueOpen, openDialogue: openDialogueSidebar },
  );
  const setSidebarOpen = useCallback(
    (open: boolean) => {
      if (open) {
        closeChapters();
      }
      setSidebar(open);
    },
    [closeChapters],
  );
  const openSidebar = useCallback(() => {
    setActiveTab(tabForSource('note'));
    setSidebarOpen(true);
  }, [setActiveTab, setSidebarOpen]);
  const toggleSidebar = () => setSidebarOpen(!sidebarOpen);
  const toggleChapters = () => {
    setChaptersOpen(!chaptersOpen);
    closeSidebarDirect();
  };
  const openCompanionSidebar = useCallback(() => {
    setActiveTab('companion');
    setSidebarOpen(true);
  }, [setActiveTab, setSidebarOpen]);
  return {
    sidebarOpen,
    chaptersOpen,
    setSidebarOpen,
    setChaptersOpen,
    activeTab,
    setActiveTab,
    closeSidebarDirect,
    closeChapters,
    openSidebar,
    toggleChapters,
    toggleSidebar,
    openCompanionSidebar,
    reflect,
  };
}
