import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  hasNonZeroMargins,
  resolveEffectivePageMargins,
  type NoteRecord,
} from '@qiandu/shared';
import type { PdfPageCanvasProps } from './PdfPageCanvas.tsx';
import {
  computePdfStageMetrics,
  createPdfCanvasRenderController,
} from './pdf-page-render-controller.ts';
import {
  TextLayer,
  setLayerDimensions,
  type PageViewport,
} from './pdfjs-runtime.ts';
import {
  buildMarginTrackTicks,
  relocatePageNotes,
  type RelocatedNote,
} from './reader-note-relocation.ts';
import type { MeasuredNoteHighlight } from './PdfPageNoteOverlay.tsx';

const EMPTY_NOTES: readonly NoteRecord[] = [];
const EMPTY_RELOCATED: readonly RelocatedNote[] = [];

export function findHitNoteHighlight(
  highlights: readonly MeasuredNoteHighlight[],
  x: number,
  y: number,
  pad: number,
) {
  return highlights.find((entry) =>
    entry.rects.some(
      (r) =>
        x >= r.left - pad &&
        x <= r.left + r.width + pad &&
        y >= r.top - pad &&
        y <= r.top + r.height + pad,
    ),
  );
}

export function usePdfPageCanvasController(props: PdfPageCanvasProps) {
  const {
    pdfDocument,
    physicalPage,
    isInWindow,
    zoom,
    basePageWidth,
    layersLoaded = true,
    notes = EMPTY_NOTES,
    isRebinding = false,
    onMeasuredAspectRatio,
    onSelectNote,
  } = props;
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const highlightsRef = useRef<readonly MeasuredNoteHighlight[]>([]);
  const [fractions, setFractions] = useState(() => new Map<string, number>());
  const [controller] = useState(() => createPdfCanvasRenderController());
  const [measuredSize, setMeasuredSize] = useState<{
    readonly doc: PdfPageCanvasProps['pdfDocument'];
    readonly page: number;
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const [renderStatus, setRenderStatus] = useState<{
    readonly key: string;
    readonly status: 'done' | 'error';
    readonly error: string | null;
  } | null>(null);

  const activeMargins = resolveEffectivePageMargins(
    props.cropMargins ?? null,
    Boolean(props.cropEnabled),
    physicalPage,
  );
  const isCropped = hasNonZeroMargins(activeMargins);
  const isCropExempted =
    Boolean(props.cropEnabled) &&
    Boolean(props.cropMargins) &&
    physicalPage !== 1 &&
    props.cropMargins!.exemptedPages.includes(physicalPage);
  const visibleW = Math.max(0.3, 1 - activeMargins.left - activeMargins.right);
  const visibleH = Math.max(0.3, 1 - activeMargins.top - activeMargins.bottom);
  const clipTargetWidth = Math.max(
    240,
    Math.round(basePageWidth * (zoom / 100)),
  );
  const targetWidth = isCropped
    ? Math.max(240, Math.round(clipTargetWidth / visibleW))
    : clipTargetWidth;
  const renderKey = `${physicalPage}:${targetWidth}`;

  const metrics = computePdfStageMetrics({
    targetWidth,
    fallbackAspectRatio: props.aspectRatio,
    measuredUnscaledSize:
      measuredSize &&
      measuredSize.doc === pdfDocument &&
      measuredSize.page === physicalPage
        ? measuredSize
        : null,
  });
  const clipWidth = isCropped ? clipTargetWidth : metrics.stageWidth;
  const clipHeight = isCropped
    ? Math.max(1, Math.round(metrics.stageHeight * visibleH))
    : metrics.stageHeight;
  const cropOffsetLeft = isCropped
    ? Math.round(activeMargins.left * metrics.stageWidth)
    : 0;
  const cropOffsetTop = isCropped
    ? Math.round(activeMargins.top * metrics.stageHeight)
    : 0;

  const nativeText = props.nativeLayer?.canonicalText;
  const ocrText = props.ocrLayer?.canonicalText;
  const relocatedNotes = useMemo(
    () =>
      layersLoaded
        ? relocatePageNotes(notes, {
            physicalPage,
            nativeCanonicalText: nativeText,
            ocrCanonicalText: ocrText,
          })
        : EMPTY_RELOCATED,
    [layersLoaded, nativeText, notes, ocrText, physicalPage],
  );

  const textLength = Math.max(nativeText?.length ?? 0, ocrText?.length ?? 0);
  const marginTicks = useMemo(
    () =>
      buildMarginTrackTicks(
        relocatedNotes,
        metrics.stageHeight,
        textLength,
        0.03,
        fractions,
      ),
    [textLength, fractions, relocatedNotes, metrics.stageHeight],
  );

  const handleMeasuredHighlights = useCallback(
    (entries: readonly MeasuredNoteHighlight[]) => {
      highlightsRef.current = entries;
      setFractions((prev) => {
        const changed =
          prev.size !== entries.length ||
          entries.some((entry) => {
            const oldVal = prev.get(entry.noteId);
            return (
              oldVal === undefined ||
              Math.abs(oldVal - entry.verticalFraction) > 0.002
            );
          });
        if (!changed) return prev;
        return new Map(
          entries.map((entry) => [entry.noteId, entry.verticalFraction]),
        );
      });
    },
    [],
  );

  const handleStageClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!onSelectNote || isRebinding) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) return;
      const stageRect = stageRef.current?.getBoundingClientRect();
      if (!stageRect) return;
      const x = event.clientX - stageRect.left;
      const y = event.clientY - stageRect.top;
      const hit = findHitNoteHighlight(highlightsRef.current, x, y, 3);
      if (hit) onSelectNote(hit.noteId);
    },
    [isRebinding, onSelectNote],
  );

  // Always evict decoded page resources on unmount or document/page identity change.
  useEffect(() => {
    return () => {
      void controller.evict();
    };
  }, [controller, pdfDocument, physicalPage]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const textLayerDiv = textLayerRef.current;

    if (!isInWindow) {
      void controller.evict({ canvas, textLayerDiv });
      return;
    }

    let cancelled = false;

    void controller
      .render({
        pdfDocument,
        physicalPage,
        targetWidth,
        canvas,
        textLayerDiv,
        onMeasured: ({ width, height, aspectRatio: measuredRatio }) => {
          if (cancelled) return;
          setMeasuredSize((prev) =>
            prev &&
            prev.doc === pdfDocument &&
            prev.page === physicalPage &&
            Math.abs(prev.width - width) < 0.5 &&
            Math.abs(prev.height - height) < 0.5
              ? prev
              : { doc: pdfDocument, page: physicalPage, width, height },
          );
          onMeasuredAspectRatio?.(physicalPage, measuredRatio);
        },
        createTextLayer: ({ page, container, viewport }) => {
          setLayerDimensions(container, viewport as PageViewport);
          return new TextLayer({
            textContentSource: page.streamTextContent(),
            container,
            viewport: viewport as PageViewport,
          });
        },
      })
      .then((outcome) => {
        if (cancelled || outcome.status === 'cancelled') return;
        setRenderStatus({
          key: renderKey,
          status: outcome.status,
          error: outcome.status === 'error' ? outcome.error : null,
        });
      });

    return () => {
      cancelled = true;
      controller.cancelActive();
    };
  }, [
    controller,
    isInWindow,
    onMeasuredAspectRatio,
    pdfDocument,
    physicalPage,
    renderKey,
    targetWidth,
  ]);

  const rendering = isInWindow && renderStatus?.key !== renderKey;
  const renderError =
    isInWindow && renderStatus?.key === renderKey ? renderStatus.error : null;
  const renderRevision = `${renderStatus?.key ?? 'pending'}:${renderStatus?.status ?? 'pending'}`;

  return {
    stageRef,
    canvasRef,
    textLayerRef,
    ...metrics,
    isCropped,
    isCropExempted,
    clipWidth,
    clipHeight,
    cropOffsetLeft,
    cropOffsetTop,
    relocatedNotes,
    marginTicks,
    handleMeasuredHighlights,
    handleStageClick,
    rendering,
    renderError,
    renderRevision,
  };
}
