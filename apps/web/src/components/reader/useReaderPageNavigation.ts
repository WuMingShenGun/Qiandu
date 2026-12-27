import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type RefObject,
} from 'react';
import {
  canonicalizeAnchorText,
  parseDualPageJumpInput,
  relocateQuoteAnchor,
  type QuoteAnchor,
} from '@qiandu/shared';
import {
  resolvePrintedPageJump,
  type PrintedPageEntry,
} from '../../lib/reader-math.ts';
import { computeNoteHighlightRects } from './reader-highlight-rects.ts';
import type { useReaderDocument } from './useReaderDocument.ts';

type ReaderLayers = Pick<
  ReturnType<typeof useReaderDocument>,
  | 'nativeLayerByPhysical'
  | 'ocrLayerByPhysical'
  | 'visitedOfflinePages'
  | 'pagesMeta'
  | 'totalPages'
>;

export function usePageLabel({
  nativeLayerByPhysical,
  ocrLayerByPhysical,
  visitedOfflinePages,
}: Omit<ReaderLayers, 'pagesMeta' | 'totalPages'>) {
  return useCallback(
    (page: number) =>
      nativeLayerByPhysical.get(page)?.printedPage.trim() ||
      ocrLayerByPhysical.get(page)?.printedPage.trim() ||
      visitedOfflinePages
        .find((entry) => entry.physicalPage === page)
        ?.printedPage.trim() ||
      String(page),
    [nativeLayerByPhysical, ocrLayerByPhysical, visitedOfflinePages],
  );
}

export function useReaderPageNavigation(
  {
    nativeLayerByPhysical,
    ocrLayerByPhysical,
    visitedOfflinePages,
    pagesMeta,
    totalPages,
  }: ReaderLayers,
  container: RefObject<HTMLDivElement | null>,
  jump: (
    page: number,
    userInitiated?: boolean,
    ratio?: number,
    anchor?: QuoteAnchor,
  ) => void,
  inspecting: boolean,
  pageOffset?: number | null,
) {
  const [destination, setDestination] = useState<{
    target: QuoteAnchor;
    firstLine: boolean;
  } | null>(null);
  if (!inspecting && destination) setDestination(null);
  const printedPages = useMemo<readonly PrintedPageEntry[]>(
    () =>
      (pagesMeta.length ? pagesMeta : visitedOfflinePages).map((page) => ({
        physicalPage: page.physicalPage,
        printedPage: page.printedPage || String(page.physicalPage),
      })),
    [pagesMeta, visitedOfflinePages],
  );
  const handleJumpByInput = useCallback(
    (text: string, mode: 'printed' | 'physical' = 'printed') => {
      const dual = parseDualPageJumpInput(text, totalPages, pageOffset, mode);
      if (dual !== null) {
        jump(dual.physicalPage);
        return true;
      }
      if (mode === 'physical') {
        return false;
      }
      const page = resolvePrintedPageJump(text, printedPages, totalPages);
      if (page === null) return false;
      jump(page);
      return true;
    },
    [jump, pageOffset, printedPages, totalPages],
  );
  useEffect(() => {
    if (!destination) return;
    const { target, firstLine } = destination;
    const timer = window.setTimeout(() => setDestination(null), 2600);
    const page = target.physicalPage;
    const stage = container.current?.querySelector<HTMLElement>(
      `[data-physical-page="${page}"] .qiandu-pdf-stage`,
    );
    const textLayer = stage?.querySelector<HTMLElement>('.textLayer');
    const nativeLayer = nativeLayerByPhysical.get(page);
    const ocrLayer = ocrLayerByPhysical.get(page);
    const source = target.layerType === 'native' ? nativeLayer : ocrLayer;
    if (!stage || !textLayer || !source)
      return () => window.clearTimeout(timer);
    const canonicalText = canonicalizeAnchorText(source.canonicalText);
    const relocation = relocateQuoteAnchor({
      anchor: target,
      pageCanonicalText: canonicalText,
      pageLayerType: target.layerType,
    });
    const overlay = document.createElement('div');
    overlay.className = 'absolute inset-0 pointer-events-none z-[5]';
    overlay.dataset.readerJumpHighlight = firstLine ? 'first-line' : 'range';
    stage.append(overlay);
    const draw = () => {
      const rects = computeNoteHighlightRects({
        relocated: { note: { anchor: target }, canonicalText, relocation },
        stageEl: stage,
        textLayerEl: textLayer,
        nativeLayer,
        ocrLayer,
        stageWidth: stage.clientWidth,
        stageHeight: stage.clientHeight,
      });
      overlay.replaceChildren(
        ...rects.slice(0, firstLine ? 1 : undefined).map((rect) => {
          const mark = document.createElement('span');
          Object.assign(mark.style, {
            position: 'absolute',
            scrollMarginTop: '72px',
            top: `${rect.top}px`,
            left: `${rect.left}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
            background: 'var(--qiandu-accent)',
            opacity: 0.32,
          });
          return mark;
        }),
      );
      overlay.firstElementChild?.scrollIntoView({
        block: firstLine ? 'start' : 'nearest',
      });
    };
    draw();
    const observer = new MutationObserver(draw);
    observer.observe(textLayer, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      overlay.remove();
      window.clearTimeout(timer);
    };
  }, [container, nativeLayerByPhysical, ocrLayerByPhysical, destination]);
  return {
    printedPages,
    handleJumpByInput,
    jumpToAnchor: useCallback(
      (anchor: QuoteAnchor, firstLine = false) => {
        jump(anchor.physicalPage, false, 0, anchor);
        setDestination({ target: anchor, firstLine });
      },
      [jump],
    ),
  };
}
