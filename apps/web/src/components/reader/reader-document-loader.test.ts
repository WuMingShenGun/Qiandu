import { describe, expect, it } from 'vitest';
import type {
  BookChapterSummary,
  BookDetailResponse,
  BookPageLayer,
} from '@qiandu/shared';
import { ApiClientError } from '../../lib/auth-client.ts';
import type { CachedBookMetadata } from '../../lib/offline-cache.ts';
import { loadReaderDocument } from './reader-document-loader.ts';

function sampleDetail(): BookDetailResponse {
  return {
    book: {
      id: 'book_1',
      fileHash: 'sha256_deep_work',
      title: 'Deep Work',
      originalFilename: 'deep-work.pdf',
      fileSizeBytes: 2048,
      originalPdfPath: 'books/book_1.pdf',
      fileFormat: 'pdf',
      preferredRenderMode: 'auto',
      pageCount: 200,
      pageOffset: null,
      cropMargins: null,
      readingMode: 'cognitive',
      prepStrategy: 'progressive',
      cognitiveArchetype: 'general',
      archetypeConfirmed: false,
      subGenre: 'undecided',
      readingGoal: null,
      allowOutboundContent: false,
      importStatus: 'readable',
      deletedAt: null,
      purgeAfter: null,
      createdAt: '2026-12-13T10:00:00.000Z',
      updatedAt: '2026-12-13T20:00:00.000Z',
    },
    chapters: [],
    latestJob: null,
    chapterMaintenance: {
      hasActiveJob: false,
      hasExistingPrep: false,
      hasRealLearningHistory: false,
      chapters: [],
    },
  };
}

describe('reader-document-loader parallel open, cleanup, and HTTP error isolation', () => {
  it('opens PDF in parallel with getBookPages and getBookChapters without blocking initial ready state on full-book pages JSON, and only calls loadingTask.destroy() on cleanup', async () => {
    const events: string[] = [];
    let resolvePages!: (val: {
      readonly bookId: string;
      readonly layerType: 'native';
      readonly pages: readonly BookPageLayer[];
    }) => void;
    let resolveChapters!: (val: {
      readonly bookId: string;
      readonly chapters: readonly BookChapterSummary[];
    }) => void;
    let docCleanupCalls = 0;
    let taskDestroyCalls = 0;

    const fakeDoc = {
      numPages: 200,
      cleanup: async () => {
        docCleanupCalls += 1;
      },
    };

    const controller = new AbortController();
    let readyTriggered = false;
    let receivedPagesCount = 0;

    const handle = loadReaderDocument({
      bookId: 'book_1',
      isOffline: false,
      signal: controller.signal,
      deps: {
        getBookDetail: async () => {
          events.push('detail_start');
          return sampleDetail();
        },
        getBookPages: (_id, layer) => {
          if (layer === 'ocr') {
            return Promise.resolve({
              bookId: 'book_1',
              layerType: 'ocr',
              pages: [],
            });
          }
          events.push('pages_start');
          return new Promise((resolve) => {
            resolvePages = resolve;
          });
        },
        getBookChapters: () => {
          events.push('chapters_start');
          return new Promise((resolve) => {
            resolveChapters = resolve;
          });
        },
        openPdfDocument: () => {
          events.push('pdf_open_start');
          return {
            promise: Promise.resolve(fakeDoc as never),
            destroy: async () => {
              taskDestroyCalls += 1;
            },
          };
        },
        getCachedBook: async () => null,
        listVisitedPages: async () => [],
        getCachedNotes: async () => [],
        cacheBook: async () => undefined,
        isOnline: () => true,
      },
      callbacks: {
        onOnlineReady: () => {
          readyTriggered = true;
          events.push('online_ready');
        },
        onPagesLoaded: (pages) => {
          receivedPagesCount = pages.length;
          events.push('pages_loaded');
        },
        onChaptersLoaded: () => {
          events.push('chapters_loaded');
        },
        onNotesLoaded: () => undefined,
        onOfflineFallback: () => {
          throw new Error('Should not enter offline mode');
        },
        onAuthRequired: () => undefined,
        onError: (msg) => {
          throw new Error(`Unexpected error: ${msg}`);
        },
      },
    });

    await handle.done;

    // PDF open started BEFORE pages JSON finished, AND reader became ready while pages JSON was still pending!
    expect(events).toContain('pdf_open_start');
    expect(events).toContain('pages_start');
    expect(events).toContain('chapters_start');
    expect(readyTriggered).toBe(true);
    expect(receivedPagesCount).toBe(0);

    // Pages JSON resolves later and populates pagesMeta asynchronously.
    resolvePages({
      bookId: 'book_1',
      layerType: 'native',
      pages: [
        {
          bookId: 'book_1',
          physicalPage: 1,
          printedPage: '1',
          layerType: 'native',
          hasNativeText: true,
          charCount: 5,
          width: 600,
          height: 800,
          canonicalText: 'Hello',
          paragraphs: [],
          extractedAt: '2026-12-13T20:00:00.000Z',
        },
      ],
    });
    resolveChapters({ bookId: 'book_1', chapters: [] });
    await new Promise((r) => setTimeout(r, 0));
    expect(receivedPagesCount).toBe(1);

    // Cleanup calls ONLY loadingTask.destroy(), NEVER activeDoc.cleanup().
    handle.dispose();
    expect(taskDestroyCalls).toBe(1);
    expect(docCleanupCalls).toBe(0);
  });

  it('does NOT hijack HTTP 401/404/500 into offline mode even when book is cached, and triggers onAuthRequired on 401', async () => {
    const cachedBook: CachedBookMetadata = {
      id: 'book_1',
      title: 'Cached Book',
      readingMode: 'cognitive',
      pageCount: 100,
      allowOutboundContent: false,
      updatedAt: '2026-12-13T19:00:00.000Z',
    };

    for (const status of [401, 404, 500] as const) {
      let offlineFallbackCalled = false;
      let offlineDetectedCalled = false;
      let authRequiredCalled = false;
      let errorMsg: string | null = null;
      let taskDestroyCalls = 0;

      const handle = loadReaderDocument({
        bookId: 'book_1',
        isOffline: false,
        signal: new AbortController().signal,
        deps: {
          getBookDetail: async () => {
            throw new ApiClientError({
              status,
              message: `HTTP ${status} failure`,
            });
          },
          getBookPages: async () => ({
            bookId: 'book_1',
            layerType: 'native',
            pages: [],
          }),
          getBookChapters: async () => ({ bookId: 'book_1', chapters: [] }),
          openPdfDocument: () => ({
            promise: new Promise<{ readonly numPages: number }>(
              () => undefined,
            ),
            destroy: async () => {
              taskDestroyCalls += 1;
            },
          }),
          getCachedBook: async () => cachedBook,
          listVisitedPages: async () => [],
          getCachedNotes: async () => [],
          cacheBook: async () => undefined,
          isOnline: () => true,
        },
        callbacks: {
          onOnlineReady: () => undefined,
          onPagesLoaded: () => undefined,
          onChaptersLoaded: () => undefined,
          onNotesLoaded: () => undefined,
          onOfflineDetected: () => {
            offlineDetectedCalled = true;
          },
          onOfflineFallback: () => {
            offlineFallbackCalled = true;
          },
          onAuthRequired: () => {
            authRequiredCalled = true;
          },
          onError: (msg) => {
            errorMsg = msg;
          },
        },
      });

      await handle.done;

      expect(offlineFallbackCalled).toBe(false);
      expect(offlineDetectedCalled).toBe(false);
      expect(taskDestroyCalls).toBe(0);
      if (status === 401) {
        expect(authRequiredCalled).toBe(true);
      } else {
        expect(authRequiredCalled).toBe(false);
        expect(errorMsg).toBe(
          status === 500
            ? '服务暂时不可用，请稍后重试'
            : '请求失败，请稍后重试',
        );
      }
    }
  });

  it('falls back to offline read-only cache on genuine network TypeError', async () => {
    const cachedBook: CachedBookMetadata = {
      id: 'book_1',
      title: 'Offline Cached Book',
      readingMode: 'reflective',
      pageCount: 50,
      allowOutboundContent: false,
      updatedAt: '2026-12-13T19:00:00.000Z',
    };
    let offlineDetected = false;
    let fallbackBookTitle: string | null = null;

    const handle = loadReaderDocument({
      bookId: 'book_1',
      isOffline: false,
      signal: new AbortController().signal,
      deps: {
        getBookDetail: async () => {
          throw new TypeError('Failed to fetch');
        },
        getBookPages: async () => {
          throw new TypeError('Failed to fetch');
        },
        getBookChapters: async () => {
          throw new TypeError('Failed to fetch');
        },
        openPdfDocument: () => ({
          promise: Promise.reject(new TypeError('Failed to fetch')),
          destroy: async () => undefined,
        }),
        getCachedBook: async () => cachedBook,
        listVisitedPages: async () => [],
        getCachedNotes: async () => [],
        cacheBook: async () => undefined,
        isOnline: () => true,
      },
      callbacks: {
        onOnlineReady: () => undefined,
        onPagesLoaded: () => undefined,
        onChaptersLoaded: () => undefined,
        onNotesLoaded: () => undefined,
        onOfflineDetected: () => {
          offlineDetected = true;
        },
        onOfflineFallback: (data) => {
          fallbackBookTitle = data.cachedBook?.title ?? null;
        },
        onAuthRequired: () => undefined,
        onError: () => undefined,
      },
    });

    await handle.done;
    expect(offlineDetected).toBe(true);
    expect(fallbackBookTitle).toBe('Offline Cached Book');
  });

  it('loads native and ocr layers, live notes, and book capabilities in parallel without cross-mixing layers', async () => {
    const requestedLayers: string[] = [];
    let nativeCount = 0;
    let ocrCount = 0;
    let liveNotesCount = 0;
    let capabilitiesLoaded = false;

    const handle = loadReaderDocument({
      bookId: 'book_1',
      isOffline: false,
      signal: new AbortController().signal,
      deps: {
        getBookDetail: async () => sampleDetail(),
        getBookPages: async (_id, layer) => {
          requestedLayers.push(layer);
          return {
            bookId: 'book_1',
            layerType: layer,
            pages: [
              {
                bookId: 'book_1',
                physicalPage: 1,
                printedPage: '1',
                layerType: layer,
                hasNativeText: layer === 'native',
                charCount: 5,
                width: 600,
                height: 800,
                canonicalText: layer === 'native' ? 'Native text' : 'OCR text',
                paragraphs: [],
                extractedAt: '2026-12-13T20:00:00.000Z',
              },
            ],
          };
        },
        getBookChapters: async () => ({ bookId: 'book_1', chapters: [] }),
        listBookNotes: async () => ({
          bookId: 'book_1',
          notes: [
            {
              id: 'n1',
              bookId: 'book_1',
              type: 'margin',
              body: 'Hello',
              category: 'thought',
              anchor: {
                kind: 'quote',
                physicalPage: 1,
                printedPage: '1',
                layerType: 'native',
                startOffset: 0,
                endOffset: 6,
                quote: 'Native',
                contextBefore: '',
                contextAfter: ' text',
              },
              regionBox: null,
              cropImageUrl: null,
              anchorStatus: 'anchored',
              createdAt: '2026-12-13T20:00:00.000Z',
              updatedAt: '2026-12-13T20:00:00.000Z',
            },
          ],
          relocatedCount: 0,
          needsReanchorCount: 0,
        }),
        getBookCapabilities: async () => ({
          generatedAt: '2026-12-13T20:00:00.000Z',
          authMode: 'none',
          aiEnabled: false,
          features: {
            ocr: { available: false, reason: 'ai_off' },
            prep: { available: false, reason: 'ai_off' },
            checkpoint: { available: false, reason: 'ai_off' },
            annotateClassify: { available: false, reason: 'ai_off' },
            review: { available: false, reason: 'ai_off' },
            freeChat: {
              available: false,
              reason: 'ai_off',
              sub: {
                webSearch: { available: false, reason: 'ai_off' },
                noteSearch: { available: false, reason: 'ai_off' },
                semanticSearch: { available: false, reason: 'ai_off' },
                pageControl: { available: false, reason: 'ai_off' },
              },
            },
          },
          models: [],
          limits: {
            dailyNew: 15,
            dailyTotal: 30,
            perBookRatio: 0.75,
            prepMaxParallel: 3,
          },
        }),
        openPdfDocument: () => ({
          promise: Promise.resolve({ numPages: 1 }),
          destroy: async () => undefined,
        }),
        getCachedBook: async () => null,
        listVisitedPages: async () => [],
        getCachedNotes: async () => [],
        cacheBook: async () => undefined,
        isOnline: () => true,
      },
      callbacks: {
        onOnlineReady: () => undefined,
        onPagesLoaded: (pages) => {
          nativeCount = pages.length;
        },
        onOcrPagesLoaded: (pages) => {
          ocrCount = pages.length;
        },
        onChaptersLoaded: () => undefined,
        onNotesLoaded: () => undefined,
        onLiveNotesLoaded: (notes) => {
          liveNotesCount = notes.length;
        },
        onCapabilitiesLoaded: () => {
          capabilitiesLoaded = true;
        },
        onOfflineFallback: () => undefined,
        onError: () => undefined,
      },
    });

    await handle.done;
    await new Promise((r) => setTimeout(r, 0));

    expect(requestedLayers).toEqual(['native', 'ocr']);
    expect(nativeCount).toBe(1);
    expect(ocrCount).toBe(1);
    expect(liveNotesCount).toBe(1);
    expect(capabilitiesLoaded).toBe(true);
  });

  it('skips pdfjs openPdfDocument completely for EPUB books and prefetches media-assets', async () => {
    const epubDetail = sampleDetail();
    const detail: BookDetailResponse = {
      ...epubDetail,
      book: {
        ...epubDetail.book,
        fileFormat: 'epub',
        preferredRenderMode: 'reflow',
        originalFilename: 'book.epub',
        originalPdfPath: 'books/book_1/original.epub',
        pageCount: 7,
      },
    };
    let openPdfCalls = 0;
    let readyPdfDoc: unknown = 'unset';
    let readyNumPages = 0;
    let mediaAssetsLoaded = 0;

    const handle = loadReaderDocument({
      bookId: 'book_1',
      isOffline: false,
      signal: new AbortController().signal,
      deps: {
        getBookDetail: async () => detail,
        getBookPages: async (_id, layer) => ({
          bookId: 'book_1',
          layerType: layer,
          pages: [],
        }),
        getBookChapters: async () => ({ bookId: 'book_1', chapters: [] }),
        getBookMediaAssets: async () => ({
          bookId: 'book_1',
          images: [
            {
              id: 'asset_1',
              assetKind: 'image',
              logicalKey: 'OEBPS/images/fig.png',
              physicalPage: 2,
              mimeType: 'image/png',
              width: 100,
              height: 50,
              altOrCaption: '图 1',
              fileUrl: '/v1/books/book_1/media-assets/asset_1/file',
            },
          ],
          footnotes: [
            {
              id: 'fn_1',
              assetKind: 'footnote',
              logicalKey: 's1#fn1',
              physicalPage: 2,
              footnoteText: '脚注正文',
            },
          ],
        }),
        openPdfDocument: () => {
          openPdfCalls += 1;
          throw new Error('pdfjs must NEVER be called for EPUB books!');
        },
        getCachedBook: async () => null,
        listVisitedPages: async () => [],
        getCachedNotes: async () => [],
        cacheBook: async () => undefined,
        isOnline: () => true,
      },
      callbacks: {
        onOnlineReady: ({ pdfDocument, numPages }) => {
          readyPdfDoc = pdfDocument;
          readyNumPages = numPages;
        },
        onPagesLoaded: () => undefined,
        onChaptersLoaded: () => undefined,
        onNotesLoaded: () => undefined,
        onMediaAssetsLoaded: (assets) => {
          mediaAssetsLoaded = assets.images.length + assets.footnotes.length;
        },
        onOfflineFallback: () => undefined,
        onError: (msg) => {
          throw new Error(`Unexpected error: ${msg}`);
        },
      },
    });

    await handle.done;
    await new Promise((r) => setTimeout(r, 0));

    expect(openPdfCalls).toBe(0);
    expect(readyPdfDoc).toBeNull();
    expect(readyNumPages).toBe(7);
    expect(mediaAssetsLoaded).toBe(2);
  });
});
