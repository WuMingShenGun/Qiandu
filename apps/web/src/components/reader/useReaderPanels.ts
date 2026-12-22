import { useCallback, useState } from 'react';
import { useReaderDialogue } from '../dialogue/DialogueDrawerProvider.tsx';
import { tabForSource, type SidebarTab } from './checkpoint-ui-state.ts';

export function useReaderPanels(
  offline: boolean,
  refreshNotes: () => Promise<void>,
) {
  const [chaptersOpen, setChaptersOpen] = useState(false);
  const [sidebarOpen, setSidebar] = useState(false);
  const [activeTab, setActiveTab] = useState<SidebarTab>('companion');
  const closeSidebarDirect = useCallback(() => setSidebar(false), []);
  const closeChapters = useCallback(() => setChaptersOpen(false), []);
  const openDialogueSidebar = useCallback(() => {
    setChaptersOpen(false);
    setActiveTab('dialogue');
    setSidebar(true);
  }, []);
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
  }, [setSidebarOpen]);
  const toggleSidebar = () => setSidebarOpen(!sidebarOpen);
  const toggleChapters = () => {
    setChaptersOpen(!chaptersOpen);
    closeSidebarDirect();
  };
  const openCompanionSidebar = () => {
    setActiveTab('companion');
    setSidebarOpen(true);
  };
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
