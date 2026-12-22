import { describe, expect, it } from 'vitest';
import {
  computePdfStageMetrics,
  createPdfCanvasRenderController,
} from './pdf-page-render-controller.ts';

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('PDF.js per-canvas render serialization, eviction, and stage metrics', () => {
  it('awaits cancelled in-flight renderTask settlement before starting the next page.render on the same canvas', async () => {
    const events: string[] = [];
    let concurrentRenders = 0;
    let maxConcurrentRenders = 0;
    const renderDeferreds: Deferred<void>[] = [];
    let cancelCount = 0;
    let cleanupCount = 0;

    const fakePage = {
      getViewport({ scale }: { readonly scale: number }) {
        return { width: 600 * scale, height: 800 * scale, scale };
      },
      render() {
        const idx = renderDeferreds.length + 1;
        const d = createDeferred<void>();
        renderDeferreds.push(d);
        concurrentRenders += 1;
        maxConcurrentRenders = Math.max(
          maxConcurrentRenders,
          concurrentRenders,
        );
        events.push(`render_start_${idx}`);
        const settledPromise = d.promise.finally(() => {
          concurrentRenders -= 1;
          events.push(`render_settled_${idx}`);
        });
        return {
          promise: settledPromise,
          cancel() {
            cancelCount += 1;
            events.push(`render_cancel_${idx}`);
          },
        };
      },
      streamTextContent() {
        return new ReadableStream();
      },
      cleanup() {
        cleanupCount += 1;
        events.push('page_cleanup');
        return true;
      },
    };

    const fakeDoc = {
      getPage: async () => fakePage,
    };

    const fakeCanvas = {
      width: 0,
      height: 0,
      style: { width: '', height: '' },
    };

    const controller = createPdfCanvasRenderController();

    // Start render #1 at targetWidth = 600
    const r1 = controller.render({
      pdfDocument: fakeDoc as never,
      physicalPage: 1,
      targetWidth: 600,
      canvas: fakeCanvas as never,
      textLayerDiv: null,
      dpr: 1,
    });

    // Let getPage() resolve and start render #1.
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual(['render_start_1']);

    // Immediately trigger rapid zoom to targetWidth = 900 BEFORE render #1 settles!
    const r2 = controller.render({
      pdfDocument: fakeDoc as never,
      physicalPage: 1,
      targetWidth: 900,
      canvas: fakeCanvas as never,
      textLayerDiv: null,
      dpr: 1,
    });

    await new Promise((r) => setTimeout(r, 0));
    // Render #1 must have been cancelled, and render #2 MUST NOT have started yet!
    expect(cancelCount).toBe(1);
    expect(events).toEqual(['render_start_1', 'render_cancel_1']);
    expect(maxConcurrentRenders).toBe(1);

    // Reject render #1 with RenderingCancelledException (PDF.js cancellation behavior)
    renderDeferreds[0]!.reject(
      Object.assign(new Error('Rendering cancelled'), {
        name: 'RenderingCancelledException',
      }),
    );

    // Let render #2 start after render #1 settles
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual([
      'render_start_1',
      'render_cancel_1',
      'render_settled_1',
      'render_start_2',
    ]);
    expect(maxConcurrentRenders).toBe(1);

    // Resolve render #2 cleanly
    renderDeferreds[1]!.resolve();
    await Promise.all([r1, r2]);
    expect(cleanupCount).toBe(0);
    expect(fakeCanvas.width).toBe(900);
    expect(fakeCanvas.height).toBe(1200);

    // Evicting page (leaving ±4 window or unmount) must call page.cleanup() and clear canvas pixels!
    await controller.evict({
      canvas: fakeCanvas as never,
      textLayerDiv: null,
    });
    expect(cleanupCount).toBe(1);
    expect(fakeCanvas.width).toBe(0);
    expect(fakeCanvas.height).toBe(0);
  });

  it('waits for an active render to settle before calling page.cleanup() during eviction', async () => {
    const events: string[] = [];
    const d = createDeferred<void>();

    const fakePage = {
      getViewport({ scale }: { readonly scale: number }) {
        return { width: 500 * scale, height: 700 * scale, scale };
      },
      render() {
        events.push('render_start');
        return {
          promise: d.promise.finally(() => {
            events.push('render_settled');
          }),
          cancel() {
            events.push('render_cancel');
          },
        };
      },
      streamTextContent() {
        return new ReadableStream();
      },
      cleanup() {
        events.push('page_cleanup');
        return true;
      },
    };

    const fakeCanvas = {
      width: 0,
      height: 0,
      style: { width: '', height: '' },
    };

    const controller = createPdfCanvasRenderController();
    const renderPromise = controller.render({
      pdfDocument: { getPage: async () => fakePage } as never,
      physicalPage: 3,
      targetWidth: 500,
      canvas: fakeCanvas as never,
      textLayerDiv: null,
      dpr: 1,
    });

    await new Promise((r) => setTimeout(r, 0));

    const evictPromise = controller.evict({
      canvas: fakeCanvas as never,
      textLayerDiv: null,
    });

    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual(['render_start', 'render_cancel']);

    d.reject(
      Object.assign(new Error('Cancelled'), {
        name: 'RenderingCancelledException',
      }),
    );

    await Promise.all([renderPromise, evictPromise]);
    expect(events).toEqual([
      'render_start',
      'render_cancel',
      'render_settled',
      'page_cleanup',
    ]);
    expect(fakeCanvas.width).toBe(0);
    expect(fakeCanvas.height).toBe(0);
  });

  it('derives stage width and height directly from aspect ratio x current targetWidth without stale pre-zoom dimensions', () => {
    // At 100% zoom (targetWidth = 600), measured unscaled page is 400x600 (aspectRatio 1.5)
    const at100 = computePdfStageMetrics({
      targetWidth: 600,
      fallbackAspectRatio: 1.414,
      measuredUnscaledSize: { width: 400, height: 600 },
    });
    expect(at100).toEqual({
      stageWidth: 600,
      stageHeight: 900,
      totalScaleFactor: 1.5,
    });

    // Immediately upon zoom to 150% (targetWidth = 900), stageHeight updates synchronously!
    const at150 = computePdfStageMetrics({
      targetWidth: 900,
      fallbackAspectRatio: 1.414,
      measuredUnscaledSize: { width: 400, height: 600 },
    });
    expect(at150).toEqual({
      stageWidth: 900,
      stageHeight: 1350,
      totalScaleFactor: 2.25,
    });

    // Before first measurement (or after doc change), uses safe fallbackAspectRatio cleanly
    const fallback = computePdfStageMetrics({
      targetWidth: 800,
      fallbackAspectRatio: 1.25,
      measuredUnscaledSize: null,
    });
    expect(fallback).toEqual({
      stageWidth: 800,
      stageHeight: 1000,
      totalScaleFactor: 1,
    });
  });
});
