import { memo, useMemo, useEffect, useState } from 'react';
import { prepClient } from '../../lib/prep-client.ts';
import type {
  BookChapterSummary,
  BookCropMargins,
  FeatureCapability,
  NoteRecord,
  ReadingMode,
  ReflectiveDialogueContext,
} from '@qiandu/shared';
import { computeVirtualWindow } from '../../lib/reader-math.ts';
import { DEFAULT_READER_ZOOM } from '../../lib/reading-position.ts';
import { computeAutoBasePageWidth } from './reader-page-width.ts';
import { PdfPageCanvas } from './PdfPageCanvas.tsx';
import type { useReaderDocument } from './useReaderDocument.ts';
const EMPTY_PAGE_NOTES: readonly NoteRecord[] = [];
export const ReaderPdfPages = memo(function ReaderPdfPages({
  capability,
  chapters,
  currentPage,
  totalPages,
  containerWidth,
  viewportWidth,
  pdfDocument,
  nativeLayerByPhysical,
  ocrLayerByPhysical,
  measuredRatios,
  getPrintedPageLabel,
  zoom,
  layersLoaded,
  notesByPhysicalPage,
  activeNoteId,
  rebindingNoteId,
  handleMeasuredAspectRatio,
  handleSelectNoteFromPage,
  handleCreateChapterThought,
  onOpenReflectiveDialogue,
  bookId,
  readingMode,
  postReading,
  cropMargins,
  regionTool,
  cropEnabled,
}: Pick<
  ReturnType<typeof useReaderDocument>,
  | 'chapters'
  | 'totalPages'
  | 'pdfDocument'
  | 'nativeLayerByPhysical'
  | 'ocrLayerByPhysical'
  | 'layersLoaded'
> & {
  capability?: FeatureCapability;
  currentPage: number;
  containerWidth: number;
  viewportWidth: number;
  measuredRatios: Readonly<Record<number, number>>;
  getPrintedPageLabel: (page: number) => string;
  zoom: number;
  notesByPhysicalPage: ReadonlyMap<number, readonly NoteRecord[]>;
  activeNoteId: string | null;
  rebindingNoteId: string | null;
  handleMeasuredAspectRatio: (page: number, ratio: number) => void;
  handleSelectNoteFromPage: (id: string) => void;
  handleCreateChapterThought: (id: string) => void;
  bookId: string;
  readingMode: ReadingMode;
  onOpenReflectiveDialogue?: (context: ReflectiveDialogueContext) => void;
  postReading?: { bookId: string; open: (chapterId: string) => void };
  cropMargins?: BookCropMargins | null;
  regionTool?: import('./usePdfRegionTool.ts').RegionTool;
  cropEnabled?: boolean;
}) {
  const [prepared, setPrepared] = useState<ReadonlySet<string>>(new Set());
  const prepBookId = postReading?.bookId;
  useEffect(() => {
    if (!prepBookId) return;
    const controller = new AbortController();
    void prepClient
      .getBookPrep(prepBookId, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted)
          setPrepared(
            new Set(
              result.chapters
                .filter((chapter) =>
                  ['ready', 'partial_available'].includes(
                    chapter.chapterPrepState.status,
                  ),
                )
                .map((chapter) => chapter.chapterId),
            ),
          );
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [prepBookId]);
  const endingChapterByPhysical = useMemo(() => {
    const map = new Map<number, BookChapterSummary>();
    for (const ch of chapters) {
      if (ch.endPhysicalPage >= 1 && !map.has(ch.endPhysicalPage)) {
        map.set(ch.endPhysicalPage, ch);
      }
    }
    return map;
  }, [chapters]);

  const virtualWindow = useMemo(
    () => computeVirtualWindow(currentPage, totalPages, 4),
    [currentPage, totalPages],
  );
  const virtualSet = useMemo(
    () => new Set(virtualWindow.pages),
    [virtualWindow.pages],
  );

  // Fit the default 100% page cleanly inside the remaining pane. The reserve
  // follows viewport breakpoints because the margin tracks and padding render
  // by viewport media queries even when a docked sidebar narrows the container.
  const autoBasePageWidth = computeAutoBasePageWidth(
    containerWidth,
    viewportWidth,
  );
  const [manualBaseWidth, setManualBaseWidth] = useState<number | null>(() =>
    zoom === DEFAULT_READER_ZOOM ? null : autoBasePageWidth,
  );
  const [trackedZoom, setTrackedZoom] = useState(zoom);
  if (zoom !== trackedZoom) {
    setTrackedZoom(zoom);
    if (zoom === DEFAULT_READER_ZOOM) {
      setManualBaseWidth(null);
    } else if (manualBaseWidth === null) {
      setManualBaseWidth(autoBasePageWidth);
    }
  }
  // Manual zoom keeps the reader's chosen pixel scale even when the sidebar
  // narrows the remaining canvas; only 100% auto-fit follows container width.
  const basePageWidth =
    zoom === DEFAULT_READER_ZOOM
      ? autoBasePageWidth
      : (manualBaseWidth ?? autoBasePageWidth);
  const allPhysicalPages = useMemo(
    () => Array.from({ length: totalPages }, (_, index) => index + 1),
    [totalPages],
  );
  return (
    <main
      aria-label="PDF 阅读画布"
      className="flex min-w-full w-max flex-col gap-7 px-3 pt-16 pb-36 sm:px-6"
    >
      {pdfDocument &&
        allPhysicalPages.map((physicalPage) => {
          const nativeLayer = nativeLayerByPhysical.get(physicalPage);
          const ocrLayer = ocrLayerByPhysical.get(physicalPage);
          const metaRatio =
            nativeLayer?.width && nativeLayer?.height
              ? nativeLayer.height / Math.max(1, nativeLayer.width)
              : 1.414;
          const ratio = measuredRatios[physicalPage] ?? metaRatio;
          return (
            <PdfPageCanvas
              capability={readingMode === 'reflective' ? capability : undefined}
              key={physicalPage}
              pdfDocument={pdfDocument}
              physicalPage={physicalPage}
              printedPage={getPrintedPageLabel(physicalPage)}
              isInWindow={virtualSet.has(physicalPage)}
              zoom={zoom}
              basePageWidth={basePageWidth}
              aspectRatio={ratio}
              nativeLayer={nativeLayer}
              ocrLayer={ocrLayer}
              layersLoaded={layersLoaded}
              notes={notesByPhysicalPage.get(physicalPage) ?? EMPTY_PAGE_NOTES}
              activeNoteId={activeNoteId}
              isRebinding={rebindingNoteId !== null}
              endingChapter={endingChapterByPhysical.get(physicalPage) ?? null}
              bookId={bookId}
              onOpenReflectiveDialogue={
                readingMode === 'reflective'
                  ? onOpenReflectiveDialogue
                  : undefined
              }
              onPostReading={
                prepared.has(
                  endingChapterByPhysical.get(physicalPage)?.id ?? '',
                )
                  ? postReading?.open
                  : undefined
              }
              onMeasuredAspectRatio={handleMeasuredAspectRatio}
              onSelectNote={handleSelectNoteFromPage}
              onOpenChapterThought={handleCreateChapterThought}
              cropMargins={cropMargins}
              regionTool={regionTool}
              cropEnabled={cropEnabled}
            />
          );
        })}
    </main>
  );
});
