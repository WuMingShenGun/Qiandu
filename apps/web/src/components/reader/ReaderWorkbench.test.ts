import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DialogueDrawerProvider } from '../dialogue/DialogueDrawerProvider.tsx';
import { ReaderFloatingModals } from './ReaderFloatingModals.tsx';
import { ReaderMainViewportPane } from './ReaderMainViewportPane.tsx';

vi.mock('./ReaderCueOverlays.tsx', async () => {
  const { createElement } = await import('react');
  return {
    ReaderCueOverlays: () =>
      createElement('div', { 'data-reader-cue-overlays': 'true' }),
  };
});

type Controller = Parameters<typeof ReaderMainViewportPane>[0]['controller'];

function createController({
  loading = true,
  offlineMode = false,
  errorMessage = null,
  rebind = false,
  bookMeta = null,
}: {
  readonly loading?: boolean;
  readonly offlineMode?: boolean;
  readonly errorMessage?: string | null;
  readonly rebind?: boolean;
  readonly bookMeta?: {
    readonly id: string;
    readonly title: string;
    readonly readingMode: 'cognitive' | 'reflective';
    readonly pageCount: number;
    readonly allowOutboundContent: boolean;
    readonly pageOffset?: number | null;
    readonly cropMargins?: null;
  } | null;
} = {}): Controller {
  const noop = () => undefined;
  const annotations = {
    activeSelection: {
      rawText: 'selected text',
      copyText: 'selected text',
      canonicalText: 'selected text',
      anchors: [
        {
          physicalPage: 1,
          layerType: 'native',
          startOffset: 0,
          endOffset: 13,
          quote: 'selected text',
          prefix: '',
          suffix: '',
        },
      ],
      wasSplit: false,
      toolbarPosition: { top: 10, left: 20, placement: 'below' },
    },
    activeNoteId: null,
    focusEditorNoteId: null,
    clearFocusEditorRequest: noop,
    rebindingNoteId: rebind ? 'note-id' : null,
    startRebind: noop,
    cancelRebind: noop,
    pendingDeleteNote: null,
    requestDeleteNote: noop,
    confirmDeleteNote: noop,
    cancelDeleteNote: noop,
    toast: null,
    dismissToast: noop,
    busyAction: false,
    handleHighlight: noop,
    handleAnnotate: noop,
    handleCopy: noop,
    handleConfirmRebind: noop,
    handleUpdateNote: noop,
    handleCreateChapterThought: noop,
    createRegionNote: async () => undefined,
    handleUndoDelete: noop,
    handleSelectNoteFromPage: noop,
    notesByPhysicalPage: new Map(),
    clientNeedsReanchorIds: new Set<string>(),
    measuredRatios: {},
    handleMeasuredAspectRatio: noop,
    failedTargetId: null,
  };
  const controller = {
    bookId: 'book-id',
    currentPage: 1,
    zoom: 100,
    pinned: false,
    togglePin: noop,
    scrollContainerRef: { current: null },
    readerDocument: {
      bookMeta,
      missingText: false,
      capabilities: null,
      pagesMeta: [],
      nativeLayerByPhysical: new Map(),
      ocrLayerByPhysical: new Map(),
      layersLoaded: false,
      chapters: [],
      pdfDocument: null,
      totalPages: 1,
      offlineMode,
      offlineLookup: { status: 'needs_online', reason: 'uncached_page' },
      visitedOfflinePages: [],
      notes: [],
      liveNotesLoaded: false,
      refreshNotes: async () => undefined,
      setNotes: noop,
      cachedNotes: [],
      loading,
      errorMessage,
      retryOnline: noop,
    },
    bookMeta,
    capabilities: null,
    nativeLayerByPhysical: new Map(),
    ocrLayerByPhysical: new Map(),
    layersLoaded: false,
    chapters: [],
    totalPages: 1,
    offlineMode,
    visitedOfflinePages: [],
    notes: [],
    refreshNotes: async () => undefined,
    loading,
    panels: {
      sidebarOpen: false,
      chaptersOpen: false,
      setSidebarOpen: noop,
      setChaptersOpen: noop,
      activeTab: 'companion',
      setActiveTab: noop,
      closeSidebarDirect: noop,
      closeChapters: noop,
      openSidebar: noop,
      toggleChapters: noop,
      toggleSidebar: noop,
      openCompanionSidebar: noop,
      reflect: noop,
    },
    effectiveTab: 'companion',
    getPrintedPageLabel: (page: number) => String(page),
    cropState: {
      cropEnabled: false,
      cropBusy: false,
      cropError: null,
      offsetError: null,
      toggleCrop: noop,
      savePageOffset: undefined,
    },
    inspection: {
      origin: null,
      inspecting: false,
      hidden: false,
      begin: noop,
      end: noop,
      remember: noop,
    },
    session: { chapter: null },
    learning: {},
    checkpoints: { loading: false, failure: false },
    post: {},
    banner: {},
    panelRef: { current: null },
    annotations,
    regionTool: undefined,
    toggleRegion: undefined,
    viewport: {
      jumpToPhysicalPage: noop,
      changeZoom: noop,
      entryCard: {
        navigationRevision: 0,
        atFirstPage: false,
      },
      containerWidth: 1024,
      viewportWidth: 1024,
    },
    navigation: { handleJumpByInput: () => true, printedPages: [] },
    cluster: {
      reason: 'disabled',
      tracks: { ranges: [], select: noop },
      openCompanion: noop,
    },
    onOpenReflectiveDialogue: undefined,
    lastContentChapterId: null,
    readingMode: bookMeta?.readingMode ?? 'cognitive',
  };
  return controller as unknown as Controller;
}

function renderPane(controller: Controller): string {
  return renderToStaticMarkup(
    createElement(DialogueDrawerProvider, {
      bookId: 'book-id',
      offline: controller.offlineMode,
      children: createElement(ReaderMainViewportPane, { controller }),
    }),
  );
}

describe('ReaderWorkbench split static structure', () => {
  it('keeps the loading branch and floating overlays inside the scroll pane', () => {
    const markup = renderPane(createController());

    expect(markup).toContain('data-reader-workbench-pane="true"');
    expect(markup).toContain('data-pinned="false"');
    expect(markup).toContain('正在按需加载 PDF 页面流');
    expect(markup).toContain('data-reader-cue-overlays="true"');
    expect(markup.indexOf('class="qiandu-zen-workbench')).toBeLessThan(
      markup.indexOf('data-reader-toolbar="true"'),
    );
  });

  it('renders the error branch inside the main viewport pane', () => {
    const markup = renderPane(
      createController({ loading: false, errorMessage: '文档暂不可用' }),
    );

    expect(markup).toContain('data-reader-workbench-pane="true"');
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('文档暂不可用');
    expect(markup).toContain('重试加载');
  });

  it('renders the offline document canvas branch', () => {
    const markup = renderPane(
      createController({
        loading: false,
        offlineMode: true,
        bookMeta: {
          id: 'book-id',
          title: '离线书籍',
          readingMode: 'cognitive',
          pageCount: 1,
          allowOutboundContent: false,
        },
      }),
    );

    expect(markup).toContain('data-offline-needs-online="true"');
    expect(markup).toContain('离线只读缓存');
    expect(markup).not.toContain('PDF 阅读画布');
  });

  it('keeps rebind mode on the scroll pane and selection toolbar', () => {
    const controller = createController({ rebind: true });
    const markup = renderPane(controller);
    const floatingMarkup = renderToStaticMarkup(
      createElement(DialogueDrawerProvider, {
        bookId: 'book-id',
        offline: false,
        children: createElement(ReaderFloatingModals, { controller }),
      }),
    );

    expect(markup).toContain('data-rebind-mode="true"');
    expect(markup).toContain('data-reader-cue-overlays="true"');
    expect(floatingMarkup).toContain('data-toolbar-mode="rebind"');
    expect(floatingMarkup).toContain('data-confirm-rebind="true"');
  });
});
