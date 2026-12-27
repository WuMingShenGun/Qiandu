import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  canonicalizeAnchorText,
  buildCanonicalTextMap,
  relocateQuoteAnchor,
  type BookChapterSummary,
  type BookPageLayer,
  type NoteRecord,
  type QuoteAnchor,
} from '@qiandu/shared';
import type { useReaderViewportSync } from './useReaderViewportSync.ts';
import type { BookReadRange } from '../../lib/hash-route.ts';
import { computeNoteHighlightRects } from './reader-highlight-rects.ts';
import {
  computeClientNeedsReanchorIds,
  groupNotesByPhysicalPage,
} from './reader-note-relocation.ts';

type Layers = {
  nativeLayerByPhysical: ReadonlyMap<number, BookPageLayer>;
  ocrLayerByPhysical: ReadonlyMap<number, BookPageLayer>;
  totalPages: number;
};

export function useReaderNoteLayout(
  notes: readonly NoteRecord[],
  layers: Layers,
  loaded: boolean,
) {
  const { nativeLayerByPhysical, ocrLayerByPhysical } = layers;
  const notesByPhysicalPage = useMemo(
    () => groupNotesByPhysicalPage(notes),
    [notes],
  );
  const clientNeedsReanchorIds = useMemo(
    () =>
      computeClientNeedsReanchorIds(
        notes,
        nativeLayerByPhysical,
        ocrLayerByPhysical,
        loaded,
      ),
    [loaded, nativeLayerByPhysical, notes, ocrLayerByPhysical],
  );
  const [measuredRatios, setRatios] = useState<
    Readonly<Record<number, number>>
  >({});
  const handleMeasuredAspectRatio = useCallback(
    (physicalPage: number, ratio: number) => {
      setRatios((previous) => {
        const existing = previous[physicalPage];
        if (existing !== undefined && Math.abs(existing - ratio) < 0.005)
          return previous;
        return { ...previous, [physicalPage]: ratio };
      });
    },
    [],
  );
  return {
    notesByPhysicalPage,
    clientNeedsReanchorIds,
    measuredRatios,
    handleMeasuredAspectRatio,
  };
}

function sourceChapterStart(
  chapters: readonly BookChapterSummary[],
  page: number,
) {
  return (
    chapters
      .filter(
        (chapter) =>
          page >= chapter.startPhysicalPage && page <= chapter.endPhysicalPage,
      )
      .sort(
        (first, second) =>
          second.level - first.level ||
          second.chapterIndex - first.chapterIndex,
      )[0]?.startPhysicalPage ?? 1
  );
}

export function useReaderNoteUrlJump(options: {
  bookId: string;
  page?: number | null;
  noteId?: string | null;
  range?: BookReadRange | null;
  loaded: boolean;
  layers: Layers;
  container: RefObject<HTMLDivElement | null>;
  notes: readonly NoteRecord[];
  chapters: readonly BookChapterSummary[];
  jump: ReturnType<typeof useReaderViewportSync>['jumpToPhysicalPage'];
  select: (noteId: string) => void;
  message: (text: string) => void;
}) {
  const { bookId, page, noteId, loaded, range, layers, notes } = options;
  const note = notes.find(
    (item) => item.id === noteId && item.bookId === bookId,
  );
  const [repeat, setRepeat] = useState(0);
  useEffect(() => {
    const jumpAgain = () => setRepeat((count) => count + 1);
    window.addEventListener('qiandu:repeat-source-jump', jumpAgain);
    return () =>
      window.removeEventListener('qiandu:repeat-source-jump', jumpAgain);
  }, []);
  const destination = JSON.stringify([bookId, page, noteId, range, repeat]);
  const [failedAnchor, setFailedAnchor] = useState<string | null>(null);
  const anchorKey = JSON.stringify([destination, note?.anchor]);
  const available = !!note;
  const applied = useRef<string | null>(null);
  const follow = useEffectEvent(() => {
    const { chapters, jump, select, message, container } = options;
    if (!page && !noteId) return;
    if (!noteId && !range) {
      if (repeat && page && page <= layers.totalPages) jump(page, false);
      return;
    }
    if (noteId && !note) {
      jump(sourceChapterStart(chapters, page ?? 1), false);
      message('当前书中找不到这条笔记');
      return;
    }
    const anchor = note?.anchor;
    if (anchor?.kind === 'region') {
      jump(anchor.physicalPage, false);
      if (note) select(note.id);
      return;
    }
    if (anchor && anchor.kind !== 'quote') {
      const chapter =
        anchor.kind === 'chapter'
          ? chapters.find((entry) => entry.id === anchor.chapterId)
          : null;
      jump(chapter?.startPhysicalPage ?? 1, false);
      return;
    }
    const targetPage = anchor?.physicalPage ?? page ?? 1;
    const fallback = () => {
      jump(sourceChapterStart(chapters, targetPage), false);
      message(
        note
          ? '原文位置已失效，可在笔记侧栏重新绑定到选区'
          : '无法定位原文，已返回章节起始页',
      );
      if (note) {
        setFailedAnchor(anchorKey);
        select(note.id);
      }
    };
    if (
      !page ||
      note?.anchorStatus === 'needs_reanchor' ||
      targetPage > layers.totalPages
    )
      return fallback();
    if (targetPage !== page || page > layers.totalPages) {
      return fallback();
    }
    const nativeLayer = layers.nativeLayerByPhysical.get(page);
    const ocrLayer = layers.ocrLayerByPhysical.get(page);
    const source =
      (anchor ?? range)?.layerType === 'native' ? nativeLayer : ocrLayer;
    if (!source || source.bookId !== bookId) return fallback();
    const canonicalText = canonicalizeAnchorText(source.canonicalText);
    const offsets =
      !anchor && range ? buildCanonicalTextMap(source.canonicalText) : null;
    const target: QuoteAnchor | null =
      anchor ??
      (range && range.endOffset <= source.canonicalText.length
        ? {
            ...range,
            kind: 'quote',
            physicalPage: page,
            printedPage: source.printedPage,
            startOffset: offsets?.rawToCanonical[range.startOffset] ?? -1,
            endOffset: (offsets?.rawToCanonical[range.endOffset - 1] ?? -1) + 1,
            quote: canonicalizeAnchorText(
              source.canonicalText.slice(range.startOffset, range.endOffset),
            ),
            contextBefore: '',
            contextAfter: '',
          }
        : null);
    if (
      !target ||
      !target.quote.trim() ||
      target.startOffset < 0 ||
      target.endOffset <= target.startOffset
    )
      return fallback();
    const relocation = relocateQuoteAnchor({
      anchor: target,
      pageCanonicalText: canonicalText,
      pageLayerType: target.layerType,
    });
    if (relocation.status !== 'anchored') return fallback();
    if (container.current?.querySelector('[data-reflow-reader]')) {
      jump(page, false, 0, {
        ...target,
        startOffset: relocation.startOffset,
        endOffset: relocation.endOffset,
      });
      return;
    }
    jump(page, false);
    const overlay = document.createElement('div');
    overlay.dataset.sourcePulse = noteId ?? 'range';
    overlay.className = 'absolute inset-0 pointer-events-none z-[5]';
    const deadline = performance.now() + 8000;
    let timer: number;
    function draw() {
      const stage = container.current?.querySelector<HTMLElement>(
        `[data-physical-page="${page}"] .qiandu-pdf-stage`,
      );
      if (stage && target) {
        const rects = computeNoteHighlightRects({
          relocated: { note: { anchor: target }, canonicalText, relocation },
          stageEl: stage,
          textLayerEl: stage.querySelector('.textLayer'),
          nativeLayer,
          ocrLayer,
          stageWidth: stage.clientWidth,
          stageHeight: stage.clientHeight,
          requireExact: true,
        });
        if (rects.length) {
          for (const rect of rects) {
            const mark = document.createElement('span');
            Object.assign(mark.style, {
              position: 'absolute',
              top: `${rect.top}px`,
              left: `${rect.left}px`,
              width: `${rect.width}px`,
              height: `${rect.height}px`,
              background: 'rgb(244 163 60 / 48%)',
              animation: 'reader-note-pulse 2.5s ease-out both',
              scrollMargin: '72px',
            });
            overlay.append(mark);
          }
          stage.append(overlay);
          overlay.firstElementChild?.scrollIntoView({ block: 'nearest' });
          timer = window.setTimeout(() => overlay.remove(), 2500);
          return;
        }
      }
      if (performance.now() >= deadline) return fallback();
      timer = window.setTimeout(draw, 80);
    }
    timer = window.setTimeout(draw, 40);
    return () => {
      window.clearTimeout(timer);
      overlay.remove();
    };
  });
  useEffect(() => {
    if (!loaded || applied.current === destination) return;
    let cancel: (() => void) | void;
    const start = window.setTimeout(() => {
      applied.current = destination;
      setFailedAnchor(null);
      cancel = follow();
    }, 0);
    return () => {
      window.clearTimeout(start);
      cancel?.();
    };
  }, [destination, loaded, available, anchorKey]);
  return failedAnchor === anchorKey ? note?.id : undefined;
}
