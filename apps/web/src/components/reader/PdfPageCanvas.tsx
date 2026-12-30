import { PdfRegionSelectorOverlay } from './PdfRegionSelectorOverlay.tsx';
import type { RegionTool } from './usePdfRegionTool.ts';
import { Loader2 } from 'lucide-react';
import { memo, type CSSProperties } from 'react';
import type {
  BookChapterSummary,
  BookCropMargins,
  BookPageLayer,
  FeatureCapability,
  NoteRecord,
  ReflectiveDialogueContext,
} from '@qiandu/shared';
import { ChapterEndActions } from './ChapterEndActions.tsx';
import { PdfPageMarginTracks } from './PdfPageMarginTracks.tsx';
import { PdfPageNoteOverlay } from './PdfPageNoteOverlay.tsx';
import { PdfPageOcrLayer } from './PdfPageOcrLayer.tsx';
import type { PDFDocumentProxy } from './pdfjs-runtime.ts';
import { arePageNoteListsEqual } from './reader-note-relocation.ts';
import { usePdfPageCanvasController } from './usePdfPageCanvasController.ts';

export interface PdfPageCanvasProps {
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
  readonly cropMargins?: BookCropMargins | null;
  readonly regionTool?: RegionTool;
  readonly cropEnabled?: boolean;
}

export function arePdfPageCanvasPropsEqual(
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
    prev.cropMargins === next.cropMargins &&
    prev.regionTool === next.regionTool &&
    prev.cropEnabled === next.cropEnabled &&
    arePageNoteListsEqual(prev.notes, next.notes)
  );
}

export const PdfPageCanvas = memo(function PdfPageCanvas(
  props: PdfPageCanvasProps,
) {
  const {
    physicalPage,
    printedPage,
    isInWindow,
    nativeLayer,
    ocrLayer,
    activeNoteId = null,
    endingChapter = null,
    onSelectNote,
    onOpenChapterThought,
  } = props;
  const view = usePdfPageCanvasController(props);
  const {
    stageRef,
    canvasRef,
    textLayerRef,
    stageWidth,
    stageHeight,
    totalScaleFactor,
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
  } = view;
  const showOcrLayer =
    isInWindow &&
    !nativeLayer?.hasNativeText &&
    Boolean(ocrLayer?.wordBoxes && ocrLayer.wordBoxes.length > 0);

  const stageEl = (
    <div
      ref={stageRef}
      onClick={handleStageClick}
      className="qiandu-pdf-stage overflow-hidden rounded-[2px]"
      style={
        {
          width: `${stageWidth}px`,
          height: `${stageHeight}px`,
          ...(isCropped
            ? {
                marginLeft: `${-cropOffsetLeft}px`,
                marginTop: `${-cropOffsetTop}px`,
              }
            : {}),
          '--total-scale-factor': String(totalScaleFactor),
        } as CSSProperties
      }
    >
      <canvas ref={canvasRef} className="qiandu-pdf-canvas-surface block" />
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
      <PdfRegionSelectorOverlay page={props} view={view} />
      {isCropExempted && (
        <span
          data-crop-exempted-badge="true"
          className="pointer-events-none absolute top-2 right-2 z-[4] rounded-full border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)]/90 px-2 py-0.5 font-sans text-[10px] text-[var(--qiandu-muted)] shadow-sm"
        >
          本页宽幅已自动保留全页
        </span>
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
  );

  return (
    <article
      data-physical-page={physicalPage}
      data-printed-page={printedPage}
      data-page-virtualized={isInWindow ? 'rendered' : 'placeholder'}
      className="mx-auto flex w-fit flex-col items-center"
    >
      <div className="relative flex items-stretch">
        {isInWindow ? (
          isCropped ? (
            <div
              data-crop-viewport="true"
              style={{ width: `${clipWidth}px`, height: `${clipHeight}px` }}
              className="relative overflow-hidden rounded-[2px] shadow-sm"
            >
              {stageEl}
            </div>
          ) : (
            stageEl
          )
        ) : (
          <div
            data-page-placeholder="true"
            style={{ width: `${clipWidth}px`, height: `${clipHeight}px` }}
            className="flex flex-col items-center justify-center rounded-[2px] border border-[var(--qiandu-border)]/70 bg-[var(--qiandu-surface)]/70 font-sans text-xs text-[var(--qiandu-muted)]"
          >
            <span>p. {printedPage}</span>
            <span className="mt-1 text-[11px] opacity-70">
              物理页 {physicalPage}（滚动进入视窗时按需渲染）
            </span>
          </div>
        )}

        <PdfPageMarginTracks
          key={isInWindow ? (isCropped ? 'crop' : 'full') : 'placeholder'}
          printedPage={printedPage}
          marginTicks={marginTicks}
          activeNoteId={activeNoteId}
          onSelectNote={onSelectNote}
          page={physicalPage}
          stageRef={stageRef}
          nativeLayer={nativeLayer}
          ocrLayer={ocrLayer}
          revision={renderRevision}
        />
      </div>

      <div className="mt-2 font-serif text-[11px] tracking-wider text-[var(--qiandu-muted)] tabular-nums">
        — {printedPage} —
      </div>

      {endingChapter && onOpenChapterThought && (
        <ChapterEndActions
          capability={props.capability}
          endingChapter={endingChapter}
          bookId={props.bookId}
          onPostReading={props.onPostReading}
          onOpenChapterThought={onOpenChapterThought}
          onOpenReflectiveDialogue={props.onOpenReflectiveDialogue}
        />
      )}
    </article>
  );
}, arePdfPageCanvasPropsEqual);
