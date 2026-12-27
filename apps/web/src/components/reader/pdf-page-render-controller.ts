interface UnscaledPageSize {
  readonly width: number;
  readonly height: number;
}

interface PdfStageMetrics {
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly totalScaleFactor: number;
}

export function computePdfStageMetrics(input: {
  readonly targetWidth: number;
  readonly fallbackAspectRatio: number;
  readonly measuredUnscaledSize: UnscaledPageSize | null;
}): PdfStageMetrics {
  const safeTargetWidth = Math.max(1, Math.round(input.targetWidth));
  const safeFallbackRatio =
    Number.isFinite(input.fallbackAspectRatio) &&
    input.fallbackAspectRatio > 0.2 &&
    input.fallbackAspectRatio < 5
      ? input.fallbackAspectRatio
      : 1.414;

  if (
    input.measuredUnscaledSize &&
    Number.isFinite(input.measuredUnscaledSize.width) &&
    input.measuredUnscaledSize.width > 0 &&
    Number.isFinite(input.measuredUnscaledSize.height) &&
    input.measuredUnscaledSize.height > 0
  ) {
    const ratio =
      input.measuredUnscaledSize.height / input.measuredUnscaledSize.width;
    return {
      stageWidth: safeTargetWidth,
      stageHeight: Math.max(1, Math.round(safeTargetWidth * ratio)),
      totalScaleFactor: safeTargetWidth / input.measuredUnscaledSize.width,
    };
  }

  return {
    stageWidth: safeTargetWidth,
    stageHeight: Math.max(1, Math.round(safeTargetWidth * safeFallbackRatio)),
    totalScaleFactor: 1,
  };
}

interface PdfViewportLike {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  convertToViewportPoint?: (x: number, y: number) => readonly number[];
}

interface PdfRenderTaskLike {
  readonly promise: Promise<unknown>;
  cancel(): void;
}

interface PdfTextLayerLike {
  render(): Promise<unknown>;
  cancel(): void;
}

interface PdfPageLike<TViewport extends PdfViewportLike = PdfViewportLike> {
  getViewport(params: { readonly scale: number }): TViewport;
  render(params: {
    readonly canvas: HTMLCanvasElement;
    readonly viewport: TViewport;
    readonly transform?: number[];
  }): PdfRenderTaskLike;
  streamTextContent(): ReadableStream<unknown>;
  getTextContent?: () => Promise<{ readonly items: readonly unknown[] }>;
  cleanup(resetStats?: boolean): boolean | void;
}

interface PdfDocumentLike<TViewport extends PdfViewportLike = PdfViewportLike> {
  getPage(pageNumber: number): Promise<PdfPageLike<TViewport>>;
}

interface PdfRenderCanvasRequest<
  TViewport extends PdfViewportLike = PdfViewportLike,
> {
  readonly pdfDocument: PdfDocumentLike<TViewport>;
  readonly physicalPage: number;
  readonly targetWidth: number;
  readonly canvas: HTMLCanvasElement | null;
  readonly textLayerDiv: HTMLDivElement | null;
  readonly dpr?: number;
  readonly onMeasured?: (info: {
    readonly width: number;
    readonly height: number;
    readonly aspectRatio: number;
  }) => void;
  readonly onCheckCropOverflow?: (info: {
    readonly page: PdfPageLike<TViewport>;
    readonly unscaledViewport: TViewport;
  }) => void;
  readonly createTextLayer?: (params: {
    readonly page: PdfPageLike<TViewport>;
    readonly container: HTMLDivElement;
    readonly viewport: TViewport;
  }) => PdfTextLayerLike;
}

type PdfRenderOutcome =
  | { readonly status: 'done' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'error'; readonly error: string };

function isCancellationError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('name' in error)) {
    return false;
  }
  const name = String((error as { readonly name: unknown }).name);
  return name === 'RenderingCancelledException' || name === 'AbortException';
}

export function createPdfCanvasRenderController() {
  let generation = 0;
  let evicted = false;
  let activeRenderTask: PdfRenderTaskLike | null = null;
  let activeRenderSettled: Promise<void> = Promise.resolve();
  let activeTextLayer: PdfTextLayerLike | null = null;
  let loadedPage: {
    readonly doc: unknown;
    readonly physicalPage: number;
    readonly page: { cleanup(resetStats?: boolean): boolean | void };
  } | null = null;
  let lastCanvas: HTMLCanvasElement | null = null;
  let lastTextLayerDiv: HTMLDivElement | null = null;

  function cancelActiveSync(): void {
    if (activeRenderTask) {
      try {
        activeRenderTask.cancel();
      } catch {
        // Ignore cancellation errors on already-settled tasks.
      }
    }
    if (activeTextLayer) {
      try {
        activeTextLayer.cancel();
      } catch {
        // Ignore cancellation errors on text layer.
      }
      activeTextLayer = null;
    }
  }

  async function cancelAndAwaitActiveRender(): Promise<void> {
    const hasPendingTask = activeRenderTask !== null;
    cancelActiveSync();
    if (hasPendingTask) {
      await activeRenderSettled;
    }
  }

  function cleanupLoadedPage(): void {
    if (!loadedPage) {
      return;
    }
    const pageToClean = loadedPage.page;
    loadedPage = null;
    try {
      pageToClean.cleanup();
    } catch {
      // Ignore cleanup errors if document was already destroyed.
    }
  }

  return {
    cancelActive(): void {
      generation += 1;
      cancelActiveSync();
    },

    async render<TViewport extends PdfViewportLike>(
      req: PdfRenderCanvasRequest<TViewport>,
    ): Promise<PdfRenderOutcome> {
      evicted = false;
      const myGen = ++generation;
      if (req.canvas) {
        lastCanvas = req.canvas;
      }
      if (req.textLayerDiv) {
        lastTextLayerDiv = req.textLayerDiv;
      }

      try {
        await cancelAndAwaitActiveRender();
        if (myGen !== generation) {
          return { status: 'cancelled' };
        }

        let page: PdfPageLike<TViewport>;
        if (
          loadedPage &&
          loadedPage.doc === req.pdfDocument &&
          loadedPage.physicalPage === req.physicalPage
        ) {
          page = loadedPage.page as PdfPageLike<TViewport>;
        } else {
          cleanupLoadedPage();
          const fetchedPage = await req.pdfDocument.getPage(req.physicalPage);
          if (myGen !== generation) {
            if (evicted) {
              try {
                fetchedPage.cleanup();
              } catch {
                // Ignore cleanup failure.
              }
            }
            return { status: 'cancelled' };
          }
          loadedPage = {
            doc: req.pdfDocument,
            physicalPage: req.physicalPage,
            page: fetchedPage,
          };
          page = fetchedPage;
        }

        const unscaledViewport = page.getViewport({ scale: 1 });
        const unscaledWidth = Math.max(1, unscaledViewport.width);
        const unscaledHeight = Math.max(1, unscaledViewport.height);
        const measuredRatio = unscaledHeight / unscaledWidth;

        req.onMeasured?.({
          width: unscaledWidth,
          height: unscaledHeight,
          aspectRatio: measuredRatio,
        });

        const metrics = computePdfStageMetrics({
          targetWidth: req.targetWidth,
          fallbackAspectRatio: measuredRatio,
          measuredUnscaledSize: {
            width: unscaledWidth,
            height: unscaledHeight,
          },
        });
        const viewport = page.getViewport({ scale: metrics.totalScaleFactor });

        if (req.canvas && myGen === generation) {
          // Ensure no previous render task is still attached to this canvas.
          await cancelAndAwaitActiveRender();
          if (myGen !== generation) {
            return { status: 'cancelled' };
          }

          const dpr =
            req.dpr ??
            (typeof window !== 'undefined'
              ? Math.min(window.devicePixelRatio || 1, 2)
              : 1);
          req.canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
          req.canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
          req.canvas.style.width = `${metrics.stageWidth}px`;
          req.canvas.style.height = `${metrics.stageHeight}px`;

          const task = page.render({
            canvas: req.canvas,
            viewport,
            transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
          });
          activeRenderTask = task;
          activeRenderSettled = Promise.resolve(task.promise).then(
            () => undefined,
            () => undefined,
          );
          try {
            await task.promise;
          } finally {
            if (activeRenderTask === task) {
              activeRenderTask = null;
            }
          }
        }

        if (req.textLayerDiv && req.createTextLayer && myGen === generation) {
          req.textLayerDiv.replaceChildren();
          const textLayer = req.createTextLayer({
            page,
            container: req.textLayerDiv,
            viewport,
          });
          activeTextLayer = textLayer;
          try {
            await textLayer.render();
          } finally {
            if (activeTextLayer === textLayer) {
              activeTextLayer = null;
            }
          }
        }

        if (myGen !== generation) {
          return { status: 'cancelled' };
        }
        req.onCheckCropOverflow?.({ page, unscaledViewport });
        return { status: 'done' };
      } catch (error) {
        if (myGen !== generation || isCancellationError(error)) {
          return { status: 'cancelled' };
        }
        return {
          status: 'error',
          error: error instanceof Error ? error.message : '页面渲染失败',
        };
      }
    },

    async evict(targets?: {
      readonly canvas?: HTMLCanvasElement | null;
      readonly textLayerDiv?: HTMLDivElement | null;
    }): Promise<void> {
      evicted = true;
      const myGen = ++generation;
      await cancelAndAwaitActiveRender();
      if (myGen !== generation) {
        return;
      }
      cleanupLoadedPage();
      const targetCanvas = targets?.canvas ?? lastCanvas;
      const targetTextLayer = targets?.textLayerDiv ?? lastTextLayerDiv;
      if (targetCanvas) {
        targetCanvas.width = 0;
        targetCanvas.height = 0;
      }
      if (targetTextLayer) {
        targetTextLayer.replaceChildren();
      }
      lastCanvas = null;
      lastTextLayerDiv = null;
    },
  };
}
