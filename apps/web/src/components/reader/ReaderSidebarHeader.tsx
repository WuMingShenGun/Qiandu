import { BookOpen, X } from 'lucide-react';
import type { RefObject } from 'react';
import { SidebarFontSizeControls } from '../shared/SidebarFontSizeControls.tsx';
import type { SidebarTab } from './checkpoint-ui-state.ts';

const tabLabels: Record<SidebarTab, string> = {
  companion: '伴读',
  dialogue: '对话',
  notes: '笔记',
};

interface ReaderSidebarHeaderProps {
  readonly mobile?: boolean;
  readonly tabs: readonly SidebarTab[];
  readonly currentTab: SidebarTab;
  readonly displayCount: number;
  readonly hasTodo: boolean;
  readonly closeButtonRef: RefObject<HTMLButtonElement | null>;
  readonly onChangeTab: (tab: SidebarTab) => void;
  readonly onClose: () => void;
}

export function ReaderSidebarHeader({
  mobile,
  tabs,
  currentTab,
  displayCount,
  hasTodo,
  closeButtonRef,
  onChangeTab,
  onClose,
}: ReaderSidebarHeaderProps) {
  return (
    <header
      data-reader-sidebar-header="true"
      className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--qiandu-border)] px-4 py-2"
    >
      <div className="flex min-w-0 basis-44 grow items-center gap-2">
        {tabs.length > 1 ? (
          <div
            role="group"
            aria-label="阅读侧栏内容"
            className="flex min-w-0 flex-1 items-center rounded-xl bg-[var(--qiandu-wash)] p-1 text-sm"
          >
            {tabs.map((tab) => (
              <button
                key={tab}
                type="button"
                data-sidebar-tab={tab}
                aria-pressed={currentTab === tab}
                onClick={() => onChangeTab(tab)}
                className="flex flex-[1_0_auto] items-center justify-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-[var(--qiandu-muted)] aria-pressed:bg-[var(--qiandu-surface)] aria-pressed:text-[var(--qiandu-accent)] aria-pressed:shadow-sm"
              >
                <span
                  data-sidebar-tab-label={tab}
                  className="shrink-0 whitespace-nowrap"
                >
                  {mobile && tab === 'notes' ? '本章笔记' : tabLabels[tab]}
                </span>
                {tab === 'notes' && (
                  <span
                    data-sidebar-tab-count="true"
                    className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-[var(--qiandu-tint)] px-1.5 text-xs leading-normal"
                  >
                    {displayCount}
                  </span>
                )}
                {tab === 'companion' && hasTodo && (
                  <span
                    aria-label="有待办回顾"
                    className="size-1.5 shrink-0 rounded-full bg-[var(--qiandu-accent)]"
                  />
                )}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <BookOpen
              className="h-4 w-4 shrink-0 text-[var(--qiandu-accent)]"
              aria-hidden="true"
            />
            <h2 className="truncate font-serif text-base font-bold">
              阅读侧栏
            </h2>
          </div>
        )}
      </div>
      <div
        data-reader-sidebar-controls="true"
        className="ml-auto flex shrink-0 items-center gap-1"
      >
        <SidebarFontSizeControls />
        <button
          ref={closeButtonRef}
          type="button"
          onClick={onClose}
          aria-label="关闭阅读侧栏"
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--qiandu-muted)] transition hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
