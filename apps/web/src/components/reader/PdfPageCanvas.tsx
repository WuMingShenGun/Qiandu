import { Loader2 } from 'lucide-react';
import { ChapterEndActions } from './ChapterEndActions.tsx';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type {
  BookChapterSummary,
  BookPageLayer,
  FeatureCapability,
  NoteRecord,
  ReflectiveDialogueContext,
} from '@qiandu/shared';
import {
  computePdfStageMetrics,
  createPdfCanvasRenderController,
} from './pdf-page-render-controller.ts';
import {
  PdfPageNoteOverlay,
  type MeasuredNoteHighlight,
} from './PdfPageNoteOverlay.tsx';
import { PdfPageOcrLayer } from './PdfPageOcrLayer.tsx';
import { OuterClusterTrack } from './OuterClusterTrack.tsx';
import {
  TextLayer,
  setLayerDimensions,
  type PDFDocumentProxy,
  type PageViewport,
} from './pdfjs-runtime.ts';
import {
  arePageNoteListsEqual,
  buildMarginTrackTicks,
  relocatePageNotes,
  type RelocatedNote,
} from './reader-note-relocation.ts';

interface PdfPageCanvasProps {
  readonly capability?: FeatureCapability;
  readonly pdfDocument: PDFDocumentProxy;
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly isInWindow: boolean;
  readonly zoom: number;
  readonly basePageWidth: number;
  readonly aspectRatio: number;
  readonly nativeLayer?: BookPageLayer;
  readonly ocrLayer?: BookPageLayer;
  readonly layersLoaded?: boolean;
  readonly notes?: readonly NoteRecord[];
  readonly activeNoteId?: string | null;
  readonly isRebinding?: boolean;
  readonly endingChapter?: BookChapterSummary | null;
  readonly onMeasuredAspectRatio?: (
    physicalPage: number,
    aspectRatio: number,
  ) => void;
  readonly onSelectNote?: (noteId: string) => void;
  readonly onOpenChapterThought?: (chapterId: string) => void;
  readonly bookId: string;
  readonly onOpenReflectiveDialogue?: (
    context: ReflectiveDialogueContext,
  ) => void;
  readonly onPostReading?: (chapterId: string) => void;
}

const EMPTY_NOTES: readonly NoteRecord[] = [];
const EMPTY_RELOCATED: readonly RelocatedNote[] = [];

function arePdfPageCanvasPropsEqual(
  prev: PdfPageCanvasProps,
  next: PdfPageCanvasProps,
): boolean {
  return (
    prev.pdfDocument === next.pdfDocument &&
    prev.capability === next.capability &&
    prev.physicalPage === next.physicalPage &&
    prev.printedPage === next.printedPage &&
    prev.isInWindow === next.isInWindow &&
    prev.zoom === next.zoom &&
    prev.basePageWidth === next.basePageWidth &&
    prev.aspectRatio === next.aspectRatio &&
    prev.nativeLayer === next.nativeLayer &&
    prev.ocrLayer === next.ocrLayer &&
    prev.layersLoaded === next.layersLoaded &&
    prev.activeNoteId === next.activeNoteId &&
    prev.isRebinding === next.isRebinding &&
    prev.endingChapter === next.endingChapter &&
    prev.onMeasuredAspectRatio === next.onMeasuredAspectRatio &&
    prev.onSelectNote === next.onSelectNote &&
    prev.onOpenChapterThought === next.onOpenChapterThought &&
    prev.bookId === next.bookId &&
    prev.onOpenReflectiveDialogue === next.onOpenReflectiveDialogue &&
    prev.onPostReading === next.onPostReading &&
    arePageNoteListsEqual(prev.notes, next.notes)
  );
}

export const PdfPageCanvas = memo(function PdfPageCanvas({
  capability,
  pdfDocument,
  physicalPage,
  printedPage,
  isInWindow,
  zoom,
  basePageWidth,
  aspectRatio,
  nativeLayer,
  ocrLayer,
  layersLoaded = true,
  notes = EMPTY_NOTES,
  activeNoteId = null,
  isRebinding = false,
  endingChapter = null,
  onMeasuredAspectRatio,
  onSelectNote,
  onOpenChapterThought,
  bookId,
  onOpenReflectiveDialogue,
  onPostReading,
}: PdfPageCanvasProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const measuredHighlightsRef = useRef<readonly MeasuredNoteHighlight[]>([]);
  const [measuredFractions, setMeasuredFractions] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  const [controller] = useState(() => createPdfCanvasRenderController());
  const [measuredSize, setMeasuredSize] = useState<{
    readonly doc: PDFDocumentProxy;
    readonly page: number;
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const [renderStatus, setRenderStatus] = useState<{
    readonly key: string;
    readonly status: 'done' | 'error';
    readonly error: string | null;
  } | null>(null);

  const targetWidth = Math.max(240, Math.round(basePageWidth * (zoom / 100)));
  const renderKey = `${physicalPage}:${targetWidth}`;

  const activeMeasuredSize =
    measuredSize &&
    measuredSize.doc === pdfDocument &&
    measuredSize.page === physicalPage
      ? { width: measuredSize.width, height: measuredSize.height }
      : null;

  const { stageWidth, stageHeight, totalScaleFactor } = computePdfStageMetrics({
    targetWidth,
    fallbackAspectRatio: aspectRatio,
    measuredUnscaledSize: activeMeasuredSize,
  });

  // Mandatory pre-render relocation for EVERY quote note on this page (once layers have finished loading).
  const relocatedNotes = useMemo(
    () =>
      layersLoaded
        ? relocatePageNotes(notes, {
            physicalPage,
            nativeCanonicalText: nativeLayer?.canonicalText,
            ocrCanonicalText: ocrLayer?.canonicalText,
          })
        : EMPTY_RELOCATED,
    [
      layersLoaded,
      nativeLayer?.canonicalText,
      notes,
      ocrLayer?.canonicalText,
      physicalPage,
    ],
  );

  const fallbackCanonicalLength = Math.max(
    nativeLayer?.canonicalText.length ?? 0,
    ocrLayer?.canonicalText.length ?? 0,
  );

  const marginTicks = useMemo(
    () =>
      buildMarginTrackTicks(
        relocatedNotes,
        stageHeight,
        fallbackCanonicalLength,
        0.03,
        measuredFractions,
      ),
    [fallbackCanonicalLength, measuredFractions, relocatedNotes, stageHeight],
  );

  const handleMeasuredHighlights = useCallback(
    (entries: readonly MeasuredNoteHighlight[]) => {
      measuredHighlightsRef.current = entries;
      setMeasuredFractions((prev) => {
        if (prev.size === entries.length) {
          let identical = true;
          for (const entry of entries) {
            const oldVal = prev.get(entry.noteId);
            if (
              oldVal === undefined ||
              Math.abs(oldVal - entry.verticalFraction) > 0.002
            ) {
              identical = false;
              break;
            }
          }
          if (identical) return prev;
        }
        const next = new Map<string, number>();
        for (const entry of entries) {
          next.set(entry.noteId, entry.verticalFraction);
        }
        return next;
      });
    },
    [],
  );

  const handleStageClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!onSelectNote || isRebinding) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
        return;
      }
      const stageEl = stageRef.current;
      if (!stageEl) return;
      const stageRect = stageEl.getBoundingClientRect();
      const x = event.clientX - stageRect.left;
      const y = event.clientY - stageRect.top;
      const pad = 3;

      for (const entry of measuredHighlightsRef.current) {
        const hit = entry.rects.some(
          (r) =>
            x >= r.left - pad &&
            x <= r.left + r.width + pad &&
            y >= r.top - pad &&
            y <= r.top + r.height + pad,
        );
        if (hit) {
          onSelectNote(entry.noteId);
          return;
        }
      }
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
          if (cancelled) {
            return;
          }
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
        if (cancelled || outcome.status === 'cancelled') {
          return;
        }
        if (outcome.status === 'done') {
          setRenderStatus({ key: renderKey, status: 'done', error: null });
        } else {
          setRenderStatus({
            key: renderKey,
            status: 'error',
            error: outcome.error,
          });
        }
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
  const showOcrLayer =
    isInWindow &&
    !nativeLayer?.hasNativeText &&
    Boolean(ocrLayer?.wordBoxes && ocrLayer.wordBoxes.length > 0);
  const renderRevision = `${renderStatus?.key ?? 'pending'}:${renderStatus?.status ?? 'pending'}`;

  return (
    <article
      data-physical-page={physicalPage}
      data-printed-page={printedPage}
      data-page-virtualized={isInWindow ? 'rendered' : 'placeholder'}
      className="mx-auto flex w-fit flex-col items-center"
    >
      <div className="relative flex items-stretch">
        {isInWindow ? (
          <div
            ref={stageRef}
            onClick={handleStageClick}
            className="qiandu-pdf-stage overflow-hidden rounded-[2px]"
            style={
              {
                width: `${stageWidth}px`,
                height: `${stageHeight}px`,
                '--total-scale-factor': String(totalScaleFactor),
              } as CSSProperties
            }
          >
            <canvas
              ref={canvasRef}
              className="qiandu-pdf-canvas-surface block"
            />
            <PdfPageNoteOverlay
              relocatedNotes={relocatedNotes}
              stageRef={stageRef}
              textLayerRef={textLayerRef}
              nativeLayer={nativeLayer}
              ocrLayer={ocrLayer}
              stageWidth={stageWidth}
              stageHeight={stageHeight}
              renderRevision={renderRevision}
              activeNoteId={activeNoteId}
              onSelectNote={onSelectNote}
              onMeasuredHighlights={handleMeasuredHighlights}
            />
            <div ref={textLayerRef} className="textLayer" />
            {showOcrLayer && ocrLayer?.wordBoxes && (
              <PdfPageOcrLayer
                wordBoxes={ocrLayer.wordBoxes}
                stageHeight={stageHeight}
              />
            )}

            {rendering && (
              <div className="pointer-events-none absolute inset-0 z-[4] flex items-center justify-center bg-[var(--qiandu-page)]/40">
                <Loader2
                  className="h-5 w-5 animate-spin text-[var(--qiandu-muted)]"
                  aria-hidden="true"
                />
              </div>
            )}

            {renderError && (
              <div
                role="alert"
                className="absolute inset-x-4 top-4 z-[4] rounded-lg border border-[var(--qiandu-warn-border)] bg-[var(--qiandu-warn-bg)] px-3 py-2 font-sans text-xs text-[var(--qiandu-warn-text)]"
              >
                第 {printedPage} 页渲染异常：{renderError}
              </div>
            )}
          </div>
        ) : (
          <div
            data-page-placeholder="true"
            style={{ width: `${stageWidth}px`, height: `${stageHeight}px` }}
            className="flex flex-col items-center justify-center rounded-[2px] border border-[var(--qiandu-border)]/70 bg-[var(--qiandu-surface)]/70 font-sans text-xs text-[var(--qiandu-muted)]"
          >
            <span>p. {printedPage}</span>
            <span className="mt-1 text-[11px] opacity-70">
              物理页 {physicalPage}（滚动进入视窗时按需渲染）
            </span>
          </div>
        )}

        {/* Right-margin dual thin tracks (inner: interactive annotation ticks; outer: P1 checkpoint brackets) */}
        <aside
          aria-label={`第 ${printedPage} 页页边双轨道`}
          className="ml-2 hidden shrink-0 items-stretch gap-2 sm:flex"
        >
          <div
            data-margin-track="inner"
            aria-label="页边笔记轨道"
            className="pointer-events-auto relative w-6 overflow-clip border-r border-dashed border-[var(--qiandu-border)]/50"
          >
            {marginTicks.map((tick) => {
              const firstNoteId = tick.noteIds[0]!;
              const isActive =
                activeNoteId !== null && tick.noteIds.includes(activeNoteId);
              return (
                <button
                  key={tick.noteIds.join(',')}
                  type="button"
                  data-margin-tick={firstNoteId}
                  data-margin-tick-count={tick.count}
                  title={
                    tick.count > 1
                      ? `此处有 ${tick.count} 条批注，点击查看`
                      : '点击查看此条批注'
                  }
                  aria-label={
                    tick.count > 1
                      ? `第 ${printedPage} 页此处有 ${tick.count} 条批注`
                      : `第 ${printedPage} 页批注标记`
                  }
                  onClick={() => onSelectNote?.(firstNoteId)}
                  style={{ top: `${tick.verticalFraction * 100}%` }}
                  className="group absolute left-0 flex -translate-y-1/2 items-center gap-0.5 py-1 focus-visible:outline-2"
                >
                  <span
                    className={`block h-5 w-[3px] rounded-full transition ${
                      isActive
                        ? 'bg-[var(--qiandu-accent)] scale-y-110'
                        : 'bg-[var(--qiandu-accent)]/65 group-hover:bg-[var(--qiandu-accent)]'
                    }`}
                  />
                  {tick.count > 1 && (
                    <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--qiandu-tint)] px-1 font-sans text-[10px] font-semibold text-[var(--qiandu-accent)] tabular-nums">
                      {tick.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <OuterClusterTrack
            page={physicalPage}
            stageRef={stageRef}
            nativeLayer={nativeLayer}
            ocrLayer={ocrLayer}
            revision={renderRevision}
          />
        </aside>
      </div>

      <div className="mt-2 font-serif text-[11px] tracking-wider text-[var(--qiandu-muted)] tabular-nums">
        — {printedPage} —
      </div>

      {endingChapter && onOpenChapterThought && (
        <ChapterEndActions
          capability={capability}
          endingChapter={endingChapter}
          bookId={bookId}
          onPostReading={onPostReading}
          onOpenChapterThought={onOpenChapterThought}
          onOpenReflectiveDialogue={onOpenReflectiveDialogue}
        />
      )}
    </article>
  );
}, arePdfPageCanvasPropsEqual);
