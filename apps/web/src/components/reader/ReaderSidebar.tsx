import { useResponsiveLayout } from '../../lib/use-responsive-layout.ts';
import { MobileThreeSnapDrawer } from './mobile/MobileThreeSnapDrawer.tsx';
import type { PrintedPageEntry } from '../../lib/reader-math.ts';
import {
  MarkdownPageJumpProvider,
  type MarkdownPageJumpContextValue,
} from '../shared/MarkdownPageJumpContext.tsx';
import {
  ReaderNotesTabContent,
  type ReaderNotesTabProps,
} from './ReaderNotesTabContent.tsx';
import { ReaderSidebarHeader } from './ReaderSidebarHeader.tsx';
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
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  MAX_DESKTOP_WIDTH,
  MIN_DESKTOP_WIDTH,
  clampDesktopWidth,
  computeKeyboardSidebarResize,
  readDesktopWidth,
  writeDesktopWidth,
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
  readonly shareViewport?: boolean;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly disableEscapeClose?: boolean;
  readonly printedPages?: readonly PrintedPageEntry[];
}

export function ReaderSidebar({
  cognitiveSection,
  shareViewport = false,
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
  const { isMobileLayout: isNarrow } = useResponsiveLayout();
  const [dialogueModalOpen, setDialogueModalOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(open);
  const [resizing, setResizing] = useState(false);
  const [desktopWidth, setDesktopWidth] = useState(() => readDesktopWidth());
  if (open && !hasOpened) {
    setHasOpened(true);
  }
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
    activeNoteId,
    currentChapter,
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
        !shareViewport &&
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
  }, [
    dialogueModalOpen,
    disableEscapeClose,
    isNarrow,
    open,
    onClose,
    shareViewport,
  ]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    asideRef.current?.setAttribute('data-resizing', 'true');
    setResizing(true);
    const startSize = desktopWidth;
    dragStateRef.current = {
      pointerId: event.pointerId,
      startCoord: event.clientX,
      startSize,
      lastSize: startSize,
    };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const next = clampDesktopWidth(
      drag.startSize + drag.startCoord - event.clientX,
    );
    drag.lastSize = next;
    setDesktopWidth(next);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (drag?.pointerId === event.pointerId) {
      dragStateRef.current = null;
      asideRef.current?.removeAttribute('data-resizing');
      setResizing(false);
      writeDesktopWidth(drag.lastSize);
    }
  };

  const handleSeparatorKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    const nextSize = computeKeyboardSidebarResize({
      key: event.key,
      isNarrow: false,
      currentSize: desktopWidth,
    });
    if (nextSize === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setDesktopWidth(writeDesktopWidth(nextSize));
  };

  const chapter = isNarrow ? currentChapter : null;
  const visibleNotes = useMemo(() => {
    if (!chapter) return notes;
    return notes.filter(({ id, anchor }) => {
      if (id === activeNoteId || id === focusEditorNoteId) return true;
      if (anchor.kind === 'chapter') return anchor.chapterId === chapter.id;
      return (
        anchor.kind !== 'book' &&
        anchor.physicalPage >= chapter.startPhysicalPage &&
        anchor.physicalPage <= chapter.endPhysicalPage
      );
    });
  }, [chapter, notes, activeNoteId, focusEditorNoteId]);
  const displayCount = isOffline ? cachedNotes.length : visibleNotes.length;

  return (
    <>
      {isNarrow && !shareViewport && (
        <div
          data-reader-sidebar-backdrop="true"
          data-state={open ? 'open' : 'closed'}
          aria-hidden="true"
          onClick={open ? onClose : undefined}
          className="qiandu-reader-sidebar-backdrop fixed inset-0 z-30 bg-black/25"
        />
      )}

      <MobileThreeSnapDrawer
        asideRef={asideRef}
        shareViewport={shareViewport}
        open={open}
        desktop={
          isNarrow
            ? undefined
            : {
                resizing,
                style: {
                  width: desktopWidth + 'px',
                  '--reader-sidebar-width': desktopWidth + 'px',
                } as CSSProperties,
                separator: (
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="拖拽或按左右方向键调整阅读侧栏宽度"
                    aria-valuemin={MIN_DESKTOP_WIDTH}
                    aria-valuemax={MAX_DESKTOP_WIDTH}
                    aria-valuenow={desktopWidth}
                    aria-valuetext={desktopWidth + ' 像素'}
                    tabIndex={0}
                    onPointerDown={handlePointerDown}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={handlePointerUp}
                    onKeyDown={handleSeparatorKeyDown}
                    className="absolute inset-y-0 -left-1.5 z-10 flex w-3 cursor-ew-resize touch-none items-center justify-center"
                  >
                    <span className="h-12 w-1 rounded-full bg-[var(--qiandu-border)] transition hover:bg-[var(--qiandu-accent)]" />
                  </div>
                ),
              }
        }
      >
        <ReaderSidebarHeader
          mobile={isNarrow}
          tabs={tabs}
          currentTab={currentTab}
          displayCount={displayCount}
          hasTodo={hasTodo}
          closeButtonRef={closeButtonRef}
          onChangeTab={onChangeTab}
          onClose={onClose}
        />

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
                {hasOpened ? cognitiveSection : null}
              </div>
            )}
            {tabs.includes('dialogue') && (
              <div
                data-dialogue-host="sidebar"
                tabIndex={-1}
                hidden={currentTab !== 'dialogue'}
                className="flex min-h-0 flex-1 flex-col text-sm outline-none"
              >
                {hasOpened ? dialogueSection?.(setDialogueModalOpen) : null}
              </div>
            )}
            <div
              hidden={currentTab !== 'notes'}
              className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-3 text-sm"
            >
              {hasOpened ? (
                <ReaderNotesTabContent
                  {...notesProps}
                  bookId={bookId}
                  notes={visibleNotes}
                />
              ) : null}
            </div>
          </div>
        </MarkdownPageJumpProvider>
      </MobileThreeSnapDrawer>
    </>
  );
}
