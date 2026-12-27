import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  READER_VIEWPORT_REFERENCE_OFFSET_PX,
  computeScrollTopForPosition,
  resolveReaderKeyAction,
  resolveViewportPagePosition,
  visiblePageRanges,
  type PageLayoutBox,
} from '../../lib/reader-math.ts';
import {
  createDebouncedReadingPositionSaver,
  readingPositionCache,
} from '../../lib/reading-position.ts';
import { resolveReaderEntryPosition } from '../../lib/hash-route.ts';
import type { useBackJumpOrigin } from './useBackJumpOrigin.ts';

import type { QuoteAnchor } from '@qiandu/shared';

interface PendingScrollRestore {
  readonly physicalPage: number;
  readonly scrollRatio: number;
}

interface UseReaderViewportSyncOptions {
  readonly reflow: boolean;
  readonly sourceRequested: boolean;
  readonly viewportChapterId: string | null;
  readonly inspection: ReturnType<typeof useBackJumpOrigin>;
  readonly reflective: boolean;
  readonly requestedPage?: number | null;
  readonly bookId: string;
  readonly hasBookMeta: boolean;
  readonly onPosition: (
    page: number,
    ratio: number,
    zoom: number,
    measureRanges?: () => ReturnType<typeof visiblePageRanges>,
  ) => void;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly currentPage: number;
  readonly setCurrentPage: (page: number) => void;
  readonly totalPages: number;
  readonly zoom: number;
  readonly setZoom: (zoom: number) => void;
  readonly layoutRevision: number;
  readonly initialScrollRatio: number;
  readonly initialSavedPage: number | null;
  readonly offlineMode: boolean;
  readonly loading: boolean;
  readonly chaptersOpen: boolean;
  readonly sidebarOpen: boolean;
  readonly pinned: boolean;
  readonly onCloseChapters: () => void;
  readonly onCloseSidebar: () => void;
  readonly onUnpinHud: () => void;
}

function pageContentHeight(page: HTMLElement): number {
  return (
    page.querySelector<HTMLElement>(
      '[data-crop-viewport], .qiandu-pdf-stage, [data-page-placeholder]',
    )?.offsetHeight ?? page.offsetHeight
  );
}

function collectPageLayoutBoxes(container: HTMLElement): PageLayoutBox[] {
  const reader = container.querySelector<HTMLElement>('[data-reflow-reader]');
  if (reader) {
    const anchors = Array.from(
      reader.querySelectorAll<HTMLElement>('[data-page-start]'),
    );
    return anchors.map((anchor, index) => ({
      physicalPage: Number(anchor.dataset.pageStart),
      offsetTop: anchor.offsetTop,
      offsetHeight: Math.max(
        1,
        (anchors[index + 1]?.offsetTop ??
          reader.offsetTop + reader.offsetHeight) - anchor.offsetTop,
      ),
      placeholder: false,
    }));
  }
  const pageEls = container.querySelectorAll<HTMLElement>(
    '[data-physical-page]',
  );
  const boxes: PageLayoutBox[] = [];
  for (const el of pageEls) {
    const physicalPage = Number(el.dataset.physicalPage);
    if (Number.isFinite(physicalPage) && physicalPage >= 1) {
      boxes.push({
        physicalPage,
        offsetTop: el.offsetTop,
        offsetHeight: pageContentHeight(el),
        placeholder: el.dataset.pageVirtualized === 'placeholder',
      });
    }
  }
  return boxes;
}

export function useReaderViewportSync({
  reflow,
  inspection: { inspecting, begin, end, remember, hidden },
  sourceRequested,
  viewportChapterId,
  reflective,
  requestedPage,
  bookId,
  hasBookMeta,
  onPosition,
  scrollContainerRef,
  currentPage,
  setCurrentPage,
  totalPages,
  zoom,
  setZoom,
  layoutRevision,
  initialScrollRatio,
  initialSavedPage,
  offlineMode,
  loading,
  chaptersOpen,
  sidebarOpen,
  pinned,
  onCloseChapters,
  onCloseSidebar,
  onUnpinHud,
}: UseReaderViewportSyncOptions) {
  const [containerSize, setContainerSize] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1024,
    height: 0,
  }));
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1024,
  );
  const containerWidth = containerSize.width;
  useEffect(() => {
    const updateViewportWidth = () => setViewportWidth(window.innerWidth);
    updateViewportWidth();
    window.addEventListener('resize', updateViewportWidth);
    return () => window.removeEventListener('resize', updateViewportWidth);
  }, []);
  const trackRanges = reflective && !offlineMode;
  const [positionSaver] = useState(() =>
    createDebouncedReadingPositionSaver(readingPositionCache, 250),
  );
  const [reflowJump, setReflowJump] = useState<{
    targetPage: number;
    anchor?: QuoteAnchor;
  }>();
  const [navigationRevision, setNavigationRevision] = useState(0);
  const userScrollPending = useRef(false);

  const pendingRestoreRef = useRef<PendingScrollRestore | null>(
    initialSavedPage !== null
      ? { physicalPage: initialSavedPage, scrollRatio: initialScrollRatio }
      : null,
  );
  const suppressScrollSpyUntilRef = useRef(0);
  const latestRatioRef = useRef(initialScrollRatio);
  const currentPageRef = useRef(currentPage);
  const appliedPage = useRef<number | null>(null);
  const zoomRef = useRef(zoom);
  const hasBookMetaRef = useRef(hasBookMeta);
  const onPositionRef = useRef(onPosition);
  const chapterRef = useRef(viewportChapterId);

  useLayoutEffect(() => {
    onPositionRef.current = onPosition;
  }, [onPosition]);

  useLayoutEffect(() => {
    chapterRef.current = viewportChapterId;
    if (!inspecting && !hidden)
      remember(currentPage, latestRatioRef.current, viewportChapterId);
  }, [currentPage, viewportChapterId, remember, inspecting, hidden]);

  const reportPosition = useCallback(
    (page: number, ratio: number, scale: number) => {
      const container = scrollContainerRef.current;
      const measureRanges =
        trackRanges && container
          ? () =>
              visiblePageRanges(
                collectPageLayoutBoxes(container),
                page,
                ratio,
                container.scrollTop + container.clientHeight,
              )
          : undefined;
      if (!inspecting && !hidden) {
        remember(page, ratio, chapterRef.current);
        positionSaver.schedule(bookId, {
          physicalPage: page,
          scrollRatio: ratio,
          zoom: scale,
        });
      }
      onPositionRef.current(page, ratio, scale, measureRanges);
    },
    [
      scrollContainerRef,
      trackRanges,
      inspecting,
      hidden,
      remember,
      positionSaver,
      bookId,
    ],
  );

  useEffect(() => {
    currentPageRef.current = currentPage;
  }, [currentPage]);

  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);

  useEffect(() => {
    hasBookMetaRef.current = hasBookMeta;
  }, [hasBookMeta]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }
    const updateSize = () => {
      const width = container.clientWidth || window.innerWidth;
      const height = trackRanges ? container.clientHeight : 0;
      if (
        width !== containerWidth &&
        !pendingRestoreRef.current &&
        !offlineMode &&
        !loading &&
        totalPages > 0
      ) {
        pendingRestoreRef.current = {
          physicalPage: currentPageRef.current,
          scrollRatio: latestRatioRef.current,
        };
        suppressScrollSpyUntilRef.current = performance.now() + 260;
      }
      setContainerSize((previous) =>
        previous.width === width && previous.height === height
          ? previous
          : { width, height },
      );
    };
    updateSize();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateSize);
      observer.observe(container);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, [
    containerWidth,
    loading,
    offlineMode,
    scrollContainerRef,
    totalPages,
    trackRanges,
  ]);

  // Flush any debounced reading position immediately on pagehide or unmount.
  useEffect(() => {
    const handleFlush = () => {
      positionSaver.flush();
    };
    window.addEventListener('pagehide', handleFlush);
    return () => {
      window.removeEventListener('pagehide', handleFlush);
      positionSaver.flush();
    };
  }, [positionSaver]);

  const viewportSize = trackRanges ? containerSize : null;
  const pageLayout = trackRanges ? layoutRevision : null;
  useEffect(() => {
    if (
      !hasBookMeta ||
      loading ||
      (requestedPage &&
        requestedPage !== appliedPage.current &&
        requestedPage <= totalPages)
    ) {
      return;
    }
    reportPosition(currentPage, latestRatioRef.current, zoom);
  }, [
    bookId,
    viewportSize,
    pageLayout,
    currentPage,
    hasBookMeta,
    reportPosition,
    zoom,
    requestedPage,
    loading,
    totalPages,
  ]);

  const scrollToPagePosition = useCallback(
    (physicalPage: number, scrollRatio = 0): boolean => {
      const container = scrollContainerRef.current;
      if (!container) {
        return false;
      }
      if (reflow) return false;
      const targetEl = container.querySelector<HTMLElement>(
        `[data-physical-page="${physicalPage}"]`,
      );
      if (!targetEl || targetEl.offsetHeight <= 0) {
        return false;
      }
      const nextTop = computeScrollTopForPosition(
        targetEl.offsetTop,
        pageContentHeight(targetEl),
        scrollRatio,
      );
      suppressScrollSpyUntilRef.current = performance.now() + 260;
      userScrollPending.current = false;
      container.scrollTop =
        reflective &&
        physicalPage === 1 &&
        scrollRatio === 0 &&
        requestedPage !== 1
          ? 0
          : Math.max(0, nextTop - READER_VIEWPORT_REFERENCE_OFFSET_PX);
      return true;
    },
    [reflow, reflective, requestedPage, scrollContainerRef],
  );

  const previousMode = useRef(reflow);
  useLayoutEffect(() => {
    if (previousMode.current === reflow) return;
    previousMode.current = reflow;
    pendingRestoreRef.current = {
      physicalPage: currentPageRef.current,
      scrollRatio: latestRatioRef.current,
    };
    suppressScrollSpyUntilRef.current = performance.now() + 260;
  }, [reflow]);

  // Keep pendingRestoreRef active across zoom resizes and dynamic aspect-ratio measurements
  // until explicit user scroll interaction clears it.
  useLayoutEffect(() => {
    const pending = pendingRestoreRef.current;
    if (!pending || offlineMode || loading || totalPages <= 0) {
      return;
    }
    const clampedPage = Math.min(totalPages, Math.max(1, pending.physicalPage));
    scrollToPagePosition(clampedPage, pending.scrollRatio);
  }, [
    containerWidth,
    layoutRevision,
    loading,
    offlineMode,
    scrollToPagePosition,
    totalPages,
    zoom,
  ]);

  const jumpToPhysicalPage = useCallback(
    (
      targetPage: number,
      userInitiated = true,
      scrollRatio = 0,
      anchor?: QuoteAnchor,
    ) => {
      if (userInitiated) end();
      const clamped =
        totalPages > 0
          ? Math.min(totalPages, Math.max(1, targetPage))
          : Math.max(1, targetPage);
      if (reflow) setReflowJump({ targetPage: clamped, anchor });
      const samePage = clamped === currentPageRef.current;
      latestRatioRef.current = scrollRatio;
      currentPageRef.current = clamped;
      setCurrentPage(clamped);
      if (userInitiated && !samePage)
        setNavigationRevision((revision) => revision + 1);
      if (!offlineMode) {
        pendingRestoreRef.current = { physicalPage: clamped, scrollRatio };
        scrollToPagePosition(clamped, scrollRatio);
      } else if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = 0;
      }
      if (hasBookMetaRef.current && samePage && !inspecting) {
        reportPosition(clamped, scrollRatio, zoomRef.current);
      }
    },
    [
      reflow,
      offlineMode,
      scrollContainerRef,
      scrollToPagePosition,
      reportPosition,
      setCurrentPage,
      totalPages,
      inspecting,
      end,
    ],
  );

  useEffect(() => {
    if (!requestedPage) {
      appliedPage.current = null;
      return;
    }
    if (loading || appliedPage.current === requestedPage || !totalPages) return;
    // A plain page link on entry can also be a chapter selected on the book page.
    if (sourceRequested) begin();
    const position = resolveReaderEntryPosition(requestedPage, totalPages, {
      physicalPage: currentPageRef.current,
      scrollRatio: latestRatioRef.current,
    });
    appliedPage.current = requestedPage;
    if (position.physicalPage === requestedPage)
      jumpToPhysicalPage(position.physicalPage, false);
  }, [
    jumpToPhysicalPage,
    loading,
    requestedPage,
    totalPages,
    sourceRequested,
    begin,
  ]);

  const changeZoom = useCallback(
    (nextZoom: number) => {
      if (nextZoom === zoomRef.current) {
        return;
      }
      const container = scrollContainerRef.current;
      let targetPage = currentPageRef.current;
      let scrollRatio = latestRatioRef.current;

      if (pendingRestoreRef.current !== null) {
        // Preserve exact target across consecutive zoom clicks / resizes with zero drift.
        targetPage = pendingRestoreRef.current.physicalPage;
        scrollRatio = pendingRestoreRef.current.scrollRatio;
      } else if (container && !offlineMode) {
        const position = resolveViewportPagePosition(
          container.scrollTop,
          collectPageLayoutBoxes(container),
          READER_VIEWPORT_REFERENCE_OFFSET_PX,
          targetPage,
        );
        targetPage = position.physicalPage;
        scrollRatio = position.scrollRatio;
        latestRatioRef.current = scrollRatio;
        if (targetPage !== currentPageRef.current) {
          currentPageRef.current = targetPage;
          setCurrentPage(targetPage);
        }
      }

      pendingRestoreRef.current = {
        physicalPage: targetPage,
        scrollRatio,
      };
      zoomRef.current = nextZoom;
      setZoom(nextZoom);
    },
    [offlineMode, scrollContainerRef, setCurrentPage, setZoom],
  );

  // Continuous scroll-spy bound once per document (reads currentPage/zoom from refs, never re-binds per page).
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || offlineMode || totalPages <= 0) {
      return;
    }
    let frameId = 0;

    const clearPendingRestoreOnUserInput = (event: Event) => {
      if (
        event.type !== 'wheel' &&
        event.target instanceof Element &&
        event.target.closest('.qiandu-zen-hud, aside, [role="dialog"]')
      ) {
        return;
      }
      pendingRestoreRef.current = null;
      suppressScrollSpyUntilRef.current = 0;
      userScrollPending.current = true;
    };

    const handleScroll = () => {
      if (reflow && !userScrollPending.current) return;
      if (frameId !== 0) {
        return;
      }
      const userInitiated = userScrollPending.current;
      frameId = window.requestAnimationFrame(() => {
        frameId = 0;
        if (performance.now() < suppressScrollSpyUntilRef.current) {
          return;
        }
        pendingRestoreRef.current = null;
        const boxes = collectPageLayoutBoxes(container);
        if (boxes.length === 0) {
          return;
        }
        const position = resolveViewportPagePosition(
          container.scrollTop,
          boxes,
          READER_VIEWPORT_REFERENCE_OFFSET_PX,
          currentPageRef.current,
        );
        latestRatioRef.current = position.scrollRatio;
        if (hasBookMetaRef.current) {
          if (position.physicalPage === currentPageRef.current)
            reportPosition(
              position.physicalPage,
              position.scrollRatio,
              zoomRef.current,
            );
        }
        if (position.physicalPage !== currentPageRef.current) {
          if (userInitiated) setNavigationRevision((revision) => revision + 1);
          currentPageRef.current = position.physicalPage;
          setCurrentPage(position.physicalPage);
        }
      });
    };
    const endScroll = () => {
      userScrollPending.current = false;
    };
    const startKeyboardScroll = (event: KeyboardEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest(
          '[data-dialogue-drawer], [data-dialogue-host], [data-dialogue-surface]',
        )
      )
        return;
      if (
        [
          'PageDown',
          'PageUp',
          'Home',
          'End',
          'ArrowDown',
          'ArrowUp',
          ' ',
        ].includes(event.key)
      )
        clearPendingRestoreOnUserInput(event);
    };

    container.addEventListener('wheel', clearPendingRestoreOnUserInput, {
      passive: true,
    });
    container.addEventListener('touchstart', clearPendingRestoreOnUserInput, {
      passive: true,
    });
    container.addEventListener('pointerdown', clearPendingRestoreOnUserInput, {
      passive: true,
    });
    container.addEventListener('scroll', handleScroll, { passive: true });
    container.addEventListener('scrollend', endScroll);
    window.addEventListener('keydown', startKeyboardScroll);
    return () => {
      container.removeEventListener('scrollend', endScroll);
      window.removeEventListener('keydown', startKeyboardScroll);
      container.removeEventListener('wheel', clearPendingRestoreOnUserInput);
      container.removeEventListener(
        'touchstart',
        clearPendingRestoreOnUserInput,
      );
      container.removeEventListener(
        'pointerdown',
        clearPendingRestoreOnUserInput,
      );
      container.removeEventListener('scroll', handleScroll);
      if (frameId !== 0) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [
    bookId,
    reflow,
    offlineMode,
    reportPosition,
    scrollContainerRef,
    setCurrentPage,
    totalPages,
  ]);

  // Keyboard shortcuts: Escape closes open drawers/sidebars even from HUD input; arrow keys stay guarded.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest(
          '[data-dialogue-drawer], [data-dialogue-host], [data-dialogue-surface]',
        )
      )
        return;
      const action = resolveReaderKeyAction(event, {
        chaptersOpen,
        sidebarOpen,
        pinned,
      });
      if (action === null) {
        return;
      }
      if (action === 'close_chapters') {
        onCloseChapters();
      } else if (action === 'close_sidebar') {
        onCloseSidebar();
      } else if (action === 'unpin_hud') {
        onUnpinHud();
      } else if (action === 'prev_page') {
        event.preventDefault();
        jumpToPhysicalPage(currentPageRef.current - 1);
      } else if (action === 'next_page') {
        event.preventDefault();
        jumpToPhysicalPage(currentPageRef.current + 1);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    chaptersOpen,
    jumpToPhysicalPage,
    onCloseChapters,
    onCloseSidebar,
    onUnpinHud,
    pinned,
    sidebarOpen,
  ]);

  return {
    reflowJump,
    containerWidth,
    viewportWidth,
    jumpToPhysicalPage,
    changeZoom,
    entryCard: {
      atFirstPage:
        currentPage === 1 &&
        (navigationRevision > 0 ||
          !requestedPage ||
          requestedPage > totalPages),
      navigationRevision,
    },
  };
}
