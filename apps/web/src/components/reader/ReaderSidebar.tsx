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
  const [hasOpened, setHasOpened] = useState(open);
  const [resizing, setResizing] = useState(false);
  const [desktopWidth, setDesktopWidth] = useState(() => readDesktopWidth());
  const [drawerHeightDvh, setDrawerHeightDvh] = useState(() =>
    readDrawerHeight(),
  );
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

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    asideRef.current?.setAttribute('data-resizing', 'true');
    setResizing(true);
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
      asideRef.current?.removeAttribute('data-resizing');
      setResizing(false);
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
          data-state={open ? 'open' : 'closed'}
          aria-hidden="true"
          onClick={open ? onClose : undefined}
          className="qiandu-reader-sidebar-backdrop fixed inset-0 z-30 bg-black/25"
        />
      )}

      <aside
        ref={asideRef}
        role={isNarrow ? 'dialog' : undefined}
        aria-modal={isNarrow && open ? true : undefined}
        aria-label="阅读侧栏"
        aria-hidden={!open}
        inert={!open}
        data-state={open ? 'open' : 'closed'}
        data-resizing={resizing ? 'true' : undefined}
        data-reader-sidebar-layout={isNarrow ? 'bottom-drawer' : 'right-docked'}
        style={
          isNarrow
            ? { height: `${drawerHeightDvh}dvh` }
            : ({
                width: `${desktopWidth}px`,
                '--reader-sidebar-width': `${desktopWidth}px`,
              } as CSSProperties)
        }
        className={
          isNarrow
            ? 'qiandu-reader-sidebar fixed inset-x-0 bottom-0 z-40 flex flex-col rounded-t-2xl border-t border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] font-sans text-[var(--qiandu-ink)] shadow-2xl'
            : 'qiandu-reader-sidebar relative z-40 flex max-w-[42vw] shrink-0 flex-col border-l border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] font-sans text-[var(--qiandu-ink)] shadow-2xl'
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

        <ReaderSidebarHeader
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
                <ReaderNotesTabContent {...notesProps} bookId={bookId} />
              ) : null}
            </div>
          </div>
        </MarkdownPageJumpProvider>
      </aside>
    </>
  );
}
