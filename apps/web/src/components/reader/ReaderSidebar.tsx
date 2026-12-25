import { BookOpen, X } from 'lucide-react';
import type { PrintedPageEntry } from '../../lib/reader-math.ts';
import {
  MarkdownPageJumpProvider,
  type MarkdownPageJumpContextValue,
} from '../shared/MarkdownPageJumpContext.tsx';
import { SidebarFontSizeControls } from '../shared/SidebarFontSizeControls.tsx';
import {
  ReaderNotesTabContent,
  type ReaderNotesTabProps,
} from './ReaderNotesTabContent.tsx';
import {
  resolveSidebarTab,
  sidebarTabs,
  type SidebarTab,
} from './checkpoint-ui-state.ts';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  MAX_DESKTOP_WIDTH,
  MAX_DRAWER_HEIGHT_DVH,
  MIN_DESKTOP_WIDTH,
  MIN_DRAWER_HEIGHT_DVH,
  computeKeyboardSidebarResize,
  readDesktopWidth,
  readDrawerHeight,
  writeDesktopWidth,
  writeDrawerHeight,
} from './reader-sidebar-resize.ts';

export interface ReaderSidebarProps extends ReaderNotesTabProps {
  readonly bookId: string;
  readonly activeTab: SidebarTab;
  readonly onChangeTab: (tab: SidebarTab) => void;
  readonly hasTodo: boolean;
  readonly cognitiveSection?: ReactNode;
  readonly dialogueSection?: (
    onModalOpenChange: (open: boolean) => void,
  ) => ReactNode;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly disableEscapeClose?: boolean;
  readonly printedPages?: readonly PrintedPageEntry[];
}

const tabLabels: Record<SidebarTab, string> = {
  companion: '伴读',
  dialogue: '对话',
  notes: '笔记',
};

export function ReaderSidebar({
  cognitiveSection,
  dialogueSection,
  open,
  onClose,
  disableEscapeClose = false,
  printedPages,
  bookId,
  activeTab,
  onChangeTab,
  hasTodo,
  ...notesProps
}: ReaderSidebarProps) {
  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );
  const [dialogueModalOpen, setDialogueModalOpen] = useState(false);
  const [desktopWidth, setDesktopWidth] = useState(() => readDesktopWidth());
  const [drawerHeightDvh, setDrawerHeightDvh] = useState(() =>
    readDrawerHeight(),
  );
  const asideRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const dragStateRef = useRef<{
    readonly pointerId: number;
    readonly startCoord: number;
    readonly startSize: number;
    lastSize: number;
  } | null>(null);

  const {
    isOffline,
    cachedNotes,
    notes,
    readingMode,
    focusEditorNoteId,
    totalPages,
    onJumpToPage,
  } = notesProps;
  const pageJumpValue = useMemo<MarkdownPageJumpContextValue | null>(
    () =>
      totalPages > 0
        ? {
            bookId,
            totalPages,
            pages: printedPages,
            onJumpToPage: (physicalPage) => {
              onJumpToPage(physicalPage);
              if (isNarrow) onClose();
            },
          }
        : null,
    [bookId, isNarrow, onClose, onJumpToPage, printedPages, totalPages],
  );
  const tabs = sidebarTabs(readingMode, isOffline);
  const currentTab = resolveSidebarTab(activeTab, readingMode, isOffline);

  useEffect(() => {
    const viewport = window.visualViewport;
    const drawer = asideRef.current;
    if (!open || !isNarrow || !viewport || !drawer) return;
    function offsetDrawer() {
      if (!drawer || !viewport) return;
      const offset = Math.max(
        0,
        window.innerHeight - viewport.height - viewport.offsetTop,
      );
      drawer.style.bottom = `${offset}px`;
      drawer.style.maxHeight = `${viewport.height}px`;
    }
    offsetDrawer();
    viewport.addEventListener('resize', offsetDrawer);
    viewport.addEventListener('scroll', offsetDrawer);
    return () => {
      viewport.removeEventListener('resize', offsetDrawer);
      viewport.removeEventListener('scroll', offsetDrawer);
      drawer.style.bottom = '';
      drawer.style.maxHeight = '';
    };
  }, [open, isNarrow]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const mq = window.matchMedia?.('(max-width: 767px)');
    const update = () => {
      setIsNarrow(window.innerWidth < 768 || Boolean(mq?.matches));
    };
    update();
    mq?.addEventListener('change', update);
    window.addEventListener('resize', update);
    return () => {
      mq?.removeEventListener('change', update);
      window.removeEventListener('resize', update);
    };
  }, []);

  // Move focus into sidebar when opened (unless an editor is taking focus) and restore on close.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      if (!focusEditorNoteId) {
        const dialogueHost =
          currentTab === 'dialogue'
            ? asideRef.current?.querySelector<HTMLElement>(
                '[data-dialogue-host="sidebar"]',
              )
            : null;
        if (dialogueHost) dialogueHost.focus({ preventScroll: true });
        else closeButtonRef.current?.focus();
      }
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target && target.isConnected) {
        target.focus({ preventScroll: true });
      }
    }
  }, [currentTab, focusEditorNoteId, open]);

  useEffect(() => {
    return () => {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const target = previousFocusRef.current;
        previousFocusRef.current = null;
        if (target && target.isConnected) {
          target.focus();
        }
      }
    };
  }, []);

  // Close sidebar on Escape unless a modal dialog or rebind mode owns Escape.
  // Also trap Tab/Shift+Tab keyboard focus inside the modal bottom drawer when isNarrow && open.
  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) {
        return;
      }
      if (event.key === 'Escape' && !disableEscapeClose && !dialogueModalOpen) {
        event.preventDefault();
        onClose();
        return;
      }
      if (
        event.key === 'Tab' &&
        isNarrow &&
        !dialogueModalOpen &&
        asideRef.current
      ) {
        const focusables = Array.from(
          asideRef.current.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((element) => element.getClientRects().length > 0);
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (
            !active ||
            active === first ||
            !asideRef.current.contains(active)
          ) {
            event.preventDefault();
            last.focus();
          }
        } else if (
          !active ||
          active === last ||
          !asideRef.current.contains(active)
        ) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    // Capture so an inner modal's Escape close cannot clear state and let the
    // same event bubble into closing the sidebar.
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [dialogueModalOpen, disableEscapeClose, isNarrow, open, onClose]);

  if (!open) {
    return null;
  }

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    const startSize = isNarrow ? drawerHeightDvh : desktopWidth;
    dragStateRef.current = {
      pointerId: event.pointerId,
      startCoord: isNarrow ? event.clientY : event.clientX,
      startSize,
      lastSize: startSize,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    if (isNarrow) {
      const deltaPx = drag.startCoord - event.clientY;
      const deltaDvh = (deltaPx / Math.max(1, window.innerHeight)) * 100;
      const next = writeDrawerHeight(drag.startSize + deltaDvh);
      drag.lastSize = next;
      setDrawerHeightDvh(next);
    } else {
      const deltaPx = drag.startCoord - event.clientX;
      const next = writeDesktopWidth(
        Math.min(
          MAX_DESKTOP_WIDTH,
          Math.max(MIN_DESKTOP_WIDTH, Math.round(drag.startSize + deltaPx)),
        ),
      );
      drag.lastSize = next;
      setDesktopWidth(next);
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (drag?.pointerId === event.pointerId) {
      dragStateRef.current = null;
      if (isNarrow) {
        writeDrawerHeight(drag.lastSize);
      } else {
        writeDesktopWidth(drag.lastSize);
      }
    }
  };

  const handleSeparatorKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    const nextSize = computeKeyboardSidebarResize({
      key: event.key,
      isNarrow,
      currentSize: isNarrow ? drawerHeightDvh : desktopWidth,
    });
    if (nextSize === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (isNarrow) {
      setDrawerHeightDvh(writeDrawerHeight(nextSize));
    } else {
      setDesktopWidth(writeDesktopWidth(nextSize));
    }
  };

  const displayCount = isOffline ? cachedNotes.length : notes.length;

  return (
    <>
      {isNarrow && (
        <div
          data-reader-sidebar-backdrop="true"
          aria-hidden="true"
          onClick={onClose}
          className="fixed inset-0 z-30 bg-black/25"
        />
      )}

      <aside
        ref={asideRef}
        role={isNarrow ? 'dialog' : undefined}
        aria-modal={isNarrow ? true : undefined}
        aria-label="阅读侧栏"
        data-reader-sidebar-layout={isNarrow ? 'bottom-drawer' : 'right-docked'}
        style={
          isNarrow
            ? { height: `${drawerHeightDvh}dvh` }
            : { width: `${desktopWidth}px` }
        }
        className={
          isNarrow
            ? 'fixed inset-x-0 bottom-0 z-40 flex flex-col rounded-t-2xl border-t border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] font-sans text-[var(--qiandu-ink)] shadow-2xl'
            : 'relative z-40 flex max-w-[42vw] shrink-0 flex-col border-l border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] font-sans text-[var(--qiandu-ink)] shadow-2xl'
        }
      >
        <div
          role="separator"
          aria-orientation={isNarrow ? 'horizontal' : 'vertical'}
          aria-label={
            isNarrow
              ? '拖拽或按上下方向键调整底部抽屉高度'
              : '拖拽或按左右方向键调整阅读侧栏宽度'
          }
          aria-valuemin={isNarrow ? MIN_DRAWER_HEIGHT_DVH : MIN_DESKTOP_WIDTH}
          aria-valuemax={isNarrow ? MAX_DRAWER_HEIGHT_DVH : MAX_DESKTOP_WIDTH}
          aria-valuenow={isNarrow ? drawerHeightDvh : desktopWidth}
          aria-valuetext={
            isNarrow ? `${drawerHeightDvh}% 视口高度` : `${desktopWidth} 像素`
          }
          tabIndex={0}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onKeyDown={handleSeparatorKeyDown}
          className={
            isNarrow
              ? 'flex h-5 w-full shrink-0 cursor-ns-resize touch-none items-center justify-center'
              : 'absolute inset-y-0 -left-1.5 z-10 flex w-3 cursor-ew-resize touch-none items-center justify-center'
          }
        >
          <span
            className={
              isNarrow
                ? 'h-1 w-10 rounded-full bg-[var(--qiandu-border)] transition hover:bg-[var(--qiandu-accent)]'
                : 'h-12 w-1 rounded-full bg-[var(--qiandu-border)] transition hover:bg-[var(--qiandu-accent)]'
            }
          />
        </div>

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
                      {tabLabels[tab]}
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
                        aria-label="有待办检查点"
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

        <MarkdownPageJumpProvider value={pageJumpValue}>
          <div
            data-qiandu-font-scope="sidebar"
            className="flex min-h-0 flex-1 flex-col"
          >
            {tabs.includes('companion') && (
              <div
                hidden={currentTab !== 'companion'}
                className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-3 text-sm"
              >
                {cognitiveSection}
              </div>
            )}
            {tabs.includes('dialogue') && (
              <div
                data-dialogue-host="sidebar"
                tabIndex={-1}
                hidden={currentTab !== 'dialogue'}
                className="flex min-h-0 flex-1 flex-col text-sm outline-none"
              >
                {dialogueSection?.(setDialogueModalOpen)}
              </div>
            )}
            <div
              hidden={currentTab !== 'notes'}
              className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-3 text-sm"
            >
              <ReaderNotesTabContent {...notesProps} bookId={bookId} />
            </div>
          </div>
        </MarkdownPageJumpProvider>
      </aside>
    </>
  );
}
